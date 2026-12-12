#!/usr/bin/env python3
"""Compare the legacy dual-Ollama topology with the shared inference manager on Apple Silicon."""
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import argparse
import ipaddress
import json
import math
import os
from pathlib import Path
import platform
import re
import statistics
import subprocess
import threading
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_SAFE_INTEGER = 2**53 - 1
DEFAULT_INTERACTIVE_HOST = "http://127.0.0.1:11434"
DEFAULT_BACKGROUND_HOST = "http://127.0.0.1:11435"
UNIFIED_HOST = DEFAULT_INTERACTIVE_HOST
MIN_INTERVAL_MS = 10
MAX_INTERVAL_MS = 10_000
ARCHITECTURES = ("dual-server", "unified")


@dataclass(frozen=True)
class MemorySample:
    physical_memory_bytes: int
    used_estimate_bytes: int


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


def require_apple_silicon():
    if sys.platform != "darwin" or platform.machine().lower() not in {"arm64", "aarch64"}:
        raise RuntimeError("The architecture benchmark requires Apple Silicon macOS")


def parse_memory_pressure(output):
    """Parse memory_pressure -Q without treating unavailable observations as zero."""
    if not isinstance(output, str):
        raise ValueError("Invalid memory-pressure output")
    totals = re.findall(
        r"(?m)^\s*The system has\s+([0-9]+)(?:\s+bytes(?:\s+of\s+(?:physical\s+)?memory)?"
        r"|\s+\([0-9]+\s+pages\s+with\s+a\s+page\s+size\s+of\s+[0-9]+\))?\.?\s*$",
        output,
    )
    free = re.findall(
        r"(?m)^\s*System-wide memory free percentage:\s*([0-9]+(?:\.[0-9]+)?)%\s*$",
        output,
    )
    if len(totals) != 1 or len(free) != 1:
        raise ValueError("Memory-pressure output is missing or ambiguous")
    total = int(totals[0])
    try:
        free_percentage = Decimal(free[0])
    except InvalidOperation as error:
        raise ValueError("Invalid free-memory percentage") from error
    if (not 0 < total <= MAX_SAFE_INTEGER or not free_percentage.is_finite()
            or not 0 <= free_percentage <= 100):
        raise ValueError("Invalid memory-pressure observation")
    available = int(Decimal(total) * free_percentage / Decimal(100))
    return MemorySample(total, total - available)


def validate_memory_sample(sample):
    if (not isinstance(sample, MemorySample)
            or type(sample.physical_memory_bytes) is not int
            or not 0 < sample.physical_memory_bytes <= MAX_SAFE_INTEGER
            or type(sample.used_estimate_bytes) is not int
            or not 0 <= sample.used_estimate_bytes <= sample.physical_memory_bytes):
        raise ValueError("Memory sampler returned an invalid observation")
    return sample


