"""Self-repairing read-only DuckDB SQL tool (`run_sql_query`).

Provides:
- Read-only statement guard (blocks DDL/DML/COPY/ATTACH/PRAGMA).
- Automatic row cap (`limit`, default 50, max 200) to keep LLM context lean.
- Self-repairing error envelopes: on DuckDB Catalog/Binder/Parser errors,
  automatically inspects `information_schema` and returns exact schema.table
  names and column lists so small local models (2B-9B) can self-correct in 1 retry.
"""
from __future__ import annotations

import json
import re
from typing import Any

_FORBIDDEN_SQL_RE = re.compile(
    r"(?<!\.)\b(insert|update|delete|drop|alter|create|replace|truncate|copy|attach|detach|pragma|call|export|import|install)\b"
    r"|(?:^|;)\s*load\b",
    re.IGNORECASE,
)


def _strip_sql_literals_and_comments(sql: str) -> str:
    cleaned = re.sub(r"--[^\n]*", " ", sql)
    cleaned = re.sub(r"/\*.*?\*/", " ", cleaned, flags=re.DOTALL)
    cleaned = re.sub(r"'(?:''|[^'])*'", "''", cleaned)
    return cleaned


def _collect_schema_hints(conn: Any, lock: Any, max_tables: int = 24) -> dict[str, list[str]]:
    """Inspect mounted GridSight DuckDB schemas (`gs_bulk`, `bulk_*`, `ext_*`)."""
    hints: dict[str, list[str]] = {}
    try:
        with lock:
            rows = conn.execute(
                """
                SELECT table_schema, table_name, column_name
                FROM information_schema.columns
                WHERE table_schema = 'gs_bulk'
                   OR table_schema LIKE 'bulk_%'
                   OR table_schema LIKE 'ext_%'
                ORDER BY table_schema, table_name, ordinal_position
                """
            ).fetchall()
        for schema, tbl, col in rows:
            fq = f"{schema}.{tbl}"
            if fq not in hints and len(hints) >= max_tables:
                continue
            hints.setdefault(fq, []).append(str(col))
    except Exception:
        pass
    return hints


def execute_safe_sql(
    conn: Any,
    lock: Any,
    sql: str,
    *,
    max_rows: int = 50,
) -> dict[str, Any]:
    """Execute a read-only DuckDB SQL query with self-repairing schema hints."""
    raw_sql = str(sql or "").strip().rstrip(";")
    if not raw_sql:
        return {"error": "SQL query must be a non-empty SELECT or WITH statement."}

    sanitized = _strip_sql_literals_and_comments(raw_sql)
    first_word = (sanitized.strip().split(None, 1) or [""])[0].lower()
    if first_word not in ("select", "with", "describe", "show", "summarize"):
        return {
            "error": "Only read-only SELECT / WITH / DESCRIBE / SHOW queries are allowed.",
        }
    if _FORBIDDEN_SQL_RE.search(sanitized):
        return {
            "error": "Mutating or privileged SQL statements are not permitted in read-only mode.",
        }

    cap = max(1, min(200, int(max_rows or 50)))
    try:
        with lock:
            cursor = conn.execute(raw_sql)
            cols = [desc[0] for desc in (cursor.description or [])]
            fetched = cursor.fetchmany(cap + 1)
        truncated = len(fetched) > cap
        rows = [dict(zip(cols, r)) for r in fetched[:cap]]
        return {
            "status": "ok",
            "columns": cols,
            "row_count": len(rows),
            "truncated": truncated,
            "rows": rows,
        }
    except Exception as exc:
        hints = _collect_schema_hints(conn, lock)
        return {
            "error": str(exc),
            "hint": (
                "Check exact schema.table and column names in `available_tables`. "
                "Bulk scenarios live in `gs_bulk.scenarios` and per-scenario schemas "
                "`bulk_<project>__<scenario>.<table>`. In time-series tables (`generation`, "
                "`availability`, `line_flow`), identifiers like `'pv_1'` or `'batt_new'` are "
                "`entity_id` values (whereas `generators.name` holds human labels)—filter by "
                "`entity_id` directly (or `entity_id = ... OR name = ...` when joining). "
                "Note: negative generation values represent storage charging (lossless); "
                "check `gs_bulk.scenarios.load_sign` for load sign conventions."
            ),
            "available_tables": hints,
        }


def _exec_run_sql_query(args: dict[str, Any], ctx: dict[str, Any]) -> str:
    engine = ctx.get("duckdb_engine")
    if engine is None:
        return json.dumps({"error": "DuckDB engine is not available."})
    sql = args.get("sql") or args.get("query") or ""
    limit = int(args.get("limit") or 50)
    res = execute_safe_sql(engine.conn, engine._lock, str(sql), max_rows=limit)
    return json.dumps(res, default=str)


def register_sql_tools(registry: Any) -> None:
    """Register `run_sql_query` on `ToolRegistry`."""
    from lib.tools import ToolSpec

    registry.register(
        ToolSpec(
            name="run_sql_query",
            category="analytics",
            description=(
                "Run a read-only DuckDB SQL query (`SELECT` / `WITH`) against GridSight's "
                "mounted tables (`gs_bulk.scenarios`, `bulk_<project>__<scenario>.load`, "
                "`generation`, `availability`, `line_flow`, `generators`, `branches`, and "
                "`ext_*.*`). In time-series tables, filter directly by `entity_id` (e.g. "
                "`WHERE entity_id = 'pv_1'`; `generators.name` holds human display labels). "
                "On any column/table error, returns exact available schema.table and column "
                "names for instant self-repair. Note: negative generation values represent "
                "storage charging (lossless)."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "sql": {
                        "type": "string",
                        "description": "Read-only DuckDB SQL query (SELECT or WITH).",
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Optional max rows to return (default 50, max 200).",
                    },
                },
                "required": ["sql"],
            },
            handler=_exec_run_sql_query,
        )
    )
