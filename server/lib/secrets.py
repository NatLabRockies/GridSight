"""Cross-platform secure per-extension credential & environment variable store.

Stores `secret=True` extension credentials in the native OS credential store:
- **macOS (`Darwin`)**: macOS Keychain via `/usr/bin/security`
  (service `gridsight.ext.<ext_name>`).
- **Windows (`Windows`)**: Windows Credential Manager via stdlib `ctypes`
  (`Advapi32.dll` `CredWriteW` / `CredReadW` / `CredDeleteW`, DPAPI-encrypted
  per user profile, zero external dependencies).
- **Linux**: Python `keyring` (SecretService / KWallet) if installed.
- **Fallback (headless containers / CI / `GRIDSIGHT_DISABLE_KEYCHAIN=1`)**:
  local `$DATA_DIR/.secrets/<ext_name>.json` with `chmod 0600` (POSIX).

Non-secret configuration values (`secret=False`) are stored in the local config
file so extensions can declare all required env vars (URLs, usernames, data
directories, API passwords) in one unified manifest contract.
"""
from __future__ import annotations

import ctypes
import json
import logging
import os
from pathlib import Path
import platform
import re
import subprocess
from typing import Any

logger = logging.getLogger("gridsight.secrets")

_KEYCHAIN_SERVICE_PREFIX = "gridsight.ext."
_SAFE_NAME_RE = re.compile(r"[^a-zA-Z0-9._-]+")

# Windows Credential Manager constants
_CRED_TYPE_GENERIC = 1
_CRED_PERSIST_LOCAL_MACHINE = 2


def _safe_slug(name: str) -> str:
    return _SAFE_NAME_RE.sub("_", str(name or "").strip()) or "default"


class _WindowsCredentialManager:
    """Zero-dependency Windows Credential Manager wrapper using Advapi32.dll."""

    def __init__(self) -> None:
        from ctypes import wintypes

        class _FILETIME(ctypes.Structure):
            _fields_ = [("dwLowDateTime", wintypes.DWORD), ("dwHighDateTime", wintypes.DWORD)]

        class _CREDENTIALW(ctypes.Structure):
            _fields_ = [
                ("Flags", wintypes.DWORD),
                ("Type", wintypes.DWORD),
                ("TargetName", wintypes.LPWSTR),
                ("Comment", wintypes.LPWSTR),
                ("LastWritten", _FILETIME),
                ("CredentialBlobSize", wintypes.DWORD),
                ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
                ("Persist", wintypes.DWORD),
                ("AttributeCount", wintypes.DWORD),
                ("Attributes", ctypes.c_void_p),
                ("TargetAlias", wintypes.LPWSTR),
                ("UserName", wintypes.LPWSTR),
            ]

        self._CREDENTIALW = _CREDENTIALW
        self._PCREDENTIALW = ctypes.POINTER(_CREDENTIALW)
        advapi = ctypes.windll.advapi32  # type: ignore[attr-defined]
        self._advapi = advapi
        advapi.CredWriteW.argtypes = [self._PCREDENTIALW, wintypes.DWORD]
        advapi.CredWriteW.restype = wintypes.BOOL
        advapi.CredReadW.argtypes = [wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(self._PCREDENTIALW)]
        advapi.CredReadW.restype = wintypes.BOOL
        advapi.CredDeleteW.argtypes = [wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
        advapi.CredDeleteW.restype = wintypes.BOOL
        advapi.CredFree.argtypes = [ctypes.c_void_p]
        advapi.CredFree.restype = None

    def set(self, target: str, username: str, secret: str) -> bool:
        raw = secret.encode("utf-16-le")
        buf = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw) if raw else None
        cred = self._CREDENTIALW()
        cred.Flags = 0
        cred.Type = _CRED_TYPE_GENERIC
        cred.TargetName = target
        cred.CredentialBlobSize = len(raw)
        cred.CredentialBlob = ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte)) if buf else None
        cred.Persist = _CRED_PERSIST_LOCAL_MACHINE
        cred.UserName = username
        return bool(self._advapi.CredWriteW(ctypes.byref(cred), 0))

    def get(self, target: str) -> str | None:
        pcred = self._PCREDENTIALW()
        ok = self._advapi.CredReadW(target, _CRED_TYPE_GENERIC, 0, ctypes.byref(pcred))
        if not ok or not pcred:
            return None
        try:
            size = int(pcred.contents.CredentialBlobSize)
            if size <= 0 or not pcred.contents.CredentialBlob:
                return ""
            raw = bytes(ctypes.string_at(pcred.contents.CredentialBlob, size))
            return raw.decode("utf-16-le", errors="replace")
        finally:
            self._advapi.CredFree(pcred)

    def delete(self, target: str) -> bool:
        return bool(self._advapi.CredDeleteW(target, _CRED_TYPE_GENERIC, 0))