def probe_unified_memory():
    """Read Apple's system-wide unified-memory estimate on Apple Silicon only."""
    require_apple_silicon()
    try:
        result = subprocess.run(
            ["/usr/bin/memory_pressure", "-Q"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError("Unable to sample Apple unified memory") from error
    if result.returncode:
        raise RuntimeError("macOS memory_pressure returned an error")
    return parse_memory_pressure(result.stdout + "\n" + result.stderr)


def validate_loopback_url(value):
    """Accept only plain-HTTP loopback Ollama endpoints; never follow redirects."""
    if not isinstance(value, str) or not value or len(value) > 256:
        raise ValueError("Invalid local Ollama endpoint")
    try:
        parsed = urllib.parse.urlsplit(value)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as error:
        raise ValueError("Invalid local Ollama endpoint") from error
    if (parsed.scheme != "http" or not hostname or parsed.username or parsed.password
            or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
        raise ValueError("Ollama endpoints must be plain-HTTP loopback URLs")
    try:
        is_loopback = ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        is_loopback = hostname.lower() == "localhost"
    if not is_loopback:
        raise ValueError("Ollama endpoints must resolve syntactically to loopback")
    if port is not None and not 1 <= port <= 65535:
        raise ValueError("Invalid local Ollama port")
    return f"http://{parsed.netloc}"


class LocalOllamaClient:
    """Small bounded HTTP client for the explicitly configured loopback servers."""

    def __init__(self, base_url, timeout=30, opener=None):
        self.base_url = validate_loopback_url(base_url)
        self.timeout = timeout
        self.opener = opener or urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoRedirect()
        )

    def get_json(self, path):
        if path not in {"/api/tags", "/api/status", "/api/v1/cloud"}:
            raise ValueError("Unsupported local Ollama read")
        return self._request(path, None)

    def post_json(self, path, payload):
        if path not in {"/api/show", "/api/chat", "/api/generate"}:
            raise ValueError("Unsupported local Ollama operation")
        return self._request(path, payload)

    def _request(self, path, payload):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        request = urllib.request.Request(
            self.base_url + path,
            data=data,
            headers={"Content-Type": "application/json"} if data is not None else {},
            method="POST" if data is not None else "GET",
        )
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw = response.read(MAX_RESPONSE_BYTES + 1)
        except (OSError, urllib.error.URLError, urllib.error.HTTPError, TimeoutError):
            raise RuntimeError("Local Ollama request failed") from None
        if len(raw) > MAX_RESPONSE_BYTES:
            raise RuntimeError("Local Ollama response exceeded the size limit")
        try:
            result = json.loads(raw.decode("utf-8"))
        except (UnicodeError, ValueError, RecursionError):
            raise RuntimeError("Local Ollama returned invalid JSON") from None
        if not isinstance(result, dict):
            raise RuntimeError("Local Ollama returned an invalid response")
        return result


def verify_cloud_disabled(client):
    """Require affirmative cloud-disabled evidence before sending any prompt."""
    for path in ("/api/status", "/api/v1/cloud"):
        try:
            result = client.get_json(path)
        except (OSError, RuntimeError, ValueError):
            continue
        state = result.get("cloud") if path == "/api/status" else result
        if isinstance(state, dict) and type(state.get("disabled")) is bool:
            if state["disabled"]:
                return
            raise RuntimeError("Ollama cloud features are enabled")
    raise RuntimeError("Unable to verify that Ollama cloud features are disabled")


def model_digest_from_inventory(inventory, model):
    if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
        raise ValueError("Local Ollama model inventory is unavailable")
    matches = [
        item for item in inventory["models"]
        if isinstance(item, dict) and (item.get("name") or item.get("model")) == model
    ]
    if len(matches) != 1:
        raise ValueError("The exact local model tag is not uniquely installed")
    item = matches[0]
    digest = item.get("digest")
    if (item.get("remote_host") or item.get("remote_model")
            or not isinstance(digest, str)
            or not re.fullmatch(r"(?:sha256:)?[0-9a-fA-F]{64}", digest)):
        raise ValueError("The model inventory does not prove a local model digest")
    return digest.removeprefix("sha256:").lower()


def verify_local_model(client, model):
    digest = model_digest_from_inventory(client.get_json("/api/tags"), model)
    metadata = client.post_json("/api/show", {"model": model})
    if (metadata.get("remote_host") or metadata.get("remote_model")
            or not isinstance(metadata.get("model_info"), dict)
            or not metadata["model_info"]):
        raise ValueError("Ollama did not verify the requested model as local")
    return digest


def request_via_manager(endpoint, payload, timeout, priority="normal",
                         include_queue_wait=False):
    """Send commit-generation requests through the shared local inference manager."""
    scripts = str(Path(__file__).resolve().parents[1])
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    import importaliases
    importaliases.install()
    import inference_ipc

    request = {
        "backend": "ollama",
        "endpoint": endpoint,
        "payload": payload,
        "timeout": timeout,
        "priority": priority,
    }
    if include_queue_wait:
        request["include_queue_wait"] = True
    return inference_ipc.request_manager(
        "inference.request", request, timeout=timeout + 60,
    )


def verify_unified_model(model, manager_call):
    inventory = manager_call("/api/tags", None, 10)
    digest = model_digest_from_inventory(inventory, model)
    metadata = manager_call("/api/show", {"model": model}, 10)
    if (not isinstance(metadata, dict) or metadata.get("remote_host")
            or metadata.get("remote_model") or not isinstance(metadata.get("model_info"), dict)
            or not metadata["model_info"]):
        raise ValueError("The shared manager did not verify the requested local model")
    return digest



def request_search_via_scheduler(client, payload, timeout, scheduler=None):
    """Mirror Workspace Search: hold the shared scheduler lease around local /api/chat."""
    if scheduler is None:
        scripts = str(Path(__file__).resolve().parents[1])
        if scripts not in sys.path:
            sys.path.insert(0, scripts)
        import importaliases
        importaliases.install()
        import ollama_scheduler
        scheduler = ollama_scheduler

    endpoint = "/api/chat"
    reservation = scheduler.reservation_mib(endpoint, payload)
    if type(reservation) is not int or reservation <= 0:
        raise ValueError("The shared scheduler returned an invalid memory reservation")
    model_key = scheduler.model_identity(endpoint, payload)
    group_key = scheduler.model_group_key(endpoint, payload)
    resident_key = scheduler.residency_key(endpoint, payload)
    context_tokens = payload.get("options", {}).get("num_ctx", 4096)
    if (not isinstance(model_key, str) or not model_key
            or not isinstance(group_key, str) or not group_key
            or type(context_tokens) is not int or context_tokens <= 0):
        raise ValueError("The shared scheduler could not identify the local chat workload")

    with scheduler.request_slot(
        "interactive",
        reserve_mib=reservation,
        source="search",
        operation=endpoint,
        wait_timeout=timeout,
        model_key=model_key,
        group_key=group_key,
        resident_key=resident_key,
        context_tokens=context_tokens,
    ) as waited:
        result = client.post_json(endpoint, payload)
    if (type(waited) not in (int, float) or not math.isfinite(waited) or waited < 0):
        raise ValueError("The shared scheduler returned an invalid queue-wait observation")
    return result, int(round(waited * 1000))


def workload_request(role, model, index, tokens, context):
    """Build bounded, anonymized payloads matching two real feature request shapes."""
    options = {
        "num_predict": tokens,
        "num_ctx": context,
        "seed": 42,
    }
    if role == "interactive":
        return "/api/chat", {
            "model": model,
            "stream": False,
            "keep_alive": "30m",
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "Answer only from the supplied workspace search passages. "
                        "Cite passages with [n]. If the passages do not answer the "
                        "question, say so."
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"Question: Explain how shared inference admission protects "
                        f"interactive workspace questions while commit generation is "
                        f"running. Request {index}.\n\n"
                        "Workspace passages:\n"
                        "[1] docs/local-inference-ipc.md: Feature requests use a private "
                        "local Unix-domain socket. The manager validates each request, "
                        "applies account-wide admission, and retains its lease until "
                        "the provider request completes.\n\n"
                        "[2] scripts/ollama-scheduler.py: Interactive, normal, and "
                        "background priorities share a bounded queue and model "
                        "residency policy."
                    ),
                },
            ],
            "options": {**options, "temperature": 0},
        }
    if role == "background":
        return "/api/generate", {
            "model": model,
            "prompt": (
                "Write a Git commit message. Return only a JSON object with subject "
                "and description strings.\n"
                "Output rules: subject maximum 72 characters and begin with an "
                "imperative verb; description must be empty; describe the behavior "
                "change, not file counts.\n\n"
                "Staged diff stat:\n"
                "2 files changed, 14 insertions(+), 3 deletions(-)\n\n"
                "Staged file context:\n"
                "extension/search/ollama.js routes Ask Ollama requests through the "
                "shared local scheduler.\n"
                "scripts/inference-manager.py retains request admission until the "
                "provider finishes.\n\n"
                "Staged diff:\n"
                "diff --git a/extension/search/ollama.js b/extension/search/ollama.js\n"
                "+  return withOllamaLease(priority, ...);\n"
                "diff --git a/scripts/inference-manager.py "
                "b/scripts/inference-manager.py\n"
                "+  with ollama_scheduler.request_slot(...):\n\n"
                "Return only the JSON commit message."
            ),
            "stream": False,
            "keep_alive": "30m",
            "format": {
                "type": "object",
                "properties": {
                    "subject": {"type": "string"},
                    "description": {"type": "string"},
                },
                "required": ["subject", "description"],
                "additionalProperties": False,
            },
            "options": {**options, "temperature": 0},
        }
    raise ValueError("Unknown inference workload lane")


