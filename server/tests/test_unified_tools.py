"""Tests for the unified AI/MCP tool registry, live tile_id routing, and bulk_catalog split."""
from __future__ import annotations

import json
import sys
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from lib.ai.tool_catalog import TOOL_DEFINITIONS
from lib.ai.tools import execute_tool
from lib.tools import UNIFIED_TOOLS
from lib.tools.compare_tools import hydrate_compare_tiles_from_perspectives
from lib.tools.tile_routing import (
    build_tile_basemap_payload,
    build_tile_layer_options_payload,
    build_tile_layer_visibility_payload,
    build_tile_pan_payload,
    normalize_basemap_features,
    normalize_color_options,
    normalize_tile_layer_key,
)


def test_unified_compare_tools_registered_in_ai_catalog():
    expected = {
        "detect_stress_windows",
        "get_comparison_scorecard",
        "get_comparison_delta",
        "get_comparison_entity_series",
        "configure_compare_tiles",
    }
    assert expected.issubset(set(UNIFIED_TOOLS.names()))

    catalog_names = {t["function"]["name"] for t in TOOL_DEFINITIONS}
    assert expected.issubset(catalog_names)

    by_cat = UNIFIED_TOOLS.catalog_by_category()
    assert "compare" in by_cat
    assert "compare_layout" in by_cat
    assert len(by_cat["compare"]) + len(by_cat["compare_layout"]) >= 5


def test_tile_routing_normalizers_and_payloads():
    assert normalize_basemap_features(["streets", "highways", "labels", "streets"]) == [
        "roads_minor",
        "roads_major",
        "labels",
    ]
    assert normalize_basemap_features([]) == []

    assert normalize_tile_layer_key("transmission") == "TransmissionLayer"
    assert normalize_tile_layer_key("generators") == "GeneratorLayer"
    assert normalize_tile_layer_key("Substations") == "Substations"

    assert normalize_color_options({
        "fillColor": "#ff0000",
        "lineColor": "#00ff00",
        "radiusScale": 2.5,
    }) == {
        "fillColor": [255, 0, 0, 220],
        "lineColor": [0, 255, 0, 220],
        "radiusScale": 2.5,
    }

    assert build_tile_pan_payload("tile-1", latitude=34.05, longitude=-118.24, zoom=9.5) == {
        "type": "patch-compare-tile",
        "tileId": "tile-1",
        "patch": {
            "cameraLink": "independent",
            "camera": {
                "latitude": 34.05,
                "longitude": -118.24,
                "zoom": 9.5,
            },
        },
    }

    assert build_tile_basemap_payload(
        "tile-1", basemap="satellite", hidden_features=["streets", "labels"]
    ) == {
        "type": "patch-compare-tile",
        "tileId": "tile-1",
        "patch": {
            "baseLayer": "satellite",
            "hiddenBasemapFeatures": ["roads_minor", "labels"],
        },
    }

    assert build_tile_layer_visibility_payload("tile-1", "generators", False) == {
        "type": "patch-compare-tile",
        "tileId": "tile-1",
        "patch": {"showGenerators": False},
    }
    assert build_tile_layer_visibility_payload("tile-1", "transmission", True) == {
        "type": "patch-compare-tile",
        "tileId": "tile-1",
        "patch": {"showTransmission": True},
    }

    assert build_tile_layer_options_payload(
        "tile-1", "transmission", {"widthScale": 2.0, "lineColor": "#0000ff"}
    ) == {
        "type": "patch-compare-tile",
        "tileId": "tile-1",
        "layerKey": "TransmissionLayer",
        "layerStylePatch": {"widthScale": 2.0, "lineColor": [0, 0, 255, 220]},
    }


