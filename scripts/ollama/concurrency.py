#!/usr/bin/env python3
"""Recover local Ollama and retire the former dedicated macOS commit worker."""
from __future__ import annotations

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


import argparse
import file_lock as fcntl
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlsplit

LABEL = "dev.ponyfactor.sweetiebot-ollama"
LEGACY_URL = "http://127.0.0.1:11435"
URL = "http://127.0.0.1:11434"
CONFIG_KEY = "sweetiebot.ai-ollama-url"
DEFAULT_MAX_LOADED_MODELS = "3"
DEFAULT_NUM_PARALLEL = "4"
class NoOllamaRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoOllamaRedirect())


class OllamaUnavailable(RuntimeError):
    def __init__(self, reason, message):
        super().__init__(message)
        self.reason = reason


VERSION_PATTERN = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:[-+][0-9A-Za-z.-]+)?$"
)


def version_tuple(value):
    if not isinstance(value, str):
        return None
    match = VERSION_PATTERN.fullmatch(value.removeprefix("v"))
    return tuple(int(part) for part in match.groups()) if match else None


def api_version(url=URL, timeout=2):
    """Read a validated server version without probing or loading a model."""
    try:
        with OPENER.open(url.rstrip("/") + "/api/version", timeout=timeout) as response:
            payload = json.load(response)
        version = payload.get("version") if isinstance(payload, dict) else None
        return version if version_tuple(version) is not None else None
    except (OSError, ValueError, TypeError, UnicodeError):
        return None


def configured_parallelism(environment):
    """Parse the exact limit passed to a Sweetiebot-launched server."""
    raw = environment.get("OLLAMA_NUM_PARALLEL")
    if not isinstance(raw, str) or not re.fullmatch(r"[1-9][0-9]?", raw):
        return None
    value = int(raw)
    return value if value <= 64 else None


def detect_backend_capabilities(url=URL, state_directory=None):
    """Report only capabilities supported by API evidence or a live managed launch."""
    version = api_version(url)
    record = None
    if version is not None:
        from ollama_scheduler import read_backend_capabilities, scheduler_directory
        directory = Path(state_directory) if state_directory is not None else scheduler_directory()
        record = read_backend_capabilities(directory)
    parallelism = record["parallelism"] if record is not None else None
    parsed_version = version_tuple(version)
    supports_parallel = parallelism > 1 if parallelism is not None else None
    return {
        "backend": "ollama",
        "available": version is not None,
        "version": version,
        "concurrency": {
            "max_parallel_requests_per_model": parallelism,
            "supports_parallel_requests": supports_parallel,
        },
        "batching": {
            "compatible_generation_requests": supports_parallel,
            "embedding_inputs": parsed_version >= (0, 3, 4) if parsed_version is not None else None,
            "generation_input_arrays": False if parsed_version is not None else None,
        },
        "configuration_source": "sweetiebot-managed" if record is not None else "unknown",
    }


def ready(url=URL, timeout=2) -> bool:
    try:
        with OPENER.open(url + "/api/version", timeout=timeout) as response:
            return response.status == 200
    except OSError:
        return False


def installed_binary(home):
    paths = [shutil.which("ollama")]
    if sys.platform == "darwin":
        paths.extend(("/opt/homebrew/bin/ollama", "/usr/local/bin/ollama",
                      "/Applications/Ollama.app/Contents/Resources/ollama",
                      str(home / "Applications/Ollama.app/Contents/Resources/ollama")))
    return next((path for path in paths if path and os.path.isfile(path)
                 and os.access(path, os.X_OK)), None)


