"""Project-scoped agent context (``project_context/``) & strict memory isolation.

Every project workspace may contain a ``project_context/`` directory — either
inside a linked GitHub/GHE project repository or managed under
``<DATA_DIR>/projects/<project>/project_context/``::

    project_context/
      PROJECT.md       # Project brief, data anomalies, sign conventions, assumptions
      memory.json      # Strictly project-scoped AI memories (never leaks across projects)
      scripts/         # Project-specific Python/Julia/R prep, QC & Torc scripts
      sql/             # Reusable DuckDB views & KPI queries for this project
      skills/          # Project-local agent runbooks (*.md)

Switching projects automatically unmounts Project A's brief, scripts, SQL,
skills, and memories before mounting Project B's.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import threading
import uuid
from typing import Any

_VALID_CATEGORIES = {"brief", "scripts", "sql", "skills"}
_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _sanitize_project_slug(project: str) -> str:
    raw = str(project or "").strip()
    if not raw:
        raise ValueError("project name is required")
    slug = _SLUG_RE.sub("_", raw).strip("._-")
    if not slug or slug in (".", ".."):
        raise ValueError(f"Invalid project name: {project!r}")
    return slug


def _safe_filename(filename: str) -> str:
    raw = str(filename or "").strip()
    if not raw:
        raise ValueError("filename is required")
    if "/" in raw or "\\" in raw or raw in (".", "..") or ".." in raw:
        raise ValueError(f"Unsafe filename (must be a single basename): {filename!r}")
    return raw


class ProjectContextManager:
    """Manages project-scoped ``project_context/`` directories and isolated memories."""

    def __init__(self, data_dir: str | Path | None = None) -> None:
        self._explicit_data_dir = Path(data_dir).expanduser() if data_dir else None
        self._lock = threading.RLock()

    @property
    def data_dir(self) -> Path:
        if self._explicit_data_dir is not None:
            return self._explicit_data_dir
        env_dir = os.environ.get("DATA_DIR")
        if env_dir:
            return Path(env_dir).expanduser()
        return Path(__file__).resolve().parents[2] / "data"

    @property
    def _registry_path(self) -> Path:
        return self.data_dir / "project_context_registry.json"

    def _load_links(self) -> dict[str, str]:
        p = self._registry_path
        if not p.is_file():
            return {}
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            return dict(data) if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _save_links(self, links: dict[str, str]) -> None:
        self._registry_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._registry_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(links, indent=2, sort_keys=True), encoding="utf-8")
        tmp.replace(self._registry_path)

    def resolve_context_dir(self, project: str) -> tuple[Path, bool]:
        """Return ``(context_dir, is_linked_external)`` for ``project``."""
        slug = _sanitize_project_slug(project)
        with self._lock:
            links = self._load_links()
            linked = links.get(project) or links.get(slug)
        if linked:
            p = Path(linked).expanduser().resolve()
            # Accept either the repo root (containing project_context/) or the
            # project_context/ folder itself.
            if p.name != "project_context":
                p = p / "project_context"
            return p, True
        return (self.data_dir / "projects" / slug / "project_context").resolve(), False

    def link_project_workspace(self, project: str, workspace_path: str | Path) -> dict[str, Any]:
        """Bind ``project`` to an external repo/folder's ``project_context/`` directory."""
        slug = _sanitize_project_slug(project)
        target = Path(workspace_path).expanduser().resolve()
        if not target.exists():
            raise FileNotFoundError(f"Workspace path does not exist: {target}")
        ctx_dir = target if target.name == "project_context" else (target / "project_context")
        ctx_dir.mkdir(parents=True, exist_ok=True)
        with self._lock:
            links = self._load_links()
            links[slug] = str(ctx_dir)
            if project != slug:
                links[project] = str(ctx_dir)
            self._save_links(links)
        return {
            "project": project,
            "context_dir": str(ctx_dir),
            "linked_external": True,
        }

    def unlink_project_workspace(self, project: str) -> dict[str, Any]:
        slug = _sanitize_project_slug(project)
        with self._lock:
            links = self._load_links()
            removed = links.pop(project, None) or links.pop(slug, None)
            self._save_links(links)
        return {"project": project, "unlinked": bool(removed)}

    def _category_path(self, ctx_dir: Path, category: str, filename: str | None = None) -> Path:
        cat = str(category or "").strip().lower()
        if cat not in _VALID_CATEGORIES:
            raise ValueError(
                f"Invalid category {category!r}; choose from {sorted(_VALID_CATEGORIES)}"
            )
        if cat == "brief":
            target = (ctx_dir / "PROJECT.md").resolve()
        else:
            safe = _safe_filename(filename or "")
            target = (ctx_dir / cat / safe).resolve()
        # Strict containment check
        ctx_resolved = ctx_dir.resolve()
        if target != ctx_resolved and ctx_resolved not in target.parents:
            raise ValueError("Resolved path escapes project_context directory")
        return target

    @staticmethod
    def _list_subdir(ctx_dir: Path, subdir: str) -> list[dict[str, Any]]:
        d = ctx_dir / subdir
        if not d.is_dir():
            return []
        entries: list[dict[str, Any]] = []
        for f in sorted(d.iterdir()):
            if f.is_file() and not f.name.startswith("."):
                entries.append(
                    {
                        "name": f.name,
                        "category": subdir,
                        "size_bytes": f.stat().st_size,
                    }
                )
        return entries

    # -- Context inspection & file I/O --

    def get_project_context(
        self,
        project: str,
        *,
        include_memory: bool = True,
        max_brief_chars: int = 8000,
    ) -> dict[str, Any]:
        ctx_dir, linked = self.resolve_context_dir(project)
        brief_path = ctx_dir / "PROJECT.md"
        brief = ""
        if brief_path.is_file():
            raw = brief_path.read_text(encoding="utf-8", errors="replace")
            brief = raw[:max_brief_chars]

        memories = self._load_memories(ctx_dir) if include_memory else []
        return {
            "project": project,
            "context_dir": str(ctx_dir),
            "linked_external": linked,
            "exists": ctx_dir.is_dir(),
            "project_md": brief,
            "scripts": self._list_subdir(ctx_dir, "scripts"),
            "sql": self._list_subdir(ctx_dir, "sql"),
            "skills": self._list_subdir(ctx_dir, "skills"),
            "memory_count": len(memories),
            "memories": memories[:20],
        }

    def read_context_file(
        self, project: str, category: str, filename: str = "PROJECT.md"
    ) -> dict[str, Any]:
        ctx_dir, _ = self.resolve_context_dir(project)
        target = self._category_path(ctx_dir, category, filename)
        if not target.is_file():
            raise FileNotFoundError(f"File not found in project '{project}': {category}/{filename}")
        return {
            "project": project,
            "category": category,
            "filename": target.name,
            "content": target.read_text(encoding="utf-8", errors="replace"),
            "size_bytes": target.stat().st_size,
        }

    def write_context_file(
        self, project: str, category: str, filename: str, content: str
    ) -> dict[str, Any]:
        ctx_dir, _ = self.resolve_context_dir(project)
        target = self._category_path(ctx_dir, category, filename)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(str(content), encoding="utf-8")
        return {
            "project": project,
            "category": category,
            "filename": target.name,
            "path": str(target),
            "size_bytes": target.stat().st_size,
        }

    # -- Strictly project-partitioned memory (memory.json) --

    @staticmethod
    def _memory_path(ctx_dir: Path) -> Path:
        return ctx_dir / "memory.json"

    def _load_memories(self, ctx_dir: Path) -> list[dict[str, Any]]:
        mp = self._memory_path(ctx_dir)
        if not mp.is_file():
            return []
        try:
            data = json.loads(mp.read_text(encoding="utf-8"))
            return list(data) if isinstance(data, list) else []
        except Exception:
            return []

    def _save_memories(self, ctx_dir: Path, items: list[dict[str, Any]]) -> None:
        ctx_dir.mkdir(parents=True, exist_ok=True)
        mp = self._memory_path(ctx_dir)
        tmp = mp.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(items, indent=2, default=str), encoding="utf-8")
        tmp.replace(mp)

    def save_project_memory(
        self,
        project: str,
        *,
        name: str,
        description: str = "",
        memory_type: str = "insight",
        content: dict[str, Any] | None = None,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        if not name:
            raise ValueError("name is required")
        ctx_dir, _ = self.resolve_context_dir(project)
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            items = self._load_memories(ctx_dir)
            entry = {
                "id": f"pmem_{uuid.uuid4().hex[:12]}",
                "project": project,
                "memory_type": memory_type,
                "name": name,
                "description": description,
                "content": content or {},
                "tags": list(tags or []),
                "created_at": now,
                "updated_at": now,
            }
            # Replace existing entry with same (name, memory_type) so updates stay tidy
            items = [
                m for m in items
                if not (m.get("name") == name and m.get("memory_type") == memory_type)
            ]
            items.insert(0, entry)
            self._save_memories(ctx_dir, items)
        return {
            "success": True,
            "memory_id": entry["id"],
            "project": project,
            "message": f"Saved '{name}' to project '{project}' memory (type={memory_type}).",
        }

    def search_project_memory(
        self,
        project: str,
        *,
        query: str = "",
        memory_type: str | None = None,
        limit: int = 10,
    ) -> list[dict[str, Any]]:
        ctx_dir, _ = self.resolve_context_dir(project)
        with self._lock:
            items = self._load_memories(ctx_dir)
        q_low = str(query or "").strip().lower()
        out: list[dict[str, Any]] = []
        for m in items:
            if memory_type and m.get("memory_type") != memory_type:
                continue
            if q_low:
                haystack = " ".join(
                    [
                        str(m.get("name", "")),
                        str(m.get("description", "")),
                        " ".join(str(t) for t in (m.get("tags") or [])),
                        json.dumps(m.get("content") or {}, default=str),
                    ]
                ).lower()
                if q_low not in haystack:
                    continue
            out.append(m)
            if len(out) >= max(1, min(int(limit or 10), 50)):
                break
        return out

    # -- System prompt injection --

    def render_prompt_section(self, project: str) -> str:
        """Render an isolated Markdown prompt block for ``project``, or ``''`` if empty."""
        try:
            ctx = self.get_project_context(project, include_memory=True, max_brief_chars=4000)
        except ValueError:
            return ""
        has_content = any(
            [
                ctx["project_md"].strip(),
                ctx["scripts"],
                ctx["sql"],
                ctx["skills"],
                ctx["memories"],
            ]
        )
        if not has_content:
            return ""

        lines = [
            f"\n## Active Project Context: `{project}` (Strictly Isolated)",
            f"The notes, scripts, SQL queries, skills, and memories below belong **exclusively to project `{project}`**. Do NOT carry them over if the user switches projects.",
        ]
        if ctx["project_md"].strip():
            lines.append("\n### PROJECT.md")
            lines.append(ctx["project_md"].strip())
        if ctx["scripts"]:
            names = ", ".join(f"`{s['name']}`" for s in ctx["scripts"][:20])
            lines.append(
                f"\n### Project Scripts (`scripts/`): {names} — inspect via `read_project_context_file(project='{project}', category='scripts', filename=...)`."
            )
        if ctx["sql"]:
            names = ", ".join(f"`{s['name']}`" for s in ctx["sql"][:20])
            lines.append(
                f"\n### Project SQL (`sql/`): {names} — inspect via `read_project_context_file(project='{project}', category='sql', filename=...)`."
            )
        if ctx["skills"]:
            names = ", ".join(f"`{s['name']}`" for s in ctx["skills"][:20])
            lines.append(
                f"\n### Project Skills / Runbooks (`skills/`): {names} — inspect via `read_project_context_file(project='{project}', category='skills', filename=...)`."
            )
        if ctx["memories"]:
            lines.append(f"\n### Project Memories ({ctx['memory_count']} saved for `{project}`)")
            for m in ctx["memories"][:8]:
                desc = f": {m['description']}" if m.get("description") else ""
                lines.append(f"- **{m['name']}** ({m.get('memory_type', 'insight')}){desc}")
        return "\n".join(lines)


PROJECT_CONTEXT_MANAGER = ProjectContextManager()
