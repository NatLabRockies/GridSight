"""
ExtensionRegistry — discovers, loads, and manages GridSight extensions.
"""

from __future__ import annotations

from dataclasses import replace
import importlib.metadata
import logging
import os
import re
from typing import Any, Iterator

from gridsight.extensions import (
    ExtensionManifest,
    GridSightExtensionBase,
    ExtensionContext,
)

logger = logging.getLogger(__name__)

ENTRY_POINT_GROUP = "gridsight.extensions"


def _resolve_extension_config(name: str, base_config: dict[str, Any] | None) -> dict[str, Any]:
    """Build per-extension config from global config, per-extension section, and env vars.

    Supports:
    - ``base_config["*"]``: global defaults applied to all extensions
    - ``base_config[name]`` (and normalized ``name.replace("-", "_")``): extension section
    - Flat top-level non-dict entries in ``base_config`` (for tests/callers passing a flat dict)
    - Environment variables ``GRIDSIGHT_EXT_<EXT_UPPER>_<KEY>=value`` (lowercased key)
    """
    resolved: dict[str, Any] = {}
    cfg = base_config if isinstance(base_config, dict) else {}

    # Preserve flat keys passed directly in unit tests
    for k, v in cfg.items():
        if k != "*" and not isinstance(v, dict):
            resolved[k] = v

    if isinstance(cfg.get("*"), dict):
        resolved.update(cfg["*"])

    for key in (name, name.replace("-", "_")):
        if isinstance(cfg.get(key), dict):
            resolved.update(cfg[key])

    slug = re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_").upper()
    prefix = f"GRIDSIGHT_EXT_{slug}_"
    for env_key, env_val in os.environ.items():
        if env_key.startswith(prefix) and len(env_key) > len(prefix):
            resolved[env_key[len(prefix):].lower()] = env_val

    return resolved


