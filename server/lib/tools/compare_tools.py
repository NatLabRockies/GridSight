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
        t = {"tile_id": raw} if isinstance(raw, str) else (dict(raw) if isinstance(raw, dict) else {})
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
        if not t.get("slot_id") and t.get("project") and t.get("scenario"):
            p_inline, s_inline = _split_project_scenario(t.get("project"), t.get("scenario"))
            if p_inline and s_inline:
                t["slot_id"] = _ensure_slot(p_inline, s_inline, label=t.get("title") or s_inline)
                t.setdefault("title", s_inline)
        if isinstance(t.get("hiddenBasemapFeatures"), list):
            t["hiddenBasemapFeatures"] = normalize_basemap_features(t["hiddenBasemapFeatures"])
        t.setdefault("tile_id", f"tile-{idx + 1}")
        resolved_tiles.append(t)

    return resolved_slots, resolved_tiles


def _split_project_scenario(project: Any, scenario: Any) -> tuple[str, str]:
    """Normalize slash-formatted project strings (e.g. project='p/s', scenario='s')."""
    p = str(project or "").strip()
    s = str(scenario or "").strip()
    if "/" in p:
        head, tail = p.split("/", 1)
        if not s or s == tail:
            return head.strip(), tail.strip()
    return p, s


def _normalize_slice_dict(raw: dict[str, Any]) -> dict[str, Any]:
    d = dict(raw or {})
    p, s = _split_project_scenario(d.get("project"), d.get("scenario"))
    d["project"] = p
    d["scenario"] = s
    return d


def _parse_slices(raw_slices: list[dict[str, Any]]) -> list[ScenarioSlice]:
    return [ScenarioSlice.from_dict(_normalize_slice_dict(s), i) for i, s in enumerate(raw_slices or [])]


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
    project, scenario = _split_project_scenario(args.get("project"), args.get("scenario"))
    if not project or not scenario:
        return json.dumps({"error": "Both 'project' and 'scenario' are required."})
    try:
        res = detect_stress_windows(engine.conn, engine._lock, project, scenario)
        return json.dumps(res, default=str)
    except (KeyError, ValueError) as exc:
        return json.dumps({"error": str(exc)})


