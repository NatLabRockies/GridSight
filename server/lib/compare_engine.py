"""Cross-Scenario Comparison DuckDB Engine (N-Way Bulk & Distribution).

Domain-agnostic analytical engine operating over GridSight's shared DuckDB
catalog (``gs_bulk.scenarios`` / ``gs_catalog.scenarios`` + ``bulk_*`` views).

Capabilities:
  1. **Stress-Week Auto-Detection (Sun–Sat aligned):**
     ``peak_load_week``, ``min_net_load_week``, ``peak_curtailment_week``,
     ``peak_congestion_week``, and ``full``.
  2. **Four Time-Alignment Modes:**
     ``exact``, ``day_of_year`` (``MM-DD HH:MM``), ``sun_sat_window``
     (Sun 00:00 → Sat 23:00 via relative hour offset), and ``summary``.
  3. **Union-Topology Spatial Deltas (``B - A``):**
     Full outer join over Baseline (A) and Target (B) preserving
     ``lifecycle = 'common' | 'added' | 'retired'``, signed delta, % delta,
     and normalized ``|delta|`` (for Alpha-Emphasis Dimming & diverging ramps).
  4. **N-Way Bulk PCM KPI Scorecard:**
     Lossless ``load_sign`` and negative-generation storage/flex-load math
     across N ``ScenarioSlice`` slots with ``delta_vs_baseline`` + CSV/Markdown.
  5. **Multi-Scenario Entity Series:**
     Aligned N-slot timeseries + ``B - A`` residuals for any clicked asset,
     preserving ``series_kind``, ``approach``, and ``quantile`` metadata.
"""

from __future__ import annotations

import csv
import io
import json
import logging
import math
import struct
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

import duckdb

logger = logging.getLogger("gridsight.compare")

# Per-connection caches for immutable static geometry and sorted timestamp axes
# (avoids re-decoding 10k+ WKB geometries and re-scanning timestamps on every animation hour).
_STATIC_ENTITIES_CACHE: dict[tuple[int, str, str], dict[str, dict[str, Any]]] = {}
_TIMESTAMPS_CACHE: dict[tuple[int, str, str, str | None, str | None], list[datetime]] = {}
_WINDOWS_CACHE: dict[tuple[int, str, str], dict[str, Any]] = {}
_MAX_CACHE_ENTRIES = 64


@dataclass
class ScenarioSlice:
    slot_id: str
    project: str
    scenario: str
    label: str = ""
    window_preset: str = "full"  # full | peak_load_week | min_net_load_week | peak_curtailment_week | peak_congestion_week | custom
    start_ts: str | None = None
    end_ts: str | None = None

    @classmethod
    def from_dict(cls, raw: dict[str, Any], idx: int = 0) -> "ScenarioSlice":
        proj = str(raw.get("project") or "").strip()
        scen = str(raw.get("scenario") or "").strip()
        if not proj or not scen:
            raise ValueError("Each comparison slot requires 'project' and 'scenario'")
        slot_id = str(raw.get("slot_id") or f"slot-{idx + 1}")
        preset = str(raw.get("window_preset") or "full").strip().lower()
        label = str(raw.get("label") or "").strip()
        if not label:
            suffix = "" if preset in ("full", "custom", "") else f" ({preset.replace('_', ' ').title()})"
            label = f"{scen}{suffix}"
        return cls(
            slot_id=slot_id,
            project=proj,
            scenario=scen,
            label=label,
            window_preset=preset,
            start_ts=raw.get("start_ts") or None,
            end_ts=raw.get("end_ts") or None,
        )


def _decode_wkb(blob: bytes | bytearray | memoryview | None) -> dict[str, Any] | None:
    if not blob:
        return None
    buf = bytes(blob)
    if len(buf) < 5:
        return None
    try:
        endian = "<" if buf[0] == 1 else ">"
        raw_type = struct.unpack_from(f"{endian}I", buf, 1)[0]
        has_srid = bool(raw_type & 0x20000000)
        geom_type = raw_type & 0xFF
        offset = 5 + (4 if has_srid else 0)
        has_z = bool(raw_type & 0x80000000) or (1000 <= (raw_type & 0xFFFF) < 2000)
        has_m = bool(raw_type & 0x40000000) or (2000 <= (raw_type & 0xFFFF) < 3000)
        stride = 16 + (8 if has_z else 0) + (8 if has_m else 0)

        if geom_type == 1:
            x, y = struct.unpack_from(f"{endian}dd", buf, offset)
            return {"type": "Point", "coordinates": [x, y]}
        if geom_type == 2:
            n = struct.unpack_from(f"{endian}I", buf, offset)[0]
            offset += 4
            coords = []
            for _ in range(n):
                x, y = struct.unpack_from(f"{endian}dd", buf, offset)
                coords.append([x, y])
                offset += stride
            return {"type": "LineString", "coordinates": coords}
        if geom_type == 5:
            n_lines = struct.unpack_from(f"{endian}I", buf, offset)[0]
            offset += 4
            lines = []
            for _ in range(n_lines):
                sub_endian = "<" if buf[offset] == 1 else ">"
                sub_type = struct.unpack_from(f"{sub_endian}I", buf, offset + 1)[0]
                sub_srid = bool(sub_type & 0x20000000)
                offset += 5 + (4 if sub_srid else 0)
                n_pts = struct.unpack_from(f"{sub_endian}I", buf, offset)[0]
                offset += 4
                coords = []
                for _ in range(n_pts):
                    x, y = struct.unpack_from(f"{sub_endian}dd", buf, offset)
                    coords.append([x, y])
                    offset += stride
                lines.append(coords)
            return {"type": "MultiLineString", "coordinates": lines}
    except Exception:
        return None
    return None


def _safe_float(v: Any) -> float | None:
    if v is None:
        return None
    f = float(v)
    return None if (math.isnan(f) or math.isinf(f)) else f


def _iso(v: Any) -> str | None:
    if v is None:
        return None
    return v.isoformat() if hasattr(v, "isoformat") else str(v)


