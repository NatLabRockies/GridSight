"""
Pure-Python reusable weather client, spatial mesh generator, and Hive-partitioned
Parquet cache for ``gridsight-weather``.

Intentionally has ZERO FastAPI, React, or GridSight server imports so downstream
packages (e.g. ``lane_county_load_forecasting``) can import ``gridsight_weather.client``
directly in CLI, HPC, or notebook workflows.
"""

from __future__ import annotations

import csv
import io
import json
import math
import os
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

import duckdb
import httpx
import pyarrow as pa
import pyarrow.parquet as pq

try:
    import h3 as _h3
except ImportError:  # pragma: no cover - optional dependency
    _h3 = None

WeatherSource = Literal["combined", "open_meteo", "iem_asos", "local_csv"]
MeshKind = Literal["h3_mesh", "rect_grid", "county", "station"]

OPEN_METEO_ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive"
OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
OPEN_METEO_COMMERCIAL_ARCHIVE_URL = "https://customer-archive-api.open-meteo.com/v1/archive"
OPEN_METEO_COMMERCIAL_FORECAST_URL = "https://customer-api.open-meteo.com/v1/forecast"
IEM_ASOS_URL = "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py"

OPEN_METEO_HOURLY_VARS = [
    "temperature_2m",
    "apparent_temperature",
    "dew_point_2m",
    "relative_humidity_2m",
    "precipitation",
    "rain",
    "snowfall",
    "snow_depth",
    "wind_speed_10m",
    "wind_direction_10m",
    "wind_gusts_10m",
    "wind_speed_100m",
    "shortwave_radiation",
    "direct_radiation",
    "diffuse_radiation",
    "cloud_cover",
]

HOURLY_SCHEMA = pa.schema([
    ("location_id", pa.string()),
    ("location_kind", pa.string()),
    ("lat", pa.float64()),
    ("lon", pa.float64()),
    ("timestamp_utc", pa.timestamp("us", tz="UTC")),
    ("temp_c", pa.float64()),
    ("apparent_temp_c", pa.float64()),
    ("dewpoint_c", pa.float64()),
    ("rel_humidity_pct", pa.float64()),
    ("wind_speed_10m_ms", pa.float64()),
    ("wind_dir_10m_deg", pa.float64()),
    ("wind_gusts_10m_ms", pa.float64()),
    ("wind_speed_100m_ms", pa.float64()),
    ("u10_ms", pa.float64()),
    ("v10_ms", pa.float64()),
    ("precip_mm", pa.float64()),
    ("rain_mm", pa.float64()),
    ("snowfall_cm", pa.float64()),
    ("snow_depth_m", pa.float64()),
    ("freezing_rain_mm", pa.float64()),
    ("ghi_w_m2", pa.float64()),
    ("dni_w_m2", pa.float64()),
    ("dhi_w_m2", pa.float64()),
    ("cloud_cover_pct", pa.float64()),
    ("hdd_18c", pa.float64()),
    ("cdd_18c", pa.float64()),
    ("is_gap_filled", pa.bool_()),
    ("source", pa.string()),
])

MESH_CELLS_SCHEMA = pa.schema([
    ("region", pa.string()),
    ("location_id", pa.string()),
    ("location_kind", pa.string()),
    ("label", pa.string()),
    ("area_km2", pa.float64()),
    ("centroid_lon", pa.float64()),
    ("centroid_lat", pa.float64()),
    ("geometry_geojson", pa.string()),
    ("geometry_wkt", pa.string()),
])

# Official airport ASOS/METAR station catalog (ICAO -> metadata).
STATION_CATALOG: dict[str, dict[str, Any]] = {
    "KEUG": {"iem_id": "EUG", "name": "Eugene / Mahlon Sweet Field, OR", "lat": 44.1246, "lon": -123.2120, "state": "OR"},
    "KPDX": {"iem_id": "PDX", "name": "Portland International, OR", "lat": 45.5887, "lon": -122.5975, "state": "OR"},
    "KSLE": {"iem_id": "SLE", "name": "Salem McNary Field, OR", "lat": 44.9095, "lon": -123.0025, "state": "OR"},
    "KMFR": {"iem_id": "MFR", "name": "Medford Rogue Valley, OR", "lat": 42.3742, "lon": -122.8735, "state": "OR"},
    "KSEA": {"iem_id": "SEA", "name": "Seattle-Tacoma International, WA", "lat": 47.4502, "lon": -122.3088, "state": "WA"},
    "KAUS": {"iem_id": "AUS", "name": "Austin-Bergstrom International, TX", "lat": 30.1945, "lon": -97.6699, "state": "TX"},
    "KDFW": {"iem_id": "DFW", "name": "Dallas/Fort Worth International, TX", "lat": 32.8998, "lon": -97.0403, "state": "TX"},
    "KIAH": {"iem_id": "IAH", "name": "Houston George Bush Intercontinental, TX", "lat": 29.9902, "lon": -95.3368, "state": "TX"},
    "KSAT": {"iem_id": "SAT", "name": "San Antonio International, TX", "lat": 29.5337, "lon": -98.4698, "state": "TX"},
    "KAMA": {"iem_id": "AMA", "name": "Amarillo Rick Husband International, TX", "lat": 35.2194, "lon": -101.7059, "state": "TX"},
    "KSFO": {"iem_id": "SFO", "name": "San Francisco International, CA", "lat": 37.6213, "lon": -122.3790, "state": "CA"},
    "KLAX": {"iem_id": "LAX", "name": "Los Angeles International, CA", "lat": 33.9416, "lon": -118.4085, "state": "CA"},
    "KDEN": {"iem_id": "DEN", "name": "Denver International, CO", "lat": 39.8561, "lon": -104.6737, "state": "CO"},
    "KORD": {"iem_id": "ORD", "name": "Chicago O'Hare International, IL", "lat": 41.9742, "lon": -87.9073, "state": "IL"},
    "KJFK": {"iem_id": "JFK", "name": "New York JFK International, NY", "lat": 40.6413, "lon": -73.7781, "state": "NY"},
}

# Lightweight US County catalog (FIPS -> centroid + approximate bounding dimensions)
# for fast offline county-level choropleths across ERCOT, Oregon/PNW, and WECC.
US_COUNTIES_CATALOG: list[dict[str, Any]] = [
    # Texas (ERCOT / Winter Storm Uri)
    {"fips": "48201", "name": "Harris County, TX", "state": "TX", "lat": 29.857, "lon": -95.393, "dlon": 0.45, "dlat": 0.35},
    {"fips": "48113", "name": "Dallas County, TX", "state": "TX", "lat": 32.766, "lon": -96.778, "dlon": 0.35, "dlat": 0.30},
    {"fips": "48439", "name": "Tarrant County, TX", "state": "TX", "lat": 32.771, "lon": -97.291, "dlon": 0.35, "dlat": 0.30},
    {"fips": "48453", "name": "Travis County, TX", "state": "TX", "lat": 30.334, "lon": -97.781, "dlon": 0.38, "dlat": 0.32},
    {"fips": "48029", "name": "Bexar County, TX", "state": "TX", "lat": 29.449, "lon": -98.520, "dlon": 0.40, "dlat": 0.34},
    {"fips": "48141", "name": "El Paso County, TX", "state": "TX", "lat": 31.769, "lon": -106.235, "dlon": 0.45, "dlat": 0.35},
    {"fips": "48303", "name": "Lubbock County, TX", "state": "TX", "lat": 33.610, "lon": -101.820, "dlon": 0.42, "dlat": 0.36},
    {"fips": "48375", "name": "Potter County, TX", "state": "TX", "lat": 35.401, "lon": -101.894, "dlon": 0.45, "dlat": 0.38},
    {"fips": "48329", "name": "Midland County, TX", "state": "TX", "lat": 31.866, "lon": -102.031, "dlon": 0.42, "dlat": 0.35},
    {"fips": "48355", "name": "Nueces County, TX", "state": "TX", "lat": 27.734, "lon": -97.515, "dlon": 0.40, "dlat": 0.32},
    {"fips": "48085", "name": "Collin County, TX", "state": "TX", "lat": 33.188, "lon": -96.572, "dlon": 0.35, "dlat": 0.30},
    {"fips": "48121", "name": "Denton County, TX", "state": "TX", "lat": 33.205, "lon": -97.116, "dlon": 0.35, "dlat": 0.30},
    {"fips": "48491", "name": "Williamson County, TX", "state": "TX", "lat": 30.648, "lon": -97.601, "dlon": 0.42, "dlat": 0.32},
    {"fips": "48309", "name": "McLennan County, TX", "state": "TX", "lat": 31.552, "lon": -97.202, "dlon": 0.40, "dlat": 0.34},
    {"fips": "48441", "name": "Taylor County, TX", "state": "TX", "lat": 32.301, "lon": -99.890, "dlon": 0.42, "dlat": 0.36},
    {"fips": "48041", "name": "Brazos County, TX", "state": "TX", "lat": 30.661, "lon": -96.302, "dlon": 0.38, "dlat": 0.32},
    # Oregon (PNW / Lane County Ice Storm & Heat Dome)
    {"fips": "41039", "name": "Lane County, OR", "state": "OR", "lat": 44.000, "lon": -122.850, "dlon": 0.90, "dlat": 0.45},
    {"fips": "41051", "name": "Multnomah County, OR", "state": "OR", "lat": 45.547, "lon": -122.417, "dlon": 0.42, "dlat": 0.24},
    {"fips": "41067", "name": "Washington County, OR", "state": "OR", "lat": 45.560, "lon": -123.098, "dlon": 0.38, "dlat": 0.28},
    {"fips": "41005", "name": "Clackamas County, OR", "state": "OR", "lat": 45.188, "lon": -122.221, "dlon": 0.55, "dlat": 0.38},
    {"fips": "41047", "name": "Marion County, OR", "state": "OR", "lat": 44.903, "lon": -122.581, "dlon": 0.52, "dlat": 0.32},
    {"fips": "41043", "name": "Linn County, OR", "state": "OR", "lat": 44.489, "lon": -122.533, "dlon": 0.62, "dlat": 0.34},
    {"fips": "41003", "name": "Benton County, OR", "state": "OR", "lat": 44.492, "lon": -123.429, "dlon": 0.36, "dlat": 0.30},
    {"fips": "41017", "name": "Deschutes County, OR", "state": "OR", "lat": 43.916, "lon": -121.227, "dlon": 0.72, "dlat": 0.45},
    {"fips": "41019", "name": "Douglas County, OR", "state": "OR", "lat": 43.285, "lon": -123.175, "dlon": 0.85, "dlat": 0.52},
    {"fips": "41029", "name": "Jackson County, OR", "state": "OR", "lat": 42.432, "lon": -122.729, "dlon": 0.60, "dlat": 0.44},
    # Washington (PNW Heat Dome)
    {"fips": "53033", "name": "King County, WA", "state": "WA", "lat": 47.491, "lon": -121.835, "dlon": 0.65, "dlat": 0.38},
    {"fips": "53053", "name": "Pierce County, WA", "state": "WA", "lat": 47.038, "lon": -122.140, "dlon": 0.55, "dlat": 0.35},
    {"fips": "53011", "name": "Clark County, WA", "state": "WA", "lat": 45.779, "lon": -122.482, "dlon": 0.38, "dlat": 0.28},
    {"fips": "53063", "name": "Spokane County, WA", "state": "WA", "lat": 47.621, "lon": -117.404, "dlon": 0.52, "dlat": 0.42},
]

