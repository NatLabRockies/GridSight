"""Consolidated sparse-patch map view tool (`update_map_view`).

Unifies camera panning, basemap selection, basemap feature detail, per-layer
visibility, and per-layer styling into a single sparse merge-patch contract
(omitted keys are left untouched, like JS `{ ...current, ...patch }`).

Works identically for:
- The single-scenario main map (`tile_id` omitted)
- Any live Compare tile (`tile_id` set, emitting one atomic `patch-compare-tile`)
"""
from __future__ import annotations

import json
import re
from typing import Any

from lib.tools.tile_routing import (
    VALID_BASEMAP_FEATURES,
    VALID_BASEMAPS,
    normalize_basemap_features,
    normalize_color_options,
    normalize_tile_layer_key,
)

_STYLE_KEY_ALIASES: dict[str, str] = {
    "radius_scale": "radiusScale",
    "radius_min_pixels": "radiusMinPixels",
    "radius_max_pixels": "radiusMaxPixels",
    "radius_units": "radiusUnits",
    "width_scale": "widthScale",
    "width_min_pixels": "widthMinPixels",
    "width_max_pixels": "widthMaxPixels",
    "width_units": "widthUnits",
    "fill_color": "fillColor",
    "line_color": "lineColor",
    "color_by": "colorBy",
    "generation_visible": "generationVisible",
    "capacity_visible": "capacityVisible",
}


def _snake_to_camel(key: str) -> str:
    if key in _STYLE_KEY_ALIASES:
        return _STYLE_KEY_ALIASES[key]
    if "_" not in key:
        return key
    parts = key.split("_")
    return parts[0] + "".join(p.capitalize() for p in parts[1:] if p)


def _normalize_layer_style_patch(raw_opts: dict[str, Any]) -> dict[str, Any]:
    normalized: dict[str, Any] = {}
    for k, v in raw_opts.items():
        if k == "visible" or v is None:
            continue
        normalized[_snake_to_camel(str(k))] = v
    return normalize_color_options(normalized)


def _validate_basemap_features(
    hidden_features: list[str] | None,
    visible_features: list[str] | None,
) -> tuple[list[str] | None, str | None]:
    """Validate and resolve declarative basemap feature lists into canonical hidden list."""
    known = set(VALID_BASEMAP_FEATURES)
    if hidden_features is not None and visible_features is not None:
        return None, "Pass either hidden_basemap_features or visible_basemap_features, not both."
    if hidden_features is not None:
        if not isinstance(hidden_features, list):
            return None, "hidden_basemap_features must be a list of strings."
        norm = normalize_basemap_features(hidden_features)
        unknown = sorted(set(norm) - known)
        if unknown:
            return None, (
                f"Unknown basemap features: {unknown}. "
                f"Valid categories: {list(VALID_BASEMAP_FEATURES)} (aliases like 'streets', 'highways' also accepted)."
            )
        return sorted(norm), None
    if visible_features is not None:
        if not isinstance(visible_features, list):
            return None, "visible_basemap_features must be a list of strings."
        norm = normalize_basemap_features(visible_features)
        unknown = sorted(set(norm) - known)
        if unknown:
            return None, (
                f"Unknown basemap features: {unknown}. "
                f"Valid categories: {list(VALID_BASEMAP_FEATURES)}."
            )
        return sorted(known - set(norm)), None
    return None, None


def _parse_camera(raw: Any) -> tuple[dict[str, float] | None, str | None]:
    if raw is None:
        return None, None
    if not isinstance(raw, dict):
        return None, "camera must be an object with latitude and longitude."
    cam: dict[str, float] = {}
    if "latitude" in raw or "longitude" in raw:
        try:
            cam["latitude"] = float(raw["latitude"])
            cam["longitude"] = float(raw["longitude"])
        except (KeyError, TypeError, ValueError):
            return None, "camera requires numeric latitude and longitude when panning."
    for k in ("zoom", "bearing", "pitch"):
        if k in raw and raw[k] is not None:
            try:
                cam[k] = float(raw[k])
            except (TypeError, ValueError):
                return None, f"camera.{k} must be a number."
    if not cam:
        return None, None
    return cam, None


