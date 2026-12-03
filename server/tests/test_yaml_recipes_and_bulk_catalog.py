"""Unit tests for declarative Torc YAML recipes and Semantic Bulk DuckDB Catalog."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import duckdb
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from gridsight.extensions import ComputeTarget
from lib.bulk_catalog import (
    BulkCatalogManager,
    bulk_schema_name,
    project_infrasys_db,
)
from lib.compute.yaml_recipes import (
    build_yaml_recipe_workflow,
    discover_yaml_recipes,
    list_yaml_recipe_templates,
)


def _write_sample_recipe(wf_dir: Path) -> Path:
    wf_dir.mkdir(parents=True, exist_ok=True)
    path = wf_dir / "sample_r2x.yaml"
    path.write_text(
        """
name: sample-r2x-prep
display_name: "Sample R2X VRE Prep"
domain: bulk
category: r2x
description: "Run r2x-profiles CLI via Torc"
target_project: "{{project}}"
target_scenario: "{{scenario}}"
parameters:
  - name: project
    label: Project
    type: string
    required: true
  - name: scenario
    label: Scenario
    type: string
    required: true
  - name: weather_year
    label: Weather Year
    type: integer
    default: 2012
torc:
  name: "prep-{{project}}-{{scenario}}"
  jobs:
    - name: run_r2x
      command: "r2x-profiles --year {{weather_year}} --out {{work_dir}}/out"
