"""Unified Cross-Scenario Comparison tools (shared by in-app AI chat & MCP).

Registers all 5 comparison tools once in the canonical ToolRegistry and exports
`hydrate_compare_tiles_from_perspectives` so both MCP (`mcp_server.py`) and
in-process chat (`lib/ai/tools.py`) resolve `perspective_id` tiles identically.
"""
from __future__ import annotations

import json
from typing import Any, Callable

from lib.compare_engine import (
    ScenarioSlice,
    compute_entity_series,
    compute_scorecard,
    compute_spatial_delta,
    detect_stress_windows,
)
from lib.tools.tile_routing import normalize_basemap_features


def hydrate_compare_tiles_from_perspectives(
    slots: list[dict[str, Any]] | None,
    tiles: list[dict[str, Any]] | None,
    fetch_perspective: Callable[[int], dict[str, Any] | None],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]] | None]:
    """Resolve `perspective_id` entries on Compare tiles via `fetch_perspective`.

    A Perspective is equivalent to a styled single-scenario tile: its scenario,
    camera (`view`), basemap, `hiddenBasemapFeatures`, and `layers.localStyle`
    hydrate the tile automatically while any explicit keys on the tile dict
    override the Perspective's defaults.
    """
    resolved_slots = [dict(s) for s in (slots or [])]
    if not tiles:
        return resolved_slots, tiles

    def _ensure_slot(project: str, scenario: str, label: str | None = None) -> str:
        for s in resolved_slots:
            if s.get("project") == project and s.get("scenario") == scenario:
                return str(s["slot_id"])
        sid = f"slot-{len(resolved_slots) + 1}"
        resolved_slots.append({
            "slot_id": sid,
            "project": project,
            "scenario": scenario,
            "label": label or scenario,
            "window_preset": "full",
            "start_ts": None,
            "end_ts": None,
        })
        return sid

    resolved_tiles: list[dict[str, Any]] = []
    for idx, raw in enumerate(tiles):
        t = dict(raw)
        pid = t.pop("perspective_id", None)
        if pid is None:
            pid = t.get("sourcePerspectiveId")
        if pid is not None:
            try:
                persp = fetch_perspective(int(pid))
            except Exception:
                persp = None
            if isinstance(persp, dict):
                vs = persp.get("view_state") or {}
                scen = vs.get("scenario") or {}
                proj = scen.get("project")
                scen_name = scen.get("scenario")
                if proj and scen_name and not t.get("slot_id"):
                    t["slot_id"] = _ensure_slot(proj, scen_name)
                t.setdefault("title", persp.get("name") or scen_name or f"Tile {idx + 1}")
                t.setdefault("renderMode", "raw")
                if vs.get("basemap") and not t.get("baseLayer"):
                    t["baseLayer"] = vs["basemap"]
                if isinstance(vs.get("hiddenBasemapFeatures"), list) and "hiddenBasemapFeatures" not in t:
                    t["hiddenBasemapFeatures"] = normalize_basemap_features(vs["hiddenBasemapFeatures"])
                p_cam = vs.get("view") or vs.get("camera")
                if isinstance(p_cam, dict) and "camera" not in t:
                    t["camera"] = p_cam
                    t.setdefault("cameraLink", "independent")
                local_style = (vs.get("layers") or {}).get("localStyle")
                if isinstance(local_style, dict) and local_style and "layerStyles" not in t:
                    t["layerStyles"] = local_style
                t["sourcePerspectiveId"] = int(pid)
        if isinstance(t.get("hiddenBasemapFeatures"), list):
            t["hiddenBasemapFeatures"] = normalize_basemap_features(t["hiddenBasemapFeatures"])
        t.setdefault("tile_id", f"tile-{idx + 1}")
        resolved_tiles.append(t)

    return resolved_slots, resolved_tiles


def _parse_slices(raw_slices: list[dict[str, Any]]) -> list[ScenarioSlice]:
    return [ScenarioSlice.from_dict(s, i) for i, s in enumerate(raw_slices or [])]


def _fetch_perspective_from_db(db_mod: Any, pid: int) -> dict[str, Any] | None:
    if db_mod is None:
        return None
    from models.orm import Perspective

    session = db_mod.get_session()
    try:
        row = session.query(Perspective).filter(Perspective.id == int(pid)).first()
        if not row:
            return None
        try:
            vs = json.loads(row.config_json) if row.config_json else {}
        except Exception:
            vs = {}
        return {"id": row.id, "name": row.name, "view_state": vs}
    finally:
        session.close()


