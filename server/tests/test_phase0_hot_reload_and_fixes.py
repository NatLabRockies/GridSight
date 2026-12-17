"""Phase 0 tests: live extension hot-reload, cache invalidation, DuckDB UTC/JSON,
and ExtensionContext.config resolution.
"""
from __future__ import annotations

import json
from dataclasses import dataclass

from tests.conftest import AUTH_HEADERS
import db
from gridsight.extensions import (
    Capability,
    DatasetDescriptor,
    DatasetTimeInfo,
    DuckDBTableInfo,
    ExtensionContext,
    ExtensionManifest,
    ExtensionProject,
    ExtensionScenario,
    GridSightExtensionBase,
    LayerDefinition,
)
from lib.extensions.duckdb_engine import DuckDBEngine
from lib.extensions.registry import ExtensionRegistry, _resolve_extension_config
from lib.internal import sync_extension_data
from models.orm import Dataset, GeometryFile, Layer, Project, Scenario


@dataclass
class _FakeState:
    version: int = 1
    scenarios: list[str] = None
    dates: list[str] = None
    refreshed: int = 0

    def __post_init__(self):
        if self.scenarios is None:
            self.scenarios = ["run-1"]
        if self.dates is None:
            self.dates = ["2018-06-19"]


class _ReloadableExtension(GridSightExtensionBase):
    def __init__(self, state: _FakeState):
        self.state = state
        self.received_config: dict = {}

    def get_manifest(self) -> ExtensionManifest:
        return ExtensionManifest(
            name="phase0-demo",
            display_name="Phase 0 Demo",
            version="0.1.0",
            capabilities=[
                Capability.DATA_PROVIDER,
                Capability.DUCKDB_TABLES,
            ],
        )

    def on_startup(self, context: ExtensionContext) -> None:
        self.received_config = dict(context.config)

    def on_refresh(self) -> None:
        self.state.refreshed += 1

    def list_projects(self) -> list[ExtensionProject]:
        return [
            ExtensionProject(
                name="smartds",
                display_name=f"SMART-DS v{self.state.version}",
            )
        ]

    def list_scenarios(self, project: str) -> list[ExtensionScenario]:
        return [
            ExtensionScenario(
                name=s,
                display_name=f"{s} (v{self.state.version})",
                project_name=project,
            )
            for s in self.state.scenarios
        ]

    def list_datasets(self, project=None, scenario=None) -> list[DatasetDescriptor]:
        return [
            DatasetDescriptor(
                name=f"{scenario}--hourly",
                display_name=f"Hourly v{self.state.version}",
                format="parquet",
                join_key="id",
                timestamp_col="timestamp",
            )
        ]

    def list_layers(self, project=None, scenario=None) -> list[LayerDefinition]:
        return [
            LayerDefinition(
                name=f"{scenario}--transformers",
                display_name=f"Transformers v{self.state.version}",
                deck_layer_type="ScatterplotLayer",
                geom_join_key="id",
                dataset_ref=f"{scenario}--hourly",
                data_join_key="id",
            )
        ]

    def get_dataset_metadata(self, dataset_name: str) -> DatasetTimeInfo | None:
        return DatasetTimeInfo(
            dates=list(self.state.dates),
            row_counts={d: 24 for d in self.state.dates},
            entity_columns=["t1", "t2"],
            start=f"{self.state.dates[0]}T00:00:00+00:00",
            end=f"{self.state.dates[-1]}T23:00:00+00:00",
            total_rows=24 * len(self.state.dates),
            resolution_seconds=3600,
            timezone="UTC",
        )

    def register_duckdb_tables(self, conn) -> list[DuckDBTableInfo]:
        conn.execute(
            f"CREATE OR REPLACE VIEW ext_phase0_demo.summary AS "
            f"SELECT {self.state.version} AS ver, "
            f"TIMESTAMPTZ '2018-06-19 20:00:00+00' AS peak_ts"
        )
        return [
            DuckDBTableInfo(
                table_name="ext_phase0_demo.summary",
                description="Versioned summary view",
                columns=[
                    {"name": "ver", "type": "INTEGER", "description": ""},
                    {"name": "peak_ts", "type": "TIMESTAMPTZ", "description": ""},
                ],
                extension_name="phase0-demo",
            )
        ]


def test_duckdb_utc_and_json_safe_query(client):
    """DuckDB runs in UTC and POST /api/query serializes timestamps/Decimals/NaN."""
    r = client.post(
        "/api/query",
        headers=AUTH_HEADERS,
        json={
            "sql": (
                "SELECT current_setting('TimeZone') AS tz, "
                "TIMESTAMPTZ '2018-06-19 20:00:00+00' AS ts_tz, "
                "TIMESTAMP '2018-06-19 20:00:00' AS ts_naive, "
                "DATE '2018-06-19' AS dt, "
                "CAST(1.25 AS DECIMAL(6,2)) AS dec_val, "
                "CAST('nan' AS DOUBLE) AS nan_val, "
                "EXTRACT(HOUR FROM TIMESTAMPTZ '2018-06-19 20:00:00+00') AS utc_hour"
            ),
            "format": "json",
        },
    )
    assert r.status_code == 200, r.text
    rows = r.json()
    assert len(rows) == 1
    row = rows[0]
    assert row["tz"] == "UTC"
    assert row["utc_hour"] == 20
    assert row["ts_naive"] == "2018-06-19T20:00:00"
    assert "2018-06-19T20:00:00" in row["ts_tz"]
    assert row["dt"] == "2018-06-19"
    assert row["dec_val"] == 1.25
    assert row["nan_val"] is None


