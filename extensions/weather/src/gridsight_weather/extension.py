"""
GridSight Weather & Extreme-Event Storm Extension (``gridsight-weather``).

Exposes:
- ``Capability.DATA_PROVIDER`` + ``Capability.DUCKDB_TABLES`` (``ext_weather.hourly``,
  ``ext_weather.mesh_cells``, ``ext_weather.event_cumulative``, ``ext_weather.load_mesh``)
- ``Capability.AI_QUERYABLE`` (DuckDB schema metadata for the AI assistant)
- ``Capability.TOOLS`` (``fetch_station_weather``, ``fetch_mesh_weather``,
  ``build_event_accumulation``, ``aggregate_load_to_mesh``, ``list_weather_caches``)
- ``Capability.UI_PANELS`` (sandboxed Weather & Storm summary widget)
- Optional OS Keychain credential ``OPEN_METEO_API_KEY`` (not required for default free use)
"""

from __future__ import annotations

import json
import logging
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import duckdb
import pyarrow.parquet as pq

from gridsight.extensions import (
    Capability,
    DuckDBTableInfo,
    ExtensionContext,
    ExtensionCredentialSpec,
    ExtensionManifest,
    ExtensionToolSpec,
    GridSightExtensionBase,
    UIPanelSpec,
)
from gridsight.extensions.ai import AISchema, AITableSchema

from . import client as weather_client

logger = logging.getLogger("gridsight_weather")