def _try_import_keyring() -> Any | None:
    try:
        import keyring  # type: ignore[import-not-found]
        return keyring
    except Exception:
        return None


class ExtensionSecretStore:
    """Manages extension credentials across macOS Keychain, Windows Credential Manager,
    Linux keyring, and a 0600 local fallback."""

    def __init__(
        self,
        data_dir: str | Path,
        *,
        use_os_keychain: bool | None = None,
        system_name: str | None = None,
        win_cred_mgr: Any | None = None,
    ) -> None:
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.secrets_dir = self.data_dir / ".secrets"
        self._system = system_name or platform.system()
        self._win_mgr = win_cred_mgr
        self._keyring = None

        if use_os_keychain is False:
            self.backend_name = "file"
            self.use_os_keychain = False
            return

        disable_env = os.environ.get("GRIDSIGHT_DISABLE_KEYCHAIN", "").strip().lower()
        if use_os_keychain is None and disable_env in ("1", "true", "yes"):
            self.backend_name = "file"
            self.use_os_keychain = False
            return

        if self._system == "Darwin" and Path("/usr/bin/security").exists():
            self.backend_name = "keychain"
            self.use_os_keychain = True
        elif self._system == "Windows":
            if self._win_mgr is None:
                try:
                    self._win_mgr = _WindowsCredentialManager()
                except Exception as exc:
                    logger.warning("Windows Credential Manager unavailable, using file fallback: %s", exc)
                    self._win_mgr = None
            if self._win_mgr is not None:
                self.backend_name = "windows_credential_manager"
                self.use_os_keychain = True
            else:
                self.backend_name = "file"
                self.use_os_keychain = False
        else:
            kr = _try_import_keyring()
            if kr is not None:
                self._keyring = kr
                self.backend_name = "keyring"
                self.use_os_keychain = True
            else:
                self.backend_name = "file"
                self.use_os_keychain = False

    def _service(self, ext_name: str) -> str:
        return f"{_KEYCHAIN_SERVICE_PREFIX}{_safe_slug(ext_name)}"

    def _win_target(self, ext_name: str, key: str) -> str:
        return f"{self._service(ext_name)}/{key}"

    def _file_path(self, ext_name: str) -> Path:
        return self.secrets_dir / f"{_safe_slug(ext_name)}.json"

    def _load_file(self, ext_name: str) -> dict[str, str]:
        p = self._file_path(ext_name)
        if not p.is_file():
            return {}
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            return {str(k): str(v) for k, v in data.items() if v is not None} if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _save_file(self, ext_name: str, data: dict[str, str]) -> None:
        self.secrets_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.secrets_dir, 0o700)
        except OSError:
            pass
        p = self._file_path(ext_name)
        p.write_text(json.dumps(data, indent=2), encoding="utf-8")
        try:
            os.chmod(p, 0o600)
        except OSError:
            pass

    def _os_set(self, ext_name: str, key: str, value: str) -> bool:
        try:
            if self.backend_name == "keychain":
                res = subprocess.run(
                    [
                        "/usr/bin/security",
                        "add-generic-password",
                        "-U",
                        "-s",
                        self._service(ext_name),
                        "-a",
                        key,
                        "-w",
                        value,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                return res.returncode == 0
            if self.backend_name == "windows_credential_manager" and self._win_mgr is not None:
                return bool(self._win_mgr.set(self._win_target(ext_name, key), key, value))
            if self.backend_name == "keyring" and self._keyring is not None:
                self._keyring.set_password(self._service(ext_name), key, value)
                return True
        except Exception as exc:
            logger.warning("OS secret store write failed (%s) for %s/%s: %s", self.backend_name, ext_name, key, exc)
        return False

    def _os_get(self, ext_name: str, key: str) -> str | None:
        try:
            if self.backend_name == "keychain":
                res = subprocess.run(
                    [
                        "/usr/bin/security",
                        "find-generic-password",
                        "-s",
                        self._service(ext_name),
                        "-a",
                        key,
                        "-w",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                return res.stdout.rstrip("\r\n") if res.returncode == 0 else None
            if self.backend_name == "windows_credential_manager" and self._win_mgr is not None:
                return self._win_mgr.get(self._win_target(ext_name, key))
            if self.backend_name == "keyring" and self._keyring is not None:
                return self._keyring.get_password(self._service(ext_name), key)
        except Exception:
            return None
        return None

    def _os_delete(self, ext_name: str, key: str) -> bool:
        try:
            if self.backend_name == "keychain":
                res = subprocess.run(
                    [
                        "/usr/bin/security",
                        "delete-generic-password",
                        "-s",
                        self._service(ext_name),
                        "-a",
                        key,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                return res.returncode == 0
            if self.backend_name == "windows_credential_manager" and self._win_mgr is not None:
                return bool(self._win_mgr.delete(self._win_target(ext_name, key)))
            if self.backend_name == "keyring" and self._keyring is not None:
                self._keyring.delete_password(self._service(ext_name), key)
                return True
        except Exception:
            return False
        return False

    def set_value(self, ext_name: str, env_var: str, value: str, *, secret: bool = True) -> str:
        """Store a credential or config value. Returns backend used."""
        if secret and self.use_os_keychain and self._os_set(ext_name, env_var, value):
            # Remove any stale fallback copy from disk if OS store succeeded
            stored = self._load_file(ext_name)
            if env_var in stored:
                stored.pop(env_var, None)
                self._save_file(ext_name, stored)
            return self.backend_name

        stored = self._load_file(ext_name)
        stored[env_var] = str(value)
        self._save_file(ext_name, stored)
        return "file"

    def get_value(self, ext_name: str, env_var: str, *, secret: bool = True) -> tuple[str | None, str]:
        """Retrieve `(value, source)` where source is OS backend name, 'file', 'env', or 'unset'."""
        if secret and self.use_os_keychain:
            kv = self._os_get(ext_name, env_var)
            if kv is not None and kv != "":
                return kv, self.backend_name
        stored = self._load_file(ext_name)
        if env_var in stored and stored[env_var] != "":
            return stored[env_var], "file"
        env_v = os.environ.get(env_var)
        if env_v is not None and env_v != "":
            return env_v, "env"
        return None, "unset"

    def delete_value(self, ext_name: str, env_var: str) -> bool:
        removed = False
        if self.use_os_keychain:
            removed = self._os_delete(ext_name, env_var) or removed
        stored = self._load_file(ext_name)
        if env_var in stored:
            stored.pop(env_var, None)
            self._save_file(ext_name, stored)
            removed = True
        return removed

    def resolve_for_extension(
        self,
        ext_name: str,
        specs: list[Any],
    ) -> dict[str, str]:
        """Resolve all declared credentials for `ext_name` into a dict for `ExtensionContext`."""
        resolved: dict[str, str] = {}
        for spec in specs or []:
            env_var = getattr(spec, "env_var", None)
            if not env_var:
                continue
            is_secret = bool(getattr(spec, "secret", True))
            val, _src = self.get_value(ext_name, env_var, secret=is_secret)
            if val is None and getattr(spec, "default", None) is not None:
                val = str(spec.default)
            if val is not None:
                resolved[env_var] = val
        return resolved

    def describe_for_ui(
        self,
        ext_name: str,
        specs: list[Any],
    ) -> list[dict[str, Any]]:
        """Return UI-safe metadata for declared credentials (NEVER returns plaintext secrets)."""
        out: list[dict[str, Any]] = []
        for spec in specs or []:
            env_var = getattr(spec, "env_var", None)
            if not env_var:
                continue
            is_secret = bool(getattr(spec, "secret", True))
            val, src = self.get_value(ext_name, env_var, secret=is_secret)
            if val is None and getattr(spec, "default", None) is not None:
                val = str(spec.default)
                src = "default"
            out.append({
                "env_var": env_var,
                "label": getattr(spec, "label", env_var),
                "secret": is_secret,
                "required": bool(getattr(spec, "required", True)),
                "description": getattr(spec, "description", ""),
                "placeholder": getattr(spec, "placeholder", ""),
                "configured": val is not None and val != "",
                "source": src,
                # Never expose plaintext for secret=True
                "value": None if is_secret else (val or ""),
            })
        return out