def _get_scenario_meta(
    conn: duckdb.DuckDBPyConnection,
    project: str,
    scenario: str,
) -> dict[str, Any]:
    row = conn.execute(
        """
        SELECT project, system_id, scenario, scenario_display_name, schema_name,
               stage, producer, source_format, load_sign, storage_in_generation,
               timezone, resolution_seconds, start_ts, end_ts, tables_json
        FROM gs_bulk.scenarios
        WHERE project = ? AND scenario = ?
        LIMIT 1
        """,
        [project, scenario],
    ).fetchone()
    if not row:
        raise KeyError(f"Scenario '{project}/{scenario}' not found in gs_bulk.scenarios")

    extra = {"domain": "bulk", "series_kind": "simulation", "approach": "", "quantile": "deterministic"}
    try:
        erow = conn.execute(
            """
            SELECT domain, series_kind, approach, quantile, weather_year, planning_year
            FROM gs_catalog.scenarios
            WHERE project_id = ? AND scenario = ?
            LIMIT 1
            """,
            [project, scenario],
        ).fetchone()
        if erow:
            extra.update(
                {
                    "domain": erow[0] or "bulk",
                    "series_kind": erow[1] or "simulation",
                    "approach": erow[2] or "",
                    "quantile": erow[3] or "deterministic",
                    "weather_year": erow[4],
                    "planning_year": erow[5],
                }
            )
    except Exception:
        pass

    return {
        "project": row[0],
        "system_id": row[1],
        "scenario": row[2],
        "display_name": row[3] or row[2],
        "schema_name": row[4],
        "stage": row[5] or "system",
        "producer": row[6] or "custom",
        "source_format": row[7] or "geoparquet",
        "load_sign": int(row[8]) if row[8] in (-1, 1) else 1,
        "storage_in_generation": bool(row[9]) if row[9] is not None else True,
        "timezone": row[10] or "UTC",
        "resolution_seconds": int(row[11] or 3600),
        "start_ts": _iso(row[12]),
        "end_ts": _iso(row[13]),
        "tables": set(json.loads(row[14]) if row[14] else []),
        **extra,
    }


def _sun_sat_week_expr(ts_col: str = "timestamp") -> str:
    """DuckDB expression returning the Sunday 00:00 start of the Sun–Sat week containing ts_col."""
    # DuckDB DATE_TRUNC('week', x) starts on Monday; shifting +1 day -> Monday..Sunday becomes Sunday..Saturday
    return f"(DATE_TRUNC('week', CAST({ts_col} AS TIMESTAMP) + INTERVAL 1 DAY) - INTERVAL 1 DAY)"


def _where_window(start_ts: str | None, end_ts: str | None, col: str = "timestamp") -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if start_ts:
        clauses.append(f"{col} >= CAST(? AS TIMESTAMP)")
        params.append(start_ts)
    if end_ts:
        clauses.append(f"{col} <= CAST(? AS TIMESTAMP)")
        params.append(end_ts)
    return (" AND ".join(clauses) if clauses else "TRUE"), params


def _find_best_window_from_hourly(
    hourly_rows: list[tuple[datetime, float]],
    *,
    mode: str,  # "max" | "min" | "sum_max"
    min_hours: int = 24,
) -> dict[str, Any] | None:
    """Group hourly (timestamp, metric) rows into Sun–Sat weeks (with graceful
    fallback to the best contiguous 7-day / available block on short datasets)."""
    if not hourly_rows:
        return None

    # Group by Sunday-anchored week start
    weeks: dict[datetime, list[tuple[datetime, float]]] = {}
    for ts, val in hourly_rows:
        # Python weekday(): Mon=0..Sat=5, Sun=6 -> days since Sunday = (weekday + 1) % 7
        days_since_sun = (ts.weekday() + 1) % 7
        wk_start = datetime(ts.year, ts.month, ts.day) - timedelta(days=days_since_sun)
        weeks.setdefault(wk_start, []).append((ts, float(val)))

    # Prefer full/substantial weeks (>= 120h); fall back to any week with >= min_hours
    candidates = [items for items in weeks.values() if len(items) >= 120]
    if not candidates:
        candidates = [items for items in weeks.values() if len(items) >= min_hours]
    if not candidates:
        candidates = list(weeks.values())

    def _score(items: list[tuple[datetime, float]]) -> tuple[float, float]:
        vals = [v for _, v in items]
        if mode == "max":
            return (max(vals), sum(vals))
        if mode == "min":
            return (-min(vals), -sum(vals))
        return (sum(vals), max(vals))

    best = max(candidates, key=_score)
    best.sort(key=lambda x: x[0])
    vals = [v for _, v in best]
    metric_val = max(vals) if mode == "max" else (min(vals) if mode == "min" else sum(vals))
    return {
        "start_ts": best[0][0].isoformat(),
        "end_ts": best[-1][0].isoformat(),
        "hours": len(best),
        "metric_value": round(float(metric_val), 3),
    }


