"""One account-wide inference request queue shared by all Sweetiebot runtimes."""
from __future__ import annotations

import argparse
import errno
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
if os.name != "nt":
    import pwd
import re
import select
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid

if Path(__file__).resolve().parent.name == 'ollama' and (Path(__file__).resolve().parents[1] / 'importaliases.py').is_file():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import importaliases
importaliases.install()
import file_lock as fcntl
from model_residency import reconcile_ollama_memory_bytes
from platform_paths import pipe_readable, sweetiebot_data, windows_memory

WAIT_SECONDS = 300
MODEL_KEEP_ALIVE = json.loads(importaliases.source_path(importaliases.script_directory(__file__), "model-keep-alive.json").read_text(encoding="utf-8"))["default"]
MAX_ACTIVE = 4
INTERACTIVE_RESERVED_SLOTS = 1
MAX_CONFIGURED_ACTIVE = 64
GLOBAL_LIMIT_FILE = "max-active"
MODEL_LIMIT_FILE = "model-limits.json"
MODEL_LIMIT_BYTES = 65536
BACKEND_CAPABILITIES_FILE = "backend-capabilities.json"
BACKEND_CAPABILITIES_VERSION = 1
COREML_MODEL_KEY = hashlib.sha256(b"coreml").hexdigest()
TICKET_MODEL_OFFSET = 128
TICKET_CONTEXT_OFFSET = 192
TICKET_RESERVATION_OFFSET = 208
TICKET_BYPASSES_OFFSET = 224
LONG_CONTEXT_TOKENS = 8192
MAX_CONTEXT_BYPASSES = 2
# Bound pending tickets across every process, independently of active leases.
MAX_PENDING = 64
INTERACTIVE_PENDING_RESERVE = 8
QUEUE_FULL_EXIT = 75
CONTROL_CANCELLED_EXIT = 76
CONTROL_NAME = re.compile(r"^control-([0-9a-f]{32})$")
CONTROL_FLAG_OFFSET = 128
HEADROOM_MIB = 4096
SYSTEM_RESERVE_KEY = "sweetiebot.ai-system-memory-reserve-mib"
MAX_SYSTEM_RESERVE_MIB = 2**31 - 1
BASE_RESERVATION_MIB = 8192
ACTIVE = re.compile(r"^active-(\d+)-([0-9a-f]{32})$")
INFERENCE_ENDPOINTS = frozenset({"/api/generate", "/api/chat", "/api/embed", "/api/embeddings"})
AGING_NS = 30 * 10**9
RESIDENCY_HINT_NS = 2 * 10**9
RESIDENCY_PROBE_SECONDS = 1
PRIORITY_ORDER = ("interactive", "normal", "background")
PRIORITY_PREFERENCE_SOURCES = {
    "commit": "commit", "coreml": "commit", "search": "search",
    "review": "review", "privacy": "privacy", "inkwell": "inkwell",
    "settings": "settings", "picker": "settings",
}
# Keep legacy ticket codes stable while inserting normal between existing classes.
TICKET_PRIORITIES = ("interactive", "background", "normal")
TICKET = re.compile(r"^ticket-([012])-(\d+)-([0-9a-f]{32})$")
GROUP_KEY = re.compile(r"[0-9a-f]{64}")
MODEL_TAG = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}")
MAX_GROUP_ADMISSIONS = 3
GROUP_IDLE_NS = 60 * 10**9
RUNNER_OPTIONS = frozenset({"num_ctx", "num_batch", "num_gpu", "main_gpu",
                            "num_thread", "use_mmap", "use_mlock"})
REQUEST_OPTIONS = frozenset({"num_predict", "temperature", "top_k", "top_p", "min_p",
                             "seed", "stop", "repeat_penalty", "repeat_last_n",
                             "presence_penalty", "frequency_penalty", "typical_p",
                             "mirostat", "mirostat_eta", "mirostat_tau"})


DIAGNOSTIC_BYTES = 1024 * 1024
DIAGNOSTIC_SOURCES = frozenset({"unknown", "commit", "coreml", "inkwell", "privacy", "search", "review", "settings", "picker"})
DIAGNOSTIC_OPERATIONS = INFERENCE_ENDPOINTS | frozenset({"/api/tags", "/api/show", "/api/ps", "/api/pull", "unknown"})
DIAGNOSTIC_EVENTS = frozenset({"inference_queued", "inference_admitted", "inference_finished",
                               "model_loaded", "model_reused", "model_evicted",
                               "model_reuse_candidate", "model_prewarmed", "model_unloaded"})
DIAGNOSTIC_OUTCOMES = frozenset({"queued", "admitted", "completed", "failed", "queue_timeout", "queue_full", "cancelled", "abandoned",
                                 "observed", "candidate"})
DIAGNOSTIC_NUMBERS = ("queue_ms", "duration_ms", "reserve_mib", "available_mib", "active_count",
                      "swap_in_bytes", "swap_out_bytes", "ollama_model_bytes", "ollama_vram_bytes",
                      "ollama_weight_estimate_bytes", "ollama_reconciled_bytes",
                      "ollama_load_ns", "coreml_load_ns",
                      "first_token_estimate_ms", "generation_millitokens_per_second")


class QueueFullError(BlockingIOError):
    """Retryable admission rejection before any model work begins."""

    def __init__(self):
        super().__init__(errno.EAGAIN, "The shared Ollama request queue is full. Retry later.")


class ClientFailed(Exception):
    pass


class ClientAbandoned(Exception):
    pass


class ClientCancelled(InterruptedError):
    pass


class QueuedControlCancelled(ClientCancelled):
    """A settings cancellation stopped a request before admission."""


def diagnostic_record(item):
    """Strict schema: never accept arbitrary strings, model tags or paths."""
    if not isinstance(item, dict):
        return None
    if (item.get("event") not in DIAGNOSTIC_EVENTS or item.get("source") not in DIAGNOSTIC_SOURCES
            or item.get("operation") not in DIAGNOSTIC_OPERATIONS or item.get("outcome") not in DIAGNOSTIC_OUTCOMES
            or item.get("priority") not in PRIORITY_ORDER):
        return None
    stamp = item.get("timestamp")
    request_id = item.get("request_id")
    if not isinstance(stamp, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+00:00", stamp):
        return None
    if not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{32}", request_id):
        return None
    result = {key: item[key] for key in ("timestamp", "event", "source", "operation", "priority", "outcome", "request_id")}
    result["component"] = "inference"
    runner_id = item.get("runner_id")
    if (item["event"] == "inference_finished" and item["outcome"] == "completed"
            and item["operation"] in INFERENCE_ENDPOINTS
            and item["source"] not in {"unknown", "coreml"}
            and isinstance(runner_id, str) and GROUP_KEY.fullmatch(runner_id)):
        result["runner_id"] = runner_id
    for key in DIAGNOSTIC_NUMBERS:
        value = item.get(key)
        if type(value) is int and 0 <= value <= 2**53 - 1:
            result[key] = value
    if result["event"].startswith("model_"):
        count = item.get("model_count")
        if type(count) is not int or not 1 <= count <= 2**53 - 1:
            return None
        result["model_count"] = count
    return result


def response_load_ns(result, key="load_duration"):
    """Accept only bounded, integer backend-reported nanoseconds."""
    value = result.get(key) if isinstance(result, dict) else None
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def generation_timing(result):
    """Extract bounded numeric Ollama timing metadata, never response content.

    Unary results cannot reveal observed first-token latency. Estimate it from
    load, prompt evaluation and the mean time per generated token instead.
    """
    if not isinstance(result, dict) or result.get("error") or result.get("done") is not True:
        return {}
    count = result.get("eval_count")
    duration = result.get("eval_duration")
    valid = lambda value: type(value) is int and 0 <= value <= 2**53 - 1
    if not valid(count) or not valid(duration) or not count or not duration:
        return {}
    metrics = {}
    rate = count * 10**12 // duration
    if rate <= 2**53 - 1:
        metrics["generation_millitokens_per_second"] = rate
    load = result.get("load_duration")
    prompt = result.get("prompt_eval_duration")
    if valid(load) and valid(prompt):
        metrics["first_token_estimate_ms"] = (load + prompt + duration // count) // 10**6
    return metrics


def write_diagnostic(directory, **fields):
    """Best-effort bounded JSONL with cross-process rotation, outside queue lock."""
    try:
        record = diagnostic_record({**fields, "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds")})
        if record is None:
            return
        data = (json.dumps(record, separators=(",", ":")) + "\n").encode("utf-8")
        fd = open_lock(directory / "diagnostics.lock")
        try:
            # Diagnostics must not block inference behind another writer.
            if not try_lock(fd):
                return
            path = directory / "inference.jsonl"
            handle = open_lock(path)
            try:
                if os.fstat(handle).st_size + len(data) > DIAGNOSTIC_BYTES:
                    os.close(handle)
                    handle = None
                    os.replace(path, directory / "inference.jsonl.1")
                    handle = open_lock(path)
                os.lseek(handle, 0, os.SEEK_END)
                os.write(handle, data)
            finally:
                if handle is not None:
                    os.close(handle)
        finally:
            os.close(fd)
    except (OSError, ValueError, TypeError):
        pass


def read_inference_diagnostics(directory=None):
    """Read only bounded, validated local inference records for the dashboard."""
    directory = Path(directory) if directory is not None else scheduler_directory()
    records = []
    try:
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or not fcntl.private(info):
            return records
    except OSError:
        return records
    for path in (directory / "inference.jsonl", directory / "inference.jsonl.1"):
        try:
            fd = fcntl.open_file(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
            with os.fdopen(fd, "rb") as handle:
                info = os.fstat(handle.fileno())
                if not stat.S_ISREG(info.st_mode) or not fcntl.private(info) or info.st_size > DIAGNOSTIC_BYTES:
                    continue
                data = handle.read(DIAGNOSTIC_BYTES + 1)
            if len(data) > DIAGNOSTIC_BYTES:
                continue
            for line in data.splitlines():
                try:
                    record = diagnostic_record(json.loads(line))
                except (ValueError, TypeError, UnicodeError):
                    continue
                if record is not None:
                    records.append(record)
        except OSError:
            continue
    return records


RESIDENCY_BYTES = 1024 * 1024


class NoResidencyRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def probe_running_models():
    """Read actual local runners, never installed tags or requested models."""
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), NoResidencyRedirect())
    with opener.open("http://127.0.0.1:11434/api/ps", timeout=0.5) as response:
        data = response.read(RESIDENCY_BYTES + 1)
    if len(data) > RESIDENCY_BYTES:
        raise ValueError("Oversized Ollama running inventory")
    return json.loads(data)


