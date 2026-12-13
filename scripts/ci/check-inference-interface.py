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

INFERENCE_EXECUTION_ENDPOINT = re.compile(
    r"/api/(?:generate|chat|embed|embeddings|pull)\b",
    re.IGNORECASE,
)

# Every direct transport owner must be classified as a scheduler client,
# a manager-owned adapter, the scheduler itself, or read-only control-plane code.
DIRECT_TRANSPORT_OWNERS = {
    "extension/search/ollama.js": "Shared Node HTTP adapter; every provider request holds a shared scheduler lease.",
    "scripts/commits/ai.py": "Commit and spellcheck wrappers send inference.request through the shared manager.",
    "scripts/inference/manager.py": "The sole Ollama and Core ML provider manager; both backends acquire request_slot().",
    "scripts/inference/coreml-backend.py": "Core ML runner adapter invoked by inference-manager.py while its scheduler lease is held.",
    "scripts/configurator.py": "Settings model discovery, capability checks, and explicit pulls use request_slot().",
    "scripts/models/picker.py": "Standalone installed-model inventory reads use request_slot().",
    "scripts/models/residency.py": "Read-only /api/ps observations; no inference inputs or model execution.",
    "scripts/ollama/concurrency.py": "Readiness, recovery, and legacy-worker inventory only; no model execution.",
    "scripts/ollama/scheduler.py": "Shared scheduler implementation, residency probes, and idle-only maintenance.",
    "scripts/sensitive/context.py": "Local-only classifier transport; each provider request holds request_slot().",
    "scripts/commits/post-spellcheck.py": "The embedded Inkwell loopback transport runs inside an exclusive background scheduler lease.",
}

# Check the admission boundary in the function that actually opens each
# managed provider transport, not merely the presence of an import somewhere
# in the same file.
SCHEDULED_TRANSPORTS = {
    "extension/search/ollama.js": {
        "requestJson": ("withOllamaLease(", "postLocalInference("),
        "getJson": ("withOllamaLease(", "http.get("),
    },
    "scripts/commits/ai.py": {
        "ollama_json": ("inference_ipc.request_manager(",),
        "spellcheck_json": ("inference_ipc.request_manager(",),
    },
    "scripts/inference/manager.py": {
        "ollama_request": ("with ollama_scheduler.request_slot(", "open_ollama_request("),
        "coreml_request": ("with ollama_scheduler.request_slot(", "_COREML_HANDLER("),
    },
    "scripts/sensitive/context.py": {
        "request": ("with request_slot(", "connection.request("),
    },
    "scripts/commits/post-spellcheck.py": {
        "request_inkwell": ("ollama_scheduler.request_slot(", "subprocess.run("),
    },
    "scripts/configurator.py": {
        "fetch_ollama_models": ("with request_slot(", "opener.open("),
        "ollama_request": ("with request_slot(", "opener.open("),
    },
    "scripts/models/picker.py": {
        "installed_local_models": ("with request_slot(", "OLLAMA_OPENER.open("),
    },
}

# Feature entry points must continue to call one of the audited shared clients.
MANAGED_FEATURE_CLIENTS = {
    "extension/codex/ai-review-reply.js": (
        "require('../search/ollama')",
        "request = requestJson",
        "request(ollamaUrl, '/api/generate'",
    ),
    "extension/commits/chatgpt-title.js": (
        "require('../search/ollama')",
        "requestJson(",
    ),
    "extension/commits/spellcheck/native-bridge.js": (
        "require('../../search/ollama')",
        "requestJson",
    ),
    "extension/search/index.js": (
        "require('./ollama')",
        "embedTexts(",
    ),
    "extension/search/view.js": (
        "require('./ollama')",
        "ask(",
    ),
    "scripts/sensitive/audit.py": (
        "from sensitive_context import ContextUnavailable, LocalOllama, classify",
        "classify(documents",
    ),
    "scripts/sensitive/cache.py": (
        "from sensitive_context import ContextUnavailable, LocalOllama",
        "client.verified_model(",
    ),
    "scripts/sensitive/commit-scan.py": (
        "from sensitive_context import TOTAL_SECONDS, classify",
        "classify(",
    ),
    "scripts/sensitive/media.py": (
        "from sensitive_context import ContextUnavailable, LocalOllama, reuse_inference",
        "client.request('/api/chat'",
    ),
    "scripts/sensitive/push-protection.py": (
        "from sensitive_context import classify",
        "classify(",
    ),
    "scripts/configurator.py": (
        "from sensitive_context import ContextUnavailable, LocalOllama, local_model_tag",
        "client.models(",
    ),
}

# These owners perform only read-only control-plane work. If they gain an
# inference or model-download endpoint, they must move under SCHEDULED_TRANSPORTS.
CONTROL_PLANE_TRANSPORTS = {
    "scripts/models/residency.py": "resident-model observation",
    "scripts/ollama/concurrency.py": "service readiness, recovery, and legacy-worker retirement",
}
MANAGER_ADAPTERS = {
    "scripts/inference/coreml-backend.py": "Core ML process adapter called only from the scheduled manager",
}
SCHEDULER_IMPLEMENTATION = "scripts/ollama/scheduler.py"