def make_dual_requester(clients, model, context):
    """Route Ask Ollama and commit-generation workloads to their legacy servers."""
    def request(role, index, tokens):
        if role not in clients:
            raise ValueError("Unknown legacy inference lane")
        endpoint, payload = workload_request(role, model, index, tokens, context)
        result = clients[role].post_json(endpoint, payload)
        return result, None
    return request


def make_unified_requester(search_client, manager_call, model, context, timeout,
                           search_request=None):
    """Mirror the unified topology: search holds a scheduler lease; commits use manager IPC."""
    search_request = search_request or request_search_via_scheduler

    def request(role, index, tokens):
        endpoint, payload = workload_request(role, model, index, tokens, context)
        if role == "interactive":
            return search_request(search_client, payload, timeout)
        if role != "background" or endpoint != "/api/generate":
            raise ValueError("Unknown unified inference workload lane")
        result = manager_call(
            endpoint, payload, timeout, priority="background", include_queue_wait=True,
        )
        if (not isinstance(result, dict) or not isinstance(result.get("manager_result"), dict)
                or type(result.get("queue_wait_ms")) is not int
                or result["queue_wait_ms"] < 0):
            raise ValueError("The shared manager returned incomplete benchmark metadata")
        return result["manager_result"], result["queue_wait_ms"]
    return request