def _exec_detect_stress_windows(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx["duckdb_engine"]
    res = detect_stress_windows(
        engine.conn,
        engine._lock,
        str(args["project"]),
        str(args["scenario"]),
    )
    return json.dumps(res, default=str)


def _exec_get_comparison_scorecard(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx["duckdb_engine"]
    slices = _parse_slices(args.get("slices") or [])
    res = compute_scorecard(
        engine.conn,
        engine._lock,
        slices,
        baseline_slot_id=args.get("baseline_slot_id"),
    )
    return json.dumps(res, default=str)


def _exec_get_comparison_delta(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx["duckdb_engine"]
    baseline = ScenarioSlice.from_dict(args["baseline"], 0)
    target = ScenarioSlice.from_dict(args["target"], 1)
    res = compute_spatial_delta(
        engine.conn,
        engine._lock,
        baseline,
        target,
        layer_kind=str(args.get("layer_kind") or "generators"),
        metric=args.get("metric"),
        alignment=str(args.get("alignment") or "summary"),
        agg_mode=str(args.get("agg_mode") or "mean"),
        step_index=int(args.get("step_index") or 0),
        include_geometry=False,
    )
    # Return compact top-N movers + summary so LLM context stays lean
    top_n = max(1, min(100, int(args.get("top_n") or 20)))
    values = res.get("values") or {}
    ranked = sorted(
        (
            {
                "entity_id": eid,
                "val_a": tup[0],
                "val_b": tup[1],
                "delta": tup[2],
                "pct_delta": tup[3],
                "norm_delta": tup[4],
            }
            for eid, tup in values.items()
        ),
        key=lambda item: abs(float(item["delta"] or 0.0)),
        reverse=True,
    )
    return json.dumps(
        {
            "summary": res.get("summary"),
            "top_movers": ranked[:top_n],
            "total_entities": len(values),
        },
        default=str,
    )


def _exec_get_comparison_entity_series(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx["duckdb_engine"]
    slices = _parse_slices(args.get("slices") or [])
    layer_kind = str(args.get("layer_kind") or "generators").strip().lower()
    default_table = "line_flow" if layer_kind in ("transmission", "branches", "lines") else "generation"
    table_name = str(args.get("table_name") or args.get("metric") or default_table)
    res = compute_entity_series(
        engine.conn,
        engine._lock,
        slices,
        entity_id=str(args["entity_id"]),
        table_name=table_name,
        alignment=str(args.get("alignment") or "sun_sat_window"),
        baseline_slot_id=args.get("baseline_slot_id"),
    )
    return json.dumps(res, default=str)


def _exec_configure_compare_tiles(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    db_mod = ctx.get("db")
    inject_bus = ctx["inject_bus"]
    resolved_slots, resolved_tiles = hydrate_compare_tiles_from_perspectives(
        args.get("slots"),
        args.get("tiles"),
        lambda pid: _fetch_perspective_from_db(db_mod, pid),
    )
    cfg: dict[str, Any] = {
        "version": 1,
        "layoutMode": args.get("layout_mode") or "grid",
        "gridPreset": args.get("grid_preset") or "hero_left",
        "tileTree": args.get("tile_tree"),
        "slots": resolved_slots,
        "tiles": resolved_tiles,
        "baselineSlotId": args.get("baseline_slot_id")
        or (resolved_slots[0].get("slot_id") if resolved_slots else None),
        "alignment": args.get("alignment") or "summary",
        "aggMode": args.get("agg_mode") or "mean",
        "stepIndex": int(args.get("step_index") or 0),
        "deltaFlavor": args.get("delta_flavor") or "alpha_emphasis",
        "alphaFloor": int(args.get("alpha_floor") if args.get("alpha_floor") is not None else 28),
        "genMetric": args.get("gen_metric") or "generation",
        "txMetric": args.get("tx_metric") or "loading_pct",
        "showGenerators": args.get("show_generators", True) is not False,
        "showTransmission": args.get("show_transmission", True) is not False,
        "scorecardOpen": bool(args.get("scorecard_open", False)),
    }
    inject_bus("mcp", {"type": "configure-compare", "active": True, "config": cfg})
    return json.dumps({
        "status": "ok",
        "layoutMode": cfg["layoutMode"],
        "slot_count": len(resolved_slots),
        "tile_count": len(resolved_tiles) if resolved_tiles else len(resolved_slots),
    })


def register_compare_tools(registry) -> None:
    """Register all 5 canonical comparison tools on `registry`."""
    from lib.tools import ToolSpec

    slice_schema = {
        "type": "object",
        "properties": {
            "slot_id": {"type": "string"},
            "project": {"type": "string"},
            "scenario": {"type": "string"},
            "label": {"type": "string"},
            "window_preset": {"type": "string"},
            "start_ts": {"type": "string"},
            "end_ts": {"type": "string"},
        },
        "required": ["project", "scenario"],
    }

    registry.register(ToolSpec(
        name="detect_stress_windows",
        category="compare",
        description=(
            "Detect standard Sun-Sat 7-day stress windows (peak load, min net load, "
            "peak curtailment, peak congestion) for a bulk scenario."
        ),
        parameters={
            "type": "object",
            "properties": {
                "project": {"type": "string", "description": "Bulk project name."},
                "scenario": {"type": "string", "description": "Bulk scenario name."},
            },
            "required": ["project", "scenario"],
        },
        handler=_exec_detect_stress_windows,
    ))

    registry.register(ToolSpec(
        name="get_comparison_scorecard",
        category="compare",
        description=(
            "Compute an N-way Bulk PCM KPI Scorecard (demand, generation, VRE share, "
            "storage charging, curtailment, line loading, unserved energy) across "
            "2-6 scenario slices with deltas vs baseline."
        ),
        parameters={
            "type": "object",
            "properties": {
                "slices": {"type": "array", "items": slice_schema},
                "baseline_slot_id": {"type": "string"},
            },
            "required": ["slices"],
        },
        handler=_exec_get_comparison_scorecard,
    ))

    registry.register(ToolSpec(
        name="get_comparison_delta",
        category="compare",
        description=(
            "Compute spatial delta summary and top-N changed assets between a baseline "
            "and target scenario slice (generators or transmission)."
        ),
        parameters={
            "type": "object",
            "properties": {
                "baseline": slice_schema,
                "target": slice_schema,
                "layer_kind": {"type": "string", "enum": ["generators", "transmission"]},
                "metric": {"type": "string"},
                "alignment": {"type": "string", "enum": ["summary", "sun_sat_window", "day_of_year", "exact"]},
                "agg_mode": {"type": "string", "enum": ["mean", "max", "min", "sum", "timestamp"]},
                "step_index": {"type": "integer"},
                "top_n": {"type": "integer"},
            },
            "required": ["baseline", "target"],
        },
        handler=_exec_get_comparison_delta,
    ))

    registry.register(ToolSpec(
        name="get_comparison_entity_series",
        category="compare",
        description=(
            "Fetch aligned multi-scenario timeseries (with residuals vs baseline and "
            "quantile fan) for a single generator or transmission branch."
        ),
        parameters={
            "type": "object",
            "properties": {
                "slices": {"type": "array", "items": slice_schema},
                "entity_id": {"type": "string"},
                "layer_kind": {"type": "string", "enum": ["generators", "transmission"]},
                "metric": {"type": "string"},
                "alignment": {"type": "string", "enum": ["sun_sat_window", "day_of_year", "exact"]},
                "baseline_slot_id": {"type": "string"},
            },
            "required": ["slices", "entity_id"],
        },
        handler=_exec_get_comparison_entity_series,
    ))

    registry.register(ToolSpec(
        name="configure_compare_tiles",
        category="compare",
        description=(
            "Open and configure the Cross-Scenario Comparison / Multi-Tile workspace live. "
            "A saved Perspective is equivalent to a styled tile: pass `perspective_id` on "
            "any tile entry to hydrate its scenario, camera, basemap, hiddenBasemapFeatures, "
            "and layerStyles automatically. Use `tile_id` on set_basemap / pan_map / "
            "set_layer_options / set_layer_visibility to tweak any live tile in-place."
        ),
        parameters={
            "type": "object",
            "properties": {
                "slots": {"type": "array", "items": slice_schema},
                "tiles": {
                    "type": "array",
                    "items": {"type": "object"},
                    "description": (
                        "Per-tile configs. Each entry may pass `perspective_id` (hydrating "
                        "all single-scenario styling) plus comparison overrides (`tile_id`, "
                        "`slot_id`, `renderMode`, `cameraLink`, `camera`, `deltaFlavor`)."
                    ),
                },
                "layout_mode": {"type": "string", "enum": ["grid", "delta", "swipe"]},
                "grid_preset": {"type": "string", "enum": ["hero_left", "hero_top", "even"]},
                "tile_tree": {"type": "object"},
                "baseline_slot_id": {"type": "string"},
                "alignment": {"type": "string", "enum": ["summary", "sun_sat_window", "day_of_year", "exact"]},
                "agg_mode": {"type": "string", "enum": ["mean", "max", "min", "sum", "timestamp"]},
                "step_index": {"type": "integer"},
                "delta_flavor": {"type": "string", "enum": ["alpha_emphasis", "diverging", "normalized_pct", "signed_mw"]},
                "alpha_floor": {"type": "integer"},
                "gen_metric": {"type": "string"},
                "tx_metric": {"type": "string"},
                "show_generators": {"type": "boolean"},
                "show_transmission": {"type": "boolean"},
                "scorecard_open": {"type": "boolean"},
            },
        },
        handler=_exec_configure_compare_tiles,
    ))