def test_hydrate_compare_tiles_from_perspectives():
    persp_view_state = {
        "scenario": {"project": "wecc", "scenario": "base"},
        "basemap": "satellite",
        "hiddenBasemapFeatures": ["streets", "labels"],
        "view": {"latitude": 34.05, "longitude": -118.24, "zoom": 9.0},
        "layers": {
            "localStyle": {"GeneratorLayer": {"radiusScale": 2.0}},
        },
    }

    def fake_fetch(pid: int) -> dict | None:
        if pid == 42:
            return {"id": 42, "name": "LA Satellite", "view_state": persp_view_state}
        return None

    hydrated_slots, hydrated_tiles = hydrate_compare_tiles_from_perspectives(
        slots=[],
        tiles=[{"tile_id": "la", "perspective_id": 42, "title": "Custom LA"}],
        fetch_perspective=fake_fetch,
    )

    assert len(hydrated_slots) == 1
    assert hydrated_slots[0]["project"] == "wecc"
    assert hydrated_slots[0]["scenario"] == "base"

    assert hydrated_tiles is not None
    t = hydrated_tiles[0]
    assert t["tile_id"] == "la"
    assert t["title"] == "Custom LA"
    assert t["baseLayer"] == "satellite"
    assert t["hiddenBasemapFeatures"] == ["roads_minor", "labels"]
    assert t["camera"]["latitude"] == 34.05
    assert t["cameraLink"] == "independent"
    assert t["layerStyles"] == {"GeneratorLayer": {"radiusScale": 2.0}}
    assert t["slot_id"] == hydrated_slots[0]["slot_id"]
    assert t["sourcePerspectiveId"] == 42


def test_execute_tool_routes_tile_id_and_configure_compare(monkeypatch):
    dispatched: list[tuple[str, dict]] = []

    def fake_inject(channel: str, payload: dict) -> dict:
        dispatched.append((channel, payload))
        return {"ok": True}

    monkeypatch.setattr("lib.ai.tools._inject_bus", fake_inject)

    out_pan = json.loads(
        execute_tool(
            "pan_map",
            {"latitude": 37.77, "longitude": -122.42, "zoom": 10, "tile_id": "sf"},
            duckdb_engine=None,
            registry=None,
            db=None,
        )
    )
    assert "sf" in out_pan["message"]
    assert dispatched[-1] == (
        "mcp",
        {
            "type": "patch-compare-tile",
            "tileId": "sf",
            "patch": {
                "cameraLink": "independent",
                "camera": {"latitude": 37.77, "longitude": -122.42, "zoom": 10.0},
            },
        },
    )

    out_bm = json.loads(
        execute_tool(
            "set_basemap",
            {"basemap": "dark-matter", "hidden_features": ["streets"], "tile_id": "sf"},
            duckdb_engine=None,
            registry=None,
            db=None,
        )
    )
    assert "sf" in out_bm["message"]
    assert dispatched[-1] == (
        "mcp",
        {
            "type": "patch-compare-tile",
            "tileId": "sf",
            "patch": {
                "baseLayer": "dark-matter",
                "hiddenBasemapFeatures": ["roads_minor"],
            },
        },
    )

    out_cmp = json.loads(
        execute_tool(
            "configure_compare_tiles",
            {
                "layout": "split-v",
                "slots": [{"slot_id": "a", "project": "p1", "scenario": "s1"}],
                "tiles": [{"tile_id": "t1", "slot_id": "a"}],
            },
            duckdb_engine=None,
            registry=None,
            db=None,
        )
    )
    assert out_cmp["status"] == "ok"
    assert dispatched[-1][0] == "mcp"
    assert dispatched[-1][1]["type"] == "configure-compare"


def test_bulk_catalog_router_is_mounted_on_app():
    from routes.bulk_catalog import router as bulk_router
    from routes.workflows import router as wf_router

    bulk_paths = {getattr(r, "path", None) for r in bulk_router.routes}
    wf_paths = {getattr(r, "path", None) for r in wf_router.routes}

    assert "/api/bulk/scenarios" in bulk_paths
    assert "/api/bulk/scenarios/register" in bulk_paths
    assert "/api/catalog/locations" in bulk_paths
    assert "/api/catalog/artifacts" in bulk_paths

    # Ensure they were cleanly removed from routes/workflows.py
    assert "/api/bulk/scenarios" not in wf_paths
    assert "/api/catalog/artifacts" not in wf_paths