def generated_tokens(result):
    if not isinstance(result, dict) or result.get("done") is not True:
        raise ValueError("Incomplete generation")
    count = result.get("eval_count")
    if type(count) is not int or count < 0:
        raise ValueError("Missing or invalid generated-token count")
    return count


def percentile(values, fraction):
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, math.ceil(fraction * len(ordered)) - 1)
    return ordered[index]


def measure_batch(request, concurrency, requests, tokens, timeout, interval_ms,
                  warmed_baseline, memory_sampler=None, clock=time.monotonic_ns):
    """Measure a mixed interactive/background batch and sample host memory while it runs."""
    if (type(concurrency) is not int or not 1 <= concurrency <= requests
            or type(requests) is not int or requests < 1
            or type(interval_ms) is not int
            or not MIN_INTERVAL_MS <= interval_ms <= MAX_INTERVAL_MS):
        raise ValueError("Invalid benchmark batch bounds")
    baseline = validate_memory_sample(warmed_baseline)
    sample_memory = memory_sampler or probe_unified_memory
    roles = ["interactive" if index % 2 == 0 else "background"
             for index in range(requests)]
    start_gate = threading.Barrier(concurrency, timeout=timeout)

    def execute(index):
        if index < concurrency:
            start_gate.wait()
        started = clock()
        try:
            response, queue_wait_ms = request(roles[index], index, tokens)
            count = generated_tokens(response)
            elapsed = clock() - started
            if elapsed < 0:
                raise ValueError("Invalid request duration")
            if (queue_wait_ms is not None
                    and (type(queue_wait_ms) is not int or queue_wait_ms < 0)):
                raise ValueError("Invalid manager queue-wait observation")
            return {
                "tokens": count,
                "latency_ms": elapsed / 1_000_000,
                "queue_wait_ms": queue_wait_ms,
            }
        except Exception:
            # Keep prompts, responses, and provider errors out of the report.
            return None

    samples = [baseline]
    started = time.monotonic()
    interval_seconds = interval_ms / 1000
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = [pool.submit(execute, index) for index in range(requests)]
        pending = set(futures)
        next_sample = time.monotonic() + interval_seconds
        while pending:
            _done, pending = wait(
                pending, timeout=max(0, next_sample - time.monotonic()),
            )
            now = time.monotonic()
            if pending and now >= next_sample:
                sample = validate_memory_sample(sample_memory())
                if sample.physical_memory_bytes != baseline.physical_memory_bytes:
                    raise ValueError("Physical-memory size changed during the benchmark")
                samples.append(sample)
                next_sample = now + interval_seconds
        outcomes = [future.result() for future in futures]
    elapsed = time.monotonic() - started
    final_sample = validate_memory_sample(sample_memory())
    if final_sample.physical_memory_bytes != baseline.physical_memory_bytes:
        raise ValueError("Physical-memory size changed during the benchmark")
    samples.append(final_sample)

    completed = [item for item in outcomes if item is not None]
    counts = [item["tokens"] for item in completed]
    latencies = [item["latency_ms"] for item in completed]
    queue_waits = [item["queue_wait_ms"] for item in completed
                   if item["queue_wait_ms"] is not None]
    output_tokens = sum(counts)
    peak_used = max(sample.used_estimate_bytes for sample in samples)
    return {
        "concurrency": concurrency,
        "requests": requests,
        "interactive_requests": roles.count("interactive"),
        "background_requests": roles.count("background"),
        "completed": len(completed),
        "failed": requests - len(completed),
        "output_tokens": output_tokens,
        "wall_seconds": round(elapsed, 6),
        "aggregate_tokens_per_second": (
            round(output_tokens / elapsed, 3) if completed and elapsed > 0 else None
        ),
        "completed_requests_per_second": (
            round(len(completed) / elapsed, 3) if completed and elapsed > 0 else None
        ),
        "latency_ms": {
            "p50": round(statistics.median(latencies), 3) if latencies else None,
            "p95": round(percentile(latencies, 0.95), 3) if latencies else None,
        },
        "shared_scheduler_queue_wait_ms_p50": (
            round(statistics.median(queue_waits), 3) if queue_waits else None
        ),
        "peak_used_estimate_bytes": peak_used,
        "peak_increase_over_warmed_baseline_bytes": max(
            0, peak_used - baseline.used_estimate_bytes,
        ),
    }