def test_extension_context_config_resolution(monkeypatch):
    """Per-extension config merges globals, extension section, and env overrides."""
    monkeypatch.setenv("GRIDSIGHT_EXT_NLR_FLF_BUNDLES", "/env/bundles")
    base = {
        "*": {"shared": "yes", "bundles": "/global/bundles"},
        "nlr-flf": {"bundles": "/file/bundles", "extra": 42},
        "other": {"extra": 99},
    }
    resolved = _resolve_extension_config("nlr-flf", base)
    assert resolved["shared"] == "yes"
    assert resolved["extra"] == 42
    assert resolved["bundles"] == "/env/bundles"

    # Also verify ExtensionRegistry passes per-extension config into on_startup
    state = _FakeState()
    ext = _ReloadableExtension(state)
    reg = ExtensionRegistry()
    ctx = ExtensionContext(data_dir="/tmp", config={"phase0-demo": {"foo": "bar"}})
    reg.register(ext, ctx)
    assert ext.received_config == {"foo": "bar"}


def test_live_refresh_invalidates_caches_updates_geo_and_prunes_orphans(client):
    """POST /api/extensions/{ext}/refresh reloads extension, clears time_meta_json,
    updates geometry metadata, refreshes DuckDB views, and prunes removed scenarios.
    """
    app = client.app
    registry: ExtensionRegistry = app.state.extension_registry
    engine: DuckDBEngine = app.state.duckdb_engine

    state = _FakeState(version=1, scenarios=["run-1", "run-old"], dates=["2018-06-19"])
    ext = _ReloadableExtension(state)
    ctx = ExtensionContext(data_dir="/tmp", duckdb_conn=engine.conn, duckdb_lock=engine.lock)
    registry.register(ext, ctx)
    try:
        engine.register_extension("phase0-demo", ext)
        sync_extension_data(registry, extension_name="phase0-demo")

        # Prime the SQLite time_meta_json cache via /api/datasets/{id}/partitions
        sess = db.get_session()
        try:
            ds = (
                sess.query(Dataset)
                .filter(
                    Dataset.extension_name == "phase0-demo",
                    Dataset.extension_ref == "run-1--hourly",
                )
                .first()
            )
            assert ds is not None
            ds_id = ds.id
        finally:
            sess.close()

        r1 = client.get(f"/api/datasets/{ds_id}/partitions", headers=AUTH_HEADERS)
        assert r1.status_code == 200, r1.text
        meta1 = r1.json()
        assert meta1["dates"] == ["2018-06-19"]
        assert meta1["timezone"] == "UTC"

        # Mutate backing data: new date, updated version, removed run-old scenario
        state.version = 2
        state.dates = ["2018-06-19", "2018-06-20"]
        state.scenarios = ["run-1"]

        r_ref = client.post("/api/extensions/phase0-demo/refresh", headers=AUTH_HEADERS)
        assert r_ref.status_code == 200, r_ref.text
        assert state.refreshed == 1
        assert r_ref.json()["projects"][0]["scenarios"] == ["run-1"]

        # Partition metadata cache must be invalidated and return fresh dates
        r2 = client.get(f"/api/datasets/{ds_id}/partitions", headers=AUTH_HEADERS)
        assert r2.status_code == 200, r2.text
        meta2 = r2.json()
        assert meta2["dates"] == ["2018-06-19", "2018-06-20"]
        assert meta2["total_rows"] == 48
        assert meta2["timezone"] == "UTC"

        # DuckDB view must reflect version 2
        rq = client.post(
            "/api/query",
            headers=AUTH_HEADERS,
            json={"sql": "SELECT ver, peak_ts FROM ext_phase0_demo.summary", "format": "json"},
        )
        assert rq.status_code == 200, rq.text
        assert rq.json()[0]["ver"] == 2
        assert "2018-06-19T20:00:00" in rq.json()[0]["peak_ts"]

        # GeometryFile metadata updated in place & orphaned run-old pruned
        sess = db.get_session()
        try:
            geo = (
                sess.query(GeometryFile)
                .filter(
                    GeometryFile.extension_name == "phase0-demo",
                    GeometryFile.extension_ref == "__layer_geo__run-1--transformers",
                )
                .first()
            )
            assert geo is not None
            assert geo.name == "Transformers v2 Geometry"

            remaining_scens = [
                s.name
                for s in sess.query(Scenario)
                .join(Project)
                .filter(Project.extension_name == "phase0-demo")
                .all()
            ]
            assert remaining_scens == ["run-1"]

            remaining_layers = [
                l.name
                for l in sess.query(Layer)
                .filter(Layer.source_extension == "phase0-demo")
                .all()
            ]
            assert remaining_layers == ["run-1--transformers"]
        finally:
            sess.close()
    finally:
        registry._extensions.pop("phase0-demo", None)
        registry._manifests.pop("phase0-demo", None)