def probe_installed_models():
    """Read bounded local artifact metadata, independently of residency."""
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), NoResidencyRedirect())
    with opener.open("http://127.0.0.1:11434/api/tags", timeout=0.5) as response:
        data = response.read(RESIDENCY_BYTES + 1)
    if len(data) > RESIDENCY_BYTES:
        raise ValueError("Oversized Ollama installed inventory")
    return json.loads(data)


def reconcile_running_models(inventory):
    """Return the authoritative local runner snapshot or reject malformed data.

    Do not infer a runner's configuration from a requested model or digest.
    Preserve distinct observed names and context lengths, even for aliases.
    """
    if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
        raise ValueError("Invalid Ollama running inventory")
    models = {}
    for item in inventory["models"]:
        if not isinstance(item, dict):
            raise ValueError("Invalid Ollama running model")
        if item.get("remote_host") or item.get("remote_model"):
            continue
        name = item.get("name") or item.get("model")
        digest = item.get("digest")
        if (not isinstance(name, str) or not name or len(name) > 512
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]*", name)
                or not isinstance(digest, str)
                or not re.fullmatch(r"(?:sha256:)?[0-9a-fA-F]{64}", digest)):
            raise ValueError("Invalid Ollama running model identity")
        digest = digest.removeprefix("sha256:").lower()
        model = {"name": name, "digest": digest}
        for field in ("context_length", "size", "size_vram"):
            if field in item:
                value = item[field]
                if type(value) is not int or not 0 <= value <= 2**53 - 1:
                    raise ValueError("Invalid Ollama running model size")
                model[field] = value
        identity = (name, digest, model.get("context_length", -1))
        if identity in models and models[identity] != model:
            raise ValueError("Conflicting Ollama running model observations")
        models[identity] = model
    return [models[key] for key in sorted(models)]


def parse_swap_activity(output, *, page_size=None):
    """Convert cumulative OS swap page counters to bytes, or return unknown."""
    if page_size is None:
        # macOS vm_stat reports the actual page size, which varies by CPU.
        match = re.search(r"\(page size of ([0-9]+) bytes\)", output)
        if not match:
            return None
        page_size = int(match[1])
        pattern = r"(?m)^(Swapins|Swapouts):\s*([0-9]+)\.\s*$"
        names = ("Swapins", "Swapouts")
    else:
        pattern = r"(?m)^(pswpin|pswpout)\s+([0-9]+)[ \t]*$"
        names = ("pswpin", "pswpout")
    if type(page_size) is not int or page_size <= 0:
        return None
    matches = re.findall(pattern, output)
    if len(matches) != 2 or {name for name, _ in matches} != set(names):
        return None
    counters = {name: int(value) * page_size for name, value in matches}
    if any(value > 2**53 - 1 for value in counters.values()):
        return None
    return {"swap_in_bytes": counters[names[0]], "swap_out_bytes": counters[names[1]]}


def probe_swap_activity():
    """Best-effort, bounded host-wide swap I/O observation; no page-out proxy."""
    try:
        if sys.platform == "darwin":
            result = subprocess.run(["/usr/bin/vm_stat"], capture_output=True, text=True,
                                    timeout=0.5, check=False)
            return parse_swap_activity(result.stdout) if result.returncode == 0 else None
        if sys.platform.startswith("linux"):
            with open("/proc/vmstat", encoding="ascii") as handle:
                output = handle.read(65537)
            if len(output) <= 65536:
                return parse_swap_activity(output, page_size=os.sysconf("SC_PAGE_SIZE"))
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        pass
    return None


def observed_memory(models):
    """Keep Ollama-reported total and VRAM separate, including unknown values."""
    memory = probe_swap_activity() or {}
    for field, key in (("size", "ollama_model_bytes"), ("size_vram", "ollama_vram_bytes")):
        total = (sum(model[field] for model in models)
                 if models is not None and all(field in model for model in models)
                 else None)
        memory[key] = total if total is not None and total <= 2**53 - 1 else None
    return {"swap_in_bytes": memory.get("swap_in_bytes"),
            "swap_out_bytes": memory.get("swap_out_bytes"),
            "ollama_model_bytes": memory["ollama_model_bytes"],
            "ollama_vram_bytes": memory["ollama_vram_bytes"]}


def previous_resident_identities(directory):
    """Read the preceding private, bounded observation, not installed tags."""
    try:
        fd = fcntl.open_file(directory / "residency.json", os.O_RDONLY |
                     getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if (not stat.S_ISREG(info.st_mode) or not fcntl.private(info) or info.st_size > RESIDENCY_BYTES):
                return None
            data = handle.read(RESIDENCY_BYTES + 1)
        if len(data) > RESIDENCY_BYTES:
            return None
        models = reconcile_running_models(json.loads(data))
        return resident_identities(models)
    except (OSError, ValueError, TypeError, UnicodeError):
        return None


def resident_identities(models):
    return {(model["name"], model["digest"], model.get("context_length", -1))
            for model in models}


def report_residency_changes(directory, previous, models):
    """Log counts only; disappearance is not proof of why a runner left."""
    if previous is None or models is None:
        return
    current = resident_identities(models)
    observation_id = uuid.uuid4().hex
    for event, count in (("model_loaded", len(current - previous)),
                         ("model_evicted", len(previous - current))):
        if count:
            write_diagnostic(directory, event=event, outcome="observed",
                             source="unknown", operation="/api/ps", priority="background",
                             request_id=observation_id, model_count=count)


def refresh_ollama_residency(directory=None, *, probe=None, installed_probe=None):
    """Replace the account-wide observation; None means unknown, not unloaded.

    Serialize observations across clients so a slow earlier probe cannot
    overwrite a newer one. A busy refresh is not grounds to trust old data.
    Never hold the admission guard while contacting Ollama.
    """
    directory = Path(directory) if directory is not None else scheduler_directory()
    temporary = None
    fd = None
    try:
        private_directory(directory)
        fd = open_lock(directory / "residency.lock")
        if not try_lock(fd):
            return None
        previous = previous_resident_identities(directory)
        try:
            models = reconcile_running_models((probe or probe_running_models)())
        except Exception:
            # Transport failures include truncated HTTP frames and malformed JSON.
            # Observation failure must never turn completed inference into an error.
            models = None
        installed = None
        if models and (installed_probe is not None or probe is None):
            try:
                installed = (installed_probe or probe_installed_models)()
            except Exception:
                # Missing metadata must not invalidate observed allocations.
                pass
        memory = observed_memory(models)
        memory.update(reconcile_ollama_memory_bytes(models, installed))
        snapshot = {
            "observed_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "models": models,
            "memory": memory,
        }
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8",
                                         prefix=".residency-", dir=directory,
                                         delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(snapshot, handle, separators=(",", ":"))
        os.replace(temporary, directory / "residency.json")
        temporary = None
        report_residency_changes(directory, previous, models)
        return snapshot
    except (OSError, ValueError, TypeError):
        return None
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
        if fd is not None:
            os.close(fd)


def warm_context(required):
    """Use stable context tiers so small prompt changes do not reload a runner."""
    return 1 << (max(4096, required) - 1).bit_length()


def residency_preference(model, directory=None):
    """Read account-wide retention preferences; invalid files restore defaults."""
    directory = Path(directory) if directory is not None else scheduler_directory()
    fd = None
    try:
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or not fcntl.private(info):
            return MODEL_KEEP_ALIVE
        fd = fcntl.open_file(directory / "model-residency-preferences.json",
                     os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0))
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or not fcntl.private(info) or info.st_size > MODEL_LIMIT_BYTES):
            return MODEL_KEEP_ALIVE
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(MODEL_LIMIT_BYTES + 1)
        if len(raw) > MODEL_LIMIT_BYTES:
            return MODEL_KEEP_ALIVE
        policy = json.loads(raw.decode("utf-8"))
        if not isinstance(policy, dict) or policy.keys() - {"default", "models"}:
            return MODEL_KEEP_ALIVE

        def duration(value):
            # JSON integers have the same meaning in Python and JavaScript.
            if type(value) not in (int, float) or not -1 <= value <= 86400 or int(value) != value:
                raise ValueError("Invalid residency preference")
            return "30m" if value == 1800 else int(value)

        default = duration(policy["default"]) if "default" in policy else MODEL_KEEP_ALIVE
        models = policy.get("models", {})
        if not isinstance(models, dict):
            return MODEL_KEEP_ALIVE
        preferences = {}
        for name, value in models.items():
            key = normalized_model(name)
            if not key or key in preferences:
                return MODEL_KEEP_ALIVE
            preferences[key] = duration(value)
        return preferences.get(normalized_model(model), default)
    except (OSError, ValueError, UnicodeError, RecursionError, OverflowError):
        return MODEL_KEEP_ALIVE
    finally:
        if fd is not None:
            os.close(fd)