def _python_function_body(source: str, name: str) -> str:
    """Return one Python function body without accidentally matching a later function."""
    lines = source.splitlines()
    pattern = re.compile(rf"^(\s*)def {re.escape(name)}\s*\(")
    for start, line in enumerate(lines):
        match = pattern.match(line)
        if not match:
            continue
        indentation = len(match.group(1))
        end = len(lines)
        for index in range(start + 1, len(lines)):
            candidate = lines[index]
            if not candidate.strip():
                continue
            candidate_indent = len(candidate) - len(candidate.lstrip())
            if (candidate_indent <= indentation
                    and re.match(r"(?:async\s+)?(?:def|class)\s+", candidate.lstrip())):
                end = index
                break
        return "\n".join(lines[start:end])
    return ""


def _javascript_function_body(source: str, name: str) -> str:
    """Return one top-level JavaScript function body."""
    start = re.search(rf"^function\s+{re.escape(name)}\s*\(", source, re.MULTILINE)
    if not start:
        return ""
    following = re.search(
        r"^function\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\(",
        source[start.end():],
        re.MULTILINE,
    )
    end = start.end() + following.start() if following else len(source)
    return source[start.start():end]


def check_scheduler_coverage(root: Path) -> list[str]:
    """Verify every managed inference path crosses the shared scheduler."""
    root = Path(root)
    errors = []
    source_cache = {}

    def read(relative):
        if relative not in source_cache:
            try:
                source_cache[relative] = (root / relative).read_text(encoding="utf-8")
            except (OSError, UnicodeError):
                source_cache[relative] = None
        if source_cache[relative] is None:
            errors.append(f"{relative}: missing or unreadable scheduler-audit source")
        return source_cache[relative]

    for relative, functions in SCHEDULED_TRANSPORTS.items():
        source = read(relative)
        if source is None:
            continue
        for name, markers in functions.items():
            body = (_javascript_function_body(source, name) if relative.endswith(".js")
                    else _python_function_body(source, name))
            if not body:
                errors.append(f"{relative}: missing scheduled transport function {name}()")
                continue
            position = 0
            for marker in markers:
                found = body.find(marker, position)
                if found < 0:
                    errors.append(
                        f"{relative}: {name}() must hold the shared scheduler before {marker}"
                    )
                    break
                position = found + len(marker)

    for relative, markers in MANAGED_FEATURE_CLIENTS.items():
        source = read(relative)
        if source is None:
            continue
        for marker in markers:
            if marker not in source:
                errors.append(
                    f"{relative}: managed inference must continue using its shared client ({marker})"
                )

    scheduler_source = read(SCHEDULER_IMPLEMENTATION)
    if scheduler_source is not None:
        if not _python_function_body(scheduler_source, "request_slot"):
            errors.append(f"{SCHEDULER_IMPLEMENTATION}: missing shared request_slot() admission")
        for name in ("prewarm_models", "unload_idle_model"):
            body = _python_function_body(scheduler_source, name)
            if not body or any(marker not in body for marker in (
                "active.lock", "try_lock(active_fd)", "TICKET.fullmatch(entry.name)",
            )):
                errors.append(
                    f"{SCHEDULER_IMPLEMENTATION}: {name}() must use the idle-only shared scheduler lock"
                )

    for relative, description in CONTROL_PLANE_TRANSPORTS.items():
        source = read(relative)
        if source is not None and INFERENCE_EXECUTION_ENDPOINT.search(source):
            errors.append(
                f"{relative}: {description} must remain read-only; managed inference must use the shared scheduler"
            )

    classified = (
        set(SCHEDULED_TRANSPORTS)
        | set(CONTROL_PLANE_TRANSPORTS)
        | set(MANAGER_ADAPTERS)
        | {SCHEDULER_IMPLEMENTATION}
    )
    if set(DIRECT_TRANSPORT_OWNERS) != classified:
        errors.append("direct transport owners must each have exactly one scheduler, manager, or control-plane classification")

    ai_commit = read("scripts/commits/ai.py")
    if ai_commit is not None and re.search(
        r"\b(?:worker_for|generate_with_worker)\s*\(", ai_commit
    ):
        errors.append("scripts/commits/ai.py: Core ML runners must be invoked only through the scheduled inference manager")
    return errors


def has_direct_local_inference_transport(source: str) -> bool:
    """Return whether source opens a provider transport for local inference."""
    if COREML_ADAPTER_BYPASS.search(source) or OLLAMA_CLIENT_CALL.search(source):
        return True
    lines = source.splitlines()
    for index in range(len(lines)):
        context = "\n".join(lines[max(0, index - 3):index + 4])
        if ((INFERENCE_ENDPOINT.search(context) or LOCAL_ENDPOINT.search(context))
                and DIRECT_TRANSPORT.search(context)):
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
        if has_direct_local_inference_transport(source) and relative not in DIRECT_TRANSPORT_OWNERS:
            errors.append(f"{relative}: direct local inference transport bypasses the shared clients")

    errors.extend(check_scheduler_coverage(root))

    python_client = root / "scripts/inference/ipc.py"
    if not python_client.is_file():
        errors.append("missing shared Python inference client: scripts/inference/ipc.py")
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
