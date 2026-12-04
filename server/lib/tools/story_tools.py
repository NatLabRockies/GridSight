"""Chat- & MCP-native Story authoring tool (`create_story`).

Allows users to create complete, multi-chapter GridSight Stories purely through
chat or MCP in a single atomic call:
- Creates (or reuses) `Perspective` rows for each chapter (supporting both
  single-scenario views and multi-tile `compare` views).
- Creates (or optionally replaces) the `Story` row with `description` and
  `guiding_prompt`.
- Creates ordered `StoryStep` rows with `narration` and `suggested_prompts`.
- Optionally activates the new story immediately in the UI via `apply-story`.
"""
from __future__ import annotations

import json
from typing import Any

from lib.tools.compare_tools import _normalize_slice_dict, hydrate_compare_tiles_from_perspectives
from lib.tools.tile_routing import VALID_BASEMAPS, normalize_basemap_features


def _build_chapter_view_state(ch: dict[str, Any]) -> dict[str, Any]:
    """Convert a sparse chat chapter spec into a canonical Perspective view_state."""
    vs: dict[str, Any] = {}
    if isinstance(ch.get("view_state"), dict):
        vs.update(ch["view_state"])

    proj = ch.get("project")
    scen = ch.get("scenario")
    if proj and scen:
        vs["scenario"] = {"project": str(proj), "scenario": str(scen)}

    cam = ch.get("camera") or ch.get("view")
    if isinstance(cam, dict):
        vs["view"] = {
            k: float(v)
            for k, v in cam.items()
            if k in ("latitude", "longitude", "zoom", "bearing", "pitch") and v is not None
        }

    if ch.get("basemap"):
        bm = str(ch["basemap"]).strip().lower()
        if bm in VALID_BASEMAPS:
            vs["basemap"] = bm

    if isinstance(ch.get("hidden_basemap_features"), list):
        vs["hiddenBasemapFeatures"] = normalize_basemap_features(ch["hidden_basemap_features"])

    if isinstance(ch.get("layers"), dict):
        vs["layers"] = {"localStyle": ch["layers"]}

    if isinstance(ch.get("compare"), dict):
        cmp_in = dict(ch["compare"])
        raw_slots = cmp_in.get("slots") or cmp_in.get("slices")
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
            cmp_in.get("tiles"),
            lambda _pid: None,
        )
        vs["compare"] = {
            "active": True,
            "version": 1,
            "layoutMode": cmp_in.get("layout_mode") or cmp_in.get("layoutMode") or "grid",
            "gridPreset": cmp_in.get("grid_preset") or cmp_in.get("gridPreset") or "split_v",
            "slots": resolved_slots,
            "tiles": resolved_tiles,
            "baselineSlotId": (
                cmp_in.get("baseline_slot_id")
                or cmp_in.get("baselineSlotId")
                or (resolved_slots[0].get("slot_id") if resolved_slots else None)
            ),
            "alignment": cmp_in.get("alignment") or "summary",
            "aggMode": cmp_in.get("agg_mode") or cmp_in.get("aggMode") or "mean",
            "deltaFlavor": cmp_in.get("delta_flavor") or cmp_in.get("deltaFlavor") or "alpha_emphasis",
            "scorecardOpen": bool(cmp_in.get("scorecard_open", cmp_in.get("scorecardOpen", False))),
        }

    return vs