def recover(url, timeout, state_directory=None):
    """Start the configured loopback server after a refused connection."""
    deadline = time.monotonic() + timeout
    if url.rstrip("/") != URL:
        raise OllamaUnavailable(
            "ollama_unreachable",
            "The dedicated worker is retired; recovery requires the shared Ollama endpoint on port 11434.",
        )
    port = 11434
    home = Path.home()
    # Service recovery is independent of repository/job storage and shares
    # a startup lock across every Sweetiebot client.
    from ollama_scheduler import (
        clear_backend_capabilities, open_lock, private_directory,
        scheduler_directory, write_backend_capabilities,
    )
    state_directory = Path(state_directory) if state_directory is not None else scheduler_directory()
    private_directory(state_directory)
    lock = state_directory / f".ollama-start-{port}.lock"
    fd = open_lock(lock)
    with os.fdopen(fd, "r+b") as handle:
        while (remaining := deadline - time.monotonic()) > 0:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                # A previous caller may have timed out while its server is
                # still starting, or that server may already be ready.
                if ready(url, min(0.5, remaining)):
                    return
                time.sleep(min(0.1, max(0, deadline - time.monotonic())))
        else:
            raise OllamaUnavailable("ollama_unreachable", "Ollama is still starting. Check the local Ollama service.")
        if ready(url, min(0.5, remaining)):
            return
        clear_backend_capabilities(state_directory)

        binary = installed_binary(home)
        if not binary:
            raise OllamaUnavailable(
                "ollama_missing", "Ollama is not installed or its executable is missing. Install Ollama to generate commit titles."
            )
        environment = os.environ.copy()
        environment["OLLAMA_HOST"] = "127.0.0.1:11434"
        # Privacy is mandatory, not an inherited user preference.
        environment["OLLAMA_NO_CLOUD"] = "1"
        # Residency is independent of Sweetiebot's request admission limit.
        # Ollama checks model and context memory requirements and evicts idle
        # runners when necessary. Do not reserve memory or force preloads.
        environment.setdefault("OLLAMA_MAX_LOADED_MODELS", DEFAULT_MAX_LOADED_MODELS)
        # Permit Ollama to batch compatible requests on the same runner. The
        # shared scheduler still controls admission; never change a running
        # server or override an explicit server parallelism configuration.
        environment.setdefault("OLLAMA_NUM_PARALLEL", DEFAULT_NUM_PARALLEL)
        parallelism = configured_parallelism(environment)
        # Share the locked open file description with the detached server.
        # Closing this caller's descriptor (even on timeout or process exit)
        # must not permit another launch while the child is still alive.
        if os.name == "nt":
            # Windows record locks are process-owned. Hold the startup lock
            # until readiness and leave parallelism unverified after handoff.
            process = subprocess.Popen([binary, "serve"], cwd=home, env=environment,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
            while (remaining := deadline - time.monotonic()) > 0:
                if ready(url, min(0.5, remaining)):
                    return
                if process.poll() is not None:
                    break
                time.sleep(min(0.1, remaining))
            raise OllamaUnavailable("ollama_unreachable", "Could not start the local Ollama service.")
        process = subprocess.Popen([binary, "serve"], cwd=home, env=environment,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, start_new_session=True,
                                   pass_fds=(handle.fileno(),))
        # Publish as soon as the child inherits the lifetime lease. This also
        # covers callers that time out while the server is still starting.
        if process.poll() is None and parallelism is not None:
            try:
                write_backend_capabilities(state_directory, parallelism)
            except OSError:
                pass
        while (remaining := deadline - time.monotonic()) > 0:
            if ready(url, min(0.5, remaining)):
                return
            if process.poll() is not None:
                break
            time.sleep(min(0.1, remaining))
    raise OllamaUnavailable("ollama_unreachable", "Sweetiebot could not start Ollama at the configured local endpoint. Check the Ollama service and endpoint settings.")


def api_models(url: str, endpoint: str) -> dict[str, str]:
    """Require an actual Ollama model-list response, not just an open port."""
    with OPENER.open(url + endpoint, timeout=3) as response:
        payload = json.load(response)
    models = payload["models"]
    if not isinstance(models, list):
        raise ValueError("Invalid Ollama model list.")
    result = {}
    for model in models:
        name = model["name"]
        digest = model["digest"]
        if not isinstance(name, str) or not name or not isinstance(digest, str) or not digest:
            raise ValueError("Invalid Ollama model metadata.")
        result[name] = digest
    return result


def legacy_service_definition(binary: str, home: Path, parallel: str) -> dict:
    return {
        "Label": LABEL,
        "ProgramArguments": [binary, "serve"],
        "RunAtLoad": True,
        "KeepAlive": True,
        "EnvironmentVariables": {
            "HOME": str(home),
            "OLLAMA_HOST": "127.0.0.1:11435",
            "OLLAMA_MODELS": str(home / ".ollama/models"),
            "OLLAMA_MAX_LOADED_MODELS": "1",
            "OLLAMA_NUM_PARALLEL": parallel,
            "OLLAMA_CONTEXT_LENGTH": "4096",
            "OLLAMA_FLASH_ATTENTION": "1",
            "OLLAMA_KV_CACHE_TYPE": "q8_0",
            "OLLAMA_NO_CLOUD": "1",
        },
        # Do not persist prompts or inherited environment values in logs.
        "StandardOutPath": "/dev/null",
        "StandardErrorPath": "/dev/null",
    }


def legacy_agent_owned(agent: Path, home: Path) -> bool:
    if agent.is_symlink() or not agent.is_file():
        return False
    definition = plistlib.loads(agent.read_bytes())
    if not isinstance(definition, dict):
        return False
    arguments = definition.get("ProgramArguments", [])
    if not (
        isinstance(arguments, list) and len(arguments) == 2
        and isinstance(arguments[0], str) and Path(arguments[0]).is_absolute()
        and Path(arguments[0]).name == "ollama" and arguments[1] == "serve"
    ):
        return False
    # Only retire the known generated definitions. Extra launchd keys or
    # changed environment values may be intentional user customizations.
    return any(
        definition == legacy_service_definition(arguments[0], home, parallel)
        for parallel in ("4", "6")
    )


def uses_legacy_port(value: str) -> bool:
    try:
        endpoint = urlsplit(value)
        return endpoint.hostname in {"127.0.0.1", "localhost", "::1"} and endpoint.port == 11435
    except ValueError:
        return False


def migrate(home: Path | None = None) -> bool:
    """Retire only the known worker, after verifying the shared model inventory.

    An unavailable shared service, customized agent, busy legacy worker, or
    explicit legacy-port override leaves the installation intact for a retry.
    Never move or delete model files or stop an arbitrary process by port.
    """
    if sys.platform != "darwin":
        return False
    home = home or Path.home()
    agent = home / "Library/LaunchAgents" / (LABEL + ".plist")
    service = f"gui/{os.getuid()}/{LABEL}"
    git = ["/usr/bin/git", "config", "--global"]
    config = subprocess.run(
        [*git, "--get-all", CONFIG_KEY], capture_output=True, text=True, check=False, timeout=5,
    )
    if config.returncode not in (0, 1):
        raise RuntimeError("Could not read the existing Ollama endpoint.")
    values = config.stdout.splitlines() if config.returncode == 0 else []
    registered = subprocess.run(
        ["/bin/launchctl", "print", service], capture_output=True, text=True, check=False, timeout=5,
    )
    has_agent = agent.exists() or agent.is_symlink()
    if not has_agent and registered.returncode != 0 and LEGACY_URL not in values:
        return False
    if has_agent and not legacy_agent_owned(agent, home):
        raise RuntimeError("The legacy LaunchAgent is customized or symlinked; it was preserved.")
    if registered.returncode == 0:
        if not has_agent or not any(
            line.strip() == f"path = {agent}" for line in registered.stdout.splitlines()
        ):
            raise RuntimeError("The registered legacy service could not be matched to its LaunchAgent; it was preserved.")
    override = os.environ.get("SCM_TOOLKIT_AI_OLLAMA_URL", "")
    if uses_legacy_port(override) or any(uses_legacy_port(value) for value in values if value != LEGACY_URL):
        raise RuntimeError("An explicit legacy-port endpoint is configured; change it before retiring the worker.")
    if not ready(URL):
        raise RuntimeError("Start the shared Ollama service on port 11434, then rerun installation or repair.")
    shared = api_models(URL, "/api/tags")
    if registered.returncode == 0:
        legacy = api_models(LEGACY_URL, "/api/tags")
        if any(shared.get(name) != digest for name, digest in legacy.items()):
            raise RuntimeError("The shared Ollama service cannot see every legacy model; the worker was preserved.")
        if api_models(LEGACY_URL, "/api/ps"):
            raise RuntimeError("The legacy worker still has loaded models; allow its jobs and model keep-alive to finish, then retry.")
    if LEGACY_URL in values:
        # Match only the exact setting installed by Sweetiebot. Preserve all
        # other values, including explicitly configured custom endpoints.
        subprocess.run([*git, "--fixed-value", "--unset-all", CONFIG_KEY, LEGACY_URL],
                       check=True, capture_output=True, timeout=5)
    if registered.returncode == 0:
        subprocess.run(["/bin/launchctl", "bootout", service], check=True, capture_output=True, timeout=5)
        if subprocess.run(["/bin/launchctl", "print", service], capture_output=True,
                          check=False, timeout=5).returncode == 0:
            raise RuntimeError("The legacy worker is still registered; rerun repair to finish retirement.")
    if has_agent:
        if not legacy_agent_owned(agent, home):
            raise RuntimeError("The legacy LaunchAgent changed during migration; it was preserved.")
        agent.unlink()
    print("Retired the dedicated Sweetiebot Ollama worker; the shared service and model files are preserved.")
    return True


def migrate_if_needed() -> None:
    """A deferred optional-service migration must not block toolkit repair."""
    try:
        migrate()
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"Warning: Ollama worker retirement deferred: {error}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uninstall", action="store_true", help="Compatibility alias for safe retirement")
    parser.add_argument("--capabilities", action="store_true",
                        help="Report detected local Ollama concurrency and batching capabilities")
    args = parser.parse_args()
    if args.capabilities:
        print(json.dumps(detect_backend_capabilities(), separators=(",", ":")))
        raise SystemExit(0)
    migrate()
