"""Semantic Bulk DuckDB Catalog & Artifact Storage Root routes.

Split out from `routes/workflows.py` so workflow/Torc orchestration stays
decoupled from semantic bulk scenario registration and catalog artifact CRUD.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from lib.auth import require_api_key
from lib.bulk_catalog import BulkCatalogManager
from lib.responses import make_response

router = APIRouter()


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
