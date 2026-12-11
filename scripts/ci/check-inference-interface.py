#!/usr/bin/env python3
"""Fail CI when new local inference features add a private provider transport."""
from __future__ import annotations

from pathlib import Path
import re
import sys

SOURCE_ROOTS = ("extension", "scripts", "native")
SOURCE_SUFFIXES = {".js", ".cjs", ".mjs", ".py", ".swift"}
IGNORED_PARTS = {".git", "node_modules", "__pycache__"}

INFERENCE_ENDPOINT = re.compile(
    r"/api/(?:generate|chat|embed|embeddings|pull|tags|ps|show)\b",
    re.IGNORECASE,
)
LOCAL_ENDPOINT = re.compile(
    r"(?:127\.0\.0\.1|localhost|\[::1\])\s*:\s*1143[45]\b"
    r"|\bOLLAMA_(?:BASE|URL|PORT)\b|\bollamaUrl\b|\bollama_url\b",
    re.IGNORECASE,
)
DIRECT_TRANSPORT = re.compile(
    r"\b(?:urllib\.request\.(?:Request|urlopen|build_opener)"
    r"|http\.client\.HTTPConnection"
    r"|http\.(?:request|get)|https\.(?:request|get)"
    r"|fetch|axios\.(?:request|get|post)"
    r"|got\.(?:get|post)|undici\.request"
    r"|requests\.(?:request|get|post)"
    r"|httpx\.(?:request|get|post|AsyncClient)"
    r"|aiohttp\.ClientSession)\s*\("
    r"|\b(?:OPENER|opener|OLLAMA_OPENER)\.open\s*\("
    r"|\bURLSession\b|\bURLRequest\b",
    re.IGNORECASE,
)
COREML_ADAPTER_BYPASS = re.compile(
    r"(?:\bfrom\s+coreml_backend\s+import\b|\bimport\s+coreml_backend\b|"
    r"\bcoreml_backend\.(?:worker_for|ModelWorker|request|generate)\b|\bworker_for\s*\()",
    re.IGNORECASE,
)
OLLAMA_CLIENT_CALL = re.compile(
    r"\bollama\.(?:Client|AsyncClient|generate|chat|embed|embeddings|pull)\s*\(",
    re.IGNORECASE,
)

# Only existing transport owners and manager-owned backend adapters belong
# here. New local AI consumers must use a shared client; each exception needs
# a concrete rationale and should be removed when its migration is complete.
LEGACY_DIRECT_TRANSPORTS = {
    "extension/codex/ai-review-reply.js": "Existing inline-review transport pending its shared-client migration.",
    "extension/search/ollama.js": "Shared Ollama-specific extension adapter and current Node HTTP transport owner.",
    "scripts/ai-commit.py": "Existing commit-generation wrapper with backend selection and retry behavior.",
    "scripts/coreml-backend.py": "Manager-owned Core ML backend adapter and process runner.",
    "scripts/configurator.py": "Settings-only model discovery, capability checks, and explicit model pulls.",
    "scripts/model-picker.py": "Standalone model picker for local installed-model discovery.",
    "scripts/model-residency.py": "Manager-owned observer for resident Ollama model inventory.",
    "scripts/ollama-concurrency.py": "Ollama service lifecycle, startup, and recovery probes.",
    "scripts/ollama-scheduler.py": "Scheduler-owned metadata probes and optional model prewarming.",
    "scripts/sensitive-context.py": "Existing local-only sensitive-text classifier transport.",
}


def has_direct_local_inference_transport(source: str) -> bool:
    """Return whether source opens a provider transport for local inference."""
    if COREML_ADAPTER_BYPASS.search(source) or OLLAMA_CLIENT_CALL.search(source):
        return True
    if INFERENCE_ENDPOINT.search(source) and DIRECT_TRANSPORT.search(source):
        return True
    lines = source.splitlines()
    for index in range(len(lines)):
        context = "\n".join(lines[max(0, index - 2):index + 3])
        if LOCAL_ENDPOINT.search(context) and DIRECT_TRANSPORT.search(context):
            return True
    return False


def iter_source_files(root: Path):
    for directory in SOURCE_ROOTS:
        base = root / directory
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            if not path.is_file() or path.suffix.lower() not in SOURCE_SUFFIXES:
                continue
            relative = path.relative_to(root).as_posix()
            if relative.startswith("scripts/ci/") or any(part in IGNORED_PARTS for part in path.parts):
                continue
            yield path


def check_repository(root: Path) -> list[str]:
    """Return policy violations and missing shared-client API guarantees."""
    root = Path(root)
    errors = []
    for path in iter_source_files(root):
        relative = path.relative_to(root).as_posix()
        try:
            source = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as error:
            errors.append(f"{relative}: could not inspect source ({error})")
            continue
        if has_direct_local_inference_transport(source) and relative not in LEGACY_DIRECT_TRANSPORTS:
            errors.append(f"{relative}: direct local inference transport bypasses the shared clients")

    python_client = root / "scripts/inference-ipc.py"
    if not python_client.is_file():
        errors.append("missing shared Python inference client: scripts/inference-ipc.py")
    else:
        source = python_client.read_text(encoding="utf-8")
        for function in ("request", "request_stream"):
            if not re.search(rf"^def {function}\s*\(", source, re.MULTILINE):
                errors.append(f"shared Python inference client does not expose {function}()")

    javascript_client = root / "extension/search/inference-ipc.js"
    if not javascript_client.is_file():
        errors.append("missing shared JavaScript inference client: extension/search/inference-ipc.js")
    else:
        source = javascript_client.read_text(encoding="utf-8")
        exported = re.search(r"module\.exports\s*=\s*\{([^}]*)\}", source, re.DOTALL)
        if not exported or not all(re.search(rf"\b{name}\b", exported.group(1))
                                   for name in ("request", "requestStream")):
            errors.append("shared JavaScript inference client must export request() and requestStream()")
    return errors


def main() -> int:
    root = Path(__file__).resolve().parents[2]
    errors = check_repository(root)
    if errors:
        print("Shared inference interface policy failed:", file=sys.stderr)
        for error in errors:
            print(f"- {error}", file=sys.stderr)
        return 1
    print("Shared inference interface policy passed: no unapproved direct local inference transports.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
