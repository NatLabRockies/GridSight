#!/usr/bin/env python
# encoding: utf-8
import logging
import os
from contextlib import asynccontextmanager

from dotenv import load_dotenv
from fastapi import FastAPI

load_dotenv()
# The desktop app starts the server from inside its bundle and does not pass
# shell variables (an app started from Finder has none), so also read a
# user-editable .env in the data folder, e.g.
# ~/Library/Application Support/GridSight/.env with CUSTOM_LLM_BASE_URL for a
# local LiteLLM or vLLM server. Variables already set are not overridden.
_data_dir = os.environ.get("GRIDSIGHT_DATA_DIR") or os.environ.get("DATA_DIR")
if _data_dir:
    load_dotenv(os.path.join(_data_dir, ".env"), override=False)

# ---------------------------------------------------------------------------
# Logging — configure once at import time so all modules inherit the format.
# Level is driven by the LOG_LEVEL env var (default: INFO — quiet enough for
# everyday dev/prod). Set LOG_LEVEL=DEBUG for verbose tracing.
#
# IMPORTANT: logging must be configured before `import db` because db.py
# calls resolve_path() at module level (to download DB_PATH from S3). Any
# download failure is only visible if the logger is already set up.
# ---------------------------------------------------------------------------

_log_level_name = os.environ.get("LOG_LEVEL", "INFO").upper()
logging.basicConfig(
    level=getattr(logging, _log_level_name, logging.INFO),
    format="[server] %(levelname)-5s %(name)s — %(message)s",
    force=True,
)

# Silence chatty third-party loggers regardless of root level. python_multipart
# at DEBUG logs per parser-callback (per ~256 KB chunk), which serializes
# stderr writes and TCP-backpressures multi-GB uploads to a crawl. The other
# entries are well-behaved at WARNING and not useful at DEBUG.
for _noisy in ("python_multipart", "multipart", "urllib3", "httpx", "httpcore"):
    logging.getLogger(_noisy).setLevel(logging.WARNING)

logger = logging.getLogger("gridsight")

# Desktop: exit when the app that started this sidecar is gone, so a killed
# or crashed app does not leave an orphan backend running on its port.
if os.environ.get("GRIDSIGHT_PARENT_PID"):
    import threading as _threading
    import time as _time

    def _watch_parent(pid: int) -> None:
        while True:
            _time.sleep(2.0)
            try:
                os.kill(pid, 0)  # signal 0: existence check only
            except ProcessLookupError:
                logger.warning("desktop app (pid %s) is gone; backend exiting", pid)
                os._exit(0)
            except PermissionError:
                pass  # exists, owned by someone else

    _threading.Thread(target=_watch_parent, args=(int(os.environ["GRIDSIGHT_PARENT_PID"]),),
                      daemon=True, name="parent-watch").start()

# Copy ERROR+ log records into the agent-readable error buffer (GET /api/errors).
from lib import error_log  # noqa: E402
logging.getLogger().addHandler(error_log.BufferHandler())
logger.info("Logging initialised at level %s", _log_level_name)

import db  # noqa: E402 — must follow logging.basicConfig so S3 download failures are visible

# Module-level state singletons. These must be initialised before route
# modules import them at decorator-evaluation time.
from lib.state import storage  # noqa: E402,F401 — initializes storage handler (re-exported for backwards compat)
from lib.auth import require_api_key  # noqa: E402,F401 — re-exported for any code that imported it from app
from lib.responses import make_response  # noqa: E402,F401 — re-exported for backwards compat
from lib.extensions.registry import ExtensionRegistry  # noqa: E402
from lib.extensions.duckdb_engine import DuckDBEngine  # noqa: E402
from lib.extensions.storage_adapter import ExtensionStorageAdapter  # noqa: E402
from lib.compute import TorcManager  # noqa: E402
from lib.bulk_catalog import BulkCatalogManager  # noqa: E402
from lib.lineage import LineageManager  # noqa: E402
from lib.internal import sync_extension_data, seed_metadata_descriptions  # noqa: E402

db.init_db()


# ---------------------------------------------------------------------------
# Lifespan
# ---------------------------------------------------------------------------