WEATHER_PRESETS: dict[str, dict[str, Any]] = {
    "tx_uri_2021": {
        "id": "tx_uri_2021",
        "name": "2021 Texas Winter Storm Uri",
        "region": "tx_uri_2021",
        "description": "Historic ERCOT arctic outbreak (Feb 12–20, 2021) with NEXRAD storm bands, sub-freezing front, snow/ice accumulation, and northerly wind gusts.",
        "start_date": "2021-02-12",
        "end_date": "2021-02-20",
        "default_timestamp_utc": "2021-02-15T12:00:00Z",
        "bbox": [-104.5, 26.5, -94.0, 36.2],
        "center": {"latitude": 31.4, "longitude": -98.8, "zoom": 5.5},
        "mesh_kind": "rect_grid",
        "cell_km": 95.0,
        "default_variable": "cum_snowfall_cm",
        "radar_enabled": True,
        "wind_enabled": True,
    },
    "pnw_ice_2024": {
        "id": "pnw_ice_2024",
        "name": "2024 PNW / Lane County Ice Storm",
        "region": "pnw_ice_2024",
        "description": "January 2024 Oregon / Lane County freezing-rain ice storm anchored on KEUG ASOS with H3/mesh freezing-rain accumulation and distribution load density.",
        "start_date": "2024-01-12",
        "end_date": "2024-01-19",
        "default_timestamp_utc": "2024-01-14T15:00:00Z",
        "bbox": [-124.2, 43.3, -121.6, 45.7],
        "center": {"latitude": 44.12, "longitude": -123.08, "zoom": 8.4},
        "mesh_kind": "h3_mesh",
        "resolution": 6,
        "cell_km": 18.0,
        "station_id": "KEUG",
        "default_variable": "cum_freezing_rain_mm",
        "radar_enabled": True,
        "wind_enabled": True,
    },
    "pnw_heat_2021": {
        "id": "pnw_heat_2021",
        "name": "2021 Pacific NW Heat Dome",
        "region": "pnw_heat_2021",
        "description": "Record June 2021 Pacific Northwest Heat Dome (46 °C / 115 °F) with peak solar GHI and afternoon cooling load surge.",
        "start_date": "2021-06-25",
        "end_date": "2021-07-02",
        "default_timestamp_utc": "2021-06-28T22:00:00Z",
        "bbox": [-124.5, 42.0, -117.0, 48.5],
        "center": {"latitude": 45.2, "longitude": -121.8, "zoom": 6.2},
        "mesh_kind": "county",
        "cell_km": 45.0,
        "default_variable": "temp_c",
        "radar_enabled": False,
        "wind_enabled": False,
    },
    "ca_cats_aug2019": {
        "id": "ca_cats_aug2019",
        "name": "2019 California Summer Peak (CATS)",
        "region": "ca_cats_aug2019",
        "description": "August 11–18, 2019 California summer heatwave synced directly to the CATS 8,870-bus economic dispatch demo (peaking Thu Aug 15, 16:00 PDT / 23:00 UTC at 39.7 GW).",
        "start_date": "2019-08-11",
        "end_date": "2019-08-18",
        "default_timestamp_utc": "2019-08-15T23:00:00Z",
        "bbox": [-124.5, 32.5, -114.0, 42.1],
        "center": {"latitude": 36.8, "longitude": -119.4, "zoom": 5.6},
        "mesh_kind": "rect_grid",
        "cell_km": 85.0,
        "default_variable": "temp_c",
        "radar_enabled": False,
        "wind_enabled": True,
    },
    "ca_cats_feb2019_ar": {
        "id": "ca_cats_feb2019_ar",
        "name": "2019 CA Atmospheric River (CATS)",
        "region": "ca_cats_feb2019_ar",
        "description": "February 13–15, 2019 California Valentine's Day Atmospheric River with live IEM NEXRAD storm radar bands, heavy coastal/Sierra precipitation, and animated wind streamlines over CATS.",
        "start_date": "2019-02-13",
        "end_date": "2019-02-15",
        "default_timestamp_utc": "2019-02-14T10:00:00Z",
        "bbox": [-124.5, 32.5, -114.0, 42.1],
        "center": {"latitude": 36.8, "longitude": -119.4, "zoom": 5.6},
        "mesh_kind": "rect_grid",
        "cell_km": 85.0,
        "default_variable": "precip_mm",
        "radar_enabled": True,
        "wind_enabled": True,
    },
}


def resolve_cache_dir(cache_dir: str | Path | None = None) -> Path:
    """Resolve the Hive-partitioned weather cache directory.

    Precedence: explicit argument → ``GRIDSIGHT_DATA_DIR/weather_cache`` →
    ``DATA_DIR/weather_cache`` → ``~/.cache/gridsight/weather_cache``.
    """
    if cache_dir is not None:
        p = Path(cache_dir)
    elif os.environ.get("GRIDSIGHT_DATA_DIR"):
        p = Path(os.environ["GRIDSIGHT_DATA_DIR"]) / "weather_cache"
    elif os.environ.get("DATA_DIR"):
        p = Path(os.environ["DATA_DIR"]) / "weather_cache"
    else:
        p = Path.home() / ".cache" / "gridsight" / "weather_cache"
    p.mkdir(parents=True, exist_ok=True)
    return p


