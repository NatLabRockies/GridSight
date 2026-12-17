"""Unit tests for gridsight_weather.client and WeatherExtension."""

from __future__ import annotations

import json
from pathlib import Path

import duckdb
import httpx
import pyarrow.parquet as pq
import pytest

from gridsight.extensions import Capability, ExtensionContext
from gridsight_weather import (
    WeatherExtension,
    aggregate_load_to_mesh,
    build_event_accumulation,
    fetch_hourly_weather,
    fetch_mesh_weather,
    generate_mesh_cells,
    list_weather_caches,
)
from gridsight_weather.client import (
    combine_asos_and_open_meteo,
    fetch_open_meteo_batch,
    generate_synthetic_storm_cache,
    parse_iem_asos_csv,
)


def _mock_open_meteo_payload(n_locs: int = 1) -> dict | list[dict]:
    def _one(idx: int) -> dict:
        return {
            "latitude": 44.12 + idx * 0.1,
            "longitude": -123.21 + idx * 0.1,
            "hourly": {
                "time": [
                    "2024-01-14T12:00",
                    "2024-01-14T13:00",
                    "2024-01-14T14:00",
                ],
                "temperature_2m": [-2.0, -1.0, 1.5],
                "apparent_temperature": [-6.0, -5.0, -1.0],
                "dew_point_2m": [-3.0, -2.0, 0.5],
                "relative_humidity_2m": [90.0, 92.0, 88.0],
                "precipitation": [2.0, 3.0, 1.0],
                "rain": [2.0, 1.5, 1.0],
                "snowfall": [0.0, 1.5, 0.0],
                "snow_depth": [0.02, 0.04, 0.03],
                "wind_speed_10m": [10.0, 12.0, 8.0],
                "wind_direction_10m": [0.0, 90.0, 180.0],
                "wind_gusts_10m": [15.0, 18.0, 11.0],
                "wind_speed_100m": [14.0, 16.0, 10.5],
                "shortwave_radiation": [0.0, 120.0, 340.0],
                "direct_radiation": [0.0, 80.0, 260.0],
                "diffuse_radiation": [0.0, 40.0, 80.0],
                "cloud_cover": [95.0, 75.0, 40.0],
            },
        }

    return _one(0) if n_locs == 1 else [_one(i) for i in range(n_locs)]


SAMPLE_ASOS_CSV = """station,valid,tmpc,dwpc,relh,drct,sknt,gust,p01i,wxcodes
EUG,2024-01-14 12:00,-2.5,-3.1,95.0,30.0,12.0,18.0,0.10,FZRA
EUG,2024-01-14 12:54,-2.1,-2.9,94.0,30.0,10.0,M,0.12,FZRA
EUG,2024-01-14 14:00,1.0,0.2,93.0,180.0,8.0,M,0.05,RA
"""


def test_open_meteo_batching_and_derived_fields():
    requests_seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        lats = request.url.params["latitude"].split(",")
        return httpx.Response(200, json=_mock_open_meteo_payload(len(lats)))

    locs = [
        {"location_id": f"c_{i}", "location_kind": "rect_grid", "lat": 44.0 + i * 0.1, "lon": -123.0}
        for i in range(5)
    ]
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        rows = fetch_open_meteo_batch(
            locs,
            "2024-01-14",
            "2024-01-14",
            batch_size=2,
            api_key="test-key",
            http_client=client,
        )

    assert len(requests_seen) == 3  # 2 + 2 + 1
    assert "customer-archive-api.open-meteo.com" in str(requests_seen[0].url)
    assert requests_seen[0].url.params["apikey"] == "test-key"
    assert len(rows) == 5 * 3

    first = rows[0]
    # Wind from 0 deg (North) at 10 m/s -> u=0, v=-10
    assert abs(first["u10_ms"] - 0.0) < 1e-3
    assert abs(first["v10_ms"] - (-10.0)) < 1e-3
    # Rain of 2.0 mm at -2.0 °C -> freezing_rain_mm = 2.0
    assert first["freezing_rain_mm"] == 2.0
    assert first["hdd_18c"] == 20.0
    assert first["cdd_18c"] == 0.0
    assert first["cloud_cover_pct"] == 95.0


