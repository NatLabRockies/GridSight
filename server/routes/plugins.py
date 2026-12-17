"""Unified plugin catalog and generic install routes (/api/plugins)."""
from __future__ import annotations

import logging
import threading

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from lib.auth import require_api_key
from lib.compute import is_compute_enabled
from lib.plugins import install_plugin, list_available_plugins
from lib.responses import make_response

logger = logging.getLogger("gridsight.plugins")
router = APIRouter()


class InstallPluginBody(BaseModel):
    plugin: str
    version: str = "latest"
    archive_path: str | None = None
    download_url: str | None = None
    background: bool = False


@router.get("/api/plugins")
async def getAvailablePlugins(
    request: Request,
    kind: str | None = None,
    _=Depends(require_api_key),
):
    """List available and installed plugins (managed tools like Torc + Python extensions)."""
    return make_response({"plugins": list_available_plugins(request.app.state, kind=kind)})


@router.post("/api/plugins/install")
async def installPluginRoute(
    body: InstallPluginBody,
    request: Request,
    _=Depends(require_api_key),
):
    """Install any plugin by catalog name (e.g. 'torc', 'gat') or 3rd-party spec."""
    if not is_compute_enabled():
        raise HTTPException(
            403,
            "Plugin installation is only available in GridSight Desktop "
            "(set GRIDSIGHT_DESKTOP=1 or GRIDSIGHT_ENABLE_COMPUTE=1).",
        )
    app_state = request.app.state
    if body.background:
        def _bg() -> None:
            try:
                install_plugin(
                    app_state,
                    body.plugin,
                    version=body.version,
                    archive_path=body.archive_path,
                    download_url=body.download_url,
                )
            except Exception:
                logger.exception("Background install failed for plugin %s", body.plugin)

        threading.Thread(
            target=_bg,
            name=f"plugin-install-{body.plugin}",
            daemon=True,
        ).start()
        return make_response({"ok": True, "status": "installing", "plugin": body.plugin})

    try:
        result = install_plugin(
            app_state,
            body.plugin,
            version=body.version,
            archive_path=body.archive_path,
            download_url=body.download_url,
        )
        return make_response(result)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("Plugin install failed for %s", body.plugin)
        raise HTTPException(500, f"Install failed for '{body.plugin}': {e}")