def inference_payload(endpoint, payload, directory=None):
    """Apply shared idle retention without changing model identity or options."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict) or not payload.get("model"):
        return payload
    prepared = dict(payload)
    if "keep_alive" not in prepared:
        prepared["keep_alive"] = residency_preference(payload["model"], directory)
    if endpoint in ("/api/generate", "/api/chat") and ("prompt" in payload or "messages" in payload):
        options = dict(payload.get("options") or {})
        if "num_ctx" not in options:
            text_bytes = input_bytes(payload)
            output = options.get("num_predict", 1024)
            output = output if type(output) is int and output > 0 else 1024
            # UTF-8 byte count is a conservative token proxy, not tokenization.
            # Stable power-of-two tiers reduce runner reconfiguration between
            # features. Never shrink an explicit context or truncate input.
            options["num_ctx"] = warm_context(text_bytes + output + 512)
            prepared["options"] = options
    return prepared


def model_group_key(endpoint, payload):
    """Conservative scheduling affinity, not a model alias or residency claim."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict):
        return ""
    model = payload.get("model")
    if (not isinstance(model, str) or not MODEL_TAG.fullmatch(model)
            or payload.get("keep_alive", MODEL_KEEP_ALIVE) != MODEL_KEEP_ALIVE
            or not any(key in payload for key in ("prompt", "messages", "input"))):
        return ""
    options = payload.get("options", {})
    if not isinstance(options, dict) or set(options) - RUNNER_OPTIONS - REQUEST_OPTIONS:
        return ""
    runner = []
    for key in sorted(RUNNER_OPTIONS & options.keys()):
        value = options[key]
        if type(value) is not bool and (type(value) is not int or abs(value) > 2**53 - 1):
            return ""
        runner.append([key, value])
    family = "embedding" if endpoint in ("/api/embed", "/api/embeddings") else "generation"
    data = json.dumps([family, model, runner], separators=(",", ":")).encode("ascii")
    return hashlib.sha256(data).hexdigest()


def input_bytes(payload):
    def size(value):
        if isinstance(value, str):
            return len(value.encode("utf-8"))
        if isinstance(value, list):
            return sum(size(item) for item in value)
        if isinstance(value, dict):
            return sum(size(item) for key, item in value.items() if key != "images")
        return 0
    return sum(size(payload.get(key)) for key in ("prompt", "messages", "input", "system"))