class ExtensionRegistry:
    """Central registry for all discovered extensions."""

    def __init__(self) -> None:
        self._extensions: dict[str, GridSightExtensionBase] = {}
        self._manifests: dict[str, ExtensionManifest] = {}

    # -- Discovery & lifecycle --

    def discover_and_load(self, context: ExtensionContext) -> None:
        """Discover extensions via entry_points and initialize them."""
        eps = importlib.metadata.entry_points()
        # Python 3.12+: eps is a SelectableGroups, filter by group
        group_eps = eps.select(group=ENTRY_POINT_GROUP)

        for ep in group_eps:
            try:
                ext_class = ep.load()
                ext: GridSightExtensionBase = ext_class()
                manifest = ext.get_manifest()

                if manifest.name in self._extensions:
                    logger.warning(
                        "Duplicate extension name %r from %s — skipping",
                        manifest.name,
                        ep.value,
                    )
                    continue

                ext_cfg = _resolve_extension_config(manifest.name, context.config)
                creds_specs = getattr(manifest, "credentials", None) or []
                if creds_specs and getattr(context, "data_dir", None):
                    from lib.secrets import ExtensionSecretStore

                    ext_cfg = dict(ext_cfg)
                    ext_cfg["credentials"] = ExtensionSecretStore(context.data_dir).resolve_for_extension(
                        manifest.name, creds_specs
                    )
                ext_context = replace(context, config=ext_cfg)
                ext.on_startup(ext_context)
                self._extensions[manifest.name] = ext
                self._manifests[manifest.name] = manifest
                self._sync_extension_tools(ext, manifest)
                logger.info(
                    "Loaded extension: %s v%s (%s)",
                    manifest.display_name,
                    manifest.version,
                    manifest.name,
                )
            except Exception:
                logger.exception("Failed to load extension from %s", ep.value)

        logger.info("Extension discovery complete: %d loaded", len(self._extensions))

    def register(self, ext: GridSightExtensionBase, context: ExtensionContext) -> None:
        """Register a directly-instantiated extension (no entry_point).

        Used for built-in demo extensions that ship inside the server
        package so the app has *something* to show before any external
        extension is installed.
        """
        manifest = ext.get_manifest()
        if manifest.name in self._extensions:
            logger.warning("Extension %r already registered; ignoring", manifest.name)
            return
        ext_cfg = _resolve_extension_config(manifest.name, context.config)
        creds_specs = getattr(manifest, "credentials", None) or []
        if creds_specs and getattr(context, "data_dir", None):
            from lib.secrets import ExtensionSecretStore

            ext_cfg = dict(ext_cfg)
            ext_cfg["credentials"] = ExtensionSecretStore(context.data_dir).resolve_for_extension(
                manifest.name, creds_specs
            )
        ext_context = replace(context, config=ext_cfg)
        ext.on_startup(ext_context)
        self._extensions[manifest.name] = ext
        self._manifests[manifest.name] = manifest
        self._sync_extension_tools(ext, manifest)
        logger.info(
            "Registered built-in extension: %s v%s (%s)",
            manifest.display_name, manifest.version, manifest.name,
        )

    def _sync_extension_tools(
        self, ext: GridSightExtensionBase, manifest: ExtensionManifest
    ) -> int:
        """Auto-register an extension's `Capability.TOOLS` into `UNIFIED_TOOLS`."""
        from gridsight.extensions import Capability
        from lib.tools import UNIFIED_TOOLS

        UNIFIED_TOOLS.unregister_extension(manifest.name)
        if Capability.TOOLS not in manifest.capabilities:
            return 0
        registered = 0
        try:
            tool_specs = ext.list_tools() or []
        except Exception:
            logger.exception("Failed to list tools for extension %s", manifest.name)
            return 0

        for spec in tool_specs:
            tname = getattr(spec, "name", None) or (spec.get("name") if isinstance(spec, dict) else None)
            tdesc = getattr(spec, "description", None) or (spec.get("description") if isinstance(spec, dict) else "")
            tparams = (
                getattr(spec, "parameters", None)
                or getattr(spec, "input_schema", None)
                or (spec.get("parameters") if isinstance(spec, dict) else None)
                or {"type": "object", "properties": {}}
            )
            if not tname:
                continue

            def _make_handler(target_ext: GridSightExtensionBase, target_tool: str):
                def _handler(arguments: dict[str, Any], _ctx: dict[str, Any]) -> str:
                    import json as _json

                    res = target_ext.call_tool(target_tool, arguments or {})
                    return _json.dumps(
                        {"extension": manifest.name, "tool": target_tool, "result": res},
                        default=str,
                    )
                return _handler

            try:
                UNIFIED_TOOLS.register_extension_tool(
                    extension=manifest.name,
                    name=str(tname),
                    description=str(tdesc or f"Tool {tname}"),
                    parameters=tparams if isinstance(tparams, dict) else {"type": "object", "properties": {}},
                    handler=_make_handler(ext, str(tname)),
                )
                registered += 1
            except Exception:
                logger.exception(
                    "Failed to register extension tool %s.%s in UNIFIED_TOOLS",
                    manifest.name,
                    tname,
                )
        return registered

    def shutdown_all(self) -> None:
        from lib.tools import UNIFIED_TOOLS

        for name, ext in self._extensions.items():
            try:
                UNIFIED_TOOLS.unregister_extension(name)
                ext.on_shutdown()
            except Exception:
                logger.exception("Error shutting down extension %s", name)

    # -- Accessors --

    def get(self, name: str) -> GridSightExtensionBase | None:
        return self._extensions.get(name)

    def get_manifest(self, name: str) -> ExtensionManifest | None:
        return self._manifests.get(name)

    def list_manifests(self) -> list[ExtensionManifest]:
        return list(self._manifests.values())

    def list_domains(self) -> dict[str, Any]:
        """Group loaded extensions by composable domain and overlay scope."""
        domains: dict[str, dict[str, Any]] = {}
        overlays: list[dict[str, Any]] = []
        standalone: list[dict[str, Any]] = []

        for m in self._manifests.values():
            summary = {
                "name": m.name,
                "display_name": m.display_name,
                "version": m.version,
                "capabilities": [c.value for c in m.capabilities],
                "domain": getattr(m, "domain", None),
                "contributes_to_domain": getattr(m, "contributes_to_domain", None),
                "scope": getattr(m, "scope", "project") or "project",
            }
            if summary["scope"] == "overlay":
                overlays.append(summary)
                continue
            dom = summary["domain"] or summary["contributes_to_domain"]
            if dom:
                entry = domains.setdefault(
                    dom, {"domain": dom, "base": None, "contributors": []}
                )
                if summary["domain"] == dom:
                    entry["base"] = summary
                else:
                    entry["contributors"].append(summary)
            else:
                standalone.append(summary)

        return {
            "domains": list(domains.values()),
            "overlays": overlays,
            "standalone": standalone,
        }

    def list_ui_panels(
        self, project: str | None = None, scenario: str | None = None
    ) -> list[dict[str, Any]]:
        """Collect all declared ``Capability.UI_PANELS`` specs across loaded extensions."""
        from dataclasses import asdict
        from gridsight.extensions import Capability

        panels: list[dict[str, Any]] = []
        for name, ext in self._extensions.items():
            m = self._manifests.get(name)
            if not m or Capability.UI_PANELS not in m.capabilities:
                continue
            try:
                specs = ext.list_ui_panels(project=project, scenario=scenario)
            except Exception:
                logger.exception("list_ui_panels failed for extension %s", name)
                continue
            for spec in specs:
                d = asdict(spec)
                d["extension"] = name
                d["domain"] = getattr(m, "domain", None) or getattr(
                    m, "contributes_to_domain", None
                )
                panels.append(d)
        return panels

    def items(self) -> Iterator[tuple[str, GridSightExtensionBase]]:
        yield from self._extensions.items()

    def __len__(self) -> int:
        return len(self._extensions)
