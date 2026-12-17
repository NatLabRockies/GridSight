"""Task-based evaluation harness for GridSight AI & MCP tool calls.

Usage (deterministic offline CI mode):
    cd server && .venv/bin/python -m evals.runner
    cd server && .venv/bin/python -m evals.runner --json

To evaluate a live LLM agent, implement `AgentDriver.run_task(task, env)` and
pass it to `run_eval_suite(driver=...)`.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from typing import Any, Protocol
import urllib.error
import urllib.request

import duckdb
import pyarrow as pa
import pyarrow.parquet as pq
import yaml

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from lib.ai.context_budget import (
    SET_REASONING_EFFORT_DECL,
    compact_conversation_history,
    select_reasoning_effort,
    select_tools_for_prompt,
)
from lib.ai.tools import execute_tool
from lib.bulk_catalog import BulkCatalogManager
from lib.tools import ToolContext, ToolRegistry, ToolTelemetry, UNIFIED_TOOLS
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from models.orm import Base, Story

DEFAULT_TASKS_PATH = Path(__file__).resolve().parent / "tasks.yaml"


class _EvalSQLiteDB:
    """In-memory SQLite ORM facade for testing Story/Perspective tools in evals."""

    def __init__(self) -> None:
        self._engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(self._engine)
        self._Session = sessionmaker(bind=self._engine)

    def get_session(self):
        return self._Session()

    def save_to_disk(self) -> None:
        pass

    def close(self) -> None:
        self._engine.dispose()


class _EvalDuckDBEngine:
    """Minimal DuckDBEngine facade compatible with compare_tools & eval fixtures."""

    def __init__(self, conn: duckdb.DuckDBPyConnection) -> None:
        self.conn = conn
        self._lock = threading.RLock()
        self.lock = self._lock


def _write_eval_scenario(
    out_dir: Path,
    *,
    start_sunday: datetime,
    week1_load: float,
    week2_load: float,
    week1_pv: float,
    week2_pv: float,
) -> dict[str, str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    pq.write_table(
        pa.Table.from_pylist([
            {"entity_id": "pv_1", "name": "PV 1", "bus_id": "b1", "display_group": "PV", "capacity_mw": 100.0, "is_vre": True, "status": "active", "lon": -121.5, "lat": 38.5},
            {"entity_id": "gas_1", "name": "Gas 1", "bus_id": "b2", "display_group": "Gas-CC", "capacity_mw": 200.0, "is_vre": False, "status": "active", "lon": -120.8, "lat": 38.2},
            {"entity_id": "batt_new", "name": "New Battery", "bus_id": "b1", "display_group": "Battery", "capacity_mw": 60.0, "is_vre": False, "status": "active", "lon": -121.2, "lat": 38.4},
        ]),
        out_dir / "generators.parquet",
    )
    pq.write_table(
        pa.Table.from_pylist([
            {"entity_id": "line_12", "name": "Line 1-2", "from_bus_id": "b1", "to_bus_id": "b2", "voltage_kv": 230.0, "voltage_class": "230-345 kV", "rating_mw": 200.0, "lon": -121.1, "lat": 38.3},
        ]),
        out_dir / "branches.parquet",
    )

    hours = [start_sunday + timedelta(hours=h) for h in range(336)]
    load_rows, avail_rows, gen_rows, flow_rows = [], [], [], []
    for i, ts in enumerate(hours):
        wk2 = i >= 168
        dem = week2_load if wk2 else week1_load
        pv_av = week2_pv if wk2 else week1_pv
        pv_gen = pv_av - (12.0 if wk2 else 2.0)
        load_rows.append({"entity_id": "SYS", "timestamp": ts, "value_mw": dem})
        avail_rows.append({"entity_id": "pv_1", "timestamp": ts, "value_mw": pv_av})
        gen_rows.append({"entity_id": "pv_1", "timestamp": ts, "value_mw": pv_gen})
        gen_rows.append({"entity_id": "gas_1", "timestamp": ts, "value_mw": max(0.0, dem - pv_gen)})
        gen_rows.append({"entity_id": "batt_new", "timestamp": ts, "value_mw": -10.0 if wk2 else 20.0})
        flow_rows.append({"entity_id": "line_12", "timestamp": ts, "value_mw": 190.0 if wk2 else 95.0})

    pq.write_table(pa.Table.from_pylist(load_rows), out_dir / "load.parquet")
    pq.write_table(pa.Table.from_pylist(avail_rows), out_dir / "availability.parquet")
    pq.write_table(pa.Table.from_pylist(gen_rows), out_dir / "generation.parquet")
    pq.write_table(pa.Table.from_pylist(flow_rows), out_dir / "line_flow.parquet")
    return {
        "generators": str(out_dir / "generators.parquet"),
        "branches": str(out_dir / "branches.parquet"),
        "load": str(out_dir / "load.parquet"),
        "availability": str(out_dir / "availability.parquet"),
        "generation": str(out_dir / "generation.parquet"),
        "line_flow": str(out_dir / "line_flow.parquet"),
    }


class EvalEnvironment:
    """Isolated DuckDB + mock bus + telemetry environment for grading tool trajectories."""

    def __init__(self, tmp_dir: Path) -> None:
        self._tmp_dir = tmp_dir
        self.conn = duckdb.connect(":memory:")
        self.duckdb_engine = _EvalDuckDBEngine(self.conn)
        self.catalog = BulkCatalogManager(data_dir=tmp_dir)
        start = datetime(2024, 7, 7, 0, 0, 0)  # Sunday
        base_tables = _write_eval_scenario(
            tmp_dir / "base",
            start_sunday=start,
            week1_load=120.0,
            week2_load=170.0,
            week1_pv=40.0,
            week2_pv=55.0,
        )
        high_re_tables = _write_eval_scenario(
            tmp_dir / "high_re",
            start_sunday=start,
            week1_load=125.0,
            week2_load=195.0,
            week1_pv=70.0,
            week2_pv=95.0,
        )
        self.catalog.register_scenario(
            project="eval_proj",
            system_id="sys1",
            scenario="base",
            tables=base_tables,
            conn=self.conn,
            duckdb_lock=self.duckdb_engine.lock,
        )
        self.catalog.register_scenario(
            project="eval_proj",
            system_id="sys1",
            scenario="high_re",
            tables=high_re_tables,
            conn=self.conn,
            duckdb_lock=self.duckdb_engine.lock,
        )

        self.db = _EvalSQLiteDB()
        self.telemetry = ToolTelemetry()
        self.bus_events: list[tuple[str, dict[str, Any]]] = []
        self.call_results: list[dict[str, Any]] = []
        self.compare_active: bool = False
        self._register_demo_extension_tool()

    def _register_demo_extension_tool(self) -> None:
        def _rank_feeders(args: dict[str, Any], ctx: dict[str, Any]) -> str:
            limit = int(args.get("limit") or 3)
            feeders = [
                {"feeder_id": "F-101", "peak_pct": 112.4},
                {"feeder_id": "F-204", "peak_pct": 98.7},
                {"feeder_id": "F-309", "peak_pct": 84.1},
            ][:limit]
            return json.dumps({
                "feeders": feeders,
                "db_isolated": ctx.get("db") is None,
                "extension": ctx.get("extension"),
            })

        UNIFIED_TOOLS.register_extension_tool(
            extension="eval_ext",
            name="rank_feeders",
            description="Rank top loaded distribution feeders for evaluation.",
            parameters={
                "type": "object",
                "properties": {"limit": {"type": "integer", "description": "Max feeders"}},
            },
            handler=_rank_feeders,
        )

    def reset_trace(self) -> None:
        self.bus_events.clear()
        self.call_results.clear()
        self.compare_active = False

    def inject_bus(self, channel: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.bus_events.append((channel, payload))
        if payload.get("type") == "configure-compare":
            self.compare_active = payload.get("active", True) is not False
        return {"ok": True}

    def invoke(self, tool_name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        import lib.ai.tools as ai_tools

        orig_inject = ai_tools._inject_bus
        ai_tools._inject_bus = self.inject_bus
        t0 = time.perf_counter()
        try:
            if UNIFIED_TOOLS.has(tool_name):
                ctx = ToolContext(
                    surface="eval",
                    duckdb_engine=self.duckdb_engine,
                    db=self.db,
                    registry=None,
                    inject_bus=self.inject_bus,
                    compare_active=self.compare_active,
                )
                raw = UNIFIED_TOOLS.dispatch(tool_name, arguments, ctx, surface="eval")
            else:
                raw = execute_tool(
                    tool_name,
                    arguments,
                    duckdb_engine=self.duckdb_engine,
                    registry=None,
                    db=self.db,
                )
        except Exception as exc:
            raw = json.dumps({"error": f"{type(exc).__name__}: {exc}"})
        finally:
            ai_tools._inject_bus = orig_inject

        dur_ms = (time.perf_counter() - t0) * 1000.0
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"raw": raw}
        is_err = isinstance(parsed, dict) and bool(parsed.get("error"))
        self.telemetry.record(
            tool=tool_name,
            surface="eval",
            extension=UNIFIED_TOOLS.get(tool_name).extension if UNIFIED_TOOLS.has(tool_name) else None,
            duration_ms=dur_ms,
            ok=not is_err,
            error_kind="tool_error" if is_err else None,
            response_bytes=len(raw.encode("utf-8")),
        )
        rec = {
            "tool": tool_name,
            "arguments": arguments,
            "result": parsed,
            "duration_ms": round(dur_ms, 3),
            "ok": not is_err,
        }
        self.call_results.append(rec)
        return rec

    def close(self) -> None:
        UNIFIED_TOOLS.unregister_extension("eval_ext")
        self.db.close()
        self.conn.close()


class AgentDriver(Protocol):
    """Protocol for pluggable eval drivers (deterministic golden or live LLM)."""

    def run_task(self, task: dict[str, Any], env: EvalEnvironment) -> None:
        ...


class GoldenTrajectoryDriver:
    """Offline deterministic driver that executes each task's golden_calls."""

    def run_task(self, task: dict[str, Any], env: EvalEnvironment) -> None:
        for step in task.get("golden_calls") or []:
            env.invoke(step["tool"], step.get("arguments") or {})