def _slugify(value: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", (value or "").strip()).strip("_").lower()
    return slug or "default"


def normalize_station_id(station_id: str) -> tuple[str, str]:
    """Return ``(icao_code, iem_code)`` for a station identifier like ``KEUG`` or ``EUG``."""
    raw = (station_id or "").strip().upper()
    if not raw:
        raise ValueError("station_id must be non-empty")
    if raw in STATION_CATALOG:
        return raw, STATION_CATALOG[raw]["iem_id"]
    if len(raw) == 3 and f"K{raw}" in STATION_CATALOG:
        return f"K{raw}", raw
    if len(raw) == 4 and raw.startswith("K"):
        return raw, raw[1:]
    return raw, raw


def _wind_uv(speed_ms: float | None, direction_deg: float | None) -> tuple[float | None, float | None]:
    """Convert meteorological wind speed (m/s) & direction-from (deg) to (u, v) m/s.

    Meteorological convention: 0° = wind blowing FROM north (toward south, v < 0),
    90° = wind blowing FROM east (toward west, u < 0).
    """
    if speed_ms is None or direction_deg is None:
        return None, None
    rad = math.radians(direction_deg)
    u = -speed_ms * math.sin(rad)
    v = -speed_ms * math.cos(rad)
    return round(u, 4), round(v, 4)


def _degree_hours(temp_c: float | None, base_c: float = 18.0) -> tuple[float | None, float | None]:
    if temp_c is None:
        return None, None
    hdd = max(0.0, base_c - temp_c)
    cdd = max(0.0, temp_c - base_c)
    return round(hdd, 4), round(cdd, 4)


def _safe_float(val: Any) -> float | None:
    if val is None:
        return None
    if isinstance(val, (int, float)):
        f = float(val)
        return None if (math.isnan(f) or math.isinf(f)) else f
    s = str(val).strip()
    if not s or s.upper() in {"M", "NA", "N/A", "NULL", "NONE", "NAN"}:
        return None
    try:
        f = float(s)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except ValueError:
        return None


def _parse_utc_timestamp(ts: str | datetime) -> datetime:
    if isinstance(ts, datetime):
        if ts.tzinfo is None:
            return ts.replace(tzinfo=timezone.utc)
        return ts.astimezone(timezone.utc)
    s = str(ts).strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    if " " in s and "T" not in s:
        s = s.replace(" ", "T", 1)
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _rect_polygon_coords(lon: float, lat: float, dlon: float, dlat: float) -> list[list[float]]:
    half_lon = dlon / 2.0
    half_lat = dlat / 2.0
    return [
        [round(lon - half_lon, 6), round(lat - half_lat, 6)],
        [round(lon + half_lon, 6), round(lat - half_lat, 6)],
        [round(lon + half_lon, 6), round(lat + half_lat, 6)],
        [round(lon - half_lon, 6), round(lat + half_lat, 6)],
        [round(lon - half_lon, 6), round(lat - half_lat, 6)],
    ]


def _ring_to_wkt(ring: list[list[float]]) -> str:
    pts = ", ".join(f"{p[0]} {p[1]}" for p in ring)
    return f"POLYGON (({pts}))"


def _ring_to_geojson(ring: list[list[float]]) -> str:
    return json.dumps({"type": "Polygon", "coordinates": [ring]})


def _approx_rect_area_km2(lat: float, dlon: float, dlat: float) -> float:
    km_lat = dlat * 111.32
    km_lon = dlon * 111.32 * max(0.1, math.cos(math.radians(lat)))
    return round(abs(km_lat * km_lon), 3)


def generate_mesh_cells(
    *,
    bbox: list[float] | tuple[float, float, float, float],
    mesh_kind: MeshKind = "rect_grid",
    resolution: int = 6,
    cell_km: float = 25.0,
    region: str = "custom",
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Generate spatial mesh cell polygons for ``h3_mesh``, ``rect_grid``, or ``county``.

    If ``mesh_kind == "h3_mesh"`` and ``h3`` is not installed in the Python
    environment, cleanly falls back to ``rect_grid`` with a comparable cell size
    and records ``fallback_from="h3_mesh"`` in the returned metadata dict.
    """
    min_lon, min_lat, max_lon, max_lat = [float(x) for x in bbox]
    if min_lon >= max_lon or min_lat >= max_lat:
        raise ValueError(f"Invalid bbox [min_lon, min_lat, max_lon, max_lat]: {bbox}")

    region_slug = _slugify(region)
    meta: dict[str, Any] = {
        "requested_mesh_kind": mesh_kind,
        "actual_mesh_kind": mesh_kind,
        "region": region_slug,
    }

    if mesh_kind == "county":
        cells: list[dict[str, Any]] = []
        for c in US_COUNTIES_CATALOG:
            if min_lon <= c["lon"] <= max_lon and min_lat <= c["lat"] <= max_lat:
                ring = _rect_polygon_coords(c["lon"], c["lat"], c["dlon"], c["dlat"])
                cells.append({
                    "region": region_slug,
                    "location_id": c["fips"],
                    "location_kind": "county",
                    "label": c["name"],
                    "area_km2": _approx_rect_area_km2(c["lat"], c["dlon"], c["dlat"]),
                    "centroid_lon": c["lon"],
                    "centroid_lat": c["lat"],
                    "geometry_geojson": _ring_to_geojson(ring),
                    "geometry_wkt": _ring_to_wkt(ring),
                })
        if cells:
            return cells, meta
        # Fall back to rect_grid if bbox has no catalog counties
        meta["fallback_from"] = "county"
        meta["actual_mesh_kind"] = "rect_grid"
        mesh_kind = "rect_grid"

    if mesh_kind == "h3_mesh":
        if _h3 is not None:
            res = max(3, min(9, int(resolution)))
            poly = _h3.LatLngPoly([
                (min_lat, min_lon),
                (min_lat, max_lon),
                (max_lat, max_lon),
                (max_lat, min_lon),
            ])
            h3_cells = sorted(_h3.polygon_to_cells(poly, res))
            if not h3_cells:
                center_lat = (min_lat + max_lat) / 2.0
                center_lon = (min_lon + max_lon) / 2.0
                h3_cells = [_h3.latlng_to_cell(center_lat, center_lon, res)]
            out: list[dict[str, Any]] = []
            for cid in h3_cells:
                clat, clon = _h3.cell_to_latlng(cid)
                boundary = _h3.cell_to_boundary(cid)
                ring = [[round(lng, 6), round(lat, 6)] for lat, lng in boundary]
                ring.append(ring[0])
                area_km2 = round(float(_h3.cell_area(cid, unit="km^2")), 3)
                out.append({
                    "region": region_slug,
                    "location_id": str(cid),
                    "location_kind": "h3_mesh",
                    "label": f"H3 {cid}",
                    "area_km2": area_km2,
                    "centroid_lon": round(float(clon), 6),
                    "centroid_lat": round(float(clat), 6),
                    "geometry_geojson": _ring_to_geojson(ring),
                    "geometry_wkt": _ring_to_wkt(ring),
                })
            return out, meta
        # Clean fallback to rect_grid sized to approximate H3 resolution
        h3_edge_km = {4: 45.0, 5: 17.0, 6: 6.5, 7: 2.5, 8: 1.0, 9: 0.4}
        approx_km = max(float(cell_km or 0.0), h3_edge_km.get(int(resolution), 15.0))
        cell_km = approx_km
        meta["fallback_from"] = "h3_mesh"
        meta["actual_mesh_kind"] = "rect_grid"

    # Regular lat/lon km grid (`rect_grid`)
    mid_lat = (min_lat + max_lat) / 2.0
    step_km = max(1.0, float(cell_km))
    dlat = step_km / 111.32
    dlon = step_km / (111.32 * max(0.15, math.cos(math.radians(mid_lat))))

    n_lat = max(1, min(40, int(math.ceil((max_lat - min_lat) / dlat))))
    n_lon = max(1, min(40, int(math.ceil((max_lon - min_lon) / dlon))))
    actual_dlat = (max_lat - min_lat) / n_lat
    actual_dlon = (max_lon - min_lon) / n_lon

    cells = []
    for iy in range(n_lat):
        clat = min_lat + (iy + 0.5) * actual_dlat
        for ix in range(n_lon):
            clon = min_lon + (ix + 0.5) * actual_dlon
            ring = _rect_polygon_coords(clon, clat, actual_dlon, actual_dlat)
            cid = f"cell_{iy:02d}_{ix:02d}"
            cells.append({
                "region": region_slug,
                "location_id": cid,
                "location_kind": "rect_grid",
                "label": f"Grid ({clat:.2f}, {clon:.2f})",
                "area_km2": _approx_rect_area_km2(clat, actual_dlon, actual_dlat),
                "centroid_lon": round(clon, 6),
                "centroid_lat": round(clat, 6),
                "geometry_geojson": _ring_to_geojson(ring),
                "geometry_wkt": _ring_to_wkt(ring),
            })
    return cells, meta


def _parse_open_meteo_payload(
    payload: dict[str, Any] | list[dict[str, Any]],
    locations: list[dict[str, Any]],
    source_label: str,
) -> list[dict[str, Any]]:
    """Parse single- or multi-location Open-Meteo JSON into canonical hourly rows."""
    items = payload if isinstance(payload, list) else [payload]
    rows: list[dict[str, Any]] = []
    for idx, item in enumerate(items):
        loc = locations[idx] if idx < len(locations) else {
            "location_id": f"pt_{idx}",
            "location_kind": "point",
            "lat": item.get("latitude"),
            "lon": item.get("longitude"),
        }
        hourly = item.get("hourly") or {}
        times = hourly.get("time") or []
        n = len(times)

        def _col(name: str) -> list[Any]:
            vals = hourly.get(name)
            if isinstance(vals, list) and len(vals) == n:
                return vals
            return [None] * n

        temps = _col("temperature_2m")
        app_temps = _col("apparent_temperature")
        dews = _col("dew_point_2m")
        rhs = _col("relative_humidity_2m")
        precips = _col("precipitation")
        rains = _col("rain")
        snows = _col("snowfall")
        sdepths = _col("snow_depth")
        w10s = _col("wind_speed_10m")
        w10dirs = _col("wind_direction_10m")
        wgusts = _col("wind_gusts_10m")
        w100s = _col("wind_speed_100m")
        ghis = _col("shortwave_radiation")
        dnis = _col("direct_radiation")
        dhis = _col("diffuse_radiation")
        clouds = _col("cloud_cover")

        for i in range(n):
            ts = _parse_utc_timestamp(times[i])
            temp_c = _safe_float(temps[i])
            rain_mm = _safe_float(rains[i])
            w10 = _safe_float(w10s[i])
            wdir = _safe_float(w10dirs[i])
            u10, v10 = _wind_uv(w10, wdir)
            hdd, cdd = _degree_hours(temp_c)
            fzra = (
                rain_mm
                if (rain_mm is not None and rain_mm > 0.0 and temp_c is not None and temp_c <= 0.0)
                else 0.0
            )
            rows.append({
                "location_id": str(loc["location_id"]),
                "location_kind": str(loc.get("location_kind", "point")),
                "lat": float(loc["lat"]),
                "lon": float(loc["lon"]),
                "timestamp_utc": ts,
                "temp_c": temp_c,
                "apparent_temp_c": _safe_float(app_temps[i]),
                "dewpoint_c": _safe_float(dews[i]),
                "rel_humidity_pct": _safe_float(rhs[i]),
                "wind_speed_10m_ms": w10,
                "wind_dir_10m_deg": wdir,
                "wind_gusts_10m_ms": _safe_float(wgusts[i]),
                "wind_speed_100m_ms": _safe_float(w100s[i]),
                "u10_ms": u10,
                "v10_ms": v10,
                "precip_mm": _safe_float(precips[i]),
                "rain_mm": rain_mm,
                "snowfall_cm": _safe_float(snows[i]),
                "snow_depth_m": _safe_float(sdepths[i]),
                "freezing_rain_mm": fzra,
                "ghi_w_m2": _safe_float(ghis[i]),
                "dni_w_m2": _safe_float(dnis[i]),
                "dhi_w_m2": _safe_float(dhis[i]),
                "cloud_cover_pct": _safe_float(clouds[i]),
                "hdd_18c": hdd,
                "cdd_18c": cdd,
                "is_gap_filled": False,
                "source": source_label,
            })
    return rows


def fetch_open_meteo_batch(
    locations: list[dict[str, Any]],
    start_date: str,
    end_date: str,
    *,
    include_forecast: bool = False,
    api_key: str | None = None,
    batch_size: int = 50,
    http_client: httpx.Client | None = None,
) -> list[dict[str, Any]]:
    """Fetch hourly weather from Open-Meteo Archive (or Forecast) in multi-location batches."""
    if not locations:
        return []

    key = api_key or os.environ.get("OPEN_METEO_API_KEY") or None
    if include_forecast:
        base_url = OPEN_METEO_COMMERCIAL_FORECAST_URL if key else OPEN_METEO_FORECAST_URL
        source_label = "open_meteo_forecast"
    else:
        base_url = OPEN_METEO_COMMERCIAL_ARCHIVE_URL if key else OPEN_METEO_ARCHIVE_URL
        source_label = "open_meteo_archive"

    all_rows: list[dict[str, Any]] = []
    owns_client = http_client is None
    client = http_client or httpx.Client(timeout=60.0)
    try:
        for i in range(0, len(locations), max(1, batch_size)):
            chunk = locations[i : i + max(1, batch_size)]
            params: dict[str, Any] = {
                "latitude": ",".join(f"{float(loc['lat']):.5f}" for loc in chunk),
                "longitude": ",".join(f"{float(loc['lon']):.5f}" for loc in chunk),
                "start_date": start_date,
                "end_date": end_date,
                "hourly": ",".join(OPEN_METEO_HOURLY_VARS),
                "wind_speed_unit": "ms",
                "timezone": "UTC",
            }
            if key:
                params["apikey"] = key
            resp = client.get(base_url, params=params)
            resp.raise_for_status()
            payload = resp.json()
            all_rows.extend(_parse_open_meteo_payload(payload, chunk, source_label))
    finally:
        if owns_client:
            client.close()
    return all_rows


def parse_iem_asos_csv(
    csv_text: str,
    *,
    station_id: str,
    lat: float,
    lon: float,
) -> list[dict[str, Any]]:
    """Parse Iowa Environmental Mesonet ASOS CSV text into UTC hourly rows."""
    lines = [ln for ln in csv_text.splitlines() if ln.strip() and not ln.startswith("#")]
    if not lines:
        return []
    reader = csv.DictReader(io.StringIO("\n".join(lines)))

    # Aggregate sub-hourly observations to the top of each UTC hour.
    buckets: dict[datetime, list[dict[str, Any]]] = {}
    for raw in reader:
        valid = raw.get("valid") or raw.get("timestamp_utc") or raw.get("time")
        if not valid:
            continue
        dt = _parse_utc_timestamp(valid).replace(minute=0, second=0, microsecond=0)
        tmpc = _safe_float(raw.get("tmpc"))
        if tmpc is None:
            tmpf = _safe_float(raw.get("tmpf"))
            if tmpf is not None:
                tmpc = (tmpf - 32.0) * 5.0 / 9.0
        dwpc = _safe_float(raw.get("dwpc"))
        if dwpc is None:
            dwpf = _safe_float(raw.get("dwpf"))
            if dwpf is not None:
                dwpc = (dwpf - 32.0) * 5.0 / 9.0
        relh = _safe_float(raw.get("relh"))
        sknt = _safe_float(raw.get("sknt"))
        w10 = round(sknt * 0.514444, 4) if sknt is not None else _safe_float(raw.get("wind_speed_10m_ms"))
        wdir = _safe_float(raw.get("drct"))
        gust_kt = _safe_float(raw.get("gust"))
        gust_ms = round(gust_kt * 0.514444, 4) if gust_kt is not None else None
        p01i = _safe_float(raw.get("p01i"))
        precip_mm = round(p01i * 25.4, 4) if p01i is not None else _safe_float(raw.get("precip_mm"))
        wxcodes = str(raw.get("wxcodes") or "").upper()
        is_fzra = "FZRA" in wxcodes or "FZDZ" in wxcodes
        is_snow = "SN" in wxcodes and not is_fzra
        buckets.setdefault(dt, []).append({
            "temp_c": tmpc,
            "dewpoint_c": dwpc,
            "rel_humidity_pct": relh,
            "wind_speed_10m_ms": w10,
            "wind_dir_10m_deg": wdir,
            "wind_gusts_10m_ms": gust_ms,
            "precip_mm": precip_mm,
            "is_fzra": is_fzra,
            "is_snow": is_snow,
        })

    def _mean(vals: list[float | None]) -> float | None:
        clean = [v for v in vals if v is not None]
        return round(sum(clean) / len(clean), 4) if clean else None

    def _max(vals: list[float | None]) -> float | None:
        clean = [v for v in vals if v is not None]
        return round(max(clean), 4) if clean else None

    rows: list[dict[str, Any]] = []
    for dt in sorted(buckets):
        obs = buckets[dt]
        temp_c = _mean([o["temp_c"] for o in obs])
        dew_c = _mean([o["dewpoint_c"] for o in obs])
        rh = _mean([o["rel_humidity_pct"] for o in obs])
        w10 = _mean([o["wind_speed_10m_ms"] for o in obs])
        wdir = _mean([o["wind_dir_10m_deg"] for o in obs])
        gust = _max([o["wind_gusts_10m_ms"] for o in obs])
        precip = _max([o["precip_mm"] for o in obs]) or 0.0
        any_fzra = any(o["is_fzra"] for o in obs)
        any_snow = any(o["is_snow"] for o in obs)
        u10, v10 = _wind_uv(w10, wdir)
        hdd, cdd = _degree_hours(temp_c)

        if any_fzra or (precip > 0.0 and temp_c is not None and temp_c <= 0.0 and not any_snow):
            fzra_mm = precip
            rain_mm = precip
            snow_cm = 0.0
        elif any_snow:
            fzra_mm = 0.0
            rain_mm = 0.0
            snow_cm = round(precip, 4)  # ~10:1 liquid-to-snow ratio -> 1 mm SWE ~= 1 cm snow
        else:
            fzra_mm = 0.0
            rain_mm = precip
            snow_cm = 0.0

        rows.append({
            "location_id": station_id,
            "location_kind": "station",
            "lat": lat,
            "lon": lon,
            "timestamp_utc": dt,
            "temp_c": temp_c,
            "apparent_temp_c": temp_c,
            "dewpoint_c": dew_c,
            "rel_humidity_pct": rh,
            "wind_speed_10m_ms": w10,
            "wind_dir_10m_deg": wdir,
            "wind_gusts_10m_ms": gust,
            "wind_speed_100m_ms": None,
            "u10_ms": u10,
            "v10_ms": v10,
            "precip_mm": precip,
            "rain_mm": rain_mm,
            "snowfall_cm": snow_cm,
            "snow_depth_m": None,
            "freezing_rain_mm": fzra_mm,
            "ghi_w_m2": None,
            "dni_w_m2": None,
            "dhi_w_m2": None,
            "cloud_cover_pct": None,
            "hdd_18c": hdd,
            "cdd_18c": cdd,
            "is_gap_filled": False,
            "source": "iem_asos",
        })
    return rows


def fetch_iem_asos_station(
    station_id: str,
    start_date: str,
    end_date: str,
    *,
    lat: float | None = None,
    lon: float | None = None,
    http_client: httpx.Client | None = None,
) -> list[dict[str, Any]]:
    """Fetch official hourly/sub-hourly ASOS observations from Iowa Environmental Mesonet."""
    icao, iem_id = normalize_station_id(station_id)
    meta = STATION_CATALOG.get(icao, {})
    slat = lat if lat is not None else float(meta.get("lat", 0.0))
    slon = lon if lon is not None else float(meta.get("lon", 0.0))

    d_start = date.fromisoformat(start_date)
    d_end = date.fromisoformat(end_date) + timedelta(days=1)

    params = [
        ("station", iem_id),
        ("data", "tmpc"),
        ("data", "dwpc"),
        ("data", "relh"),
        ("data", "drct"),
        ("data", "sknt"),
        ("data", "gust"),
        ("data", "p01i"),
        ("data", "wxcodes"),
        ("year1", str(d_start.year)),
        ("month1", str(d_start.month)),
        ("day1", str(d_start.day)),
        ("year2", str(d_end.year)),
        ("month2", str(d_end.month)),
        ("day2", str(d_end.day)),
        ("tz", "Etc/UTC"),
        ("format", "onlycomma"),
        ("latlon", "no"),
        ("elev", "no"),
        ("missing", "M"),
        ("trace", "0.0001"),
        ("direct", "no"),
    ]

    owns_client = http_client is None
    client = http_client or httpx.Client(timeout=60.0)
    try:
        resp = client.get(IEM_ASOS_URL, params=params)
        resp.raise_for_status()
        return parse_iem_asos_csv(resp.text, station_id=icao, lat=slat, lon=slon)
    finally:
        if owns_client:
            client.close()


def combine_asos_and_open_meteo(
    asos_rows: list[dict[str, Any]],
    om_rows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Join IEM ASOS observations with Open-Meteo irradiance/snow/cloud on UTC hour.

    ASOS observations remain ground truth for station temperature, humidity, wind,
    and weather codes; Open-Meteo supplies solar irradiance (GHI/DNI/DHI), cloud
    cover, snowfall/snow depth, and gap-fills any missing ASOS hours
    (flagged ``is_gap_filled = True``).
    """
    asos_by_ts = {r["timestamp_utc"]: r for r in asos_rows}
    om_by_ts = {r["timestamp_utc"]: r for r in om_rows}
    all_ts = sorted(set(asos_by_ts) | set(om_by_ts))

    combined: list[dict[str, Any]] = []
    for ts in all_ts:
        a = asos_by_ts.get(ts)
        o = om_by_ts.get(ts)
        if a is not None and o is not None:
            merged = dict(a)
            for col in ("ghi_w_m2", "dni_w_m2", "dhi_w_m2", "cloud_cover_pct", "snow_depth_m", "wind_speed_100m_ms"):
                if merged.get(col) is None and o.get(col) is not None:
                    merged[col] = o[col]
            if (merged.get("snowfall_cm") is None or merged["snowfall_cm"] == 0.0) and (o.get("snowfall_cm") or 0.0) > 0.0:
                merged["snowfall_cm"] = o["snowfall_cm"]
            if merged.get("apparent_temp_c") is None and o.get("apparent_temp_c") is not None:
                merged["apparent_temp_c"] = o["apparent_temp_c"]
            merged["is_gap_filled"] = False
            merged["source"] = "combined"
            combined.append(merged)
        elif a is not None:
            merged = dict(a)
            merged["source"] = "combined"
            combined.append(merged)
        elif o is not None:
            merged = dict(o)
            merged["is_gap_filled"] = True
            merged["source"] = "combined"
            combined.append(merged)
    return combined


def load_local_csv_weather(
    csv_path: str | Path,
    *,
    location_id: str = "LOCAL",
    lat: float = 0.0,
    lon: float = 0.0,
) -> list[dict[str, Any]]:
    """Load an offline CSV or Parquet weather file into canonical UTC hourly rows."""
    path = Path(csv_path)
    if not path.exists():
        raise FileNotFoundError(f"Weather file not found: {path}")

    if path.suffix.lower() == ".parquet":
        tbl = pq.read_table(path)
        raw_rows = tbl.to_pylist()
    else:
        with path.open("r", encoding="utf-8") as fh:
            raw_rows = list(csv.DictReader(fh))

    rows: list[dict[str, Any]] = []
    for raw in raw_rows:
        norm = {k.strip().lower(): v for k, v in raw.items() if k is not None}
        ts_val = (
            norm.get("timestamp_utc")
            or norm.get("timestamp")
            or norm.get("valid")
            or norm.get("datetime")
            or norm.get("time")
        )
        if not ts_val:
            continue
        dt = _parse_utc_timestamp(ts_val)
        temp_c = _safe_float(norm.get("temp_c") or norm.get("temperature_2m") or norm.get("tmpc"))
        if temp_c is None and norm.get("tmpf") is not None:
            tf = _safe_float(norm.get("tmpf"))
            if tf is not None:
                temp_c = (tf - 32.0) * 5.0 / 9.0
        w10 = _safe_float(norm.get("wind_speed_10m_ms") or norm.get("wind_speed_10m"))
        wdir = _safe_float(norm.get("wind_dir_10m_deg") or norm.get("wind_direction_10m") or norm.get("drct"))
        u10, v10 = _wind_uv(w10, wdir)
        hdd, cdd = _degree_hours(temp_c)
        rain_mm = _safe_float(norm.get("rain_mm") or norm.get("rain")) or 0.0
        precip_mm = _safe_float(norm.get("precip_mm") or norm.get("precipitation")) or rain_mm
        fzra_mm = _safe_float(norm.get("freezing_rain_mm"))
        if fzra_mm is None:
            fzra_mm = rain_mm if (temp_c is not None and temp_c <= 0.0 and rain_mm > 0.0) else 0.0

        rows.append({
            "location_id": str(norm.get("location_id") or location_id),
            "location_kind": str(norm.get("location_kind") or "station"),
            "lat": _safe_float(norm.get("lat")) or lat,
            "lon": _safe_float(norm.get("lon")) or lon,
            "timestamp_utc": dt,
            "temp_c": temp_c,
            "apparent_temp_c": _safe_float(norm.get("apparent_temp_c") or norm.get("apparent_temperature")) or temp_c,
            "dewpoint_c": _safe_float(norm.get("dewpoint_c") or norm.get("dew_point_2m") or norm.get("dwpc")),
            "rel_humidity_pct": _safe_float(norm.get("rel_humidity_pct") or norm.get("relative_humidity_2m") or norm.get("relh")),
            "wind_speed_10m_ms": w10,
            "wind_dir_10m_deg": wdir,
            "wind_gusts_10m_ms": _safe_float(norm.get("wind_gusts_10m_ms") or norm.get("wind_gusts_10m")),
            "wind_speed_100m_ms": _safe_float(norm.get("wind_speed_100m_ms") or norm.get("wind_speed_100m")),
            "u10_ms": u10,
            "v10_ms": v10,
            "precip_mm": precip_mm,
            "rain_mm": rain_mm,
            "snowfall_cm": _safe_float(norm.get("snowfall_cm") or norm.get("snowfall")) or 0.0,
            "snow_depth_m": _safe_float(norm.get("snow_depth_m") or norm.get("snow_depth")),
            "freezing_rain_mm": fzra_mm,
            "ghi_w_m2": _safe_float(norm.get("ghi_w_m2") or norm.get("shortwave_radiation") or norm.get("ghi")),
            "dni_w_m2": _safe_float(norm.get("dni_w_m2") or norm.get("direct_radiation") or norm.get("dni")),
            "dhi_w_m2": _safe_float(norm.get("dhi_w_m2") or norm.get("diffuse_radiation") or norm.get("dhi")),
            "cloud_cover_pct": _safe_float(norm.get("cloud_cover_pct") or norm.get("cloud_cover")),
            "hdd_18c": hdd,
            "cdd_18c": cdd,
            "is_gap_filled": False,
            "source": "local_csv",
        })
    return rows


def _write_hive_hourly_parquet(
    rows: list[dict[str, Any]],
    *,
    region: str,
    cache_dir: Path,
) -> Path:
    """Write canonical hourly rows to Hive-partitioned Parquet under ``hourly/region=<region>/year_month=<YYYY-MM>/part.parquet``."""
    region_slug = _slugify(region)
    region_dir = cache_dir / "hourly" / f"region={region_slug}"
    region_dir.mkdir(parents=True, exist_ok=True)

    by_ym: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        ym = row["timestamp_utc"].strftime("%Y-%m")
        by_ym.setdefault(ym, []).append(row)

    for ym, ym_rows in sorted(by_ym.items()):
        ym_dir = region_dir / f"year_month={ym}"
        ym_dir.mkdir(parents=True, exist_ok=True)
        part_path = ym_dir / "part.parquet"
        table = pa.Table.from_pylist(ym_rows, schema=HOURLY_SCHEMA)
        if part_path.exists():
            existing = pq.ParquetFile(part_path).read()
            combined = pa.concat_tables([existing, table])
            # Deduplicate by (location_id, timestamp_utc) keeping latest fetched row
            seen: dict[tuple[str, Any], dict[str, Any]] = {}
            for r in combined.to_pylist():
                seen[(r["location_id"], r["timestamp_utc"])] = r
            deduped = [seen[k] for k in sorted(seen.keys())]
            table = pa.Table.from_pylist(deduped, schema=HOURLY_SCHEMA)
        pq.write_table(table, part_path, compression="snappy")

    _update_manifest(cache_dir, region_slug, rows)
    return region_dir


def _write_mesh_cells_parquet(
    cells: list[dict[str, Any]],
    *,
    region: str,
    cache_dir: Path,
) -> Path:
    region_slug = _slugify(region)
    cell_dir = cache_dir / "mesh_cells" / f"region={region_slug}"
    cell_dir.mkdir(parents=True, exist_ok=True)
    out_path = cell_dir / "cells.parquet"
    table = pa.Table.from_pylist(cells, schema=MESH_CELLS_SCHEMA)
    pq.write_table(table, out_path, compression="snappy")
    return out_path


def _update_manifest(cache_dir: Path, region: str, rows: list[dict[str, Any]]) -> None:
    manifest_path = cache_dir / "manifest.json"
    manifest: dict[str, Any] = {"regions": {}}
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            manifest = {"regions": {}}
    regions = manifest.setdefault("regions", {})
    if rows:
        timestamps = sorted(r["timestamp_utc"] for r in rows)
        loc_ids = sorted({r["location_id"] for r in rows})
        kinds = sorted({r["location_kind"] for r in rows})
        sources = sorted({r["source"] for r in rows})
        prev = regions.get(region, {})
        start_iso = min(timestamps[0].isoformat(), prev["start_utc"]) if prev.get("start_utc") else timestamps[0].isoformat()
        end_iso = max(timestamps[-1].isoformat(), prev["end_utc"]) if prev.get("end_utc") else timestamps[-1].isoformat()
        regions[region] = {
            "region": region,
            "start_utc": start_iso,
            "end_utc": end_iso,
            "location_count": max(len(loc_ids), int(prev.get("location_count", 0))),
            "location_kinds": kinds,
            "sources": sources,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")


def fetch_hourly_weather(
    *,
    station_id: str | None = None,
    lat: float | None = None,
    lon: float | None = None,
    start_date: str,
    end_date: str,
    source: WeatherSource = "combined",
    csv_path: str | Path | None = None,
    cache_dir: str | Path | None = None,
    include_forecast: bool = False,
    region: str | None = None,
    api_key: str | None = None,
    http_client: httpx.Client | None = None,
) -> Path:
    """Fetch (or read cached) UTC hourly weather Parquet with temp, humidity,
    wind, precip/snow, and solar irradiance (GHI/DNI/DHI).

    Returns the Hive-partitioned region directory ``<cache_dir>/hourly/region=<region>``.
    """
    cdir = resolve_cache_dir(cache_dir)

    if station_id:
        icao, _iem = normalize_station_id(station_id)
        meta = STATION_CATALOG.get(icao, {})
        slat = lat if lat is not None else meta.get("lat")
        slon = lon if lon is not None else meta.get("lon")
        loc_id = icao
        loc_kind = "station"
        region_slug = _slugify(region or f"station_{icao}")
    else:
        if lat is None or lon is None:
            if source != "local_csv":
                raise ValueError("Provide either station_id or (lat, lon)")
            slat, slon = 0.0, 0.0
        else:
            slat, slon = float(lat), float(lon)
        loc_id = f"pt_{slat:.4f}_{slon:.4f}"
        loc_kind = "point"
        region_slug = _slugify(region or loc_id)

    if source == "local_csv":
        if not csv_path:
            raise ValueError("csv_path is required when source='local_csv'")
        rows = load_local_csv_weather(
            csv_path,
            location_id=loc_id,
            lat=float(slat or 0.0),
            lon=float(slon or 0.0),
        )
    elif source == "iem_asos":
        if not station_id:
            raise ValueError("station_id is required when source='iem_asos'")
        rows = fetch_iem_asos_station(
            station_id,
            start_date,
            end_date,
            lat=slat,
            lon=slon,
            http_client=http_client,
        )
    elif source == "open_meteo":
        if slat is None or slon is None:
            raise ValueError(f"Coordinates unknown for station {station_id}; pass lat and lon")
        rows = fetch_open_meteo_batch(
            [{"location_id": loc_id, "location_kind": loc_kind, "lat": slat, "lon": slon}],
            start_date,
            end_date,
            include_forecast=include_forecast,
            api_key=api_key,
            http_client=http_client,
        )
    elif source == "combined":
        if station_id:
            asos_rows = fetch_iem_asos_station(
                station_id,
                start_date,
                end_date,
                lat=slat,
                lon=slon,
                http_client=http_client,
            )
            if slat is not None and slon is not None:
                om_rows = fetch_open_meteo_batch(
                    [{"location_id": loc_id, "location_kind": loc_kind, "lat": slat, "lon": slon}],
                    start_date,
                    end_date,
                    include_forecast=include_forecast,
                    api_key=api_key,
                    http_client=http_client,
                )
                rows = combine_asos_and_open_meteo(asos_rows, om_rows)
            else:
                rows = asos_rows
        else:
            rows = fetch_open_meteo_batch(
                [{"location_id": loc_id, "location_kind": loc_kind, "lat": slat, "lon": slon}],
                start_date,
                end_date,
                include_forecast=include_forecast,
                api_key=api_key,
                http_client=http_client,
            )
    else:
        raise ValueError(f"Unsupported weather source: {source!r}")

    # Also write a point cell record so mesh_cells always covers stations too.
    if slat is not None and slon is not None:
        ring = _rect_polygon_coords(float(slon), float(slat), 0.15, 0.12)
        _write_mesh_cells_parquet(
            [{
                "region": region_slug,
                "location_id": loc_id,
                "location_kind": loc_kind,
                "label": STATION_CATALOG.get(loc_id, {}).get("name", loc_id),
                "area_km2": _approx_rect_area_km2(float(slat), 0.15, 0.12),
                "centroid_lon": float(slon),
                "centroid_lat": float(slat),
                "geometry_geojson": _ring_to_geojson(ring),
                "geometry_wkt": _ring_to_wkt(ring),
            }],
            region=region_slug,
            cache_dir=cdir,
        )

    return _write_hive_hourly_parquet(rows, region=region_slug, cache_dir=cdir)


def fetch_mesh_weather(
    *,
    bbox: list[float] | tuple[float, float, float, float],
    start_date: str,
    end_date: str,
    mesh_kind: MeshKind = "rect_grid",
    resolution: int = 6,
    cell_km: float = 25.0,
    include_forecast: bool = False,
    region: str = "mesh_region",
    cache_dir: str | Path | None = None,
    api_key: str | None = None,
    http_client: httpx.Client | None = None,
) -> dict[str, Any]:
    """Generate mesh polygons, batch-fetch Open-Meteo hourly data, and cache Parquet."""
    cdir = resolve_cache_dir(cache_dir)
    region_slug = _slugify(region)
    cells, meta = generate_mesh_cells(
        bbox=bbox,
        mesh_kind=mesh_kind,
        resolution=resolution,
        cell_km=cell_km,
        region=region_slug,
    )
    cells_path = _write_mesh_cells_parquet(cells, region=region_slug, cache_dir=cdir)

    locations = [
        {
            "location_id": c["location_id"],
            "location_kind": c["location_kind"],
            "lat": c["centroid_lat"],
            "lon": c["centroid_lon"],
        }
        for c in cells
    ]
    rows = fetch_open_meteo_batch(
        locations,
        start_date,
        end_date,
        include_forecast=include_forecast,
        api_key=api_key,
        http_client=http_client,
    )
    hourly_dir = _write_hive_hourly_parquet(rows, region=region_slug, cache_dir=cdir)
    return {
        "region": region_slug,
        "mesh_kind": meta["actual_mesh_kind"],
        "fallback_from": meta.get("fallback_from"),
        "cell_count": len(cells),
        "row_count": len(rows),
        "cells_path": str(cells_path),
        "hourly_dir": str(hourly_dir),
    }


def build_event_accumulation(
    *,
    region: str,
    event_start_utc: str,
    event_end_utc: str,
    cache_dir: str | Path | None = None,
    conn: duckdb.DuckDBPyConnection | None = None,
) -> dict[str, Any]:
    """Compute running cumulative storm metrics over ``[event_start_utc, event_end_utc]``
    using DuckDB window functions and persist ``event_cumulative/region=<region>/part.parquet``.
    """
    cdir = resolve_cache_dir(cache_dir)
    region_slug = _slugify(region)
    hourly_glob = cdir / "hourly" / f"region={region_slug}" / "**" / "*.parquet"
    parquet_files = list((cdir / "hourly" / f"region={region_slug}").glob("**/*.parquet"))
    if not parquet_files:
        raise FileNotFoundError(f"No cached hourly weather found for region {region_slug!r}")

    start_dt = _parse_utc_timestamp(event_start_utc).isoformat()
    end_dt = _parse_utc_timestamp(event_end_utc).isoformat()

    out_dir = cdir / "event_cumulative" / f"region={region_slug}"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "part.parquet"

    owns_conn = conn is None
    db = conn or duckdb.connect(":memory:")
    try:
        db.execute("SET TimeZone = 'UTC'")
        glob_sql = str(hourly_glob).replace("'", "''")
        out_sql = str(out_path).replace("'", "''")
        sql = f"""
        COPY (
            SELECT
                '{region_slug}' AS region,
                location_id,
                location_kind,
                lat,
                lon,
                timestamp_utc,
                temp_c,
                wind_gusts_10m_ms,
                u10_ms,
                v10_ms,
                ghi_w_m2,
                SUM(COALESCE(snowfall_cm, 0.0)) OVER (
                    PARTITION BY location_id ORDER BY timestamp_utc
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS cum_snowfall_cm,
                SUM(COALESCE(freezing_rain_mm, 0.0)) OVER (
                    PARTITION BY location_id ORDER BY timestamp_utc
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS cum_freezing_rain_mm,
                SUM(COALESCE(precip_mm, 0.0)) OVER (
                    PARTITION BY location_id ORDER BY timestamp_utc
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS cum_precip_mm,
                SUM(CASE WHEN temp_c IS NOT NULL AND temp_c <= 0.0 THEN 1 ELSE 0 END) OVER (
                    PARTITION BY location_id ORDER BY timestamp_utc
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS cum_freezing_hours,
                MIN(temp_c) OVER (
                    PARTITION BY location_id ORDER BY timestamp_utc
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS running_min_temp_c,
                MAX(COALESCE(wind_gusts_10m_ms, wind_speed_10m_ms, 0.0)) OVER (
                    PARTITION BY location_id ORDER BY timestamp_utc
                    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS running_max_gust_ms
            FROM read_parquet('{glob_sql}', hive_partitioning=true)
            WHERE timestamp_utc >= TIMESTAMPTZ '{start_dt}'
              AND timestamp_utc <= TIMESTAMPTZ '{end_dt}'
            ORDER BY location_id, timestamp_utc
        ) TO '{out_sql}' (FORMAT PARQUET, COMPRESSION SNAPPY)
        """
        db.execute(sql)
        summary = db.execute(
            f"""
            SELECT
                COUNT(*) AS row_count,
                COUNT(DISTINCT location_id) AS location_count,
                MAX(cum_snowfall_cm) AS max_cum_snowfall_cm,
                MAX(cum_freezing_rain_mm) AS max_cum_freezing_rain_mm,
                MIN(running_min_temp_c) AS min_temp_c,
                MAX(running_max_gust_ms) AS max_gust_ms
            FROM read_parquet('{out_sql}')
            """
        ).fetchone()
    finally:
        if owns_conn:
            db.close()

    return {
        "region": region_slug,
        "event_start_utc": start_dt,
        "event_end_utc": end_dt,
        "path": str(out_path),
        "row_count": int(summary[0] or 0),
        "location_count": int(summary[1] or 0),
        "max_cum_snowfall_cm": float(summary[2]) if summary[2] is not None else 0.0,
        "max_cum_freezing_rain_mm": float(summary[3]) if summary[3] is not None else 0.0,
        "min_temp_c": float(summary[4]) if summary[4] is not None else None,
        "max_gust_ms": float(summary[5]) if summary[5] is not None else 0.0,
    }


def _point_in_ring(lon: float, lat: float, ring: list[list[float]]) -> bool:
    """Ray-casting point-in-polygon check for simple GeoJSON linear rings."""
    inside = False
    n = len(ring)
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        intersect = ((yi > lat) != (yj > lat)) and (
            lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi
        )
        if intersect:
            inside = not inside
        j = i
    return inside


def aggregate_load_to_mesh(
    *,
    region: str,
    source_table: str,
    value_col: str,
    conn: duckdb.DuckDBPyConnection,
    cache_dir: str | Path | None = None,
    lat_col: str = "lat",
    lon_col: str = "lon",
) -> dict[str, Any]:
    """Spatially aggregate point load/forecast rows from ``source_table`` into
    ``mesh_cells`` for ``region`` for privacy-preserving choropleths.
    """
    cdir = resolve_cache_dir(cache_dir)
    region_slug = _slugify(region)
    cells_path = cdir / "mesh_cells" / f"region={region_slug}" / "cells.parquet"
    if not cells_path.exists():
        raise FileNotFoundError(f"No mesh cells cached for region {region_slug!r}")

    cells = pq.ParquetFile(cells_path).read().to_pylist()
    parsed_cells = []
    for c in cells:
        gj = json.loads(c["geometry_geojson"])
        ring = gj["coordinates"][0]
        lons = [p[0] for p in ring]
        lats = [p[1] for p in ring]
        parsed_cells.append({
            **c,
            "_ring": ring,
            "_bbox": (min(lons), min(lats), max(lons), max(lats)),
            "entity_count": 0,
            "total_value": 0.0,
        })

    # Validate SQL identifiers strictly to prevent injection
    ident_re = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*$")
    for label, ident in [("source_table", source_table), ("value_col", value_col), ("lat_col", lat_col), ("lon_col", lon_col)]:
        if not ident_re.match(ident):
            raise ValueError(f"Invalid SQL identifier for {label}: {ident!r}")

    pts = conn.execute(
        f"SELECT {lat_col}, {lon_col}, {value_col} FROM {source_table} "
        f"WHERE {lat_col} IS NOT NULL AND {lon_col} IS NOT NULL AND {value_col} IS NOT NULL"
    ).fetchall()

    matched = 0
    for plat, plon, pval in pts:
        plat_f = float(plat)
        plon_f = float(plon)
        pval_f = float(pval)
        target = None
        for c in parsed_cells:
            mnx, mny, mxx, mxy = c["_bbox"]
            if mnx <= plon_f <= mxx and mny <= plat_f <= mxy and _point_in_ring(plon_f, plat_f, c["_ring"]):
                target = c
                break
        if target is not None:
            target["entity_count"] += 1
            target["total_value"] += pval_f
            matched += 1

    out_rows = []
    for c in parsed_cells:
        area = max(0.01, float(c["area_km2"] or 1.0))
        total = round(c["total_value"], 4)
        out_rows.append({
            "region": region_slug,
            "location_id": c["location_id"],
            "label": c["label"],
            "area_km2": area,
            "entity_count": int(c["entity_count"]),
            "load_kw": total,
            "load_kw_per_km2": round(total / area, 4),
        })

    out_dir = cdir / "load_mesh" / f"region={region_slug}"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "load.parquet"
    pq.write_table(pa.Table.from_pylist(out_rows), out_path, compression="snappy")

    return {
        "region": region_slug,
        "source_table": source_table,
        "value_col": value_col,
        "matched_points": matched,
        "total_points": len(pts),
        "cell_count": len(out_rows),
        "path": str(out_path),
        "cells": out_rows,
    }


_NEXRAD_HTTP_CLIENT: httpx.Client | None = None


def _get_nexrad_http_client() -> httpx.Client:
    """Return a shared pooled HTTP client for IEM NEXRAD (avoids repeated TLS handshakes)."""
    global _NEXRAD_HTTP_CLIENT
    if _NEXRAD_HTTP_CLIENT is None or _NEXRAD_HTTP_CLIENT.is_closed:
        _NEXRAD_HTTP_CLIENT = httpx.Client(
            timeout=15.0,
            follow_redirects=True,
            limits=httpx.Limits(max_connections=16, max_keepalive_connections=12),
        )
    return _NEXRAD_HTTP_CLIENT


def count_cached_nexrad_tiles(cache_dir: str | Path | None = None) -> int:
    """Count locally cached NEXRAD radar PNG tiles/frames under ``<cache_dir>``."""
    base = resolve_cache_dir(cache_dir)
    total = 0
    for sub in ("nexrad", "nexrad_frames"):
        d = base / sub
        if d.is_dir():
            total += sum(1 for _ in d.rglob("*.png"))
    return total


def _quantize_nexrad_5min(ts_input: str) -> datetime:
    s = str(ts_input or "").strip()
    if not s:
        return datetime(2021, 2, 15, 12, 0, tzinfo=timezone.utc)
    if " " in s and "T" not in s:
        s = s.replace(" ", "T")
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    step = 5 * 60
    snapped_epoch = round(dt.timestamp() / step) * step
    return datetime.fromtimestamp(snapped_epoch, tz=timezone.utc)


def _tile_to_mercator_bbox(x: int, y: int, z: int) -> tuple[float, float, float, float]:
    earth_half = 20037508.342789244
    n = float(1 << z)
    tile_size = (2.0 * earth_half) / n
    min_x = -earth_half + x * tile_size
    max_x = min_x + tile_size
    max_y = earth_half - y * tile_size
    min_y = max_y - tile_size
    return min_x, min_y, max_x, max_y


def fetch_nexrad_frame(
    bbox: tuple[float, float, float, float] | list[float],
    timestamp_utc: str,
    *,
    width: int = 768,
    height: int = 512,
    cache_dir: str | Path | None = None,
    http_client: httpx.Client | None = None,
) -> tuple[bytes, str, bool]:
    """Fetch a single regional IEM Historical NEXRAD WMS PNG (EPSG:4326) with
    permanent local disk caching and pooled keep-alive HTTP connections.

    One regional PNG replaces 16–25 individual map tiles per timestep for 10x+
    faster animation playback.
    """
    west, south, east, north = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
    w = max(128, min(1280, int(width)))
    h = max(128, min(1024, int(height)))
    snapped = _quantize_nexrad_5min(timestamp_utc)
    day_str = snapped.strftime("%Y-%m-%d")
    hhmm = snapped.strftime("%H%M")
    iso_ts = snapped.strftime("%Y-%m-%dT%H:%M:00Z")

    bbox_key = f"{west:.1f}_{south:.1f}_{east:.1f}_{north:.1f}_{w}x{h}".replace("-", "m")
    frame_path = resolve_cache_dir(cache_dir) / "nexrad_frames" / bbox_key / day_str / f"{hhmm}.png"
    if frame_path.is_file() and frame_path.stat().st_size > 0:
        return frame_path.read_bytes(), "image/png", True

    url = (
        "https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q-t.cgi"
        "?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap"
        "&LAYERS=nexrad-n0q-wmst&STYLES=&FORMAT=image/png&TRANSPARENT=true"
        f"&SRS=EPSG:4326&WIDTH={w}&HEIGHT={h}"
        f"&TIME={iso_ts}&BBOX={west:.4f},{south:.4f},{east:.4f},{north:.4f}"
    )

    client = http_client or _get_nexrad_http_client()
    resp = client.get(url)
    resp.raise_for_status()
    data = resp.content

    frame_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = frame_path.with_suffix(".png.tmp")
    tmp_path.write_bytes(data)
    tmp_path.replace(frame_path)
    return data, "image/png", False


def prefetch_nexrad_frames(
    bbox: tuple[float, float, float, float] | list[float],
    timestamps_utc: list[str],
    *,
    width: int = 768,
    height: int = 512,
    cache_dir: str | Path | None = None,
    max_workers: int = 8,
) -> dict[str, int]:
    """Warm multiple NEXRAD regional frames onto local disk in parallel."""
    from concurrent.futures import ThreadPoolExecutor

    unique_ts = list(dict.fromkeys(str(t) for t in (timestamps_utc or []) if t))[:24]
    if not unique_ts:
        return {"requested": 0, "hits": 0, "fetched": 0, "errors": 0}

    hits = 0
    fetched = 0
    errors = 0

    def _one(ts: str) -> tuple[bool, bool]:
        try:
            _, _, hit = fetch_nexrad_frame(bbox, ts, width=width, height=height, cache_dir=cache_dir)
            return True, hit
        except Exception:
            return False, False

    with ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(unique_ts)))) as pool:
        for ok, hit in pool.map(_one, unique_ts):
            if not ok:
                errors += 1
            elif hit:
                hits += 1
            else:
                fetched += 1
    return {"requested": len(unique_ts), "hits": hits, "fetched": fetched, "errors": errors}