def validate_workload(model, requests, tokens, context, timeout, concurrency, interval_ms):
    if (not isinstance(model, str) or not model or len(model) > 256
            or any(character.isspace() for character in model) or "://" in model):
        raise ValueError("Specify an exact local Ollama model tag")
    if type(requests) is not int or not 2 <= requests <= 256:
        raise ValueError("Request count must be between 2 and 256")
    if type(tokens) is not int or not 1 <= tokens <= 2048:
        raise ValueError("Output-token limit must be between 1 and 2048")
    if type(context) is not int or not tokens + 512 <= context <= 32768:
        raise ValueError("Context must leave at least 512 tokens beyond the output limit")
    if type(timeout) not in (int, float) or not math.isfinite(timeout) or not 0 < timeout <= 900:
        raise ValueError("Request timeout must be greater than zero and at most 900 seconds")
    if (not isinstance(concurrency, (list, tuple)) or not concurrency
            or len(set(concurrency)) != len(concurrency)
            or any(type(level) is not int or not 1 <= level <= min(16, requests)
                   for level in concurrency)):
        raise ValueError("Concurrency levels must be unique values from 1 to min(16, requests)")
    if type(interval_ms) is not int or not MIN_INTERVAL_MS <= interval_ms <= MAX_INTERVAL_MS:
        raise ValueError(f"Memory sampling interval must be {MIN_INTERVAL_MS}–{MAX_INTERVAL_MS} ms")