""".strip()
        + "\n",
        encoding="utf-8",
    )
    return path


def test_discover_and_render_yaml_recipe(tmp_path: Path):
    _write_sample_recipe(tmp_path / "workflows")
    recipes = discover_yaml_recipes(tmp_path)
    assert "sample-r2x-prep" in recipes

    templates = list_yaml_recipe_templates(tmp_path)
    assert len(templates) == 1
    assert templates[0]["extension"] == "recipes"
    assert templates[0]["domain"] == "bulk"

    target = ComputeTarget(name="local", kind="local", work_dir=str(tmp_path / "run1"))
    built = build_yaml_recipe_workflow(
        "sample-r2x-prep",
        {"project": "CATS-TEST", "scenario": "wy2012"},
        target,
        data_dir=tmp_path,
        run_id="abc123",
    )
    assert built.workflow_name == "prep-CATS-TEST-wy2012"
    assert built.target_project == "CATS-TEST"
    assert built.target_scenario == "wy2012"
    cmd = built.torc_spec["jobs"][0]["command"]
    assert "--year 2012" in cmd
    assert f"--out {tmp_path / 'run1'}/out" in cmd


def test_yaml_recipe_missing_required_param_raises(tmp_path: Path):
    _write_sample_recipe(tmp_path / "workflows")
    target = ComputeTarget(name="local", kind="local", work_dir=str(tmp_path / "run1"))
    with pytest.raises(ValueError, match="Missing required parameter 'scenario'"):
        build_yaml_recipe_workflow(
            "sample-r2x-prep",
            {"project": "CATS-TEST"},
            target,
            data_dir=tmp_path,
        )


def test_bulk_catalog_lossless_mount_and_negative_generation(tmp_path: Path):
    sys_dir = tmp_path / "system"
    scen_dir = tmp_path / "scen_solved"
    sys_dir.mkdir()
    scen_dir.mkdir()

    # Stage 0 shared system tables
    pq.write_table(
        pa.table(
            {
                "entity_id": ["pv_1", "batt_1"],
                "name": ["PV 1", "Battery 1"],
                "bus_id": ["b1", "b1"],
                "display_group": ["PV", "Battery"],
                "capacity_mw": [100.0, 50.0],
                "is_vre": [True, False],
                "status": ["active", "active"],
                "lon": [-121.5, -121.6],
                "lat": [38.5, 38.6],
            }
        ),
        sys_dir / "generators.parquet",
    )
    pq.write_table(
        pa.table(
            {
                "entity_id": ["line_1"],
                "from_bus_id": ["b1"],
                "to_bus_id": ["b2"],
                "voltage_kv": [230.0],
                "voltage_class": ["230-345 kV"],
                "rating_mw": [250.0],
            }
        ),
        sys_dir / "branches.parquet",
    )

    # Lossless tidy timeseries: negative generation for storage charging + raw negative load
    ts = pa.array(["2019-04-11T12:00:00", "2019-04-11T12:00:00"]).cast(pa.timestamp("us"))
    pq.write_table(
        pa.table(
            {
                "entity_id": ["pv_1", "batt_1"],
                "timestamp": ts,
                "value_mw": [80.0, -25.0],  # storage charging stays negative verbatim!
            }
        ),
        scen_dir / "generation.parquet",
    )
    pq.write_table(
        pa.table(
            {
                "entity_id": ["b1"],
                "timestamp": pa.array(["2019-04-11T12:00:00"]).cast(pa.timestamp("us")),
                "value_mw": [-120.0],  # raw Sienna negative load preserved verbatim!
            }
        ),
        scen_dir / "load.parquet",
    )

    mgr = BulkCatalogManager(tmp_path)
    conn = duckdb.connect(":memory:")
    try:
        entry = mgr.register_scenario(
            project="CATS-TEST",
            system_id="cats-ca",
            scenario="wy2019-solved",
            system_dir=sys_dir,
            source_dir=scen_dir,
            producer="opflow",
            source_format="opflow",
            load_sign=-1,
            storage_in_generation=True,
            timezone_name="America/Los_Angeles",
            conn=conn,
        )
        assert entry["stage"] == "solved"
        schema = bulk_schema_name("CATS-TEST", "wy2019-solved")
        assert entry["schema_name"] == schema

        row = conn.execute(
            "SELECT stage, load_sign, storage_in_generation, timezone "
            "FROM gs_bulk.scenarios WHERE project = 'CATS-TEST'"
        ).fetchone()
        assert row == ("solved", -1, True, "America/Los_Angeles")

        # Verify zero data mutation: battery negative generation and negative load preserved verbatim
        batt_val = conn.execute(
            f'SELECT value_mw FROM "{schema}".generation WHERE entity_id = \'batt_1\''
        ).fetchone()[0]
        assert batt_val == pytest.approx(-25.0)
        load_val = conn.execute(
            f'SELECT value_mw FROM "{schema}".load WHERE entity_id = \'b1\''
        ).fetchone()[0]
        assert load_val == pytest.approx(-120.0)
    finally:
        conn.close()


def test_project_infrasys_sqlite_db(tmp_path: Path):
    db_path = tmp_path / "cats.sqlite"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute("CREATE TABLE components (id INTEGER PRIMARY KEY, type TEXT, data TEXT)")
        conn.execute(
            "INSERT INTO components (type, data) VALUES (?, ?)",
            ("ACBus", json.dumps({"name": "Bus1", "base_voltage": 230.0, "ext": {"lon": -121.0, "lat": 38.0}})),
        )
        conn.execute(
            "INSERT INTO components (type, data) VALUES (?, ?)",
            ("ACBus", json.dumps({"name": "Bus2", "base_voltage": 230.0, "ext": {"lon": -120.5, "lat": 38.2}})),
        )
        conn.execute(
            "INSERT INTO components (type, data) VALUES (?, ?)",
            (
                "RenewableDispatch",
                json.dumps({"name": "Solar1", "bus": {"name": "Bus1"}, "prime_mover_type": "PVe", "rating": 75.0}),
            ),
        )
        conn.execute(
            "INSERT INTO components (type, data) VALUES (?, ?)",
            (
                "Line",
                json.dumps({"name": "Line12", "arc": {"from": {"name": "Bus1"}, "to": {"name": "Bus2"}}, "rating": 300.0}),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    emitted = project_infrasys_db(db_path, tmp_path / "proj")
    assert set(emitted.keys()) == {"buses", "generators", "branches"}

    gens = pq.read_table(emitted["generators"]).to_pylist()
    assert gens[0]["entity_id"] == "Solar1"
    assert gens[0]["is_vre"] is True
    assert gens[0]["lon"] == pytest.approx(-121.0)
    assert gens[0]["capacity_mw"] == pytest.approx(75.0)


def test_storage_roots_and_host_aware_resolution(tmp_path: Path, monkeypatch):
    # Repo-checkable locations.yaml with ${VAR:-default} expansion
    monkeypatch.setenv("GRIDSIGHT_GILA_ALLOC", "cats_test_alloc")
    (tmp_path / "locations.yaml").write_text(
        """
