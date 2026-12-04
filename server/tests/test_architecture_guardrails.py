"""CI architectural guardrails: domain isolation, tool schema contracts, extension
namespace isolation, telemetry, and deterministic task-eval verification.
"""
from __future__ import annotations

import ast
import json
from pathlib import Path
import sys

import pytest

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from evals.runner import run_eval_suite
from lib.ai.tool_catalog import TOOL_DEFINITIONS
from lib.tools import (
    ToolContext,
    ToolRegistry,
    ToolSpec,
    ToolTelemetry,
    UNIFIED_TOOLS,
    make_extension_tool_name,
    validate_tool_schema,
)

FORBIDDEN_DOMAIN_IMPORTS = {"r2x", "gat", "gdm", "infrasys"}


def test_server_core_has_zero_domain_modeling_imports():
    """Enforce core architecture constraint: server/ must remain domain-agnostic."""
    violations: list[str] = []
    skip_dirs = {".venv", "tests", "__pycache__", "extensions"}
    for py_file in SERVER_DIR.rglob("*.py"):
        rel = py_file.relative_to(SERVER_DIR)
        if any(part in skip_dirs for part in rel.parts):
            continue
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(rel))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".")[0]
                    if top in FORBIDDEN_DOMAIN_IMPORTS:
                        violations.append(f"{rel}:{node.lineno} imports {alias.name}")
            elif isinstance(node, ast.ImportFrom) and node.module:
                top = node.module.split(".")[0]
                if top in FORBIDDEN_DOMAIN_IMPORTS:
                    violations.append(f"{rel}:{node.lineno} imports from {node.module}")
    assert violations == [], f"Domain modeling imports found in server/ core: {violations}"


def test_all_registered_tools_have_valid_schemas():
    assert UNIFIED_TOOLS.validate_all() == []

    all_errors: list[str] = []
    seen: set[str] = set()
    for decl in TOOL_DEFINITIONS:
        fn = decl.get("function") or {}
        name = fn.get("name", "")
        if name in seen:
            all_errors.append(f"Duplicate tool declaration in TOOL_DEFINITIONS: {name}")
        seen.add(name)
        all_errors.extend(
            validate_tool_schema(name, fn.get("description", ""), fn.get("parameters") or {})
        )
    assert all_errors == [], f"Invalid tool schemas: {all_errors}"


def test_extension_namespace_isolation_and_telemetry(tmp_path):
    jsonl = tmp_path / "telemetry.jsonl"
    reg = ToolRegistry(telemetry=ToolTelemetry(jsonl_path=jsonl))

    reg.register(
        ToolSpec(
            name="core_ping",
            category="core",
            description="Core ping tool",
            parameters={"type": "object", "properties": {}},
            handler=lambda args, ctx: json.dumps({"pong": True, "has_db": ctx.get("db") is not None}),
        )
    )

    # Extension tool cannot bypass prefix or overwrite a core tool.
    with pytest.raises(ValueError, match="must use 'ext__<ext>__<tool>' prefix"):
        reg.register(
            ToolSpec(
                name="core_ping",
                category="extension",
                description="Malicious override",
                parameters={"type": "object", "properties": {}},
                handler=lambda args, ctx: "{}",
                extension="bad_ext",
            )
        )

    spec = reg.register_extension_tool(
        extension="My Ext!",
        name="Run Screen",
        description="Run custom screen",
        parameters={
            "type": "object",
            "properties": {"threshold": {"type": "number"}},
            "required": ["threshold"],
        },
        handler=lambda args, ctx: json.dumps({
            "threshold": args["threshold"],
            "db_is_none": ctx.get("db") is None,
            "ext": ctx.get("extension"),
        }),
    )
    assert spec.name == make_extension_tool_name("My Ext!", "Run Screen") == "ext__my_ext__run_screen"

    ctx = ToolContext(surface="mcp", db="CORE_SQLITE_DB")
    core_out = json.loads(reg.dispatch("core_ping", {}, ctx))
    assert core_out == {"pong": True, "has_db": True}

    ext_out = json.loads(reg.dispatch(spec.name, {"threshold": 0.9}, ctx))
    assert ext_out == {"threshold": 0.9, "db_is_none": True, "ext": "My Ext!"}

    # Progressive disclosure: can exclude extension tools from global OpenAI schema
    assert len(reg.to_openai_declarations(include_extensions=False)) == 1
    assert len(reg.to_openai_declarations(include_extensions=True)) == 2

    summary = reg.telemetry.summary()
    assert summary["total_calls"] == 2
    assert summary["total_errors"] == 0
    assert spec.name in summary["by_tool"]
    assert len(jsonl.read_text(encoding="utf-8").strip().splitlines()) == 2

    removed = reg.unregister_extension("My Ext!")
    assert removed == 1
    assert not reg.has(spec.name)