def detect_stress_windows(
    conn: duckdb.DuckDBPyConnection,
    lock: threading.RLock,
    project: str,
    scenario: str,
) -> dict[str, Any]:
    """Auto-detect Sunday–Saturday stress windows for a scenario directly in DuckDB."""
    with lock:
        meta = _get_scenario_meta(conn, project, scenario)
        schema = meta["schema_name"]
        tables = meta["tables"]
        load_sign = meta["load_sign"]
        windows: dict[str, dict[str, Any]] = {}

        # Always include Full Scenario window
        if meta["start_ts"] and meta["end_ts"]:
            windows["full"] = {
                "preset": "full",
                "label": "Full Scenario",
                "start_ts": meta["start_ts"],
                "end_ts": meta["end_ts"],
                "metric_value": None,
                "metric_unit": None,
            }

        # 1. Peak Load Week (Sun–Sat)
        if "load" in tables:
            rows = conn.execute(
                f'SELECT timestamp, SUM(value_mw * ({load_sign}))::DOUBLE AS mw '
                f'FROM "{schema}".load GROUP BY timestamp ORDER BY timestamp'
            ).fetchall()
            best = _find_best_window_from_hourly(rows, mode="max")
            if best:
                windows["peak_load_week"] = {
                    "preset": "peak_load_week",
                    "label": "Peak Load Week (Sun–Sat)",
                    **best,
                    "metric_unit": "MW peak",
                }

        # 2. Min Net Load Week (Sun–Sat) — uses solved generation if available, else availability
        vre_tbl = "generation" if "generation" in tables else ("availability" if "availability" in tables else None)
        if "load" in tables and vre_tbl and "generators" in tables:
            rows = conn.execute(
                f"""
                WITH dem AS (
                    SELECT timestamp, SUM(value_mw * ({load_sign}))::DOUBLE AS demand_mw
                    FROM "{schema}".load GROUP BY timestamp
                ), vre AS (
                    SELECT t.timestamp, SUM(GREATEST(0.0, t.value_mw))::DOUBLE AS vre_mw
                    FROM "{schema}"."{vre_tbl}" t
                    JOIN "{schema}".generators g ON t.entity_id = g.entity_id
                    WHERE g.is_vre = TRUE
                    GROUP BY t.timestamp
                )
                SELECT d.timestamp, (d.demand_mw - COALESCE(v.vre_mw, 0.0))::DOUBLE AS net_mw
                FROM dem d LEFT JOIN vre v ON d.timestamp = v.timestamp
                ORDER BY d.timestamp
                """
            ).fetchall()
            best = _find_best_window_from_hourly(rows, mode="min")
            if best:
                windows["min_net_load_week"] = {
                    "preset": "min_net_load_week",
                    "label": "Min Net Load Week (Sun–Sat)",
                    **best,
                    "metric_unit": "MW min net load",
                }

        # 3. Peak VRE Curtailment Week (Sun–Sat)
        if "generation" in tables and "availability" in tables and "generators" in tables:
            rows = conn.execute(
                f"""
                SELECT g.timestamp,
                       SUM(GREATEST(0.0, a.value_mw - GREATEST(0.0, g.value_mw)))::DOUBLE AS curt_mw
                FROM "{schema}".generation g
                JOIN "{schema}".availability a
                  ON g.entity_id = a.entity_id AND g.timestamp = a.timestamp
                JOIN "{schema}".generators gen ON g.entity_id = gen.entity_id
                WHERE gen.is_vre = TRUE
                GROUP BY g.timestamp
                ORDER BY g.timestamp
                """
            ).fetchall()
            best = _find_best_window_from_hourly(rows, mode="sum_max")
            if best:
                windows["peak_curtailment_week"] = {
                    "preset": "peak_curtailment_week",
                    "label": "Peak VRE Curtailment Week (Sun–Sat)",
                    **best,
                    "metric_unit": "MWh curtailed",
                }

        # 4. Peak Transmission Congestion Week (Sun–Sat)
        if "line_flow" in tables and "branches" in tables:
            rows = conn.execute(
                f"""
                SELECT f.timestamp,
                       (AVG(ABS(f.value_mw) / b.rating_mw) * 100.0)::DOUBLE AS avg_load_pct
                FROM "{schema}".line_flow f
                JOIN "{schema}".branches b ON f.entity_id = b.entity_id
                WHERE b.rating_mw > 0
                GROUP BY f.timestamp
                ORDER BY f.timestamp
                """
            ).fetchall()
            best = _find_best_window_from_hourly(rows, mode="max")
            if best:
                windows["peak_congestion_week"] = {
                    "preset": "peak_congestion_week",
                    "label": "Peak Tx Congestion Week (Sun–Sat)",
                    **best,
                    "metric_unit": "% avg loading peak",
                }

    return {
        "project": project,
        "scenario": scenario,
        "stage": meta["stage"],
        "timezone": meta["timezone"],
        "windows": windows,
    }


def _resolve_slice_window(
    conn: duckdb.DuckDBPyConnection,
    lock: threading.RLock,
    sl: ScenarioSlice,
) -> tuple[str | None, str | None, dict[str, Any]]:
    meta = _get_scenario_meta(conn, sl.project, sl.scenario)
    if sl.window_preset == "custom" or (sl.start_ts and sl.end_ts):
        return sl.start_ts, sl.end_ts, meta
    if sl.window_preset in ("", "full"):
        return meta["start_ts"], meta["end_ts"], meta
    wkey = (id(conn), sl.project, sl.scenario)
    cached_w = _WINDOWS_CACHE.get(wkey)
    if cached_w is None:
        cached_w = detect_stress_windows(conn, lock, sl.project, sl.scenario)["windows"]
        if len(_WINDOWS_CACHE) >= _MAX_CACHE_ENTRIES:
            _WINDOWS_CACHE.clear()
        _WINDOWS_CACHE[wkey] = cached_w
    hit = cached_w.get(sl.window_preset) or cached_w.get("full")
    if hit:
        return hit.get("start_ts"), hit.get("end_ts"), meta
    return meta["start_ts"], meta["end_ts"], meta


