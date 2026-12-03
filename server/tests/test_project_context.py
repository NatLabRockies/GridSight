"""Tests for Track 1 Item #3: Project-scoped agent context (project_context/) & memory isolation."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

AUTH_HEADERS = {"X-MyApp-ApiKey": os.environ.get("API_KEY", "test-key-abc123")}


def test_project_context_crud_external_link_and_strict_isolation(client, tmp_path, monkeypatch):
    """Verify PROJECT.md, scripts/, sql/, skills/, external repo linking, and zero cross-project bleed."""
    from lib.ai.chat import build_system_prompt
    from lib.ai.tools import ChatContext, execute_tool
    from lib.project_context import ProjectContextManager
    import lib.project_context as pc_mod
    import routes.projects as proj_routes

    mgr = ProjectContextManager(data_dir=tmp_path / "data")
    monkeypatch.setattr(pc_mod, "PROJECT_CONTEXT_MANAGER", mgr)
    monkeypatch.setattr(proj_routes, "PROJECT_CONTEXT_MANAGER", mgr)

    # 1. Populate Project A ("lane-county-nda") via REST API
    r_md = client.put(
        "/api/projects/lane-county-nda/context/file",
        headers=AUTH_HEADERS,
        json={
            "category": "brief",
            "filename": "PROJECT.md",
            "content": "# Lane County NDA Study\n- Feeder CH-CH has known meter exclusions.\n- AMI sign: FORWARD - REVERSE.",
        },
    )
    assert r_md.status_code == 200, r_md.text

    r_script = client.put(
        "/api/projects/lane-county-nda/context/file",
        headers=AUTH_HEADERS,
        json={
            "category": "scripts",
            "filename": "clean_epud_ami.py",
            "content": "def clean():\n    return 'epud-only-secret-logic'\n",
        },
    )
    assert r_script.status_code == 200, r_script.text

    r_sql = client.put(
        "/api/projects/lane-county-nda/context/file",
        headers=AUTH_HEADERS,
        json={
            "category": "sql",
            "filename": "feeder_kpis.sql",
            "content": "SELECT feeder_id, max(vee_net_value) FROM feeder_hourly_load GROUP BY 1;",
        },
    )
    assert r_sql.status_code == 200, r_sql.text

    # 2. Link Project B ("wecc-2035") to an external GitHub/GHE repo folder
    ext_repo = tmp_path / "gh_wecc_2035_repo"
    (ext_repo / "project_context" / "skills").mkdir(parents=True)
    (ext_repo / "project_context" / "PROJECT.md").write_text(
        "# WECC 2035 Bulk Study\n- ReEDS capacity expansion + Sienna PCM.\n",
        encoding="utf-8",
    )
    (ext_repo / "project_context" / "skills" / "validate_pcm.md").write_text(
        "# Validate PCM\nCheck curtailment & LMP spreads.\n",
        encoding="utf-8",
    )

    r_link = client.post(
        "/api/projects/wecc-2035/context/link",
        headers=AUTH_HEADERS,
        json={"path": str(ext_repo)},
    )
    assert r_link.status_code == 200, r_link.text
    assert r_link.json()["linked_external"] is True

    # 3. Path traversal is strictly rejected
    r_bad = client.get(
        "/api/projects/lane-county-nda/context/file",
        headers=AUTH_HEADERS,
        params={"category": "scripts", "filename": "../PROJECT.md"},
    )
    assert r_bad.status_code == 400

    # 4. Project-partitioned memory via REST & AI harness (zero cross-project bleed!)
    r_mem_a = client.post(
        "/api/memory",
        headers=AUTH_HEADERS,
        json={
            "project": "lane-county-nda",
            "name": "CH-CH outlier spike",
            "description": "Ignore 103M kW sensor spike on 2023-09-18",
            "memory_type": "insight",
            "content": {"feeder": "CH-CH"},
            "tags": ["epud", "scada"],
        },
    )
    assert r_mem_a.status_code == 200 and r_mem_a.json()["success"] is True

    r_mem_b = client.post(
        "/api/memory",
        headers=AUTH_HEADERS,
        json={
            "project": "wecc-2035",
            "name": "WECC winter peak",
            "description": "2012 weather year drives highest gas dispatch",
            "memory_type": "insight",
            "content": {"weather_year": 2012},
            "tags": ["pcm", "wecc"],
        },
    )
    assert r_mem_b.status_code == 200 and r_mem_b.json()["success"] is True

    # Searching Project A finds ONLY Project A's memory; Project B sees ZERO of A's
    hits_a = client.get(
        "/api/memory/search",
        headers=AUTH_HEADERS,
        params={"query": "spike", "project": "lane-county-nda"},
    ).json()
    assert len(hits_a) == 1 and hits_a[0]["name"] == "CH-CH outlier spike"

    hits_b_for_a = client.get(
        "/api/memory/search",
        headers=AUTH_HEADERS,
        params={"query": "spike", "project": "wecc-2035"},
    ).json()
    assert hits_b_for_a == []

    # 5. Built-in AI harness respects ChatContext.active_project automatically!
    registry = client.app.state.extension_registry
    engine = client.app.state.duckdb_engine
    ctx_a = ChatContext(conversation_id="c1", ai_model="test", active_project="lane-county-nda")
    ctx_b = ChatContext(conversation_id="c2", ai_model="test", active_project="wecc-2035")

    ai_ctx_a = json.loads(execute_tool("get_project_context", {}, engine, registry, chat_context=ctx_a))
    assert "Lane County NDA Study" in ai_ctx_a["project_md"]
    assert [s["name"] for s in ai_ctx_a["scripts"]] == ["clean_epud_ami.py"]
    assert [s["name"] for s in ai_ctx_a["sql"]] == ["feeder_kpis.sql"]

    ai_script = json.loads(
        execute_tool(
            "read_project_context_file",
            {"category": "scripts", "filename": "clean_epud_ami.py"},
            engine,
            registry,
            chat_context=ctx_a,
        )
    )
    assert "epud-only-secret-logic" in ai_script["content"]

    # Switching to Project B via ChatContext sees ONLY Project B's memory & skills
    ai_mem_b = json.loads(
        execute_tool("search_memory", {"query": ""}, engine, registry, chat_context=ctx_b)
    )
    assert [m["name"] for m in ai_mem_b] == ["WECC winter peak"]

    # 6. build_system_prompt mounts ONLY the active project's context and unloads the other
    prompt_a = build_system_prompt(registry, engine, active_project="lane-county-nda")
    assert "Lane County NDA Study" in prompt_a
    assert "clean_epud_ami.py" in prompt_a
    assert "CH-CH outlier spike" in prompt_a
    assert "WECC 2035 Bulk Study" not in prompt_a
    assert "validate_pcm.md" not in prompt_a

    prompt_b = build_system_prompt(registry, engine, active_project="wecc-2035")
    assert "WECC 2035 Bulk Study" in prompt_b
    assert "validate_pcm.md" in prompt_b
    assert "WECC winter peak" in prompt_b
    assert "Lane County NDA Study" not in prompt_b
    assert "clean_epud_ami.py" not in prompt_b
    assert "CH-CH outlier spike" not in prompt_b
