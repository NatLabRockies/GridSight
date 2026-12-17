"""Unit tests for ExtensionCredentialSpec, ExtensionSecretStore, and startup injection."""
from __future__ import annotations

import os
from pathlib import Path
import stat
import sys

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from gridsight.extensions import (
    ExtensionContext,
    ExtensionCredentialSpec,
    ExtensionManifest,
    GridSightExtensionBase,
)
from lib.extensions.registry import ExtensionRegistry
from lib.secrets import ExtensionSecretStore


def test_secret_store_masks_secrets_and_sets_0600_permissions(tmp_path, monkeypatch):
    store = ExtensionSecretStore(tmp_path, use_os_keychain=False)
    specs = [
        ExtensionCredentialSpec(env_var="EXT_BASE_URL", label="Base URL", secret=False),
        ExtensionCredentialSpec(env_var="EXT_PASSWORD", label="Password", secret=True),
        ExtensionCredentialSpec(env_var="EXT_ENV_ONLY", label="From Env", secret=True, required=False),
    ]
    monkeypatch.setenv("EXT_ENV_ONLY", "from-env-secret")

    assert store.set_value("demo-ext", "EXT_BASE_URL", "https://api.example.com", secret=False) == "file"
    assert store.set_value("demo-ext", "EXT_PASSWORD", "super-secret-pw", secret=True) == "file"

    # File permissions must be owner-only (0600)
    secret_file = tmp_path / ".secrets" / "demo-ext.json"
    assert secret_file.exists()
    mode = stat.S_IMODE(os.stat(secret_file).st_mode)
    assert mode == 0o600

    # UI description NEVER exposes plaintext for secret=True
    ui_rows = {r["env_var"]: r for r in store.describe_for_ui("demo-ext", specs)}
    assert ui_rows["EXT_BASE_URL"]["configured"] is True
    assert ui_rows["EXT_BASE_URL"]["value"] == "https://api.example.com"
    assert ui_rows["EXT_PASSWORD"]["configured"] is True
    assert ui_rows["EXT_PASSWORD"]["value"] is None
    assert ui_rows["EXT_ENV_ONLY"]["configured"] is True
    assert ui_rows["EXT_ENV_ONLY"]["source"] == "env"
    assert ui_rows["EXT_ENV_ONLY"]["value"] is None

    # Resolved dict for extension runtime has actual values
    resolved = store.resolve_for_extension("demo-ext", specs)
    assert resolved == {
        "EXT_BASE_URL": "https://api.example.com",
        "EXT_PASSWORD": "super-secret-pw",
        "EXT_ENV_ONLY": "from-env-secret",
    }

    assert store.delete_value("demo-ext", "EXT_PASSWORD") is True
    assert store.get_value("demo-ext", "EXT_PASSWORD", secret=True) == (None, "unset")


def test_extension_registry_injects_resolved_credentials_on_startup(tmp_path, monkeypatch):
    monkeypatch.setenv("GRIDSIGHT_DISABLE_KEYCHAIN", "1")
    store = ExtensionSecretStore(tmp_path, use_os_keychain=False)
    store.set_value("cred-ext", "MY_API_TOKEN", "tok-12345", secret=True)

    captured: dict = {}

    class _CredExt(GridSightExtensionBase):
        def get_manifest(self) -> ExtensionManifest:
            return ExtensionManifest(
                name="cred-ext",
                display_name="Cred Ext",
                version="0.1.0",
                credentials=[
                    ExtensionCredentialSpec(env_var="MY_API_TOKEN", label="Token", secret=True),
                    ExtensionCredentialSpec(env_var="MY_ENDPOINT", label="Endpoint", secret=False, default="https://local"),
                ],
            )

        def on_startup(self, context: ExtensionContext) -> None:
            captured.update((context.config or {}).get("credentials") or {})

    reg = ExtensionRegistry()
    reg.register(_CredExt(), ExtensionContext(data_dir=tmp_path, config={}))
    try:
        assert captured == {"MY_API_TOKEN": "tok-12345", "MY_ENDPOINT": "https://local"}
    finally:
        reg.shutdown_all()


def test_windows_credential_manager_roundtrip(tmp_path):
    class _FakeWinCredMgr:
        def __init__(self):
            self.vault: dict[str, str] = {}

        def set(self, target: str, username: str, secret: str) -> bool:
            self.vault[target] = secret
            return True

        def get(self, target: str) -> str | None:
            return self.vault.get(target)

        def delete(self, target: str) -> bool:
            return self.vault.pop(target, None) is not None

    fake_win = _FakeWinCredMgr()
    store = ExtensionSecretStore(
        tmp_path,
        use_os_keychain=True,
        system_name="Windows",
        win_cred_mgr=fake_win,
    )
    assert store.backend_name == "windows_credential_manager"
    assert store.set_value("nlr-flf", "EPUD_MDM_PASSWORD", "win-secret", secret=True) == "windows_credential_manager"
    assert store.get_value("nlr-flf", "EPUD_MDM_PASSWORD", secret=True) == ("win-secret", "windows_credential_manager")
    # Secret must NOT be written to the JSON file when Windows Credential Manager succeeds
    assert not (tmp_path / ".secrets" / "nlr-flf.json").exists()
    assert store.delete_value("nlr-flf", "EPUD_MDM_PASSWORD") is True
    assert store.get_value("nlr-flf", "EPUD_MDM_PASSWORD", secret=True) == (None, "unset")
