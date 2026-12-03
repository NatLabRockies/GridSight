"""Compute (Torc) management, workflow orchestration, and extension tool routes."""
from __future__ import annotations

import logging
import threading
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from gridsight.extensions import Capability, ComputeTarget
from lib.auth import require_api_key
from lib.bulk_catalog import BulkCatalogManager
from lib.compute import TorcManager, is_compute_enabled
from lib.compute.yaml_recipes import (
    YAML_RECIPE_ALIASES,
    build_yaml_recipe_workflow,
    list_yaml_recipe_templates,
)
from lib.extensions.registry import ExtensionRegistry
from lib.responses import make_response

logger = logging.getLogger("gridsight.workflows")
router = APIRouter()


class InstallTorcBody(BaseModel):
    version: str = "latest"
    archive_path: str | None = None
    download_url: str | None = None
    background: bool = False


class ComputeTargetBody(BaseModel):
    name: str
    kind: str = "remote_torc"
    torc_url: str = ""
    work_dir: str = ""
    hpc_profile: str | None = None
    options: dict[str, Any] = Field(default_factory=dict)


class ProjectAccountBody(BaseModel):
    slurm_account: str = ""


class SubmitWorkflowBody(BaseModel):
    extension: str
    template: str
    params: dict[str, Any] = Field(default_factory=dict)
    target: str = "local"


class CallExtensionToolBody(BaseModel):
    arguments: dict[str, Any] = Field(default_factory=dict)


def _torc(request: Request) -> TorcManager:
    mgr = getattr(request.app.state, "torc_manager", None)
    if mgr is None:
        raise HTTPException(503, "TorcManager is not initialized")
    return mgr


def _require_compute_enabled() -> None:
    if not is_compute_enabled():
        raise HTTPException(
            403,
            "Compute orchestration (Torc) is only available in GridSight Desktop "
            "(set GRIDSIGHT_DESKTOP=1 or GRIDSIGHT_ENABLE_COMPUTE=1).",
        )


# ---------------------------------------------------------------------------
# Torc install & compute target management
# ---------------------------------------------------------------------------


@router.get("/api/compute/torc/status")
async def getTorcStatus(request: Request, _=Depends(require_api_key)):
    return make_response(_torc(request).status())


