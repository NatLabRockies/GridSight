"""Canonical ToolRegistry unifying in-app AI chat, MCP, and extension tool surfaces.

Provides:
- `ToolSpec`: immutable tool declaration + JSON Schema validation.
- `ToolContext`: capability-scoped execution context passed to tool handlers.
- `ToolTelemetry`: lightweight thread-safe invocation metrics (duration, ok/error
  rate, payload size, optional JSONL sink via `GRIDSIGHT_TOOL_TELEMETRY_PATH`).
- `ToolRegistry`: single-source-of-truth registry with namespace isolation for
  extension tools (`ext__<extension>__<tool>`) and core collision protection.
"""
from __future__ import annotations

from collections import deque
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import threading
import time
from typing import Any, Callable

_TOOL_NAME_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_SLUG_RE = re.compile(r"[^a-zA-Z0-9_-]+")
EXTENSION_TOOL_PREFIX = "ext__"


def sanitize_tool_segment(raw: str) -> str:
    """Normalize an extension or tool name segment for OpenAI/MCP tool naming."""
    slug = _SLUG_RE.sub("_", str(raw or "").strip()).strip("_").lower()
    if not slug:
        raise ValueError(f"Invalid empty tool name segment: {raw!r}")
    return slug


def make_extension_tool_name(extension: str, tool_name: str) -> str:
    """Build a collision-safe namespaced tool name (`ext__<ext>__<tool>`)."""
    ext_slug = sanitize_tool_segment(extension)
    tool_slug = sanitize_tool_segment(tool_name)
    full = f"{EXTENSION_TOOL_PREFIX}{ext_slug}__{tool_slug}"
    if len(full) > 64:
        raise ValueError(f"Namespaced extension tool name exceeds 64 chars: {full}")
    return full


@dataclass(frozen=True)
class ToolContext:
    """Capability-scoped execution context for core and extension tools."""

    surface: str = "chat"
    extension: str | None = None
    duckdb_engine: Any = None
    db: Any = None
    registry: Any = None
    inject_bus: Callable[[str, dict[str, Any]], Any] | None = None
    compare_active: bool | None = None

    def for_extension(self, extension_name: str) -> ToolContext:
        """Return a narrowed context bound to a specific extension."""
        return ToolContext(
            surface=self.surface,
            extension=extension_name,
            duckdb_engine=self.duckdb_engine,
            db=None,  # Extensions use sanctioned APIs, not raw core SQLite sessions.
            registry=None,
            inject_bus=self.inject_bus,
            compare_active=self.compare_active,
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "surface": self.surface,
            "extension": self.extension,
            "duckdb_engine": self.duckdb_engine,
            "db": self.db,
            "registry": self.registry,
            "inject_bus": self.inject_bus,
            "compare_active": self.compare_active,
        }


@dataclass(frozen=True)
class ToolInvocationRecord:
    ts: str
    surface: str
    tool: str
    extension: str | None
    duration_ms: float
    ok: bool
    error_kind: str | None
    response_bytes: int


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return round(sorted_vals[0], 3)
    idx = (len(sorted_vals) - 1) * (pct / 100.0)
    lo = int(idx)
    hi = min(lo + 1, len(sorted_vals) - 1)
    frac = idx - lo
    return round(sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * frac, 3)


class ToolTelemetry:
    """Thread-safe in-memory ring buffer + optional JSONL sink for tool metrics."""

    def __init__(self, max_records: int = 2000, jsonl_path: str | Path | None = None) -> None:
        self._lock = threading.Lock()
        self._records: deque[ToolInvocationRecord] = deque(maxlen=max_records)
        env_path = os.environ.get("GRIDSIGHT_TOOL_TELEMETRY_PATH", "").strip()
        resolved = jsonl_path or (env_path if env_path else None)
        self._jsonl_path = Path(resolved) if resolved else None

    def record(
        self,
        *,
        tool: str,
        surface: str = "chat",
        extension: str | None = None,
        duration_ms: float,
        ok: bool,
        error_kind: str | None = None,
        response_bytes: int = 0,
    ) -> ToolInvocationRecord:
        rec = ToolInvocationRecord(
            ts=datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            surface=surface,
            tool=tool,
            extension=extension,
            duration_ms=round(float(duration_ms), 3),
            ok=bool(ok),
            error_kind=error_kind,
            response_bytes=int(response_bytes),
        )
        with self._lock:
            self._records.append(rec)
            if self._jsonl_path is not None:
                try:
                    self._jsonl_path.parent.mkdir(parents=True, exist_ok=True)
                    with self._jsonl_path.open("a", encoding="utf-8") as f:
                        f.write(json.dumps(asdict(rec)) + "\n")
                except OSError:
                    pass
        return rec

    def records(self) -> list[ToolInvocationRecord]:
        with self._lock:
            return list(self._records)

    def clear(self) -> None:
        with self._lock:
            self._records.clear()

    def summary(self) -> dict[str, Any]:
        recs = self.records()
        by_tool: dict[str, list[ToolInvocationRecord]] = {}
        for r in recs:
            by_tool.setdefault(r.tool, []).append(r)

        per_tool: dict[str, dict[str, Any]] = {}
        for tool_name, group in sorted(by_tool.items()):
            durs = sorted(r.duration_ms for r in group)
            errors = sum(1 for r in group if not r.ok)
            avg_bytes = round(sum(r.response_bytes for r in group) / len(group), 1)
            per_tool[tool_name] = {
                "calls": len(group),
                "ok": len(group) - errors,
                "errors": errors,
                "error_rate": round(errors / len(group), 4),
                "p50_ms": _percentile(durs, 50),
                "p95_ms": _percentile(durs, 95),
                "avg_response_bytes": avg_bytes,
                "extension": group[0].extension,
            }

        all_durs = sorted(r.duration_ms for r in recs)
        total_errors = sum(1 for r in recs if not r.ok)
        return {
            "total_calls": len(recs),
            "total_errors": total_errors,
            "error_rate": round(total_errors / len(recs), 4) if recs else 0.0,
            "p50_ms": _percentile(all_durs, 50),
            "p95_ms": _percentile(all_durs, 95),
            "by_tool": per_tool,
        }