class WeatherExtension(GridSightExtensionBase):
    """Domain-agnostic GridSight weather & storm overlay extension."""

    def __init__(self) -> None:
        self._context: ExtensionContext | None = None
        self._duckdb_conn: Any = None
        self._duckdb_lock: Any = None
        self._cache_dir: Path = weather_client.resolve_cache_dir()
        self._api_key: str | None = None

    def _lock(self):
        return self._duckdb_lock if self._duckdb_lock is not None else nullcontext()

    # ── Manifest & Lifecycle ─────────────────────────────────────────────

    def get_manifest(self) -> ExtensionManifest:
        return ExtensionManifest(
            name="weather",
            display_name="Weather & Storm",
            version="0.1.0",
            description=(
                "Domain-agnostic historical/forecast weather fetcher (Open-Meteo, "
                "IEM ASOS/METAR, IEM NEXRAD radar), spatial mesh Parquet cache "
                "(ext_weather.*), and extreme-event storm visualization overlays."
            ),
            capabilities=[
                Capability.DATA_PROVIDER,
                Capability.DUCKDB_TABLES,
                Capability.AI_QUERYABLE,
                Capability.TOOLS,
                Capability.UI_PANELS,
            ],
            icon="cloud",
            scope="overlay",
            credentials=[
                ExtensionCredentialSpec(
                    env_var="OPEN_METEO_API_KEY",
                    label="Open-Meteo Commercial API Key (Optional)",
                    secret=True,
                    required=False,
                    description=(
                        "Optional commercial API key for high-volume Open-Meteo sweeps. "
                        "Leave blank to use the free zero-key Open-Meteo API."
                    ),
                    placeholder="Optional — not required for default use",
                ),
            ],
        )

    def on_startup(self, context: ExtensionContext) -> None:
        self._context = context
        self._duckdb_conn = context.duckdb_conn
        self._duckdb_lock = context.duckdb_lock
        if context.data_dir:
            self._cache_dir = weather_client.resolve_cache_dir(
                Path(context.data_dir) / "weather_cache"
            )
        else:
            self._cache_dir = weather_client.resolve_cache_dir()
        creds = (context.config or {}).get("credentials") or {}
        self._api_key = creds.get("OPEN_METEO_API_KEY") or None

    def on_refresh(self) -> None:
        if self._duckdb_conn is not None:
            with self._lock():
                self.register_duckdb_tables(self._duckdb_conn)

    # ── DuckDB Registration ──────────────────────────────────────────────

    def register_duckdb_tables(self, conn: Any) -> list[DuckDBTableInfo]:
        self._duckdb_conn = conn
        conn.execute('CREATE SCHEMA IF NOT EXISTS "ext_weather"')

        hourly_files = list((self._cache_dir / "hourly").glob("**/*.parquet"))
        if hourly_files:
            hourly_glob = str(self._cache_dir / "hourly" / "**" / "*.parquet").replace("'", "''")
            conn.execute(
                "CREATE OR REPLACE VIEW ext_weather.hourly AS "
                f"SELECT * FROM read_parquet('{hourly_glob}', hive_partitioning=true)"
            )
        else:
            conn.execute(
                """
                CREATE OR REPLACE VIEW ext_weather.hourly AS
                SELECT
                    CAST(NULL AS VARCHAR) AS region,
                    CAST(NULL AS VARCHAR) AS year_month,
                    CAST(NULL AS VARCHAR) AS location_id,
                    CAST(NULL AS VARCHAR) AS location_kind,
                    CAST(NULL AS DOUBLE) AS lat,
                    CAST(NULL AS DOUBLE) AS lon,
                    CAST(NULL AS TIMESTAMPTZ) AS timestamp_utc,
                    CAST(NULL AS DOUBLE) AS temp_c,
                    CAST(NULL AS DOUBLE) AS apparent_temp_c,
                    CAST(NULL AS DOUBLE) AS dewpoint_c,
                    CAST(NULL AS DOUBLE) AS rel_humidity_pct,
                    CAST(NULL AS DOUBLE) AS wind_speed_10m_ms,
                    CAST(NULL AS DOUBLE) AS wind_dir_10m_deg,
                    CAST(NULL AS DOUBLE) AS wind_gusts_10m_ms,
                    CAST(NULL AS DOUBLE) AS wind_speed_100m_ms,
                    CAST(NULL AS DOUBLE) AS u10_ms,
                    CAST(NULL AS DOUBLE) AS v10_ms,
                    CAST(NULL AS DOUBLE) AS precip_mm,
                    CAST(NULL AS DOUBLE) AS rain_mm,
                    CAST(NULL AS DOUBLE) AS snowfall_cm,
                    CAST(NULL AS DOUBLE) AS snow_depth_m,
                    CAST(NULL AS DOUBLE) AS freezing_rain_mm,
                    CAST(NULL AS DOUBLE) AS ghi_w_m2,
                    CAST(NULL AS DOUBLE) AS dni_w_m2,
                    CAST(NULL AS DOUBLE) AS dhi_w_m2,
                    CAST(NULL AS DOUBLE) AS cloud_cover_pct,
                    CAST(NULL AS DOUBLE) AS hdd_18c,
                    CAST(NULL AS DOUBLE) AS cdd_18c,
                    CAST(NULL AS BOOLEAN) AS is_gap_filled,
                    CAST(NULL AS VARCHAR) AS source
                WHERE FALSE
                """
            )

        cell_files = list((self._cache_dir / "mesh_cells").glob("**/*.parquet"))
        if cell_files:
            cell_glob = str(self._cache_dir / "mesh_cells" / "**" / "*.parquet").replace("'", "''")
            conn.execute(
                "CREATE OR REPLACE VIEW ext_weather.mesh_cells AS "
                f"SELECT * FROM read_parquet('{cell_glob}')"
            )
        else:
            conn.execute(
                """
                CREATE OR REPLACE VIEW ext_weather.mesh_cells AS
                SELECT
                    CAST(NULL AS VARCHAR) AS region,
                    CAST(NULL AS VARCHAR) AS location_id,
                    CAST(NULL AS VARCHAR) AS location_kind,
                    CAST(NULL AS VARCHAR) AS label,
                    CAST(NULL AS DOUBLE) AS area_km2,
                    CAST(NULL AS DOUBLE) AS centroid_lon,
                    CAST(NULL AS DOUBLE) AS centroid_lat,
                    CAST(NULL AS VARCHAR) AS geometry_geojson,
                    CAST(NULL AS VARCHAR) AS geometry_wkt
                WHERE FALSE
                """
            )

        cum_files = list((self._cache_dir / "event_cumulative").glob("**/*.parquet"))
        if cum_files:
            cum_glob = str(self._cache_dir / "event_cumulative" / "**" / "*.parquet").replace("'", "''")
            conn.execute(
                "CREATE OR REPLACE VIEW ext_weather.event_cumulative AS "
                f"SELECT * FROM read_parquet('{cum_glob}')"
            )
        else:
            conn.execute(
                """
                CREATE OR REPLACE VIEW ext_weather.event_cumulative AS
                SELECT
                    CAST(NULL AS VARCHAR) AS region,
                    CAST(NULL AS VARCHAR) AS location_id,
                    CAST(NULL AS VARCHAR) AS location_kind,
                    CAST(NULL AS DOUBLE) AS lat,
                    CAST(NULL AS DOUBLE) AS lon,
                    CAST(NULL AS TIMESTAMPTZ) AS timestamp_utc,
                    CAST(NULL AS DOUBLE) AS temp_c,
                    CAST(NULL AS DOUBLE) AS wind_gusts_10m_ms,
                    CAST(NULL AS DOUBLE) AS u10_ms,
                    CAST(NULL AS DOUBLE) AS v10_ms,
                    CAST(NULL AS DOUBLE) AS ghi_w_m2,
                    CAST(NULL AS DOUBLE) AS cum_snowfall_cm,
                    CAST(NULL AS DOUBLE) AS cum_freezing_rain_mm,
                    CAST(NULL AS DOUBLE) AS cum_precip_mm,
                    CAST(NULL AS BIGINT) AS cum_freezing_hours,
                    CAST(NULL AS DOUBLE) AS running_min_temp_c,
                    CAST(NULL AS DOUBLE) AS running_max_gust_ms
                WHERE FALSE
                """
            )

        load_files = list((self._cache_dir / "load_mesh").glob("**/*.parquet"))
        if load_files:
            load_glob = str(self._cache_dir / "load_mesh" / "**" / "*.parquet").replace("'", "''")
            conn.execute(
                "CREATE OR REPLACE VIEW ext_weather.load_mesh AS "
                f"SELECT * FROM read_parquet('{load_glob}')"
            )
        else:
            conn.execute(
                """
                CREATE OR REPLACE VIEW ext_weather.load_mesh AS
                SELECT
                    CAST(NULL AS VARCHAR) AS region,
                    CAST(NULL AS VARCHAR) AS location_id,
                    CAST(NULL AS VARCHAR) AS label,
                    CAST(NULL AS DOUBLE) AS area_km2,
                    CAST(NULL AS BIGINT) AS entity_count,
                    CAST(NULL AS DOUBLE) AS load_kw,
                    CAST(NULL AS DOUBLE) AS load_kw_per_km2
                WHERE FALSE
                """
            )

        return [
            DuckDBTableInfo(
                table_name="ext_weather.hourly",
                description="UTC hourly weather & solar irradiance observations/reanalysis across stations, counties, and spatial meshes.",
                columns=[
                    {"name": "region", "type": "VARCHAR", "description": "Region slug (Hive partition)"},
                    {"name": "year_month", "type": "VARCHAR", "description": "YYYY-MM Hive partition"},
                    {"name": "location_id", "type": "VARCHAR", "description": "Station ICAO, county FIPS, H3 index, or grid cell ID"},
                    {"name": "location_kind", "type": "VARCHAR", "description": "station | county | h3_mesh | rect_grid | point"},
                    {"name": "timestamp_utc", "type": "TIMESTAMPTZ", "description": "UTC timestamp"},
                    {"name": "temp_c", "type": "DOUBLE", "description": "2m air temperature (°C)"},
                    {"name": "wind_speed_10m_ms", "type": "DOUBLE", "description": "10m wind speed (m/s)"},
                    {"name": "wind_gusts_10m_ms", "type": "DOUBLE", "description": "10m wind gusts (m/s)"},
                    {"name": "wind_speed_100m_ms", "type": "DOUBLE", "description": "100m hub-height wind speed (m/s)"},
                    {"name": "u10_ms", "type": "DOUBLE", "description": "Zonal 10m wind component (m/s)"},
                    {"name": "v10_ms", "type": "DOUBLE", "description": "Meridional 10m wind component (m/s)"},
                    {"name": "snowfall_cm", "type": "DOUBLE", "description": "Hourly snowfall (cm)"},
                    {"name": "freezing_rain_mm", "type": "DOUBLE", "description": "Freezing rain / ice proxy (mm)"},
                    {"name": "ghi_w_m2", "type": "DOUBLE", "description": "Global horizontal irradiance (W/m²)"},
                    {"name": "cloud_cover_pct", "type": "DOUBLE", "description": "Total cloud cover (%)"},
                    {"name": "hdd_18c", "type": "DOUBLE", "description": "Heating degree hours (base 18 °C)"},
                    {"name": "cdd_18c", "type": "DOUBLE", "description": "Cooling degree hours (base 18 °C)"},
                ],
                extension_name="weather",
            ),
            DuckDBTableInfo(
                table_name="ext_weather.mesh_cells",
                description="Spatial mesh cell polygons (H3, regular km grid, counties, or stations) paired with ext_weather.hourly.",
                columns=[
                    {"name": "region", "type": "VARCHAR", "description": "Region slug"},
                    {"name": "location_id", "type": "VARCHAR", "description": "Cell/county/station ID"},
                    {"name": "location_kind", "type": "VARCHAR", "description": "Geometry type"},
                    {"name": "label", "type": "VARCHAR", "description": "Human-readable label"},
                    {"name": "area_km2", "type": "DOUBLE", "description": "Cell area in km²"},
                    {"name": "centroid_lon", "type": "DOUBLE", "description": "Cell centroid longitude"},
                    {"name": "centroid_lat", "type": "DOUBLE", "description": "Cell centroid latitude"},
                    {"name": "geometry_geojson", "type": "VARCHAR", "description": "GeoJSON polygon string"},
                ],
                extension_name="weather",
            ),
            DuckDBTableInfo(
                table_name="ext_weather.event_cumulative",
                description="Running cumulative extreme-weather storm metrics (snowfall, freezing rain, freezing hours, min temp, peak gusts) per location_id.",
                columns=[
                    {"name": "region", "type": "VARCHAR", "description": "Region slug"},
                    {"name": "location_id", "type": "VARCHAR", "description": "Cell/county/station ID"},
                    {"name": "timestamp_utc", "type": "TIMESTAMPTZ", "description": "UTC timestamp"},
                    {"name": "cum_snowfall_cm", "type": "DOUBLE", "description": "Running cumulative snowfall (cm)"},
                    {"name": "cum_freezing_rain_mm", "type": "DOUBLE", "description": "Running cumulative freezing rain (mm)"},
                    {"name": "cum_precip_mm", "type": "DOUBLE", "description": "Running cumulative total precipitation (mm)"},
                    {"name": "cum_freezing_hours", "type": "BIGINT", "description": "Running hours at or below 0 °C"},
                    {"name": "running_min_temp_c", "type": "DOUBLE", "description": "Running minimum temperature (°C)"},
                    {"name": "running_max_gust_ms", "type": "DOUBLE", "description": "Running peak wind gust (m/s)"},
                ],
                extension_name="weather",
            ),
        ]

    # ── AI Schema ────────────────────────────────────────────────────────

    def get_ai_schema(self) -> AISchema:
        return AISchema(
            description=(
                "Generic GridSight Weather & Storm extension providing UTC hourly "
                "weather, solar irradiance, cloud cover, spatial mesh polygons, and "
                "running cumulative storm analytics in ext_weather.*."
            ),
            tables=[
                AITableSchema(
                    table_name="ext_weather.hourly",
                    description="UTC hourly weather & solar irradiance observations/reanalysis.",
                    columns=[
                        {"name": "region", "type": "VARCHAR"},
                        {"name": "location_id", "type": "VARCHAR"},
                        {"name": "timestamp_utc", "type": "TIMESTAMPTZ"},
                        {"name": "temp_c", "type": "DOUBLE"},
                        {"name": "wind_gusts_10m_ms", "type": "DOUBLE"},
                        {"name": "snowfall_cm", "type": "DOUBLE"},
                        {"name": "freezing_rain_mm", "type": "DOUBLE"},
                        {"name": "ghi_w_m2", "type": "DOUBLE"},
                        {"name": "cloud_cover_pct", "type": "DOUBLE"},
                        {"name": "hdd_18c", "type": "DOUBLE"},
                        {"name": "cdd_18c", "type": "DOUBLE"},
                    ],
                ),
                AITableSchema(
                    table_name="ext_weather.mesh_cells",
                    description="Spatial mesh polygons (H3, rect_grid, county, station).",
                    columns=[
                        {"name": "region", "type": "VARCHAR"},
                        {"name": "location_id", "type": "VARCHAR"},
                        {"name": "label", "type": "VARCHAR"},
                        {"name": "area_km2", "type": "DOUBLE"},
                        {"name": "centroid_lon", "type": "DOUBLE"},
                        {"name": "centroid_lat", "type": "DOUBLE"},
                    ],
                ),
                AITableSchema(
                    table_name="ext_weather.event_cumulative",
                    description="Running cumulative storm snowfall, freezing rain, freezing hours, min temp, and peak gusts.",
                    columns=[
                        {"name": "region", "type": "VARCHAR"},
                        {"name": "location_id", "type": "VARCHAR"},
                        {"name": "timestamp_utc", "type": "TIMESTAMPTZ"},
                        {"name": "cum_snowfall_cm", "type": "DOUBLE"},
                        {"name": "cum_freezing_rain_mm", "type": "DOUBLE"},
                        {"name": "cum_freezing_hours", "type": "BIGINT"},
                        {"name": "running_min_temp_c", "type": "DOUBLE"},
                        {"name": "running_max_gust_ms", "type": "DOUBLE"},
                    ],
                ),
            ],
        )

    # ── Extension Tools ──────────────────────────────────────────────────

    def list_tools(self) -> list[ExtensionToolSpec]:
        return [
            ExtensionToolSpec(
                name="fetch_station_weather",
                description="Fetch UTC hourly weather + solar irradiance for an airport station (e.g. KEUG) into the Hive Parquet cache and refresh ext_weather.hourly.",
                parameters={
                    "type": "object",
                    "properties": {
                        "station_id": {"type": "string", "description": "ICAO/FAA station ID (e.g. KEUG, KAUS)"},
                        "start_date": {"type": "string", "description": "Start date YYYY-MM-DD"},
                        "end_date": {"type": "string", "description": "End date YYYY-MM-DD"},
                        "source": {"type": "string", "enum": ["combined", "open_meteo", "iem_asos", "local_csv"], "default": "combined"},
                        "region": {"type": "string", "description": "Optional cache region slug"},
                        "include_forecast": {"type": "boolean", "default": False},
                    },
                    "required": ["station_id", "start_date", "end_date"],
                },
                read_only=False,
            ),
            ExtensionToolSpec(
                name="fetch_mesh_weather",
                description="Generate a spatial mesh (h3_mesh, rect_grid, or county) over a bbox, batch-fetch Open-Meteo hourly weather, and cache Parquet + GeoParquet.",
                parameters={
                    "type": "object",
                    "properties": {
                        "bbox": {"type": "array", "items": {"type": "number"}, "minItems": 4, "maxItems": 4, "description": "[min_lon, min_lat, max_lon, max_lat]"},
                        "start_date": {"type": "string"},
                        "end_date": {"type": "string"},
                        "mesh_kind": {"type": "string", "enum": ["h3_mesh", "rect_grid", "county"], "default": "rect_grid"},
                        "resolution": {"type": "integer", "default": 6},
                        "cell_km": {"type": "number", "default": 25.0},
                        "include_forecast": {"type": "boolean", "default": False},
                        "region": {"type": "string", "default": "mesh_region"},
                    },
                    "required": ["bbox", "start_date", "end_date"],
                },
                read_only=False,
            ),
            ExtensionToolSpec(
                name="build_event_accumulation",
                description="Materialize/update ext_weather.event_cumulative (running cumulative snowfall, freezing rain, freezing hours, min temp, peak wind gusts) over a UTC storm window.",
                parameters={
                    "type": "object",
                    "properties": {
                        "region": {"type": "string"},
                        "event_start_utc": {"type": "string"},
                        "event_end_utc": {"type": "string"},
                    },
                    "required": ["region", "event_start_utc", "event_end_utc"],
                },
                read_only=False,
            ),
            ExtensionToolSpec(
                name="aggregate_load_to_mesh",
                description="Spatially aggregate point load/forecast data from any DuckDB table into ext_weather.mesh_cells for privacy-preserving load-density choropleths.",
                parameters={
                    "type": "object",
                    "properties": {
                        "region": {"type": "string"},
                        "source_table": {"type": "string"},
                        "value_col": {"type": "string"},
                        "lat_col": {"type": "string", "default": "lat"},
                        "lon_col": {"type": "string", "default": "lon"},
                    },
                    "required": ["region", "source_table", "value_col"],
                },
                read_only=False,
            ),
            ExtensionToolSpec(
                name="list_weather_caches",
                description="List cached weather regions, date ranges, location counts, and built-in historical storm presets.",
                parameters={"type": "object", "properties": {}},
                read_only=True,
            ),
        ]

    def call_tool(self, tool_name: str, arguments: dict[str, Any]) -> Any:
        args = arguments or {}
        if tool_name == "fetch_station_weather":
            path = weather_client.fetch_hourly_weather(
                station_id=args["station_id"],
                start_date=args["start_date"],
                end_date=args["end_date"],
                source=args.get("source", "combined"),
                csv_path=args.get("csv_path"),
                cache_dir=self._cache_dir,
                include_forecast=bool(args.get("include_forecast", False)),
                region=args.get("region"),
                api_key=self._api_key,
            )
            self.on_refresh()
            return {"status": "ok", "hourly_dir": str(path)}

        if tool_name == "fetch_mesh_weather":
            res = weather_client.fetch_mesh_weather(
                bbox=args["bbox"],
                start_date=args["start_date"],
                end_date=args["end_date"],
                mesh_kind=args.get("mesh_kind", "rect_grid"),
                resolution=int(args.get("resolution", 6)),
                cell_km=float(args.get("cell_km", 25.0)),
                include_forecast=bool(args.get("include_forecast", False)),
                region=args.get("region", "mesh_region"),
                cache_dir=self._cache_dir,
                api_key=self._api_key,
            )
            self.on_refresh()
            return res

        if tool_name == "build_event_accumulation":
            with self._lock():
                res = weather_client.build_event_accumulation(
                    region=args["region"],
                    event_start_utc=args["event_start_utc"],
                    event_end_utc=args["event_end_utc"],
                    cache_dir=self._cache_dir,
                    conn=self._duckdb_conn,
                )
            self.on_refresh()
            return res

        if tool_name == "aggregate_load_to_mesh":
            if self._duckdb_conn is None:
                raise RuntimeError("DuckDB connection is not initialized")
            with self._lock():
                res = weather_client.aggregate_load_to_mesh(
                    region=args["region"],
                    source_table=args["source_table"],
                    value_col=args["value_col"],
                    conn=self._duckdb_conn,
                    cache_dir=self._cache_dir,
                    lat_col=args.get("lat_col", "lat"),
                    lon_col=args.get("lon_col", "lon"),
                )
            self.on_refresh()
            return res

        if tool_name == "list_weather_caches":
            return {
                "caches": weather_client.list_weather_caches(self._cache_dir),
                "presets": list(weather_client.WEATHER_PRESETS.values()),
            }

        raise NotImplementedError(f"Unknown weather tool: {tool_name!r}")

    # ── Synchronous Frontend Queries (`POST /api/extensions/weather/query/{kind}`) ──

    def _ensure_preset_cached(self, preset_id: str) -> dict[str, Any]:
        preset = weather_client.WEATHER_PRESETS.get(preset_id)
        if not preset:
            raise ValueError(f"Unknown weather preset: {preset_id!r}")
        reg = preset["region"]
        hourly_dir = self._cache_dir / "hourly" / f"region={reg}"
        if not list(hourly_dir.glob("**/*.parquet")):
            res = weather_client.generate_synthetic_storm_cache(preset_id, cache_dir=self._cache_dir)
            self.on_refresh()
            return res
        timestamps = self._get_region_timestamps(reg)
        return {
            "preset_id": preset_id,
            "region": reg,
            "mesh_kind": preset["mesh_kind"],
            "timestamps": timestamps,
            "default_timestamp_utc": preset["default_timestamp_utc"],
        }

    def _get_region_timestamps(self, region: str) -> list[str]:
        region_slug = weather_client._slugify(region)
        hourly_files = list((self._cache_dir / "hourly" / f"region={region_slug}").glob("**/*.parquet"))
        if not hourly_files:
            return []
        glob_sql = str(self._cache_dir / "hourly" / f"region={region_slug}" / "**" / "*.parquet").replace("'", "''")
        db = duckdb.connect(":memory:")
        try:
            db.execute("SET TimeZone = 'UTC'")
            rows = db.execute(
                "SELECT DISTINCT strftime(timestamp_utc, '%Y-%m-%dT%H:%M:%SZ') AS ts "
                f"FROM read_parquet('{glob_sql}') ORDER BY ts"
            ).fetchall()
            return [str(ts) for (ts,) in rows if ts]
        finally:
            db.close()

    def _query_frame(self, params: dict[str, Any]) -> dict[str, Any]:
        region = str(params.get("region") or "").strip()
        if not region:
            return {"region": "", "timestamp_utc": None, "features": [], "wind_vectors": []}

        # Auto-materialize built-in presets on first request so stories & one-click presets work offline.
        if region in weather_client.WEATHER_PRESETS:
            self._ensure_preset_cached(region)

        region_slug = weather_client._slugify(region)
        cells_path = self._cache_dir / "mesh_cells" / f"region={region_slug}" / "cells.parquet"
        hourly_files = list((self._cache_dir / "hourly" / f"region={region_slug}").glob("**/*.parquet"))
        if not cells_path.exists() or not hourly_files:
            return {"region": region_slug, "timestamp_utc": None, "features": [], "wind_vectors": []}

        req_ts = params.get("timestamp_utc")
        timestamps = self._get_region_timestamps(region_slug)
        if not timestamps:
            return {"region": region_slug, "timestamp_utc": None, "features": [], "wind_vectors": []}

        # Snap requested timestamp to the nearest available UTC hour in this region's cache.
        if req_ts:
            target_dt = weather_client._parse_utc_timestamp(req_ts)
            chosen_ts = min(
                timestamps,
                key=lambda s: abs((weather_client._parse_utc_timestamp(s) - target_dt).total_seconds()),
            )
        else:
            preset = weather_client.WEATHER_PRESETS.get(region_slug)
            chosen_ts = preset["default_timestamp_utc"] if preset and preset["default_timestamp_utc"] in timestamps else timestamps[len(timestamps) // 2]

        hourly_glob = str(self._cache_dir / "hourly" / f"region={region_slug}" / "**" / "*.parquet").replace("'", "''")
        cells_sql = str(cells_path).replace("'", "''")
        cum_path = self._cache_dir / "event_cumulative" / f"region={region_slug}" / "part.parquet"
        load_path = self._cache_dir / "load_mesh" / f"region={region_slug}" / "load.parquet"

        db = duckdb.connect(":memory:")
        try:
            db.execute("SET TimeZone = 'UTC'")
            cum_join = ""
            cum_cols = """
                COALESCE(h.snowfall_cm, 0.0) AS cum_snowfall_cm,
                COALESCE(h.freezing_rain_mm, 0.0) AS cum_freezing_rain_mm,
                COALESCE(h.precip_mm, 0.0) AS cum_precip_mm,
                CASE WHEN h.temp_c <= 0.0 THEN 1 ELSE 0 END AS cum_freezing_hours,
                h.temp_c AS running_min_temp_c,
                COALESCE(h.wind_gusts_10m_ms, h.wind_speed_10m_ms, 0.0) AS running_max_gust_ms
            """
            if cum_path.exists():
                cum_sql = str(cum_path).replace("'", "''")
                cum_join = f"LEFT JOIN read_parquet('{cum_sql}') ec ON ec.location_id = c.location_id AND ec.timestamp_utc = h.timestamp_utc"
                cum_cols = """
                    COALESCE(ec.cum_snowfall_cm, h.snowfall_cm, 0.0) AS cum_snowfall_cm,
                    COALESCE(ec.cum_freezing_rain_mm, h.freezing_rain_mm, 0.0) AS cum_freezing_rain_mm,
                    COALESCE(ec.cum_precip_mm, h.precip_mm, 0.0) AS cum_precip_mm,
                    COALESCE(ec.cum_freezing_hours, 0) AS cum_freezing_hours,
                    COALESCE(ec.running_min_temp_c, h.temp_c) AS running_min_temp_c,
                    COALESCE(ec.running_max_gust_ms, h.wind_gusts_10m_ms, 0.0) AS running_max_gust_ms
                """

            load_join = ""
            load_cols = "NULL AS load_kw, NULL AS load_kw_per_km2, 0 AS entity_count"
            if load_path.exists():
                load_sql = str(load_path).replace("'", "''")
                load_join = f"LEFT JOIN read_parquet('{load_sql}') lm ON lm.location_id = c.location_id"
                load_cols = "lm.load_kw, lm.load_kw_per_km2, COALESCE(lm.entity_count, 0) AS entity_count"

            query = f"""
            SELECT
                c.location_id,
                c.location_kind,
                c.label,
                c.area_km2,
                c.centroid_lon,
                c.centroid_lat,
                c.geometry_geojson,
                h.temp_c,
                h.apparent_temp_c,
                h.rel_humidity_pct,
                h.wind_speed_10m_ms,
                h.wind_dir_10m_deg,
                h.wind_gusts_10m_ms,
                h.wind_speed_100m_ms,
                h.u10_ms,
                h.v10_ms,
                h.precip_mm,
                h.snowfall_cm,
                h.freezing_rain_mm,
                h.ghi_w_m2,
                h.cloud_cover_pct,
                {cum_cols},
                {load_cols}
            FROM read_parquet('{cells_sql}') c
            LEFT JOIN read_parquet('{hourly_glob}') h
              ON h.location_id = c.location_id
             AND h.timestamp_utc = TIMESTAMPTZ '{chosen_ts}'
            {cum_join}
            {load_join}
            ORDER BY c.location_id
            """
            rel = db.execute(query)
            cols = [desc[0] for desc in rel.description]
            rows = [dict(zip(cols, r)) for r in rel.fetchall()]
        finally:
            db.close()

        features: list[dict[str, Any]] = []
        wind_vectors: list[dict[str, Any]] = []
        for r in rows:
            geom = json.loads(r["geometry_geojson"]) if r.get("geometry_geojson") else None
            props = {k: v for k, v in r.items() if k != "geometry_geojson"}
            if geom is not None:
                features.append({
                    "type": "Feature",
                    "id": r["location_id"],
                    "geometry": geom,
                    "properties": props,
                })
            if r.get("u10_ms") is not None and r.get("v10_ms") is not None:
                wind_vectors.append({
                    "location_id": r["location_id"],
                    "lon": r["centroid_lon"],
                    "lat": r["centroid_lat"],
                    "u10_ms": r["u10_ms"],
                    "v10_ms": r["v10_ms"],
                    "speed_ms": r.get("wind_speed_10m_ms") or 0.0,
                    "gust_ms": r.get("wind_gusts_10m_ms") or 0.0,
                })

        return {
            "region": region_slug,
            "timestamp_utc": chosen_ts,
            "timestamps": timestamps,
            "features": features,
            "wind_vectors": wind_vectors,
        }

    def handle_query(self, kind: str, params: dict[str, Any]) -> Any:
        if kind == "list_caches":
            return {
                "caches": weather_client.list_weather_caches(self._cache_dir),
                "presets": list(weather_client.WEATHER_PRESETS.values()),
                "nexrad_cached_tiles": weather_client.count_cached_nexrad_tiles(self._cache_dir),
            }
        if kind == "preset":
            preset_id = str(params.get("preset_id") or "").strip()
            return self._ensure_preset_cached(preset_id)
        if kind == "timestamps":
            region = str(params.get("region") or "").strip()
            if region in weather_client.WEATHER_PRESETS:
                self._ensure_preset_cached(region)
            return {"region": region, "timestamps": self._get_region_timestamps(region)}
        if kind == "frame":
            return self._query_frame(params)
        if kind == "radar_frame":
            raw_bbox = str(params.get("bbox") or "-125.0,24.0,-66.5,50.0")
            parts = [float(p.strip()) for p in raw_bbox.split(",")]
            if len(parts) != 4:
                raise ValueError("bbox must be 'west,south,east,north'")
            ts = str(params.get("time") or params.get("timestamp_utc") or "")
            w = int(params.get("width", 768))
            h = int(params.get("height", 512))
            data, media_type, hit = weather_client.fetch_nexrad_frame(
                parts, ts, width=w, height=h, cache_dir=self._cache_dir
            )
            return data, media_type, {"X-Weather-Tile-Cache": "HIT" if hit else "MISS"}
        if kind == "prefetch_radar":
            bbox = params.get("bbox") or [-125.0, 24.0, -66.5, 50.0]
            ts_list = params.get("timestamps") or []
            w = int(params.get("width", 768))
            h = int(params.get("height", 512))
            return weather_client.prefetch_nexrad_frames(
                bbox, ts_list, width=w, height=h, cache_dir=self._cache_dir
            )
        if kind == "radar_tile":
            z = int(params.get("z", 5))
            x = int(params.get("x", 0))
            y = int(params.get("y", 0))
            ts = str(params.get("time") or params.get("timestamp_utc") or "")
            data, media_type, hit = weather_client.fetch_nexrad_tile(
                z, x, y, ts, cache_dir=self._cache_dir
            )
            return data, media_type, {"X-Weather-Tile-Cache": "HIT" if hit else "MISS"}
        raise NotImplementedError(f"Unknown weather query kind: {kind!r}")

    # ── Sandboxed UI Panel ───────────────────────────────────────────────

    def list_ui_panels(
        self, project: str | None = None, scenario: str | None = None
    ) -> list[UIPanelSpec]:
        # Interactive Weather & Storm controls live in GridSight's native ChartFrame
        # (movable, collapsible, resizable, anchorable, pop-out to separate window)
        # so we do not emit a duplicate sandboxed summary panel under Contextual Overlays.
        return []

    def get_ui_panel_html(
        self, panel_name: str, params: dict[str, Any] | None = None
    ) -> tuple[bytes, str]:
        if panel_name != "weather_storm_summary":
            raise NotImplementedError(f"Unknown weather UI panel: {panel_name!r}")
        caches = weather_client.list_weather_caches(self._cache_dir)
        rows_html = "".join(
            f"<tr><td>{c.get('region')}</td><td>{c.get('location_count')}</td>"
            f"<td>{(c.get('start_utc') or '')[:16]}</td><td>{(c.get('end_utc') or '')[:16]}</td></tr>"
            for c in caches
        ) or "<tr><td colspan='4'>No regions cached yet. Select a storm preset in Weather &amp; Storm Controls or invoke fetch_mesh_weather.</td></tr>"
        html = f"""<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 16px; background: #12151c; color: #e6edf3; font-size: 13px; }}
  h2 {{ margin: 0 0 8px 0; font-size: 15px; }}
  p {{ margin: 0 0 12px 0; color: #9aa7b8; }}
  table {{ width: 100%; border-collapse: collapse; }}
  th, td {{ text-align: left; padding: 6px 8px; border-bottom: 1px solid #262c36; }}
  th {{ color: #8b949e; font-weight: 600; }}
  code {{ background: #1e2430; padding: 1px 4px; border-radius: 3px; }}
</style>
</head>
<body>
  <h2>GridSight Weather &amp; Storm Cache</h2>
  <p>DuckDB Views: <code>ext_weather.hourly</code>, <code>ext_weather.mesh_cells</code>, <code>ext_weather.event_cumulative</code></p>
  <table>
    <thead><tr><th>Region</th><th>Locations</th><th>Start (UTC)</th><th>End (UTC)</th></tr></thead>
    <tbody>{rows_html}</tbody>
  </table>
</body>
</html>"""
        return html.encode("utf-8"), "text/html; charset=utf-8"