@router.post("/api/compute/torc/install")
async def installTorc(
    body: InstallTorcBody,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    mgr = _torc(request)
    if body.background:
        def _bg() -> None:
            try:
                mgr.install_torc(
                    version=body.version,
                    archive_path=body.archive_path,
                    download_url=body.download_url,
                )
            except Exception:
                logger.exception("Background Torc install failed")

        threading.Thread(target=_bg, name="torc-install", daemon=True).start()
        return make_response({"status": "installing", "version": body.version})

    try:
        status = mgr.install_torc(
            version=body.version,
            archive_path=body.archive_path,
            download_url=body.download_url,
        )
        return make_response(status)
    except Exception as e:
        raise HTTPException(500, f"Torc install failed: {e}")


@router.post("/api/compute/torc/start")
async def startLocalTorc(
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    mgr = _torc(request)
    try:
        url = mgr.ensure_local_server()
        return make_response({"server_url": url, "status": mgr.status()})
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/api/compute/torc/dash/start")
async def startLocalTorcDash(
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    mgr = _torc(request)
    try:
        mgr.ensure_local_server()
        dash_url = mgr.ensure_local_dash()
        if not dash_url:
            raise HTTPException(404, "torc-dash binary not installed")
        return make_response({"dash_url": dash_url, "status": mgr.status()})
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/api/compute/torc/stop")
async def stopLocalTorc(
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    mgr = _torc(request)
    mgr.stop_local_server()
    return make_response(mgr.status())


@router.get("/api/compute/targets")
async def listComputeTargets(request: Request, _=Depends(require_api_key)):
    return make_response({"targets": _torc(request).list_targets()})


@router.post("/api/compute/targets")
async def upsertComputeTarget(
    body: ComputeTargetBody,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    try:
        entry = _torc(request).upsert_target(body.model_dump())
        return make_response(entry)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.delete("/api/compute/targets/{target_name}")
async def deleteComputeTarget(
    target_name: str,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    try:
        _torc(request).delete_target(target_name)
        return make_response({"deleted": target_name})
    except ValueError as e:
        raise HTTPException(400, str(e))
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.post("/api/compute/targets/{target_name}/test")
async def testComputeTarget(
    target_name: str,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    try:
        return make_response(_torc(request).test_target(target_name))
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.put("/api/compute/targets/{target_name}/project-accounts/{project}")
async def setProjectHpcAccount(
    target_name: str,
    project: str,
    body: ProjectAccountBody,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    """Assign (or clear when empty) a project-specific Slurm/HPC account on a target."""
    try:
        updated = _torc(request).set_project_account(target_name, project, body.slurm_account)
        return make_response(updated)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.delete("/api/compute/targets/{target_name}/project-accounts/{project}")
async def deleteProjectHpcAccount(
    target_name: str,
    project: str,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    try:
        updated = _torc(request).set_project_account(target_name, project, "")
        return make_response(updated)
    except KeyError as e:
        raise HTTPException(404, str(e))


# ---------------------------------------------------------------------------
# Workflow templates & runs
# ---------------------------------------------------------------------------


@router.get("/api/workflows/templates")
async def listWorkflowTemplates(
    request: Request,
    extension: str | None = None,
    domain: str | None = None,
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    templates = []
    if not extension or extension not in YAML_RECIPE_ALIASES:
        for ext_name, ext in registry.items():
            if extension and ext_name != extension:
                continue
            manifest = registry.get_manifest(ext_name)
            if not manifest or Capability.WORKFLOWS not in manifest.capabilities:
                continue
            ext_domain = getattr(manifest, "contributes_to_domain", None) or getattr(manifest, "domain", None)
            if domain and ext_domain != domain:
                continue
            try:
                for tmpl in ext.list_workflow_templates():
                    templates.append({
                        "extension": ext_name,
                        "extension_display_name": manifest.display_name,
                        "domain": ext_domain,
                        **asdict(tmpl),
                    })
            except Exception:
                logger.exception("list_workflow_templates failed for %s", ext_name)

    if not extension or extension in YAML_RECIPE_ALIASES:
        mgr = getattr(request.app.state, "torc_manager", None)
        if mgr is not None:
            for rec in list_yaml_recipe_templates(mgr.data_dir):
                if domain and rec.get("domain") != domain:
                    continue
                templates.append(rec)

    return make_response({"templates": templates})


class PreviewRecipeBody(BaseModel):
    params: dict[str, Any] = Field(default_factory=dict)
    target: str = "local"


@router.post("/api/workflows/recipes/{recipe_name}/preview")
async def previewYamlRecipe(
    recipe_name: str,
    body: PreviewRecipeBody,
    request: Request,
    _=Depends(require_api_key),
):
    """Render a declarative Torc YAML recipe without submitting it."""
    import yaml as _yaml

    mgr = _torc(request)
    try:
        target = mgr.get_target(body.target)
    except KeyError:
        target = ComputeTarget(name=body.target, kind="local", work_dir=str(mgr.runs_dir / "preview"))
    try:
        built = build_yaml_recipe_workflow(
            recipe_name,
            body.params,
            target,
            data_dir=mgr.data_dir,
            run_id="preview",
        )
        return make_response({
            "workflow_name": built.workflow_name,
            "target_project": built.target_project,
            "target_scenario": built.target_scenario,
            "output_dir": built.output_dir,
            "torc_spec": built.torc_spec,
            "torc_yaml": _yaml.safe_dump(built.torc_spec, sort_keys=False),
            "metadata": built.metadata,
        })
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


# ---------------------------------------------------------------------------
# Semantic Bulk DuckDB Catalog (gs_bulk.scenarios)
# ---------------------------------------------------------------------------


class RegisterBulkScenarioBody(BaseModel):
    project: str
    system_id: str
    scenario: str
    tables: dict[str, str] = Field(default_factory=dict)
    source_dir: str | None = None
    system_dir: str | None = None
    system_display_name: str | None = None
    scenario_display_name: str | None = None
    stage: str | None = None
    domain: str = "bulk"
    series_kind: str = "simulation"
    approach: str | None = None
    quantile: str = "deterministic"
    producer: str = "r2x"
    source_format: str = "geoparquet"
    system_uri: str | None = None
    location_id: str | None = None
    weather_year: int | None = None
    planning_year: int | None = None
    torc_run_id: str | None = None
    extra_artifacts: list[dict[str, Any]] = Field(default_factory=list)
    load_sign: int = 1
    storage_in_generation: bool = True
    timezone: str = "UTC"
    resolution_seconds: int | None = None
    start_ts: str | None = None
    end_ts: str | None = None
    parent_scenario: str | None = None
    lineage: dict[str, Any] = Field(default_factory=dict)


class UpsertStorageRootBody(BaseModel):
    location_id: str
    kind: str = "local_fs"
    host: str = "localhost"
    root_uri: str
    slurm_account: str | None = None
    access_mode: str = "rw"


def _bulk_catalog(request: Request) -> BulkCatalogManager:
    cat = getattr(request.app.state, "bulk_catalog", None)
    if cat is None:
        raise HTTPException(503, "BulkCatalogManager is not initialized")
    return cat


@router.get("/api/bulk/scenarios")
async def listBulkCatalogScenarios(
    request: Request,
    project: str | None = None,
    _=Depends(require_api_key),
):
    cat = _bulk_catalog(request)
    return make_response({"scenarios": cat.list_scenarios(project=project)})


@router.post("/api/bulk/scenarios/register")
async def registerBulkCatalogScenario(
    body: RegisterBulkScenarioBody,
    request: Request,
    _=Depends(require_api_key),
):
    cat = _bulk_catalog(request)
    duck = request.app.state.duckdb_engine
    try:
        entry = cat.register_scenario(
            project=body.project,
            system_id=body.system_id,
            scenario=body.scenario,
            tables=body.tables,
            source_dir=body.source_dir,
            system_dir=body.system_dir,
            system_display_name=body.system_display_name,
            scenario_display_name=body.scenario_display_name,
            stage=body.stage,
            domain=body.domain,
            series_kind=body.series_kind,
            approach=body.approach,
            quantile=body.quantile,
            producer=body.producer,
            source_format=body.source_format,
            system_uri=body.system_uri,
            location_id=body.location_id,
            weather_year=body.weather_year,
            planning_year=body.planning_year,
            torc_run_id=body.torc_run_id,
            extra_artifacts=body.extra_artifacts,
            load_sign=body.load_sign,
            storage_in_generation=body.storage_in_generation,
            timezone_name=body.timezone,
            resolution_seconds=body.resolution_seconds,
            start_ts=body.start_ts,
            end_ts=body.end_ts,
            parent_scenario=body.parent_scenario,
            lineage=body.lineage,
            conn=duck.conn,
            duckdb_lock=duck.lock,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    from routes.extensions import refresh_extension_runtime

    for ext_name in list(request.app.state.extension_registry.keys()):
        refresh_extension_runtime(request.app.state, ext_name)
    return make_response(entry)


@router.post("/api/bulk/scenarios/reload")
async def reloadBulkCatalog(request: Request, _=Depends(require_api_key)):
    cat = _bulk_catalog(request)
    duck = request.app.state.duckdb_engine
    cat.reload()
    mounted = cat.mount_duckdb(duck.conn, duck.lock)
    from routes.extensions import refresh_extension_runtime

    for ext_name in list(request.app.state.extension_registry.keys()):
        refresh_extension_runtime(request.app.state, ext_name)
    return make_response({"scenarios": cat.list_scenarios(), "mounted_tables": len(mounted)})


@router.delete("/api/bulk/scenarios/{project}/{scenario}")
async def deleteBulkCatalogScenario(
    project: str,
    scenario: str,
    request: Request,
    _=Depends(require_api_key),
):
    cat = _bulk_catalog(request)
    duck = request.app.state.duckdb_engine
    removed = cat.unregister_scenario(project, scenario, conn=duck.conn, duckdb_lock=duck.lock)
    if not removed:
        raise HTTPException(404, f"Bulk scenario '{project}/{scenario}' not found")
    from routes.extensions import refresh_extension_runtime

    for ext_name in list(request.app.state.extension_registry.keys()):
        refresh_extension_runtime(request.app.state, ext_name)
    return make_response({"deleted": f"{project}/{scenario}"})


@router.get("/api/catalog/locations")
async def listCatalogLocations(request: Request, _=Depends(require_api_key)):
    cat = _bulk_catalog(request)
    return make_response({
        "host_id": cat.host_id,
        "storage_roots": cat.list_storage_roots(),
    })


@router.post("/api/catalog/locations")
async def upsertCatalogLocation(
    body: UpsertStorageRootBody,
    request: Request,
    _=Depends(require_api_key),
):
    cat = _bulk_catalog(request)
    duck = request.app.state.duckdb_engine
    try:
        entry = cat.upsert_storage_root(
            location_id=body.location_id,
            kind=body.kind,
            host=body.host,
            root_uri=body.root_uri,
            slurm_account=body.slurm_account,
            access_mode=body.access_mode,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    cat.mount_duckdb(duck.conn, duck.lock)
    return make_response(entry)


@router.get("/api/catalog/artifacts")
async def listCatalogArtifacts(
    request: Request,
    project: str | None = None,
    scenario: str | None = None,
    role: str | None = None,
    _=Depends(require_api_key),
):
    cat = _bulk_catalog(request)
    return make_response({
        "host_id": cat.host_id,
        "artifacts": cat.list_artifacts(project=project, scenario=scenario, role=role),
    })


@router.post("/api/workflows/submit")
async def submitWorkflow(
    body: SubmitWorkflowBody,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    mgr = _torc(request)
    try:
        run = mgr.submit_extension_workflow(
            app_state=request.app.state,
            ext_name=body.extension,
            template_name=body.template,
            params=body.params,
            target_name=body.target,
        )
        return make_response(run)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("Workflow submission failed")
        raise HTTPException(500, str(e))


@router.get("/api/workflows/runs")
async def listWorkflowRuns(request: Request, limit: int = 50, _=Depends(require_api_key)):
    return make_response({"runs": _torc(request).list_runs(limit=limit)})


@router.get("/api/workflows/runs/{run_id}")
async def getWorkflowRun(run_id: str, request: Request, _=Depends(require_api_key)):
    try:
        return make_response(_torc(request).get_run(run_id))
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.get("/api/workflows/runs/{run_id}/wait")
async def waitForWorkflowRun(
    run_id: str,
    request: Request,
    timeout: float = 300.0,
    _=Depends(require_api_key),
):
    import asyncio

    try:
        detail = await asyncio.to_thread(
            _torc(request).wait_for_run,
            run_id,
            timeout_seconds=timeout,
        )
        return make_response(detail)
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.post("/api/workflows/runs/{run_id}/cancel")
async def cancelWorkflowRun(
    run_id: str,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    try:
        return make_response(_torc(request).cancel_run(run_id))
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.post("/api/workflows/runs/{run_id}/retry")
async def retryWorkflowRun(
    run_id: str,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    try:
        return make_response(_torc(request).retry_failed(run_id, request.app.state))
    except KeyError as e:
        raise HTTPException(404, str(e))
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/api/workflows/runs/{run_id}/sync")
async def syncWorkflowArtifacts(
    run_id: str,
    request: Request,
    _=Depends(require_api_key),
    __=Depends(_require_compute_enabled),
):
    """Pull compact Parquet/GeoJSON/JSON bundles from a remote/HPC run into local GridSight."""
    try:
        res = _torc(request).sync_run_artifacts(run_id, request.app.state)
        return make_response(res)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("Artifact sync failed for %s", run_id)
        raise HTTPException(500, str(e))


# ---------------------------------------------------------------------------
# Extension-defined agent tools (Capability.TOOLS)
# ---------------------------------------------------------------------------


@router.get("/api/extensions/tools")
async def listExtensionTools(
    request: Request,
    extension: str | None = None,
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    tools = []
    for ext_name, ext in registry.items():
        if extension and ext_name != extension:
            continue
        manifest = registry.get_manifest(ext_name)
        if not manifest or Capability.TOOLS not in manifest.capabilities:
            continue
        try:
            for spec in ext.list_tools():
                tools.append({
                    "extension": ext_name,
                    "extension_display_name": manifest.display_name,
                    **asdict(spec),
                })
        except Exception:
            logger.exception("list_tools failed for %s", ext_name)
    return make_response({"tools": tools})


@router.post("/api/extensions/{ext_name}/tools/{tool_name}")
async def callExtensionTool(
    ext_name: str,
    tool_name: str,
    body: CallExtensionToolBody,
    request: Request,
    _=Depends(require_api_key),
):
    registry: ExtensionRegistry = request.app.state.extension_registry
    ext = registry.get(ext_name)
    if ext is None:
        raise HTTPException(404, f"Extension '{ext_name}' not found")
    manifest = registry.get_manifest(ext_name)
    if not manifest or Capability.TOOLS not in manifest.capabilities:
        raise HTTPException(400, f"Extension '{ext_name}' does not declare Capability.TOOLS")
    try:
        result = ext.call_tool(tool_name, body.arguments)
        return make_response({"extension": ext_name, "tool": tool_name, "result": result})
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("Extension tool %s.%s failed", ext_name, tool_name)
        raise HTTPException(500, str(e))