def validate_tool_schema(name: str, description: str, parameters: dict[str, Any]) -> list[str]:
    """Validate an OpenAI/MCP tool declaration schema and return any error strings."""
    errors: list[str] = []
    if not _TOOL_NAME_RE.match(name or ""):
        errors.append(f"Invalid tool name {name!r}: must match {_TOOL_NAME_RE.pattern}")
    if not (description or "").strip():
        errors.append(f"Tool {name!r} is missing a non-empty description")
    if not isinstance(parameters, dict) or parameters.get("type") != "object":
        errors.append(f"Tool {name!r} parameters must be a JSON Schema object with type='object'")
        return errors
    props = parameters.get("properties")
    if not isinstance(props, dict):
        errors.append(f"Tool {name!r} parameters.properties must be a dict")
        return errors
    required = parameters.get("required") or []
    if not isinstance(required, list):
        errors.append(f"Tool {name!r} parameters.required must be a list")
    else:
        for req_key in required:
            if req_key not in props:
                errors.append(
                    f"Tool {name!r} lists required key {req_key!r} not present in properties"
                )
    return errors


@dataclass(frozen=True)
class ToolSpec:
    name: str
    category: str
    description: str
    parameters: dict[str, Any]
    handler: Callable[[dict[str, Any], dict[str, Any]], str]
    extension: str | None = None

    def to_openai_declaration(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }

    def schema_errors(self) -> list[str]:
        return validate_tool_schema(self.name, self.description, self.parameters)


def _inspect_result_error(raw: str) -> tuple[bool, str | None]:
    try:
        parsed = json.loads(raw)
    except Exception:
        return True, None
    if isinstance(parsed, dict) and parsed.get("error"):
        return False, "tool_error"
    return True, None