def compute_scorecard(
    conn: duckdb.DuckDBPyConnection,
    lock: threading.RLock,
    slices: list[ScenarioSlice],
    *,
    baseline_slot_id: str | None = None,
) -> dict[str, Any]:
    """Compute N-way Bulk PCM KPI Scorecard across all slices + delta vs baseline."""
    if not slices:
        return {"baseline_slot_id": None, "slots": [], "metrics": []}

    base_id = baseline_slot_id or slices[0].slot_id
    slot_results: list[dict[str, Any]] = []

    with lock:
        for sl in slices:
            start_ts, end_ts, meta = _resolve_slice_window(conn, lock, sl)
            schema = meta["schema_name"]
            tables = meta["tables"]
            load_sign = meta["load_sign"]
            storage_in_gen = meta["storage_in_generation"]
            dt_hours = float(meta["resolution_seconds"] or 3600) / 3600.0

            kpis: dict[str, float | int | None] = {
                "peak_demand_mw": None,
                "total_demand_gwh": None,
                "total_generation_gwh": None,
                "vre_generation_gwh": None,
                "vre_share_pct": None,
                "storage_charging_gwh": None,
                "vre_availability_gwh": None,
                "curtailment_gwh": None,
                "curtailment_pct": None,
                "avg_line_loading_pct": None,
                "peak_line_loading_pct": None,
                "overloaded_line_hours": None,
                "unserved_energy_mwh": 0.0,
                "generator_count": None,
                "branch_count": None,
                "hours": 0,
            }

            if "generators" in tables:
                kpis["generator_count"] = int(conn.execute(f'SELECT COUNT(*) FROM "{schema}".generators').fetchone()[0])
            if "branches" in tables:
                kpis["branch_count"] = int(conn.execute(f'SELECT COUNT(*) FROM "{schema}".branches').fetchone()[0])

            if "load" in tables:
                w_sql, w_p = _where_window(start_ts, end_ts)
                row = conn.execute(
                    f"""
                    WITH h AS (
                        SELECT timestamp, SUM(value_mw * ({load_sign}))::DOUBLE AS mw
                        FROM "{schema}".load WHERE {w_sql} GROUP BY timestamp
                    )
                    SELECT MAX(mw), SUM(mw) * {dt_hours} / 1000.0, COUNT(*) FROM h
                    """,
                    w_p,
                ).fetchone()
                if row and row[2]:
                    kpis["peak_demand_mw"] = _safe_float(row[0])
                    kpis["total_demand_gwh"] = _safe_float(row[1])
                    kpis["hours"] = int(row[2])

            if "availability" in tables and "generators" in tables:
                w_sql, w_p = _where_window(start_ts, end_ts, "a.timestamp")
                row = conn.execute(
                    f"""
                    SELECT SUM(GREATEST(0.0, a.value_mw)) * {dt_hours} / 1000.0
                    FROM "{schema}".availability a
                    JOIN "{schema}".generators g ON a.entity_id = g.entity_id
                    WHERE g.is_vre = TRUE AND {w_sql}
                    """,
                    w_p,
                ).fetchone()
                if row:
                    kpis["vre_availability_gwh"] = _safe_float(row[0])

            if "generation" in tables and "generators" in tables:
                w_sql, w_p = _where_window(start_ts, end_ts, "t.timestamp")
                row = conn.execute(
                    f"""
                    SELECT
                        SUM(GREATEST(0.0, t.value_mw)) * {dt_hours} / 1000.0 AS tot_gwh,
                        SUM(CASE WHEN g.is_vre = TRUE THEN GREATEST(0.0, t.value_mw) ELSE 0.0 END) * {dt_hours} / 1000.0 AS vre_gwh,
                        SUM(ABS(LEAST(0.0, t.value_mw))) * {dt_hours} / 1000.0 AS chg_gwh,
                        COUNT(DISTINCT t.timestamp) AS n_ts
                    FROM "{schema}".generation t
                    JOIN "{schema}".generators g ON t.entity_id = g.entity_id
                    WHERE {w_sql}
                    """,
                    w_p,
                ).fetchone()
                if row:
                    tot_gwh = _safe_float(row[0])
                    vre_gwh = _safe_float(row[1])
                    kpis["total_generation_gwh"] = tot_gwh
                    kpis["vre_generation_gwh"] = vre_gwh
                    if tot_gwh and tot_gwh > 0 and vre_gwh is not None:
                        kpis["vre_share_pct"] = (vre_gwh / tot_gwh) * 100.0
                    if storage_in_gen:
                        kpis["storage_charging_gwh"] = _safe_float(row[2])
                    if not kpis["hours"] and row[3]:
                        kpis["hours"] = int(row[3])

            if "charging" in tables:
                w_sql, w_p = _where_window(start_ts, end_ts)
                row = conn.execute(
                    f'SELECT SUM(ABS(value_mw)) * {dt_hours} / 1000.0 FROM "{schema}".charging WHERE {w_sql}',
                    w_p,
                ).fetchone()
                if row and row[0] is not None:
                    kpis["storage_charging_gwh"] = _safe_float(row[0])

            if "generation" in tables and "availability" in tables and "generators" in tables:
                w_sql, w_p = _where_window(start_ts, end_ts, "g.timestamp")
                row = conn.execute(
                    f"""
                    SELECT
                        SUM(GREATEST(0.0, a.value_mw - GREATEST(0.0, g.value_mw))) * {dt_hours} / 1000.0 AS curt_gwh,
                        SUM(GREATEST(0.0, a.value_mw)) * {dt_hours} / 1000.0 AS avail_gwh
                    FROM "{schema}".generation g
                    JOIN "{schema}".availability a
                      ON g.entity_id = a.entity_id AND g.timestamp = a.timestamp
                    JOIN "{schema}".generators gen ON g.entity_id = gen.entity_id
                    WHERE gen.is_vre = TRUE AND {w_sql}
                    """,
                    w_p,
                ).fetchone()
                if row:
                    curt_gwh = _safe_float(row[0])
                    avail_gwh = _safe_float(row[1])
                    kpis["curtailment_gwh"] = curt_gwh
                    if avail_gwh and avail_gwh > 0 and curt_gwh is not None:
                        kpis["curtailment_pct"] = (curt_gwh / avail_gwh) * 100.0

            if "line_flow" in tables and "branches" in tables:
                w_sql, w_p = _where_window(start_ts, end_ts, "f.timestamp")
                row = conn.execute(
                    f"""
                    SELECT
                        AVG(ABS(f.value_mw) / b.rating_mw) * 100.0 AS avg_pct,
                        MAX(ABS(f.value_mw) / b.rating_mw) * 100.0 AS peak_pct,
                        SUM(CASE WHEN ABS(f.value_mw) / b.rating_mw >= 0.95 THEN 1 ELSE 0 END) AS overloaded_hrs
                    FROM "{schema}".line_flow f
                    JOIN "{schema}".branches b ON f.entity_id = b.entity_id
                    WHERE b.rating_mw > 0 AND {w_sql}
                    """,
                    w_p,
                ).fetchone()
                if row:
                    kpis["avg_line_loading_pct"] = _safe_float(row[0])
                    kpis["peak_line_loading_pct"] = _safe_float(row[1])
                    kpis["overloaded_line_hours"] = int(row[2] or 0)

            if "unserved_energy" in tables:
                w_sql, w_p = _where_window(start_ts, end_ts)
                row = conn.execute(
                    f'SELECT SUM(ABS(value_mw)) * {dt_hours} FROM "{schema}".unserved_energy WHERE {w_sql}',
                    w_p,
                ).fetchone()
                if row and row[0] is not None:
                    kpis["unserved_energy_mwh"] = _safe_float(row[0])

            slot_results.append(
                {
                    "slot_id": sl.slot_id,
                    "label": sl.label,
                    "project": sl.project,
                    "scenario": sl.scenario,
                    "stage": meta["stage"],
                    "domain": meta["domain"],
                    "window_preset": sl.window_preset,
                    "start_ts": start_ts,
                    "end_ts": end_ts,
                    "kpis": kpis,
                }
            )

    # Compute delta_vs_baseline for every non-baseline slot
    base_slot = next((s for s in slot_results if s["slot_id"] == base_id), slot_results[0])
    base_kpis = base_slot["kpis"]
    for sr in slot_results:
        deltas: dict[str, dict[str, float | None]] = {}
        for k, v in sr["kpis"].items():
            bv = base_kpis.get(k)
            if sr["slot_id"] == base_slot["slot_id"] or v is None or bv is None:
                deltas[k] = {"delta": 0.0 if sr["slot_id"] == base_slot["slot_id"] else None, "pct": None}
            else:
                d = float(v) - float(bv)
                pct = (d / abs(float(bv))) * 100.0 if abs(float(bv)) > 1e-9 else None
                deltas[k] = {"delta": round(d, 4), "pct": round(pct, 2) if pct is not None else None}
        sr["delta_vs_baseline"] = deltas

    metric_defs = [
        {"key": "peak_demand_mw", "label": "Peak Demand", "unit": "MW"},
        {"key": "total_demand_gwh", "label": "Total Demand", "unit": "GWh"},
        {"key": "total_generation_gwh", "label": "Total Generation", "unit": "GWh"},
        {"key": "vre_generation_gwh", "label": "VRE Generation", "unit": "GWh"},
        {"key": "vre_share_pct", "label": "VRE Share", "unit": "%"},
        {"key": "storage_charging_gwh", "label": "Storage / Flex Charging", "unit": "GWh"},
        {"key": "vre_availability_gwh", "label": "VRE Availability", "unit": "GWh"},
        {"key": "curtailment_gwh", "label": "VRE Curtailment", "unit": "GWh"},
        {"key": "curtailment_pct", "label": "Curtailment Rate", "unit": "%"},
        {"key": "avg_line_loading_pct", "label": "Avg Tx Loading", "unit": "%"},
        {"key": "peak_line_loading_pct", "label": "Peak Tx Loading", "unit": "%"},
        {"key": "overloaded_line_hours", "label": "Overloaded Line-Hours (≥95%)", "unit": "line-hrs"},
        {"key": "unserved_energy_mwh", "label": "Unserved Energy", "unit": "MWh"},
    ]

    return {
        "baseline_slot_id": base_slot["slot_id"],
        "metrics": metric_defs,
        "slots": slot_results,
    }