def fetch_nexrad_tile(
    z: int,
    x: int,
    y: int,
    timestamp_utc: str,
    *,
    cache_dir: str | Path | None = None,
    http_client: httpx.Client | None = None,
) -> tuple[bytes, str, bool]:
    """Fetch an IEM Historical NEXRAD WMS PNG tile with permanent local disk caching.

    Returns ``(png_bytes, "image/png", cache_hit)``.
    Cache layout: ``<cache_dir>/nexrad/<YYYY-MM-DD>/<HHMM>/<z>_<x>_<y>.png``.
    """
    zi, xi, yi = int(z), int(x), int(y)
    if not (0 <= zi <= 14):
        raise ValueError(f"Invalid tile zoom z={zi}")
    snapped = _quantize_nexrad_5min(timestamp_utc)
    day_str = snapped.strftime("%Y-%m-%d")
    hhmm = snapped.strftime("%H%M")
    iso_ts = snapped.strftime("%Y-%m-%dT%H:%M:00Z")

    tile_path = resolve_cache_dir(cache_dir) / "nexrad" / day_str / hhmm / f"{zi}_{xi}_{yi}.png"
    if tile_path.is_file() and tile_path.stat().st_size > 0:
        return tile_path.read_bytes(), "image/png", True

    min_x, min_y, max_x, max_y = _tile_to_mercator_bbox(xi, yi, zi)
    bbox = f"{min_x:.2f},{min_y:.2f},{max_x:.2f},{max_y:.2f}"
    url = (
        "https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q-t.cgi"
        "?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap"
        "&LAYERS=nexrad-n0q-wmst&STYLES=&FORMAT=image/png&TRANSPARENT=true"
        "&SRS=EPSG:3857&WIDTH=256&HEIGHT=256"
        f"&TIME={iso_ts}&BBOX={bbox}"
    )

    client = http_client or _get_nexrad_http_client()
    resp = client.get(url)
    resp.raise_for_status()
    data = resp.content

    tile_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = tile_path.with_suffix(".png.tmp")
    tmp_path.write_bytes(data)
    tmp_path.replace(tile_path)
    return data, "image/png", False