def _extract_fallback_tool_calls(content: str, known_names: set[str]) -> list[dict[str, Any]]:
    """Fallback parser for small local models that emit JSON tool calls in text."""
    if not content:
        return []
    found: list[dict[str, Any]] = []
    decoder = json.JSONDecoder()
    idx = 0
    while idx < len(content):
        brace = content.find("{", idx)
        if brace == -1:
            break
        try:
            obj, end = decoder.raw_decode(content, brace)
        except Exception:
            idx = brace + 1
            continue
        idx = end
        if isinstance(obj, dict):
            name = obj.get("name") or obj.get("tool")
            args = obj.get("arguments") or obj.get("parameters") or {}
            if isinstance(name, str) and name in known_names and isinstance(args, dict):
                found.append({"id": f"fallback-{len(found)+1}", "function": {"name": name, "arguments": args}})
    return found


class OpenAICompatibleDriver:
    """Live LLM eval driver with small-model harness (Ollama, Hermes, Gemini OpenAI-compat)."""

    def __init__(
        self,
        *,
        base_url: str = "http://localhost:11434/v1",
        model: str = "gemma4:e2b-mlx",
        api_key: str = "ollama",
        max_turns: int = 6,
        timeout_seconds: float = 120.0,
        no_think: bool = False,
        reasoning_mode: str = "on",
        verbose: bool = False,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.api_key = api_key
        self.max_turns = max_turns
        self.timeout_seconds = timeout_seconds
        self.reasoning_mode = "none" if no_think else reasoning_mode
        self.verbose = verbose
        self.prompt_tokens = 0
        self.completion_tokens = 0

    def _chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        *,
        effort: str | None = None,
    ) -> dict[str, Any]:
        req_payload: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "tools": tools,
            "temperature": 0.0,
        }
        if effort == "none":
            req_payload["reasoning_effort"] = "none"
            req_payload["think"] = False
        body = json.dumps(req_payload).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=body,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def run_task(self, task: dict[str, Any], env: EvalEnvironment) -> None:
        user_turns = [str(t) for t in (task.get("turns") or [task.get("prompt") or ""]) if str(t).strip()]
        messages: list[dict[str, Any]] = [
            {
                "role": "system",
                "content": (
                    "You are GridSight's assistant. Accomplish ALL parts of the user's request by "
                    "calling the provided tools directly—never ask clarifying questions for optional "
                    "parameters (slot_id, window_preset, start_ts, end_ts all default automatically; "
                    "only project and scenario are required). Pass `project` and `scenario` as "
                    "separate strings (e.g. project='eval_proj', scenario='high_re'). Use "
                    "sparse-patch `update_map_view` to combine camera, basemap, basemap feature, "
                    "and layer updates into one call. Do not stop until every part of the prompt "
                    "has been executed, then keep your final reply to 1 short sentence."
                ),
            },
        ]

        for user_prompt in user_turns:
            tools = select_tools_for_prompt(user_prompt, UNIFIED_TOOLS, include_extensions=True)
            if self.reasoning_mode == "auto":
                current_effort: str | None = select_reasoning_effort(user_prompt)
                if current_effort == "none":
                    tools = [*tools, SET_REASONING_EFFORT_DECL]
            elif self.reasoning_mode == "none":
                current_effort = "none"
            else:
                current_effort = None
            known_names = {t["function"]["name"] for t in tools}
            messages.append({"role": "user", "content": user_prompt})
            calls_before_turn = len(env.call_results)
            nudged = False

            for turn in range(self.max_turns):
                data = self._chat(compact_conversation_history(messages), tools, effort=current_effort)
                usage = data.get("usage") or {}
                self.prompt_tokens += int(usage.get("prompt_tokens") or 0)
                self.completion_tokens += int(usage.get("completion_tokens") or 0)
                msg = ((data.get("choices") or [{}])[0]).get("message") or {}
                tool_calls = msg.get("tool_calls") or []
                if not tool_calls and isinstance(msg.get("content"), str):
                    tool_calls = _extract_fallback_tool_calls(msg["content"], known_names)
                if self.verbose:
                    print(
                        f"    [turn {turn} effort={current_effort or 'on'}] "
                        f"calls={[tc.get('function', {}).get('name') for tc in tool_calls]} "
                        f"text={str(msg.get('content') or '')[:140]!r}"
                    )
                messages.append(msg)
                if not tool_calls:
                    if not nudged and len(env.call_results) == calls_before_turn:
                        nudged = True
                        if self.reasoning_mode == "auto" and current_effort == "none":
                            current_effort = "medium"
                        messages.append({
                            "role": "user",
                            "content": "Execute the required tool calls now using the tool calling interface.",
                        })
                        continue
                    break
                for tc in tool_calls:
                    fn = tc.get("function") or {}
                    tname = str(fn.get("name") or "")
                    raw_args = fn.get("arguments") or "{}"
                    if isinstance(raw_args, str):
                        try:
                            parsed_args = json.loads(raw_args)
                        except Exception:
                            parsed_args = {}
                    else:
                        parsed_args = dict(raw_args)
                    if tname == "set_reasoning_effort":
                        lvl = str(parsed_args.get("level") or "medium").strip().lower()
                        current_effort = "none" if lvl == "none" else lvl
                        messages.append({
                            "role": "tool",
                            "tool_call_id": tc.get("id") or tname,
                            "content": json.dumps({"status": "ok", "reasoning_effort": current_effort}),
                        })
                        continue
                    rec = env.invoke(tname, parsed_args)
                    if self.verbose:
                        print(f"      -> {tname}({parsed_args}) => ok={rec['ok']}")
                    if not rec["ok"] and self.reasoning_mode == "auto" and current_effort == "none":
                        current_effort = "medium"
                    messages.append({
                        "role": "tool",
                        "tool_call_id": tc.get("id") or tname,
                        "content": json.dumps(rec["result"], default=str),
                    })


