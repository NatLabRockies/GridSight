"""Semantic Bulk DuckDB Catalog & Portable Artifact/Location Model (v1).

Implements both:
  1. **Portable Data Location & Artifact Model (``gs_catalog.*``):**
     - ``gs_catalog.storage_roots`` — logical root IDs (e.g. ``gila_cats_alloc``,
       ``local_data``, ``nrel_seaweed_s3``) loaded from Git-checkable
       ``locations.yaml`` files (project repo + ``$DATA_DIR/locations.yaml`` +
       optional user ``~/.gridsight/locations.yaml`` override).
     - ``gs_catalog.systems`` — physical grid systems shared across scenarios.
     - ``gs_catalog.scenarios`` — weather/prep/solved runs attached to a system.
     - ``gs_catalog.artifacts`` — logical files/tables tagged by role taxonomy
       (``table:*``, ``model:*``, ``raw:*``, ``meta:*``, ``qa:*``) with format,
       partition scheme, size, sha256, and ``derived_from`` lineage.
     - ``gs_catalog.artifact_locations`` — physical replicas across HPC Lustre,
       S3/object store, and local laptop caches (``present`` | ``partial_cache``
       | ``archived`` | ``evicted`` | ``missing``).
  2. **Semantic Bulk DuckDB Contract (``gs_bulk.scenarios`` + ``bulk_*`` views):**
     - Zero data mutation on ingest (lossless; raw signs and negative generation
       for storage charging / flexible load preserved verbatim).
     - Long (tidy) canonical timeseries ``(entity_id, timestamp, value_mw)``.
     - Host-aware resolution: prefers local POSIX on the active backend host
       (e.g. Lustre when running on GILA), falls back to ``s3://`` ``httpfs``
       byte-range reads, and reports ``remote_only`` cleanly instead of crashing.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import duckdb
import yaml

logger = logging.getLogger("gridsight.bulk_catalog")

CATALOG_SCHEMA = "gs_bulk"
CATALOG_TABLE = "gs_bulk.scenarios"
META_SCHEMA = "gs_catalog"

# Canonical semantic table names recognized across Stage 0 / 1 / 2
STAGE0_TABLES = ("buses", "generators", "branches")
STAGE1_TABLES = ("load", "availability")
STAGE2_TABLES = ("generation", "line_flow", "charging", "lmp", "unserved_energy", "soc")
ALL_SEMANTIC_TABLES = STAGE0_TABLES + STAGE1_TABLES + STAGE2_TABLES

# Standardized artifact role prefixes
VALID_ROLE_PREFIXES = ("table:", "model:", "raw:", "meta:", "qa:")

_ENV_VAR_RE = re.compile(r"\$\{([A-Za-z0-9_]+)(?::-([^}]*))?\}")


def sanitize_identifier(value: str) -> str:
    """Convert an arbitrary project/scenario string into a safe DuckDB identifier."""
    ident = re.sub(r"[^a-zA-Z0-9]+", "_", (value or "").strip().lower()).strip("_")
    if not ident:
        ident = "item"
    if ident[0].isdigit():
        ident = f"s_{ident}"
    return ident


def bulk_schema_name(project: str, scenario: str) -> str:
    return f"bulk_{sanitize_identifier(project)}__{sanitize_identifier(scenario)}"


def current_backend_host() -> str:
    """Logical host identifier for this GridSight backend (e.g. 'localhost' or 'gila')."""
    return (os.environ.get("GRIDSIGHT_HOST_ID") or "localhost").strip().lower()


def infer_stage(tables: dict[str, str]) -> str:
    keys = set(tables.keys())
    if "generation" in keys or "line_flow" in keys:
        return "solved"
    if "availability" in keys or "load" in keys:
        return "prep"
    return "system"


def _expand_root_uri(uri: str, data_dir: Path) -> str:
    """Expand ${GRIDSIGHT_DATA_DIR}, ${HOME}, ${USER}, and env vars in root_uri."""
    env_defaults = {
        "GRIDSIGHT_DATA_DIR": str(data_dir),
        "DATA_DIR": str(data_dir),
    }

    def _repl(match: re.Match[str]) -> str:
        key = match.group(1)
        default_val = match.group(2)
        if key in os.environ and os.environ[key] != "":
            return os.environ[key]
        if key in env_defaults:
            return env_defaults[key]
        if default_val is not None:
            return default_val
        return match.group(0)

    expanded = _ENV_VAR_RE.sub(_repl, str(uri or ""))
    if expanded.startswith("~"):
        expanded = str(Path(expanded).expanduser())
    return expanded


def _quote_sql_str(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def _read_parquet_expr(path_or_glob: str, partition_scheme: str | None = None) -> str:
    """Return a DuckDB read_parquet(...) expression for a file, directory, glob, or S3 URI."""
    is_s3 = path_or_glob.startswith(("s3://", "http://", "https://"))
    if not is_s3:
        p = Path(path_or_glob)
        if p.is_dir():
            pattern = str(p / "**" / "*.parquet")
            return f"read_parquet({_quote_sql_str(pattern)}, hive_partitioning=true)"
    if "*" in path_or_glob or partition_scheme in ("hive_date", "hive_month"):
        return f"read_parquet({_quote_sql_str(path_or_glob)}, hive_partitioning=true)"
    return f"read_parquet({_quote_sql_str(path_or_glob)})"


def _infer_format_and_partition(path_or_glob: str, explicit_format: str | None = None) -> tuple[str, str | None]:
    low = str(path_or_glob).lower()
    if explicit_format:
        fmt = explicit_format
    elif low.endswith(".geoparquet"):
        fmt = "geoparquet"
    elif low.endswith(".parquet"):
        fmt = "parquet"
    elif low.endswith((".h5", ".hdf5")):
        fmt = "sienna_h5"
    elif low.endswith(".zip"):
        fmt = "plexos_zip"
    elif low.endswith((".sqlite", ".db", ".sqlite3")):
        fmt = "infrasys_sqlite"
    elif low.endswith(".json"):
        fmt = "json"
    elif low.endswith(".csv"):
        fmt = "csv"
    elif "*" in low or (not low.startswith(("s3://", "http://", "https://")) and Path(path_or_glob).is_dir()):
        fmt = "parquet_hive"
    else:
        fmt = "parquet"

    part_scheme: str | None = None
    if "day=" in low or fmt == "parquet_hive":
        part_scheme = "hive_date"
    elif "month=" in low:
        part_scheme = "hive_month"
    return fmt, part_scheme


def _file_size_and_hash(path_str: str, compute_sha256: bool = False) -> tuple[int | None, str | None]:
    if not path_str or "*" in path_str or path_str.startswith(("s3://", "http://", "https://")):
        return None, None
    p = Path(path_str)
    if p.is_file():
        size = p.stat().st_size
        if not compute_sha256:
            return size, None
        h = hashlib.sha256()
        with p.open("rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        return size, h.hexdigest()
    if p.is_dir():
        total = sum(f.stat().st_size for f in p.rglob("*.parquet") if f.is_file())
        return total, None
    return None, None


def discover_semantic_tables(
    scenario_dir: str | Path,
    system_dir: str | Path | None = None,
) -> dict[str, str]:
    """Scan ``system_dir`` and ``scenario_dir`` for canonical Parquet/GeoParquet tables."""
    found: dict[str, str] = {}
    search_roots: list[Path] = []
    if system_dir:
        search_roots.append(Path(system_dir).expanduser().resolve())
    if scenario_dir:
        search_roots.append(Path(scenario_dir).expanduser().resolve())

    subdirs = ("", "topology", "timeseries", "tables", "parquet")

    for root in search_roots:
        if not root.exists():
            continue
        for table in ALL_SEMANTIC_TABLES + ("system_hourly", "gen_by_tech_hourly"):
            for sub in subdirs:
                base = root / sub if sub else root
                if not base.is_dir():
                    continue
                for ext in (".parquet", ".geoparquet"):
                    cand = base / f"{table}{ext}"
                    if cand.is_file():
                        found[table] = str(cand)
                        break
                else:
                    dir_cand = base / table
                    if dir_cand.is_dir() and any(dir_cand.rglob("*.parquet")):
                        found[table] = str(dir_cand)
    return found


def project_infrasys_db(
    infrasys_path: str | Path,
    out_dir: str | Path,
) -> dict[str, str]:
    """Losslessly project static System tables from an Infrasys SQLite or JSON store."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    src = Path(infrasys_path).expanduser().resolve()
    dst = Path(out_dir).expanduser().resolve()
    dst.mkdir(parents=True, exist_ok=True)

    components: list[dict[str, Any]] = []
    if src.suffix.lower() in (".sqlite", ".db", ".sqlite3"):
        conn = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
        try:
            cur = conn.cursor()
            tables = {
                r[0]
                for r in cur.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            if "components" in tables:
                cols = [r[1] for r in cur.execute("PRAGMA table_info(components)").fetchall()]
                json_col = next((c for c in ("data", "json", "value", "payload") if c in cols), None)
                type_col = next((c for c in ("type", "component_type", "class_name") if c in cols), None)
                if json_col:
                    sel = f"{json_col}, {type_col}" if type_col else json_col
                    for row in cur.execute(f"SELECT {sel} FROM components"):
                        try:
                            obj = json.loads(row[0]) if isinstance(row[0], str) else row[0]
                        except Exception:
                            continue
                        if isinstance(obj, dict):
                            if type_col and len(row) > 1 and row[1] and "__type__" not in obj:
                                obj["__type__"] = row[1]
                            components.append(obj)
        finally:
            conn.close()
    elif src.suffix.lower() == ".json":
        payload = json.loads(src.read_text(encoding="utf-8"))
        if isinstance(payload, dict):
            raw_comps = payload.get("components") or payload.get("data", {}).get("components") or []
            if isinstance(raw_comps, list):
                components = [c for c in raw_comps if isinstance(c, dict)]

    buses: list[dict[str, Any]] = []
    bus_coords: dict[str, tuple[float | None, float | None, float | None]] = {}
    gens: list[dict[str, Any]] = []
    branches: list[dict[str, Any]] = []

    def _comp_type(c: dict[str, Any]) -> str:
        return str(
            c.get("__type__")
            or c.get("type")
            or (c.get("__metadata__") or {}).get("type")
            or ""
        )

    def _ref_name(val: Any) -> str:
        if isinstance(val, dict):
            return str(val.get("name") or val.get("value") or val.get("uuid") or "")
        return str(val or "")

    for c in components:
        ctype = _comp_type(c).lower()
        if "bus" not in ctype:
            continue
        bid = str(c.get("name") or c.get("uuid") or "")
        if not bid:
            continue
        ext = c.get("ext") or {}
        lon = c.get("lon") or c.get("longitude") or ext.get("lon") or ext.get("x")
        lat = c.get("lat") or c.get("latitude") or ext.get("lat") or ext.get("y")
        kv = c.get("base_voltage") or c.get("base_kv") or ext.get("base_kv")
        lon_f = float(lon) if lon is not None else None
        lat_f = float(lat) if lat is not None else None
        kv_f = float(kv) if kv is not None else None
        bus_coords[bid] = (lon_f, lat_f, kv_f)
        buses.append(
            {
                "bus_id": bid,
                "name": str(c.get("name") or bid),
                "base_kv": kv_f,
                "area": _ref_name(c.get("area")) or None,
                "zone": _ref_name(c.get("load_zone") or c.get("zone")) or None,
                "lon": lon_f,
                "lat": lat_f,
            }
        )

    for c in components:
        ctype = _comp_type(c)
        cl = ctype.lower()
        name = str(c.get("name") or c.get("uuid") or "")
        if not name:
            continue
        ext = c.get("ext") or {}
        if any(k in cl for k in ("generator", "renewable", "thermal", "hydro", "storage", "battery")):
            bus_id = _ref_name(c.get("bus"))
            b_lon, b_lat, _ = bus_coords.get(bus_id, (None, None, None))
            lon = c.get("lon") or ext.get("lon") or b_lon
            lat = c.get("lat") or ext.get("lat") or b_lat
            pm = str(c.get("prime_mover_type") or c.get("prime_mover") or c.get("category") or "")
            fuel = str(c.get("fuel") or "")
            cap = c.get("rating") or c.get("base_power") or c.get("active_power_limits", {}).get("max") or 0.0
            is_vre = any(k in cl or k in pm.lower() for k in ("renewable", "pv", "solar", "wind", "wt", "ws"))
            gens.append(
                {
                    "entity_id": name,
                    "name": name,
                    "bus_id": bus_id,
                    "display_group": str(c.get("display_group") or pm or ctype or "Other"),
                    "prime_mover": pm or None,
                    "fuel": fuel or None,
                    "capacity_mw": float(cap or 0.0),
                    "is_vre": bool(is_vre),
                    "status": "active" if c.get("available", True) else "outage",
                    "status_detail": None,
                    "lon": float(lon) if lon is not None else None,
                    "lat": float(lat) if lat is not None else None,
                }
            )
        elif any(k in cl for k in ("line", "branch", "transformer", "tap", "hvdc")):
            arc = c.get("arc") or {}
            fb = _ref_name(arc.get("from") or arc.get("from_bus") or c.get("from_bus"))
            tb = _ref_name(arc.get("to") or arc.get("to_bus") or c.get("to_bus"))
            _, _, kv_f = bus_coords.get(fb, (None, None, None))
            rating = c.get("rating") or c.get("rate") or c.get("rating_mw") or 0.0
            kv_val = float(kv_f or 0.0)
            branches.append(
                {
                    "entity_id": name,
                    "name": name,
                    "from_bus_id": fb,
                    "to_bus_id": tb,
                    "voltage_kv": kv_val,
                    "voltage_class": _voltage_class(kv_val),
                    "rating_mw": float(rating or 0.0),
                    "branch_type": ctype or "Line",
                }
            )

    emitted: dict[str, str] = {}
    if buses:
        p = dst / "buses.parquet"
        pq.write_table(pa.Table.from_pylist(buses), p)
        emitted["buses"] = str(p)
    if gens:
        p = dst / "generators.parquet"
        pq.write_table(pa.Table.from_pylist(gens), p)
        emitted["generators"] = str(p)
    if branches:
        p = dst / "branches.parquet"
        pq.write_table(pa.Table.from_pylist(branches), p)
        emitted["branches"] = str(p)
    return emitted


def _voltage_class(kv: float) -> str:
    if kv >= 500:
        return "500+ kV"
    if kv >= 345:
        return "345-500 kV"
    if kv >= 230:
        return "230-345 kV"
    if kv >= 115:
        return "115-230 kV"
    if kv > 0:
        return "<115 kV"
    return "Unknown"


class BulkCatalogManager:
    """Persistent + DuckDB-mounted registry for Portable Artifacts, Locations,
    and Semantic Bulk Contract (v1) scenarios."""

    def __init__(
        self,
        data_dir: str | Path,
        *,
        host_id: str | None = None,
        extra_location_files: list[str | Path] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.host_id = (host_id or current_backend_host()).strip().lower()
        self.extra_location_files = [Path(p).expanduser().resolve() for p in (extra_location_files or [])]
        self.catalog_dir = self.data_dir / "bulk_catalog"
        self.catalog_file = self.catalog_dir / "catalog.json"
        self.locations_file = self.data_dir / "locations.yaml"
        self._lock = threading.RLock()
        self._storage_roots: dict[str, dict[str, Any]] = {}
        self._entries: dict[str, dict[str, Any]] = {}
        self._load_locations()
        self._load()

    @staticmethod
    def _key(project: str, scenario: str) -> str:
        return f"{project}::{scenario}"

    # ── Storage Roots (Git-checkable locations.yaml + local overrides) ────

    def _location_search_files(self) -> list[Path]:
        files: list[Path] = []
        # 1. Shared repo/workspace locations.yaml in DATA_DIR
        files.append(self.locations_file)
        # 2. Project-scoped locations.yaml files inside DATA_DIR/projects/*/project_context/locations.yaml
        proj_root = self.data_dir / "projects"
        if proj_root.is_dir():
            for cand in sorted(proj_root.glob("*/project_context/locations.yaml")):
                files.append(cand)
        # 3. Caller-provided project repo locations.yaml files
        files.extend(self.extra_location_files)
        # 4. Env-specified override
        env_loc = (os.environ.get("GRIDSIGHT_LOCATIONS_FILE") or "").strip()
        if env_loc:
            files.append(Path(env_loc).expanduser().resolve())
        # 5. Per-user local override (~/.gridsight/locations.yaml)
        user_loc = Path.home() / ".gridsight" / "locations.yaml"
        if user_loc != self.locations_file:
            files.append(user_loc)
        return files

    def _load_locations(self) -> None:
        roots: dict[str, dict[str, Any]] = {
            "local_data": {
                "location_id": "local_data",
                "kind": "local_fs",
                "host": "localhost",
                "root_uri": str(self.data_dir),
                "raw_root_uri": "${GRIDSIGHT_DATA_DIR}",
                "slurm_account": None,
                "access_mode": "rw",
                "source_file": "builtin",
            }
        }
        for path in self._location_search_files():
            if not path.is_file():
                continue
            try:
                parsed = yaml.safe_load(path.read_text(encoding="utf-8"))
            except Exception as exc:
                logger.warning("Failed to parse locations file %s: %s", path, exc)
                continue
            if not isinstance(parsed, dict):
                continue
            raw_roots = parsed.get("storage_roots") or parsed.get("locations") or {}
            items: list[tuple[str, dict[str, Any]]] = []
            if isinstance(raw_roots, dict):
                items = [(str(k), v) for k, v in raw_roots.items() if isinstance(v, dict)]
            elif isinstance(raw_roots, list):
                items = [
                    (str(v["location_id"]), v)
                    for v in raw_roots
                    if isinstance(v, dict) and v.get("location_id")
                ]
            for loc_id, cfg in items:
                raw_uri = str(cfg.get("root_uri") or "").strip()
                if not raw_uri:
                    continue
                roots[loc_id] = {
                    "location_id": loc_id,
                    "kind": str(cfg.get("kind") or "local_fs"),
                    "host": str(cfg.get("host") or "localhost").strip().lower(),
                    "root_uri": _expand_root_uri(raw_uri, self.data_dir),
                    "raw_root_uri": raw_uri,
                    "slurm_account": cfg.get("slurm_account"),
                    "access_mode": str(cfg.get("access_mode") or "rw"),
                    "source_file": str(path),
                }
        self._storage_roots = roots

    def list_storage_roots(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(v) for v in sorted(self._storage_roots.values(), key=lambda x: x["location_id"])]

    def upsert_storage_root(
        self,
        *,
        location_id: str,
        kind: str,
        host: str,
        root_uri: str,
        slurm_account: str | None = None,
        access_mode: str = "rw",
        target_file: str | Path | None = None,
    ) -> dict[str, Any]:
        """Persist a storage root into locations.yaml (repo-shareable) and reload."""
        if not location_id or not root_uri:
            raise ValueError("location_id and root_uri are required")
        path = Path(target_file).expanduser().resolve() if target_file else self.locations_file
        path.parent.mkdir(parents=True, exist_ok=True)
        doc: dict[str, Any] = {}
        if path.is_file():
            try:
                loaded = yaml.safe_load(path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    doc = loaded
            except Exception:
                doc = {}
        roots_block = doc.setdefault("storage_roots", {})
        if not isinstance(roots_block, dict):
            roots_block = {}
            doc["storage_roots"] = roots_block
        entry: dict[str, Any] = {
            "kind": kind,
            "host": host.strip().lower(),
            "root_uri": root_uri,
            "access_mode": access_mode,
        }
        if slurm_account:
            entry["slurm_account"] = slurm_account
        roots_block[location_id] = entry
        path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")
        with self._lock:
            self._load_locations()
            return dict(self._storage_roots[location_id])

    def _relativize_path(
        self,
        raw_path: str,
        preferred_location_id: str | None = None,
    ) -> tuple[str, str]:
        """Map an absolute/URI path to a portable ``(location_id, rel_path)`` pair."""
        if not raw_path:
            return preferred_location_id or "local_data", ""

        # If caller supplied an explicit location_id and path is already relative, preserve it
        if preferred_location_id and preferred_location_id in self._storage_roots:
            root = self._storage_roots[preferred_location_id]
            root_uri = root["root_uri"].rstrip("/")
            if not raw_path.startswith(("/", "s3://", "http://", "https://")):
                return preferred_location_id, raw_path.lstrip("/")
            if raw_path.startswith(root_uri + "/"):
                return preferred_location_id, raw_path[len(root_uri) + 1 :]
            if raw_path == root_uri:
                return preferred_location_id, ""

        # Longest-prefix match across all known storage roots
        best_loc: str | None = None
        best_prefix_len = -1
        best_rel = raw_path
        for loc_id, root in self._storage_roots.items():
            root_uri = root["root_uri"].rstrip("/")
            if not root_uri:
                continue
            if raw_path.startswith(root_uri + "/") and len(root_uri) > best_prefix_len:
                best_loc = loc_id
                best_prefix_len = len(root_uri)
                best_rel = raw_path[len(root_uri) + 1 :]
            elif raw_path == root_uri and len(root_uri) > best_prefix_len:
                best_loc = loc_id
                best_prefix_len = len(root_uri)
                best_rel = ""

        if best_loc:
            return best_loc, best_rel
        # Fallback: absolute path under current host's default location
        return preferred_location_id or "local_data", raw_path

    def resolve_replica_uri(self, location_id: str, rel_path: str) -> str | None:
        root = self._storage_roots.get(location_id)
        if not root:
            return rel_path if rel_path.startswith(("/", "s3://")) else None
        if not rel_path:
            return root["root_uri"]
        if rel_path.startswith(("/", "s3://", "http://", "https://")):
            return rel_path
        return f"{root['root_uri'].rstrip('/')}/{rel_path.lstrip('/')}"

    def resolve_artifact_for_host(
        self,
        artifact: dict[str, Any],
        host_id: str | None = None,
    ) -> dict[str, Any]:
        """Resolve an artifact to the best readable URI on ``host_id``.

        Priority:
          1. Local POSIX replica on ``host_id`` (``state == 'present'``)
          2. S3 / ``httpfs`` replica (``kind == 's3'`` and ``state == 'present'``)
          3. Remote-only availability report (never crashes with FileNotFoundError)
        """
        active_host = (host_id or self.host_id).strip().lower()
        replicas = list(artifact.get("locations") or [])

        # Priority 1: Direct POSIX match on active backend host
        for rep in replicas:
            if rep.get("state", "present") not in ("present", "partial_cache"):
                continue
            loc_id = rep["location_id"]
            root = self._storage_roots.get(loc_id)
            if not root or root["kind"] == "s3":
                continue
            if root["host"] != active_host:
                continue
            uri = self.resolve_replica_uri(loc_id, rep.get("rel_path") or "")
            if uri and ("*" in uri or Path(uri).exists()):
                return {
                    "status": "local",
                    "uri": uri,
                    "location_id": loc_id,
                    "host": active_host,
                    "kind": root["kind"],
                }

        # Priority 2: Direct S3 / httpfs object store
        for rep in replicas:
            if rep.get("state", "present") != "present":
                continue
            loc_id = rep["location_id"]
            root = self._storage_roots.get(loc_id)
            if root and root["kind"] == "s3":
                uri = self.resolve_replica_uri(loc_id, rep.get("rel_path") or "")
                if uri:
                    return {
                        "status": "s3",
                        "uri": uri,
                        "location_id": loc_id,
                        "host": root["host"],
                        "kind": "s3",
                    }

        # Priority 3: Remote-only (e.g. lives on GILA Lustre while viewing on laptop)
        remote_copies = []
        for rep in replicas:
            loc_id = rep["location_id"]
            root = self._storage_roots.get(loc_id)
            remote_copies.append(
                {
                    "location_id": loc_id,
                    "host": root["host"] if root else "unknown",
                    "kind": root["kind"] if root else "unknown",
                    "uri": self.resolve_replica_uri(loc_id, rep.get("rel_path") or ""),
                    "state": rep.get("state", "present"),
                }
            )
        return {
            "status": "remote_only" if remote_copies else "missing",
            "uri": None,
            "available_at": remote_copies,
        }

    # ── Catalog Persistence ───────────────────────────────────────────────

    def _load(self) -> None:
        if not self.catalog_file.is_file():
            return
        try:
            raw = json.loads(self.catalog_file.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._entries = {str(k): v for k, v in raw.items() if isinstance(v, dict)}
        except Exception as exc:
            logger.warning("Failed to load bulk catalog %s: %s", self.catalog_file, exc)

    def _save(self) -> None:
        self.catalog_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.catalog_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._entries, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, self.catalog_file)

    def reload(self) -> None:
        with self._lock:
            self._load_locations()
            self._entries = {}
            self._load()

    def list_scenarios(self, project: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            items = list(self._entries.values())
        if project:
            items = [e for e in items if e.get("project") == project]
        items.sort(key=lambda e: (e.get("project", ""), e.get("system_id", ""), e.get("scenario", "")))
        return items

    def get_scenario(self, project: str, scenario: str) -> dict[str, Any] | None:
        with self._lock:
            entry = self._entries.get(self._key(project, scenario))
            return dict(entry) if entry else None

    def _build_entry_artifacts(
        self,
        entry: dict[str, Any],
        *,
        preferred_location_id: str | None = None,
        extra_artifacts: list[dict[str, Any]] | None = None,
        compute_sha256: bool = False,
    ) -> list[dict[str, Any]]:
        """Normalize legacy ``tables`` + ``system_uri`` + ``extra_artifacts`` into
        portable Artifact + ArtifactLocation records."""
        # If caller/entry already has structured artifacts and no new tables override, keep them
        artifacts_by_role: dict[str, dict[str, Any]] = {}
        now_iso = datetime.now(timezone.utc).isoformat()
        scen_id = self._key(entry["project"], entry["scenario"])
        sys_id = entry["system_id"]

        # 1. Optional canonical model artifact (e.g. Infrasys DB or Sienna PSY JSON)
        source_artifact_ids: list[str] = []
        sys_uri = (entry.get("system_uri") or "").strip()
        if sys_uri:
            src_fmt = entry.get("source_format") or "json"
            role = "model:infrasys_db" if src_fmt == "infrasys" or sys_uri.endswith((".sqlite", ".db")) else "model:sienna_json"
            loc_id, rel_path = self._relativize_path(sys_uri, preferred_location_id)
            fmt, _ = _infer_format_and_partition(sys_uri, "infrasys_sqlite" if sys_uri.endswith((".sqlite", ".db")) else None)
            size_b, sha = _file_size_and_hash(sys_uri, compute_sha256=compute_sha256)
            aid = f"sys::{sys_id}::{role}"
            source_artifact_ids.append(aid)
            artifacts_by_role[role] = {
                "artifact_id": aid,
                "owner_type": "system",
                "owner_id": sys_id,
                "role": role,
                "format": fmt,
                "partition_scheme": None,
                "sha256": sha,
                "size_bytes": size_b,
                "row_count": None,
                "derived_from": [],
                "locations": [
                    {
                        "location_id": loc_id,
                        "rel_path": rel_path,
                        "state": "present",
                        "cached_partitions": None,
                        "last_verified_at": now_iso,
                    }
                ],
            }

        # 2. Semantic DuckDB table artifacts (table:buses, table:generators, ..., table:line_flow)
        for tname, tpath in (entry.get("tables") or {}).items():
            safe_t = sanitize_identifier(tname)
            role = f"table:{safe_t}"
            is_stage0 = safe_t in STAGE0_TABLES and entry.get("stage") == "system"
            owner_type = "system" if is_stage0 else "scenario"
            owner_id = sys_id if is_stage0 else scen_id
            aid = f"{owner_type}::{owner_id}::{role}"
            loc_id, rel_path = self._relativize_path(tpath, preferred_location_id)
            fmt, part_scheme = _infer_format_and_partition(tpath)
            size_b, sha = _file_size_and_hash(tpath, compute_sha256=compute_sha256)
            artifacts_by_role[role] = {
                "artifact_id": aid,
                "owner_type": owner_type,
                "owner_id": owner_id,
                "role": role,
                "format": fmt,
                "partition_scheme": part_scheme,
                "sha256": sha,
                "size_bytes": size_b,
                "row_count": None,
                "derived_from": list(source_artifact_ids),
                "locations": [
                    {
                        "location_id": loc_id,
                        "rel_path": rel_path,
                        "state": "present",
                        "cached_partitions": None,
                        "last_verified_at": now_iso,
                    }
                ],
            }

        # 3. Caller-supplied explicit artifacts (raw:sienna_h5, raw:plexos_zip, meta:torc_yaml, etc.)
        for raw_art in extra_artifacts or []:
            role = str(raw_art.get("role") or "").strip()
            if not role:
                continue
            owner_type = str(raw_art.get("owner_type") or "scenario")
            owner_id = str(raw_art.get("owner_id") or (sys_id if owner_type == "system" else scen_id))
            aid = str(raw_art.get("artifact_id") or f"{owner_type}::{owner_id}::{role}")
            locs = []
            if raw_art.get("locations"):
                locs = list(raw_art["locations"])
            elif raw_art.get("path"):
                loc_id, rel_path = self._relativize_path(
                    str(raw_art["path"]),
                    raw_art.get("location_id") or preferred_location_id,
                )
                locs = [
                    {
                        "location_id": loc_id,
                        "rel_path": rel_path,
                        "state": str(raw_art.get("state") or "present"),
                        "cached_partitions": raw_art.get("cached_partitions"),
                        "last_verified_at": now_iso,
                    }
                ]
            fmt, part_scheme = _infer_format_and_partition(
                str(raw_art.get("path") or (locs[0]["rel_path"] if locs else "")),
                raw_art.get("format"),
            )
            artifacts_by_role[role] = {
                "artifact_id": aid,
                "owner_type": owner_type,
                "owner_id": owner_id,
                "role": role,
                "format": fmt,
                "partition_scheme": raw_art.get("partition_scheme") or part_scheme,
                "sha256": raw_art.get("sha256"),
                "size_bytes": raw_art.get("size_bytes"),
                "row_count": raw_art.get("row_count"),
                "derived_from": list(raw_art.get("derived_from") or []),
                "locations": locs,
            }

        return list(artifacts_by_role.values())

    def list_artifacts(
        self,
        *,
        project: str | None = None,
        scenario: str | None = None,
        role: str | None = None,
    ) -> list[dict[str, Any]]:
        """List all catalog artifacts with live resolution status on the active backend host."""
        out: list[dict[str, Any]] = []
        for entry in self.list_scenarios(project=project):
            if scenario and entry.get("scenario") != scenario:
                continue
            arts = entry.get("artifacts") or self._build_entry_artifacts(entry)
            for art in arts:
                if role and art.get("role") != role:
                    continue
                out.append(
                    {
                        **art,
                        "project": entry["project"],
                        "system_id": entry["system_id"],
                        "scenario": entry["scenario"],
                        "resolution": self.resolve_artifact_for_host(art),
                    }
                )
        return out

    def register_scenario(
        self,
        *,
        project: str,
        system_id: str,
        scenario: str,
        tables: dict[str, str] | None = None,
        source_dir: str | Path | None = None,
        system_dir: str | Path | None = None,
        system_display_name: str | None = None,
        scenario_display_name: str | None = None,
        stage: str | None = None,
        domain: str = "bulk",
        series_kind: str = "simulation",
        approach: str | None = None,
        quantile: str = "deterministic",
        producer: str = "custom",
        source_format: str = "geoparquet",
        system_uri: str | None = None,
        location_id: str | None = None,
        weather_year: int | None = None,
        planning_year: int | None = None,
        torc_run_id: str | None = None,
        extra_artifacts: list[dict[str, Any]] | None = None,
        load_sign: int = 1,
        storage_in_generation: bool = True,
        timezone_name: str = "UTC",
        resolution_seconds: int | None = None,
        start_ts: str | None = None,
        end_ts: str | None = None,
        parent_scenario: str | None = None,
        lineage: dict[str, Any] | None = None,
        conn: duckdb.DuckDBPyConnection | None = None,
        duckdb_lock: threading.RLock | None = None,
    ) -> dict[str, Any]:
        """Register or update a Bulk scenario (with portable artifact locations) and mount DuckDB views."""
        if not project or not scenario:
            raise ValueError("project and scenario are required")
        if not system_id:
            system_id = sanitize_identifier(project)

        resolved_tables: dict[str, str] = {}
        if system_uri and source_format == "infrasys":
            proj_dir = self.catalog_dir / "infrasys_projections" / sanitize_identifier(system_id)
            if Path(system_uri).exists():
                resolved_tables.update(project_infrasys_db(system_uri, proj_dir))

        if source_dir or system_dir:
            resolved_tables.update(discover_semantic_tables(source_dir or "", system_dir=system_dir))

        for k, v in (tables or {}).items():
            if not v:
                continue
            v_str = str(v)
            if v_str.startswith(("s3://", "http://", "https://")) or "*" in v_str:
                resolved_tables[str(k)] = v_str
            elif location_id and not v_str.startswith("/"):
                resolved_uri = self.resolve_replica_uri(location_id, v_str)
                resolved_tables[str(k)] = resolved_uri or v_str
            else:
                resolved_tables[str(k)] = str(Path(v_str).expanduser().resolve())

        effective_stage = stage or infer_stage(resolved_tables)
        schema_name = bulk_schema_name(project, scenario)

        if not start_ts or not end_ts or resolution_seconds is None:
            probed = self._probe_time_bounds(resolved_tables)
            start_ts = start_ts or probed.get("start_ts")
            end_ts = end_ts or probed.get("end_ts")
            if resolution_seconds is None:
                resolution_seconds = probed.get("resolution_seconds")

        entry: dict[str, Any] = {
            "project": project,
            "system_id": system_id,
            "system_display_name": system_display_name or system_id,
            "scenario": scenario,
            "scenario_display_name": scenario_display_name or scenario,
            "schema_name": schema_name,
            "domain": str(domain or "bulk").strip().lower(),
            "stage": effective_stage,
            "producer": producer,
            "source_format": source_format,
            "series_kind": str(series_kind or "simulation").strip().lower(),
            "approach": str(approach or ""),
            "quantile": str(quantile or "deterministic").strip().lower(),
            "system_uri": str(system_uri or ""),
            "weather_year": int(weather_year) if weather_year is not None else None,
            "planning_year": int(planning_year) if planning_year is not None else None,
            "torc_run_id": str(torc_run_id or ""),
            "load_sign": int(load_sign) if int(load_sign) in (-1, 1) else 1,
            "storage_in_generation": bool(storage_in_generation),
            "timezone": timezone_name or "UTC",
            "resolution_seconds": resolution_seconds,
            "start_ts": start_ts,
            "end_ts": end_ts,
            "parent_scenario": parent_scenario or "",
            "lineage_json": json.dumps(lineage or {}, sort_keys=True),
            "tables": resolved_tables,
            "registered_at": datetime.now(timezone.utc).isoformat(),
        }

        with self._lock:
            entry["artifacts"] = self._build_entry_artifacts(
                entry,
                preferred_location_id=location_id,
                extra_artifacts=extra_artifacts,
            )
            self._entries[self._key(project, scenario)] = entry
            self._save()

        if conn is not None:
            self.mount_duckdb(conn, duckdb_lock)

        logger.info(
            "Registered bulk scenario %s/%s (schema=%s, stage=%s, artifacts=%d)",
            project,
            scenario,
            schema_name,
            effective_stage,
            len(entry["artifacts"]),
        )
        return entry

    def unregister_scenario(
        self,
        project: str,
        scenario: str,
        *,
        conn: duckdb.DuckDBPyConnection | None = None,
        duckdb_lock: threading.RLock | None = None,
    ) -> bool:
        with self._lock:
            removed = self._entries.pop(self._key(project, scenario), None)
            if removed is None:
                return False
            self._save()
        if conn is not None:
            schema = removed.get("schema_name")
            lock = duckdb_lock or self._lock
            with lock:
                if schema:
                    try:
                        conn.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
                    except Exception:
                        pass
            self.mount_duckdb(conn, duckdb_lock)
        return True

    @staticmethod
    def _probe_time_bounds(tables: dict[str, str]) -> dict[str, Any]:
        for candidate in ("generation", "availability", "load", "line_flow"):
            path = tables.get(candidate)
            if not path or path.startswith(("s3://", "http://", "https://")):
                continue
            if "*" not in path and not Path(path).exists():
                continue
            try:
                tmp = duckdb.connect(":memory:")
                try:
                    expr = _read_parquet_expr(path)
                    cols = [r[0] for r in tmp.execute(f"DESCRIBE SELECT * FROM {expr}").fetchall()]
                    if "timestamp" not in cols:
                        continue
                    row = tmp.execute(
                        f"SELECT MIN(timestamp), MAX(timestamp) FROM {expr}"
                    ).fetchone()
                    if not row or row[0] is None:
                        continue
                    ts_sample = tmp.execute(
                        f"SELECT DISTINCT timestamp FROM {expr} ORDER BY timestamp LIMIT 2"
                    ).fetchall()
                    res_sec = None
                    if len(ts_sample) == 2 and ts_sample[0][0] and ts_sample[1][0]:
                        delta = ts_sample[1][0] - ts_sample[0][0]
                        res_sec = int(delta.total_seconds())
                    return {
                        "start_ts": row[0].isoformat() if hasattr(row[0], "isoformat") else str(row[0]),
                        "end_ts": row[1].isoformat() if hasattr(row[1], "isoformat") else str(row[1]),
                        "resolution_seconds": res_sec,
                    }
                finally:
                    tmp.close()
            except Exception:
                continue
        return {}

    def mount_duckdb(
        self,
        conn: duckdb.DuckDBPyConnection,
        duckdb_lock: threading.RLock | None = None,
    ) -> list[dict[str, Any]]:
        """Mount ``gs_catalog.*`` (4-table model), ``gs_bulk.scenarios``, and
        all locally/S3-readable ``bulk_<proj>__<scen>`` views onto ``conn``."""
        with self._lock:
            entries = list(self._entries.values())
            roots = list(self._storage_roots.values())

        lock = duckdb_lock or self._lock
        mounted_tables: list[dict[str, Any]] = []
        with lock:
            # 1. Create gs_catalog.* schema & tables
            conn.execute(f'CREATE SCHEMA IF NOT EXISTS "{META_SCHEMA}"')
            conn.execute(
                f"""
                CREATE OR REPLACE TABLE {META_SCHEMA}.storage_roots (
                    location_id VARCHAR,
                    kind VARCHAR,
                    host VARCHAR,
                    root_uri VARCHAR,
                    slurm_account VARCHAR,
                    access_mode VARCHAR,
                    source_file VARCHAR
                )
                """
            )
            for r in roots:
                conn.execute(
                    f"INSERT INTO {META_SCHEMA}.storage_roots VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [
                        r["location_id"],
                        r["kind"],
                        r["host"],
                        r["root_uri"],
                        r.get("slurm_account"),
                        r.get("access_mode") or "rw",
                        r.get("source_file") or "",
                    ],
                )

            conn.execute(
                f"""
                CREATE OR REPLACE TABLE {META_SCHEMA}.systems (
                    system_id VARCHAR,
                    project_id VARCHAR,
                    domain VARCHAR,
                    display_name VARCHAR,
                    base_scenario_id VARCHAR,
                    qa_status VARCHAR,
                    summary_json VARCHAR
                )
                """
            )
            conn.execute(
                f"""
                CREATE OR REPLACE TABLE {META_SCHEMA}.scenarios (
                    scenario_id VARCHAR,
                    project_id VARCHAR,
                    system_id VARCHAR,
                    domain VARCHAR,
                    scenario VARCHAR,
                    display_name VARCHAR,
                    schema_name VARCHAR,
                    stage VARCHAR,
                    producer VARCHAR,
                    source_format VARCHAR,
                    series_kind VARCHAR,
                    approach VARCHAR,
                    quantile VARCHAR,
                    weather_year INTEGER,
                    planning_year INTEGER,
                    load_sign INTEGER,
                    storage_in_generation BOOLEAN,
                    timezone VARCHAR,
                    resolution_seconds INTEGER,
                    start_ts TIMESTAMP,
                    end_ts TIMESTAMP,
                    parent_scenario VARCHAR,
                    torc_run_id VARCHAR,
                    lineage_json VARCHAR,
                    registered_at VARCHAR
                )
                """
            )
            conn.execute(
                f"""
                CREATE OR REPLACE TABLE {META_SCHEMA}.artifacts (
                    artifact_id VARCHAR,
                    owner_type VARCHAR,
                    owner_id VARCHAR,
                    role VARCHAR,
                    format VARCHAR,
                    partition_scheme VARCHAR,
                    sha256 VARCHAR,
                    size_bytes BIGINT,
                    row_count BIGINT,
                    derived_from_json VARCHAR
                )
                """
            )
            conn.execute(
                f"""
                CREATE OR REPLACE TABLE {META_SCHEMA}.artifact_locations (
                    artifact_id VARCHAR,
                    location_id VARCHAR,
                    rel_path VARCHAR,
                    state VARCHAR,
                    cached_partitions_json VARCHAR,
                    last_verified_at VARCHAR
                )
                """
            )

            # 2. Backward-compatible gs_bulk.scenarios table (read by GAT)
            conn.execute(f'CREATE SCHEMA IF NOT EXISTS "{CATALOG_SCHEMA}"')
            conn.execute(
                f"""
                CREATE OR REPLACE TABLE {CATALOG_TABLE} (
                    project VARCHAR,
                    system_id VARCHAR,
                    system_display_name VARCHAR,
                    scenario VARCHAR,
                    scenario_display_name VARCHAR,
                    schema_name VARCHAR,
                    stage VARCHAR,
                    producer VARCHAR,
                    source_format VARCHAR,
                    system_uri VARCHAR,
                    load_sign INTEGER,
                    storage_in_generation BOOLEAN,
                    timezone VARCHAR,
                    resolution_seconds INTEGER,
                    start_ts TIMESTAMP,
                    end_ts TIMESTAMP,
                    parent_scenario VARCHAR,
                    lineage_json VARCHAR,
                    tables_json VARCHAR,
                    registered_at VARCHAR
                )
                """
            )

            seen_systems: dict[tuple[str, str], dict[str, Any]] = {}
            seen_artifact_ids: set[str] = set()

            for e in entries:
                proj = e["project"]
                sys_id = e["system_id"]
                scen = e["scenario"]
                scen_id = self._key(proj, scen)
                schema = e["schema_name"]

                if (proj, sys_id) not in seen_systems:
                    seen_systems[(proj, sys_id)] = {
                        "system_id": sys_id,
                        "project_id": proj,
                        "domain": e.get("domain") or "bulk",
                        "display_name": e.get("system_display_name") or sys_id,
                        "base_scenario_id": scen if e.get("stage") == "system" else "",
                        "qa_status": "verified",
                        "summary_json": json.dumps({"source_format": e.get("source_format") or "geoparquet"}),
                    }
                elif e.get("stage") == "system" and not seen_systems[(proj, sys_id)]["base_scenario_id"]:
                    seen_systems[(proj, sys_id)]["base_scenario_id"] = scen

                conn.execute(f'CREATE SCHEMA IF NOT EXISTS "{schema}"')
                artifacts = e.get("artifacts") or self._build_entry_artifacts(e)
                valid_tables: dict[str, str] = {}

                for art in artifacts:
                    aid = art["artifact_id"]
                    if aid not in seen_artifact_ids:
                        seen_artifact_ids.add(aid)
                        conn.execute(
                            f"INSERT INTO {META_SCHEMA}.artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            [
                                aid,
                                art.get("owner_type") or "scenario",
                                art.get("owner_id") or scen_id,
                                art["role"],
                                art.get("format") or "parquet",
                                art.get("partition_scheme"),
                                art.get("sha256"),
                                art.get("size_bytes"),
                                art.get("row_count"),
                                json.dumps(art.get("derived_from") or []),
                            ],
                        )
                        for loc in art.get("locations") or []:
                            conn.execute(
                                f"INSERT INTO {META_SCHEMA}.artifact_locations VALUES (?, ?, ?, ?, ?, ?)",
                                [
                                    aid,
                                    loc["location_id"],
                                    loc.get("rel_path") or "",
                                    loc.get("state") or "present",
                                    json.dumps(loc.get("cached_partitions")) if loc.get("cached_partitions") is not None else None,
                                    loc.get("last_verified_at") or "",
                                ],
                            )

                    # Mount DuckDB view for every table:* artifact readable on this host (or S3)
                    role = str(art.get("role") or "")
                    if not role.startswith("table:"):
                        continue
                    safe_t = sanitize_identifier(role.removeprefix("table:"))
                    resolved = self.resolve_artifact_for_host(art)
                    uri = resolved.get("uri")
                    if not uri:
                        logger.info(
                            "Table %s.%s is %s on host '%s' (available_at=%s)",
                            schema,
                            safe_t,
                            resolved.get("status"),
                            self.host_id,
                            resolved.get("available_at"),
                        )
                        continue
                    try:
                        expr = _read_parquet_expr(uri, art.get("partition_scheme"))
                        conn.execute(
                            f'CREATE OR REPLACE VIEW "{schema}"."{safe_t}" AS SELECT * FROM {expr}'
                        )
                        valid_tables[safe_t] = uri
                        mounted_tables.append(
                            {
                                "table_name": f"{schema}.{safe_t}",
                                "project": proj,
                                "scenario": scen,
                                "location_id": resolved.get("location_id"),
                                "description": f"[{proj}/{scen}] Semantic bulk table '{safe_t}' (lossless)",
                            }
                        )
                    except Exception as exc:
                        logger.warning("Failed to mount view %s.%s: %s", schema, safe_t, exc)

                effective_stage = e.get("stage") or infer_stage(valid_tables)
                conn.execute(
                    f"""
                    INSERT INTO {META_SCHEMA}.scenarios VALUES (
                        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                    )
                    """,
                    [
                        scen_id,
                        proj,
                        sys_id,
                        e.get("domain") or "bulk",
                        scen,
                        e.get("scenario_display_name") or scen,
                        schema,
                        effective_stage,
                        e.get("producer") or "custom",
                        e.get("source_format") or "geoparquet",
                        e.get("series_kind") or "simulation",
                        e.get("approach") or "",
                        e.get("quantile") or "deterministic",
                        e.get("weather_year"),
                        e.get("planning_year"),
                        int(e.get("load_sign", 1)),
                        bool(e.get("storage_in_generation", True)),
                        e.get("timezone") or "UTC",
                        e.get("resolution_seconds"),
                        e.get("start_ts"),
                        e.get("end_ts"),
                        e.get("parent_scenario") or "",
                        e.get("torc_run_id") or "",
                        e.get("lineage_json") or "{}",
                        e.get("registered_at") or "",
                    ],
                )
                conn.execute(
                    f"""
                    INSERT INTO {CATALOG_TABLE} VALUES (
                        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                    )
                    """,
                    [
                        proj,
                        sys_id,
                        e.get("system_display_name") or sys_id,
                        scen,
                        e.get("scenario_display_name") or scen,
                        schema,
                        effective_stage,
                        e.get("producer") or "custom",
                        e.get("source_format") or "geoparquet",
                        e.get("system_uri") or "",
                        int(e.get("load_sign", 1)),
                        bool(e.get("storage_in_generation", True)),
                        e.get("timezone") or "UTC",
                        e.get("resolution_seconds"),
                        e.get("start_ts"),
                        e.get("end_ts"),
                        e.get("parent_scenario") or "",
                        e.get("lineage_json") or "{}",
                        json.dumps(sorted(valid_tables.keys())),
                        e.get("registered_at") or "",
                    ],
                )

            for sys_row in seen_systems.values():
                conn.execute(
                    f"INSERT INTO {META_SCHEMA}.systems VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [
                        sys_row["system_id"],
                        sys_row["project_id"],
                        sys_row["domain"],
                        sys_row["display_name"],
                        sys_row["base_scenario_id"],
                        sys_row["qa_status"],
                        sys_row["summary_json"],
                    ],
                )
        return mounted_tables


def _cli() -> int:
    parser = argparse.ArgumentParser(
        prog="python -m lib.bulk_catalog",
        description="Register or list Semantic Bulk DuckDB Contract (v1) scenarios & artifacts.",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    reg = sub.add_parser("register", help="Register a bulk scenario into gs_catalog & gs_bulk")
    reg.add_argument("--data-dir", required=True)
    reg.add_argument("--project", required=True)
    reg.add_argument("--system-id", required=True)
    reg.add_argument("--system-display-name", default=None)
    reg.add_argument("--scenario", required=True)
    reg.add_argument("--scenario-display-name", default=None)
    reg.add_argument("--source-dir", default=None)
    reg.add_argument("--system-dir", default=None)
    reg.add_argument("--stage", default=None, choices=["system", "prep", "solved"])
    reg.add_argument("--domain", default="bulk", choices=["bulk", "distribution"])
    reg.add_argument("--series-kind", default="simulation", choices=["simulation", "historical", "forecast", "backtest"])
    reg.add_argument("--approach", default=None)
    reg.add_argument("--quantile", default="deterministic", choices=["deterministic", "p10", "p50", "p90"])
    reg.add_argument("--producer", default="r2x")
    reg.add_argument("--source-format", default="geoparquet")
    reg.add_argument("--system-uri", default="")
    reg.add_argument("--location-id", default=None, help="Logical storage_root ID (e.g. gila_cats_alloc)")
    reg.add_argument("--weather-year", type=int, default=None)
    reg.add_argument("--planning-year", type=int, default=None)
    reg.add_argument("--torc-run-id", default="")
    reg.add_argument("--load-sign", type=int, default=1, choices=[-1, 1])
    reg.add_argument("--storage-in-generation", action="store_true", default=True)
    reg.add_argument("--timezone", default="UTC")
    reg.add_argument("--parent-scenario", default="")
    reg.add_argument("--table", action="append", default=[], help="Explicit table NAME=PATH (repeatable)")

    ls = sub.add_parser("list", help="List registered bulk scenarios")
    ls.add_argument("--data-dir", required=True)
    ls.add_argument("--project", default=None)

    locs = sub.add_parser("locations", help="List merged storage_roots")
    locs.add_argument("--data-dir", required=True)

    args = parser.parse_args()
    mgr = BulkCatalogManager(args.data_dir)

    if args.cmd == "list":
        print(json.dumps(mgr.list_scenarios(project=args.project), indent=2))
        return 0
    if args.cmd == "locations":
        print(json.dumps({"host_id": mgr.host_id, "storage_roots": mgr.list_storage_roots()}, indent=2))
        return 0

    explicit_tables: dict[str, str] = {}
    for item in args.table:
        if "=" in item:
            k, v = item.split("=", 1)
            explicit_tables[k.strip()] = v.strip()

    entry = mgr.register_scenario(
        project=args.project,
        system_id=args.system_id,
        system_display_name=args.system_display_name,
        scenario=args.scenario,
        scenario_display_name=args.scenario_display_name,
        tables=explicit_tables,
        source_dir=args.source_dir,
        system_dir=args.system_dir,
        stage=args.stage,
        domain=args.domain,
        series_kind=args.series_kind,
        approach=args.approach,
        quantile=args.quantile,
        producer=args.producer,
        source_format=args.source_format,
        system_uri=args.system_uri,
        location_id=args.location_id,
        weather_year=args.weather_year,
        planning_year=args.planning_year,
        torc_run_id=args.torc_run_id,
        load_sign=args.load_sign,
        storage_in_generation=args.storage_in_generation,
        timezone_name=args.timezone,
        parent_scenario=args.parent_scenario,
    )
    print(json.dumps(entry, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli())