def test_iem_asos_parsing_and_combined_irradiance_join(tmp_path: Path):
    asos_rows = parse_iem_asos_csv(SAMPLE_ASOS_CSV, station_id="KEUG", lat=44.1246, lon=-123.212)
    # 12:00 and 12:54 aggregate into 12:00 UTC; 13:00 is missing; 14:00 is present.
    assert len(asos_rows) == 2
    assert asos_rows[0]["freezing_rain_mm"] == pytest.approx(0.12 * 25.4, rel=1e-3)
    assert asos_rows[0]["ghi_w_m2"] is None

    def handler(request: httpx.Request) -> httpx.Response:
        if "mesonet.agron.iastate.edu" in str(request.url):
            return httpx.Response(200, text=SAMPLE_ASOS_CSV)
        return httpx.Response(200, json=_mock_open_meteo_payload(1))

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        region_dir = fetch_hourly_weather(
            station_id="KEUG",
            start_date="2024-01-14",
            end_date="2024-01-14",
            source="combined",
            cache_dir=tmp_path,
            http_client=client,
        )

    part_file = region_dir / "year_month=2024-01" / "part.parquet"
    assert part_file.exists()
    rows = pq.read_table(part_file).to_pylist()
    assert len(rows) == 3

    by_hour = {r["timestamp_utc"].hour: r for r in rows}
    # Hour 12: ASOS ground-truth temp (-2.3 avg) + Open-Meteo cloud_cover (95%)
    assert by_hour[12]["temp_c"] == pytest.approx(-2.3, abs=1e-3)
    assert by_hour[12]["cloud_cover_pct"] == 95.0
    assert by_hour[12]["is_gap_filled"] is False
    # Hour 13: missing in ASOS -> gap-filled from Open-Meteo
    assert by_hour[13]["is_gap_filled"] is True
    assert by_hour[13]["ghi_w_m2"] == 120.0
    # Hour 14: ASOS + Open-Meteo GHI=340
    assert by_hour[14]["is_gap_filled"] is False
    assert by_hour[14]["ghi_w_m2"] == 340.0
    assert by_hour[14]["source"] == "combined"


def test_local_csv_fallback(tmp_path: Path):
    csv_file = tmp_path / "eugene.csv"
    csv_file.write_text(
        "timestamp_utc,temp_c,wind_speed_10m_ms,wind_dir_10m_deg,rain_mm,ghi_w_m2,cloud_cover_pct\n"
        "2024-01-14T12:00:00Z,-1.5,5.0,90,1.2,0,100\n"
        "2024-01-14T13:00:00Z,2.5,4.0,180,0.0,210,30\n",
        encoding="utf-8",
    )
    region_dir = fetch_hourly_weather(
        station_id="KEUG",
        start_date="2024-01-14",
        end_date="2024-01-14",
        source="local_csv",
        csv_path=csv_file,
        cache_dir=tmp_path / "cache",
    )
    rows = pq.read_table(region_dir / "year_month=2024-01" / "part.parquet").to_pylist()
    assert len(rows) == 2
    assert rows[0]["freezing_rain_mm"] == 1.2
    assert rows[1]["ghi_w_m2"] == 210.0
    assert rows[1]["source"] == "local_csv"


def test_mesh_generation_modes():
    # rect_grid over Lane County
    cells, meta = generate_mesh_cells(
        bbox=[-123.6, 43.8, -122.6, 44.4],
        mesh_kind="rect_grid",
        cell_km=30.0,
        region="lane_rect",
    )
    assert len(cells) >= 4
    assert meta["actual_mesh_kind"] == "rect_grid"
    assert json.loads(cells[0]["geometry_geojson"])["type"] == "Polygon"

    # h3_mesh (either native h3 or clean fallback to rect_grid)
    h3_cells, h3_meta = generate_mesh_cells(
        bbox=[-123.6, 43.8, -122.6, 44.4],
        mesh_kind="h3_mesh",
        resolution=6,
        cell_km=25.0,
        region="lane_h3",
    )
    assert len(h3_cells) >= 1
    assert h3_meta["actual_mesh_kind"] in {"h3_mesh", "rect_grid"}

    # county over Texas
    tx_cells, tx_meta = generate_mesh_cells(
        bbox=[-107.0, 26.0, -93.5, 36.5],
        mesh_kind="county",
        region="tx_counties",
    )
    assert tx_meta["actual_mesh_kind"] == "county"
    assert len(tx_cells) >= 10
    assert any(c["location_id"] == "48201" for c in tx_cells)  # Harris County


def test_event_accumulation_and_load_aggregation(tmp_path: Path):
    def handler(request: httpx.Request) -> httpx.Response:
        lats = request.url.params["latitude"].split(",")
        return httpx.Response(200, json=_mock_open_meteo_payload(len(lats)))

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        mesh_res = fetch_mesh_weather(
            bbox=[-123.6, 43.8, -122.8, 44.3],
            start_date="2024-01-14",
            end_date="2024-01-14",
            mesh_kind="rect_grid",
            cell_km=35.0,
            region="lane_test",
            cache_dir=tmp_path,
            http_client=client,
        )
    assert mesh_res["cell_count"] >= 2

    cum = build_event_accumulation(
        region="lane_test",
        event_start_utc="2024-01-14T12:00:00Z",
        event_end_utc="2024-01-14T14:00:00Z",
        cache_dir=tmp_path,
    )
    # Snowfall across 3 hours: 0.0 + 1.5 + 0.0 = 1.5 cm; freezing rain: 2.0 + 1.5 + 0.0 = 3.5 mm
    assert cum["max_cum_snowfall_cm"] == pytest.approx(1.5)
    assert cum["max_cum_freezing_rain_mm"] == pytest.approx(3.5)
    assert cum["min_temp_c"] == pytest.approx(-2.0)
    assert cum["max_gust_ms"] == pytest.approx(18.0)

    # Test privacy-preserving load aggregation into the same mesh
    conn = duckdb.connect(":memory:")
    conn.execute(
        "CREATE TABLE mock_transformers AS SELECT * FROM (VALUES "
        "(44.05, -123.20, 250.0), (44.06, -123.19, 150.0), (44.20, -123.50, 100.0)"
        ") AS t(lat, lon, load_kw)"
    )
    agg = aggregate_load_to_mesh(
        region="lane_test",
        source_table="mock_transformers",
        value_col="load_kw",
        conn=conn,
        cache_dir=tmp_path,
    )
    assert agg["matched_points"] == 3
    assert sum(c["load_kw"] for c in agg["cells"]) == pytest.approx(500.0)
    conn.close()