@asynccontextmanager
async def lifespan(app: FastAPI):
    from gridsight.extensions import ExtensionContext, Capability

    # One lock to rule them all — SQLite session + DuckDB engine + every
    # extension's gateway all serialize on db._STATEMENT_LOCK. Two
    # separate locks deadlocked when a background ingest thread held
    # SQLite and wanted DuckDB while a chart request held DuckDB and
    # wanted SQLite.
    duckdb_engine = DuckDBEngine(lock=db._STATEMENT_LOCK)
    registry = ExtensionRegistry()
    lineage_manager = LineageManager(get_session=db.get_session)

    data_dir = os.environ.get("DATA_DIR", "./data")
    # Mount Semantic Bulk DuckDB Catalog (gs_bulk.scenarios + bulk_* views)
    # BEFORE extensions load so extensions like GAT discover all registered
    # bulk scenarios at startup.
    bulk_catalog = BulkCatalogManager(data_dir=data_dir)
    try:
        bulk_catalog.mount_duckdb(duckdb_engine.conn, duckdb_engine.lock)
    except Exception:
        logger.warning("Failed to mount Semantic Bulk DuckDB catalog", exc_info=True)
    app.state.bulk_catalog = bulk_catalog
    ext_config: dict = {}
    cfg_path = os.environ.get("GRIDSIGHT_EXTENSION_CONFIG") or os.path.join(
        data_dir, "extensions_config.json"
    )
    if cfg_path and os.path.isfile(cfg_path):
        try:
            import json as _json
            with open(cfg_path, encoding="utf-8") as fh:
                parsed = _json.load(fh)
            if isinstance(parsed, dict):
                ext_config = parsed
        except Exception:
            logger.warning("Failed to load extension config from %s", cfg_path, exc_info=True)

    context = ExtensionContext(
        data_dir=data_dir,
        config=ext_config,
        duckdb_conn=duckdb_engine.conn,
        duckdb_lock=duckdb_engine.lock,
        get_db_session=db.get_session,
    )
    registry.discover_and_load(context)

    # Built-in demo extensions get registered here. The graph-view
    # demo is intentionally commented out while the Graph panel is
    # disabled (see panelRegistry.jsx). Re-enable both together.
    # from lib.builtins.demo_graph import DemoGraphExtension
    # registry.register(DemoGraphExtension(), context)

    # Register DuckDB tables for extensions that declare the capability,
    # and create DATA_SOURCE lineage nodes for each registered table.
    for name, ext in registry.items():
        manifest = registry.get_manifest(name)
        if manifest and Capability.DUCKDB_TABLES in manifest.capabilities:
            duckdb_engine.register_extension(name, ext)
            for table_info in duckdb_engine.get_tables_for_extension(name):
                lineage_manager.record_data_source(
                    source_type="extension_table",
                    table_name=table_info.table_name,
                    extension_name=table_info.extension_name,
                    columns=table_info.columns,
                )

    # Re-register user-uploaded datasets (extension_name is NULL) into DuckDB
    # so they remain queryable after a restart. The DuckDB connection is
    # in-memory, but the dataset bytes persist via the storage backend.
    try:
        from models.orm import Dataset  # noqa: E402

        _sess = db.get_session()
        try:
            user_dsets = (
                _sess.query(Dataset).filter(Dataset.extension_name.is_(None)).all()
            )
        finally:
            _sess.close()
        for ds in user_dsets:
            if not ds.content_hash:
                continue
            try:
                raw = storage.read_file_bytes(ds.content_hash)
                duckdb_engine.register_user_dataset(
                    table=ds.name,
                    data=raw,
                    fmt="csv" if ds.format == "csv" else "parquet",
                    description=ds.description or "",
                )
            except Exception:
                logger.warning(
                    "Re-registering user dataset %s failed", ds.name, exc_info=True
                )
    except Exception:
        logger.warning("User-dataset re-registration pass failed", exc_info=True)

    sync_extension_data(registry)
    seed_metadata_descriptions(registry)
    lineage_manager.backfill_existing_perspectives()

    app.state.extension_registry = registry
    app.state.duckdb_engine = duckdb_engine
    app.state.extension_storage = ExtensionStorageAdapter(registry)
    torc_manager = TorcManager(data_dir=data_dir)
    import asyncio as _asyncio
    try:
        torc_manager.bind_event_loop(_asyncio.get_running_loop())
    except RuntimeError:
        pass
    app.state.torc_manager = torc_manager
    import lib.ai.tools as _ai_tools
    _ai_tools.EXTENSION_STORAGE = app.state.extension_storage
    _ai_tools.TORC_MANAGER = torc_manager
    _ai_tools.APP_STATE = app.state
    app.state.lineage_manager = lineage_manager

    yield

    torc_manager.stop_local_server()
    registry.shutdown_all()
    duckdb_engine.close()
    db.save_to_disk()
    # Push any S3-backed paths (DB_PATH, GAT_DB_PATH, …) back to the
    # bucket while boto3's threadpool is still alive. Calling this from
    # atexit doesn't work — Python tears down the executor first and
    # uploads fail with "cannot schedule new futures after interpreter
    # shutdown".
    from gridsight.extensions.storage import flush_pending
    flush_pending()