def run_architecture(architecture, model, requests=8, tokens=128, context=4096,
                     concurrency=(1, 2, 4), timeout=300, interval_ms=250,
                     interactive_host=DEFAULT_INTERACTIVE_HOST,
                     background_host=DEFAULT_BACKGROUND_HOST, memory_sampler=None,
                     client_factory=LocalOllamaClient, manager_call=None, search_request=None):
    """Run one topology. Start only the matching server topology before invoking it."""
    if architecture not in ARCHITECTURES:
        raise ValueError("Unknown inference architecture")
    validate_workload(model, requests, tokens, context, timeout, concurrency, interval_ms)
    require_apple_silicon()
    sample_memory = memory_sampler or probe_unified_memory

    if architecture == "dual-server":
        interactive_host = validate_loopback_url(interactive_host)
        background_host = validate_loopback_url(background_host)
        interactive_port = urllib.parse.urlsplit(interactive_host).port
        background_port = urllib.parse.urlsplit(background_host).port
        if interactive_port == background_port:
            raise ValueError("Legacy interactive and background servers must use distinct ports")
        clients = {
            "interactive": client_factory(interactive_host, timeout),
            "background": client_factory(background_host, timeout),
        }
        digests = {}
        for role, client in clients.items():
            verify_cloud_disabled(client)
            digests[role] = verify_local_model(client, model)
        if digests["interactive"] != digests["background"]:
            raise ValueError("Legacy servers do not have the same exact model digest")
        digest = digests["interactive"]
        requester = make_dual_requester(clients, model, context)
        topology = {
            "interactive_search": interactive_host,
            "background_commit": background_host,
        }
    else:
        start_manager = manager_call is None
        manager_call = manager_call or request_via_manager
        control_client = client_factory(UNIFIED_HOST, timeout)
        verify_cloud_disabled(control_client)
        direct_digest = verify_local_model(control_client, model)
        if start_manager:
            previous_cloud_setting = os.environ.get("OLLAMA_NO_CLOUD")
            os.environ["OLLAMA_NO_CLOUD"] = "1"
            try:
                manager_digest = verify_unified_model(model, manager_call)
            finally:
                if previous_cloud_setting is None:
                    os.environ.pop("OLLAMA_NO_CLOUD", None)
                else:
                    os.environ["OLLAMA_NO_CLOUD"] = previous_cloud_setting
        else:
            manager_digest = verify_unified_model(model, manager_call)
        if direct_digest != manager_digest:
            raise ValueError("The shared manager is not using the verified local model")
        digest = manager_digest
        requester = make_unified_requester(
            control_client, manager_call, model, context, timeout, search_request,
        )
        topology = {
            "workspace_search": "local /api/chat with shared scheduler lease",
            "commit_generation": "shared inference manager over local Unix-domain IPC",
            "ollama_server": UNIFIED_HOST,
        }

    before_warmup = validate_memory_sample(sample_memory())
    for role in ("interactive", "background"):
        result, _queue_wait = requester(role, -1, min(tokens, 8))
        generated_tokens(result)
    warmed = validate_memory_sample(sample_memory())
    if warmed.physical_memory_bytes != before_warmup.physical_memory_bytes:
        raise ValueError("Physical-memory size changed during model warm-up")

    batches = [
        measure_batch(
            requester, level, requests, tokens, timeout, interval_ms, warmed,
            memory_sampler=sample_memory,
        )
        for level in concurrency
    ]
    peak_used = max(
        [warmed.used_estimate_bytes]
        + [row["peak_used_estimate_bytes"] for row in batches]
    )
    return {
        "schema_version": 1,
        "architecture": architecture,
        "platform": platform.system(),
        "machine": platform.machine().lower(),
        "os_version": platform.mac_ver()[0] if sys.platform == "darwin" else platform.release(),
        "model": model,
        "model_digest": digest,
        "topology": topology,
        "workload": {
            "requests_per_batch": requests,
            "output_tokens": tokens,
            "context_tokens": context,
            "concurrency_levels": list(concurrency),
            "timeout_seconds": timeout,
            "warmup_output_tokens": min(tokens, 8),
            "profile": "workspace-ask-chat-plus-commit-generation-v1",
            "request_mix": "alternating interactive Ask Ollama /api/chat and background commit /api/generate",
        },
        "memory": {
            "physical_memory_bytes": warmed.physical_memory_bytes,
            "prewarm_used_estimate_bytes": before_warmup.used_estimate_bytes,
            "warmed_used_estimate_bytes": warmed.used_estimate_bytes,
            "peak_used_estimate_bytes": peak_used,
            "warmup_increase_estimate_bytes": max(
                0, warmed.used_estimate_bytes - before_warmup.used_estimate_bytes,
            ),
            "peak_increase_over_warmed_baseline_bytes": max(
                0, peak_used - warmed.used_estimate_bytes,
            ),
            "sampling_interval_ms": interval_ms,
        },
        "batches": batches,
    }


