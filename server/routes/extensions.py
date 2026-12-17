"""Extension routes: list, preferences, data passthrough, uploads, query,
category maps, input/data controls, charts, shaders, icons, scenarios."""
from __future__ import annotations

import asyncio
import io
import logging
import os
import shutil
import tempfile
import threading as _threading
import time as _time
import uuid as _uuid
from dataclasses import asdict
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from sqlalchemy.orm import Session

import db
from gridsight.extensions import Capability
from lib.auth import require_api_key
from lib.extensions.duckdb_engine import DuckDBEngine
from lib.extensions.registry import ExtensionRegistry
from lib.extensions.storage_adapter import ExtensionStorageAdapter
from lib.internal import seed_metadata_descriptions, sync_extension_data
from lib.lineage import LineageManager
from lib.responses import make_response
from lib.streaming_multipart import stream_multipart_to_dir
from lib.sync import sync_manager
from models.orm import (
    CategoryMap, Dataset, GeometryFile, Layer, LayerDataset, LayerStyleMapping,
    Project, Scenario, User, UserExtensionPref,
)

logger = logging.getLogger("gridsight")
router = APIRouter()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _get_or_create_default_user(session) -> int:
    return db.get_or_create_default_user(session)


def _resolve_icon(registry: ExtensionRegistry, m) -> str | None:
    if m.icon:
        return m.icon
    ext = registry.get(m.name)
    if ext is None:
        return None
    try:
        if ext.get_icon_bytes() is not None:
            base = os.environ.get("GRIDSIGHT_API_BASE", "")
            return f"{base}/api/extensions/{m.name}/icon"
    except Exception:
        pass
    return None


# ---------------------------------------------------------------------------
# Upload-job tracking
# ---------------------------------------------------------------------------

_upload_jobs: dict[str, dict] = {}
_upload_jobs_lock = _threading.Lock()
_UPLOAD_JOB_TTL_SEC = 60 * 60


def _purge_old_upload_jobs():
    cutoff = _time.time() - _UPLOAD_JOB_TTL_SEC
    with _upload_jobs_lock:
        stale = [
            jid for jid, j in _upload_jobs.items()
            if j.get("finished_at") and j["finished_at"] < cutoff
        ]
        for jid in stale:
            _upload_jobs.pop(jid, None)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.get("/api/extensions")
