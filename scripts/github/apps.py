"""Public App configuration and write-only macOS Keychain credential management."""

import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

from importaliases import script_directory


import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from platform_paths import sweetiebot_data

SERVICE = b"com.sweetiebot.github-apps"
ROLES = {"kefania", "lindsey"}
APP_IDS = {"kefania-pony": "5436431", "lindsey-pony": "5436447"}


def run_node(program, *args, **kwargs):
    # Finder-launched VS Code often lacks Homebrew in its inherited PATH.
    node = shutil.which("node") or next((str(path) for path in (
        Path("/opt/homebrew/bin/node"), Path("/usr/local/bin/node"))
        if path.is_file() and os.access(path, os.X_OK)), None)
    if not node:
        raise RuntimeError("Node.js was not found. Install Node.js, then retry App setup.")
    try:
        return subprocess.run([node, "-e", program, *args], **kwargs)
    except subprocess.TimeoutExpired:
        raise RuntimeError("App setup timed out. Check Keychain prompts and retry.") from None
    except OSError:
        raise RuntimeError("Node.js could not start. Check your Node.js installation and retry.") from None


def git_setting(name, value=None):
    args = ["git", "config", "--global"]
    args += ["--get", "sweetiebot." + name] if value is None else ["sweetiebot." + name, value]
    result = subprocess.run(args, capture_output=True, text=True, timeout=5)
    if value is not None and result.returncode:
        raise RuntimeError("Could not save GitHub App settings.")
    return result.stdout.strip() if result.returncode == 0 else ""


def app_status():
    # Never retrieve a password to render this page.
    apps = {}
    for role in sorted(ROLES):
        slug = git_setting(role + "-app-slug") or role + "-pony"
        apps[role] = {"id": git_setting(role + "-app-id") or APP_IDS.get(slug, ""),
                      "slug": slug,
                      "keyStored": git_setting(role + "-app-keychain") == "true"}
    return {"mode": git_setting("github-app-identity-mode") or "legacy",
            "keychainAvailable": sys.platform in ("darwin", "win32"),
            "apps": apps}


def windows_protect(data, *, decrypt=False):
    """Use the current Windows user's DPAPI profile, without prompts or plaintext files."""
    class Blob(ctypes.Structure):
        _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]

    buffer = ctypes.create_string_buffer(data)
    source = Blob(len(data), ctypes.addressof(buffer))
    result = Blob()
    crypt = ctypes.windll.crypt32
    operation = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    if not operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise RuntimeError("Windows could not access the protected App key.")
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.memset(result.data, 0, result.size)
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(result.data))


def windows_key_path(role):
    if role not in ROLES:
        raise ValueError("Unknown App role.")
    directory = sweetiebot_data() / "GitHub Apps"
    path = directory / (role + ".dpapi")
    if directory.is_symlink() or path.is_symlink():
        raise RuntimeError("Invalid App key location.")
    return path


def save_windows_key(role, data):
    path = windows_key_path(role)
    path.parent.mkdir(parents=True, exist_ok=True)
    encrypted = windows_protect(data)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(encrypted)
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def store_key(role, key):
    """Pass key bytes directly to Keychain Services, never argv, files or logs."""
    if role not in ROLES or sys.platform not in ("darwin", "win32"):
        raise ValueError("Secure App credential storage currently requires macOS Keychain.")
    data = key.encode("utf-8")
    if len(data) > 32768 or not re.fullmatch(
            r"-----BEGIN (RSA )?PRIVATE KEY-----\s+[A-Za-z0-9+/=\s]+-----END (RSA )?PRIVATE KEY-----\s*", key):
        raise ValueError("Choose an unencrypted GitHub App PEM private key.")
    validation = run_node("""
try {
  const key = require('node:crypto').createPrivateKey(require('node:fs').readFileSync(0));
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) process.exit(1);
} catch { process.exit(1); }
""", input=data, capture_output=True, timeout=10)
    if validation.returncode:
        raise ValueError("Choose a valid RSA GitHub App private key (2048 bits or larger).")
    if sys.platform == "win32":
        return save_windows_key(role, data)
    security = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
    core = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    pointer = ctypes.c_void_p
    integer = ctypes.c_uint32
    security.SecKeychainFindGenericPassword.argtypes = [pointer, integer, ctypes.c_char_p,
        integer, ctypes.c_char_p, pointer, pointer, ctypes.POINTER(pointer)]
    security.SecKeychainAddGenericPassword.argtypes = [pointer, integer, ctypes.c_char_p,
        integer, ctypes.c_char_p, integer, ctypes.c_char_p, pointer]
    security.SecKeychainItemModifyAttributesAndData.argtypes = [pointer, pointer, integer, ctypes.c_char_p]
    core.CFRelease.argtypes = [pointer]
    account = role.encode()
    item = pointer()
    # NULL password outputs locate the item without reading its secret.
    status = security.SecKeychainFindGenericPassword(None, len(SERVICE), SERVICE,
        len(account), account, None, None, ctypes.byref(item))
    if status == 0:
        try:
            status = security.SecKeychainItemModifyAttributesAndData(item, None, len(data), data)
        finally:
            core.CFRelease(item)
    elif status == -25300:  # errSecItemNotFound
        status = security.SecKeychainAddGenericPassword(None, len(SERVICE), SERVICE,
            len(account), account, len(data), data, None)
    if status:
        raise RuntimeError("Keychain could not save the App key. Unlock your login keychain and retry.")