class ToolRegistry:
    """Single-source-of-truth registry for GridSight core & extension LLM tools."""

    def __init__(self, telemetry: ToolTelemetry | None = None) -> None:
        self._specs: dict[str, ToolSpec] = {}
        self.telemetry = telemetry or ToolTelemetry()

    def register(self, spec: ToolSpec, *, allow_override: bool = False) -> ToolSpec:
        schema_errs = spec.schema_errors()
        if schema_errs:
            raise ValueError("; ".join(schema_errs))
        if spec.extension is not None and not spec.name.startswith(EXTENSION_TOOL_PREFIX):
            raise ValueError(
                f"Extension tool {spec.name!r} must use '{EXTENSION_TOOL_PREFIX}<ext>__<tool>' prefix"
            )
        existing = self._specs.get(spec.name)
        if existing is not None:
            if existing.extension is None and spec.extension is not None:
                raise ValueError(
                    f"Extension '{spec.extension}' cannot overwrite core tool '{spec.name}'"
                )
            if not allow_override and existing.extension != spec.extension:
                raise ValueError(f"Tool '{spec.name}' is already registered")
        self._specs[spec.name] = spec
        return spec

    def register_extension_tool(
        self,
        *,
        extension: str,
        name: str,
        description: str,
        parameters: dict[str, Any],
        handler: Callable[[dict[str, Any], dict[str, Any]], str],
        category: str = "extension",
    ) -> ToolSpec:
        """Register a custom extension tool under a collision-safe namespace."""
        full_name = make_extension_tool_name(extension, name)
        spec = ToolSpec(
            name=full_name,
            category=category,
            description=f"[{extension}] {description}",
            parameters=parameters,
            handler=handler,
            extension=extension,
        )
        return self.register(spec, allow_override=True)

    def unregister_extension(self, extension: str) -> int:
        """Remove all tools owned by `extension` (e.g., on hot-unload/reload)."""
        to_remove = [k for k, v in self._specs.items() if v.extension == extension]
        for k in to_remove:
            del self._specs[k]
        return len(to_remove)

    def has(self, name: str) -> bool:
        return name in self._specs

    def get(self, name: str) -> ToolSpec | None:
        return self._specs.get(name)

    def names(self, *, include_extensions: bool = True) -> list[str]:
        if include_extensions:
            return list(self._specs.keys())
        return [k for k, v in self._specs.items() if v.extension is None]

    def to_openai_declarations(
        self,
        *,
        include_extensions: bool = True,
        extensions: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for s in self._specs.values():
            if s.extension is None:
                out.append(s.to_openai_declaration())
            elif include_extensions and (extensions is None or s.extension in extensions):
                out.append(s.to_openai_declaration())
        return out

    def validate_all(self) -> list[str]:
        errors: list[str] = []
        for spec in self._specs.values():
            errors.extend(spec.schema_errors())
        return errors

    def dispatch(
        self,
        name: str,
        arguments: dict[str, Any],
        ctx: dict[str, Any] | ToolContext,
        *,
        surface: str | None = None,
    ) -> str:
        spec = self._specs.get(name)
        if spec is None:
            raise KeyError(f"Unknown unified tool: {name}")

        # Small-model harness normalizer: some 2B-4B models accidentally wrap tool
        # arguments inside `{"properties": {...}}` or `{"parameters": {...}}`.
        args = dict(arguments or {})
        declared_props = (spec.parameters.get("properties") or {}).keys()
        if len(args) == 1:
            only_key = next(iter(args))
            if (
                only_key in ("properties", "parameters", "arguments")
                and only_key not in declared_props
                and isinstance(args[only_key], dict)
            ):
                args = dict(args[only_key])

        if isinstance(ctx, ToolContext):
            effective_ctx = ctx.for_extension(spec.extension) if spec.extension else ctx
            ctx_dict = effective_ctx.as_dict()
            eff_surface = surface or effective_ctx.surface
        else:
            ctx_dict = dict(ctx or {})
            if spec.extension:
                ctx_dict["extension"] = spec.extension
                ctx_dict.pop("db", None)
                ctx_dict.pop("registry", None)
            eff_surface = surface or str(ctx_dict.get("surface") or "chat")

        t0 = time.perf_counter()
        try:
            raw = spec.handler(args, ctx_dict)
        except Exception as exc:
            dur_ms = (time.perf_counter() - t0) * 1000.0
            err_payload = json.dumps({"error": str(exc)})
            self.telemetry.record(
                tool=spec.name,
                surface=eff_surface,
                extension=spec.extension,
                duration_ms=dur_ms,
                ok=False,
                error_kind=type(exc).__name__,
                response_bytes=len(err_payload.encode("utf-8")),
            )
            raise

        dur_ms = (time.perf_counter() - t0) * 1000.0
        ok, err_kind = _inspect_result_error(raw)
        self.telemetry.record(
            tool=spec.name,
            surface=eff_surface,
            extension=spec.extension,
            duration_ms=dur_ms,
            ok=ok,
            error_kind=err_kind,
            response_bytes=len(raw.encode("utf-8")),
        )
        return raw

    def catalog_by_category(self) -> dict[str, list[dict[str, Any]]]:
        grouped: dict[str, list[dict[str, Any]]] = {}
        for s in self._specs.values():
            grouped.setdefault(s.category, []).append({
                "name": s.name,
                "description": s.description,
                "extension": s.extension,
                "parameters": list((s.parameters.get("properties") or {}).keys()),
            })
        return grouped


UNIFIED_TOOLS = ToolRegistry()

from lib.tools.compare_tools import register_compare_tools  # noqa: E402
from lib.tools.map_tools import register_map_tools  # noqa: E402
from lib.tools.sql_tools import register_sql_tools  # noqa: E402
from lib.tools.story_tools import register_story_tools  # noqa: E402

register_compare_tools(UNIFIED_TOOLS)
register_map_tools(UNIFIED_TOOLS)
register_sql_tools(UNIFIED_TOOLS)
register_story_tools(UNIFIED_TOOLS)

__all__ = [
    "EXTENSION_TOOL_PREFIX",
    "ToolContext",
    "ToolInvocationRecord",
    "ToolRegistry",
    "ToolSpec",
    "ToolTelemetry",
    "UNIFIED_TOOLS",
    "make_extension_tool_name",
    "sanitize_tool_segment",
    "validate_tool_schema",
]