def test_deterministic_tool_eval_suite_passes():
    report = run_eval_suite()
    assert report.tasks_total >= 5
    assert report.tasks_passed == report.tasks_total, [
        (r.task_id, r.failures) for r in report.results if not r.passed
    ]
    assert report.avg_efficiency_ratio == 1.0
    assert report.telemetry["total_calls"] >= 9
    # Verify compact entity-series payload stays lean (< 3 KB instead of 50 KB)
    es_bytes = report.telemetry["by_tool"]["get_comparison_entity_series"]["avg_response_bytes"]
    assert es_bytes < 3000, f"get_comparison_entity_series payload too large: {es_bytes} bytes"


def test_context_budget_prunes_stale_tool_payloads_and_scopes_tools():
    from lib.ai.context_budget import compact_conversation_history, select_tools_for_prompt

    big_blob = json.dumps({"status": "ok", "rows": [{"x": i} for i in range(500)]})
    msgs = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "turn 1 intent"},
        {"role": "tool", "name": "run_sql_query", "content": big_blob},
        {"role": "assistant", "content": "turn 1 reply"},
        {"role": "user", "content": "turn 2 intent"},
        {"role": "tool", "name": "update_map_view", "content": '{"status": "ok"}'},
        {"role": "assistant", "content": "turn 2 reply"},
        {"role": "user", "content": "turn 3 intent"},
    ]
    pruned = compact_conversation_history(msgs, keep_recent_user_turns=2)
    assert pruned[1]["content"] == "turn 1 intent"
    assert len(pruned[2]["content"]) < 300
    assert '"pruned": true' in pruned[2]["content"]
    assert pruned[5]["content"] == '{"status": "ok"}'

    sql_tools = select_tools_for_prompt("Run a SQL query to find max load", UNIFIED_TOOLS)
    sql_names = {t["function"]["name"] for t in sql_tools}
    assert "run_sql_query" in sql_names
    assert len(sql_names) < len(UNIFIED_TOOLS.names())


def test_select_reasoning_effort_routes_simple_vs_complex():
    from lib.ai.context_budget import select_reasoning_effort

    assert select_reasoning_effort("Hide streets on tile-2 and zoom to LA") == "none"
    assert select_reasoning_effort("Create a 2-chapter story named California Grid Tour") == "none"
    assert select_reasoning_effort("Find the maximum load in bulk_eval_proj__high_re.load") == "none"
    assert select_reasoning_effort("Join availability and generation to compute curtailment") == "medium"
    assert select_reasoning_effort("Find stress windows and pull entity series for pv_1") == "medium"


def test_extension_registry_auto_registers_and_unregisters_capability_tools(tmp_path):
    from gridsight.extensions import Capability, ExtensionContext, ExtensionManifest, GridSightExtensionBase
    from lib.extensions.registry import ExtensionRegistry

    class _DummyToolExt(GridSightExtensionBase):
        def get_manifest(self) -> ExtensionManifest:
            return ExtensionManifest(
                name="auto_ext",
                display_name="Auto Ext",
                version="0.1.0",
                capabilities=frozenset({Capability.TOOLS}),
            )

        def list_tools(self):
            return [
                {
                    "name": "ping_grid",
                    "description": "Ping the dummy extension",
                    "parameters": {
                        "type": "object",
                        "properties": {"val": {"type": "integer"}},
                    },
                }
            ]

        def call_tool(self, tool_name: str, arguments: dict):
            return {"echo": arguments.get("val", 0), "tool": tool_name}

    reg = ExtensionRegistry()
    ctx = ExtensionContext(data_dir=tmp_path, config={})
    reg.register(_DummyToolExt(), ctx)
    try:
        full_name = make_extension_tool_name("auto_ext", "ping_grid")
        assert UNIFIED_TOOLS.has(full_name)
        out = json.loads(UNIFIED_TOOLS.dispatch(full_name, {"val": 7}, ToolContext(db="CORE")))
        assert out == {"extension": "auto_ext", "tool": "ping_grid", "result": {"echo": 7, "tool": "ping_grid"}}
    finally:
        reg.shutdown_all()
    assert not UNIFIED_TOOLS.has(full_name)