storage_roots:
  gila_cats_alloc:
    kind: hpc_lustre
    host: gila
    root_uri: "/projects/${GRIDSIGHT_GILA_ALLOC:-cats}/gridsight"
    slurm_account: "${GRIDSIGHT_GILA_ALLOC:-cats}"
    access_mode: rw
  nrel_s3:
    kind: s3
    host: s3.internal
    root_uri: "s3://gridsight-bulk/cats"
    access_mode: ro
""".strip()
        + "\n",
        encoding="utf-8",
    )

    # Local Parquet file on laptop
    local_dir = tmp_path / "bulk_catalog" / "cats"
    local_dir.mkdir(parents=True)
    pq.write_table(
        pa.table({"entity_id": ["g1"], "timestamp": pa.array(["2019-04-11T12:00:00"]).cast(pa.timestamp("us")), "value_mw": [50.0]}),
        local_dir / "generation.parquet",
    )

    # Laptop backend (host_id='localhost')
    mgr_laptop = BulkCatalogManager(tmp_path, host_id="localhost")
    roots = {r["location_id"]: r for r in mgr_laptop.list_storage_roots()}
    assert roots["gila_cats_alloc"]["root_uri"] == "/projects/cats_test_alloc/gridsight"
    assert roots["gila_cats_alloc"]["host"] == "gila"

    conn = duckdb.connect(":memory:")
    try:
        # Register a scenario whose generation lives locally AND whose raw Sienna H5 lives only on GILA
        mgr_laptop.register_scenario(
            project="CATS-TEST",
            system_id="cats-ca",
            scenario="wy2012-gila",
            tables={"generation": str(local_dir / "generation.parquet")},
            weather_year=2012,
            producer="opflow",
            source_format="opflow",
            extra_artifacts=[
                {
                    "role": "raw:opflow_solution",
                    "format": "json",
                    "location_id": "gila_cats_alloc",
                    "path": "runs/wy2012/sol.json",
                },
                {
                    "role": "table:line_flow",
                    "format": "parquet_hive",
                    "location_id": "gila_cats_alloc",
                    "path": "runs/wy2012/line_flow/**/*.parquet",
                },
            ],
            conn=conn,
        )

        # Verify all 5 gs_catalog tables exist and are populated
        assert conn.execute("SELECT COUNT(*) FROM gs_catalog.storage_roots").fetchone()[0] >= 3
        assert conn.execute("SELECT COUNT(*) FROM gs_catalog.systems").fetchone()[0] == 1
        assert conn.execute("SELECT weather_year FROM gs_catalog.scenarios").fetchone()[0] == 2012
        assert conn.execute("SELECT COUNT(*) FROM gs_catalog.artifacts").fetchone()[0] == 3
        assert conn.execute("SELECT COUNT(*) FROM gs_catalog.artifact_locations").fetchone()[0] == 3

        # On laptop: generation resolves locally (relativized to local_data!), line_flow is cleanly remote_only on gila
        arts = {a["role"]: a for a in mgr_laptop.list_artifacts(project="CATS-TEST", scenario="wy2012-gila")}
        assert arts["table:generation"]["locations"][0]["location_id"] == "local_data"
        assert arts["table:generation"]["locations"][0]["rel_path"] == "bulk_catalog/cats/generation.parquet"
        assert arts["table:generation"]["resolution"]["status"] == "local"

        assert arts["table:line_flow"]["resolution"]["status"] == "remote_only"
        assert arts["table:line_flow"]["resolution"]["available_at"][0]["host"] == "gila"
        assert arts["table:line_flow"]["resolution"]["available_at"][0]["uri"] == (
            "/projects/cats_test_alloc/gridsight/runs/wy2012/line_flow/**/*.parquet"
        )
    finally:
        conn.close()