def save_app(values):
    role = values.get("role", [""])[0]
    app_id = values.get("id", [""])[0].strip()
    slug = values.get("slug", [""])[0].strip().lower()
    if role not in ROLES or not re.fullmatch(r"[0-9]+", app_id) or not re.fullmatch(
            r"[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?", slug):
        raise ValueError("Enter a valid App ID and App slug.")
    key = values.get("key", [""])[0].strip()
    if key:
        store_key(role, key)
    git_setting(role + "-app-id", app_id)
    git_setting(role + "-app-slug", slug)
    if key:
        git_setting(role + "-app-keychain", "true")
    storage = "Windows user protection" if sys.platform == "win32" else "macOS Keychain"
    return {"message": "App settings saved." + (f" Private key stored with {storage}." if key else ""),
            **app_status()}


def save_mode(mode):
    if mode not in {"legacy", "separate-apps"}:
        raise ValueError("Choose a supported App identity mode.")
    if mode == "separate-apps":
        status = app_status()
        if any(not app["id"] or not app["keyStored"] for app in status["apps"].values()):
            raise ValueError("Save both App IDs and private keys before enabling separate Apps.")
    git_setting("github-app-identity-mode", mode)
    return {"message": "App identity mode saved. New local actions use this mode immediately."}


def check_connection(role, repository):
    if role not in ROLES or not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repository):
        raise ValueError("Enter the repository as owner/name.")
    here = script_directory(__file__)
    # Current directory layout, older installed payloads, and source checkout.
    module = next((path for path in (
        here / "github" / "app-identity.js",
        here / "github-app-identity.js",
        here.parent / "extension" / "github" / "app-identity.js",
    ) if path.is_file()), None)
    if module is None:
        raise RuntimeError("App connection checker is missing. Repair Sweetiebot and retry.")
    # Only the success identity is returned. Tokens and subprocess errors never
    # reach the page. No PR, comment or merge is created by this check.
    program = """
const {getRoleInstallationToken} = require(process.argv[1]);
process.env.SWEETIEBOT_BOT_IDENTITY_MODE = 'separate-apps';
async function check() {
  const result = await getRoleInstallationToken(process.argv[2], process.argv[3]);
  if (process.argv[2] === 'lindsey') {
    await getRoleInstallationToken('lindsey', process.argv[3], {readOnly: true});
  }
  return result;
}
check().then(
  result => console.log(JSON.stringify({login: result.login})),
  error => { console.log(JSON.stringify({error: error.message})); process.exitCode = 1; });
"""
    result = run_node(program, str(module), role, repository,
                            capture_output=True, text=True, timeout=95)
    try:
        payload = json.loads(result.stdout)
    except (ValueError, TypeError):
        raise RuntimeError("App connection check could not run. Check Node and Keychain access.") from None
    if result.returncode:
        # Authentication module emits fixed, credential-free messages.
        raise RuntimeError(payload.get("error", "App authentication failed."))
    return {"message": "Connected as " + payload["login"] + " for " + repository + "."}


if __name__ == "__main__" and sys.platform == "win32":
    if len(sys.argv) != 3 or sys.argv[1] != "--read-protected-key":
        raise SystemExit(2)
    try:
        path = windows_key_path(sys.argv[2])
        if path.stat().st_size > 65536:
            raise ValueError("Invalid protected key.")
        sys.stdout.buffer.write(windows_protect(path.read_bytes(), decrypt=True))
    except (OSError, RuntimeError, ValueError):
        raise SystemExit(1) from None