def _exec_create_story(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    db_mod = ctx.get("db")
    if db_mod is None or not hasattr(db_mod, "get_session"):
        return json.dumps({"error": "Database is not available for story creation."})

    name = str(args.get("name") or "").strip()
    chapters = args.get("chapters") or args.get("steps") or []
    if not name:
        return json.dumps({"error": "Story 'name' is required."})
    if not isinstance(chapters, list) or not chapters:
        return json.dumps({"error": "'chapters' must be a non-empty list of chapter objects."})

    from models.orm import Perspective, Story, StoryStep

    description = str(args.get("description") or "").strip()
    guiding_prompt = str(args.get("guiding_prompt") or "").strip() or None
    replace_existing = bool(args.get("replace_existing", False))
    activate = args.get("activate", True) is not False

    session = db_mod.get_session()
    try:
        if replace_existing:
            existing = session.query(Story).filter(Story.name == name).all()
            for old in existing:
                session.delete(old)
            session.flush()

        story = Story(
            name=name,
            description=description,
            guiding_prompt=guiding_prompt,
            owner="admin",
        )
        session.add(story)
        session.flush()

        created_chapters: list[dict[str, Any]] = []
        for idx, raw_ch in enumerate(chapters):
            if not isinstance(raw_ch, dict):
                continue
            ch_title = str(raw_ch.get("title") or raw_ch.get("name") or f"Chapter {idx + 1}").strip()
            ch_desc = str(raw_ch.get("description") or raw_ch.get("narration") or "").strip()
            ch_narration = str(raw_ch.get("narration") or ch_desc).strip()
            suggested = raw_ch.get("suggested_prompts")
            suggested_json = (
                json.dumps([str(p) for p in suggested if str(p).strip()])
                if isinstance(suggested, list) and suggested
                else None
            )

            pid = raw_ch.get("perspective_id")
            if pid is not None:
                persp = session.query(Perspective).filter(Perspective.id == int(pid)).first()
                if persp is None:
                    session.rollback()
                    return json.dumps({"error": f"Perspective {pid} not found for chapter '{ch_title}'."})
                perspective_id = persp.id
            else:
                vs = _build_chapter_view_state(raw_ch)
                persp = Perspective(
                    name=ch_title,
                    description=ch_desc,
                    owner="admin",
                    config_json=json.dumps(vs),
                )
                session.add(persp)
                session.flush()
                perspective_id = persp.id

            step = StoryStep(
                story_id=story.id,
                perspective_id=perspective_id,
                sort_order=idx,
                transition_type=str(raw_ch.get("transition_type") or "fade"),
                transition_duration_ms=int(raw_ch.get("transition_duration_ms") or 1000),
                narration=ch_narration,
                suggested_prompts=suggested_json,
            )
            session.add(step)
            session.flush()
            created_chapters.append({
                "order": idx,
                "step_id": step.id,
                "perspective_id": perspective_id,
                "title": ch_title,
            })

        session.commit()
        if hasattr(db_mod, "save_to_disk"):
            db_mod.save_to_disk()
        story_id = story.id
    except Exception as exc:
        session.rollback()
        return json.dumps({"error": f"Failed to create story: {exc}"})
    finally:
        session.close()

    inject_bus = ctx.get("inject_bus")
    if activate and callable(inject_bus):
        inject_bus("mcp", {"type": "apply-story", "storyId": story_id})

    return json.dumps({
        "status": "ok",
        "story_id": story_id,
        "name": name,
        "chapter_count": len(created_chapters),
        "chapters": created_chapters,
        "activated": activate,
    })


def register_story_tools(registry: Any) -> None:
    """Register `create_story` on `ToolRegistry`."""
    from lib.tools import ToolSpec

    registry.register(
        ToolSpec(
            name="create_story",
            category="stories",
            description=(
                "Create a complete multi-chapter GridSight Story purely through chat or MCP "
                "in a single call, persisting Perspectives + Story + ordered StorySteps and "
                "optionally opening it live in the UI. Each chapter can reference an existing "
                "`perspective_id` or specify inline `camera`, `basemap`, `hidden_basemap_features`, "
                "`project`/`scenario`, `layers`, or a multi-tile `compare` config."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "Story title (required)."},
                    "description": {"type": "string", "description": "High-level story summary."},
                    "guiding_prompt": {
                        "type": "string",
                        "description": "Optional narrative brief injected into the AI assistant while this story is active.",
                    },
                    "replace_existing": {
                        "type": "boolean",
                        "description": "If true, replace any existing story with the same name (default false).",
                    },
                    "activate": {
                        "type": "boolean",
                        "description": "If true (default), open and play the story immediately in the UI.",
                    },
                    "chapters": {
                        "type": "array",
                        "description": "Ordered list of chapters (at least 1 required).",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": {"type": "string", "description": "Chapter title."},
                                "narration": {"type": "string", "description": "Chapter commentary shown during playback."},
                                "description": {"type": "string", "description": "Short chapter summary."},
                                "suggested_prompts": {
                                    "type": "array",
                                    "items": {"type": "string"},
                                    "description": "Optional clickable follow-up prompts for this chapter.",
                                },
                                "perspective_id": {
                                    "type": "integer",
                                    "description": "Optional existing Perspective ID to reuse.",
                                },
                                "project": {"type": "string", "description": "Optional scenario project name."},
                                "scenario": {"type": "string", "description": "Optional scenario name."},
                                "basemap": {"type": "string", "enum": list(VALID_BASEMAPS)},
                                "hidden_basemap_features": {
                                    "type": "array",
                                    "items": {"type": "string"},
                                },
                                "camera": {
                                    "type": "object",
                                    "properties": {
                                        "latitude": {"type": "number"},
                                        "longitude": {"type": "number"},
                                        "zoom": {"type": "number"},
                                    },
                                },
                                "compare": {
                                    "type": "object",
                                    "description": "Optional multi-tile Compare workspace config (slots/slices, tiles, layout_mode, grid_preset, scorecard_open).",
                                },
                            },
                            "required": ["title"],
                        },
                    },
                },
                "required": ["name", "chapters"],
            },
            handler=_exec_create_story,
        )
    )
