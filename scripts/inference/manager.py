#!/usr/bin/env python3
"""Account-wide local inference manager for Sweetiebot clients."""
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
import json
import math
from pathlib import Path
import signal
import threading
import time
from time import monotonic
import urllib.error
import urllib.request

import inference_ipc
import ollama_scheduler
from model_residency import REGISTRY

try:
    import coreml_backend
except ImportError:
    coreml_backend = None

try:
    import ollama_concurrency
except ImportError:
    ollama_concurrency = None


OLLAMA_BASE = "http://127.0.0.1:11434"
ALLOWED_ENDPOINTS = frozenset({"/api/tags", "/api/show", "/api/generate", "/api/chat"})
OLLAMA_REQUEST_SOURCES = frozenset(ollama_scheduler.PRIORITY_PREFERENCE_SOURCES) - {"coreml"}
MANAGER_TIMEOUT = 1200
# The transport also has a separate 16 MiB cap on the entire IPC frame.
MAX_REQUEST_BYTES = 4 * 1024 * 1024
# Bound the HTTP body before JSON decoding, independently of IPC framing.
MAX_RESPONSE_BYTES = inference_ipc.MAX_FRAME
MAX_REQUEST_DEPTH = 24
MAX_CONTAINER_ITEMS = 1024
MAX_REQUEST_NODES = 16384
MAX_INPUT_BYTES = 128 * 1024
MAX_CONTEXT_TOKENS = 262144
MAX_OUTPUT_TOKENS = 32768
DEFAULT_OUTPUT_TOKENS = 1024
GENERATION_INTEGER_LIMITS = {
    "num_ctx": (1, MAX_CONTEXT_TOKENS),
    "num_predict": (1, MAX_OUTPUT_TOKENS),
    "num_batch": (1, 4096),
    "num_thread": (1, 256),
    "num_gpu": (-1, 256),
    "main_gpu": (0, 255),
}


class NoOllamaRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), NoOllamaRedirect(),
)


def valid_model_name(value):
    return (isinstance(value, str) and "://" not in value
            and bool(ollama_scheduler.MODEL_TAG.fullmatch(value)))