def _exec_get_comparison_scorecard(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx["duckdb_engine"]
    slices = _parse_slices(args.get("slices") or [])
    if not slices:
        return json.dumps({"error": "'slices' must be a non-empty list of scenario slices."})
    try:
        res = compute_scorecard(
            engine.conn,
            engine._lock,
            slices,
            baseline_slot_id=args.get("baseline_slot_id"),
        )
        return json.dumps(res, default=str)
    except (KeyError, ValueError) as exc:
        return json.dumps({"error": str(exc)})


def _exec_get_comparison_delta(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx["duckdb_engine"]
    raw_base = args.get("baseline")
    raw_target = args.get("target")
    if (not raw_base or not raw_target) and isinstance(args.get("slices"), list) and len(args["slices"]) >= 2:
        raw_base = args["slices"][0]
        raw_target = args["slices"][1]
    if not raw_base or not raw_target:
        return json.dumps({
            "error": "Provide 'baseline' and 'target' scenario slice objects (or a 2-element 'slices' list).",
        })
    try:
        baseline = ScenarioSlice.from_dict(_normalize_slice_dict(raw_base), 0)
        target = ScenarioSlice.from_dict(_normalize_slice_dict(raw_target), 1)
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
    except (KeyError, ValueError) as exc:
        return json.dumps({"error": str(exc)})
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


def _compact_entity_series(res: dict[str, Any], *, max_samples: int = 8) -> dict[str, Any]:
    """Summarize hourly entity series for LLM context (~900 B instead of ~50 KB)."""
    aligned_axis = res.get("aligned_axis") or []
    n_pts = len(aligned_axis)
    step = max(1, n_pts // max_samples) if n_pts else 1
    sample_idx = list(range(0, n_pts, step))[:max_samples]
    if n_pts and sample_idx[-1] != n_pts - 1:
        sample_idx.append(n_pts - 1)

    compact_series: list[dict[str, Any]] = []
    for s in res.get("series") or []:
        vals = [v for v in (s.get("values") or []) if v is not None]
        raw_vals = s.get("values") or []
        labels = s.get("aligned_labels") or aligned_axis
        if vals:
            max_v = max(vals)
            min_v = min(vals)
            max_i = next((i for i, v in enumerate(raw_vals) if v == max_v), 0)
            min_i = next((i for i, v in enumerate(raw_vals) if v == min_v), 0)
            stats = {
                "count": len(vals),
                "min": round(float(min_v), 3),
                "max": round(float(max_v), 3),
                "mean": round(float(sum(vals) / len(vals)), 3),
                "sum": round(float(sum(vals)), 2),
                "peak_ts": labels[max_i] if max_i < len(labels) else None,
                "min_ts": labels[min_i] if min_i < len(labels) else None,
            }
        else:
            stats = {"count": 0}
        samples = [
            [labels[i] if i < len(labels) else i, round(float(raw_vals[i]), 3) if raw_vals[i] is not None else None]
            for i in sample_idx
            if i < len(raw_vals)
        ]
        compact_series.append({
            "slot_id": s.get("slot_id"),
            "label": s.get("label"),
            "stats": stats,
            "sample": samples,
        })

    compact_residuals: list[dict[str, Any]] = []
    for r in res.get("residuals") or []:
        dvals = [v for v in (r.get("values") or []) if v is not None]
        if dvals:
            compact_residuals.append({
                "slot_id": r.get("slot_id"),
                "min_delta": round(float(min(dvals)), 3),
                "max_delta": round(float(max(dvals)), 3),
                "mean_delta": round(float(sum(dvals) / len(dvals)), 3),
                "max_abs_delta": round(float(max(abs(v) for v in dvals)), 3),
            })

    return {
        "entity_id": res.get("entity_id"),
        "table_name": res.get("table_name"),
        "alignment": res.get("alignment"),
        "aligned_axis": [aligned_axis[0], aligned_axis[-1]] if n_pts >= 2 else aligned_axis,
        "total_points": n_pts,
        "series": compact_series,
        "residuals": compact_residuals,
    }


def _exec_get_comparison_entity_series(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx["duckdb_engine"]
    slices = _parse_slices(args.get("slices") or [])
    if not slices or not args.get("entity_id"):
        return json.dumps({"error": "Both 'slices' and 'entity_id' are required."})
    layer_kind = str(args.get("layer_kind") or "generators").strip().lower()
    default_table = "line_flow" if layer_kind in ("transmission", "branches", "lines") else "generation"
    table_name = str(args.get("table_name") or args.get("metric") or default_table)
    try:
        res = compute_entity_series(
            engine.conn,
            engine._lock,
            slices,
            entity_id=str(args["entity_id"]),
            table_name=table_name,
            alignment=str(args.get("alignment") or "sun_sat_window"),
            baseline_slot_id=args.get("baseline_slot_id"),
        )
        if not args.get("include_full_series"):
            res = _compact_entity_series(res)
        return json.dumps(res, default=str)
    except (KeyError, ValueError) as exc:
        return json.dumps({"error": str(exc)})


def _exec_configure_compare_tiles(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    db_mod = ctx.get("db")
    inject_bus = ctx["inject_bus"]
    raw_slots = args.get("slots") or args.get("slices")
    if isinstance(raw_slots, list):
        norm_slots = []
        for idx, s in enumerate(raw_slots):
            if isinstance(s, dict):
                sd = _normalize_slice_dict(s)
                sd.setdefault("slot_id", f"slot-{idx + 1}")
                norm_slots.append(sd)
        raw_slots = norm_slots
    resolved_slots, resolved_tiles = hydrate_compare_tiles_from_perspectives(
        raw_slots,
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
        "description": "Scenario slice. Only 'project' and 'scenario' are required; all other fields default automatically.",
        "properties": {
            "project": {"type": "string", "description": "Bulk project name (required)."},
            "scenario": {"type": "string", "description": "Bulk scenario name (required)."},
            "slot_id": {"type": "string", "description": "Optional slot ID (auto-assigned if omitted)."},
            "label": {"type": "string", "description": "Optional display label."},
            "window_preset": {"type": "string", "description": "Optional window preset (defaults to 'full')."},
            "start_ts": {"type": "string", "description": "Optional ISO start timestamp (defaults to full range)."},
            "end_ts": {"type": "string", "description": "Optional ISO end timestamp (defaults to full range)."},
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
        category="compare_layout",
        description=(
            "Open or configure the Cross-Scenario Comparison / Multi-Tile workspace live. "
            "Pass `slots` (list of `{project, scenario}`) and optional `tiles` "
            "(each with `tile_id`, `slot_id`, or `perspective_id` to hydrate from a saved "
            "Perspective). Use `update_map_view(tile_id=...)` to tweak any live tile in-place."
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