# ---------------------------------------------------------------------------
# FastAPI app
# ---------------------------------------------------------------------------


app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def record_error_responses(request, call_next):
    """Record every API response with status >= 400 for agents
    (GET /api/errors, MCP get_errors), with an excerpt of the body."""
    response = await call_next(request)
    path = request.url.path
    if (response.status_code >= 400 and path not in ("/api/errors", "/api/client-errors")
            and not path.startswith("/internal/capture/")):
        body = b""
        async for chunk in response.body_iterator:
            body += chunk
        from starlette.responses import Response as _Resp
        error_log.record(
            "http",
            f"{request.method} {path} -> {response.status_code}",
            {"query": str(request.url.query)[:500], "body": body[:2000].decode("utf-8", "replace")},
            level="error" if response.status_code >= 500 else "warning",
        )
        return _Resp(content=body, status_code=response.status_code,
                     headers=dict(response.headers), media_type=response.media_type)
    return response

# When running embedded in the Tauri desktop shell, the webview origin differs
# from the sidecar's localhost host, so the browser requires CORS. The flag is
# off by default — production deployments behind the Bun proxy are unaffected.
if os.environ.get("GRIDSIGHT_DESKTOP") == "1":
    from fastapi.middleware.cors import CORSMiddleware
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^(tauri://.*|http://(localhost|127\.0\.0\.1)(:\d+)?|https://tauri\.localhost)$",
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["*"],
    )


# ---------------------------------------------------------------------------
# Mount routers. Order matters when paths overlap — more-specific
# patterns must mount BEFORE the catch-all /api/{project}/{scenario}
# route in `misc`. Layers also has /api/layers/{layer_id}/paintings and
# /api/layers/{layer_id}/datasets that must be matched before the
# catch-all /api/layers/{project}/{scenario}, so we register them in
# the order the original app.py declared them.
# ---------------------------------------------------------------------------

from routes import (  # noqa: E402
    ai,
    bulk_catalog,
    category_maps,
    compare,
    datasets,
    extensions,
    geometry,
    layers,
    lineage,
    misc,
    perspectives,
    plugins,
    preferences,
    projects,
    sync,
    units,
    workflows,
)

# Desktop-only: MCP inject bridge. Excluded from container builds where
# GRIDSIGHT_DESKTOP is unset — the endpoint must never be reachable on a
# network-accessible deployment.
if os.environ.get("GRIDSIGHT_DESKTOP") == "1":
    from routes import internal  # noqa: E402
    app.include_router(internal.router)

# More-specific routers first; catch-all last.
from routes import errors as errors_routes  # noqa: E402
app.include_router(errors_routes.router)
app.include_router(projects.router)
app.include_router(geometry.router)
app.include_router(datasets.router)
app.include_router(layers.router)
app.include_router(category_maps.router)
app.include_router(plugins.router)
app.include_router(workflows.router)
app.include_router(bulk_catalog.router)
app.include_router(compare.router)
app.include_router(extensions.router)
app.include_router(perspectives.router)
app.include_router(preferences.router)
app.include_router(ai.router)
app.include_router(sync.router)
app.include_router(lineage.router)
app.include_router(units.router)
# /health + catch-all /api/{project}/{scenario} must be last — the
# catch-all would otherwise swallow any /api/<resource>/<id> request.
app.include_router(misc.router)
