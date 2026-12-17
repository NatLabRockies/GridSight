"""Unit tests for the Cross-Scenario Comparison DuckDB Engine."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta
from pathlib import Path

import duckdb
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from lib.bulk_catalog import BulkCatalogManager
from lib.compare_engine import (
    ScenarioSlice,
    compute_entity_series,
    compute_scorecard,
    compute_spatial_delta,
    detect_stress_windows,
    format_scorecard_csv,
)


def _build_two_week_scenario(
    out_dir: Path,
    *,
    start_sunday: datetime,
    include_retired_coal: bool,
    include_added_batt: bool,
    week1_load: float,
    week2_load: float,
    week1_pv: float,
    week2_pv: float,
    load_sign: int = 1,
) -> dict[str, str]:
    out_dir.mkdir(parents=True, exist_ok=True)

    gens = [
        {"entity_id": "pv_1", "name": "PV 1", "bus_id": "b1", "display_group": "PV", "capacity_mw": 100.0, "is_vre": True, "status": "active", "lon": -121.5, "lat": 38.5},
        {"entity_id": "gas_1", "name": "Gas 1", "bus_id": "b2", "display_group": "Gas-CC", "capacity_mw": 200.0, "is_vre": False, "status": "active", "lon": -120.8, "lat": 38.2},
    ]
    if include_retired_coal:
        gens.append({"entity_id": "coal_old", "name": "Old Coal", "bus_id": "b2", "display_group": "Coal", "capacity_mw": 120.0, "is_vre": False, "status": "active", "lon": -120.5, "lat": 38.0})
    if include_added_batt:
        gens.append({"entity_id": "batt_new", "name": "New Battery", "bus_id": "b1", "display_group": "Battery", "capacity_mw": 60.0, "is_vre": False, "status": "active", "lon": -121.2, "lat": 38.4})

    pq.write_table(pa.Table.from_pylist(gens), out_dir / "generators.parquet")
    pq.write_table(
        pa.Table.from_pylist(
            [
                {"entity_id": "line_12", "name": "Line 1-2", "from_bus_id": "b1", "to_bus_id": "b2", "voltage_kv": 230.0, "voltage_class": "230-345 kV", "rating_mw": 200.0, "lon": -121.1, "lat": 38.3},
            ]
        ),
        out_dir / "branches.parquet",
    )

    # 2 full Sun–Sat weeks (336 hours)
    hours = [start_sunday + timedelta(hours=h) for h in range(336)]
    load_rows = []
    avail_rows = []
    gen_rows = []
    flow_rows = []

    for i, ts in enumerate(hours):
        is_wk2 = i >= 168
        dem = week2_load if is_wk2 else week1_load
        pv_av = week2_pv if is_wk2 else week1_pv
        pv_gen = pv_av - (15.0 if is_wk2 else 2.0)  # Higher curtailment in week 2
        load_rows.append({"entity_id": "SYS", "timestamp": ts, "value_mw": dem * load_sign})
        avail_rows.append({"entity_id": "pv_1", "timestamp": ts, "value_mw": pv_av})
        gen_rows.append({"entity_id": "pv_1", "timestamp": ts, "value_mw": pv_gen})
        gen_rows.append({"entity_id": "gas_1", "timestamp": ts, "value_mw": max(0.0, dem - pv_gen)})
        if include_retired_coal:
            gen_rows.append({"entity_id": "coal_old", "timestamp": ts, "value_mw": 40.0})
        if include_added_batt:
            # Lossless negative generation (-10 MW charging during week 2)
            gen_rows.append({"entity_id": "batt_new", "timestamp": ts, "value_mw": -10.0 if is_wk2 else 20.0})
        flow_rows.append({"entity_id": "line_12", "timestamp": ts, "value_mw": 195.0 if is_wk2 else 100.0})

    pq.write_table(pa.Table.from_pylist(load_rows), out_dir / "load.parquet")
    pq.write_table(pa.Table.from_pylist(avail_rows), out_dir / "availability.parquet")
    pq.write_table(pa.Table.from_pylist(gen_rows), out_dir / "generation.parquet")
    pq.write_table(pa.Table.from_pylist(flow_rows), out_dir / "line_flow.parquet")

    return {
        "generators": str(out_dir / "generators.parquet"),
        "branches": str(out_dir / "branches.parquet"),
        "load": str(out_dir / "load.parquet"),
        "availability": str(out_dir / "availability.parquet"),
        "generation": str(out_dir / "generation.parquet"),
        "line_flow": str(out_dir / "line_flow.parquet"),
    }


def _setup_catalog(tmp_path: Path):
    conn = duckdb.connect(":memory:")
    lock = threading.RLock()
    mgr = BulkCatalogManager(tmp_path)

    # Scenario A: 2012 Base (has retired coal_old, high load in week 1, low net load & high curtailment in week 2)
    t_a = _build_two_week_scenario(
        tmp_path / "scen_a",
        start_sunday=datetime(2012, 7, 1, 0, 0),  # Sunday!
        include_retired_coal=True,
        include_added_batt=False,
        week1_load=250.0,
        week2_load=140.0,
        week1_pv=30.0,
        week2_pv=90.0,
        load_sign=-1,  # raw negative load convention!
    )
    # Scenario B: 2019 Mitigated (retired coal_old, added batt_new with lossless negative charging)
    t_b = _build_two_week_scenario(
        tmp_path / "scen_b",
        start_sunday=datetime(2019, 7, 7, 0, 0),  # Sunday!
        include_retired_coal=False,
        include_added_batt=True,
        week1_load=260.0,
        week2_load=150.0,
        week1_pv=40.0,
        week2_pv=95.0,
        load_sign=1,
    )

    mgr.register_scenario(
        project="TEST",
        system_id="sys1",
        scenario="wy2012-base",
        tables=t_a,
        weather_year=2012,
        load_sign=-1,
        storage_in_generation=True,
        conn=conn,
        duckdb_lock=lock,
    )
    mgr.register_scenario(
        project="TEST",
        system_id="sys1",
        scenario="wy2019-batt",
        tables=t_b,
        weather_year=2019,
        load_sign=1,
        storage_in_generation=True,
        conn=conn,
        duckdb_lock=lock,
    )
    return conn, lock


def test_stress_window_detection_sun_sat(tmp_path: Path):
    conn, lock = _setup_catalog(tmp_path)
    try:
        res = detect_stress_windows(conn, lock, "TEST", "wy2012-base")
        wins = res["windows"]
        assert set(wins.keys()) >= {"full", "peak_load_week", "min_net_load_week", "peak_curtailment_week", "peak_congestion_week"}
        # Week 1 (2012-07-01..07-07) has highest load (250 MW vs 140 MW)
        assert wins["peak_load_week"]["start_ts"].startswith("2012-07-01")
        assert wins["peak_load_week"]["metric_value"] == pytest.approx(250.0)
        # Week 2 (2012-07-08..07-14) has lowest net load, highest curtailment, highest congestion
        assert wins["min_net_load_week"]["start_ts"].startswith("2012-07-08")
        assert wins["peak_curtailment_week"]["start_ts"].startswith("2012-07-08")
        assert wins["peak_congestion_week"]["start_ts"].startswith("2012-07-08")
    finally:
        conn.close()


def test_nway_scorecard_cross_period_and_lossless_storage(tmp_path: Path):
    conn, lock = _setup_catalog(tmp_path)
    try:
        slices = [
            ScenarioSlice(slot_id="s1", project="TEST", scenario="wy2012-base", label="2012 Peak Load Wk", window_preset="peak_load_week"),
            ScenarioSlice(slot_id="s2", project="TEST", scenario="wy2012-base", label="2012 Min Net Load Wk", window_preset="min_net_load_week"),
            ScenarioSlice(slot_id="s3", project="TEST", scenario="wy2019-batt", label="2019 Batt Min Net Load Wk", window_preset="min_net_load_week"),
        ]
        sc = compute_scorecard(conn, lock, slices, baseline_slot_id="s1")
        assert len(sc["slots"]) == 3
        s1, s2, s3 = sc["slots"]
        assert s1["kpis"]["peak_demand_mw"] == pytest.approx(250.0)
        assert s2["kpis"]["peak_demand_mw"] == pytest.approx(140.0)
        assert s2["delta_vs_baseline"]["peak_demand_mw"]["delta"] == pytest.approx(-110.0)
        # s3 has batt_new charging at -10 MW for 168 hours = 1.68 GWh charging
        assert s3["kpis"]["storage_charging_gwh"] == pytest.approx(1.68)
        assert s3["kpis"]["overloaded_line_hours"] == 168  # 195/200 = 97.5% >= 95%

        csv_text = format_scorecard_csv(sc)
        assert "Peak Demand" in csv_text and "Storage / Flex Charging" in csv_text
    finally:
        conn.close()


def test_union_topology_spatial_delta_and_entity_series(tmp_path: Path):
    conn, lock = _setup_catalog(tmp_path)
    try:
        base = ScenarioSlice(slot_id="a", project="TEST", scenario="wy2012-base", window_preset="peak_load_week")
        tgt = ScenarioSlice(slot_id="b", project="TEST", scenario="wy2019-batt", window_preset="peak_load_week")

        delta_fc = compute_spatial_delta(
            conn, lock, base, tgt,
            layer_kind="generators", metric="generation",
            alignment="sun_sat_window", agg_mode="timestamp", step_index=12,
        )
        by_id = {f["properties"]["entity_id"]: f["properties"] for f in delta_fc["features"]}
        assert delta_fc["summary"]["count_common"] == 2
        assert delta_fc["summary"]["count_added"] == 1
        assert delta_fc["summary"]["count_retired"] == 1
        assert by_id["batt_new"]["lifecycle"] == "added"
        assert by_id["batt_new"]["val_a"] == 0.0
        assert by_id["batt_new"]["val_b"] == pytest.approx(20.0)
        assert by_id["batt_new"]["delta"] == pytest.approx(20.0)
        assert by_id["coal_old"]["lifecycle"] == "retired"
        assert by_id["coal_old"]["delta"] == pytest.approx(-40.0)
        assert 0.0 <= by_id["pv_1"]["norm_delta"] <= 1.0

        # Lightweight values-only mode skips GeoJSON geometry serialization
        values_only = compute_spatial_delta(
            conn, lock, base, tgt,
            layer_kind="generators", metric="generation",
            alignment="sun_sat_window", agg_mode="timestamp", step_index=12,
            include_geometry=False,
        )
        assert values_only["values_only"] is True
        assert values_only["values"]["batt_new"][2] == pytest.approx(20.0)
        assert "features" not in values_only

        # Multi-scenario entity series aligned Sun–Sat with B - A residual
        ser = compute_entity_series(conn, lock, [base, tgt], entity_id="pv_1", table_name="generation", alignment="sun_sat_window")
        assert len(ser["series"]) == 2
        assert len(ser["residuals"]) == 1
        assert ser["residuals"][0]["values"][0] == pytest.approx(10.0)  # (40-2) - (30-2) = +10 MW
    finally:
        conn.close()