async def listExtensions(request: Request, session: Session = Depends(db.get_db_session), _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    manifests = registry.list_manifests()

    user_id = _get_or_create_default_user(session)
    prefs = {
        p.extension_name: p.state
        for p in session.query(UserExtensionPref).filter(
            UserExtensionPref.user_id == user_id
        ).all()
    }

    result = []
    for m in manifests:
        ext = registry.get(m.name)
        projects = [p.name for p in ext.list_projects()] if ext else []
        state = prefs.get(m.name, "enabled")
        if state == "hidden":
            continue
        ui_panels = []
        if ext and Capability.UI_PANELS in m.capabilities:
            try:
                ui_panels = [asdict(p) for p in ext.list_ui_panels()]
            except Exception:
                logger.warning("list_ui_panels failed for %s", m.name)
        result.append({
            "name": m.name,
            "display_name": m.display_name,
            "version": m.version,
            "description": m.description,
            "capabilities": [c.value for c in m.capabilities],
            "icon": _resolve_icon(registry, m),
            "projects": projects,
            "state": state,
            "domain": getattr(m, "domain", None),
            "contributes_to_domain": getattr(m, "contributes_to_domain", None),
            "scope": getattr(m, "scope", "project") or "project",
            "ui_panels": ui_panels,
            "chart_theme": _resolve_chart_theme(ext, m),
        })
    return make_response(result)


@router.get("/api/extensions/domains")
async def listExtensionDomains(request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    return make_response(registry.list_domains())


@router.get("/api/extensions/ui-panels")
async def listAllUiPanels(
    request: Request,
    project: str | None = None,
    scenario: str | None = None,
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    return make_response({"panels": registry.list_ui_panels(project=project, scenario=scenario)})


def _collect_systems(registry: ExtensionRegistry, project: str | None = None) -> list[dict]:
    systems: list[dict] = []
    for m in registry.list_manifests():
        ext = registry.get(m.name)
        if ext is None or not hasattr(ext, "list_systems"):
            continue
        try:
            for sys_obj in ext.list_systems(project=project):
                d = asdict(sys_obj)
                d["extension"] = m.name
                systems.append(d)
        except Exception:
            logger.warning("list_systems failed for %s", m.name)
    return systems


@router.get("/api/systems")
async def listAllSystems(request: Request, _=Depends(require_api_key)):
    """List all loadable QA'd physical Systems across enabled extensions."""
    registry: ExtensionRegistry = request.app.state.extension_registry
    return make_response({"systems": _collect_systems(registry, project=None)})


@router.get("/api/projects/{project}/systems")
async def listProjectSystems(project: str, request: Request, _=Depends(require_api_key)):
    """List physical Systems belonging to a specific project."""
    registry: ExtensionRegistry = request.app.state.extension_registry
    return make_response({"project": project, "systems": _collect_systems(registry, project=project)})


@router.get("/api/extensions/preferences")
async def getExtensionPreferences(request: Request, session: Session = Depends(db.get_db_session), _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    user_id = _get_or_create_default_user(session)
    prefs = {
        p.extension_name: p.state
        for p in session.query(UserExtensionPref).filter(
            UserExtensionPref.user_id == user_id
        ).all()
    }
    result = []
    for m in registry.list_manifests():
        result.append({
            "name": m.name,
            "display_name": m.display_name,
            "icon": _resolve_icon(registry, m),
            "state": prefs.get(m.name, "enabled"),
        })
    return make_response(result)


def refresh_extension_runtime(app_state, ext_name: str) -> dict:
    """Reload one extension's backing data, ORM metadata, and DuckDB views."""
    registry: ExtensionRegistry = app_state.extension_registry
    ext = registry.get(ext_name)
    if ext is None:
        raise KeyError(ext_name)

    if hasattr(ext, "on_refresh"):
        ext.on_refresh()
    elif hasattr(ext, "reload"):
        ext.reload()

    sync_extension_data(registry, extension_name=ext_name)

    manifest = registry.get_manifest(ext_name)
    if manifest and Capability.DUCKDB_TABLES in manifest.capabilities:
        engine: DuckDBEngine = app_state.duckdb_engine
        engine.refresh_extension(ext_name, ext)

    seed_metadata_descriptions(registry, extension_name=ext_name)

    projects = [
        {
            "name": p.name,
            "scenarios": [s.name for s in ext.list_scenarios(p.name)],
        }
        for p in ext.list_projects()
    ]
    return {
        "extension": ext_name,
        "projects": projects,
    }


@router.post("/api/extensions/refresh")
async def refreshAllExtensions(request: Request, _=Depends(require_api_key)):
    """Refresh all registered extensions and broadcast live UI reload."""
    registry: ExtensionRegistry = request.app.state.extension_registry
    refreshed = []
    errors = {}
    for ext_name, _ext in registry.items():
        try:
            refreshed.append(refresh_extension_runtime(request.app.state, ext_name))
        except Exception as e:
            logger.exception("Failed to refresh extension %s", ext_name)
            errors[ext_name] = str(e)
    await sync_manager.inject(
        "mcp",
        {"type": "extensions-changed", "extension": "*", "reason": "refresh"},
    )
    return make_response({"refreshed": refreshed, "errors": errors})


@router.post("/api/extensions/{ext_name}/refresh")
async def refreshExtension(ext_name: str, request: Request, _=Depends(require_api_key)):
    """Refresh one extension's backing data, invalidate stale caches, and notify UIs."""
    try:
        summary = refresh_extension_runtime(request.app.state, ext_name)
    except KeyError:
        raise HTTPException(404, f"Extension {ext_name} not found")
    except Exception as e:
        logger.exception("Failed to refresh extension %s", ext_name)
        raise HTTPException(500, f"Refresh failed for {ext_name}: {e}")
    await sync_manager.inject(
        "mcp",
        {"type": "extensions-changed", "extension": ext_name, "reason": "refresh"},
    )
    return make_response(summary)


@router.patch("/api/extensions/{ext_name}/preference")
async def setExtensionPreference(ext_name: str, body: dict, session: Session = Depends(db.get_db_session), _=Depends(require_api_key)):
    new_state = body.get("state")
    if new_state not in ("enabled", "disabled", "hidden"):
        return make_response("state must be 'enabled', 'disabled', or 'hidden'", status=400)
    try:
        user_id = _get_or_create_default_user(session)
        pref = session.query(UserExtensionPref).filter(
            UserExtensionPref.user_id == user_id,
            UserExtensionPref.extension_name == ext_name,
        ).first()
        if pref:
            pref.state = new_state
        else:
            session.add(UserExtensionPref(
                user_id=user_id, extension_name=ext_name, state=new_state,
            ))
        session.commit()
        db.save_to_disk()
        return make_response({"extension_name": ext_name, "state": new_state})
    except Exception as e:
        session.rollback()
        return make_response(str(e), status=500)


@router.get("/api/extensions/{ext_name}/geometry/{ref}/data")
async def getExtensionGeometryData(ext_name: str, ref: str, request: Request, _=Depends(require_api_key)):
    try:
        adapter: ExtensionStorageAdapter = request.app.state.extension_storage
        data = adapter.get_geometry_bytes(ext_name, ref)
        return Response(content=data, media_type="application/geo+json")
    except ValueError as e:
        raise HTTPException(404, str(e))
    except NotImplementedError:
        raise HTTPException(501, "Extension does not provide this geometry")


@router.get("/api/extensions/{ext_name}/dataset/{ref}/data")
async def getExtensionDatasetData(ext_name: str, ref: str, request: Request, _=Depends(require_api_key)):
    try:
        adapter: ExtensionStorageAdapter = request.app.state.extension_storage
        data = adapter.get_dataset_bytes(ext_name, ref)
        return Response(content=data, media_type="application/octet-stream")
    except ValueError as e:
        raise HTTPException(404, str(e))
    except NotImplementedError:
        raise HTTPException(501, "Extension does not provide this dataset")


@router.get("/api/extensions/{ext_name}/dataset/{ref}/partitions")
async def getExtensionDatasetPartitions(ext_name: str, ref: str, request: Request, _=Depends(require_api_key)):
    try:
        adapter: ExtensionStorageAdapter = request.app.state.extension_storage
        dates = adapter.list_dataset_partitions(ext_name, ref)
        return make_response({"dates": dates})
    except ValueError as e:
        raise HTTPException(404, str(e))


@router.get("/api/extensions/{ext_name}/dataset/{ref}/stream/{date_str}")
async def streamExtensionPartition(ext_name: str, ref: str, date_str: str, request: Request, _=Depends(require_api_key)):
    try:
        adapter: ExtensionStorageAdapter = request.app.state.extension_storage
        parquet_bytes = adapter.get_dataset_partition_bytes(ext_name, ref, date_str)

        try:
            table = pq.read_table(io.BytesIO(parquet_bytes))
        except Exception:
            table = pa.ipc.open_file(io.BytesIO(parquet_bytes)).read_all()
        buf = io.BytesIO()
        writer = pa.ipc.new_stream(buf, table.schema)
        writer.write_table(table)
        writer.close()
        return Response(content=buf.getvalue(), media_type="application/vnd.apache.arrow.stream")
    except ValueError as e:
        raise HTTPException(404, str(e))
    except NotImplementedError:
        raise HTTPException(501, "Extension does not provide this partition")


@router.get("/api/extensions/{ext_name}/graph-topologies")
async def listExtensionGraphTopologies(
    ext_name: str,
    request: Request,
    project: str | None = None,
    scenario: str | None = None,
    _=Depends(require_api_key),
):
    """List graph topologies an extension can serve for a project/scenario.

    Returns descriptors only — the actual nodes/edges payload comes from
    the ``/data`` endpoint below so the catalog stays cheap.
    """
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    try:
        topos = ext.list_graph_topologies(project=project, scenario=scenario)
    except NotImplementedError:
        return make_response({"topologies": []})
    return make_response({"topologies": [asdict(t) for t in (topos or [])]})


@router.get("/api/extensions/{ext_name}/graph-topology/{topology_name}/data")
async def getExtensionGraphTopologyData(
    ext_name: str,
    topology_name: str,
    request: Request,
    project: str | None = None,
    scenario: str | None = None,
    _=Depends(require_api_key),
):
    """Return a fully-laid-out graph topology as JSON.

    If the extension supplies precomputed positions, those flow through
    unchanged. Otherwise the default stratified layout fills in (x, y).
    """
    from lib.graph_layout import apply_default_layout

    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    try:
        topo = ext.get_graph_topology(topology_name, project=project, scenario=scenario)
    except NotImplementedError:
        raise HTTPException(501, "Extension does not provide graph topologies")
    if topo is None:
        raise HTTPException(404, f"Topology {topology_name} not found")

    apply_default_layout(topo)

    return make_response({
        "nodes": [asdict(n) for n in topo.nodes],
        "edges": [asdict(e) for e in topo.edges],
        "strata": [asdict(s) for s in topo.strata],
        "bounds": topo.bounds,
    })


@router.get("/api/extensions/{ext_name}/category-maps/{project}/{scenario}")
async def getExtensionCategoryMaps(ext_name: str, project: str, scenario: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    maps = ext.list_category_maps(project, scenario)
    return make_response([asdict(m) for m in maps])


@router.get("/api/extensions/{ext_name}/category-maps/{ref}/data")
async def getExtensionCategoryMapData(ext_name: str, ref: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    try:
        data = ext.get_category_map_data(ref)
        return Response(content=data, media_type="application/octet-stream")
    except NotImplementedError:
        raise HTTPException(501, "Extension does not provide this category map data")


@router.get("/api/extensions/{ext_name}/input-controls/{project}/{scenario}")
async def getInputControls(ext_name: str, project: str, scenario: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    controls = ext.get_input_controls(project, scenario)
    return make_response([asdict(c) for c in controls])


@router.post("/api/extensions/{ext_name}/input-controls/{project}/{scenario}")
async def setInputControl(ext_name: str, project: str, scenario: str, body: dict, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    result = ext.set_input_control_value(project, scenario, body["control_name"], body["value"])

    try:
        from lib.lineage.manager import TransformKind, CreatorType
        from routes.ai import record_tiered_response_lineage
        lm: LineageManager = request.app.state.lineage_manager
        transform_node = lm.record_transform(
            kind=TransformKind.INPUT_CONTROL,
            content={
                "control_name": body["control_name"],
                "new_value": body["value"],
                "extension_name": ext_name,
                "project": project,
                "scenario": scenario,
                "invalidated_datasets": result.invalidated_datasets if result else [],
            },
            creator_type=CreatorType.USER,
            creator_user_id=lm.get_default_user_id(),
            extension_name=ext_name,
            label=f"Input control: {body['control_name']} = {body['value']}",
        )

        if result and result.tiered_response:
            record_tiered_response_lineage(lm, result.tiered_response, transform_node.id)
    except Exception:
        logger.warning("Failed to record input control lineage", exc_info=True)

    return make_response(asdict(result))


@router.get("/api/extensions/{ext_name}/upload-specs")
async def getExtensionUploadSpecs(ext_name: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    from gridsight.extensions import Capability
    manifest = registry.get_manifest(ext_name)
    if not manifest or Capability.FILE_UPLOAD not in manifest.capabilities:
        return make_response([])
    specs = ext.get_upload_specs()
    return make_response([asdict(s) for s in specs])


@router.post("/api/extensions/{ext_name}/upload/{spec_name}")
async def handleExtensionUpload(ext_name: str, spec_name: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")

    temp_dir = Path(tempfile.mkdtemp(prefix="gridsight_ext_upload_"))

    try:
        upload = await stream_multipart_to_dir(request, temp_dir)
    except Exception as e:
        shutil.rmtree(temp_dir, ignore_errors=True)
        logger.error("Extension upload (intake) failed for %s/%s: %s", ext_name, spec_name, e)
        raise HTTPException(500, f"Upload intake failed: {e}")
    file_paths = upload.file_paths
    form_data = upload.form_data

    _purge_old_upload_jobs()
    job_id = _uuid.uuid4().hex
    with _upload_jobs_lock:
        _upload_jobs[job_id] = {
            "job_id": job_id,
            "ext_name": ext_name,
            "spec_name": spec_name,
            "status": "pending",
            "result": None,
            "error": None,
            "started_at": _time.time(),
            "finished_at": None,
        }

    app_state = request.app.state

    def _run():
        with _upload_jobs_lock:
            _upload_jobs[job_id]["status"] = "running"
        try:
            result = ext.handle_upload(spec_name, file_paths, form_data)
            if result.success:
                sync_extension_data(registry, extension_name=ext_name)
                try:
                    engine: DuckDBEngine = app_state.duckdb_engine
                    engine.refresh_extension(ext_name, ext)
                except Exception as e:
                    logger.warning("Refresh DuckDB views failed for %s: %s", ext_name, e)
            with _upload_jobs_lock:
                j = _upload_jobs[job_id]
                j["status"] = "success" if result.success else "error"
                j["result"] = asdict(result)
                if not result.success:
                    j["error"] = result.error or "Upload failed"
                j["finished_at"] = _time.time()
        except Exception as e:
            logger.error("Extension upload job %s failed for %s/%s: %s",
                         job_id, ext_name, spec_name, e)
            with _upload_jobs_lock:
                j = _upload_jobs[job_id]
                j["status"] = "error"
                j["error"] = str(e)
                j["finished_at"] = _time.time()
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    _threading.Thread(target=_run, name=f"upload-{job_id}", daemon=True).start()
    return make_response({"job_id": job_id, "status": "pending"})


@router.post("/api/extensions/{ext_name}/upload-local/{spec_name}")
async def handleExtensionUploadLocal(ext_name: str, spec_name: str, request: Request, _=Depends(require_api_key)):
    """Desktop short-circuit: same contract as ``/upload/{spec_name}`` but
    accepts file PATHS instead of multipart bytes.

    When the React app runs inside Tauri the user's files are already on
    a disk the sidecar can read; pushing them through a multipart POST
    just to land in a ``tempfile.mkdtemp()`` is wasted I/O. This endpoint
    skips the intake entirely — the extension is handed the user's
    absolute paths directly. Same background-job semantics as the
    multipart endpoint so the client polls ``/upload-jobs/{job_id}`` the
    same way.

    Body shape (JSON):
        {
            "file_paths": { "<group_name>": ["/abs/path1", "/abs/path2"], ... },
            "form_data":  { "<field>": "<value>", ... }
        }

    Paths must be absolute and readable. Symlinks are followed.
    """
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")

    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, f"Body must be JSON: {e}")
    file_paths_raw = body.get("file_paths") or {}
    form_data = body.get("form_data") or {}
    if not isinstance(file_paths_raw, dict):
        raise HTTPException(400, "file_paths must be a {group: [paths]} object")
    if not isinstance(form_data, dict):
        raise HTTPException(400, "form_data must be an object")

    # Normalise + validate. Reject relative paths and missing files
    # upfront so the extension code can trust what it receives.
    file_paths: dict[str, list[str]] = {}
    for group, paths in file_paths_raw.items():
        if not isinstance(paths, list):
            raise HTTPException(400, f"file_paths[{group}] must be a list")
        resolved = []
        for p in paths:
            if not isinstance(p, str):
                raise HTTPException(400, f"file_paths[{group}] contains non-string entry")
            path = Path(p)
            if not path.is_absolute():
                raise HTTPException(400, f"file path must be absolute: {p}")
            if not path.exists():
                raise HTTPException(400, f"file not found: {p}")
            resolved.append(str(path))
        file_paths[group] = resolved

    _purge_old_upload_jobs()
    job_id = _uuid.uuid4().hex
    with _upload_jobs_lock:
        _upload_jobs[job_id] = {
            "job_id": job_id,
            "ext_name": ext_name,
            "spec_name": spec_name,
            "status": "pending",
            "result": None,
            "error": None,
            "started_at": _time.time(),
            "finished_at": None,
        }

    app_state = request.app.state

    def _run():
        with _upload_jobs_lock:
            _upload_jobs[job_id]["status"] = "running"
        try:
            result = ext.handle_upload(spec_name, file_paths, form_data)
            if result.success:
                sync_extension_data(registry, extension_name=ext_name)
                try:
                    engine: DuckDBEngine = app_state.duckdb_engine
                    engine.refresh_extension(ext_name, ext)
                except Exception as e:
                    logger.warning("Refresh DuckDB views failed for %s: %s", ext_name, e)
            with _upload_jobs_lock:
                j = _upload_jobs[job_id]
                j["status"] = "success" if result.success else "error"
                j["result"] = asdict(result)
                if not result.success:
                    j["error"] = result.error or "Upload failed"
                j["finished_at"] = _time.time()
        except Exception as e:
            logger.error("Extension upload-local job %s failed for %s/%s: %s",
                         job_id, ext_name, spec_name, e)
            with _upload_jobs_lock:
                j = _upload_jobs[job_id]
                j["status"] = "error"
                j["error"] = str(e)
                j["finished_at"] = _time.time()
        # No temp_dir to clean — files belong to the user.

    _threading.Thread(target=_run, name=f"upload-local-{job_id}", daemon=True).start()
    return make_response({"job_id": job_id, "status": "pending"})


@router.post("/api/extensions/{ext_name}/preview-local/{spec_name}")
async def handleExtensionPreviewLocal(ext_name: str, spec_name: str, request: Request, _=Depends(require_api_key)):
    """Desktop short-circuit for ``/preview/{spec_name}``. Same JSON
    body shape as ``/upload-local/{spec_name}``; calls ``handle_preview``
    synchronously and returns the result."""
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")

    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, f"Body must be JSON: {e}")
    file_paths_raw = body.get("file_paths") or {}
    form_data = body.get("form_data") or {}
    if not isinstance(file_paths_raw, dict) or not isinstance(form_data, dict):
        raise HTTPException(400, "file_paths and form_data must be objects")

    file_paths: dict[str, list[str]] = {}
    for group, paths in file_paths_raw.items():
        if not isinstance(paths, list):
            raise HTTPException(400, f"file_paths[{group}] must be a list")
        resolved = []
        for p in paths:
            if not isinstance(p, str):
                raise HTTPException(400, f"file_paths[{group}] contains non-string entry")
            path = Path(p)
            if not path.is_absolute() or not path.exists():
                raise HTTPException(400, f"file path invalid: {p}")
            resolved.append(str(path))
        file_paths[group] = resolved

    try:
        result = ext.handle_preview(spec_name, file_paths, form_data)
        return make_response(asdict(result))
    except NotImplementedError:
        raise HTTPException(404, f"Preview not supported for {ext_name}/{spec_name}")
    except Exception as e:
        logger.error("Extension preview-local for %s/%s raised: %s", ext_name, spec_name, e)
        raise HTTPException(500, f"Preview failed: {e}")


@router.post("/api/extensions/{ext_name}/preview/{spec_name}")
async def handleExtensionPreview(ext_name: str, spec_name: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")

    temp_dir = Path(tempfile.mkdtemp(prefix="gridsight_ext_preview_"))
    try:
        upload = await stream_multipart_to_dir(request, temp_dir)
    except Exception as e:
        shutil.rmtree(temp_dir, ignore_errors=True)
        logger.error("Extension preview (intake) failed for %s/%s: %s", ext_name, spec_name, e)
        raise HTTPException(500, f"Preview intake failed: {e}")
    file_paths = upload.file_paths
    form_data = upload.form_data

    try:
        result = ext.handle_preview(spec_name, file_paths, form_data)
        return make_response(asdict(result))
    except NotImplementedError:
        raise HTTPException(404, f"Preview not supported for {ext_name}/{spec_name}")
    except Exception as e:
        logger.error("Extension preview job for %s/%s raised: %s", ext_name, spec_name, e)
        raise HTTPException(500, f"Preview failed: {e}")
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


@router.post("/api/extensions/{ext_name}/query/{kind}")
async def handleExtensionQuery(ext_name: str, kind: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        raise HTTPException(400, "Query body must be a JSON object")
    try:
        result = await asyncio.to_thread(ext.handle_query, kind, body)
        return make_response(result)
    except NotImplementedError as e:
        raise HTTPException(404, str(e))
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Extension query %s/%s failed: %s", ext_name, kind, e)
        raise HTTPException(500, f"Query failed: {e}")


@router.get("/api/extensions/{ext_name}/asset/{kind}")
async def handleExtensionAsset(ext_name: str, kind: str, request: Request, _=Depends(require_api_key)):
    """Serve a binary/cached asset (e.g. PNG map tile) returned by ``ext.handle_query(kind, params)``."""
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    params = dict(request.query_params)
    try:
        result = await asyncio.to_thread(ext.handle_query, kind, params)
    except NotImplementedError as e:
        raise HTTPException(404, str(e))
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Extension asset %s/%s failed: %s", ext_name, kind, e)
        raise HTTPException(500, f"Asset fetch failed: {e}")

    extra_headers: dict[str, str] = {}
    if isinstance(result, tuple) and len(result) == 3:
        content, media_type, extra_headers = result
    elif isinstance(result, tuple) and len(result) == 2:
        content, media_type = result
    else:
        return make_response(result)

    headers = {
        "Cache-Control": "public, max-age=31536000, immutable",
        **(extra_headers or {}),
    }
    return Response(content=content, media_type=media_type, headers=headers)


@router.get("/api/extensions/upload-jobs/{job_id}")
async def getExtensionUploadJob(job_id: str, _=Depends(require_api_key)):
    with _upload_jobs_lock:
        job = _upload_jobs.get(job_id)
        if not job:
            raise HTTPException(404, f"Unknown upload job {job_id}")
        return make_response(dict(job))


@router.delete("/api/extensions/{ext_name}/scenarios/{project}/{scenario}")
async def deleteExtensionScenario(ext_name: str, project: str, scenario: str, request: Request, session: Session = Depends(db.get_db_session), _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")

    try:
        deleted = ext.delete_scenario(project, scenario)
    except NotImplementedError:
        raise HTTPException(400, f"Extension {ext_name} does not support scenario deletion")
    except Exception as e:
        logger.error("Extension delete_scenario failed for %s/%s/%s: %s",
                     ext_name, project, scenario, e)
        raise HTTPException(500, f"Delete failed: {e}")

    proj = (
        session.query(Project)
        .filter(Project.name == project, Project.extension_name == ext_name)
        .first()
    )
    if proj:
        scen = (
            session.query(Scenario)
            .filter(Scenario.project_id == proj.id, Scenario.name == scenario)
            .first()
        )
        if scen:
            session.delete(scen)
            session.flush()

        remaining = (
            session.query(Scenario)
            .filter(Scenario.project_id == proj.id)
            .count()
        )
        if remaining == 0:
            session.delete(proj)
            session.flush()

    for geo in (
        session.query(GeometryFile)
        .filter(GeometryFile.extension_name == ext_name)
        .all()
    ):
        if not session.query(Layer).filter(Layer.geometry_id == geo.id).first():
            session.delete(geo)
    for ds in (
        session.query(Dataset)
        .filter(Dataset.extension_name == ext_name)
        .all()
    ):
        if not session.query(LayerDataset).filter(LayerDataset.dataset_id == ds.id).first():
            session.delete(ds)
    for cm in (
        session.query(CategoryMap)
        .filter(CategoryMap.extension_name == ext_name)
        .all()
    ):
        still_used = (
            session.query(LayerStyleMapping)
            .filter(LayerStyleMapping.category_map_id == cm.id)
            .first()
        )
        if not still_used:
            session.delete(cm)
    session.commit()

    try:
        engine: DuckDBEngine = request.app.state.duckdb_engine
        engine.refresh_extension(ext_name, ext)
    except Exception as e:
        logger.warning("Refresh DuckDB views failed for %s: %s", ext_name, e)

    return make_response({"deleted": bool(deleted), "project": project, "scenario": scenario})


@router.get("/api/extensions/{ext_name}/controls/{project}/{scenario}/{entity_id}")
async def getExtensionControls(ext_name: str, project: str, scenario: str, entity_id: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    controls = ext.get_data_controls(project, scenario, entity_id)
    return make_response([asdict(c) for c in controls])


@router.post("/api/extensions/{ext_name}/controls/{project}/{scenario}/{entity_id}")
async def setExtensionControl(ext_name: str, project: str, scenario: str, entity_id: str, body: dict, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    result = ext.set_control_value(project, scenario, entity_id, body["control_name"], body["value"])

    try:
        from lib.lineage.manager import TransformKind, CreatorType
        lm: LineageManager = request.app.state.lineage_manager
        lm.record_transform(
            kind=TransformKind.DATA_CONTROL,
            content={
                "control_name": body["control_name"],
                "new_value": body["value"],
                "entity_id": entity_id,
                "extension_name": ext_name,
                "project": project,
                "scenario": scenario,
                "invalidated_datasets": result.invalidated_datasets if result else [],
            },
            creator_type=CreatorType.USER,
            creator_user_id=lm.get_default_user_id(),
            extension_name=ext_name,
            label=f"Data control: {body['control_name']} = {body['value']}",
        )
    except Exception:
        logger.warning("Failed to record data control lineage", exc_info=True)

    return make_response(asdict(result))


def _resolve_chart_theme(ext, manifest=None) -> dict:
    """Resolve an extension's declared default chart theme (domain-agnostic)."""
    if ext is not None and hasattr(ext, "get_chart_theme"):
        try:
            theme = ext.get_chart_theme()
            if isinstance(theme, dict):
                return dict(theme)
        except Exception:
            logger.warning("get_chart_theme failed for %s", getattr(manifest, "name", ext), exc_info=True)
    m = manifest
    if m is None and ext is not None and hasattr(ext, "get_manifest"):
        try:
            m = ext.get_manifest()
        except Exception:
            m = None
    raw = getattr(m, "chart_theme", None) if m is not None else None
    return dict(raw) if isinstance(raw, dict) else {}


def _merge_chart_options(theme_defaults: dict | None, chart_options: dict | None) -> dict:
    """Merge extension-level default chart theme beneath per-chart options.

    Nested dicts (such as ``series_colors`` and ``series_styles``) are merged
    key-by-key so a chart can override individual series without losing the
    rest of the extension's palette.
    """
    base = theme_defaults if isinstance(theme_defaults, dict) else {}
    over = chart_options if isinstance(chart_options, dict) else {}
    if not base:
        return dict(over)
    merged = {**base, **over}
    for nested_key in ("series_colors", "series_styles"):
        b_map = base.get(nested_key)
        o_map = over.get(nested_key)
        if isinstance(b_map, dict) or isinstance(o_map, dict):
            merged[nested_key] = {
                **(b_map if isinstance(b_map, dict) else {}),
                **(o_map if isinstance(o_map, dict) else {}),
            }
    return merged


@router.get("/api/extensions/{ext_name}/charts")
async def getExtensionCharts(ext_name: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    theme = _resolve_chart_theme(ext)
    specs = ext.list_chart_specs()
    serialized = []
    for s in specs:
        d = asdict(s)
        d["chart_options"] = _merge_chart_options(theme, d.get("chart_options"))
        serialized.append(d)
    return make_response(serialized)


def _normalize_chart_selectors(chart_options: dict | None) -> list[dict]:
    """Return normalized list of declarative selector specs from chart_options.

    Supports both the multi-dropdown ``selectors: [...]`` list and the legacy
    single ``entity_selector: {...}`` dict (mapped to ``param='entity_id'``).
    """
    opts = chart_options if isinstance(chart_options, dict) else {}
    raw_list = opts.get("selectors")
    if isinstance(raw_list, list) and len(raw_list) > 0:
        out = []
        for idx, item in enumerate(raw_list):
            if not isinstance(item, dict):
                continue
            param = str(item.get("param") or (f"param_{idx}" if idx > 0 else "entity_id")).strip()
            out.append({**item, "param": param, "label": item.get("label") or param})
        return out
    legacy = opts.get("entity_selector")
    if isinstance(legacy, dict):
        return [{**legacy, "param": str(legacy.get("param") or "entity_id"), "label": legacy.get("label") or "Selection"}]
    return []


def _sanitize_sql_param(value: object) -> str:
    return str(value if value is not None else "").replace("'", "").replace('"', "").replace(";", "")


@router.get("/api/extensions/{ext_name}/charts/{chart_name}/data")
async def getExtensionChartData(
    ext_name: str, chart_name: str,
    request: Request,
    entity_id: str = "", project: str = "", scenario: str = "",
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    specs = ext.list_chart_specs()
    spec = next((s for s in specs if s.name == chart_name), None)
    if not spec:
        # The live list reflects current control state; a name whose identity
        # encodes (now-changed) state won't match — common when one extension
        # instance is shared by multiple synced clients. Give the extension a
        # chance to resolve the name statelessly before giving up.
        try:
            spec = ext.resolve_chart_spec(chart_name)
        except Exception as e:
            logger.warning("resolve_chart_spec failed for %s/%s: %s", ext_name, chart_name, e)
            spec = None
    if not spec:
        raise HTTPException(404, f"Chart {chart_name} not found in extension {ext_name}")

    sql = spec.sql_template
    # Collect selector defaults first, then override with explicit query params
    replacements: dict[str, str] = {}
    for sel in _normalize_chart_selectors(spec.chart_options):
        if "default" in sel and sel["default"] is not None:
            replacements[f"{{{sel['param']}}}"] = str(sel["default"])
    for k, v in request.query_params.items():
        if k in ("api_key",):
            continue
        replacements[f"{{{k}}}"] = str(v)
    replacements["{entity_id}"] = entity_id
    replacements["{project}"] = project
    replacements["{scenario}"] = scenario

    for placeholder, value in replacements.items():
        sql = sql.replace(placeholder, _sanitize_sql_param(value))

    engine: DuckDBEngine = request.app.state.duckdb_engine
    try:
        rows = engine.query_json(sql)
        return make_response(rows, cache_seconds=300)
    except Exception as e:
        return make_response({"error": str(e)}, status=400)


@router.get("/api/extensions/{ext_name}/charts/{chart_name}/options")
async def getExtensionChartOptions(
    ext_name: str, chart_name: str,
    request: Request,
    project: str = "", scenario: str = "",
    _=Depends(require_api_key),
):
    """Resolve declarative multi-dropdown ``selectors`` (or single ``entity_selector``) for any chart.

    Domain-agnostic: extensions declare ``chart_options["selectors"]`` (a list of
    ``{param, label, default?, options? | options_sql?}`` dicts) or the legacy
    single ``chart_options["entity_selector"]``. Cascading selectors are supported
    automatically because ``options_sql`` receives all current query parameters
    (e.g. ``{feeder_type}``) plus earlier selectors' resolved defaults.
    """
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    specs = ext.list_chart_specs()
    spec = next((s for s in specs if s.name == chart_name), None)
    if not spec:
        try:
            spec = ext.resolve_chart_spec(chart_name)
        except Exception:
            spec = None
    if not spec:
        raise HTTPException(404, f"Chart {chart_name} not found in extension {ext_name}")

    selectors_cfg = _normalize_chart_selectors(spec.chart_options)
    if not selectors_cfg:
        return make_response({"label": None, "options": [], "selectors": []}, cache_seconds=300)

    engine: DuckDBEngine = request.app.state.duckdb_engine
    active_params: dict[str, str] = {"project": project, "scenario": scenario}
    for k, v in request.query_params.items():
        if k not in ("api_key",):
            active_params[k] = str(v)

    resolved_selectors = []
    for sel in selectors_cfg:
        param = sel["param"]
        label = sel["label"]
        default_val = str(sel["default"]) if sel.get("default") is not None else None
        norm: list[dict[str, str]] = []

        static_opts = sel.get("options")
        options_sql = sel.get("options_sql")
        if isinstance(static_opts, list):
            for item in static_opts:
                if isinstance(item, dict) and "value" in item:
                    norm.append({"value": str(item["value"]), "label": str(item.get("label", item["value"]))})
                else:
                    norm.append({"value": str(item), "label": str(item)})
        elif isinstance(options_sql, str) and options_sql.strip():
            sql = options_sql
            for pk, pv in active_params.items():
                sql = sql.replace(f"{{{pk}}}", _sanitize_sql_param(pv))
            try:
                rows = engine.query_json(sql)
                for r in rows or []:
                    if not isinstance(r, dict) or not r:
                        continue
                    keys = list(r.keys())
                    val = r.get("value", r[keys[0]])
                    lbl = r.get("label", r[keys[1]] if len(keys) > 1 else val)
                    norm.append({"value": str(val), "label": str(lbl)})
            except Exception as e:
                return make_response({"error": str(e)}, status=400)

        # Propagate resolved value for downstream cascading selectors
        if param not in active_params or not active_params[param]:
            if default_val is not None:
                active_params[param] = default_val
            elif norm:
                active_params[param] = norm[0]["value"]

        resolved_selectors.append({
            "param": param,
            "label": label,
            "default": default_val if default_val is not None else (norm[0]["value"] if norm else ""),
            "options": norm,
        })

    first = resolved_selectors[0]
    return make_response(
        {
            "label": first["label"],
            "options": first["options"],
            "selectors": resolved_selectors,
        },
        cache_seconds=300,
    )


@router.get("/api/extensions/{ext_name}/shaders")
async def getExtensionShaders(ext_name: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    specs = ext.list_shader_specs()
    return make_response([asdict(s) for s in specs])


@router.get("/api/extensions/{ext_name}/shaders/{shader_name}")
async def getExtensionShaderSource(ext_name: str, shader_name: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    try:
        source = ext.get_shader_source(shader_name)
        return Response(content=source, media_type="text/plain")
    except NotImplementedError:
        raise HTTPException(501, "Extension does not provide this shader")


@router.get("/api/extensions/{ext_name}/icon")
async def getExtensionIcon(ext_name: str, request: Request, _=Depends(require_api_key)):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    data = ext.get_icon_bytes()
    if data is None:
        raise HTTPException(404, "No icon asset")
    return Response(content=data, media_type="image/svg+xml")


@router.get("/api/extensions/{ext_name}/panels")
async def listExtensionUiPanels(
    ext_name: str,
    request: Request,
    project: str | None = None,
    scenario: str | None = None,
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    panels = [asdict(p) for p in ext.list_ui_panels(project=project, scenario=scenario)]
    return make_response({"extension": ext_name, "panels": panels})


@router.get("/api/extensions/{ext_name}/panels/{panel_name}")
async def getExtensionUiPanelHtml(
    ext_name: str,
    panel_name: str,
    request: Request,
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if not ext:
        raise HTTPException(404, f"Extension {ext_name} not found")
    params = dict(request.query_params)
    try:
        body, content_type = ext.get_ui_panel_html(panel_name, params=params)
    except NotImplementedError:
        raise HTTPException(501, f"Extension {ext_name} does not implement UI panels")
    except KeyError:
        raise HTTPException(404, f"UI panel {panel_name} not found in extension {ext_name}")
    return Response(
        content=body,
        media_type=content_type or "text/html; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


def _secret_store(request: Request):
    from lib.secrets import ExtensionSecretStore

    store = getattr(request.app.state, "secret_store", None)
    if store is None:
        data_dir = getattr(request.app.state, "data_dir", None) or os.environ.get("DATA_DIR", ".")
        store = ExtensionSecretStore(data_dir)
        request.app.state.secret_store = store
    return store


@router.get("/api/extensions/credentials")
async def listAllExtensionCredentials(request: Request, _=Depends(require_api_key)):
    """List declared credential specs and configured status for all loaded extensions.

    Never returns plaintext values for `secret=True` credentials.
    """
    registry: ExtensionRegistry = request.app.state.extension_registry
    store = _secret_store(request)
    out = []
    for m in registry.list_manifests():
        specs = getattr(m, "credentials", None) or []
        if not specs:
            continue
        out.append({
            "extension": m.name,
            "display_name": m.display_name,
            "keychain_enabled": store.use_os_keychain,
            "secret_backend": store.backend_name,
            "credentials": store.describe_for_ui(m.name, specs),
        })
    return make_response({"extensions": out})


@router.put("/api/extensions/{ext_name}/credentials")
async def saveExtensionCredentials(
    ext_name: str,
    body: dict,
    request: Request,
    _=Depends(require_api_key),
):
    """Store one or more declared credentials for `ext_name` in OS Keychain / 0600 store."""
    registry: ExtensionRegistry = request.app.state.extension_registry
    manifest = registry.get_manifest(ext_name)
    if not manifest:
        raise HTTPException(404, f"Extension {ext_name} not found")
    specs = {s.env_var: s for s in (getattr(manifest, "credentials", None) or [])}
    values = body.get("values") if isinstance(body.get("values"), dict) else body
    if not isinstance(values, dict) or not values:
        raise HTTPException(400, "Provide a non-empty dict of {ENV_VAR: value}")

    store = _secret_store(request)
    saved: dict[str, str] = {}
    for env_var, raw_val in values.items():
        if env_var not in specs:
            raise HTTPException(400, f"Extension '{ext_name}' does not declare credential '{env_var}'")
        if raw_val is None or str(raw_val) == "":
            continue
        backend = store.set_value(ext_name, env_var, str(raw_val), secret=bool(specs[env_var].secret))
        saved[env_var] = backend

    ext = registry.get(ext_name)
    if ext is not None and hasattr(ext, "update_credentials"):
        try:
            ext.update_credentials(store.resolve_for_extension(ext_name, list(specs.values())))
        except Exception:
            logger.warning("Extension %s.update_credentials failed", ext_name, exc_info=True)

    return make_response({
        "extension": ext_name,
        "saved": saved,
        "keychain_enabled": store.use_os_keychain,
        "secret_backend": store.backend_name,
        "credentials": store.describe_for_ui(ext_name, list(specs.values())),
    })


@router.delete("/api/extensions/{ext_name}/credentials/{env_var}")
async def deleteExtensionCredential(
    ext_name: str,
    env_var: str,
    request: Request,
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    manifest = registry.get_manifest(ext_name)
    if not manifest:
        raise HTTPException(404, f"Extension {ext_name} not found")
    store = _secret_store(request)
    removed = store.delete_value(ext_name, env_var)
    specs = getattr(manifest, "credentials", None) or []
    ext = registry.get(ext_name)
    if ext is not None and hasattr(ext, "update_credentials"):
        try:
            ext.update_credentials(store.resolve_for_extension(ext_name, list(specs)))
        except Exception:
            logger.warning("Extension %s.update_credentials failed", ext_name, exc_info=True)
    return make_response({
        "extension": ext_name,
        "env_var": env_var,
        "deleted": removed,
        "keychain_enabled": store.use_os_keychain,
        "secret_backend": store.backend_name,
        "credentials": store.describe_for_ui(ext_name, specs),
    })