def _exec_update_map_view(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    inject_bus = ctx["inject_bus"]
    tile_id = str(args["tile_id"]).strip() if args.get("tile_id") else None

    # 1. Validate basemap
    basemap: str | None = None
    if args.get("basemap") is not None:
        basemap = str(args["basemap"]).strip().lower()
        if basemap not in VALID_BASEMAPS:
            return json.dumps({
                "error": f"Unknown basemap '{basemap}'. Valid basemaps: {list(VALID_BASEMAPS)}",
            })

    # 2. Validate basemap features
    hidden_features, feat_err = _validate_basemap_features(
        args.get("hidden_basemap_features"),
        args.get("visible_basemap_features"),
    )
    if feat_err:
        return json.dumps({"error": feat_err})

    # 3. Validate camera
    camera, cam_err = _parse_camera(args.get("camera"))
    if cam_err:
        return json.dumps({"error": cam_err})

    # 4. Validate layers
    raw_layers = args.get("layers")
    if raw_layers is not None and not isinstance(raw_layers, dict):
        return json.dumps({"error": "layers must be an object mapping layer keys to partial option objects."})

    applied: dict[str, Any] = {}

    if tile_id:
        patch: dict[str, Any] = {}
        layer_style_patches: dict[str, dict[str, Any]] = {}

        if camera is not None:
            patch["cameraLink"] = "independent"
            patch["camera"] = camera
            applied["camera"] = camera
        if basemap is not None:
            patch["baseLayer"] = basemap
            applied["basemap"] = basemap
        if hidden_features is not None:
            patch["hiddenBasemapFeatures"] = hidden_features
            applied["hidden_basemap_features"] = hidden_features

        if isinstance(raw_layers, dict):
            applied_layers: dict[str, dict[str, Any]] = {}
            for raw_key, opts in raw_layers.items():
                if not isinstance(opts, dict):
                    continue
                low = str(raw_key).strip().lower()
                lk = normalize_tile_layer_key(raw_key)
                layer_diff: dict[str, Any] = {}
                if "visible" in opts and opts["visible"] is not None:
                    vis = bool(opts["visible"])
                    if "gen" in low:
                        patch["showGenerators"] = vis
                    elif "trans" in low or "tx" in low or "line" in low:
                        patch["showTransmission"] = vis
                    layer_diff["visible"] = vis
                style_patch = _normalize_layer_style_patch(opts)
                if style_patch:
                    layer_style_patches[lk] = {
                        **(layer_style_patches.get(lk) or {}),
                        **style_patch,
                    }
                    layer_diff.update(style_patch)
                if layer_diff:
                    applied_layers[lk] = layer_diff
            if applied_layers:
                applied["layers"] = applied_layers

        if not patch and not layer_style_patches:
            return json.dumps({
                "error": "No valid patch fields supplied. Provide at least one of camera, basemap, hidden_basemap_features, visible_basemap_features, or layers.",
            })

        bus_payload: dict[str, Any] = {
            "type": "patch-compare-tile",
            "tileId": tile_id,
            "patch": patch,
        }
        if layer_style_patches:
            bus_payload["layerStylePatches"] = layer_style_patches
        inject_bus("mcp", bus_payload)
        resp: dict[str, Any] = {
            "status": "ok",
            "target": f"tile:{tile_id}",
            "tile_id": tile_id,
            "applied": applied,
        }
        if ctx.get("compare_active") is False:
            resp["compare_active"] = False
            resp["warning"] = (
                "Compare workspace is not open yet. If the user asked to open a "
                "multi-tile comparison, call `configure_compare_tiles` now."
            )
        return json.dumps(resp)

    # Single-scenario main map target
    if camera is not None:
        vp = dict(camera)
        inject_bus("viewport", vp)
        applied["camera"] = camera

    if basemap is not None or hidden_features is not None:
        bm_payload: dict[str, Any] = {"type": "set-basemap"}
        if basemap is not None:
            bm_payload["basemap"] = basemap
            applied["basemap"] = basemap
        if hidden_features is not None:
            bm_payload["hiddenFeatures"] = hidden_features
            applied["hidden_basemap_features"] = hidden_features
        inject_bus("mcp", bm_payload)

    if isinstance(raw_layers, dict):
        applied_layers = {}
        for raw_key, opts in raw_layers.items():
            if not isinstance(opts, dict):
                continue
            layer_diff = {}
            is_numeric = bool(re.fullmatch(r"\d+", str(raw_key).strip()))
            if is_numeric:
                lid = int(str(raw_key).strip())
                if "visible" in opts and opts["visible"] is not None:
                    vis = bool(opts["visible"])
                    inject_bus("mcp", {"type": "set-layer-visibility", "layerId": lid, "visible": vis})
                    layer_diff["visible"] = vis
                style_patch = _normalize_layer_style_patch(opts)
                if style_patch:
                    inject_bus("mcp", {"type": "set-layer-geo-mapping", "layerId": lid, "style": style_patch})
                    layer_diff.update(style_patch)
            else:
                # Non-numeric keys on main map still record applied style patch
                if "visible" in opts and opts["visible"] is not None:
                    layer_diff["visible"] = bool(opts["visible"])
                layer_diff.update(_normalize_layer_style_patch(opts))
            if layer_diff:
                applied_layers[str(raw_key)] = layer_diff
        if applied_layers:
            applied["layers"] = applied_layers

    if not applied:
        return json.dumps({
            "error": "No valid patch fields supplied. Provide at least one of camera, basemap, hidden_basemap_features, visible_basemap_features, or layers.",
        })

    return json.dumps({
        "status": "ok",
        "target": "main",
        "applied": applied,
    })


def register_map_tools(registry: Any) -> None:
    """Register the consolidated sparse-patch map view tool into `ToolRegistry`."""
    from lib.tools import ToolSpec

    registry.register(
        ToolSpec(
            name="update_map_view",
            category="map",
            description=(
                "Sparse merge-patch for the map view or a specific live Compare tile (via `tile_id`). "
                "Omitted fields are left untouched (like JS `{ ...current, ...patch }`). "
                "Use this single atomic tool to pan/zoom `camera`, switch `basemap`, toggle "
                "`hidden_basemap_features` / `visible_basemap_features`, and update per-layer "
                "visibility or styling (`layers`) in one call."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "tile_id": {
                        "type": "string",
                        "description": (
                            "Optional Compare tile ID (e.g. 'tile-2'). Omit to update the main "
                            "single-scenario map; set to atomically patch that live Compare tile."
                        ),
                    },
                    "camera": {
                        "type": "object",
                        "description": "Optional camera pan/zoom target.",
                        "properties": {
                            "latitude": {"type": "number"},
                            "longitude": {"type": "number"},
                            "zoom": {"type": "number"},
                            "bearing": {"type": "number"},
                            "pitch": {"type": "number"},
                        },
                    },
                    "basemap": {
                        "type": "string",
                        "enum": list(VALID_BASEMAPS),
                        "description": "Optional basemap style ID.",
                    },
                    "hidden_basemap_features": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": (
                            "Declarative list of basemap feature categories to hide "
                            "(roads_major, roads_minor, water, waterways, labels; aliases "
                            "'streets' and 'highways' also accepted). Pass [] to show all."
                        ),
                    },
                    "visible_basemap_features": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": (
                            "Inverse of hidden_basemap_features: show only these categories "
                            "and hide all others."
                        ),
                    },
                    "layers": {
                        "type": "object",
                        "description": (
                            "Sparse map of layer key ('generators', 'transmission', 'GeneratorLayer', "
                            "'TransmissionLayer', or numeric layer ID) to partial style/visibility "
                            "patches, e.g. {'generators': {'visible': true, 'radiusScale': 1.8}, "
                            "'transmission': {'visible': false, 'widthScale': 2.0}}."
                        ),
                        "additionalProperties": {
                            "type": "object",
                            "properties": {
                                "visible": {"type": "boolean"},
                                "radiusScale": {"type": "number"},
                                "widthScale": {"type": "number"},
                                "opacity": {"type": "number"},
                                "fillColor": {"type": "string"},
                                "lineColor": {"type": "string"},
                            },
                        },
                    },
                },
            },
            handler=_exec_update_map_view,
        )
    )
