"""Torc integration: on-demand binary installer, managed local torc-server,
Compute Targets (local -> GILA HPC), and workflow run orchestration.

Torc is NOT bundled with GridSight. Users either:
  1. Click "Install Torc" in the UI (downloads official release binaries from
     NatLabRockies/torc into ``$DATA_DIR/tools/torc/``),
  2. Use pre-installed ``torc`` / ``torc-server`` binaries on ``PATH``, or
  3. Point a Compute Target at a remote ``torc-server`` (e.g. GILA HPC).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import platform
import shutil
import socket
import ssl
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
import uuid
import zipfile
from dataclasses import asdict
from pathlib import Path
from typing import Any

import httpx
import yaml

from gridsight.extensions import Capability, ComputeTarget
from lib.compute.yaml_recipes import (
    YAML_RECIPE_ALIASES,
    YAML_RECIPE_EXTENSION_ID,
    build_yaml_recipe_workflow,
    list_yaml_recipe_templates,
)

logger = logging.getLogger("gridsight.compute")

TORC_GITHUB_REPO = os.environ.get("TORC_GITHUB_REPO", "NatLabRockies/torc")
TORC_RELEASE_API = f"https://api.github.com/repos/{TORC_GITHUB_REPO}/releases"


def is_compute_enabled() -> bool:
    """Return True when local/HPC compute (Torc) orchestration is allowed.

    Deployed multi-user web apps do not ship or run Torc, so compute & plugin
    installation are gated to GridSight Desktop (``GRIDSIGHT_DESKTOP=1``) or
    an explicit local override (``GRIDSIGHT_ENABLE_COMPUTE=1``).
    """
    if str(os.environ.get("GRIDSIGHT_DISABLE_COMPUTE", "")).strip().lower() in ("1", "true", "yes"):
        return False
    for var in ("GRIDSIGHT_DESKTOP", "GRIDSIGHT_ENABLE_COMPUTE"):
        if str(os.environ.get(var, "")).strip().lower() in ("1", "true", "yes"):
            return True
    return False


def _http_client(timeout: float = 60.0) -> httpx.Client:
    """Create an httpx client that trusts the OS certificate store when available
    (needed behind TLS-inspecting lab proxies)."""
    verify: Any = True
    try:
        import truststore

        verify = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    except Exception:
        verify = True
    return httpx.Client(
        timeout=timeout,
        follow_redirects=True,
        verify=verify,
        headers={"User-Agent": "GridSight-Torc-Manager/1.0"},
    )


def _platform_asset_name() -> str:
    """Return the official Torc release archive filename for this host."""
    sys_name = platform.system().lower()
    machine = platform.machine().lower()
    is_arm = machine in ("arm64", "aarch64")
    if sys_name == "darwin":
        if is_arm:
            return "torc-aarch64-apple-darwin.tar.gz"
        return "torc-x86_64-apple-darwin.tar.gz"
    if sys_name == "linux":
        if is_arm:
            return "torc-aarch64-unknown-linux-musl.tar.gz"
        return "torc-x86_64-unknown-linux-musl.tar.gz"
    if sys_name == "windows":
        return "torc-x86_64-pc-windows-msvc.zip"
    raise RuntimeError(f"Unsupported platform for Torc binary install: {sys_name}/{machine}")


def _find_free_port(preferred: int = 8088) -> int:
    for port in (preferred, 0):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", port))
                return int(s.getsockname()[1])
        except OSError:
            continue
    raise RuntimeError("Could not bind a free localhost port for torc-server")


def _tail_text(path: Path, max_bytes: int = 16_000) -> str:
    if not path.is_file():
        return ""
    try:
        data = path.read_bytes()
        if len(data) > max_bytes:
            data = data[-max_bytes:]
        return data.decode("utf-8", errors="replace")
    except OSError:
        return ""


class TorcManager:
    """Manages Torc binary installation, local server lifecycle, compute targets,
    and GridSight-launched workflow runs."""

    def __init__(self, data_dir: str) -> None:
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.tools_dir = self.data_dir / "tools" / "torc"
        self.torc_state_dir = self.data_dir / "torc"
        self.runs_dir = self.torc_state_dir / "runs"
        self.runs_file = self.torc_state_dir / "runs.json"
        self.targets_file = self.torc_state_dir / "compute_targets.json"

        self._lock = threading.RLock()
        self._server_proc: subprocess.Popen | None = None
        self._server_port: int | None = None
        self._server_url: str | None = None
        self._dash_proc: subprocess.Popen | None = None
        self._dash_port: int | None = None
        self._dash_url: str | None = None
        self._runner_procs: dict[str, subprocess.Popen] = {}
        self._install_state: dict[str, Any] = {
            "status": "idle",  # idle | installing | installed | error
            "message": "",
            "version": None,
            "error": None,
            "updated_at": None,
        }
        self._runs: dict[str, dict[str, Any]] = {}
        self._targets: dict[str, dict[str, Any]] = {}
        self._event_loop: asyncio.AbstractEventLoop | None = None

        self._load_state()

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------

    def _load_state(self) -> None:
        if self.runs_file.is_file():
            try:
                loaded = json.loads(self.runs_file.read_text("utf-8"))
                if isinstance(loaded, dict):
                    self._runs = loaded
            except Exception:
                logger.warning("Failed to load %s", self.runs_file, exc_info=True)
        if self.targets_file.is_file():
            try:
                loaded = json.loads(self.targets_file.read_text("utf-8"))
                if isinstance(loaded, dict):
                    self._targets = loaded
            except Exception:
                logger.warning("Failed to load %s", self.targets_file, exc_info=True)

    def _save_runs(self) -> None:
        self.torc_state_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.runs_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._runs, indent=2, default=str), encoding="utf-8")
        tmp.replace(self.runs_file)

    def _save_targets(self) -> None:
        self.torc_state_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.targets_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._targets, indent=2, default=str), encoding="utf-8")
        tmp.replace(self.targets_file)

    def bind_event_loop(self, loop: asyncio.AbstractEventLoop | None) -> None:
        self._event_loop = loop

    # ------------------------------------------------------------------
    # Binary detection & one-click installation
    # ------------------------------------------------------------------

    def find_binaries(self) -> dict[str, Any]:
        """Locate ``torc``, ``torc-server``, and ``torc-dash`` binaries (env -> managed -> PATH)."""
        exe = ".exe" if platform.system().lower() == "windows" else ""
        torc_bin = None
        server_bin = None
        dash_bin = None
        source = "none"

        env_torc = os.environ.get("TORC_BIN")
        env_server = os.environ.get("TORC_SERVER_BIN")
        env_dash = os.environ.get("TORC_DASH_BIN")
        if env_torc and Path(env_torc).is_file():
            torc_bin = str(Path(env_torc).resolve())
            source = "env"
        if env_server and Path(env_server).is_file():
            server_bin = str(Path(env_server).resolve())
            if source == "none":
                source = "env"
        if env_dash and Path(env_dash).is_file():
            dash_bin = str(Path(env_dash).resolve())

        managed_dir = self.tools_dir / "current"
        if managed_dir.is_dir():
            cand_torc = managed_dir / f"torc{exe}"
            cand_server = managed_dir / f"torc-server{exe}"
            cand_dash = managed_dir / f"torc-dash{exe}"
            if not torc_bin and cand_torc.is_file():
                torc_bin = str(cand_torc.resolve())
                source = "managed"
            if not server_bin and cand_server.is_file():
                server_bin = str(cand_server.resolve())
                if source == "none":
                    source = "managed"
            if not dash_bin and cand_dash.is_file():
                dash_bin = str(cand_dash.resolve())

        if not torc_bin:
            found = shutil.which("torc")
            if found:
                torc_bin = found
                source = "path"
        if not server_bin:
            found = shutil.which("torc-server")
            if found:
                server_bin = found
                if source == "none":
                    source = "path"
        if not dash_bin:
            found = shutil.which("torc-dash")
            if found:
                dash_bin = found

        version = None
        if torc_bin:
            try:
                proc = subprocess.run(
                    [torc_bin, "--version"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                if proc.returncode == 0:
                    version = proc.stdout.strip() or proc.stderr.strip()
            except Exception:
                pass

        return {
            "installed": bool(torc_bin and server_bin),
            "torc_path": torc_bin,
            "torc_server_path": server_bin,
            "torc_dash_path": dash_bin,
            "source": source,
            "version": version,
        }

    def status(self) -> dict[str, Any]:
        bins = self.find_binaries()
        server_running = self.is_local_server_running()
        dash_running = self.is_local_dash_running()
        return {
            **bins,
            "compute_enabled": is_compute_enabled(),
            "server_running": server_running,
            "server_url": self._server_url if server_running else None,
            "dash_running": dash_running,
            "dash_url": self._dash_url if dash_running else None,
            "install": dict(self._install_state),
            "targets": self.list_targets(),
        }

    def install_torc(
        self,
        version: str = "latest",
        *,
        archive_path: str | None = None,
        download_url: str | None = None,
    ) -> dict[str, Any]:
        """Download and install official Torc binaries into ``$DATA_DIR/tools/torc/``.

        Supports ``archive_path`` (for offline/air-gapped or test installs) or
        fetching the platform archive from GitHub Releases.
        """
        with self._lock:
            self._install_state = {
                "status": "installing",
                "message": "Resolving Torc release...",
                "version": version,
                "error": None,
                "updated_at": time.time(),
            }

        tmp_dir = Path(tempfile.mkdtemp(prefix="gridsight_torc_install_"))
        try:
            tag = version
            expected_sha256: str | None = None
            local_archive: Path

            if archive_path:
                local_archive = Path(archive_path).expanduser().resolve()
                if not local_archive.is_file():
                    raise FileNotFoundError(f"Torc archive not found: {local_archive}")
                tag = version if version != "latest" else "local"
            else:
                asset_name = _platform_asset_name()
                if not download_url:
                    release_url = (
                        f"{TORC_RELEASE_API}/latest"
                        if version == "latest"
                        else f"{TORC_RELEASE_API}/tags/{version}"
                    )
                    with _http_client(timeout=30.0) as client:
                        resp = client.get(release_url)
                        resp.raise_for_status()
                        release = resp.json()
                    tag = release.get("tag_name") or version
                    assets = {
                        a.get("name"): a.get("browser_download_url")
                        for a in release.get("assets", [])
                        if a.get("name") and a.get("browser_download_url")
                    }
                    download_url = assets.get(asset_name)
                    if not download_url:
                        # Fallback: substring match in case release includes version in filename
                        for name, url in assets.items():
                            if asset_name.replace("torc-", "") in name and (
                                name.endswith(".tar.gz") or name.endswith(".zip")
                            ):
                                download_url = url
                                asset_name = name
                                break
                    if not download_url:
                        raise RuntimeError(
                            f"Release {tag} has no matching binary asset for {asset_name}. "
                            f"Available: {sorted(assets)}"
                        )
                    sha_url = assets.get(f"{asset_name}.sha256")
                    if sha_url:
                        try:
                            with _http_client(timeout=15.0) as client:
                                sha_resp = client.get(sha_url)
                                if sha_resp.status_code == 200:
                                    expected_sha256 = sha_resp.text.strip().split()[0].lower()
                        except Exception:
                            logger.debug("Could not fetch Torc checksum file", exc_info=True)

                with self._lock:
                    self._install_state["message"] = f"Downloading Torc {tag}..."
                    self._install_state["version"] = tag
                    self._install_state["updated_at"] = time.time()

                local_archive = tmp_dir / Path(download_url.split("?")[0]).name
                with _http_client(timeout=300.0) as client:
                    with client.stream("GET", download_url) as stream:
                        stream.raise_for_status()
                        with local_archive.open("wb") as out:
                            for chunk in stream.iter_bytes(chunk_size=1 << 18):
                                out.write(chunk)

                if expected_sha256:
                    actual = hashlib.sha256(local_archive.read_bytes()).hexdigest().lower()
                    if actual != expected_sha256:
                        raise RuntimeError(
                            f"Torc archive SHA-256 mismatch: expected {expected_sha256}, got {actual}"
                        )

            with self._lock:
                self._install_state["message"] = f"Extracting Torc {tag}..."
                self._install_state["updated_at"] = time.time()

            extract_dir = tmp_dir / "extracted"
            extract_dir.mkdir(parents=True, exist_ok=True)
            if str(local_archive).endswith(".zip"):
                with zipfile.ZipFile(local_archive) as zf:
                    zf.extractall(extract_dir)
            else:
                with tarfile.open(local_archive, "r:*") as tf:
                    tf.extractall(extract_dir, filter="data")

            # Locate torc and torc-server binaries anywhere inside the extracted tree
            exe = ".exe" if platform.system().lower() == "windows" else ""
            target_dir = self.tools_dir / str(tag).replace("/", "_")
            if target_dir.exists():
                shutil.rmtree(target_dir)
            target_dir.mkdir(parents=True, exist_ok=True)

            installed_bins: list[str] = []
            for cand in extract_dir.rglob("*"):
                if not cand.is_file():
                    continue
                if cand.name.startswith("torc") and (not exe or cand.name.endswith(exe)):
                    dest = target_dir / cand.name
                    shutil.copy2(cand, dest)
                    if not exe:
                        dest.chmod(dest.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
                    installed_bins.append(cand.name)

            if f"torc{exe}" not in installed_bins or f"torc-server{exe}" not in installed_bins:
                raise RuntimeError(
                    f"Archive did not contain both torc and torc-server (found: {installed_bins})"
                )

            # Clear macOS Gatekeeper quarantine attribute on downloaded binaries (best-effort)
            if platform.system().lower() == "darwin":
                try:
                    subprocess.run(
                        ["xattr", "-cr", str(target_dir)],
                        capture_output=True,
                        timeout=10,
                        check=False,
                    )
                except Exception:
                    pass

            current_link = self.tools_dir / "current"
            if current_link.is_symlink() or current_link.is_file():
                current_link.unlink()
            elif current_link.is_dir():
                shutil.rmtree(current_link)
            try:
                current_link.symlink_to(target_dir)
            except OSError:
                # Windows fallback without symlink privileges
                shutil.copytree(target_dir, current_link)

            with self._lock:
                self._install_state = {
                    "status": "installed",
                    "message": f"Installed Torc {tag}",
                    "version": tag,
                    "error": None,
                    "updated_at": time.time(),
                }
            logger.info("Installed Torc %s into %s (%s)", tag, target_dir, installed_bins)
            return self.status()
        except Exception as e:
            with self._lock:
                self._install_state = {
                    "status": "error",
                    "message": f"Install failed: {e}",
                    "version": version,
                    "error": str(e),
                    "updated_at": time.time(),
                }
            raise
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    # ------------------------------------------------------------------
    # Managed local torc-server lifecycle
    # ------------------------------------------------------------------

    def is_local_server_running(self) -> bool:
        with self._lock:
            if self._server_proc is not None and self._server_proc.poll() is None:
                return True
            if self._server_proc is not None and self._server_proc.poll() is not None:
                self._server_proc = None
                self._server_url = None
                self._server_port = None
            return False

    def ensure_local_server(self) -> str:
        """Ensure the managed local ``torc-server`` is running and return its API URL."""
        env_url = os.environ.get("TORC_API_URL")
        if env_url:
            return env_url.rstrip("/")

        with self._lock:
            if self.is_local_server_running() and self._server_url:
                return self._server_url

            bins = self.find_binaries()
            server_bin = bins.get("torc_server_path")
            if not server_bin:
                raise RuntimeError(
                    "Torc is not installed. Install Torc via the Compute panel "
                    "(POST /api/compute/torc/install) or configure a remote target."
                )

            preferred_port = int(os.environ.get("TORC_LOCAL_PORT", "8088"))
            port = _find_free_port(preferred_port)
            self.torc_state_dir.mkdir(parents=True, exist_ok=True)
            db_path = self.torc_state_dir / "torc.sqlite"
            log_path = self.torc_state_dir / "torc-server.log"

            cmd = [
                server_bin,
                "run",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--database",
                str(db_path),
            ]
            log_fh = log_path.open("ab")
            proc = subprocess.Popen(
                cmd,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                cwd=str(self.torc_state_dir),
            )
            log_fh.close()
            url = f"http://127.0.0.1:{port}/torc-service/v1"

            # Wait for torc-server to accept HTTP requests
            deadline = time.time() + 15.0
            ready = False
            while time.time() < deadline:
                if proc.poll() is not None:
                    tail = _tail_text(log_path, 2000)
                    raise RuntimeError(
                        f"torc-server exited early (code {proc.returncode}): {tail}"
                    )
                try:
                    with httpx.Client(timeout=1.5) as client:
                        r = client.get(f"{url}/workflows", params={"limit": 1})
                        if r.status_code < 500:
                            ready = True
                            break
                except Exception:
                    time.sleep(0.2)

            if not ready:
                proc.terminate()
                raise RuntimeError(
                    f"Timed out waiting for torc-server on {url}. Log: {_tail_text(log_path, 2000)}"
                )

            self._server_proc = proc
            self._server_port = port
            self._server_url = url
            logger.info("Started managed torc-server at %s (pid=%d)", url, proc.pid)
            try:
                self.ensure_local_dash(api_url=url)
            except Exception:
                logger.warning("Managed torc-dash failed to start (continuing headless)", exc_info=True)
            return url

    def is_local_dash_running(self) -> bool:
        with self._lock:
            if self._dash_proc is not None and self._dash_proc.poll() is None:
                return True
            if self._dash_proc is not None and self._dash_proc.poll() is not None:
                self._dash_proc = None
                self._dash_url = None
                self._dash_port = None
            return False

    def ensure_local_dash(self, api_url: str | None = None) -> str | None:
        """Start managed ``torc-dash`` bound to 127.0.0.1 for embedded Desktop iframe view."""
        with self._lock:
            if self.is_local_dash_running() and self._dash_url:
                return self._dash_url

            bins = self.find_binaries()
            dash_bin = bins.get("torc_dash_path")
            if not dash_bin:
                return None

            target_api = (api_url or self._server_url or os.environ.get("TORC_API_URL") or "").rstrip("/")
            if not target_api:
                target_api = self.ensure_local_server()

            preferred_port = int(os.environ.get("TORC_DASH_PORT", "8090"))
            port = _find_free_port(preferred_port)
            self.torc_state_dir.mkdir(parents=True, exist_ok=True)
            log_path = self.torc_state_dir / "torc-dash.log"

            cmd = [
                dash_bin,
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--api-url",
                target_api,
                "--no-token",
            ]
            if bins.get("torc_path"):
                cmd.extend(["--torc-bin", bins["torc_path"]])
            if bins.get("torc_server_path"):
                cmd.extend(["--torc-server-bin", bins["torc_server_path"]])

            log_fh = log_path.open("ab")
            proc = subprocess.Popen(
                cmd,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                cwd=str(self.torc_state_dir),
            )
            log_fh.close()
            dash_url = f"http://127.0.0.1:{port}"

            deadline = time.time() + 10.0
            ready = False
            while time.time() < deadline:
                if proc.poll() is not None:
                    logger.warning(
                        "torc-dash exited early (code %s): %s",
                        proc.returncode,
                        _tail_text(log_path, 1500),
                    )
                    return None
                try:
                    with httpx.Client(timeout=1.0) as client:
                        r = client.get(dash_url)
                        if r.status_code < 500:
                            ready = True
                            break
                except Exception:
                    time.sleep(0.2)

            if not ready:
                proc.terminate()
                return None

            self._dash_proc = proc
            self._dash_port = port
            self._dash_url = dash_url
            logger.info("Started managed torc-dash at %s (pid=%d)", dash_url, proc.pid)
            return dash_url

    def stop_local_dash(self) -> None:
        with self._lock:
            if self._dash_proc is not None:
                if self._dash_proc.poll() is None:
                    try:
                        self._dash_proc.terminate()
                        self._dash_proc.wait(timeout=5)
                    except Exception:
                        try:
                            self._dash_proc.kill()
                        except Exception:
                            pass
                self._dash_proc = None
                self._dash_port = None
                self._dash_url = None

    def stop_local_server(self) -> None:
        with self._lock:
            self.stop_local_dash()
            for run_id, rproc in list(self._runner_procs.items()):
                if rproc.poll() is None:
                    try:
                        rproc.terminate()
                    except Exception:
                        pass
                self._runner_procs.pop(run_id, None)

            if self._server_proc is not None:
                if self._server_proc.poll() is None:
                    try:
                        self._server_proc.terminate()
                        self._server_proc.wait(timeout=5)
                    except Exception:
                        try:
                            self._server_proc.kill()
                        except Exception:
                            pass
                self._server_proc = None
                self._server_port = None
                self._server_url = None

    # ------------------------------------------------------------------
    # Compute Targets (local laptop + remote/HPC e.g. GILA)
    # ------------------------------------------------------------------

    def list_targets(self) -> list[dict[str, Any]]:
        local_default = {
            "name": "local",
            "kind": "local",
            "torc_url": self._server_url or os.environ.get("TORC_API_URL", ""),
            "work_dir": str(self.runs_dir),
            "hpc_profile": None,
            "options": {},
            "builtin": True,
        }
        items = [local_default]
        for name, cfg in sorted(self._targets.items()):
            if name == "local":
                continue
            items.append({**cfg, "name": name, "builtin": False})
        return items

    def upsert_target(self, target: dict[str, Any]) -> dict[str, Any]:
        name = str(target.get("name") or "").strip()
        if not name:
            raise ValueError("Compute target requires a non-empty 'name'")
        incoming_opts = dict(target.get("options") or {})
        with self._lock:
            existing_opts = dict((self._targets.get(name) or {}).get("options") or {})
            if (
                "project_accounts" not in incoming_opts
                and isinstance(existing_opts.get("project_accounts"), dict)
            ):
                incoming_opts["project_accounts"] = dict(existing_opts["project_accounts"])
            entry = {
                "name": name,
                "kind": target.get("kind") or ("local" if name == "local" else "remote_torc"),
                "torc_url": str(target.get("torc_url") or "").rstrip("/"),
                "work_dir": str(target.get("work_dir") or ""),
                "hpc_profile": target.get("hpc_profile"),
                "options": incoming_opts,
            }
            self._targets[name] = entry
            self._save_targets()
        return entry

    def delete_target(self, name: str) -> bool:
        if name == "local":
            raise ValueError("Cannot delete the built-in 'local' target")
        with self._lock:
            removed = self._targets.pop(name, None)
            if removed is None:
                raise KeyError(f"Unknown compute target: {name}")
            self._save_targets()
            return True

    def set_project_account(
        self,
        target_name: str,
        project: str,
        slurm_account: str | None,
    ) -> dict[str, Any]:
        """Assign (or clear) a project-specific Slurm/HPC allocation account on a target."""
        proj = str(project or "").strip()
        if not proj:
            raise ValueError("Project name is required")
        with self._lock:
            if target_name not in self._targets:
                raise KeyError(f"Unknown compute target: {target_name}")
            opts = dict(self._targets[target_name].get("options") or {})
            accounts = dict(opts.get("project_accounts") or {})
            acct = str(slurm_account or "").strip()
            if acct:
                accounts[proj] = acct
            else:
                accounts.pop(proj, None)
            opts["project_accounts"] = accounts
            self._targets[target_name]["options"] = opts
            self._save_targets()
            return dict(self._targets[target_name])

    def resolve_slurm_account(
        self,
        target: ComputeTarget,
        *,
        project: str | None = None,
        override: str | None = None,
    ) -> str | None:
        """Resolve the Slurm account for a run: per-run override -> per-project -> host default."""
        if override and str(override).strip():
            return str(override).strip()
        opts = target.options or {}
        if project:
            proj_accounts = opts.get("project_accounts") or {}
            if isinstance(proj_accounts, dict) and proj_accounts.get(project):
                return str(proj_accounts[project]).strip()
        default_acct = opts.get("slurm_account")
        return str(default_acct).strip() if default_acct else None

    def test_target(self, name: str = "local") -> dict[str, Any]:
        """Probe connectivity to a Compute Target (Torc REST API + optional SSH/Slurm)."""
        target = self.get_target(name)
        report: dict[str, Any] = {
            "name": target.name,
            "kind": target.kind,
            "torc_url": target.torc_url,
            "torc_reachable": False,
            "ssh_ok": None,
            "slurm_ok": None,
            "details": [],
        }

        if target.kind == "local":
            bins = self.find_binaries()
            report["local_torc_installed"] = bins["installed"]
            report["version"] = bins.get("version")
            if bins["installed"]:
                try:
                    url = self.ensure_local_server()
                    report["torc_url"] = url
                    report["torc_reachable"] = True
                    report["details"].append(f"Local torc-server reachable at {url}")
                except Exception as e:
                    report["details"].append(f"Local torc-server error: {e}")
            else:
                report["details"].append("Torc binaries not installed yet")
            report["ok"] = bool(report["torc_reachable"])
            return report

        # Remote / Slurm target: check Torc HTTP endpoint if configured
        if target.torc_url:
            try:
                with _http_client(timeout=5.0) as client:
                    r = client.get(f"{target.torc_url}/workflows", params={"limit": 1})
                    report["torc_reachable"] = r.status_code < 500
                    report["torc_http_status"] = r.status_code
                    report["details"].append(
                        f"Torc API responded HTTP {r.status_code} at {target.torc_url}"
                    )
            except Exception as e:
                report["details"].append(f"Torc API unreachable at {target.torc_url}: {e}")

        # Optional SSH + Slurm probe (e.g. GILA login node)
        ssh_host = (target.options or {}).get("ssh_host")
        if ssh_host:
            remote_torc = (target.options or {}).get("remote_torc_bin") or "torc"
            probe_cmd = (
                f"command -v {remote_torc} >/dev/null 2>&1 && echo TORC_OK; "
                "command -v sinfo >/dev/null 2>&1 && echo SLURM_OK"
            )
            try:
                proc = subprocess.run(
                    [
                        "ssh",
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ConnectTimeout=5",
                        str(ssh_host),
                        probe_cmd,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                out = proc.stdout or ""
                report["ssh_ok"] = proc.returncode == 0
                report["remote_torc_ok"] = "TORC_OK" in out
                report["slurm_ok"] = "SLURM_OK" in out
                if proc.returncode == 0:
                    report["details"].append(f"SSH connected to {ssh_host}")
                else:
                    report["details"].append(
                        f"SSH to {ssh_host} failed: {(proc.stderr or out).strip()}"
                    )
            except Exception as e:
                report["ssh_ok"] = False
                report["details"].append(f"SSH probe error: {e}")

        report["ok"] = bool(
            report["torc_reachable"]
            or (report["ssh_ok"] is True and report.get("remote_torc_ok"))
        )
        return report

    def sync_run_artifacts(
        self,
        run_id: str,
        app_state: Any,
        *,
        local_dest_root: str | None = None,
    ) -> dict[str, Any]:
        """Pull compact visualization artifacts (Parquet/GeoJSON/JSON/RO-Crate) from a
        remote/HPC run output directory into GridSight's local bundle directory, then
        hot-reload the extension and DuckDB views."""
        with self._lock:
            rec = self._runs.get(run_id)
            if not rec:
                raise KeyError(f"Unknown workflow run: {run_id}")
            rec_copy = dict(rec)

        target = self.get_target(rec_copy.get("target") or "local")
        remote_out = rec_copy.get("output_dir") or ""
        if not remote_out:
            raise ValueError(f"Run {run_id} has no output_dir to sync")

        ext_name = rec_copy["extension"]
        opts = target.options or {}
        ssh_host = opts.get("ssh_host")
        default_local_root = (
            self.data_dir / "nlr_flf_bundles"
            if ext_name == "nlr-flf"
            else self.data_dir / "synced_bundles" / ext_name
        )
        dest_root = Path(
            local_dest_root or opts.get("local_bundle_root") or default_local_root
        ).expanduser().resolve()
        dest_root.mkdir(parents=True, exist_ok=True)

        # Preserve bundle folder name (e.g. smartds-2018 or sweep root)
        bundle_name = Path(remote_out.rstrip("/")).name or run_id
        dest_dir = dest_root / bundle_name
        synced_files: list[str] = []

        if ssh_host:
            dest_dir.mkdir(parents=True, exist_ok=True)
            rsync_bin = shutil.which("rsync")
            if rsync_bin:
                cmd = [
                    rsync_bin,
                    "-az",
                    "--include=*/",
                    "--include=*.parquet",
                    "--include=*.json",
                    "--include=*.geojson",
                    "--include=*.csv",
                    "--exclude=*",
                    f"{ssh_host}:{remote_out.rstrip('/')}/",
                    f"{str(dest_dir).rstrip('/')}/",
                ]
            else:
                cmd = ["scp", "-r", f"{ssh_host}:{remote_out.rstrip('/')}/.", str(dest_dir)]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300, check=False)
            if proc.returncode != 0:
                raise RuntimeError(
                    f"Artifact sync from {ssh_host}:{remote_out} failed: "
                    f"{proc.stderr.strip() or proc.stdout.strip()}"
                )
            synced_files = [
                str(p.relative_to(dest_dir))
                for p in sorted(dest_dir.rglob("*"))
                if p.is_file()
            ]
        else:
            src_dir = Path(remote_out).expanduser().resolve()
            if not src_dir.exists():
                raise FileNotFoundError(f"Source artifact directory not found: {src_dir}")
            # Copy compact bundle files only if source is outside dest_root
            if src_dir != dest_dir and dest_root not in src_dir.parents:
                allowed_exts = {".parquet", ".json", ".geojson", ".csv"}
                for src_file in sorted(src_dir.rglob("*")):
                    if not src_file.is_file():
                        continue
                    if src_file.suffix.lower() not in allowed_exts:
                        continue
                    rel = src_file.relative_to(src_dir)
                    dst = dest_dir / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src_file, dst)
                    synced_files.append(str(rel))
            else:
                dest_dir = src_dir
                synced_files = [
                    str(p.relative_to(src_dir))
                    for p in sorted(src_dir.rglob("*"))
                    if p.is_file()
                ]

        # Reload Semantic Bulk Catalog if a workflow registered/updated scenarios
        bulk_catalog = getattr(app_state, "bulk_catalog", None)
        duckdb_engine = getattr(app_state, "duckdb_engine", None)
        if bulk_catalog is not None and duckdb_engine is not None:
            try:
                bulk_catalog.reload()
                bulk_catalog.mount_duckdb(duckdb_engine.conn, duckdb_engine.lock)
            except Exception:
                logger.warning("Bulk catalog reload failed after workflow sync", exc_info=True)

        # Refresh extension & broadcast live reload
        from routes.extensions import refresh_extension_runtime

        if ext_name in YAML_RECIPE_ALIASES:
            for reg_name in list(app_state.extension_registry.keys()):
                refresh_extension_runtime(app_state, reg_name)
        else:
            ext = app_state.extension_registry.get(ext_name)
            if ext is not None and hasattr(ext, "on_workflow_completed"):
                ext.on_workflow_completed({**rec_copy, "local_output_dir": str(dest_dir)})
            refresh_extension_runtime(app_state, ext_name)
        with self._lock:
            if run_id in self._runs:
                self._runs[run_id]["local_output_dir"] = str(dest_dir)
                self._runs[run_id]["synced_files"] = synced_files
                self._runs[run_id]["refreshed"] = True
                self._save_runs()
        self._notify_ui(
            "mcp",
            {
                "type": "extensions-changed",
                "extension": ext_name,
                "reason": "refresh",
                "run_id": run_id,
            },
        )
        return {
            "run_id": run_id,
            "local_output_dir": str(dest_dir),
            "synced_files": synced_files,
            "refreshed": True,
        }

    def get_target(self, name: str = "local") -> ComputeTarget:
        for t in self.list_targets():
            if t["name"] == name:
                return ComputeTarget(
                    name=t["name"],
                    kind=t["kind"],
                    torc_url=t.get("torc_url") or "",
                    work_dir=t.get("work_dir") or str(self.runs_dir),
                    hpc_profile=t.get("hpc_profile"),
                    options=dict(t.get("options") or {}),
                )
        raise KeyError(f"Unknown compute target: {name}")

    # ------------------------------------------------------------------
    # Workflow Submission, Monitoring, Retry & Auto-Refresh
    # ------------------------------------------------------------------

    def _notify_ui(self, channel: str, payload: dict[str, Any]) -> None:
        from lib.sync import sync_manager

        loop = self._event_loop
        if loop and loop.is_running():
            try:
                asyncio.run_coroutine_threadsafe(
                    sync_manager.inject(channel, payload),
                    loop,
                )
            except Exception:
                logger.debug("UI broadcast failed", exc_info=True)

    def _create_torc_workflow(self, torc_bin: str, torc_url: str, spec_path: Path) -> int:
        proc = subprocess.run(
            [torc_bin, "--url", torc_url, "-f", "json", "create", str(spec_path)],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"torc create failed (code {proc.returncode}): "
                f"{proc.stderr.strip() or proc.stdout.strip()}"
            )
        text = proc.stdout.strip()
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                wf_id = parsed.get("workflow_id") or parsed.get("id")
                if wf_id is not None:
                    return int(wf_id)
        except ValueError:
            pass
        # Fallback regex parse if output included human text
        import re

        m = re.search(r"\b(?:workflow[_\s]*id|id)[\s:=]+(\d+)\b", text, re.IGNORECASE)
        if m:
            return int(m.group(1))
        raise RuntimeError(f"Could not parse workflow_id from torc create output: {text!r}")

    def submit_extension_workflow(
        self,
        *,
        app_state: Any,
        ext_name: str,
        template_name: str,
        params: dict[str, Any],
        target_name: str = "local",
    ) -> dict[str, Any]:
        """Build an extension or declarative YAML recipe workflow and execute it via Torc."""
        is_yaml_recipe = ext_name in YAML_RECIPE_ALIASES
        if not is_yaml_recipe:
            registry = app_state.extension_registry
            ext = registry.get(ext_name)
            if ext is None:
                raise KeyError(f"Extension '{ext_name}' not found")
            manifest = registry.get_manifest(ext_name)
            if not manifest or Capability.WORKFLOWS not in manifest.capabilities:
                raise ValueError(f"Extension '{ext_name}' does not declare Capability.WORKFLOWS")
        else:
            ext = None
            ext_name = YAML_RECIPE_EXTENSION_ID

        target = self.get_target(target_name)
        run_id = uuid.uuid4().hex[:12]
        run_dir = self.runs_dir / run_id
        run_dir.mkdir(parents=True, exist_ok=True)
        target_for_build = ComputeTarget(
            name=target.name,
            kind=target.kind,
            torc_url=target.torc_url,
            work_dir=str(run_dir) if target.kind == "local" else target.work_dir,
            hpc_profile=target.hpc_profile,
            options=dict(target.options),
        )

        if is_yaml_recipe:
            built = build_yaml_recipe_workflow(
                template_name,
                dict(params or {}),
                target_for_build,
                data_dir=self.data_dir,
                run_id=run_id,
            )
        else:
            built = ext.build_workflow(template_name, dict(params or {}), target_for_build)
        spec_path = run_dir / "workflow.yaml"
        spec_path.write_text(
            yaml.safe_dump(built.torc_spec, sort_keys=False),
            encoding="utf-8",
        )

        bins = self.find_binaries()
        torc_bin = bins.get("torc_path")
        opts = dict(target.options or {})
        resolved_account = self.resolve_slurm_account(
            target,
            project=(params or {}).get("project") or built.target_project,
            override=(params or {}).get("slurm_account"),
        )
        if resolved_account:
            opts["slurm_account"] = resolved_account
        effective_target = ComputeTarget(
            name=target.name,
            kind=target.kind,
            torc_url=target.torc_url,
            work_dir=target.work_dir,
            hpc_profile=target.hpc_profile,
            options=opts,
        )
        ssh_host = opts.get("ssh_host") if effective_target.kind != "local" else None

        if effective_target.kind == "local":
            if not torc_bin:
                raise RuntimeError(
                    "Torc CLI binary is not installed. Install plugin 'torc' via Compute & Runs or Extensions."
                )
            torc_url = self.ensure_local_server()
            torc_wf_id = self._create_torc_workflow(torc_bin, torc_url, spec_path)
        elif ssh_host:
            # Stage spec onto remote HPC login node (e.g. GILA) and submit via Slurm/Torc
            torc_url = effective_target.torc_url
            torc_wf_id = self._submit_via_ssh(
                ssh_host=str(ssh_host),
                target=effective_target,
                run_id=run_id,
                local_spec_path=spec_path,
            )
        else:
            if not torc_bin:
                raise RuntimeError(
                    "Local Torc CLI binary is required to talk to a direct remote torc_url. "
                    "Install plugin 'torc' or configure ssh_host on the target."
                )
            torc_url = effective_target.torc_url
            if not torc_url:
                raise RuntimeError(f"Compute target '{effective_target.name}' has no torc_url configured")
            # For Slurm targets, augment spec with torc slurm generate when account is provided
            submit_spec = spec_path
            if effective_target.kind == "slurm" and resolved_account:
                gen_path = run_dir / "workflow_slurm.yaml"
                gen_cmd = [
                    torc_bin,
                    "slurm",
                    "generate",
                    "--account",
                    resolved_account,
                    "-o",
                    str(gen_path),
                ]
                if effective_target.hpc_profile:
                    gen_cmd.extend(["--profile", str(effective_target.hpc_profile)])
                gen_cmd.append(str(spec_path))
                gproc = subprocess.run(gen_cmd, capture_output=True, text=True, timeout=60, check=False)
                if gproc.returncode == 0 and gen_path.is_file():
                    submit_spec = gen_path
            torc_wf_id = self._create_torc_workflow(torc_bin, torc_url, submit_spec)

        run_record: dict[str, Any] = {
            "run_id": run_id,
            "extension": ext_name,
            "template": template_name,
            "workflow_name": built.workflow_name,
            "target": effective_target.name,
            "slurm_account": resolved_account,
            "torc_url": torc_url,
            "torc_workflow_id": torc_wf_id,
            "params": dict(params or {}),
            "spec_path": str(spec_path),
            "output_dir": built.output_dir,
            "target_project": built.target_project,
            "target_scenario": built.target_scenario,
            "metadata": dict(built.metadata or {}),
            "status": "running",
            "error": None,
            "started_at": time.time(),
            "finished_at": None,
            "refreshed": False,
        }
        with self._lock:
            self._runs[run_id] = run_record
            self._save_runs()

        self._launch_runner_thread(
            run_id=run_id,
            torc_bin=torc_bin or "",
            torc_url=torc_url,
            torc_wf_id=torc_wf_id,
            target=target,
            run_dir=run_dir,
            app_state=app_state,
        )
        return self.get_run(run_id)

    def _submit_via_ssh(
        self,
        *,
        ssh_host: str,
        target: ComputeTarget,
        run_id: str,
        local_spec_path: Path,
    ) -> int:
        """Stage workflow.yaml onto a remote HPC login node (e.g. GILA) and submit
        using ``torc slurm generate`` + ``torc submit`` (or ``torc create``)."""
        import shlex

        opts = target.options or {}
        remote_torc = str(opts.get("remote_torc_bin") or "torc")
        remote_base = (target.work_dir or f"/tmp/gridsight_runs").rstrip("/")
        remote_run_dir = f"{remote_base}/{run_id}"
        remote_spec = f"{remote_run_dir}/workflow.yaml"

        mk = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", ssh_host, f"mkdir -p {shlex.quote(remote_run_dir)}"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if mk.returncode != 0:
            raise RuntimeError(f"Failed creating remote dir on {ssh_host}: {mk.stderr.strip()}")

        cp = subprocess.run(
            ["scp", "-o", "BatchMode=yes", str(local_spec_path), f"{ssh_host}:{remote_spec}"],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if cp.returncode != 0:
            raise RuntimeError(f"Failed copying workflow.yaml to {ssh_host}: {cp.stderr.strip()}")

        url_flag = f"--url {shlex.quote(target.torc_url)} " if target.torc_url else ""
        if target.kind == "slurm":
            acct = opts.get("slurm_account")
            prof = target.hpc_profile or "slurm"
            gen_parts = [shlex.quote(remote_torc), "slurm", "generate"]
            if acct:
                gen_parts.extend(["--account", shlex.quote(str(acct))])
            if prof:
                gen_parts.extend(["--profile", shlex.quote(str(prof))])
            remote_slurm = f"{remote_run_dir}/workflow_slurm.yaml"
            gen_parts.extend(["-o", shlex.quote(remote_slurm), shlex.quote(remote_spec)])
            remote_cmd = (
                f"cd {shlex.quote(remote_run_dir)} && "
                f"{' '.join(gen_parts)} && "
                f"{shlex.quote(remote_torc)} {url_flag}-f json submit {shlex.quote(remote_slurm)}"
            )
        else:
            remote_cmd = (
                f"cd {shlex.quote(remote_run_dir)} && "
                f"{shlex.quote(remote_torc)} {url_flag}-f json submit {shlex.quote(remote_spec)}"
            )

        sub = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", ssh_host, remote_cmd],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        if sub.returncode != 0:
            raise RuntimeError(
                f"Remote torc submit failed on {ssh_host}: {sub.stderr.strip() or sub.stdout.strip()}"
            )
        text = sub.stdout.strip()
        try:
            parsed = json.loads(text)
            wf_id = parsed.get("workflow_id") or parsed.get("id")
            if wf_id is not None:
                return int(wf_id)
        except Exception:
            pass
        import re

        m = re.search(r"\b(?:workflow[_\s]*id|id)[\s:=]+(\d+)\b", text, re.IGNORECASE)
        if m:
            return int(m.group(1))
        raise RuntimeError(f"Could not parse remote workflow_id from: {text!r}")

    def _poll_remote_workflow(
        self,
        *,
        run_id: str,
        torc_url: str,
        torc_wf_id: int,
        target: ComputeTarget,
        log_path: Path,
    ) -> tuple[int, str | None]:
        """Poll a remote/Slurm Torc workflow until all jobs finish or fail."""
        poll_interval = float((target.options or {}).get("poll_interval_seconds") or 5.0)
        max_wait = float((target.options or {}).get("max_poll_seconds") or 86_400.0)
        deadline = time.time() + max_wait
        terminal = {"completed", "failed", "canceled", "cancelled", "terminated"}

        while time.time() < deadline:
            with self._lock:
                if self._runs.get(run_id, {}).get("status") == "cancelled":
                    return 1, "Cancelled"
            details = self._fetch_torc_details(torc_url, torc_wf_id)
            jobs = details.get("jobs") or []
            if jobs:
                statuses = [str(j.get("status", "")).lower() for j in jobs]
                with log_path.open("ab") as fh:
                    fh.write(
                        f"[{time.strftime('%H:%M:%S')}] remote jobs: {statuses}\n".encode()
                    )
                if all(s in terminal for s in statuses):
                    if all(s == "completed" for s in statuses):
                        return 0, None
                    failed_names = [
                        j.get("name") for j in jobs if str(j.get("status", "")).lower() != "completed"
                    ]
                    return 1, f"Remote jobs failed: {failed_names}"
            time.sleep(max(0.5, poll_interval))
        return 1, "Timed out waiting for remote Torc workflow"

    def _launch_runner_thread(
        self,
        *,
        run_id: str,
        torc_bin: str,
        torc_url: str,
        torc_wf_id: int,
        target: ComputeTarget,
        run_dir: Path,
        app_state: Any,
    ) -> None:
        log_path = run_dir / "runner.log"

        def _worker() -> None:
            opts = target.options or {}
            ssh_host = opts.get("ssh_host") if target.kind != "local" else None
            exit_code = -1
            err_msg: str | None = None

            if ssh_host:
                # Already submitted on remote HPC login node; poll Torc until jobs finish.
                exit_code, err_msg = self._poll_remote_workflow(
                    run_id=run_id,
                    torc_url=torc_url,
                    torc_wf_id=torc_wf_id,
                    target=target,
                    log_path=log_path,
                )
            else:
                cmd = (
                    [torc_bin, "--url", torc_url, "submit", str(torc_wf_id)]
                    if target.kind == "slurm"
                    else [torc_bin, "--url", torc_url, "run", str(torc_wf_id)]
                )
                try:
                    with log_path.open("ab") as log_fh:
                        proc = subprocess.Popen(
                            cmd,
                            stdout=log_fh,
                            stderr=subprocess.STDOUT,
                            cwd=str(run_dir),
                        )
                        with self._lock:
                            self._runner_procs[run_id] = proc
                        exit_code = proc.wait()
                except Exception as e:
                    err_msg = str(e)
                finally:
                    with self._lock:
                        self._runner_procs.pop(run_id, None)

                # For non-local Slurm/remote submits, `torc submit` returns immediately
                # after queuing allocations — poll until remote jobs reach terminal state.
                if exit_code == 0 and target.kind == "slurm":
                    exit_code, err_msg = self._poll_remote_workflow(
                        run_id=run_id,
                        torc_url=torc_url,
                        torc_wf_id=torc_wf_id,
                        target=target,
                        log_path=log_path,
                    )

            status = "completed" if exit_code == 0 and not err_msg else "failed"
            if status == "completed":
                # Verify job-level states in torc-server (`torc run` may exit 0 even when a job failed)
                final_details = self._fetch_torc_details(torc_url, torc_wf_id)
                failed_jobs = [
                    j.get("name")
                    for j in (final_details.get("jobs") or [])
                    if str(j.get("status", "")).lower() in ("failed", "terminated", "canceled", "cancelled")
                ]
                if failed_jobs:
                    status = "failed"
                    err_msg = f"Torc job(s) failed: {failed_jobs}"
            if status == "failed" and not err_msg:
                err_msg = f"torc exited with code {exit_code}"

            refreshed = False
            with self._lock:
                rec = self._runs.get(run_id)
                if rec:
                    if rec.get("status") != "cancelled":
                        rec["status"] = status
                        rec["error"] = err_msg
                    rec["exit_code"] = exit_code
                    rec["finished_at"] = time.time()
                    self._save_runs()
                    rec_snapshot = dict(rec)
                else:
                    rec_snapshot = None

            if rec_snapshot and rec_snapshot.get("status") == "completed":
                ext_name = rec_snapshot["extension"]
                # For remote/HPC runs, stage compact Parquet/JSON bundles back locally first
                if target.kind != "local" and rec_snapshot.get("output_dir"):
                    try:
                        self.sync_run_artifacts(run_id, app_state)
                        refreshed = True
                    except Exception as e:
                        logger.exception("Remote bundle sync failed for %s", run_id)
                        with self._lock:
                            if run_id in self._runs:
                                self._runs[run_id]["error"] = f"Completed, but artifact sync failed: {e}"
                                self._save_runs()
                else:
                    try:
                        bulk_catalog = getattr(app_state, "bulk_catalog", None)
                        duckdb_engine = getattr(app_state, "duckdb_engine", None)
                        if bulk_catalog is not None and duckdb_engine is not None:
                            bulk_catalog.reload()
                            bulk_catalog.mount_duckdb(duckdb_engine.conn, duckdb_engine.lock)
                        from routes.extensions import refresh_extension_runtime

                        if ext_name in YAML_RECIPE_ALIASES:
                            for reg_name in list(app_state.extension_registry.keys()):
                                refresh_extension_runtime(app_state, reg_name)
                        else:
                            ext = app_state.extension_registry.get(ext_name)
                            if ext is not None and hasattr(ext, "on_workflow_completed"):
                                ext.on_workflow_completed(rec_snapshot)
                            refresh_extension_runtime(app_state, ext_name)
                        refreshed = True
                    except Exception as e:
                        logger.exception("Post-workflow refresh failed for %s", ext_name)
                        with self._lock:
                            if run_id in self._runs:
                                self._runs[run_id]["error"] = f"Completed, but refresh failed: {e}"
                                self._save_runs()

                if refreshed:
                    with self._lock:
                        if run_id in self._runs:
                            self._runs[run_id]["refreshed"] = True
                            self._save_runs()
                    self._notify_ui(
                        "mcp",
                        {
                            "type": "extensions-changed",
                            "extension": ext_name,
                            "reason": "refresh",
                            "run_id": run_id,
                        },
                    )

                # Bridge Torc run & any RO-Crate metadata into GridSight LineageManager
                lm = getattr(app_state, "lineage_manager", None)
                if lm is not None and hasattr(lm, "record_workflow_run"):
                    try:
                        details = self._fetch_torc_details(torc_url, torc_wf_id)
                        ro_crate = None
                        for cand_dir in (
                            run_dir,
                            Path(rec_snapshot["output_dir"]) if rec_snapshot.get("output_dir") else None,
                        ):
                            if cand_dir and (cand_dir / "ro-crate-metadata.json").is_file():
                                ro_crate = json.loads(
                                    (cand_dir / "ro-crate-metadata.json").read_text("utf-8")
                                )
                                break
                        node = lm.record_workflow_run(
                            run_info=rec_snapshot,
                            jobs=details.get("jobs") or [],
                            ro_crate=ro_crate,
                        )
                        with self._lock:
                            if run_id in self._runs:
                                self._runs[run_id]["lineage_node_id"] = node.id
                                self._save_runs()
                    except Exception:
                        logger.warning("Failed to record workflow lineage for %s", run_id, exc_info=True)

            self._notify_ui(
                "mcp",
                {
                    "type": "workflow-updated",
                    "run_id": run_id,
                    "status": self._runs.get(run_id, {}).get("status", status),
                },
            )

        threading.Thread(target=_worker, name=f"torc-run-{run_id}", daemon=True).start()

    def _fetch_torc_details(self, torc_url: str, wf_id: int) -> dict[str, Any]:
        """Fetch live job states & results from torc-server (best-effort)."""
        if not torc_url or not wf_id:
            return {"jobs": [], "results": []}
        try:
            with httpx.Client(timeout=3.0) as client:
                jobs_r = client.get(f"{torc_url}/jobs", params={"workflow_id": wf_id})
                jobs = jobs_r.json().get("items", []) if jobs_r.status_code == 200 else []
                res_r = client.get(f"{torc_url}/results", params={"workflow_id": wf_id})
                results = res_r.json().get("items", []) if res_r.status_code == 200 else []
            return {"jobs": jobs, "results": results}
        except Exception:
            return {"jobs": [], "results": []}

    def list_runs(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            ordered = sorted(
                self._runs.values(),
                key=lambda r: r.get("started_at") or 0,
                reverse=True,
            )[:limit]
            return [dict(r) for r in ordered]

    def get_run(self, run_id: str, *, include_logs: bool = True) -> dict[str, Any]:
        with self._lock:
            rec = self._runs.get(run_id)
            if not rec:
                raise KeyError(f"Unknown workflow run: {run_id}")
            out = dict(rec)

        details = self._fetch_torc_details(
            out.get("torc_url") or "",
            int(out.get("torc_workflow_id") or 0),
        )
        out["jobs"] = details["jobs"]
        out["results"] = details["results"]
        if include_logs:
            out["runner_log"] = _tail_text(self.runs_dir / run_id / "runner.log")
        return out

    def wait_for_run(
        self,
        run_id: str,
        *,
        timeout_seconds: float = 300.0,
        poll_interval: float = 0.5,
    ) -> dict[str, Any]:
        """Block until ``run_id`` finishes (or ``timeout_seconds`` elapses) and
        return the enriched run detail (including ``refreshed``, ``jobs``, and
        ``runner_log``). Essential for unattended agentic loops."""
        deadline = time.time() + max(0.5, float(timeout_seconds))
        while True:
            with self._lock:
                rec = self._runs.get(run_id)
                if not rec:
                    raise KeyError(f"Unknown workflow run: {run_id}")
                status = rec.get("status")
                done = status in ("failed", "cancelled") or (
                    status == "completed"
                    and (rec.get("refreshed") or rec.get("error") is not None)
                )
            if done or time.time() >= deadline:
                out = self.get_run(run_id)
                out["timed_out"] = not done
                return out
            time.sleep(max(0.1, float(poll_interval)))

    def cancel_run(self, run_id: str) -> dict[str, Any]:
        with self._lock:
            rec = self._runs.get(run_id)
            if not rec:
                raise KeyError(f"Unknown workflow run: {run_id}")
            proc = self._runner_procs.get(run_id)
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                except Exception:
                    pass
            rec["status"] = "cancelled"
            rec["finished_at"] = time.time()
            self._save_runs()
        self._notify_ui("mcp", {"type": "workflow-updated", "run_id": run_id, "status": "cancelled"})
        return self.get_run(run_id)

    def retry_failed(self, run_id: str, app_state: Any) -> dict[str, Any]:
        with self._lock:
            rec = self._runs.get(run_id)
            if not rec:
                raise KeyError(f"Unknown workflow run: {run_id}")
            torc_url = rec["torc_url"]
            wf_id = int(rec["torc_workflow_id"])
            target_name = rec.get("target") or "local"

        bins = self.find_binaries()
        torc_bin = bins.get("torc_path")
        if not torc_bin:
            raise RuntimeError("Torc CLI binary is not installed")

        target = self.get_target(target_name)
        if target.kind == "local":
            torc_url = self.ensure_local_server()

        # Reset failed jobs via Torc CLI
        proc = subprocess.run(
            [torc_bin, "--url", torc_url, "workflows", "reset-status", str(wf_id), "--failed-only"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"torc reset-status failed: {proc.stderr.strip() or proc.stdout.strip()}"
            )

        with self._lock:
            self._runs[run_id]["status"] = "running"
            self._runs[run_id]["error"] = None
            self._runs[run_id]["finished_at"] = None
            self._runs[run_id]["torc_url"] = torc_url
            self._save_runs()

        self._launch_runner_thread(
            run_id=run_id,
            torc_bin=torc_bin,
            torc_url=torc_url,
            torc_wf_id=wf_id,
            target=target,
            run_dir=self.runs_dir / run_id,
            app_state=app_state,
        )
        return self.get_run(run_id)