def validate_request_size(value):
    """Reject excessive or non-JSON data before scheduler or backend work."""
    pending = [(value, 0)]
    count = 0
    while pending:
        item, depth = pending.pop()
        count += 1
        if count > MAX_REQUEST_NODES or depth > MAX_REQUEST_DEPTH:
            raise ValueError("Inference manager request is too complex")
        if isinstance(item, dict):
            if len(item) > MAX_CONTAINER_ITEMS:
                raise ValueError("Too many inference request parameters")
            for key, child in item.items():
                if not isinstance(key, str) or len(key) > 256:
                    raise ValueError("Invalid inference request parameter name")
                pending.append((child, depth + 1))
        elif isinstance(item, list):
            if len(item) > MAX_CONTAINER_ITEMS:
                raise ValueError("Too many inference request items")
            pending.extend((child, depth + 1) for child in item)
        elif isinstance(item, str):
            if len(item) > MAX_REQUEST_BYTES:
                raise ValueError("Inference manager request is too large")
            try:
                item.encode("utf-8")
            except UnicodeError:
                raise ValueError("Invalid inference request text") from None
        elif type(item) is int:
            if not -(2**63) <= item < 2**63:
                raise ValueError("Inference request integer is out of range")
        elif type(item) is float:
            if not math.isfinite(item):
                raise ValueError("Invalid inference request number")
        elif item is not None and type(item) is not bool:
            raise ValueError("Invalid inference request value")

    # Count the same compact ASCII-escaped JSON representation used by IPC.
    # Incremental encoding avoids allocating a second full serialized request.
    size = 0
    encoder = json.JSONEncoder(ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    for chunk in encoder.iterencode(value):
        size += len(chunk)
        if size > MAX_REQUEST_BYTES:
            raise ValueError("Inference manager request is too large")


def validate_generation_limits(body):
    options = body.get("options", {})
    for name, (minimum, maximum) in GENERATION_INTEGER_LIMITS.items():
        if name in options:
            parameter = options[name]
            if type(parameter) is not int or not minimum <= parameter <= maximum:
                raise ValueError("Inference generation parameter is out of range")
    input_size = ollama_scheduler.input_bytes(body)
    if input_size > MAX_INPUT_BYTES:
        raise ValueError("Inference generation input is too large")
    if "num_ctx" not in options:
        output = options.get("num_predict", DEFAULT_OUTPUT_TOKENS)
        if ollama_scheduler.warm_context(input_size + output + 512) > MAX_CONTEXT_TOKENS:
            raise ValueError("Inference generation context is too large")


def validate_generation_payload(body):
    """Validate the live manager's non-streaming generation contract."""
    if (not isinstance(body, dict) or not valid_model_name(body.get("model"))
            or not isinstance(body.get("prompt"), str) or body.get("stream") is not False
            or set(body) - {"model", "prompt", "stream", "options", "format", "think", "keep_alive"}
            or ("options" in body and not isinstance(body["options"], dict))
            or ("format" in body and body["format"] != "json"
                and not isinstance(body["format"], dict))):
        raise ValueError("Invalid inference generation request")
    if "think" in body:
        think = body["think"]
        if type(think) is not bool and (
            not isinstance(think, str) or think not in {"low", "medium", "high"}
        ):
            raise ValueError("Invalid inference thinking mode")
    if "keep_alive" in body:
        duration = body["keep_alive"]
        if not (isinstance(duration, str) or type(duration) is int
                or (type(duration) is float and math.isfinite(duration))):
            raise ValueError("Invalid inference residency duration")


def validate_chat_payload(body):
    """Validate text-only local chat messages before scheduler admission."""
    if (not isinstance(body, dict) or not valid_model_name(body.get("model"))
            or not isinstance(body.get("messages"), list)
            or not 1 <= len(body["messages"]) <= 128 or body.get("stream") is not False
            or set(body) - {"model", "messages", "stream", "options", "format", "think", "keep_alive"}
            or ("options" in body and not isinstance(body["options"], dict))
            or ("format" in body and body["format"] != "json"
                and not isinstance(body["format"], dict))):
        raise ValueError("Invalid inference chat request")
    for message in body["messages"]:
        if (not isinstance(message, dict) or set(message) - {"role", "content", "name"}
                or not isinstance(message.get("role"), str)
                or message["role"] not in {"system", "user", "assistant", "tool"}
                or not isinstance(message.get("content"), str)):
            raise ValueError("Invalid inference chat message")
        if ("name" in message and
                (not isinstance(message["name"], str) or len(message["name"]) > 256)):
            raise ValueError("Invalid inference chat message name")
    if "think" in body:
        think = body["think"]
        if type(think) is not bool and (
            not isinstance(think, str) or think not in {"low", "medium", "high"}
        ):
            raise ValueError("Invalid inference thinking mode")
    if "keep_alive" in body:
        duration = body["keep_alive"]
        if not (isinstance(duration, str) or type(duration) is int
                or (type(duration) is float and math.isfinite(duration))):
            raise ValueError("Invalid inference residency duration")


def validate_request(value):
    if not isinstance(value, dict):
        raise ValueError("Invalid inference manager request")
    validate_request_size(value)
    backend = value.get("backend")
    required = {"backend", "endpoint", "payload", "timeout", "priority"}
    if not isinstance(backend, str) or backend not in {"ollama", "coreml"}:
        raise ValueError("Invalid inference manager request")
    if backend == "coreml":
        expected = required | {"coreml_command", "coreml_models"}
        allowed_shapes = (expected, expected | {"include_queue_wait"})
    else:
        allowed_shapes = (
            required, required | {"include_queue_wait"},
            required | {"source"}, required | {"source", "include_queue_wait"},
        )
        source = value.get("source", "commit")
        if not isinstance(source, str) or source not in OLLAMA_REQUEST_SOURCES:
            raise ValueError("Invalid inference manager source")
    if set(value) not in allowed_shapes:
        raise ValueError("Invalid inference manager request")
    include_queue_wait = value.get("include_queue_wait", False)
    if type(include_queue_wait) is not bool:
        raise ValueError("Invalid inference manager response mode")
    endpoint = value["endpoint"]
    body = value["payload"]
    timeout = value["timeout"]
    priority = value["priority"]
    if not isinstance(endpoint, str) or endpoint not in ALLOWED_ENDPOINTS:
        raise ValueError("Unsupported inference manager endpoint")
    if backend == "coreml" and endpoint == "/api/chat":
        raise ValueError("Unsupported Core ML endpoint")
    if type(timeout) not in (int, float) or not 0 < timeout <= 900:
        raise ValueError("Invalid inference manager timeout")
    if not isinstance(priority, str) or priority not in ollama_scheduler.PRIORITY_ORDER:
        raise ValueError("Invalid inference manager priority")
    if endpoint == "/api/tags":
        if body is not None:
            raise ValueError("Invalid model inventory request")
    elif endpoint == "/api/show":
        if (not isinstance(body, dict) or set(body) != {"model"}
                or not valid_model_name(body.get("model"))):
            raise ValueError("Invalid model metadata request")
    elif endpoint == "/api/chat":
        validate_chat_payload(body)
        validate_generation_limits(body)
    else:
        validate_generation_payload(body)
        validate_generation_limits(body)

    if backend == "coreml":
        command = value["coreml_command"]
        models = value["coreml_models"]
        if (not isinstance(command, str) or not command or len(command) > 4096
                or "\x00" in command or not isinstance(models, list) or len(models) > 2
                or any(not valid_model_name(model) for model in models)):
            raise ValueError("Invalid Core ML manager configuration")
    return backend, endpoint, body, float(timeout), priority, include_queue_wait


def _manager_result(result, waited, include_queue_wait):
    if not include_queue_wait:
        return result
    return {
        "manager_result": result,
        "queue_wait_ms": max(0, int(waited * 1000)),
    }


def _manager_error(error, waited):
    response = {
        "manager_error": "backend",
        "queue_wait_ms": max(0, int(waited * 1000)),
    }
    if isinstance(error, urllib.error.HTTPError):
        response["manager_error"] = "http"
        response["status"] = error.code
    elif isinstance(error, TimeoutError):
        response["manager_error"] = "timeout"
    elif isinstance(error, (urllib.error.URLError, OSError)):
        response["manager_error"] = "transport"
    elif isinstance(error, ValueError):
        response["manager_error"] = "invalid"
    return response


def remaining_budget(deadline):
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError("Feature inference deadline exceeded")
    return remaining


def checked_result(endpoint, result, deadline):
    remaining_budget(deadline)
    if (not isinstance(result, dict)
            or (endpoint == "/api/generate" and not isinstance(result.get("response"), str))):
        raise ValueError("Invalid inference provider response")
    return result


def queue_timeout(timeout, include_queue_wait):
    # Only commit generation explicitly excludes shared admission from its budget.
    return ollama_scheduler.WAIT_SECONDS if include_queue_wait else min(
        timeout, ollama_scheduler.WAIT_SECONDS,
    )


class WakeRecovery:
    """Revalidate the local backend after a suspended or delayed heartbeat.

    Wall time covers platforms whose monotonic clock stops during sleep;
    monotonic time covers platforms where it keeps running. A long scheduling
    delay or forward wall-clock adjustment conservatively triggers the same
    read-only check. Never restart a healthy server or replay generation.
    """

    def __init__(self, wall=time.time, monotonic=time.monotonic):
        self.wall = wall
        self.monotonic = monotonic
        self.sample_lock = threading.Lock()
        self.recovery_lock = threading.Lock()
        self.last_sample = (wall(), monotonic())
        self.epoch = self.checked_epoch = 0

    def observe(self):
        with self.sample_lock:
            sample = (self.wall(), self.monotonic())
            if any(now - before > 3 for now, before in zip(sample, self.last_sample)):
                self.epoch += 1
            self.last_sample = sample
            return self.epoch

    def watch(self, stop):
        while not stop.wait(1):
            self.observe()

    def prepare(self, timeout):
        inference_ipc.ensure_request_active()
        epoch = self.observe()
        if epoch == self.checked_epoch:
            return timeout
        deadline = self.monotonic() + timeout

        def remaining():
            budget = deadline - self.monotonic()
            if budget <= 0:
                raise TimeoutError("Timed out revalidating Ollama after wake")
            return budget

        if not self.recovery_lock.acquire(timeout=remaining()):
            raise TimeoutError("Timed out waiting for Ollama wake recovery")
        try:
            inference_ipc.ensure_request_active()
            epoch = self.observe()
            if epoch != self.checked_epoch:
                request = urllib.request.Request(OLLAMA_BASE + "/api/tags", method="GET")
                try:
                    response = OPENER.open(request, timeout=min(2, remaining()))
                except urllib.error.URLError as error:
                    if (not isinstance(error.reason, ConnectionRefusedError)
                            or ollama_concurrency is None):
                        raise
                    inference_ipc.ensure_request_active()
                    ollama_concurrency.recover(OLLAMA_BASE, min(15, remaining()))
                    inference_ipc.ensure_request_active()
                    response = OPENER.open(request, timeout=min(2, remaining()))
                with response:
                    inventory = read_provider_response(response)
                if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
                    raise ValueError("Invalid Ollama inventory after wake")
                self.checked_epoch = epoch
            inference_ipc.ensure_request_active()
            return remaining()
        finally:
            self.recovery_lock.release()


def read_provider_response(response):
    """Read at most one byte beyond the provider response budget."""
    body = response.read(MAX_RESPONSE_BYTES + 1)
    if len(body) > MAX_RESPONSE_BYTES:
        raise ValueError("Oversized local inference response")
    return json.loads(body.decode("utf-8"))


def open_ollama_request(request, timeout, retry_inventory=False):
    deadline = monotonic() + timeout
    try:
        inference_ipc.ensure_request_active()
        response = OPENER.open(request, timeout=remaining_budget(deadline))
    except urllib.error.URLError as error:
        # A refused connection can indicate a terminated server. Reuse
        # the account-wide startup lease; never restart on a timeout,
        # reset, HTTP error, or failure while consuming a response.
        if (not isinstance(error.reason, ConnectionRefusedError)
                or ollama_concurrency is None):
            raise
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise
        inference_ipc.ensure_request_active()
        ollama_concurrency.recover(OLLAMA_BASE, min(15, remaining))
        inference_ipc.ensure_request_active()
        # Only inventory may be retried. Other callers receive their
        # original failure and may submit a fresh request to the
        # recovered service; never replay generation automatically.
        if not retry_inventory:
            raise
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError("Ollama recovery exhausted the request deadline") from error
        inference_ipc.ensure_request_active()
        response = OPENER.open(request, timeout=remaining)
    return response


def require_cloud_disabled(timeout):
    """Require affirmative cloud-disabled evidence from the fixed local daemon."""
    deadline = monotonic() + timeout
    for path in ("/api/status", "/api/v1/cloud"):
        try:
            request = urllib.request.Request(OLLAMA_BASE + path, method="GET")
            with open_ollama_request(request, remaining_budget(deadline)) as response:
                result = read_provider_response(response)
            status = result.get("cloud") if path == "/api/status" and isinstance(result, dict) else result
            if isinstance(status, dict) and type(status.get("disabled")) is bool:
                if status["disabled"]:
                    return
                break
        except (OSError, ValueError, TypeError, UnicodeError):
            continue
    raise ValueError("Ollama cloud features must be disabled (OLLAMA_NO_CLOUD=1); restart Ollama.")


def verify_local_ollama_model(model, timeout):
    """Check the local daemon's metadata without transmitting model inputs."""
    if not ollama_scheduler.local_model_name(model):
        raise ValueError("Managed inference requires a local Ollama model")
    request = urllib.request.Request(
        OLLAMA_BASE + "/api/show",
        data=json.dumps({"model": model}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with open_ollama_request(request, timeout) as response:
        metadata = read_provider_response(response)
    if (not isinstance(metadata, dict) or metadata.get("remote_host")
            or metadata.get("remote_model")
            or not isinstance(metadata.get("model_info"), dict)
            or not metadata["model_info"]):
        raise ValueError("Managed inference requires verified local Ollama metadata")


def ollama_request(endpoint, body, timeout, priority, include_queue_wait=False,
                   wake_recovery=None, source="commit"):
    deadline = monotonic() + timeout
    inventory = endpoint == "/api/tags"
    separate_admission = include_queue_wait and source == "commit" and not inventory
    if endpoint in {"/api/generate", "/api/chat"}:
        # Never leave output generation unbounded at the provider. Preserve
        # every explicit, validated setting and the caller's original payload.
        body = {**body, "options": {"num_predict": DEFAULT_OUTPUT_TOKENS,
                                    **body.get("options", {})}}
    prepared = ollama_scheduler.inference_payload(endpoint, body)
    reservation = ollama_scheduler.reservation_mib(endpoint, prepared)
    group = ollama_scheduler.model_group_key(endpoint, prepared)
    resident = ollama_scheduler.residency_key(endpoint, prepared) if group else None
    model = ollama_scheduler.model_identity(endpoint, prepared, backend="ollama")
    generation_metrics = {}
    load_metrics = {}
    waited = 0.0
    admitted = False
    try:
        with ollama_scheduler.request_slot(
            priority, reserve_mib=reservation, source=source, operation=endpoint,
            group_key=group, resident_key=resident, model_key=model, load_metrics=load_metrics,
            generation_metrics=generation_metrics,
            wait_timeout=queue_timeout(timeout, separate_admission),
            cancelled=inference_ipc.request_cancelled,
        ) as waited:
            admitted = True
            inference_ipc.ensure_request_active()
            if separate_admission:
                deadline = monotonic() + timeout
            if wake_recovery is not None:
                wake_recovery.prepare(remaining_budget(deadline))
            inference_ipc.ensure_request_active()
            if endpoint in {"/api/generate", "/api/chat"}:
                verify_local_ollama_model(prepared["model"], remaining_budget(deadline))
                require_cloud_disabled(remaining_budget(deadline))
            data = json.dumps(prepared).encode("utf-8") if prepared is not None else None
            request = urllib.request.Request(
                OLLAMA_BASE + endpoint, data=data,
                headers={"Content-Type": "application/json"} if data is not None else {},
                method="POST" if data is not None else "GET",
            )
            response = open_ollama_request(
                request, remaining_budget(deadline),
                retry_inventory=inventory and prepared is None,
            )
            with response:
                result = checked_result(
                    endpoint, read_provider_response(response), deadline,
                )
            load_metrics["ollama_load_ns"] = ollama_scheduler.response_load_ns(result)
            if endpoint in {"/api/generate", "/api/chat"}:
                generation_metrics.update(ollama_scheduler.generation_timing(result))
            # Retain admission until the provider returns; never release a live
            # backend request's reservation merely because its client vanished.
            inference_ipc.ensure_request_active()
    except Exception as error:
        if include_queue_wait:
            if inventory and not admitted:
                return {"manager_error": "admission", "queue_wait_ms": 0}
            if (inventory and ollama_concurrency is not None
                    and isinstance(error, ollama_concurrency.OllamaUnavailable)):
                response = _manager_error(error, waited)
                response["manager_error"] = "ollama_missing" if error.reason == "ollama_missing" else "transport"
                return response
            return _manager_error(error, waited)
        raise
    return _manager_result(result, waited, include_queue_wait)


def _resolve_coreml_identity(request):
    """Use one canonical executable identity for all requests to a worker."""
    return str(Path(request["command"]).expanduser().resolve())


def _load_coreml_runner(identity):
    if coreml_backend is None or not coreml_backend.available(identity):
        raise FileNotFoundError("Core ML bridge is unavailable")
    return coreml_backend.worker_for(identity).start()


def _execute_coreml_request(worker, request):
    inference_ipc.ensure_request_active()
    return coreml_backend.generate_with_worker(
        worker, request["payload"], remaining_budget(request["deadline"]),
    )


def _create_coreml_handler():
    """Coordinate cold starts while keeping each inference request independent."""
    coordinator = inference_ipc.ColdStartCoordinator()
    return coordinator.model_handler(
        _resolve_coreml_identity,
        _load_coreml_runner,
        _execute_coreml_request,
    )


_COREML_HANDLER = _create_coreml_handler()


def coreml_request(endpoint, body, timeout, priority, command, models,
                   include_queue_wait=False):
    if endpoint == "/api/tags":
        try:
            available = coreml_backend is not None and coreml_backend.available(command)
            result = {"models": [{"name": name} for name in dict.fromkeys(models)] if available else []}
        except Exception as error:
            if include_queue_wait:
                return _manager_error(error, 0)
            raise
        return _manager_result(result, 0, include_queue_wait)
    if endpoint == "/api/show":
        return _manager_result({"thinking": {}}, 0, include_queue_wait)
    if coreml_backend is None:
        error = RuntimeError("Core ML inference is unavailable")
        if include_queue_wait:
            return _manager_error(error, 0)
        raise error
    deadline = monotonic() + timeout
    reservation = ollama_scheduler.reservation_mib(endpoint, body)
    model = ollama_scheduler.model_identity(endpoint, body, backend="coreml")
    load_metrics = {}
    waited = 0.0
    try:
        with ollama_scheduler.request_slot(
            priority, reserve_mib=reservation, source="coreml",
            operation=endpoint, model_key=model, load_metrics=load_metrics,
            wait_timeout=queue_timeout(timeout, include_queue_wait),
            cancelled=inference_ipc.request_cancelled,
        ) as waited:
            inference_ipc.ensure_request_active()
            if include_queue_wait:
                deadline = monotonic() + timeout
            remaining_budget(deadline)
            result = _COREML_HANDLER({
                "command": command,
                "payload": body,
                "deadline": deadline,
            })
            result = checked_result(endpoint, result, deadline)
            load_metrics["coreml_load_ns"] = ollama_scheduler.response_load_ns(result, "model_load_duration_ns")
            if isinstance(result, dict) and "model_load_duration_ns" in result:
                result = {key: value for key, value in result.items() if key != "model_load_duration_ns"}
            inference_ipc.ensure_request_active()
    except Exception as error:
        if include_queue_wait:
            return _manager_error(error, waited)
        raise
    return _manager_result(result, waited, include_queue_wait)


def handle_request(value, wake_recovery=None):
    """Handle one validated feature request without exposing provider errors."""
    backend, endpoint, body, timeout, priority, include_queue_wait = validate_request(value)
    if backend == "coreml":
        return coreml_request(
            endpoint, body, timeout, priority,
            value["coreml_command"], value["coreml_models"], include_queue_wait,
        )
    source = value.get("source", "commit")
    if source == "commit":
        return ollama_request(endpoint, body, timeout, priority, include_queue_wait, wake_recovery)
    return ollama_request(
        endpoint, body, timeout, priority, include_queue_wait, wake_recovery, source=source,
    )


def handle_residency(payload):
    """Read live manager-owned Core ML observations without loading a runner."""
    if payload != {}:
        raise ValueError("Invalid residency request")
    if coreml_backend is None:
        return {"models": None}
    _, records = REGISTRY.snapshot()
    return {"models": sorted({record.model for record in records
                              if record.backend == "coreml"})}


def handlers(wake_recovery=None):
    request = handle_request if wake_recovery is None else lambda value: handle_request(value, wake_recovery)
    return {"inference.request": request,
            "inference.residency": handle_residency}


def stop_event():
    stop = threading.Event()

    def request_stop(_signal, _frame):
        stop.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)
    return stop


def serve(socket_path=None, trusted_root_pid=None, trusted_root_start=None):
    if not inference_ipc.process_matches(trusted_root_pid, trusted_root_start):
        raise RuntimeError("The trusted inference launch process is unavailable")
    trusted_root = (trusted_root_pid, trusted_root_start)
    if _sb_sys.platform == "win32":
        import windows_manager
        wake = WakeRecovery()
        return windows_manager.serve(trusted_root, handlers(wake), wake, MANAGER_TIMEOUT)
    path = Path(socket_path) if socket_path is not None else inference_ipc.endpoint(trusted_root)
    stop = stop_event()

    def authorize(peer, operation):
        return (
            operation in handlers()
            and inference_ipc.is_trusted_descendant(
                peer.pid, trusted_root_pid, trusted_root_start,
            )
        )

    wake_recovery = WakeRecovery()
    watcher = threading.Thread(target=wake_recovery.watch, args=(stop,), daemon=True)
    with inference_ipc.listener(path) as server, inference_ipc.listener(
        inference_ipc.restart_control_path(path)
    ) as control:
        restart_watcher = threading.Thread(
            target=inference_ipc.serve_restart_control,
            args=(control, stop, trusted_root), daemon=True,
        )
        watcher.start()
        restart_watcher.start()
        try:
            inference_ipc.serve_forever(
                server, handlers(wake_recovery), stop, timeout=MANAGER_TIMEOUT,
                authorize=authorize, max_workers=16,
            )
        finally:
            stop.set()
            restart_watcher.join(timeout=2)
            watcher.join(timeout=1)
    return 0


def supervise(socket_path=None, trusted_root_pid=None, trusted_root_start=None):
    if not inference_ipc.process_matches(trusted_root_pid, trusted_root_start):
        raise RuntimeError("The trusted inference launch process is unavailable")
    trusted_root = (trusted_root_pid, trusted_root_start)
    path = Path(socket_path) if socket_path is not None else inference_ipc.endpoint(trusted_root)
    inference_ipc.check_directory(path, create=True)
    stop = stop_event()

    def watch_trusted_root():
        while not stop.wait(1):
            if not inference_ipc.process_matches(trusted_root_pid, trusted_root_start):
                stop.set()
                return

    watcher = threading.Thread(target=watch_trusted_root, daemon=True)
    watcher.start()
    supervisor_lease = path.with_name(path.name + ".supervisor")
    try:
        with inference_ipc.manager_lease(supervisor_lease):
            command = [
                _sb_sys.executable, str(Path(__file__).resolve()),
                "--serve", "--socket-path", str(path),
                "--trusted-root-pid", str(trusted_root_pid),
                "--trusted-root-start", str(trusted_root_start),
            ]
            inference_ipc.supervise_manager(command, stop, stable_after=30)
    except BlockingIOError:
        return 0
    finally:
        stop.set()
        watcher.join(timeout=1)
    return 0

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--serve", action="store_true")
    mode.add_argument("--supervise", action="store_true")
    parser.add_argument("--socket-path")
    parser.add_argument("--trusted-root-pid", type=int)
    parser.add_argument("--trusted-root-start")
    args = parser.parse_args(argv)
    if args.serve:
        return serve(args.socket_path, args.trusted_root_pid, args.trusted_root_start)
    return supervise(args.socket_path, args.trusted_root_pid, args.trusted_root_start)


if __name__ == "__main__":
    raise SystemExit(main())