def list_weather_caches(cache_dir: str | Path | None = None) -> list[dict[str, Any]]:
    """List cached regions, date ranges, location counts, and available variables."""
    cdir = resolve_cache_dir(cache_dir)
    manifest_path = cdir / "manifest.json"
    out: list[dict[str, Any]] = []
    if manifest_path.exists():
        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8"))
            for reg, info in sorted((data.get("regions") or {}).items()):
                has_cum = (cdir / "event_cumulative" / f"region={reg}" / "part.parquet").exists()
                has_load = (cdir / "load_mesh" / f"region={reg}" / "load.parquet").exists()
                out.append({
                    **info,
                    "has_event_cumulative": has_cum,
                    "has_load_mesh": has_load,
                })
        except Exception:
            pass
    return out


def generate_synthetic_storm_cache(
    preset_id: str,
    *,
    cache_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Generate deterministic, physically-plausible storm cache data for one of
    the built-in historical presets (``tx_uri_2021``, ``pnw_ice_2024``, ``pnw_heat_2021``)
    so offline walkthroughs and UI demos work without live network access.
    """
    preset = WEATHER_PRESETS.get(preset_id)
    if preset is None:
        raise ValueError(f"Unknown preset: {preset_id!r}")

    cdir = resolve_cache_dir(cache_dir)
    region = preset["region"]
    cells, meta = generate_mesh_cells(
        bbox=preset["bbox"],
        mesh_kind=preset["mesh_kind"],
        resolution=int(preset.get("resolution", 6)),
        cell_km=float(preset.get("cell_km", 25.0)),
        region=region,
    )
    _write_mesh_cells_parquet(cells, region=region, cache_dir=cdir)

    start_d = date.fromisoformat(preset["start_date"])
    # Generate 72 hours centered on the peak storm window for fast, responsive local playback.
    peak_dt = _parse_utc_timestamp(preset["default_timestamp_utc"])
    win_start = peak_dt - timedelta(hours=36)
    hours = [win_start + timedelta(hours=h) for h in range(73)]

    min_lon, min_lat, max_lon, max_lat = preset["bbox"]
    span_lat = max(0.1, max_lat - min_lat)
    span_lon = max(0.1, max_lon - min_lon)

    rows: list[dict[str, Any]] = []
    for h_idx, ts in enumerate(hours):
        frac = h_idx / max(1, len(hours) - 1)
        diurnal = math.sin(math.radians((ts.hour - 14) * 15.0))  # peak afternoon UTC-adjusted
        for cell in cells:
            clat = cell["centroid_lat"]
            clon = cell["centroid_lon"]
            lat_n = (clat - min_lat) / span_lat  # 0 south -> 1 north
            lon_n = (clon - min_lon) / span_lon  # 0 west -> 1 east

            if preset_id == "tx_uri_2021":
                # Arctic cold front sweeping south across Texas
                front_lat = 1.05 - 0.95 * min(1.0, frac * 1.35)
                behind_front = lat_n - front_lat
                temp_c = round(-16.0 * lat_n + 4.0 * (1.0 - lat_n) - 10.0 * max(0.0, behind_front + 0.3) + 2.5 * diurnal, 2)
                w10 = round(6.5 + 8.5 * max(0.0, 1.0 - abs(behind_front) * 2.5), 2)
                wdir = 10.0 + 25.0 * lon_n  # strong northerly arctic wind
                gust = round(w10 * 1.45, 2)
                band = max(0.0, 1.0 - abs(behind_front - 0.05) * 4.2)
                snow_cm = round(band * (1.8 if temp_c < -1.5 else 0.2), 3)
                fzra_mm = round(band * (1.4 if -2.5 <= temp_c <= 0.2 else 0.0), 3)
                rain_mm = round(band * (2.0 if temp_c > 0.2 else fzra_mm), 3)
                precip_mm = round(rain_mm + snow_cm, 3)
                ghi = round(max(0.0, 580.0 * math.sin(math.radians((ts.hour - 13) * 15.0)) * (1.0 - 0.65 * band)), 1)
                cloud = round(min(100.0, 35.0 + 60.0 * band), 1)
            elif preset_id == "pnw_ice_2024":
                # Columbia Gorge / Willamette Valley freezing rain inversion
                valley_axis = max(0.0, 1.0 - abs(lon_n - 0.45) * 2.8)
                temp_c = round(-3.5 + 2.2 * (1.0 - lat_n) + 1.4 * abs(lon_n - 0.45) + 1.2 * diurnal + 2.0 * max(0.0, frac - 0.7), 2)
                w10 = round(5.0 + 7.0 * valley_axis + 2.0 * math.sin(frac * math.pi), 2)
                wdir = 45.0 + 15.0 * lat_n  # cold NE outflow
                gust = round(w10 * 1.5, 2)
                storm_wave = max(0.0, math.sin(frac * math.pi)) * (0.4 + 0.6 * valley_axis)
                fzra_mm = round(storm_wave * (2.6 if temp_c <= 0.3 else 0.0), 3)
                snow_cm = round(storm_wave * (0.9 if temp_c < -3.0 else 0.0), 3)
                rain_mm = round(storm_wave * (2.6 if temp_c > 0.3 else fzra_mm), 3)
                precip_mm = round(rain_mm + snow_cm, 3)
                ghi = round(max(0.0, 260.0 * math.sin(math.radians((ts.hour - 15) * 15.0)) * (1.0 - 0.7 * storm_wave)), 1)
                cloud = round(min(100.0, 55.0 + 42.0 * storm_wave), 1)
            else:
                # 2021 PNW Heat Dome
                ridge = math.sin(frac * math.pi)
                temp_c = round(29.0 + 13.5 * ridge + 4.5 * lon_n + 4.8 * math.sin(math.radians((ts.hour - 17) * 15.0)), 2)
                w10 = round(2.5 + 3.0 * (1.0 - ridge), 2)
                wdir = 240.0 + 30.0 * lat_n
                gust = round(w10 * 1.35, 2)
                snow_cm = 0.0
                fzra_mm = 0.0
                rain_mm = 0.0
                precip_mm = 0.0
                ghi = round(max(0.0, 940.0 * math.sin(math.radians((ts.hour - 14) * 15.0))), 1)
                cloud = round(max(0.0, 12.0 - 8.0 * ridge), 1)

            u10, v10 = _wind_uv(w10, wdir)
            hdd, cdd = _degree_hours(temp_c)
            rows.append({
                "location_id": cell["location_id"],
                "location_kind": cell["location_kind"],
                "lat": cell["centroid_lat"],
                "lon": cell["centroid_lon"],
                "timestamp_utc": ts,
                "temp_c": temp_c,
                "apparent_temp_c": round(temp_c - 0.35 * w10 if temp_c < 10 else temp_c + 1.5, 2),
                "dewpoint_c": round(temp_c - (1.8 if precip_mm > 0 else 8.0), 2),
                "rel_humidity_pct": round(min(98.0, 88.0 if precip_mm > 0 else 42.0), 1),
                "wind_speed_10m_ms": w10,
                "wind_dir_10m_deg": round(wdir, 1),
                "wind_gusts_10m_ms": gust,
                "wind_speed_100m_ms": round(w10 * 1.32, 2),
                "u10_ms": u10,
                "v10_ms": v10,
                "precip_mm": precip_mm,
                "rain_mm": rain_mm,
                "snowfall_cm": snow_cm,
                "snow_depth_m": round(snow_cm * 0.02, 4),
                "freezing_rain_mm": fzra_mm,
                "ghi_w_m2": ghi,
                "dni_w_m2": round(ghi * 0.72, 1),
                "dhi_w_m2": round(ghi * 0.28, 1),
                "cloud_cover_pct": cloud,
                "hdd_18c": hdd,
                "cdd_18c": cdd,
                "is_gap_filled": False,
                "source": "synthetic_preset",
            })

    _write_hive_hourly_parquet(rows, region=region, cache_dir=cdir)
    cum = build_event_accumulation(
        region=region,
        event_start_utc=hours[0].isoformat(),
        event_end_utc=hours[-1].isoformat(),
        cache_dir=cdir,
    )

    # Also write a synthetic distribution load-density mesh for pnw_ice_2024 so
    # users can toggle between weather overlays and privacy-preserving load density.
    if preset_id == "pnw_ice_2024":
        load_rows = []
        for c in cells:
            # Higher load density near Eugene/Springfield (44.05, -123.08)
            dist = math.hypot(c["centroid_lat"] - 44.05, c["centroid_lon"] + 123.08)
            load_kw = round(max(120.0, 18500.0 * math.exp(-dist * 2.4)), 2)
            area = max(0.5, float(c["area_km2"]))
            load_rows.append({
                "region": region,
                "location_id": c["location_id"],
                "label": c["label"],
                "area_km2": area,
                "entity_count": max(5, int(load_kw / 45.0)),
                "load_kw": load_kw,
                "load_kw_per_km2": round(load_kw / area, 2),
            })
        ldir = cdir / "load_mesh" / f"region={region}"
        ldir.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.Table.from_pylist(load_rows), ldir / "load.parquet", compression="snappy")

    return {
        "preset_id": preset_id,
        "region": region,
        "mesh_kind": meta["actual_mesh_kind"],
        "cell_count": len(cells),
        "timestamps": [h.isoformat().replace("+00:00", "Z") for h in hours],
        "default_timestamp_utc": preset["default_timestamp_utc"],
        "cumulative": cum,
    }
