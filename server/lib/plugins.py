"""Unified plugin catalog & installer for GridSight.

Handles both:
  1. Managed binary/runtime plugins (e.g. ``torc`` — downloaded on demand from
     GitHub Releases into ``$DATA_DIR/tools/``), and
  2. Python extension packages (NLR catalog extensions such as ``gat`` or
     ``nlr-flf``, plus arbitrary 3rd-party PyPI/git/wheel/zip specs installed
     into the server's Python environment via ``uv pip install``).

Catalog entries can be extended by users or sites via
``$DATA_DIR/plugins_catalog.json`` (list of plugin dicts).
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any

logger = logging.getLogger("gridsight.plugins")

# Curated catalog of first-party / NLR plugins. 3rd-party plugins can be added
# via $DATA_DIR/plugins_catalog.json or installed directly by pip/git/wheel spec.
BUILTIN_CATALOG: list[dict[str, Any]] = [
    {
        "name": "torc",
        "display_name": "Torc Workflow Orchestrator",
        "kind": "binary",
        "description": (
            "NLR workflow & HPC orchestrator (local laptop execution and Slurm "
            "node packing on HPC clusters such as GILA / Kestrel)."
        ),
        "homepage": "https://github.com/NatLabRockies/torc",
        "install_spec": "torc",
        "requires_restart": False,
        "tags": ["compute", "workflows", "hpc", "nlr"],
    },
    {
        "name": "gat",
        "display_name": "Grid Analysis Toolkit (Sienna / PLEXOS)",
        "kind": "extension",
        "description": (
            "NLR GridAnalysisToolkit extension for loading and visualizing "
            "Sienna (PowerSimulations.jl) and PLEXOS transmission results."
        ),
        "homepage": "https://github.com/NatLabRockies/GridAnalysisToolkit",
        "install_spec": (
            "gridsight-gat @ git+https://github.com/NatLabRockies/"
            "GridAnalysisToolkit.git@nlr-gat-v0.1.4#subdirectory=gridsight-ext"
        ),
        "requires_restart": True,
        "tags": ["transmission", "sienna", "plexos", "nlr"],
    },
    {
        "name": "nlr-flf",
        "display_name": "Load Forecast (NLR FLF)",
        "kind": "extension",
        "description": (
            "Distribution load forecasting & SMART-DS OpenDSS/GDM feeder "
            "visualization and workflow runner."
        ),
        "homepage": "https://github.nrel.gov/hross2/lane_county_load_forecasting",
        "install_spec": "nlr-flf-gridsight",
        "requires_restart": True,
        "tags": ["distribution", "load-forecast", "gdm", "opendss", "nlr"],
    },
    {
        "name": "seds",
        "display_name": "SEDS Historical (EIA)",
        "kind": "extension",
        "description": "Bundled first-party extension for EIA State Energy Data System.",
        "homepage": "https://github.com/NatLabRockies/GridSight",
        "install_spec": "gridsight-seds",
        "requires_restart": True,
        "tags": ["energy-data", "bundled"],
    },
]


def _uv_binary() -> str | None:
    env = os.environ.get("GRIDSIGHT_UV")
    if env and Path(env).exists():
        return env
    here = Path(__file__).resolve()
    for cand in (
        here.parents[3] / "binaries" / "uv",
        here.parents[3] / "binaries" / "uv.exe",
    ):
        if cand.exists():
            return str(cand)
    return shutil.which("uv")


def _load_extra_catalog(data_dir: str | Path) -> list[dict[str, Any]]:
    path = Path(data_dir) / "plugins_catalog.json"
    if not path.is_file():
        return []
    try:
        parsed = json.loads(path.read_text("utf-8"))
        if isinstance(parsed, list):
            return [e for e in parsed if isinstance(e, dict) and e.get("name")]
        if isinstance(parsed, dict) and isinstance(parsed.get("plugins"), list):
            return [e for e in parsed["plugins"] if isinstance(e, dict) and e.get("name")]
    except Exception:
        logger.warning("Failed to read %s", path, exc_info=True)
    return []


def list_available_plugins(app_state: Any, *, kind: str | None = None) -> list[dict[str, Any]]:
    """Return the unified catalog of available and currently installed plugins."""
    registry = getattr(app_state, "extension_registry", None)
    torc_mgr = getattr(app_state, "torc_manager", None)
    data_dir = torc_mgr.data_dir if torc_mgr is not None else Path(os.environ.get("DATA_DIR", "./data"))

    # Merge built-in catalog with optional site/user plugins_catalog.json
    by_name: dict[str, dict[str, Any]] = {}
    for entry in [*BUILTIN_CATALOG, *_load_extra_catalog(data_dir)]:
        by_name[entry["name"]] = dict(entry)

    # Enrich installed status for managed binary plugins
    if "torc" in by_name:
        torc_bins = torc_mgr.find_binaries() if torc_mgr is not None else {"installed": False}
        by_name["torc"]["installed"] = bool(torc_bins.get("installed"))
        by_name["torc"]["version"] = torc_bins.get("version")
        by_name["torc"]["source"] = torc_bins.get("source", "none")

    # Enrich installed status for Python extensions (including any 3rd-party installed ones)
    installed_exts = {}
    if registry is not None:
        for manifest in registry.list_manifests():
            installed_exts[manifest.name] = manifest

    for name, entry in by_name.items():
        if entry.get("kind") == "extension":
            m = installed_exts.get(name)
            entry["installed"] = m is not None
            entry["version"] = m.version if m is not None else None
            if m is not None:
                entry["capabilities"] = [c.value for c in m.capabilities]
        else:
            entry.setdefault("installed", False)
            entry.setdefault("version", None)

    for ext_name, m in installed_exts.items():
        if ext_name not in by_name:
            by_name[ext_name] = {
                "name": m.name,
                "display_name": m.display_name,
                "kind": "extension",
                "description": m.description,
                "homepage": None,
                "install_spec": m.name,
                "requires_restart": True,
                "installed": True,
                "version": m.version,
                "capabilities": [c.value for c in m.capabilities],
                "tags": ["installed"],
            }

    items = list(by_name.values())
    if kind:
        k = kind.strip().lower()
        items = [i for i in items if i.get("kind") == k]
    return items


def install_plugin(
    app_state: Any,
    plugin: str,
    *,
    version: str = "latest",
    archive_path: str | None = None,
    download_url: str | None = None,
) -> dict[str, Any]:
    """Install any plugin by catalog name (e.g. ``'torc'``, ``'gat'``) or raw
    pip/git/wheel/zip spec (for 3rd-party Python extensions)."""
    target = (plugin or "").strip()
    if not target:
        raise ValueError("Plugin name or install spec is required")

    catalog = {p["name"]: p for p in list_available_plugins(app_state)}
    entry = catalog.get(target.lower()) or catalog.get(target)

    # 1. Managed binary plugin: torc
    if (entry and entry.get("name") == "torc") or target.lower() == "torc":
        torc_mgr = getattr(app_state, "torc_manager", None)
        if torc_mgr is None:
            raise RuntimeError("TorcManager is not initialized")
        st = torc_mgr.install_torc(
            version=version,
            archive_path=archive_path,
            download_url=download_url,
        )
        return {
            "ok": bool(st.get("installed")),
            "plugin": "torc",
            "kind": "binary",
            "installed": bool(st.get("installed")),
            "version": st.get("version"),
            "source": st.get("source"),
            "requires_restart": False,
            "status": st,
        }

    # 2. Python extension (catalog entry or arbitrary 3rd-party spec)
    spec = (entry.get("install_spec") if entry else None) or target
    if version and version != "latest" and entry and "git+" not in spec and "==" not in spec:
        spec = f"{spec}=={version}"

    uv = _uv_binary()
    if not uv:
        return {
            "ok": False,
            "plugin": target,
            "kind": "extension",
            "error": "uv not found; set GRIDSIGHT_UV or install uv",
        }

    args: list[str] = []
    tmp_dir: str | None = None
    try:
        if spec.lower().endswith(".zip") and Path(spec).is_file():
            tmp_dir = tempfile.mkdtemp(prefix="gridsight-plugin-")
            with zipfile.ZipFile(spec) as zf:
                for member in zf.namelist():
                    if member.lower().endswith(".whl"):
                        args.append(zf.extract(member, tmp_dir))
            if not args:
                return {
                    "ok": False,
                    "plugin": target,
                    "kind": "extension",
                    "error": f"No wheels found in {spec}",
                }
        else:
            args = [part.strip() for part in spec.split(" ; ") if part.strip()]

        proc = subprocess.run(
            [uv, "pip", "install", "--python", sys.executable, *args],
            capture_output=True,
            text=True,
            check=False,
        )
        return {
            "ok": proc.returncode == 0,
            "plugin": entry["name"] if entry else target,
            "kind": "extension",
            "installed_specs": args,
            "requires_restart": True,
            "stdout": proc.stdout[-3000:],
            "stderr": proc.stderr[-3000:],
            "next": "Restart the GridSight backend to load the newly installed extension.",
        }
    finally:
        if tmp_dir:
            shutil.rmtree(tmp_dir, ignore_errors=True)