def _percent_change(new_value, old_value):
    if (type(new_value) not in (int, float) or type(old_value) not in (int, float)
            or not math.isfinite(new_value) or not math.isfinite(old_value)
            or old_value <= 0):
        return None
    return round((new_value / old_value - 1) * 100, 2)


def compare_reports(dual_report, unified_report):
    """Compare saved runs only when model, workload, OS, and physical memory match."""
    if (not isinstance(dual_report, dict) or not isinstance(unified_report, dict)
            or dual_report.get("architecture") != "dual-server"
            or unified_report.get("architecture") != "unified"
            or dual_report.get("schema_version") != 1
            or unified_report.get("schema_version") != 1):
        raise ValueError("Comparison requires one dual-server and one unified report")
    dual_memory = dual_report.get("memory")
    unified_memory = unified_report.get("memory")
    identity_fields = ("model", "model_digest", "platform", "machine", "os_version", "workload")
    if any(dual_report.get(key) != unified_report.get(key) for key in identity_fields):
        raise ValueError("Reports must use the same model, hardware, and workload")
    if (not isinstance(dual_report.get("model"), str) or not dual_report["model"]
            or not isinstance(dual_report.get("model_digest"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", dual_report["model_digest"])
            or not isinstance(dual_report.get("workload"), dict)):
        raise ValueError("Reports are missing a verified model or workload identity")
    if (not isinstance(dual_memory, dict) or not isinstance(unified_memory, dict)
            or type(dual_memory.get("physical_memory_bytes")) is not int
            or dual_memory["physical_memory_bytes"] <= 0
            or dual_memory.get("physical_memory_bytes") != unified_memory.get("physical_memory_bytes")
            or type(dual_memory.get("sampling_interval_ms")) is not int
            or dual_memory["sampling_interval_ms"] != unified_memory.get("sampling_interval_ms")):
        raise ValueError("Reports must use matching physical-memory and sampling settings")
    if (not isinstance(dual_report.get("batches"), list)
            or not isinstance(unified_report.get("batches"), list)):
        raise ValueError("Reports must contain concurrency batches")
    dual_batches = {
        row.get("concurrency"): row for row in dual_report.get("batches", [])
        if isinstance(row, dict)
    }
    unified_batches = {
        row.get("concurrency"): row for row in unified_report.get("batches", [])
        if isinstance(row, dict)
    }
    if not dual_batches or set(dual_batches) != set(unified_batches):
        raise ValueError("Reports must contain matching concurrency batches")

    batches = []
    for concurrency in sorted(dual_batches):
        old = dual_batches[concurrency]
        new = unified_batches[concurrency]
        old_rate = old.get("aggregate_tokens_per_second")
        new_rate = new.get("aggregate_tokens_per_second")
        old_p95 = (old.get("latency_ms") or {}).get("p95")
        new_p95 = (new.get("latency_ms") or {}).get("p95")
        batches.append({
            "concurrency": concurrency,
            "dual_server_tokens_per_second": old_rate,
            "unified_tokens_per_second": new_rate,
            "unified_throughput_change_percent": _percent_change(new_rate, old_rate),
            "dual_server_p95_latency_ms": old_p95,
            "unified_p95_latency_ms": new_p95,
            "unified_p95_latency_change_percent": _percent_change(new_p95, old_p95),
            "dual_server_failures": old.get("failed"),
            "unified_failures": new.get("failed"),
            "unified_shared_scheduler_queue_wait_ms_p50": new.get(
                "shared_scheduler_queue_wait_ms_p50"
            ),
        })
    dual_peak = dual_memory.get("peak_used_estimate_bytes")
    unified_peak = unified_memory.get("peak_used_estimate_bytes")
    if (type(dual_peak) is not int or type(unified_peak) is not int
            or not 0 <= dual_peak <= dual_memory["physical_memory_bytes"]
            or not 0 <= unified_peak <= unified_memory["physical_memory_bytes"]):
        raise ValueError("Reports contain invalid peak-memory observations")
    return {
        "schema_version": 1,
        "comparison": "legacy dual-server to unified inference",
        "model": dual_report["model"],
        "model_digest": dual_report["model_digest"],
        "workload": dual_report["workload"],
        "memory": {
            "dual_server_peak_used_estimate_bytes": dual_peak,
            "unified_peak_used_estimate_bytes": unified_peak,
            "unified_peak_memory_change_bytes": unified_peak - dual_peak,
            "dual_server_warmup_increase_estimate_bytes": dual_memory.get(
                "warmup_increase_estimate_bytes"
            ),
            "unified_warmup_increase_estimate_bytes": unified_memory.get(
                "warmup_increase_estimate_bytes"
            ),
        },
        "batches": batches,
    }


def read_report(path):
    try:
        result = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError, RecursionError):
        raise ValueError("Unable to read a benchmark JSON report") from None
    if not isinstance(result, dict):
        raise ValueError("Benchmark report must contain a JSON object")
    return result


def emit_report(report, output=None):
    encoded = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if output:
        try:
            with Path(output).open("x", encoding="utf-8") as stream:
                stream.write(encoded)
        except FileExistsError:
            raise ValueError("Refusing to overwrite an existing benchmark report") from None
    else:
        print(encoded, end="")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--architecture", choices=ARCHITECTURES)
    parser.add_argument("--model", help="Exact installed local Ollama model tag")
    parser.add_argument("--requests", type=int, default=8, help="Requests per concurrency batch")
    parser.add_argument("--tokens", type=int, default=128, help="Maximum output tokens per request")
    parser.add_argument("--context", type=int, default=4096, help="Model context tokens")
    parser.add_argument("--concurrency", nargs="+", type=int, default=[1, 2, 4])
    parser.add_argument("--timeout", type=float, default=300, help="Per-request deadline in seconds")
    parser.add_argument("--interval-ms", type=int, default=250, help="Unified-memory sample interval")
    parser.add_argument("--interactive-host", default=DEFAULT_INTERACTIVE_HOST,
                        help="Legacy search/interactive loopback Ollama URL")
    parser.add_argument("--background-host", default=DEFAULT_BACKGROUND_HOST,
                        help="Legacy commit/background loopback Ollama URL")
    parser.add_argument("--compare", nargs=2, metavar=("DUAL_JSON", "UNIFIED_JSON"),
                        help="Compare previously saved dual-server and unified reports")
    parser.add_argument("--output", help="Create a new JSON report file without overwriting")
    args = parser.parse_args(argv)

    try:
        if args.compare:
            if args.architecture or args.model:
                parser.error("--compare cannot be combined with --architecture or --model")
            report = compare_reports(read_report(args.compare[0]), read_report(args.compare[1]))
            emit_report(report, args.output)
            return 0
        if not args.architecture or not args.model:
            parser.error("--architecture and --model are required unless --compare is used")
        report = run_architecture(
            args.architecture, args.model, args.requests, args.tokens, args.context,
            args.concurrency, args.timeout, args.interval_ms,
            args.interactive_host, args.background_host,
        )
        emit_report(report, args.output)
        return int(any(batch["failed"] for batch in report["batches"]))
    except (OSError, RuntimeError, ValueError, TimeoutError) as error:
        print(f"Architecture benchmark failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