def format_scorecard_csv(scorecard: dict[str, Any]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    slots = scorecard.get("slots") or []
    header = ["Metric", "Unit"]
    for s in slots:
        header.append(s["label"])
        if s["slot_id"] != scorecard.get("baseline_slot_id"):
            header.append(f"Δ {s['label']} vs Baseline")
    writer.writerow(header)
    for m in scorecard.get("metrics") or []:
        row = [m["label"], m["unit"]]
        for s in slots:
            val = s["kpis"].get(m["key"])
            row.append("" if val is None else f"{val:.3f}" if isinstance(val, float) else str(val))
            if s["slot_id"] != scorecard.get("baseline_slot_id"):
                d = (s.get("delta_vs_baseline") or {}).get(m["key"], {}).get("delta")
                row.append("" if d is None else f"{d:+.3f}")
        writer.writerow(row)
    return buf.getvalue()


def _aligned_timestamps(
    ts_a: list[datetime],
    ts_b: list[datetime],
    alignment: str,
) -> list[tuple[str, datetime | None, datetime | None]]:
    """Align two sorted timestamp sequences under exact / day_of_year / sun_sat_window."""
    if alignment == "exact":
        set_a = {t: t for t in ts_a}
        set_b = {t: t for t in ts_b}
        keys = sorted(set(set_a.keys()) | set(set_b.keys()))
        return [(k.isoformat(), set_a.get(k), set_b.get(k)) for k in keys]

    if alignment == "day_of_year":
        map_a = {t.strftime("%m-%d %H:%M"): t for t in ts_a}
        map_b = {t.strftime("%m-%d %H:%M"): t for t in ts_b}
        keys = sorted(set(map_a.keys()) | set(map_b.keys()))
        return [(k, map_a.get(k), map_b.get(k)) for k in keys]

    # Default: sun_sat_window — align by relative index from start of each window, labeled Day HH:MM
    n = max(len(ts_a), len(ts_b))
    day_names = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
    out: list[tuple[str, datetime | None, datetime | None]] = []
    for i in range(n):
        ta = ts_a[i] if i < len(ts_a) else None
        tb = ts_b[i] if i < len(ts_b) else None
        ref = ta or tb
        lbl = f"{day_names[ref.weekday()]} {ref.strftime('%H:%M')} (+{i}h)" if ref else f"+{i}h"
        out.append((lbl, ta, tb))
    return out


def _fetch_entity_metric_values(
    conn: duckdb.DuckDBPyConnection,
    meta: dict[str, Any],
    *,
    layer_kind: str,
    metric: str,
    start_ts: str | None,
    end_ts: str | None,
    agg_mode: str,
    target_ts: datetime | None = None,
) -> dict[str, float]:
    schema = meta["schema_name"]
    tables = meta["tables"]
    agg_fn = {"mean": "AVG", "peak": "MAX", "sum": "SUM"}.get(agg_mode, "AVG")

    if target_ts is not None:
        w_sql = "t.timestamp = CAST(? AS TIMESTAMP)"
        w_p: list[Any] = [target_ts.isoformat()]
    else:
        w_sql, w_p = _where_window(start_ts, end_ts, "t.timestamp")

    if layer_kind == "generators":
        if metric == "curtailment" and "generation" in tables and "availability" in tables:
            sql = f"""
                SELECT t.entity_id,
                       {agg_fn}(GREATEST(0.0, a.value_mw - GREATEST(0.0, t.value_mw)))::DOUBLE
                FROM "{schema}".generation t
                JOIN "{schema}".availability a
                  ON t.entity_id = a.entity_id AND t.timestamp = a.timestamp
                JOIN "{schema}".generators g ON t.entity_id = g.entity_id
                WHERE g.is_vre = TRUE AND {w_sql}
                GROUP BY t.entity_id
            """
        elif metric == "availability" and "availability" in tables:
            sql = f"""
                SELECT t.entity_id, {agg_fn}(t.value_mw)::DOUBLE
                FROM "{schema}".availability t
                WHERE {w_sql}
                GROUP BY t.entity_id
            """
        elif metric == "capacity_factor":
            src_tbl = "generation" if "generation" in tables else ("availability" if "availability" in tables else None)
            if not src_tbl:
                return {}
            sql = f"""
                SELECT t.entity_id,
                       ({agg_fn}(t.value_mw) / NULLIF(g.capacity_mw, 0) * 100.0)::DOUBLE
                FROM "{schema}"."{src_tbl}" t
                JOIN "{schema}".generators g ON t.entity_id = g.entity_id
                WHERE {w_sql}
                GROUP BY t.entity_id, g.capacity_mw
            """
        else:
            src_tbl = "generation" if "generation" in tables else ("availability" if "availability" in tables else None)
            if not src_tbl:
                return {}
            sql = f"""
                SELECT t.entity_id, {agg_fn}(t.value_mw)::DOUBLE
                FROM "{schema}"."{src_tbl}" t
                WHERE {w_sql}
                GROUP BY t.entity_id
            """
    else:
        if "line_flow" not in tables:
            return {}
        if metric == "signed_flow_mw":
            expr = f"{agg_fn}(t.value_mw)::DOUBLE"
        elif metric == "abs_flow_mw":
            expr = f"{agg_fn}(ABS(t.value_mw))::DOUBLE"
        else:
            # Default: loading_pct = |flow| / rating_mw * 100
            expr = f"({agg_fn}(ABS(t.value_mw)) / NULLIF(b.rating_mw, 0) * 100.0)::DOUBLE"
        sql = f"""
            SELECT t.entity_id, {expr}
            FROM "{schema}".line_flow t
            JOIN "{schema}".branches b ON t.entity_id = b.entity_id
            WHERE {w_sql}
            GROUP BY t.entity_id, b.rating_mw
        """

    rows = conn.execute(sql, w_p).fetchall()
    return {str(r[0]): float(r[1]) for r in rows if r[1] is not None}


def _fetch_static_entities(
    conn: duckdb.DuckDBPyConnection,
    meta: dict[str, Any],
    layer_kind: str,
) -> dict[str, dict[str, Any]]:
    schema = meta["schema_name"]
    tbl = "generators" if layer_kind == "generators" else "branches"
    if tbl not in meta["tables"]:
        return {}
    cache_key = (id(conn), schema, layer_kind)
    cached = _STATIC_ENTITIES_CACHE.get(cache_key)
    if cached is not None:
        return cached
    cols = [str(r[0]) for r in conn.execute(f'DESCRIBE "{schema}"."{tbl}"').fetchall()]
    idx = {c: i for i, c in enumerate(cols)}
    rows = conn.execute(f'SELECT * FROM "{schema}"."{tbl}"').fetchall()
    out: dict[str, dict[str, Any]] = {}
    for r in rows:
        geom = _decode_wkb(r[idx["geometry"]]) if "geometry" in idx and r[idx["geometry"]] is not None else None
        if geom is None and "lon" in idx and "lat" in idx and r[idx["lon"]] is not None and r[idx["lat"]] is not None:
            geom = {"type": "Point", "coordinates": [float(r[idx["lon"]]), float(r[idx["lat"]])]}
        if geom is None:
            continue
        eid = str(r[idx["entity_id"]])
        props: dict[str, Any] = {
            "entity_id": eid,
            "name": str(r[idx["name"]]) if "name" in idx and r[idx["name"]] else eid,
        }
        for key in ("display_group", "capacity_mw", "is_vre", "status", "voltage_kv", "voltage_class", "rating_mw"):
            if key in idx:
                props[key] = r[idx[key]]
        out[eid] = {"geometry": geom, "properties": props}
    if len(_STATIC_ENTITIES_CACHE) >= _MAX_CACHE_ENTRIES:
        _STATIC_ENTITIES_CACHE.clear()
    _STATIC_ENTITIES_CACHE[cache_key] = out
    return out


def _fetch_sorted_timestamps(
    conn: duckdb.DuckDBPyConnection,
    schema: str,
    tbl: str,
    start_ts: str | None,
    end_ts: str | None,
) -> list[datetime]:
    cache_key = (id(conn), schema, tbl, start_ts, end_ts)
    cached = _TIMESTAMPS_CACHE.get(cache_key)
    if cached is not None:
        return cached
    w_sql, w_p = _where_window(start_ts, end_ts)
    ts_list = [
        r[0]
        for r in conn.execute(
            f'SELECT DISTINCT timestamp FROM "{schema}"."{tbl}" WHERE {w_sql} ORDER BY timestamp',
            w_p,
        ).fetchall()
    ]
    if len(_TIMESTAMPS_CACHE) >= _MAX_CACHE_ENTRIES:
        _TIMESTAMPS_CACHE.clear()
    _TIMESTAMPS_CACHE[cache_key] = ts_list
    return ts_list


def compute_spatial_delta(
    conn: duckdb.DuckDBPyConnection,
    lock: threading.RLock,
    baseline: ScenarioSlice,
    target: ScenarioSlice,
    *,
    layer_kind: str = "generators",  # generators | transmission
    metric: str | None = None,
    alignment: str = "summary",      # exact | day_of_year | sun_sat_window | summary
    agg_mode: str = "mean",          # timestamp | mean | peak | sum
    step_index: int = 0,
    include_geometry: bool = True,
) -> dict[str, Any]:
    """Compute Union-Topology spatial delta GeoJSON (Target B − Baseline A)."""
    eff_metric = metric or ("generation" if layer_kind == "generators" else "loading_pct")
    unit = (
        "%"
        if eff_metric in ("loading_pct", "capacity_factor")
        else ("MWh" if agg_mode == "sum" else "MW")
    )

    with lock:
        start_a, end_a, meta_a = _resolve_slice_window(conn, lock, baseline)
        start_b, end_b, meta_b = _resolve_slice_window(conn, lock, target)

        ts_a_match: datetime | None = None
        ts_b_match: datetime | None = None
        aligned_label: str | None = None
        total_steps = 0

        if alignment != "summary" and agg_mode == "timestamp":
            ts_tbl_a = "line_flow" if layer_kind == "transmission" else ("generation" if "generation" in meta_a["tables"] else "availability")
            ts_tbl_b = "line_flow" if layer_kind == "transmission" else ("generation" if "generation" in meta_b["tables"] else "availability")
            ts_list_a = (
                _fetch_sorted_timestamps(conn, meta_a["schema_name"], ts_tbl_a, start_a, end_a)
                if ts_tbl_a in meta_a["tables"]
                else []
            )
            ts_list_b = (
                _fetch_sorted_timestamps(conn, meta_b["schema_name"], ts_tbl_b, start_b, end_b)
                if ts_tbl_b in meta_b["tables"]
                else []
            )
            aligned = _aligned_timestamps(ts_list_a, ts_list_b, alignment)
            total_steps = len(aligned)
            if aligned:
                clamped = max(0, min(int(step_index), total_steps - 1))
                aligned_label, ts_a_match, ts_b_match = aligned[clamped]

        ents_a = _fetch_static_entities(conn, meta_a, layer_kind)
        ents_b = _fetch_static_entities(conn, meta_b, layer_kind)
        vals_a = _fetch_entity_metric_values(
            conn, meta_a, layer_kind=layer_kind, metric=eff_metric,
            start_ts=start_a, end_ts=end_a, agg_mode=agg_mode, target_ts=ts_a_match,
        )
        same_query = (
            meta_a["schema_name"] == meta_b["schema_name"]
            and start_a == start_b
            and end_a == end_b
            and ts_a_match == ts_b_match
        )
        vals_b = vals_a if same_query else _fetch_entity_metric_values(
            conn, meta_b, layer_kind=layer_kind, metric=eff_metric,
            start_ts=start_b, end_ts=end_b, agg_mode=agg_mode, target_ts=ts_b_match,
        )

    # Full Outer Join (Union of Baseline A & Target B)
    all_ids = sorted(set(ents_a.keys()) | set(ents_b.keys()))
    raw_records: list[tuple[str, dict[str, Any], float, float, float, str]] = []
    abs_deltas: list[float] = []
    counts = {"common": 0, "added": 0, "retired": 0}

    for eid in all_ids:
        in_a = eid in ents_a
        in_b = eid in ents_b
        if in_a and in_b:
            lifecycle = "common"
            va = vals_a.get(eid, 0.0)
            vb = vals_b.get(eid, 0.0)
            base_ent = ents_b[eid]
        elif in_b:
            lifecycle = "added"
            va = 0.0
            vb = vals_b.get(eid, 0.0)
            base_ent = ents_b[eid]
        else:
            lifecycle = "retired"
            va = vals_a.get(eid, 0.0)
            vb = 0.0
            base_ent = ents_a[eid]
        counts[lifecycle] += 1
        delta = vb - va
        abs_deltas.append(abs(delta))
        raw_records.append((eid, base_ent, va, vb, delta, lifecycle))

    # Robust scale denominator (95th percentile of non-zero |delta|, fallback max) for Alpha-Emphasis Dimming
    non_zero = sorted(d for d in abs_deltas if d > 1e-6)
    if non_zero:
        p95_idx = min(len(non_zero) - 1, int(0.95 * len(non_zero)))
        scale_ref = non_zero[p95_idx]
        max_abs = non_zero[-1]
    else:
        scale_ref = 1.0
        max_abs = 0.0

    features: list[dict[str, Any]] = []
    values_map: dict[str, list[Any]] = {}
    min_delta = 0.0
    max_delta = 0.0
    for eid, ent, va, vb, delta, lifecycle in raw_records:
        min_delta = min(min_delta, delta)
        max_delta = max(max_delta, delta)
        pct_delta = ((delta / abs(va)) * 100.0) if abs(va) > 1e-6 else None
        norm_abs = min(1.0, abs(delta) / scale_ref) if scale_ref > 0 else 0.0
        r_va = round(va, 4)
        r_vb = round(vb, 4)
        r_d = round(delta, 4)
        r_pct = round(pct_delta, 2) if pct_delta is not None else None
        r_norm = round(norm_abs, 4)
        if include_geometry:
            props = {
                **ent["properties"],
                "val_a": r_va,
                "val_b": r_vb,
                "delta": r_d,
                "abs_delta": round(abs(delta), 4),
                "pct_delta": r_pct,
                "norm_delta": r_norm,
                "lifecycle": lifecycle,
                "unit": unit,
            }
            features.append({"type": "Feature", "geometry": ent["geometry"], "properties": props})
        else:
            values_map[eid] = [r_va, r_vb, r_d, r_pct, r_norm]

    summary = {
        "baseline": {"slot_id": baseline.slot_id, "label": baseline.label, "scenario": baseline.scenario},
        "target": {"slot_id": target.slot_id, "label": target.label, "scenario": target.scenario},
        "layer_kind": layer_kind,
        "metric": eff_metric,
        "unit": unit,
        "alignment": alignment,
        "agg_mode": agg_mode,
        "aligned_label": aligned_label,
        "ts_a": _iso(ts_a_match),
        "ts_b": _iso(ts_b_match),
        "total_steps": total_steps,
        "count_common": counts["common"],
        "count_added": counts["added"],
        "count_retired": counts["retired"],
        "min_delta": round(min_delta, 4),
        "max_delta": round(max_delta, 4),
        "p95_abs_delta": round(scale_ref, 4),
        "max_abs_delta": round(max_abs, 4),
    }

    if not include_geometry:
        return {
            "values_only": True,
            "values": values_map,
            "summary": summary,
        }

    return {
        "type": "FeatureCollection",
        "features": features,
        "summary": summary,
    }


def compute_entity_series(
    conn: duckdb.DuckDBPyConnection,
    lock: threading.RLock,
    slices: list[ScenarioSlice],
    *,
    entity_id: str,
    table_name: str = "generation",
    alignment: str = "sun_sat_window",
    baseline_slot_id: str | None = None,
) -> dict[str, Any]:
    """Return N-slot aligned timeseries + B - A residuals for a clicked asset."""
    if not slices:
        return {"entity_id": entity_id, "table": table_name, "alignment": alignment, "series": [], "residuals": []}

    base_id = baseline_slot_id or slices[0].slot_id
    per_slot_raw: list[dict[str, Any]] = []

    with lock:
        for sl in slices:
            start_ts, end_ts, meta = _resolve_slice_window(conn, lock, sl)
            schema = meta["schema_name"]
            tables = meta["tables"]
            eff_tbl = table_name if table_name in tables else (
                "availability" if table_name == "generation" and "availability" in tables else None
            )
            pts: list[tuple[datetime, float]] = []
            if eff_tbl:
                w_sql, w_p = _where_window(start_ts, end_ts)
                rows = conn.execute(
                    f'SELECT timestamp, CAST(value_mw AS DOUBLE) '
                    f'FROM "{schema}"."{eff_tbl}" '
                    f"WHERE entity_id = ? AND {w_sql} ORDER BY timestamp",
                    [entity_id, *w_p],
                ).fetchall()
                pts = [(r[0], float(r[1])) for r in rows if r[1] is not None]
            per_slot_raw.append(
                {
                    "slot_id": sl.slot_id,
                    "label": sl.label,
                    "project": sl.project,
                    "scenario": sl.scenario,
                    "table": eff_tbl or table_name,
                    "series_kind": meta["series_kind"],
                    "approach": meta["approach"],
                    "quantile": meta["quantile"],
                    "points": pts,
                }
            )

    day_names = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
    series_out: list[dict[str, Any]] = []
    aligned_maps: dict[str, dict[str, float]] = {}
    all_labels_ordered: list[str] = []
    seen_labels: set[str] = set()

    for entry in per_slot_raw:
        pts: list[tuple[datetime, float]] = entry["points"]
        ts_iso: list[str] = []
        al_labels: list[str] = []
        vals: list[float] = []
        amap: dict[str, float] = {}
        for i, (ts, v) in enumerate(pts):
            ts_iso.append(ts.isoformat())
            if alignment == "exact":
                lbl = ts.isoformat()
            elif alignment == "day_of_year":
                lbl = ts.strftime("%m-%d %H:%M")
            else:
                lbl = f"{day_names[ts.weekday()]} {ts.strftime('%H:%M')} (+{i}h)"
            al_labels.append(lbl)
            vals.append(round(v, 4))
            amap[lbl] = v
            if lbl not in seen_labels:
                seen_labels.add(lbl)
                all_labels_ordered.append(lbl)
        aligned_maps[entry["slot_id"]] = amap
        series_out.append(
            {
                "slot_id": entry["slot_id"],
                "label": entry["label"],
                "project": entry["project"],
                "scenario": entry["scenario"],
                "table": entry["table"],
                "series_kind": entry["series_kind"],
                "approach": entry["approach"],
                "quantile": entry["quantile"],
                "is_baseline": entry["slot_id"] == base_id,
                "timestamps": ts_iso,
                "aligned_labels": al_labels,
                "values": vals,
            }
        )

    # Compute B - A residual traces against baseline slot
    base_map = aligned_maps.get(base_id, {})
    residuals: list[dict[str, Any]] = []
    for entry in per_slot_raw:
        if entry["slot_id"] == base_id:
            continue
        tmap = aligned_maps.get(entry["slot_id"], {})
        r_labels: list[str] = []
        r_vals: list[float | None] = []
        for lbl in all_labels_ordered:
            if lbl in tmap or lbl in base_map:
                r_labels.append(lbl)
                va = base_map.get(lbl)
                vb = tmap.get(lbl)
                r_vals.append(round(vb - va, 4) if (va is not None and vb is not None) else None)
        residuals.append(
            {
                "slot_id": entry["slot_id"],
                "label": f"Δ {entry['label']} − Baseline",
                "aligned_labels": r_labels,
                "values": r_vals,
            }
        )

    return {
        "entity_id": entity_id,
        "table": table_name,
        "alignment": alignment,
        "baseline_slot_id": base_id,
        "aligned_axis": all_labels_ordered,
        "series": series_out,
        "residuals": residuals,
    }
