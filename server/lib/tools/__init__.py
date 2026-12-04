"""Canonical ToolRegistry unifying in-app AI chat and MCP tool surfaces."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable


@dataclass(frozen=True)
class ToolSpec:
    name: str
    category: str
    description: str
    parameters: dict[str, Any]
    handler: Callable[[dict[str, Any], dict[str, Any]], str]

    def to_openai_declaration(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }


class ToolRegistry:
    """Single-source-of-truth registry for GridSight LLM tools."""

    def __init__(self) -> None:
        self._specs: dict[str, ToolSpec] = {}

    def register(self, spec: ToolSpec) -> ToolSpec:
        self._specs[spec.name] = spec
        return spec

    def has(self, name: str) -> bool:
        return name in self._specs

    def get(self, name: str) -> ToolSpec | None:
        return self._specs.get(name)

    def names(self) -> list[str]:
        return list(self._specs.keys())

    def to_openai_declarations(self) -> list[dict[str, Any]]:
        return [s.to_openai_declaration() for s in self._specs.values()]

    def dispatch(self, name: str, arguments: dict[str, Any], ctx: dict[str, Any]) -> str:
        spec = self._specs.get(name)
        if spec is None:
            raise KeyError(f"Unknown unified tool: {name}")
        return spec.handler(arguments or {}, ctx)

    def catalog_by_category(self) -> dict[str, list[dict[str, Any]]]:
        grouped: dict[str, list[dict[str, Any]]] = {}
        for s in self._specs.values():
            grouped.setdefault(s.category, []).append({
                "name": s.name,
                "description": s.description,
                "parameters": list((s.parameters.get("properties") or {}).keys()),
            })
        return grouped


UNIFIED_TOOLS = ToolRegistry()

from lib.tools.compare_tools import register_compare_tools  # noqa: E402

register_compare_tools(UNIFIED_TOOLS)

__all__ = ["ToolSpec", "ToolRegistry", "UNIFIED_TOOLS"]
