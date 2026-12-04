"""Canonical single-scenario -> Compare tile routing payload builders.

Shared by both `server/mcp_server.py` and `server/lib/ai/tools.py` so live
`tile_id` routing and basemap/layer alias normalization behave identically
across MCP and in-app AI chat.
"""
from __future__ import annotations

from typing import Any

VALID_BASEMAPS: tuple[str, ...] = ("dark-matter", "positron", "voyager", "satellite")
VALID_BASEMAP_FEATURES: tuple[str, ...] = (
    "roads_major",
    "roads_minor",
    "water",
    "waterways",
    "labels",
)

_FEATURE_ALIASES: dict[str, str] = {
    "streets": "roads_minor",
    "street": "roads_minor",
    "roads": "roads_minor",
    "local_roads": "roads_minor",
    "highways": "roads_major",
    "highway": "roads_major",
    "freeways": "roads_major",
    "major_roads": "roads_major",
    "water_bodies": "water",
    "rivers": "waterways",
    "pois": "labels",
    "places": "labels",
}


def normalize_basemap_features(features: list[str] | None) -> list[str]:
    """Normalize friendly basemap feature aliases (e.g. 'streets' -> 'roads_minor')."""
    if not features:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for raw in features:
        key = str(raw).strip().lower()
        canonical = _FEATURE_ALIASES.get(key, key)
        if canonical and canonical not in seen:
            seen.add(canonical)
            out.append(canonical)
    return out


def normalize_tile_layer_key(layer_id: int | str) -> str:
    """Normalize a layer identifier or alias for per-tile `layerStyles` routing."""
    low = str(layer_id).strip().lower()
    if low in ("gen", "generator", "generators", "generatorlayer"):
        return "GeneratorLayer"
    if low in ("tx", "trans", "transmission", "transmissionlayer"):
        return "TransmissionLayer"
    return str(layer_id)


def normalize_color_options(options: dict[str, Any] | None) -> dict[str, Any]:
    """Convert `#rrggbb` strings on `*Color` keys to `[r, g, b, 220]` RGBA lists."""
    opts = dict(options or {})
    for k, v in list(opts.items()):
        if isinstance(v, str) and k.endswith("Color") and v.startswith("#") and len(v) == 7:
            opts[k] = [int(v[1:3], 16), int(v[3:5], 16), int(v[5:7], 16), 220]
    return opts


def build_tile_pan_payload(
    tile_id: str,
    latitude: float,
    longitude: float,
    zoom: float = 5.0,
) -> dict[str, Any]:
    return {
        "type": "patch-compare-tile",
        "tileId": str(tile_id),
        "patch": {
            "cameraLink": "independent",
            "camera": {
                "latitude": float(latitude),
                "longitude": float(longitude),
                "zoom": float(zoom),
            },
        },
    }


def build_tile_basemap_payload(
    tile_id: str,
    basemap: str | None = None,
    hidden_features: list[str] | None = None,
) -> dict[str, Any]:
    patch: dict[str, Any] = {}
    if basemap is not None:
        patch["baseLayer"] = basemap
    if hidden_features is not None:
        patch["hiddenBasemapFeatures"] = normalize_basemap_features(hidden_features)
    return {
        "type": "patch-compare-tile",
        "tileId": str(tile_id),
        "patch": patch,
    }


def build_tile_layer_visibility_payload(
    tile_id: str,
    layer_id: str,
    visible: bool,
) -> dict[str, Any] | None:
    low = str(layer_id).strip().lower()
    patch: dict[str, Any] = {}
    if "gen" in low:
        patch["showGenerators"] = bool(visible)
    elif "trans" in low or "tx" in low or "line" in low:
        patch["showTransmission"] = bool(visible)
    else:
        return None
    return {
        "type": "patch-compare-tile",
        "tileId": str(tile_id),
        "patch": patch,
    }


def build_tile_layer_options_payload(
    tile_id: str,
    layer_id: int | str,
    options: dict[str, Any] | None,
) -> dict[str, Any]:
    return {
        "type": "patch-compare-tile",
        "tileId": str(tile_id),
        "layerKey": normalize_tile_layer_key(layer_id),
        "layerStylePatch": normalize_color_options(options),
    }
