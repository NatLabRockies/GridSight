"""Domain-agnostic declarative Torc YAML workflow recipe loader and renderer.

Lets GridSight orchestrate external CLIs (e.g. R2X, r2x-profiles, OpFlow,
GAT ingest, OpenDSS) purely through YAML recipe files executed via Torc —
requiring zero GridSight extension code inside those external repositories.

Search roots (later entries override earlier ones on matching recipe name):
  1. ``$DATA_DIR/workflows/*.yaml`` (and ``*.yml``)
  2. ``$GRIDSIGHT_WORKFLOW_RECIPES_DIR/*.yaml`` (if env var is set)
  3. Any registered project workspace's ``project_context/workflows/*.yaml``
"""

from __future__ import annotations

import logging
import os
import re
import sys
from pathlib import Path
from typing import Any

import yaml

from gridsight.extensions import ComputeTarget, WorkflowBuildResult, WorkflowParameter

logger = logging.getLogger("gridsight.compute.yaml_recipes")

YAML_RECIPE_EXTENSION_ID = "recipes"
YAML_RECIPE_ALIASES = frozenset({"recipes", "yaml", "yaml_recipes"})

_PLACEHOLDER_RE = re.compile(r"\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}")


def _recipe_dirs(data_dir: str | Path, extra_dirs: list[str | Path] | None = None) -> list[Path]:
    dirs: list[Path] = [Path(data_dir).expanduser().resolve() / "workflows"]
    env_dir = (os.environ.get("GRIDSIGHT_WORKFLOW_RECIPES_DIR") or "").strip()
    if env_dir:
        for chunk in env_dir.split(os.pathsep):
            chunk = chunk.strip()
            if chunk:
                dirs.append(Path(chunk).expanduser().resolve())
    for d in extra_dirs or []:
        if d:
            dirs.append(Path(d).expanduser().resolve())
    return dirs


def _parse_parameters(raw_params: Any) -> list[WorkflowParameter]:
    params: list[WorkflowParameter] = []
    if not isinstance(raw_params, list):
        return params
    for entry in raw_params:
        if not isinstance(entry, dict) or not entry.get("name"):
            continue
        raw_opts = entry.get("options") if isinstance(entry.get("options"), list) else entry.get("choices")
        params.append(
            WorkflowParameter(
                name=str(entry["name"]),
                label=str(entry.get("label") or entry["name"]),
                type=str(entry.get("type") or "string"),
                default=entry.get("default"),
                required=bool(entry.get("required", False)),
                options=list(raw_opts) if isinstance(raw_opts, list) else [],
                description=str(entry.get("description") or ""),
            )
        )
    return params


def discover_yaml_recipes(
    data_dir: str | Path,
    extra_dirs: list[str | Path] | None = None,
) -> dict[str, dict[str, Any]]:
    """Discover and parse all declarative Torc YAML workflow recipes.

    Returns a dict keyed by recipe ``name``. Each value contains:
      - ``name``, ``display_name``, ``description``, ``domain``, ``category``
      - ``parameters``: list[WorkflowParameter]
      - ``torc``: raw Torc workflow dict template
      - ``target_project``, ``target_scenario``, ``output_dir``, ``workflow_name``
      - ``recipe_path``: str path to source YAML file
    """
    found: dict[str, dict[str, Any]] = {}
    for directory in _recipe_dirs(data_dir, extra_dirs=extra_dirs):
        if not directory.is_dir():
            continue
        files = sorted(
            [*directory.glob("*.yaml"), *directory.glob("*.yml")],
            key=lambda p: p.name.lower(),
        )
        for path in files:
            try:
                raw = yaml.safe_load(path.read_text(encoding="utf-8"))
            except Exception as exc:
                logger.warning("Failed to parse workflow recipe %s: %s", path, exc)
                continue
            if not isinstance(raw, dict):
                continue
            torc_block = raw.get("torc")
            if not isinstance(torc_block, dict) or not torc_block.get("jobs"):
                continue
            name = str(raw.get("name") or path.stem).strip()
            if not name:
                continue
            found[name] = {
                "name": name,
                "display_name": str(raw.get("display_name") or name),
                "description": str(raw.get("description") or ""),
                "domain": str(raw.get("domain") or "general"),
                "category": str(raw.get("category") or "cli"),
                "parameters": _parse_parameters(raw.get("parameters")),
                "torc": torc_block,
                "target_project": raw.get("target_project"),
                "target_scenario": raw.get("target_scenario"),
                "output_dir": raw.get("output_dir"),
                "workflow_name": raw.get("workflow_name"),
                "metadata": dict(raw.get("metadata") or {}),
                "recipe_path": str(path),
            }
    return found


