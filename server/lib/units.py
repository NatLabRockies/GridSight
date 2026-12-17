"""GridSight unit registry & Arrow field-metadata helpers backed by UnitArrow.

Domain-agnostic: loads UnitArrow's core + domain registries, tags Arrow tables
at egress, and preserves ``ARROW:extension:name`` / ``ARROW:extension:metadata``
across Arrow IPC endpoints.
"""

from __future__ import annotations

import json
import logging
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

import pyarrow as pa

logger = logging.getLogger(__name__)

ASSETS_DIR = Path(__file__).resolve().parent / "unit_assets"
CORE_TOML = ASSETS_DIR / "core.toml"
POWER_SYSTEMS_TOML = ASSETS_DIR / "power-systems.toml"
WASM_PATH = ASSETS_DIR / "unitarrow_wasm.wasm"

EXTENSION_NAME = "unitarrow.quantity.v1"
EXTENSION_NAME_BYTES = EXTENSION_NAME.encode()
ARROW_EXT_NAME_KEY = b"ARROW:extension:name"
ARROW_EXT_META_KEY = b"ARROW:extension:metadata"


@lru_cache(maxsize=1)
def get_registry():
    """Return the composed effective UnitArrow Registry, or None if unavailable."""
    try:
        import unitarrow
    except ImportError:
        logger.warning("unitarrow package not installed; Arrow unit tagging disabled")
        return None

    paths = [str(p) for p in (CORE_TOML, POWER_SYSTEMS_TOML) if p.is_file()]
    if not paths:
        logger.warning("No UnitArrow registry TOML files found in %s", ASSETS_DIR)
        return None
    if len(paths) == 1:
        return unitarrow.Registry.from_path(paths[0])
    return unitarrow.Registry.compose_paths(paths)


@lru_cache(maxsize=1)
def get_merged_registry_toml() -> str:
    """Merge core.toml and domain registries into a single TOML string for unitarrow-wasm.

    ``unitarrow-wasm``'s ``ua_load_registry`` accepts a single TOML document.
    This helper keeps ``core.toml`` intact and appends any non-duplicate
    sections (``[dimension.*]``, ``[unit.*]``, ``[registry.ambiguous.*]``)
    from ``power-systems.toml`` so the browser resolves the exact same units
    as the Python backend.
    """
    if not CORE_TOML.is_file():
        return ""
    core_text = CORE_TOML.read_text(encoding="utf-8")
    if not POWER_SYSTEMS_TOML.is_file():
        return core_text

    section_re = re.compile(r"^\[([^\]]+)\]\s*$")
    seen_sections: set[str] = set()
    for line in core_text.splitlines():
        m = section_re.match(line.strip())
        if m:
            seen_sections.add(m.group(1).strip())

    extra_lines: list[str] = ["\n# --- Composed domain registry: power-systems ---"]
    include_current = False
    for line in POWER_SYSTEMS_TOML.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        m = section_re.match(stripped)
        if m:
            sec = m.group(1).strip()
            include_current = sec not in seen_sections and sec != "registry"
            if include_current:
                seen_sections.add(sec)
                extra_lines.append("")
                extra_lines.append(line)
        elif include_current:
            extra_lines.append(line)

    return core_text + "\n" + "\n".join(extra_lines) + "\n"


def read_field_unit_metadata(field: pa.Field | None) -> dict[str, Any] | None:
    """Parse UnitArrow JSON metadata from a pyarrow.Field, or return None."""
    if field is None or not field.metadata:
        return None
    md = field.metadata
    raw: bytes | None = None
    if md.get(ARROW_EXT_NAME_KEY) == EXTENSION_NAME_BYTES:
        raw = md.get(ARROW_EXT_META_KEY)
    elif EXTENSION_NAME_BYTES in md:
        raw = md.get(EXTENSION_NAME_BYTES)
    if not raw:
        return None
    try:
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) and isinstance(parsed.get("unit"), str) else None
    except Exception:
        return None


def read_field_unit(field: pa.Field | None) -> str | None:
    """Return the canonical unit string on a pyarrow.Field, or None if untagged."""
    meta = read_field_unit_metadata(field)
    return meta["unit"] if meta else None


def extract_unit_field_metadata(field: pa.Field | None) -> dict[bytes, bytes]:
    """Return canonical ``ARROW:extension:*`` metadata bytes for ``field`` (empty if untagged)."""
    if field is None or not field.metadata:
        return {}
    md = field.metadata
    if md.get(ARROW_EXT_NAME_KEY) == EXTENSION_NAME_BYTES and ARROW_EXT_META_KEY in md:
        return {
            ARROW_EXT_NAME_KEY: EXTENSION_NAME_BYTES,
            ARROW_EXT_META_KEY: md[ARROW_EXT_META_KEY],
        }
    if EXTENSION_NAME_BYTES in md:
        return {
            ARROW_EXT_NAME_KEY: EXTENSION_NAME_BYTES,
            ARROW_EXT_META_KEY: md[EXTENSION_NAME_BYTES],
        }
    return {}


def build_unit_field_metadata(unit: str | None) -> dict[bytes, bytes]:
    """Build canonical ``ARROW:extension:*`` metadata bytes for a unit string."""
    if not unit:
        return {}
    reg = get_registry()
    if reg is not None:
        try:
            blob = reg.metadata(unit)
            return {
                ARROW_EXT_NAME_KEY: EXTENSION_NAME_BYTES,
                ARROW_EXT_META_KEY: blob.encode("utf-8"),
            }
        except Exception:
            logger.debug("UnitArrow could not canonicalize unit %r; skipping tag", unit)
            return {}
    # Fallback when unitarrow wheel is absent: emit spec-compliant JSON.
    blob = json.dumps({"unit": unit, "grammar": 1}, separators=(",", ":"))
    return {
        ARROW_EXT_NAME_KEY: EXTENSION_NAME_BYTES,
        ARROW_EXT_META_KEY: blob.encode("utf-8"),
    }


def tag_table(table: pa.Table, units: dict[str, str], *, strict: bool = False) -> pa.Table:
    """Attach UnitArrow metadata to columns of a pyarrow.Table."""
    if not units:
        return table
    reg = get_registry()
    if reg is not None:
        import unitarrow
        return unitarrow.tag(table, units, reg, strict=strict)
    fields = []
    for f in table.schema:
        u = units.get(f.name)
        if u:
            md = dict(f.metadata or {})
            md.update(build_unit_field_metadata(u))
            fields.append(f.with_metadata(md))
        else:
            fields.append(f)
    return table.cast(pa.schema(fields, metadata=table.schema.metadata))