def _merged_tile_patches(bus_events: list[tuple[str, dict[str, Any]]]) -> dict[str, dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    for _ch, payload in bus_events:
        if payload.get("type") == "patch-compare-tile":
            tid = str(payload.get("tileId") or "")
            slot = merged.setdefault(tid, {})
            slot.update(payload.get("patch") or {})
            if isinstance(payload.get("layerStylePatches"), dict):
                ls = slot.setdefault("_layerStyles", {})
                for lk, style_obj in payload["layerStylePatches"].items():
                    ls.setdefault(lk, {}).update(style_obj or {})
            if isinstance(payload.get("layerStylePatch"), dict):
                lk = str(payload.get("layerKey") or "GeneratorLayer")
                slot.setdefault("_layerStyles", {}).setdefault(lk, {}).update(payload["layerStylePatch"])
    return merged


def _latest_compare_config(bus_events: list[tuple[str, dict[str, Any]]]) -> dict[str, Any] | None:
    latest = None
    for _ch, payload in bus_events:
        if payload.get("type") == "configure-compare":
            latest = payload
    return latest


def _grade_task(task: dict[str, Any], env: EvalEnvironment) -> list[str]:
    failures: list[str] = []
    spec = task.get("assertions") or {}
    errors = [r for r in env.call_results if not r["ok"]]

    if "max_errors" in spec and len(errors) > int(spec["max_errors"]):
        failures.append(f"Expected <= {spec['max_errors']} errors, got {len(errors)}: {errors}")
    if "min_errors" in spec and len(errors) < int(spec["min_errors"]):
        failures.append(f"Expected >= {spec['min_errors']} errors, got {len(errors)}")

    if spec.get("compare_active"):
        cfg_ev = _latest_compare_config(env.bus_events)
        if not cfg_ev or not cfg_ev.get("active"):
            failures.append("Expected configure-compare active=True event")
        elif "compare_slot_count" in spec:
            slots = (cfg_ev.get("config") or {}).get("slots") or []
            if len(slots) != int(spec["compare_slot_count"]):
                failures.append(
                    f"Expected {spec['compare_slot_count']} compare slots, got {len(slots)}"
                )

    tile_patches = _merged_tile_patches(env.bus_events)
    for tid, expected in (spec.get("tile_patches") or {}).items():
        actual = tile_patches.get(tid) or {}
        for k, v in expected.items():
            if k == "camera_lat_approx":
                lat = (actual.get("camera") or {}).get("latitude")
                if lat is None or abs(float(lat) - float(v)) > 0.05:
                    failures.append(f"Tile {tid} camera.latitude={lat!r} != ~{v}")
            elif k == "camera_lon_approx":
                lon = (actual.get("camera") or {}).get("longitude")
                if lon is None or abs(float(lon) - float(v)) > 0.05:
                    failures.append(f"Tile {tid} camera.longitude={lon!r} != ~{v}")
            elif k == "layer_style_equals":
                actual_styles = actual.get("_layerStyles") or {}
                for lk, exp_style in (v or {}).items():
                    got_style = actual_styles.get(lk) or {}
                    for sk, sv in (exp_style or {}).items():
                        if got_style.get(sk) != sv:
                            failures.append(
                                f"Tile {tid} layerStyles[{lk!r}][{sk!r}]={got_style.get(sk)!r} != {sv!r}"
                            )
            elif actual.get(k) != v:
                failures.append(f"Tile {tid} patch[{k!r}]={actual.get(k)!r} != {v!r}")

    by_tool = {r["tool"]: r["result"] for r in env.call_results}
    for tname, check in (spec.get("tool_results") or {}).items():
        res = by_tool.get(tname)
        if not isinstance(res, dict):
            failures.append(f"Missing dict result for tool {tname}")
            continue
        for req_k in check.get("has_keys") or []:
            if req_k not in res:
                failures.append(f"Tool {tname} result missing key {req_k!r}")
        for k, min_len in (check.get("min_list_len") or {}).items():
            val = res.get(k)
            if not isinstance(val, (list, dict)) or len(val) < int(min_len):
                failures.append(f"Tool {tname} result[{k!r}] len < {min_len}")
        for k, exp_v in (check.get("equals") or {}).items():
            if res.get(k) != exp_v:
                failures.append(f"Tool {tname} result[{k!r}]={res.get(k)!r} != {exp_v!r}")

    if "sql_numeric_match" in spec:
        expected_val = float(spec["sql_numeric_match"]["expected"])
        tol = float(spec["sql_numeric_match"].get("tolerance", 1e-3))
        matched = False
        for rec in env.call_results:
            if rec["tool"] not in ("run_sql_query", "query_data") or not rec["ok"]:
                continue
            rows = (rec["result"] or {}).get("rows") if isinstance(rec["result"], dict) else rec["result"]
            if not isinstance(rows, list):
                continue
            for row in rows:
                if not isinstance(row, dict):
                    continue
                for val in row.values():
                    try:
                        if abs(float(val) - expected_val) <= tol:
                            matched = True
                            break
                    except (TypeError, ValueError):
                        pass
                if matched:
                    break
            if matched:
                break
        if not matched:
            failures.append(f"No SQL query row contained numeric value ~{expected_val} (±{tol})")

    if "story_created" in spec:
        sc = spec["story_created"]
        story_name = str(sc["name"])
        session = env.db.get_session()
        try:
            row = session.query(Story).filter(Story.name == story_name).first()
            if row is None:
                failures.append(f"Story '{story_name}' was not persisted in DB")
            else:
                min_ch = int(sc.get("min_chapters", 1))
                if len(row.steps) < min_ch:
                    failures.append(f"Story '{story_name}' has {len(row.steps)} chapters < {min_ch}")
                if sc.get("activated"):
                    applied = any(
                        p.get("type") == "apply-story" and p.get("storyId") == row.id
                        for _ch, p in env.bus_events
                    )
                    if not applied:
                        failures.append(f"Expected apply-story bus event for storyId={row.id}")
        finally:
            session.close()

    return failures


@dataclass
class TaskResult:
    task_id: str
    category: str
    passed: bool
    actual_calls: int
    optimal_calls: int
    efficiency_ratio: float
    errors: int
    duration_ms: float
    failures: list[str] = field(default_factory=list)


@dataclass
class EvalReport:
    tasks_total: int
    tasks_passed: int
    pass_rate: float
    avg_efficiency_ratio: float
    telemetry: dict[str, Any]
    results: list[TaskResult]


def load_tasks(path: Path = DEFAULT_TASKS_PATH) -> list[dict[str, Any]]:
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    return list(data.get("tasks") or [])


def run_eval_suite(
    *,
    tasks_path: Path = DEFAULT_TASKS_PATH,
    driver: AgentDriver | None = None,
) -> EvalReport:
    tasks = load_tasks(tasks_path)
    drv = driver or GoldenTrajectoryDriver()
    results: list[TaskResult] = []

    with tempfile.TemporaryDirectory(prefix="gridsight_eval_") as tmp:
        env = EvalEnvironment(Path(tmp))
        try:
            for task in tasks:
                env.reset_trace()
                t0 = time.perf_counter()
                drv.run_task(task, env)
                dur_ms = (time.perf_counter() - t0) * 1000.0
                failures = _grade_task(task, env)
                actual = len(env.call_results)
                optimal = max(1, int(task.get("optimal_calls") or 1))
                results.append(
                    TaskResult(
                        task_id=str(task["id"]),
                        category=str(task.get("category") or "general"),
                        passed=len(failures) == 0,
                        actual_calls=actual,
                        optimal_calls=optimal,
                        efficiency_ratio=round(actual / optimal, 3),
                        errors=sum(1 for r in env.call_results if not r["ok"]),
                        duration_ms=round(dur_ms, 2),
                        failures=failures,
                    )
                )
            telem_summary = env.telemetry.summary()
        finally:
            env.close()

    passed = sum(1 for r in results if r.passed)
    avg_eff = (
        round(sum(r.efficiency_ratio for r in results) / len(results), 3) if results else 0.0
    )
    return EvalReport(
        tasks_total=len(results),
        tasks_passed=passed,
        pass_rate=round(passed / len(results), 4) if results else 0.0,
        avg_efficiency_ratio=avg_eff,
        telemetry=telem_summary,
        results=results,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Run GridSight tool-call evaluation suite.")
    parser.add_argument("--tasks", type=Path, default=DEFAULT_TASKS_PATH)
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON report")
    parser.add_argument("--model", type=str, default=None, help="Run live OpenAI-compatible model (e.g. gemma4:e2b-mlx)")
    parser.add_argument("--models", type=str, default=None, help="Comma-separated list of models for a side-by-side scoreboard")
    parser.add_argument("--base-url", type=str, default="http://localhost:11434/v1", help="OpenAI-compatible base URL")
    parser.add_argument("--api-key", type=str, default="ollama", help="API key for live endpoint")
    parser.add_argument("--max-turns", type=int, default=6, help="Max LLM turns per task")
    parser.add_argument("--no-think", action="store_true", help="Alias for --reasoning none")
    parser.add_argument(
        "--reasoning",
        choices=["on", "none", "auto"],
        default="on",
        help="Reasoning mode: on (always think), none (fast), auto (intent router + error escalation)",
    )
    parser.add_argument("--verbose", action="store_true", help="Print per-turn tool-call traces")
    args = parser.parse_args()
    reasoning_mode = "none" if args.no_think else args.reasoning

    if args.models:
        model_list = [m.strip() for m in args.models.split(",") if m.strip()]
        scoreboard: list[dict[str, Any]] = []
        all_ok = True
        for m in model_list:
            drv = OpenAICompatibleDriver(
                base_url=args.base_url,
                model=m,
                api_key=args.api_key,
                max_turns=args.max_turns,
                reasoning_mode=reasoning_mode,
                verbose=args.verbose,
            )
            t0 = time.perf_counter()
            rep = run_eval_suite(tasks_path=args.tasks, driver=drv)
            wall_s = round(time.perf_counter() - t0, 2)
            if rep.tasks_passed != rep.tasks_total:
                all_ok = False
            scoreboard.append({
                "model": m,
                "passed": rep.tasks_passed,
                "total": rep.tasks_total,
                "pass_rate": rep.pass_rate,
                "avg_efficiency": rep.avg_efficiency_ratio,
                "p50_ms": rep.telemetry["p50_ms"],
                "p95_ms": rep.telemetry["p95_ms"],
                "wall_s": wall_s,
                "prompt_tokens": drv.prompt_tokens,
                "completion_tokens": drv.completion_tokens,
                "failed_tasks": [r.task_id for r in rep.results if not r.passed],
            })
        if args.json:
            print(json.dumps({"scoreboard": scoreboard}, indent=2))
        else:
            print("\n=== GridSight Multi-Model Tool & SQL Eval Scoreboard ===")
            print(f"{'Model':<24} {'Pass':<9} {'Eff':<7} {'Wall':<8} {'Tokens (in/out)':<18} {'Failed Tasks'}")
            print("-" * 92)
            for row in scoreboard:
                tok = f"{row['prompt_tokens']}/{row['completion_tokens']}"
                failed = ", ".join(row["failed_tasks"]) or "none"
                print(
                    f"{row['model']:<24} {row['passed']}/{row['total']} ({row['pass_rate']:.0%}) "
                    f"{row['avg_efficiency']:<6.2f}x {row['wall_s']:<7.1f}s {tok:<18} {failed}"
                )
        return 0 if all_ok else 1

    driver: AgentDriver | None = None
    if args.model:
        driver = OpenAICompatibleDriver(
            base_url=args.base_url,
            model=args.model,
            api_key=args.api_key,
            max_turns=args.max_turns,
            reasoning_mode=reasoning_mode,
            verbose=args.verbose,
        )

    report = run_eval_suite(tasks_path=args.tasks, driver=driver)
    if args.json:
        payload = asdict(report)
        if isinstance(driver, OpenAICompatibleDriver):
            payload["model"] = driver.model
            payload["tokens"] = {
                "prompt_tokens": driver.prompt_tokens,
                "completion_tokens": driver.completion_tokens,
            }
        print(json.dumps(payload, indent=2))
    else:
        label = f"model={driver.model}" if isinstance(driver, OpenAICompatibleDriver) else "golden"
        tok_str = (
            f", tokens={driver.prompt_tokens}in/{driver.completion_tokens}out"
            if isinstance(driver, OpenAICompatibleDriver)
            else ""
        )
        print(
            f"GridSight Tool Eval [{label}]: {report.tasks_passed}/{report.tasks_total} passed "
            f"(pass_rate={report.pass_rate:.0%}, avg_efficiency={report.avg_efficiency_ratio:.2f}x, "
            f"p50={report.telemetry['p50_ms']:.2f}ms, p95={report.telemetry['p95_ms']:.2f}ms{tok_str})"
        )
        for r in report.results:
            mark = "PASS" if r.passed else "FAIL"
            print(
                f"  [{mark}] {r.task_id} ({r.category}): "
                f"{r.actual_calls}/{r.optimal_calls} calls, {r.duration_ms:.1f}ms"
            )
            for f in r.failures:
                print(f"         -> {f}")
    return 0 if report.tasks_passed == report.tasks_total else 1


if __name__ == "__main__":
    raise SystemExit(main())