def test_weather_extension_duckdb_tools_and_queries(tmp_path: Path):
    conn = duckdb.connect(":memory:")
    ext = WeatherExtension()
    manifest = ext.get_manifest()
    assert manifest.name == "weather"
    assert manifest.scope == "overlay"
    assert Capability.TOOLS in manifest.capabilities
    assert Capability.DUCKDB_TABLES in manifest.capabilities
    assert Capability.UI_PANELS in manifest.capabilities
    assert any(c.env_var == "OPEN_METEO_API_KEY" and not c.required for c in manifest.credentials)

    ext.on_startup(ExtensionContext(data_dir=str(tmp_path), duckdb_conn=conn))
    tables = ext.register_duckdb_tables(conn)
    assert {t.table_name for t in tables} == {
        "ext_weather.hourly",
        "ext_weather.mesh_cells",
        "ext_weather.event_cumulative",
    }
    # Empty views are queryable immediately
    assert conn.execute("SELECT COUNT(*) FROM ext_weather.hourly").fetchone()[0] == 0

    # Materialize Winter Storm Uri preset via handle_query
    preset_res = ext.handle_query("preset", {"preset_id": "tx_uri_2021"})
    assert preset_res["region"] == "tx_uri_2021"
    assert len(preset_res["timestamps"]) == 73

    # DuckDB views now contain populated rows
    assert conn.execute("SELECT COUNT(*) FROM ext_weather.hourly").fetchone()[0] > 0
    assert conn.execute("SELECT COUNT(*) FROM ext_weather.mesh_cells").fetchone()[0] > 0
    assert conn.execute("SELECT COUNT(*) FROM ext_weather.event_cumulative").fetchone()[0] > 0

    # Frame query returns GeoJSON features + wind vectors + cloud_cover_pct
    frame = ext.handle_query("frame", {
        "region": "tx_uri_2021",
        "timestamp_utc": "2021-02-15T12:00:00Z",
    })
    assert len(frame["features"]) > 0
    assert len(frame["wind_vectors"]) > 0
    props = frame["features"][0]["properties"]
    assert "cum_snowfall_cm" in props
    assert "cloud_cover_pct" in props
    assert "ghi_w_m2" in props

    # Tool listing & list_weather_caches tool
    tool_names = {t.name for t in ext.list_tools()}
    assert {
        "fetch_station_weather",
        "fetch_mesh_weather",
        "build_event_accumulation",
        "aggregate_load_to_mesh",
        "list_weather_caches",
    }.issubset(tool_names)
    cache_list = ext.call_tool("list_weather_caches", {})
    assert any(c["region"] == "tx_uri_2021" for c in cache_list["caches"])

    # UI panel: intentionally empty (interactive controls live in GridSight's ChartFrame)
    assert ext.list_ui_panels() == []

    # Local NEXRAD tile disk cache: 1st call fetches & writes PNG, 2nd call hits disk
    fake_png = b"\x89PNG\r\n\x1a\nfake-radar-tile"
    calls = {"n": 0}

    def _tile_handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        assert "TIME=2021-02-15T12:05:00Z" in str(request.url)
        return httpx.Response(200, content=fake_png)

    from gridsight_weather.client import count_cached_nexrad_tiles, fetch_nexrad_tile

    with httpx.Client(transport=httpx.MockTransport(_tile_handler)) as client:
        data1, ctype1, hit1 = fetch_nexrad_tile(
            5, 7, 12, "2021-02-15T12:04:00Z", cache_dir=tmp_path / "weather_cache", http_client=client
        )
        data2, ctype2, hit2 = fetch_nexrad_tile(
            5, 7, 12, "2021-02-15T12:06:00Z", cache_dir=tmp_path / "weather_cache", http_client=client
        )
    assert data1 == fake_png and ctype1 == "image/png" and hit1 is False
    assert data2 == fake_png and ctype2 == "image/png" and hit2 is True
    assert calls["n"] == 1
    assert count_cached_nexrad_tiles(tmp_path / "weather_cache") == 1
    conn.close()
