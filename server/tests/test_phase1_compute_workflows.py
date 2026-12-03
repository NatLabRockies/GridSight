"""Phase 1 tests: one-click Torc installer, Compute Targets, Capability.WORKFLOWS,
Capability.TOOLS, workflow execution -> auto-refresh loop, and AI harness wiring.
"""
from __future__ import annotations

import json
import os
import stat
import sys
import tarfile
import time
from pathlib import Path

import yaml

from tests.conftest import AUTH_HEADERS
from gridsight.extensions import (
    Capability,
    ComputeTarget,
    DuckDBTableInfo,
    ExtensionContext,
    ExtensionManifest,
    ExtensionProject,
    ExtensionScenario,
    ExtensionToolSpec,
    GridSightExtensionBase,
    WorkflowBuildResult,
    WorkflowParameter,
    WorkflowTemplate,
)
from lib.ai.tools import execute_tool
from lib.compute import TorcManager
from lib.extensions.registry import ExtensionRegistry


def _make_fake_torc_archive(tmp_path: Path) -> Path:
    """Create a .tar.gz with realistic mock `torc` and `torc-server` Python scripts
    so tests exercise the real installer, server startup, CLI create/run, and auto-refresh
    without needing network access."""
    py = sys.executable
    stage = tmp_path / "torc_pkg"
    stage.mkdir(parents=True, exist_ok=True)

    # Minimal HTTP server responding to /torc-service/v1/workflows, /jobs, /results
    torc_server_script = stage / "torc-server"
    torc_server_script.write_text(
        f"""#!{py}
import argparse, json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("cmd")
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=8088)
parser.add_argument("--database", default="")
args, _ = parser.parse_known_args()

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        if "/jobs" in self.path:
            payload = {{"items": [{{"id": 1, "name": "step_1", "status": "completed"}}]}}
        else:
            payload = {{"items": []}}
        self.wfile.write(json.dumps(payload).encode())
    def log_message(self, *a):
        pass

HTTPServer((args.host, args.port), Handler).serve_forever()
""",
        encoding="utf-8",
    )

    # Mock `torc` CLI: supports `--version`, `create <yaml>`, `run <wf_id>`, `workflows reset-status`
    torc_cli_script = stage / "torc"
    torc_cli_script.write_text(
        f"""#!{py}
import json, pathlib, subprocess, sys, yaml

args = sys.argv[1:]
if "--version" in args:
    print("torc 0.99.0-test")
    sys.exit(0)

# Strip global options (--url X, -f json)
clean = []
i = 0
while i < len(args):
    if args[i] in ("--url", "-f", "--format"):
        i += 2
    else:
        clean.append(args[i])
        i += 1

cmd = clean[0] if clean else ""
state_file = pathlib.Path.cwd() / ".mock_torc_spec.txt"
if cmd == "create":
    spec_path = pathlib.Path(clean[1]).resolve()
    spec_path.parent.joinpath(".mock_wf_spec").write_text(str(spec_path))
    print(json.dumps({{"workflow_id": 42, "status": "created"}}))
    sys.exit(0)

if cmd == "run":
    spec_path = pathlib.Path.cwd() / "workflow.yaml"
    spec = yaml.safe_load(spec_path.read_text())
    for job in spec.get("jobs", []):
        print(f"Running job {{job['name']}}")
        rc = subprocess.call(job["command"], shell=True)
        if rc != 0:
            sys.exit(rc)
    print("Workflow completed")
    sys.exit(0)

if cmd == "workflows" and len(clean) > 1 and clean[1] == "reset-status":
    print(json.dumps({{"reset": True}}))
    sys.exit(0)

sys.exit(1)
""",
        encoding="utf-8",
    )

    for p in (torc_server_script, torc_cli_script):
        p.chmod(p.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    archive = tmp_path / "torc-test.tar.gz"
    with tarfile.open(archive, "w:gz") as tf:
        tf.add(torc_server_script, arcname="torc-server")
        tf.add(torc_cli_script, arcname="torc")
    return archive


class _ComputeExtension(GridSightExtensionBase):
    def __init__(self, marker_file: Path):
        self.marker_file = marker_file
        self.completed_runs: list[dict] = []
        self.refresh_count = 0

    def get_manifest(self) -> ExtensionManifest:
        return ExtensionManifest(
            name="phase1-compute",
            display_name="Phase 1 Compute Ext",
            version="0.1.0",
            capabilities=[
                Capability.DATA_PROVIDER,
                Capability.DUCKDB_TABLES,
                Capability.WORKFLOWS,
                Capability.TOOLS,
            ],
        )

    def on_refresh(self) -> None:
        self.refresh_count += 1

    def on_workflow_completed(self, run_info: dict) -> None:
        self.completed_runs.append(run_info)
        self.on_refresh()

    def list_projects(self):
        return [ExtensionProject(name="demo", display_name="Demo")]

    def list_scenarios(self, project: str):
        scenarios = ["base"]
        if self.marker_file.is_file():
            scenarios.append(self.marker_file.read_text().strip())
        return [ExtensionScenario(name=s, display_name=s, project_name=project) for s in scenarios]

    def register_duckdb_tables(self, conn):
        val = self.marker_file.read_text().strip() if self.marker_file.is_file() else "none"
        conn.execute(
            f"CREATE OR REPLACE VIEW ext_phase1_compute.status AS SELECT '{val}' AS marker"
        )
        return [
            DuckDBTableInfo(
                table_name="ext_phase1_compute.status",
                description="Marker view",
                columns=[{"name": "marker", "type": "VARCHAR", "description": ""}],
                extension_name="phase1-compute",
            )
        ]

    def list_workflow_templates(self):
        return [
            WorkflowTemplate(
                name="write_marker",
                display_name="Write Marker Scenario",
                description="Writes a scenario marker file and refreshes GridSight.",
                parameters=[
                    WorkflowParameter(
                        name="scenario_name",
                        label="Scenario Name",
                        type="string",
                        default="run-after-torc",
                        required=True,
                    ),
                ],
                supported_targets=["local", "gila"],
            )
        ]

    def build_workflow(self, template_name: str, params: dict, target: ComputeTarget):
        assert template_name == "write_marker"
        scen = params.get("scenario_name") or "run-after-torc"
        py = sys.executable
        cmd = (
            f'"{py}" -c "import pathlib; '
            f"pathlib.Path({str(self.marker_file)!r}).write_text({scen!r})\""
        )
        return WorkflowBuildResult(
            workflow_name=f"Write {scen}",
            torc_spec={
                "name": f"write_{scen}",
                "jobs": [{"name": "step_1", "command": cmd}],
            },
            output_dir=str(self.marker_file.parent),
            target_project="demo",
            target_scenario=scen,
        )

    def list_tools(self):
        return [
            ExtensionToolSpec(
                name="echo_marker",
                description="Return current marker status.",
                parameters={
                    "type": "object",
                    "properties": {"prefix": {"type": "string"}},
                },
            )
        ]

    def call_tool(self, tool_name: str, arguments: dict):
        if tool_name == "echo_marker":
            val = self.marker_file.read_text().strip() if self.marker_file.is_file() else "empty"
            prefix = arguments.get("prefix", "")
            return {"marker": f"{prefix}{val}"}
        raise KeyError(tool_name)


def test_torc_one_click_install_workflow_submit_and_auto_refresh(client, tmp_path, monkeypatch):
    """End-to-end Phase 1 test: install Torc from archive, register compute target,
    submit extension workflow, wait for Torc completion, verify automatic hot-reload
    and extension tools via both REST and the built-in AI harness."""
    # Isolate TorcManager inside tmp_path so test doesn't touch host PATH/data
    monkeypatch.setenv("GRIDSIGHT_DESKTOP", "1")
    monkeypatch.delenv("TORC_BIN", raising=False)
    monkeypatch.delenv("TORC_SERVER_BIN", raising=False)
    monkeypatch.delenv("TORC_DASH_BIN", raising=False)
    monkeypatch.delenv("TORC_API_URL", raising=False)

    orig_mgr = client.app.state.torc_manager
    mgr = TorcManager(data_dir=str(tmp_path / "gridsight_data"))
    client.app.state.torc_manager = mgr

    import lib.ai.tools as ai_tools

    orig_ai_mgr = ai_tools.TORC_MANAGER
    ai_tools.TORC_MANAGER = mgr

    marker = tmp_path / "marker.txt"
    ext = _ComputeExtension(marker)
    registry: ExtensionRegistry = client.app.state.extension_registry
    engine = client.app.state.duckdb_engine
    registry.register(ext, ExtensionContext(data_dir=str(tmp_path)))
    engine.register_extension("phase1-compute", ext)

    try:
        # 1. List available plugins via REST + AI harness, then install Torc via generic /api/plugins/install
        r_plugs = client.get("/api/plugins", headers=AUTH_HEADERS)
        assert r_plugs.status_code == 200, r_plugs.text
        plug_names = {p["name"] for p in r_plugs.json()["plugins"]}
        assert {"torc", "gat", "nlr-flf", "seds", "phase1-compute"} <= plug_names

        ai_plugs = json.loads(execute_tool("list_available_plugins", {}, engine, registry))
        assert any(p["name"] == "torc" and p["installed"] is False for p in ai_plugs["plugins"])

        archive = _make_fake_torc_archive(tmp_path)
        r_inst = client.post(
            "/api/plugins/install",
            headers=AUTH_HEADERS,
            json={
                "plugin": "torc",
                "version": "v0.99.0-test",
                "archive_path": str(archive),
                "background": False,
            },
        )
        assert r_inst.status_code == 200, r_inst.text
        inst_res = r_inst.json()
        assert inst_res["ok"] is True
        assert inst_res["plugin"] == "torc"
        assert inst_res["installed"] is True
        assert inst_res["source"] == "managed"
        assert "0.99.0-test" in (inst_res["version"] or "")
        assert inst_res["requires_restart"] is False

        # 2. Upsert a GILA HPC compute target alongside local
        r_tgt = client.post(
            "/api/compute/targets",
            headers=AUTH_HEADERS,
            json={
                "name": "gila",
                "kind": "slurm",
                "torc_url": "http://gila-torc.internal:8080/torc-service/v1",
                "hpc_profile": "gila",
            },
        )
        assert r_tgt.status_code == 200, r_tgt.text
        targets = client.get("/api/compute/targets", headers=AUTH_HEADERS).json()["targets"]
        assert {t["name"] for t in targets} >= {"local", "gila"}

        # 3. Discover workflow templates via REST & built-in AI harness
        r_tmpls = client.get(
            "/api/workflows/templates",
            params={"extension": "phase1-compute"},
            headers=AUTH_HEADERS,
        )
        assert r_tmpls.status_code == 200, r_tmpls.text
        assert [t["name"] for t in r_tmpls.json()["templates"]] == ["write_marker"]

        ai_tmpls = json.loads(
            execute_tool("list_workflow_templates", {"extension": "phase1-compute"}, engine, registry)
        )
        assert len(ai_tmpls["templates"]) == 1

        # 4. Submit workflow -> Torc runs job -> auto-refreshes extension + DuckDB
        r_sub = client.post(
            "/api/workflows/submit",
            headers=AUTH_HEADERS,
            json={
                "extension": "phase1-compute",
                "template": "write_marker",
                "params": {"scenario_name": "smartds-forecast-5yr"},
                "target": "local",
            },
        )
        assert r_sub.status_code == 200, r_sub.text
        run_id = r_sub.json()["run_id"]
        assert r_sub.json()["torc_workflow_id"] == 42

        # Wait via the Phase 2 /wait endpoint instead of manual polling
        r_wait = client.get(
            f"/api/workflows/runs/{run_id}/wait",
            params={"timeout": 15.0},
            headers=AUTH_HEADERS,
        )
        assert r_wait.status_code == 200, r_wait.text
        detail = r_wait.json()
        assert detail["timed_out"] is False
        assert detail["status"] == "completed", detail
        assert detail["refreshed"] is True
        assert detail.get("lineage_node_id") is not None
        assert len(ext.completed_runs) == 1
        assert ext.refresh_count >= 1
        assert any(j["name"] == "step_1" for j in detail["jobs"])

        # LineageManager must have recorded a WORKFLOW transform node for this Torc run
        r_lin = client.get(
            f"/api/lineage/node/{detail['lineage_node_id']}",
            headers=AUTH_HEADERS,
        )
        assert r_lin.status_code == 200, r_lin.text
        wf_node = r_lin.json()
        assert wf_node["id"] == detail["lineage_node_id"]
        assert wf_node["transform_kind"] == "workflow"
        assert json.loads(wf_node["content_json"])["torc_workflow_id"] == 42

        # Compute guardrail: ChatContext(max_workflow_runs=1) blocks excess submissions
        from lib.ai.tools import ChatContext

        guarded_ctx = ChatContext(
            conversation_id="guard-test",
            ai_model="test-local",
            autonomous=True,
            max_workflow_runs=0,
        )
        blocked = json.loads(
            execute_tool(
                "submit_workflow",
                {
                    "extension": "phase1-compute",
                    "template": "write_marker",
                    "params": {"scenario_name": "should-block"},
                },
                engine,
                registry,
                chat_context=guarded_ctx,
            )
        )
        assert "guardrail" in blocked["error"].lower()

        # DuckDB view must have auto-refreshed with the newly produced scenario!
        rq = client.post(
            "/api/query",
            headers=AUTH_HEADERS,
            json={"sql": "SELECT marker FROM ext_phase1_compute.status", "format": "json"},
        )
        assert rq.status_code == 200, rq.text
        assert rq.json() == [{"marker": "smartds-forecast-5yr"}]

        # 5. Extension tools work via REST and built-in AI harness
        r_tool = client.post(
            "/api/extensions/phase1-compute/tools/echo_marker",
            headers=AUTH_HEADERS,
            json={"arguments": {"prefix": "ok:"}},
        )
        assert r_tool.status_code == 200, r_tool.text
        assert r_tool.json()["result"] == {"marker": "ok:smartds-forecast-5yr"}

        ai_tool = json.loads(
            execute_tool(
                "call_extension_tool",
                {
                    "extension": "phase1-compute",
                    "tool": "echo_marker",
                    "arguments": {"prefix": "ai:"},
                },
                engine,
                registry,
            )
        )
        assert ai_tool["result"] == {"marker": "ai:smartds-forecast-5yr"}

        # 6. Headless AI harness parity for Torc lifecycle & target config
        ai_target = json.loads(
            execute_tool(
                "upsert_compute_target",
                {
                    "name": "gila-ai",
                    "kind": "slurm",
                    "torc_url": "http://gila.internal:8080/torc-service/v1",
                    "hpc_profile": "gila",
                },
                engine,
                registry,
            )
        )
        assert ai_target["name"] == "gila-ai"

        ai_stop = json.loads(execute_tool("stop_local_torc", {}, engine, registry))
        assert ai_stop["server_running"] is False

        ai_start = json.loads(execute_tool("start_local_torc", {}, engine, registry))
        assert ai_start["status"]["server_running"] is True

        # 7. Phase 3: test_compute_target, delete_target, and compact artifact sync
        r_test_local = client.post("/api/compute/targets/local/test", headers=AUTH_HEADERS)
        assert r_test_local.status_code == 200, r_test_local.text
        assert r_test_local.json()["ok"] is True

        # Create a simulated remote output dir with compact Parquet/JSON + large raw log
        remote_stage = tmp_path / "remote_stage" / "gila-case"
        remote_stage.mkdir(parents=True, exist_ok=True)
        (remote_stage / "manifest.json").write_text(json.dumps({"project": "demo"}))
        (remote_stage / "raw_solver_dump.bin").write_bytes(b"huge-raw-data")
        mgr._runs[run_id]["output_dir"] = str(remote_stage)

        r_sync = client.post(f"/api/workflows/runs/{run_id}/sync", headers=AUTH_HEADERS)
        assert r_sync.status_code == 200, r_sync.text
        sync_res = r_sync.json()
        assert sync_res["refreshed"] is True
        assert "manifest.json" in sync_res["synced_files"]
        assert "raw_solver_dump.bin" not in sync_res["synced_files"]

        r_del = client.delete("/api/compute/targets/gila-ai", headers=AUTH_HEADERS)
        assert r_del.status_code == 200, r_del.text
        assert r_del.json()["deleted"] == "gila-ai"

        # 8. Per-project HPC accounts + precedence + upsert preservation + AI parity
        r_gila = client.post(
            "/api/compute/targets",
            headers=AUTH_HEADERS,
            json={
                "name": "gila-acct",
                "kind": "slurm",
                "torc_url": "http://gila.internal:8080/torc-service/v1",
                "options": {"slurm_account": "default_alloc"},
            },
        )
        assert r_gila.status_code == 200, r_gila.text

        r_pa = client.put(
            "/api/compute/targets/gila-acct/project-accounts/smartds-demo",
            headers=AUTH_HEADERS,
            json={"slurm_account": "smartds_alloc"},
        )
        assert r_pa.status_code == 200, r_pa.text
        assert r_pa.json()["options"]["project_accounts"]["smartds-demo"] == "smartds_alloc"

        # Editing host without passing project_accounts preserves existing mappings
        r_edit = client.post(
            "/api/compute/targets",
            headers=AUTH_HEADERS,
            json={
                "name": "gila-acct",
                "kind": "slurm",
                "torc_url": "http://gila2.internal:8080/torc-service/v1",
                "options": {"slurm_account": "default_alloc_v2"},
            },
        )
        assert r_edit.status_code == 200, r_edit.text
        assert r_edit.json()["options"]["project_accounts"]["smartds-demo"] == "smartds_alloc"

        # Resolution precedence: per-run override > per-project > host default
        tgt_obj = mgr.get_target("gila-acct")
        assert mgr.resolve_slurm_account(tgt_obj, project="smartds-demo", override="run_override") == "run_override"
        assert mgr.resolve_slurm_account(tgt_obj, project="smartds-demo") == "smartds_alloc"
        assert mgr.resolve_slurm_account(tgt_obj, project="other-proj") == "default_alloc_v2"

        # AI harness parity for set_project_hpc_account + delete_compute_target
        ai_pa = json.loads(
            execute_tool(
                "set_project_hpc_account",
                {"target": "gila-acct", "project": "lane-county", "slurm_account": "lane_alloc"},
                engine,
                registry,
            )
        )
        assert ai_pa["options"]["project_accounts"]["lane-county"] == "lane_alloc"

        r_del_pa = client.delete(
            "/api/compute/targets/gila-acct/project-accounts/smartds-demo",
            headers=AUTH_HEADERS,
        )
        assert r_del_pa.status_code == 200
        assert "smartds-demo" not in r_del_pa.json()["options"]["project_accounts"]

        ai_del = json.loads(
            execute_tool("delete_compute_target", {"name": "gila-acct"}, engine, registry)
        )
        assert ai_del["deleted"] == "gila-acct"

        # 9. Deployed web mode gates compute & plugin install mutations cleanly
        monkeypatch.delenv("GRIDSIGHT_DESKTOP", raising=False)
        monkeypatch.delenv("GRIDSIGHT_ENABLE_COMPUTE", raising=False)
        r_status_web = client.get("/api/compute/torc/status", headers=AUTH_HEADERS)
        assert r_status_web.status_code == 200
        assert r_status_web.json()["compute_enabled"] is False
        r_web_block = client.post(
            "/api/compute/targets",
            headers=AUTH_HEADERS,
            json={"name": "blocked", "kind": "slurm"},
        )
        assert r_web_block.status_code == 403
        r_plug_block = client.post(
            "/api/plugins/install",
            headers=AUTH_HEADERS,
            json={"plugin": "torc"},
        )
        assert r_plug_block.status_code == 403
    finally:
        mgr.stop_local_server()
        client.app.state.torc_manager = orig_mgr
        ai_tools.TORC_MANAGER = orig_ai_mgr
        registry._extensions.pop("phase1-compute", None)
        registry._manifests.pop("phase1-compute", None)


def test_composable_domains_and_ui_panels_end_to_end(client):
    """Verify domain composition (domain / contributes_to_domain / overlay) and Capability.UI_PANELS."""
    from gridsight.extensions import (
        Capability,
        ExtensionManifest,
        GridSightExtensionBase,
        UIPanelSpec,
    )
    from lib.ai.tools import execute_tool

    class _BaseDistExt(GridSightExtensionBase):
        def get_manifest(self):
            return ExtensionManifest(
                name="test-dist-base",
                display_name="Distribution Base",
                version="0.1.0",
                capabilities=[Capability.DATA_PROVIDER],
                domain="distribution",
            )

    class _ContribWidgetExt(GridSightExtensionBase):
        def get_manifest(self):
            return ExtensionManifest(
                name="test-dist-sld",
                display_name="SLD Widget",
                version="0.1.0",
                capabilities=[Capability.UI_PANELS],
                contributes_to_domain="distribution",
            )

        def list_ui_panels(self, project=None, scenario=None):
            return [
                UIPanelSpec(
                    name="sld",
                    display_name="Straight-Line Diagram",
                    icon="account_tree",
                )
            ]

        def get_ui_panel_html(self, panel_name, params=None):
            if panel_name != "sld":
                raise KeyError(panel_name)
            scen = (params or {}).get("scenario", "")
            return f"<html><body>SLD:{scen}</body></html>".encode("utf-8"), "text/html; charset=utf-8"

    class _OverlayExt(GridSightExtensionBase):
        def get_manifest(self):
            return ExtensionManifest(
                name="test-eclipse-overlay",
                display_name="2024 Eclipse",
                version="0.1.0",
                capabilities=[Capability.DATA_PROVIDER],
                scope="overlay",
            )

    registry = client.app.state.extension_registry
    engine = client.app.state.duckdb_engine
    exts = [_BaseDistExt(), _ContribWidgetExt(), _OverlayExt()]
    for e in exts:
        m = e.get_manifest()
        registry._extensions[m.name] = e
        registry._manifests[m.name] = m

    try:
        # 1. Domain grouping endpoint + AI harness parity
        r_dom = client.get("/api/extensions/domains", headers=AUTH_HEADERS)
        assert r_dom.status_code == 200, r_dom.text
        dom_data = r_dom.json()
        dist_dom = next(d for d in dom_data["domains"] if d["domain"] == "distribution")
        assert dist_dom["base"]["name"] == "test-dist-base"
        assert any(c["name"] == "test-dist-sld" for c in dist_dom["contributors"])
        assert any(o["name"] == "test-eclipse-overlay" for o in dom_data["overlays"])

        ai_dom = json.loads(execute_tool("list_extension_domains", {}, engine, registry))
        assert any(d["domain"] == "distribution" for d in ai_dom["domains"])

        # 2. UI panels catalog + HTML serving + AI harness parity
        r_panels = client.get("/api/extensions/ui-panels", headers=AUTH_HEADERS)
        assert r_panels.status_code == 200, r_panels.text
        assert any(
            p["extension"] == "test-dist-sld" and p["name"] == "sld"
            for p in r_panels.json()["panels"]
        )

        ai_panels = json.loads(execute_tool("list_ui_panels", {}, engine, registry))
        assert any(p["name"] == "sld" for p in ai_panels["panels"])

        r_html = client.get(
            "/api/extensions/test-dist-sld/panels/sld",
            params={"scenario": "smartds-2018"},
            headers=AUTH_HEADERS,
        )
        assert r_html.status_code == 200
        assert "SLD:smartds-2018" in r_html.text

        r_404 = client.get("/api/extensions/test-dist-sld/panels/missing", headers=AUTH_HEADERS)
        assert r_404.status_code == 404
    finally:
        for e in exts:
            nm = e.get_manifest().name
            registry._extensions.pop(nm, None)
            registry._manifests.pop(nm, None)