def list_yaml_recipe_templates(
    data_dir: str | Path,
    extra_dirs: list[str | Path] | None = None,
) -> list[dict[str, Any]]:
    """Return recipe templates formatted identically to extension workflow templates."""
    from dataclasses import asdict

    recipes = discover_yaml_recipes(data_dir, extra_dirs=extra_dirs)
    out: list[dict[str, Any]] = []
    for name in sorted(recipes.keys()):
        r = recipes[name]
        out.append(
            {
                "extension": YAML_RECIPE_EXTENSION_ID,
                "extension_display_name": "Torc YAML Recipes",
                "source": "yaml_recipe",
                "name": r["name"],
                "display_name": r["display_name"],
                "description": r["description"],
                "domain": r["domain"],
                "category": r["category"],
                "recipe_path": r["recipe_path"],
                "parameters": [asdict(p) for p in r["parameters"]],
            }
        )
    return out


def _coerce_param(param: WorkflowParameter, value: Any) -> Any:
    if value is None or value == "":
        return param.default
    if param.type == "integer":
        return int(value)
    if param.type == "number":
        return float(value)
    if param.type == "boolean":
        if isinstance(value, bool):
            return value
        return str(value).strip().lower() in ("1", "true", "yes", "on")
    return value


def _render_value(obj: Any, ctx: dict[str, Any]) -> Any:
    if isinstance(obj, str):
        # If the entire string is a single placeholder, preserve non-string scalar types
        exact = _PLACEHOLDER_RE.fullmatch(obj.strip())
        if exact and exact.group(1) in ctx and obj == obj.strip():
            return ctx[exact.group(1)]

        def _repl(match: re.Match[str]) -> str:
            key = match.group(1)
            if key not in ctx:
                raise ValueError(f"Unknown template variable '{{{{{key}}}}}' in workflow recipe")
            val = ctx[key]
            return "" if val is None else str(val)

        return _PLACEHOLDER_RE.sub(_repl, obj)
    if isinstance(obj, list):
        return [_render_value(item, ctx) for item in obj]
    if isinstance(obj, dict):
        return {k: _render_value(v, ctx) for k, v in obj.items()}
    return obj


def build_yaml_recipe_workflow(
    recipe_name: str,
    params: dict[str, Any],
    target: ComputeTarget,
    *,
    data_dir: str | Path,
    run_id: str = "",
    extra_dirs: list[str | Path] | None = None,
) -> WorkflowBuildResult:
    """Resolve parameters and render a declarative YAML recipe into a WorkflowBuildResult."""
    recipes = discover_yaml_recipes(data_dir, extra_dirs=extra_dirs)
    if recipe_name not in recipes:
        raise KeyError(f"YAML workflow recipe '{recipe_name}' not found")
    recipe = recipes[recipe_name]

    resolved: dict[str, Any] = {}
    provided = dict(params or {})
    for spec in recipe["parameters"]:
        raw_val = provided.get(spec.name)
        val = _coerce_param(spec, raw_val)
        if spec.required and (val is None or val == ""):
            raise ValueError(f"Missing required parameter '{spec.name}' for recipe '{recipe_name}'")
        if spec.options and val is not None and val not in spec.options and str(val) not in [str(o) for o in spec.options]:
            raise ValueError(
                f"Parameter '{spec.name}' must be one of {spec.options!r}, got {val!r}"
            )
        resolved[spec.name] = val

    # Pass through any extra params not explicitly listed in recipe.parameters
    for k, v in provided.items():
        if k not in resolved:
            resolved[k] = v

    # Built-in runtime context variables
    ctx: dict[str, Any] = {
        **resolved,
        "work_dir": str(target.work_dir or ""),
        "data_dir": str(Path(data_dir).expanduser().resolve()),
        "run_id": run_id,
        "target": target.name,
        "gridsight_python": sys.executable,
        "server_dir": str(Path(__file__).resolve().parents[2]),
    }

    rendered_torc = _render_value(recipe["torc"], ctx)
    wf_name_tpl = recipe.get("workflow_name") or rendered_torc.get("name") or recipe_name
    workflow_name = str(_render_value(wf_name_tpl, ctx))
    rendered_torc["name"] = workflow_name

    target_project = (
        str(_render_value(recipe["target_project"], ctx))
        if recipe.get("target_project")
        else (str(resolved["project"]) if resolved.get("project") else None)
    )
    target_scenario = (
        str(_render_value(recipe["target_scenario"], ctx))
        if recipe.get("target_scenario")
        else (str(resolved["scenario"]) if resolved.get("scenario") else None)
    )
    output_dir = (
        str(_render_value(recipe["output_dir"], ctx))
        if recipe.get("output_dir")
        else str(target.work_dir or "")
    )
    meta = {
        **recipe.get("metadata", {}),
        "source": "yaml_recipe",
        "recipe_name": recipe_name,
        "recipe_path": recipe["recipe_path"],
        "domain": recipe["domain"],
        "category": recipe["category"],
    }

    return WorkflowBuildResult(
        workflow_name=workflow_name,
        torc_spec=rendered_torc,
        output_dir=output_dir,
        target_project=target_project,
        target_scenario=target_scenario,
        metadata=meta,
    )