def reservation_mib(endpoint, payload):
    """Conservative admission weight, not an exact model memory estimate."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict) or not payload.get("model"):
        return 0  # Exclusive compatibility lane for unknown/non-inference operations.
    options = payload.get("options") or {}
    context = options.get("num_ctx", 4096)
    if type(context) is not int or context <= 0:
        return 0
    # Charge a model-size-independent base plus 1 MiB per context token.
    # Large batches also contribute their aggregate input size. Ollama
    # remains responsible for actual weight/KV allocation and eviction.
    return min(2**31 - 1, BASE_RESERVATION_MIB + max(context, input_bytes(payload)))


def available_memory_bytes():
    """Available physical memory for inference and model selection."""
    if os.name == "nt":
        return windows_memory()[1]
    try:
        result = subprocess.run(["/usr/bin/memory_pressure", "-Q"], capture_output=True,
                                text=True, timeout=2, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode:
        return None
    output = result.stdout + "\n" + result.stderr
    total = re.search(r"The system has\s+(\d+)", output)
    free = re.search(r"System-wide memory free percentage:\s*([0-9]+(?:\.[0-9]+)?)%", output)
    if not total or not free:
        return None
    percentage = float(free.group(1))
    if not 0 <= percentage <= 100:
        return None
    return int(int(total.group(1)) * percentage / 100)


def available_memory_mib():
    available = available_memory_bytes()
    return available // 1024**2 if available is not None else None


def active_model_state(directory):
    """Read live kernel leases under the queue guard; reclaim crashed ones."""
    weights = []
    noninteractive = 0
    models = {}
    for entry in directory.iterdir():
        match = ACTIVE.fullmatch(entry.name)
        if not match:
            continue
        fd = open_lock(entry)
        try:
            if try_lock(fd):
                os.close(fd)
                fd = None
                entry.unlink(missing_ok=True)
            else:
                weights.append(int(match[1]))
                # Older helpers leave an empty file. Unknown metadata must
                # not be mistaken for an interactive reservation.
                metadata = fcntl.pread(fd, 67, 0)
                if metadata != b"0" and not re.fullmatch(rb"0 [0-9a-f]{64}", metadata):
                    noninteractive += 1
                match_model = re.fullmatch(rb"[012] ([0-9a-f]{64})", metadata)
                key = match_model[1].decode("ascii") if match_model else ""
                models[key] = models.get(key, 0) + 1
        finally:
            if fd is not None:
                os.close(fd)
    return weights, noninteractive, models


def active_reservation_state(directory):
    return active_model_state(directory)[:2]


def active_reservations(directory):
    return active_reservation_state(directory)[0]


def global_active_limit(directory):
    """Read the shared account preference; missing means the historical default."""
    try:
        fd = fcntl.open_file(directory / GLOBAL_LIMIT_FILE,
                     os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError:
        return MAX_ACTIVE
    except OSError:
        return 1
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or not fcntl.private(info):
            return 1
        value = os.read(fd, 33).strip()
        if info.st_size > 32 or not re.fullmatch(rb"[0-9]{1,2}", value):
            return 1
        limit = int(value)
        return limit if 1 <= limit <= MAX_CONFIGURED_ACTIVE else 1
    except OSError:
        return 1
    finally:
        os.close(fd)


def clear_backend_capabilities(directory):
    """Remove stale managed-server metadata before starting a replacement."""
    try:
        (Path(directory) / BACKEND_CAPABILITIES_FILE).unlink()
    except FileNotFoundError:
        pass


def write_backend_capabilities(directory, parallelism):
    """Publish only the numeric parallel limit supplied to our own Ollama child."""
    if type(parallelism) is not int or not 1 <= parallelism <= MAX_CONFIGURED_ACTIVE:
        return False
    directory = Path(directory)
    private_directory(directory)
    path = directory / BACKEND_CAPABILITIES_FILE
    payload = {
        "version": BACKEND_CAPABILITIES_VERSION,
        "backend": "ollama",
        "parallelism": parallelism,
    }
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=directory,
            prefix=".backend-capabilities-", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            if os.name != "nt":
                os.fchmod(stream.fileno(), 0o600)
            json.dump(payload, stream, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise
    return True


def read_backend_capabilities(directory):
    """Trust launch settings only while the managed server still holds its lease."""
    directory = Path(directory)
    capability_fd = lock_fd = None
    try:
        directory_info = directory.lstat()
        if (not stat.S_ISDIR(directory_info.st_mode) or not fcntl.private(directory_info)):
            return None
        capability_fd = fcntl.open_file(
            directory / BACKEND_CAPABILITIES_FILE,
            os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0),
        )
        info = os.fstat(capability_fd)
        if (not stat.S_ISREG(info.st_mode) or not fcntl.private(info) or info.st_size > 256):
            return None
        raw = os.read(capability_fd, 257)
        if len(raw) > 256:
            return None
        payload = json.loads(raw)
        if (not isinstance(payload, dict)
                or set(payload) != {"version", "backend", "parallelism"}
                or type(payload.get("version")) is not int
                or payload["version"] != BACKEND_CAPABILITIES_VERSION
                or payload.get("backend") != "ollama"
                or type(payload.get("parallelism")) is not int
                or not 1 <= payload["parallelism"] <= MAX_CONFIGURED_ACTIVE):
            return None
        lock_fd = fcntl.open_file(
            directory / ".ollama-start-11434.lock",
            os.O_RDWR | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0),
        )
        lock_info = os.fstat(lock_fd)
        if (not stat.S_ISREG(lock_info.st_mode) or not fcntl.private(lock_info)):
            return None
        if try_lock(lock_fd):
            return None
        return payload
    except (OSError, ValueError, TypeError, UnicodeError, RecursionError):
        return None
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
        if capability_fd is not None:
            os.close(capability_fd)


def backend_parallelism(directory):
    """Return a verified managed-server limit, or None when it is unobservable."""
    capabilities = read_backend_capabilities(directory)
    return capabilities["parallelism"] if capabilities is not None else None


def normalized_model(name):
    if not isinstance(name, str) or not MODEL_TAG.fullmatch(name):
        return ""
    return name.lower() if ":" in name.rsplit("/", 1)[-1] else name.lower() + ":latest"


def model_identity(endpoint, payload, backend="ollama"):
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict):
        return ""
    name = normalized_model(payload.get("model"))
    if not name:
        return ""
    if backend == "coreml":
        # One Core ML worker and its lock serialize every model on that adapter.
        return COREML_MODEL_KEY
    if backend != "ollama":
        return ""
    return hashlib.sha256(name.encode("ascii")).hexdigest()


def _model_limits(directory, parallelism):
    """Return validated admission limits and their canonical display names."""
    fallback = parallelism if parallelism is not None else 1
    limits = {COREML_MODEL_KEY: 1}
    named = {}
    try:
        fd = fcntl.open_file(directory / MODEL_LIMIT_FILE,
                     os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError:
        return limits, fallback, named
    except OSError:
        return limits, 1, {}
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or not fcntl.private(info) or info.st_size > MODEL_LIMIT_BYTES):
            return {COREML_MODEL_KEY: 1}, 1, {}
        raw = os.read(fd, MODEL_LIMIT_BYTES + 1)
        if len(raw) > MODEL_LIMIT_BYTES:
            return {COREML_MODEL_KEY: 1}, 1, {}
        entries = json.loads(raw)
        if not isinstance(entries, dict):
            return {COREML_MODEL_KEY: 1}, 1, {}
        for name, limit in entries.items():
            key = model_identity("/api/generate", {"model": name})
            if (not key or key in limits or type(limit) is not int
                    or not 1 <= limit <= MAX_CONFIGURED_ACTIVE):
                return {COREML_MODEL_KEY: 1}, 1, {}
            limits[key] = min(limit, parallelism) if parallelism is not None else limit
            named[normalized_model(name)] = limits[key]
        return limits, fallback, named
    except (OSError, ValueError, UnicodeError, RecursionError):
        return {COREML_MODEL_KEY: 1}, 1, {}
    finally:
        os.close(fd)


def model_limits(directory):
    """Bound model overrides by observed backend capacity; unknown Ollama is serial."""
    limits, fallback, _ = _model_limits(directory, backend_parallelism(directory))
    return limits, fallback


def read_concurrency_limits(directory=None):
    """Read current admission ceilings without creating files or contacting models."""
    directory = Path(directory) if directory is not None else scheduler_directory()
    try:
        info = directory.lstat()
        if (not stat.S_ISDIR(info.st_mode) or not fcntl.private(info)):
            return None
    except FileNotFoundError:
        pass
    except OSError:
        return None
    maximum = global_active_limit(directory)
    parallelism = backend_parallelism(directory)
    _, fallback, named = _model_limits(directory, parallelism)
    return {
        "global": maximum,
        "noninteractive": noninteractive_limit(maximum),
        "ollamaParallelism": parallelism,
        "ollamaDefault": min(maximum, fallback),
        "coreml": 1,
        "models": {name: min(maximum, limit) for name, limit in sorted(named.items())},
    }


def model_available(key, models, limits, fallback):
    # Requests without a trustworthy model identity remain under the global
    # admission ceiling; their leases still count against identified models.
    if not key:
        return True
    limit = limits.get(key, fallback)
    if limit is None:
        return True
    return models.get(key, 0) + models.get("", 0) < limit


def ticket_model(fd):
    raw = fcntl.pread(fd, 64, TICKET_MODEL_OFFSET)
    return raw.decode("ascii") if re.fullmatch(rb"[0-9a-f]{64}", raw) else ""


def context_class(context_tokens):
    if type(context_tokens) is not int or not 1 <= context_tokens <= 2**31 - 1:
        return ""
    return "long" if context_tokens > LONG_CONTEXT_TOKENS else "short"


def ticket_context_class(fd):
    raw = fcntl.pread(fd, 16, TICKET_CONTEXT_OFFSET).rstrip(b"\0")
    return context_class(int(raw)) if re.fullmatch(rb"[0-9]{1,10}", raw) else ""


def ticket_reservation(fd):
    raw = fcntl.pread(fd, 16, TICKET_RESERVATION_OFFSET).rstrip(b"\0")
    return int(raw) if re.fullmatch(rb"[0-9]{1,10}", raw) else None


def ticket_context_bypasses(fd):
    raw = fcntl.pread(fd, 8, TICKET_BYPASSES_OFFSET).rstrip(b"\0")
    return min(int(raw), MAX_CONTEXT_BYPASSES) if re.fullmatch(rb"[0-9]{1,2}", raw) else 0


def noninteractive_limit(max_active):
    # A single-slot scheduler must still make progress on background work.
    return max(1, max_active - INTERACTIVE_RESERVED_SLOTS)


def system_memory_reserve_mib():
    """Read account-wide headroom, ignoring repository-local preferences."""
    try:
        result = subprocess.run(
            ["git", "config", "--global", "--get", SYSTEM_RESERVE_KEY],
            cwd=Path.home(), capture_output=True, text=True, timeout=2, check=False,
        )
        value = result.stdout.strip()
        if result.returncode == 0 and re.fullmatch(r"[0-9]{1,10}", value):
            reserve = int(value)
            if 1 <= reserve <= MAX_SYSTEM_RESERVE_MIB:
                return reserve
    except (OSError, subprocess.SubprocessError):
        pass
    return HEADROOM_MIB


def read_memory_budget(directory=None):
    """Observe the shared admission budget without admitting inference or probing models."""
    available = available_memory_mib()
    headroom = system_memory_reserve_mib()
    directory = Path(directory) if directory is not None else scheduler_directory()
    reserved = None
    try:
        info = directory.lstat()
    except FileNotFoundError:
        reserved = 0
    except OSError:
        pass
    else:
        if stat.S_ISDIR(info.st_mode) and fcntl.private(info):
            try:
                fd = open_lock(directory / "queue.lock")
                try:
                    # Diagnostics must not wait behind an admission or hold the
                    # guard during the OS memory probe.
                    if try_lock(fd):
                        reserved = sum(active_reservations(directory))
                finally:
                    os.close(fd)
            except OSError:
                pass
    remaining = None
    pressure = "unknown"
    if available is not None and reserved is not None:
        remaining = max(0, available - reserved - headroom)
        if available < reserved:
            pressure = "capacity-shortfall"
        elif available < reserved + headroom:
            pressure = "reserve-pressure"
        else:
            pressure = "within-budget"
    return {
        "availableMiB": available,
        "systemReserveMiB": headroom,
        "activeReservationsMiB": reserved,
        "remainingMiB": remaining,
        "pressure": pressure,
    }


def can_admit(weights, requested, available, priority="interactive", *,
              noninteractive=None, max_active=MAX_ACTIVE, headroom_mib=HEADROOM_MIB):
    if not weights:
        return True  # Ollama may evict idle models to fit a single request.
    if noninteractive is None:
        noninteractive = len(weights)
    if priority != "interactive" and noninteractive >= noninteractive_limit(max_active):
        return False
    return (available is not None and len(weights) < max_active
            and sum(weights) + requested + headroom_mib <= available)


def scheduler_directory():
    if os.name == "nt":
        return sweetiebot_data() / "ollama-scheduler"
    # Resolve the OS account rather than a repository, window, or job path.
    return Path(pwd.getpwuid(os.getuid()).pw_dir) / "Library/Application Support/Sweetiebot/ollama-scheduler"


def private_directory(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or not fcntl.private(info):
        raise PermissionError("Sweetiebot's Ollama scheduler directory must be private and owned by the current user.")


def open_lock(path, exclusive=False):
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    if exclusive:
        flags |= os.O_EXCL
    fd = fcntl.open_file(path, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or not fcntl.private(info):
            raise PermissionError("Invalid Sweetiebot Ollama scheduler lock.")
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextmanager
def guard(directory):
    fd = open_lock(directory / "queue.lock")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def try_lock(fd, shared=False):
    try:
        fcntl.flock(fd, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def _write_control(fd, state, source, operation, priority):
    metadata = f"{state} {source} {operation} {priority}".encode("ascii")
    fcntl.pwrite(fd, metadata.ljust(CONTROL_FLAG_OFFSET, b"\0"), 0)


def _control_requested(fd):
    return fd is not None and fcntl.pread(fd, 1, CONTROL_FLAG_OFFSET) == b"1"


@contextmanager
def _live_control(path):
    """Open an existing, private control record without creating a stale target.

    The caller holds the queue guard. Only the request owner holds the record's
    lifetime lock; an unlocked record belongs to an already departed request.
    """
    fd = fcntl.open_file(path, os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or not fcntl.private(info)):
            yield None
        elif try_lock(fd):
            os.close(fd)
            fd = None
            path.unlink(missing_ok=True)
            yield None
        elif info.st_size != CONTROL_FLAG_OFFSET + 1:
            yield None
        else:
            yield fd
    finally:
        if fd is not None:
            os.close(fd)


def _control_record(path, fd):
    try:
        data = fcntl.pread(fd, CONTROL_FLAG_OFFSET + 1, 0)
        state, source, operation, priority = data[:CONTROL_FLAG_OFFSET].rstrip(b"\0").decode("ascii").split(" ")
        if (state not in ("queued", "admitted") or source not in DIAGNOSTIC_SOURCES
                or operation not in INFERENCE_ENDPOINTS or priority not in PRIORITY_ORDER
                or data[CONTROL_FLAG_OFFSET:] not in (b"0", b"1")):
            return None
        return {"requestId": CONTROL_NAME.fullmatch(path.name)[1], "state": state,
                "source": source, "operation": operation, "priority": priority,
                "cancelRequested": data[CONTROL_FLAG_OFFSET:] == b"1"}
    except (OSError, UnicodeError, ValueError):
        return None


def _control_records(directory):
    records = []
    for path in directory.iterdir():
        if not CONTROL_NAME.fullmatch(path.name):
            continue
        try:
            with _live_control(path) as fd:
                record = _control_record(path, fd) if fd is not None else None
                if record is not None:
                    records.append(record)
        except OSError:
            continue
    return sorted(records, key=lambda record: (record["state"], record["requestId"]))


def read_cancellable_requests(directory=None):
    directory = Path(directory) if directory is not None else scheduler_directory()
    try:
        if not directory.exists():
            return []
        private_directory(directory)
        with guard(directory):
            return _control_records(directory)
    except OSError:
        return []


def cancel_inference_request(request_id, directory=None):
    """Ask a cooperating live client to cancel; never kill a process or unlock a lease."""
    if not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{32}", request_id):
        raise ValueError("Invalid inference request ID.")
    directory = Path(directory) if directory is not None else scheduler_directory()
    if not directory.exists():
        return False
    private_directory(directory)
    path = directory / f"control-{request_id}"
    with guard(directory):
        try:
            with _live_control(path) as fd:
                if fd is None or _control_record(path, fd) is None:
                    return False
                fcntl.pwrite(fd, b"1", CONTROL_FLAG_OFFSET)
                return True
        except FileNotFoundError:
            return False


@contextmanager
def _diagnostic_lock(path):
    """Open existing private lock metadata without creating or reading it."""
    fd = fcntl.open_file(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or not fcntl.private(info):
            raise PermissionError("Invalid scheduler diagnostic lock.")
        yield fd
    finally:
        os.close(fd)


def read_inference_load(directory=None):
    """Sample live account-wide scheduler leases, not retained event logs.

    Never create or reap metadata, wait for admission, or read request contents.
    Unknown counts distinguish an unsafe or busy snapshot from an idle queue.
    """
    directory = Path(directory) if directory is not None else scheduler_directory()
    unknown = {"active": None, "queued": None}
    idle = {"active": 0, "queued": 0}
    try:
        info = directory.lstat()
    except FileNotFoundError:
        return idle
    except OSError:
        return unknown
    if not stat.S_ISDIR(info.st_mode) or not fcntl.private(info):
        return unknown
    try:
        # Serialize the brief observation with admissions and other readers.
        # A contended guard is not an empty queue.
        with _diagnostic_lock(directory / "queue.lock") as queue_fd:
            if not try_lock(queue_fd):
                return unknown
            queued = active = 0
            for entry in directory.iterdir():
                is_ticket = TICKET.fullmatch(entry.name)
                if not is_ticket and not ACTIVE.fullmatch(entry.name):
                    continue
                with _diagnostic_lock(entry) as fd:
                    if not try_lock(fd):
                        if is_ticket:
                            queued += 1
                        else:
                            active += 1
            # Exclusive compatibility work (including prewarming and unloading)
            # holds active.lock without creating a reservation file.
            try:
                with _diagnostic_lock(directory / "active.lock") as fd:
                    if not try_lock(fd, shared=True):
                        active = 1
            except FileNotFoundError:
                if active:
                    return unknown
            return {"active": active, "queued": queued}
    except FileNotFoundError:
        # A new scheduler directory may exist before its first admission.
        # If lease metadata is already present, do not claim it is idle.
        try:
            if not (directory / "queue.lock").exists() and not any(
                TICKET.fullmatch(entry.name) or ACTIVE.fullmatch(entry.name)
                or entry.name == "active.lock" for entry in directory.iterdir()
            ):
                return idle
        except OSError:
            pass
        return unknown
    except OSError:
        return unknown


def read_group(directory, now):
    """Read bounded, advisory affinity state under the queue guard."""
    try:
        fd = open_lock(directory / "last-group")
        try:
            data = fcntl.pread(fd, 128, 0).decode("ascii")
        finally:
            os.close(fd)
        key, count, stamp = data.split()
        count, stamp = int(count), int(stamp)
        if (GROUP_KEY.fullmatch(key) and 1 <= count <= MAX_GROUP_ADMISSIONS
                and 0 <= now - stamp <= GROUP_IDLE_NS):
            return key, count
    except (OSError, ValueError, UnicodeError):
        pass
    return "", 0


def record_group(directory, key, now):
    """Only admitted requests update the group; errors leave normal FIFO available."""
    old_key, count = read_group(directory, now)
    try:
        fd = open_lock(directory / "last-group")
        try:
            data = (f"{key} {min(MAX_GROUP_ADMISSIONS, count + 1) if key == old_key else 1} {now}"
                    .encode("ascii") if key else b"")
            os.ftruncate(fd, 0)
            os.write(fd, data)
        finally:
            os.close(fd)
    except OSError:
        pass


def local_model_name(name):
    if not isinstance(name, str) or len(name) > 256 or not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?", name):
        return None
    tag = name.rsplit(":", 1)[-1].lower()
    if ":" in name and (tag in {"cloud", "local"} or tag.endswith("-cloud")):
        return None
    return name if ":" in name else name + ":latest"


def residency_key(endpoint, payload):
    """A conservative local-model hint; never substitute a different model."""
    if endpoint not in INFERENCE_ENDPOINTS or not isinstance(payload, dict):
        return None
    if payload.get("keep_alive", MODEL_KEEP_ALIVE) != MODEL_KEEP_ALIVE:
        return None
    if not any(key in payload for key in ("prompt", "messages", "input")):
        return None  # Model-only loading and unloading are not inference.
    model = local_model_name(payload.get("model"))
    options = payload.get("options", {})
    if not model or not isinstance(options, dict) or options.keys() - REQUEST_OPTIONS - {"num_ctx"}:
        return None  # Unknown runner options may require a reload.
    context = options.get("num_ctx")
    if "num_ctx" in options and (type(context) is not int or context <= 0):
        return None
    if endpoint in {"/api/generate", "/api/chat"} and context is None:
        return None
    return model, context


def resident_matches(inventory, key):
    if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
        return False
    model, context = key
    return any(
        isinstance(item, dict) and not item.get("remote_host") and not item.get("remote_model")
        and local_model_name(item.get("name") or item.get("model")) == model
        and (context is None or item.get("context_length") == context)
        for item in inventory["models"]
    )


def observed_runner_id(model):
    """Fingerprint only the validated observation, never the request content."""
    identity = [model["name"], model["digest"], model.get("context_length")]
    return hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode("ascii")).hexdigest()


def matching_runner_id(snapshot, key):
    """Correlate a completed request only with an unambiguous observation."""
    if snapshot is None or key is None or snapshot["models"] is None:
        return None
    matches = [model for model in snapshot["models"]
               if resident_matches({"models": [model]}, key)]
    return observed_runner_id(matches[0]) if len(matches) == 1 else None


def read_runner_sharing(records, directory=None):
    """Read the last observation and recent matching feature use, without probing."""
    directory = Path(directory) if directory is not None else scheduler_directory()
    unknown = {"observedAt": None, "runners": None}
    try:
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or not fcntl.private(info):
            return unknown
        fd = fcntl.open_file(directory / "residency.json",
                     os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or not fcntl.private(info):
                return unknown
            data = handle.read(RESIDENCY_BYTES + 1)
        if len(data) > RESIDENCY_BYTES:
            return unknown
        snapshot = json.loads(data)
        observed = snapshot["observed_at"]
        if not isinstance(observed, str):
            return unknown
        stamp = datetime.fromisoformat(observed)
        now = datetime.now(timezone.utc)
        if stamp.tzinfo is None or stamp > now or snapshot["models"] is None:
            return unknown
        models = reconcile_running_models({"models": snapshot["models"]})
    except (OSError, ValueError, TypeError, KeyError, UnicodeError):
        return unknown
    recent = {}
    for record in records:
        # Revalidate even when called with data from outside the log reader.
        try:
            event = diagnostic_record(record)
            if not event or "runner_id" not in event:
                continue
            age = (now - datetime.fromisoformat(event["timestamp"])).total_seconds()
            if 0 <= age <= 1800:
                recent.setdefault(event["runner_id"], set()).add(event["source"])
        except (ValueError, TypeError):
            continue
    return {
        "observedAt": observed,
        "runners": [
            {"name": model["name"], "contextLength": model.get("context_length"),
             "runnerId": observed_runner_id(model),
             "features": sorted(recent.get(observed_runner_id(model), set()))}
            for model in models
        ],
    }


def probe_residency(key):
    """Use a fresh, validated local inventory rather than a historical snapshot."""
    try:
        models = reconcile_running_models(probe_running_models())
        return resident_matches({"models": models}, key)
    except Exception:
        return False


def write_residency_hint(fd, stamp):
    # Preserve the existing 64-character compatibility key. Only a numeric
    # monotonic timestamp is appended; old tickets remain valid.
    if not ticket_group(fd):
        return
    try:
        if ticket_model(fd):
            hint = (" " + str(stamp)).encode("ascii") if stamp else b""
            fcntl.pwrite(fd, hint.ljust(TICKET_MODEL_OFFSET - 64, b"\x00"), 64)
        else:
            os.ftruncate(fd, 64)
            if stamp:
                fcntl.pwrite(fd, (" " + str(stamp)).encode("ascii"), 64)
    except OSError:
        pass


def read_residency_hint(fd, now):
    try:
        raw = fcntl.pread(fd, 33, 64).rstrip(b"\x00")
        if not raw.startswith(b" ") or not raw[1:].isdigit():
            return False
        return 0 <= now - int(raw[1:]) <= RESIDENCY_HINT_NS
    except (OSError, ValueError):
        return False


def ticket_group(fd):
    try:
        data = fcntl.pread(fd, 65, 0).decode("ascii")
        key = data[:64]
        return key if GROUP_KEY.fullmatch(key) and (len(data) == 64 or data[64] in " \x00") else ""
    except (OSError, UnicodeError):
        return ""


def live_tickets(directory, mine=None):
    """Iterate live ticket leases under the queue guard and reap stale ones."""
    for entry in directory.iterdir():
        match = TICKET.fullmatch(entry.name)
        if not match:
            continue
        fd = open_lock(entry)
        try:
            if entry != mine and try_lock(fd):
                os.close(fd)
                fd = None
                entry.unlink(missing_ok=True)
                continue
            yield entry, TICKET_PRIORITIES[int(match[1])], int(match[2]), fd
        finally:
            if fd is not None:
                os.close(fd)


def check_queue_capacity(directory, priority):
    """Reject overflow atomically with ticket creation under the queue guard."""
    total = noninteractive = 0
    for _, ticket_priority, _, _fd in live_tickets(directory):
        total += 1
        noninteractive += ticket_priority != "interactive"
    if (total >= MAX_PENDING or
            (priority != "interactive" and noninteractive >= MAX_PENDING - INTERACTIVE_PENDING_RESERVE)):
        raise QueueFullError()


def next_ticket(directory, mine, *, interactive_only=False, eligible=lambda key: True,
                admissible=lambda priority, reservation: True):
    """Select fairly across context sizes without skipping priority or legacy work."""
    now = time.monotonic_ns()
    pending = []
    for entry, priority, arrival, fd in live_tickets(directory, mine):
        key = ticket_group(fd)
        warm = bool(key and read_residency_hint(fd, now))
        # Aging changes queue rank, not entitlement to the reserved slot.
        if (interactive_only and priority != "interactive") or not eligible(ticket_model(fd)):
            continue
        effective = 0 if now - arrival >= AGING_NS else PRIORITY_ORDER.index(priority)
        pending.append((effective, arrival, entry.name, entry, key, warm, priority,
                        ticket_context_class(fd), ticket_reservation(fd), ticket_context_bypasses(fd)))
    if not pending:
        return None
    pending.sort()
    oldest = pending[0]

    # A context class passed over twice gets its next turn within the same
    # effective priority class. Unknown and legacy tickets retain FIFO protection.
    due = [candidate for candidate in pending
           if candidate[0] == oldest[0] and candidate[7]
           and candidate[9] >= MAX_CONTEXT_BYPASSES]
    if due:
        selected = due[0]
        blocker = next((candidate for candidate in pending
                        if candidate[0] == selected[0] and not candidate[7]
                        and candidate < selected), None)
        return blocker[3] if blocker else selected[3]

    # If the oldest long-context request cannot fit beside active reservations,
    # let the oldest smaller short-context request pass, but only twice.
    if (oldest[7] == "long" and oldest[9] < MAX_CONTEXT_BYPASSES
            and oldest[8] is not None and not admissible(oldest[6], oldest[8])):
        smaller = [candidate for candidate in pending
                   if candidate[0] == oldest[0] and candidate[7] == "short"
                   and candidate[8] is not None and candidate[8] < oldest[8]]
        if smaller and admissible(smaller[0][6], smaller[0][8]):
            selected = smaller[0]
            blocker = next((candidate for candidate in pending
                            if candidate[0] == selected[0] and not candidate[7]
                            and candidate < selected), None)
            return blocker[3] if blocker else selected[3]

    # Aged requests, unknown/legacy leases, and higher priorities always win.
    # Grouping is bounded even when the preferred model has an endless queue.
    if oldest[4] and now - oldest[1] < AGING_NS:
        # Prefer observed resident runners within this priority class only.
        # Unknown/legacy work and aged tickets keep their FIFO protection.
        for candidate in pending:
            if candidate[0] != oldest[0]:
                break
            if candidate[5]:
                return candidate[3]
        key, count = read_group(directory, now)
        if key and count < MAX_GROUP_ADMISSIONS:
            for candidate in pending:
                if candidate[0] != oldest[0]:
                    break
                if candidate[4] == key:
                    return candidate[3]
    return oldest[3]


def record_context_admission(directory, selected, selected_class, *, eligible=lambda key: True):
    """Charge one opposite-class ticket for each admission while it waits."""
    if selected_class not in ("short", "long"):
        return
    match = TICKET.fullmatch(selected.name)
    if not match:
        return
    selected_priority = TICKET_PRIORITIES[int(match[1])]
    selected_arrival = int(match[2])
    now = time.monotonic_ns()
    selected_rank = (0 if now - selected_arrival >= AGING_NS
                     else PRIORITY_ORDER.index(selected_priority))
    opposite = "long" if selected_class == "short" else "short"
    oldest = None
    for entry, priority, arrival, fd in live_tickets(directory, selected):
        if entry == selected:
            continue
        effective = 0 if now - arrival >= AGING_NS else PRIORITY_ORDER.index(priority)
        if (effective != selected_rank or ticket_context_class(fd) != opposite
                or not eligible(ticket_model(fd))):
            continue
        candidate = (effective, arrival, entry.name, entry)
        if oldest is None or candidate < oldest:
            oldest = candidate
    if oldest is None:
        return
    fd = open_lock(oldest[3])
    try:
        bypasses = ticket_context_bypasses(fd)
        if bypasses < MAX_CONTEXT_BYPASSES:
            fcntl.pwrite(fd, str(bypasses + 1).encode("ascii"), TICKET_BYPASSES_OFFSET)
    finally:
        os.close(fd)


def preferred_priority(priority, source):
    """Resolve an account-wide preference once, before creating a queue ticket."""
    feature = PRIORITY_PREFERENCE_SOURCES.get(source)
    if feature is None:
        return priority
    try:
        result = subprocess.run(
            ["git", "config", "--global", "--get", f"sweetiebot.inference-priority-{feature}"],
            cwd=Path.home(), capture_output=True, text=True, timeout=2, check=False,
        )
        value = result.stdout.strip()
        if result.returncode == 0 and value in PRIORITY_ORDER:
            return value
    except (OSError, subprocess.SubprocessError):
        pass
    return priority


def workload_priority():
    return "background" if os.environ.get("SWEETIEBOT_BACKGROUND_JOB") else "interactive"


@contextmanager
def request_slot(priority="interactive", *, wait_timeout=WAIT_SECONDS,
                 cancelled=lambda: False, directory=None, reserve_mib=0, context_tokens=None,
                 memory_probe=available_memory_mib, source="unknown", operation="unknown",
                 group_key="", resident_key=None, residency_probe=probe_residency, model_key="",
                 load_metrics=None, generation_metrics=None, control=None):
    """Hold a request lease and optional conservative memory reservation.

    Persist priority, arrival, context and memory reservation metadata, and
    optional hashed affinity plus a short-lived residency hint. Context-class
    fairness is bounded and never preempts active or unknown legacy work.
    Legacy/exclusive requests retain FIFO and still conflict with adaptive leases.
    """
    if priority not in PRIORITY_ORDER:
        raise ValueError("Unknown Ollama request priority.")
    if type(reserve_mib) is not int or not 0 <= reserve_mib <= 2**31 - 1:
        raise ValueError("Invalid Ollama memory reservation.")
    if context_tokens is None:
        context_tokens = 4096 if reserve_mib else 0
    if type(context_tokens) is not int or not 0 <= context_tokens <= 2**31 - 1:
        raise ValueError("Invalid Ollama context length.")
    if not reserve_mib:
        context_tokens = 0
    elif not context_tokens:
        context_tokens = 4096
    if not isinstance(group_key, str) or (group_key and not GROUP_KEY.fullmatch(group_key)):
        raise ValueError("Invalid Ollama request group.")
    if not isinstance(model_key, str) or (model_key and not GROUP_KEY.fullmatch(model_key)):
        raise ValueError("Invalid Ollama model identity.")
    # Diagnostics can correlate exclusive work too; scheduler affinity may
    # be disabled by memory policy or backend parallelism independently.
    diagnostic_resident_key = resident_key if group_key and source != "coreml" else None
    model_key = model_key if reserve_mib else ""
    group_key = group_key if reserve_mib else ""
    resident_key = resident_key if group_key and source != "coreml" else None
    directory = Path(directory) if directory is not None else scheduler_directory()
    private_directory(directory)
    if group_key:
        parallelism = backend_parallelism(directory)
        if parallelism is None or parallelism <= 1:
            group_key = ""
            resident_key = None
    ticket = None
    ticket_fd = active_fd = reservation_fd = control_fd = None
    control_path = None
    reservation = None
    available = None
    next_probe = 0.0
    headroom_mib = HEADROOM_MIB
    next_residency_probe = 0.0
    started = time.monotonic_ns()
    deadline = started + int(wait_timeout * 10**9)
    waited = False
    request_id = uuid.uuid4().hex
    admitted = None
    reuse_candidate = False
    active_count = None
    outcome = "failed"
    source = source if source in DIAGNOSTIC_SOURCES else "unknown"
    operation = operation if operation in DIAGNOSTIC_OPERATIONS else "unknown"
    priority = preferred_priority(priority, source)

    def report(event, outcome, *, memory=None, now=None, runner_id=None):
        now = time.monotonic_ns() if now is None else now
        write_diagnostic(directory, event=event, outcome=outcome, source=source,
                         operation=operation, priority=priority, request_id=request_id,
                         queue_ms=((admitted if admitted is not None else now) - started) // 10**6,
                         duration_ms=(now - admitted) // 10**6 if admitted is not None else None,
                         reserve_mib=reserve_mib, available_mib=available, active_count=active_count,
                         runner_id=runner_id,
                         **(memory or {}))

    try:
        if cancelled():
            raise InterruptedError("Ollama request was cancelled while queued.")
        with guard(directory):
            check_queue_capacity(directory, priority)
            if control is not None and operation in INFERENCE_ENDPOINTS:
                # Only clients with an explicit cancellation transport opt in.
                # Prune departed control records without touching their leases.
                _control_records(directory)
                control_path = directory / f"control-{request_id}"
                control_fd = open_lock(control_path, exclusive=True)
                fcntl.flock(control_fd, fcntl.LOCK_EX)
                _write_control(control_fd, "queued", source, operation, priority)
                fcntl.pwrite(control_fd, b"0", CONTROL_FLAG_OFFSET)
                control["fd"] = control_fd
            arrival = time.monotonic_ns()
            rank = TICKET_PRIORITIES.index(priority)
            ticket = directory / f"ticket-{rank}-{arrival}-{uuid.uuid4().hex}"
            ticket_fd = open_lock(ticket, exclusive=True)
            fcntl.flock(ticket_fd, fcntl.LOCK_EX)
            if group_key:
                os.write(ticket_fd, group_key.encode("ascii"))
            if model_key:
                fcntl.pwrite(ticket_fd, model_key.encode("ascii"), TICKET_MODEL_OFFSET)
            fcntl.pwrite(ticket_fd, str(context_tokens).encode("ascii"), TICKET_CONTEXT_OFFSET)
            fcntl.pwrite(ticket_fd, str(reserve_mib).encode("ascii"), TICKET_RESERVATION_OFFSET)
        # A ticket is the first observable lifecycle state. Log outside the
        # queue guard so best-effort diagnostics cannot delay other admissions.
        report("inference_queued", "queued", now=started)
        while True:
            if cancelled():
                raise InterruptedError("Ollama request was cancelled while queued.")
            if time.monotonic_ns() >= deadline:
                raise TimeoutError("Timed out waiting for the shared Ollama request scheduler.")
            # Never hold the queue guard during a potentially slow OS probe.
            if reserve_mib and time.monotonic() >= next_probe:
                available = memory_probe()
                headroom_mib = system_memory_reserve_mib()
                next_probe = time.monotonic() + 1
            refresh_residency = bool(resident_key and waited and
                                     time.monotonic() >= next_residency_probe)
            if refresh_residency:
                stamp = time.monotonic_ns() if residency_probe(resident_key) else 0
                next_residency_probe = time.monotonic() + RESIDENCY_PROBE_SECONDS
            with guard(directory):
                if _control_requested(control_fd):
                    raise QueuedControlCancelled("Ollama request was cancelled in diagnostics.")
                if refresh_residency:
                    write_residency_hint(ticket_fd, stamp)
                weights, noninteractive, models = active_model_state(directory)
                limits, fallback = model_limits(directory)
                eligible = lambda key: model_available(key, models, limits, fallback)
                # Aged lower-priority work at its own capacity limit must
                # not block an interactive request from using the spare slot.
                max_active = global_active_limit(directory)
                interactive_only = noninteractive >= noninteractive_limit(max_active)

                def ticket_admissible(ticket_priority, requested):
                    if requested is None or requested <= 0:
                        return True
                    return can_admit(weights, requested, available, ticket_priority,
                                     noninteractive=noninteractive, max_active=max_active,
                                     headroom_mib=headroom_mib)

                if next_ticket(directory, ticket, interactive_only=interactive_only,
                               eligible=eligible, admissible=ticket_admissible) == ticket:
                    shared = bool(reserve_mib)
                    if not shared or can_admit(weights, reserve_mib, available, priority,
                                               noninteractive=noninteractive, max_active=max_active,
                                               headroom_mib=headroom_mib):
                        active_fd = open_lock(directory / "active.lock")
                        if try_lock(active_fd, shared=shared):
                            if shared:
                                reservation = directory / f"active-{reserve_mib}-{uuid.uuid4().hex}"
                                reservation_fd = open_lock(reservation, exclusive=True)
                                fcntl.flock(reservation_fd, fcntl.LOCK_EX)
                                metadata = f"{rank} {model_key}" if model_key else str(rank)
                                os.write(reservation_fd, metadata.encode("ascii"))
                            active_count = len(weights) + 1
                            reuse_candidate = bool(resident_key and read_residency_hint(
                                ticket_fd, time.monotonic_ns()))
                            record_group(directory, group_key, time.monotonic_ns())
                            record_context_admission(directory, ticket, context_class(context_tokens),
                                                     eligible=eligible)
                            if control_fd is not None:
                                _write_control(control_fd, "admitted", source, operation, priority)
                            os.close(ticket_fd)
                            ticket_fd = None
                            ticket.unlink()
                            ticket = None
                            break
                        os.close(active_fd)
                        active_fd = None
            waited = True
            time.sleep(0.1)
        admitted = time.monotonic_ns()
        swap = (probe_swap_activity() if operation in INFERENCE_ENDPOINTS and source != "coreml"
                else None)
        report("inference_admitted", "admitted", memory=swap)
        if reuse_candidate:
            report("model_reuse_candidate", "candidate", memory={"model_count": 1})
        yield (admitted - started) / 10**9 if waited else 0.0
        outcome = "completed"
    except QueueFullError:
        outcome = "queue_full" if admitted is None else "failed"
        raise
    except ClientAbandoned:
        outcome = "abandoned"
        raise
    except InterruptedError:
        outcome = "cancelled"
        raise
    except TimeoutError:
        outcome = "queue_timeout" if admitted is None else "failed"
        raise
    finally:
        # Closing kernel leases must not depend on successfully removing
        # their metadata. The next admission reclaims unlocked files.
        if control_fd is not None:
            try:
                with guard(directory):
                    os.close(control_fd)
                    control_fd = None
                    control_path.unlink(missing_ok=True)
            except OSError:
                pass
            finally:
                control.pop("fd", None)
                if control_fd is not None:
                    os.close(control_fd)
        if reservation_fd is not None:
            try:
                with guard(directory):
                    os.close(reservation_fd)
                    reservation_fd = None
                    reservation.unlink(missing_ok=True)
            except OSError:
                pass
            finally:
                if reservation_fd is not None:
                    os.close(reservation_fd)
        if active_fd is not None:
            os.close(active_fd)
        if ticket_fd is not None:
            try:
                with guard(directory):
                    os.close(ticket_fd)
                    ticket_fd = None
                    ticket.unlink(missing_ok=True)
            finally:
                if ticket_fd is not None:
                    os.close(ticket_fd)
        finished_at = time.monotonic_ns()
        memory = None
        runner_id = None
        # Only a completed request permits an automatic inventory probe.
        # Failure (including a rejected redirect) can still change residency,
        # but must not cause another HTTP request. Record unknown instead.
        if admitted is not None and operation in INFERENCE_ENDPOINTS and source != "coreml":
            if outcome == "completed":
                snapshot = refresh_ollama_residency(directory)
                runner_id = matching_runner_id(snapshot, diagnostic_resident_key)
            else:
                snapshot = refresh_ollama_residency(directory, probe=lambda: None)
            memory = snapshot["memory"] if snapshot is not None else None
        if (admitted is not None and outcome == "completed" and operation in INFERENCE_ENDPOINTS
                and isinstance(load_metrics, dict)):
            key = "coreml_load_ns" if source == "coreml" else "ollama_load_ns"
            sample = response_load_ns(load_metrics, key)
            if sample is not None:
                memory = {**(memory or {}), key: sample}
                # Core ML explicitly reports cache misses versus zero-duration hits.
                # Ollama timing alone cannot establish actual loading or reuse.
                if source == "coreml":
                    report("model_reused" if sample == 0 else "model_loaded",
                           "observed", memory={"model_count": 1}, now=finished_at)
        if outcome == "completed" and operation in ("/api/generate", "/api/chat") and isinstance(generation_metrics, dict):
            timing = {key: generation_metrics[key] for key in (
                "first_token_estimate_ms", "generation_millitokens_per_second",
            ) if key in generation_metrics}
            memory = {**(memory or {}), **timing}
        report("inference_finished", outcome, memory=memory, now=finished_at, runner_id=runner_id)



PREWARM_LIMIT = 3
PREWARM_CONTEXT = 4096


def prewarm_request(endpoint, payload=None):
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), NoResidencyRedirect())
    request = urllib.request.Request(
        "http://127.0.0.1:11434" + endpoint,
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers={"Content-Type": "application/json"})
    with opener.open(request, timeout=30 if payload is not None else 1) as response:
        data = response.read(RESIDENCY_BYTES + 1)
    if len(data) > RESIDENCY_BYTES:
        raise ValueError("Oversized prewarm response")
    return json.loads(data)


def prewarm_models(models, directory=None):
    """Warm explicitly selected local generation models only while idle.

    Use the same account-wide active lock as inference. Never wait behind
    queued work, pull a model, start a service, or force an unload.
    """
    selected = list(dict.fromkeys(
        name for name in models if isinstance(name, str)
        and local_model_name(name) == name))[:PREWARM_LIMIT]
    if not selected:
        return []
    directory = Path(directory) if directory is not None else scheduler_directory()
    warmed = []
    startup_fd = None
    try:
        private_directory(directory)
        startup_fd = open_lock(directory / "prewarm.lock")
        if not try_lock(startup_fd):
            return warmed
        for name in selected:
            lifetime = residency_preference(name, directory)
            if lifetime == 0:
                continue  # Do not load a model configured for immediate unload.
            active_fd = None
            try:
                with guard(directory):
                    if any(TICKET.fullmatch(entry.name) for entry in directory.iterdir()):
                        break
                    active_fd = open_lock(directory / "active.lock")
                    if not try_lock(active_fd):
                        break
                running = reconcile_running_models(probe_running_models())
                if any(model["name"] == name for model in running):
                    continue
                if len(running) >= PREWARM_LIMIT:
                    break
                inventory = prewarm_request("/api/tags")
                entries = inventory.get("models") if isinstance(inventory, dict) else None
                if not isinstance(entries, list) or any(not isinstance(item, dict) for item in entries):
                    break
                matches = [item for item in entries if (item.get("name") or item.get("model")) == name]
                if len(matches) != 1:
                    continue
                item = matches[0]
                size, digest = item.get("size"), item.get("digest")
                if (item.get("remote_host") or item.get("remote_model")
                        or type(size) is not int or not 0 < size <= 2**53 - 1
                        or not isinstance(digest, str)
                        or not re.fullmatch(r"(?:sha256:)?[0-9a-fA-F]{64}", digest)):
                    continue
                # Artifact size is approximate; keep the usual conservative
                # context reservation and system headroom on top.
                reserve = max(BASE_RESERVATION_MIB, (size + 1024**2 - 1) // 1024**2)
                available = available_memory_mib()
                if available is None or available < reserve + PREWARM_CONTEXT + system_memory_reserve_mib():
                    break
                response = prewarm_request("/api/generate", inference_payload("/api/generate", {
                    "model": name, "stream": False, "options": {"num_ctx": PREWARM_CONTEXT},
                    "keep_alive": lifetime,
                }))
                if not isinstance(response, dict) or response.get("done") is not True:
                    break
                snapshot = refresh_ollama_residency(directory)
                if snapshot is None or snapshot["models"] is None:
                    break
                if not any(model["name"] == name and model["digest"] == digest.removeprefix("sha256:").lower()
                           for model in snapshot["models"]):
                    break
                warmed.append(name)
                write_diagnostic(directory, event="model_prewarmed", outcome="observed",
                                 source="settings", operation="/api/generate", priority="background",
                                 request_id=uuid.uuid4().hex, model_count=1)
            except Exception:
                # Startup is optional; a failed load or probe must not retry
                # or interfere with normal on-demand inference.
                break
            finally:
                if active_fd is not None:
                    os.close(active_fd)
    except OSError:
        pass
    finally:
        if startup_fd is not None:
            os.close(startup_fd)
    return warmed


def unload_idle_model(name, directory=None):
    """Request unloading of one observed local model only when Sweetiebot is idle."""
    if not isinstance(name, str) or local_model_name(name) != name:
        return "invalid"
    directory = Path(directory) if directory is not None else scheduler_directory()
    active_fd = None
    try:
        private_directory(directory)
        with guard(directory):
            if any(TICKET.fullmatch(entry.name) for entry in directory.iterdir()):
                return "busy"
            active_fd = open_lock(directory / "active.lock")
            if not try_lock(active_fd):
                return "busy"
        running = reconcile_running_models(probe_running_models())
        matches = [model for model in running if model["name"] == name]
        if not matches:
            return "not-resident"
        # Refuse ambiguous aliases or retagged runners: Ollama unloads by tag,
        # not by a separately addressable runner identity.
        digests = {model["digest"] for model in matches}
        if len(digests) != 1 or any(model["name"] != name and model["digest"] in digests
                                    for model in running):
            return "ambiguous"
        inventory = prewarm_request("/api/tags")
        entries = inventory.get("models") if isinstance(inventory, dict) else None
        if not isinstance(entries, list) or any(not isinstance(item, dict) for item in entries):
            return "unknown"
        installed = [item for item in entries if (item.get("name") or item.get("model")) == name]
        if len(installed) != 1:
            return "unknown"
        item = installed[0]
        digest = item.get("digest")
        if (item.get("remote_host") or item.get("remote_model")
                or not isinstance(digest, str)
                or digest.removeprefix("sha256:").lower() not in digests):
            return "ambiguous"
        response = prewarm_request("/api/generate", {
            "model": name, "stream": False, "keep_alive": 0,
        })
        if not isinstance(response, dict) or response.get("done") is not True:
            return "unverified"
        snapshot = refresh_ollama_residency(directory)
        if snapshot is None or snapshot["models"] is None:
            return "unverified"
        if any(model["name"] == name or model["digest"] in digests
               for model in snapshot["models"]):
            return "unverified"
        write_diagnostic(directory, event="model_unloaded", outcome="observed",
                         source="settings", operation="/api/generate", priority="background",
                         request_id=uuid.uuid4().hex, model_count=len(matches))
        return "unloaded"
    except (OSError, ValueError, TypeError):
        return "unknown"
    finally:
        if active_fd is not None:
            os.close(active_fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--lease", choices=PRIORITY_ORDER)
    mode.add_argument("--prewarm", nargs="+", metavar="MODEL", help="Best-effort prewarm of installed local generation models")
    mode.add_argument("--residency", action="store_true", help="Refresh the actual local Ollama residency snapshot")
    mode.add_argument("--unload-idle", metavar="MODEL", help="Unload one exact local resident model when Sweetiebot is idle")
    parser.add_argument("--reserve-mib", type=int, default=0)
    parser.add_argument("--context-tokens", type=int, default=0)
    parser.add_argument("--source", choices=sorted(DIAGNOSTIC_SOURCES), default="unknown")
    parser.add_argument("--operation", choices=sorted(DIAGNOSTIC_OPERATIONS), default="unknown")
    parser.add_argument("--group-key", default="")
    parser.add_argument("--model-key", default="")
    args = parser.parse_args()
    if args.prewarm:
        prewarm_models(args.prewarm)
        return 0
    if args.unload_idle is not None:
        print(json.dumps({"status": unload_idle_model(args.unload_idle)}))
        return 0
    if args.residency:
        print(json.dumps(refresh_ollama_residency()))
        return 0
    try:
        metadata = json.loads(os.environ.get("SWEETIEBOT_OLLAMA_RESIDENCY", "null"))
    except (ValueError, TypeError):
        metadata = None
    # The extension holds stdin open during its HTTP request. Parent exit
    # closes the pipe even if its request was still queued.
    if os.name == "nt":
        cancelled = lambda: pipe_readable(sys.stdin.fileno())
    else:
        cancelled = lambda: bool(select.select([sys.stdin], [], [], 0)[0])
    load_metrics = {}
    control = {}
    try:
        with request_slot(args.lease, cancelled=cancelled, reserve_mib=args.reserve_mib,
                          context_tokens=args.context_tokens, source=args.source,
                          operation=args.operation, group_key=args.group_key,
                          resident_key=residency_key(args.operation, metadata), model_key=args.model_key,
                          load_metrics=load_metrics, control=control):
            print("ready", flush=True)
            # The extension writes one small atomic completion message. Legacy
            # one-byte statuses remain valid; do not wait for optional timing.
            # Notify only this transport, then keep the lease until it reports
            # completion or disconnects. Never treat a cancellation request as
            # evidence that the provider has already stopped.
            notified = False
            while not cancelled():
                time.sleep(0.1)
                if not notified and _control_requested(control.get("fd")):
                    print("cancel", flush=True)
                    notified = True
            completion = os.read(sys.stdin.fileno(), 32)
            status = completion[:1]
            if status == b"1" and re.fullmatch(rb":[0-9]{1,16}", completion[1:]):
                load_metrics["ollama_load_ns"] = int(completion[2:])
            if status == b"0":
                raise ClientFailed()
            if status == b"2":
                raise ClientCancelled()
            if status != b"1":
                raise ClientAbandoned()
    except QueuedControlCancelled:
        return CONTROL_CANCELLED_EXIT
    except (ClientFailed, ClientAbandoned, ClientCancelled, InterruptedError):
        return 0
    except QueueFullError as error:
        print(str(error), file=sys.stderr)
        return QUEUE_FULL_EXIT
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
