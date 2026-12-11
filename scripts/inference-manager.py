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
import urllib.error
import urllib.request

import inference_ipc
import ollama_scheduler

try:
    import coreml_backend
except ImportError:
    coreml_backend = None

try:
    import ollama_concurrency
except ImportError:
    ollama_concurrency = None


OLLAMA_BASE = "http://127.0.0.1:11434"
ALLOWED_ENDPOINTS = frozenset({"/api/tags", "/api/show", "/api/generate"})
MANAGER_TIMEOUT = 1200


class NoOllamaRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), NoOllamaRedirect(),
)


def valid_model_name(value):
    return (isinstance(value, str) and "://" not in value
            and bool(ollama_scheduler.MODEL_TAG.fullmatch(value)))


def validate_request(value):
    if not isinstance(value, dict):
        raise ValueError("Invalid inference manager request")
    backend = value.get("backend")
    required = {"backend", "endpoint", "payload", "timeout", "priority"}
    expected = required | ({"coreml_command", "coreml_models"} if backend == "coreml" else set())
    if backend not in {"ollama", "coreml"} or set(value) != expected:
        raise ValueError("Invalid inference manager request")
    endpoint = value["endpoint"]
    body = value["payload"]
    timeout = value["timeout"]
    priority = value["priority"]
    if endpoint not in ALLOWED_ENDPOINTS:
        raise ValueError("Unsupported inference manager endpoint")
    if (type(timeout) not in (int, float) or not math.isfinite(timeout)
            or timeout <= 0 or timeout > 900):
        raise ValueError("Invalid inference manager timeout")
    if priority not in ollama_scheduler.PRIORITY_ORDER:
        raise ValueError("Invalid inference manager priority")
    if endpoint == "/api/tags":
        if body is not None:
            raise ValueError("Invalid model inventory request")
    elif endpoint == "/api/show":
        if (not isinstance(body, dict) or set(body) != {"model"}
                or not valid_model_name(body.get("model"))):
            raise ValueError("Invalid model metadata request")
    elif (not isinstance(body, dict) or not valid_model_name(body.get("model"))
          or not isinstance(body.get("prompt"), str) or body.get("stream") is not False
          or ("options" in body and not isinstance(body["options"], dict))
          or ("format" in body and not isinstance(body["format"], (str, dict)))):
        raise ValueError("Invalid inference generation request")

    if backend == "coreml":
        command = value["coreml_command"]
        models = value["coreml_models"]
        if (not isinstance(command, str) or not command or len(command) > 4096
                or "\x00" in command or not isinstance(models, list) or len(models) > 2
                or any(not valid_model_name(model) for model in models)):
            raise ValueError("Invalid Core ML manager configuration")
    return backend, endpoint, body, float(timeout), priority


def ollama_request(endpoint, body, timeout, priority):
    prepared = ollama_scheduler.inference_payload(endpoint, body)
    reservation = ollama_scheduler.reservation_mib(endpoint, prepared)
    group = ollama_scheduler.model_group_key(endpoint, prepared)
    resident = ollama_scheduler.residency_key(endpoint, prepared) if group else None
    model = ollama_scheduler.model_identity(endpoint, prepared, backend="ollama")
    with ollama_scheduler.request_slot(
        priority, reserve_mib=reservation, source="commit", operation=endpoint,
        group_key=group, resident_key=resident, model_key=model,
    ):
        data = json.dumps(prepared).encode("utf-8") if prepared is not None else None
        request = urllib.request.Request(
            OLLAMA_BASE + endpoint, data=data,
            headers={"Content-Type": "application/json"} if data is not None else {},
            method="POST" if data is not None else "GET",
        )
        try:
            response = OPENER.open(request, timeout=timeout)
        except urllib.error.URLError as error:
            # Only a refused, read-only inventory probe may start Ollama.
            # Never replay a generation request or recover after a slow response.
            if (endpoint != "/api/tags" or prepared is not None
                    or not isinstance(error.reason, ConnectionRefusedError)
                    or ollama_concurrency is None):
                raise
            ollama_concurrency.recover(OLLAMA_BASE, 15)
            response = OPENER.open(request, timeout=timeout)
        with response:
            return json.loads(response.read().decode("utf-8"))


def _resolve_coreml_identity(request):
    """Use one canonical executable identity for all requests to a worker."""
    return str(Path(request["command"]).expanduser().resolve())


def _load_coreml_runner(identity):
    if coreml_backend is None or not coreml_backend.available(identity):
        raise FileNotFoundError("Core ML bridge is unavailable")
    return coreml_backend.worker_for(identity).start()


def _execute_coreml_request(worker, request):
    return coreml_backend.generate_with_worker(
        worker, request["payload"], request["timeout"],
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


def coreml_request(endpoint, body, timeout, priority, command, models):
    if endpoint == "/api/tags":
        available = coreml_backend is not None and coreml_backend.available(command)
        return {"models": [{"name": name} for name in dict.fromkeys(models)] if available else []}
    if endpoint == "/api/show":
        return {"thinking": {}}
    if coreml_backend is None:
        raise RuntimeError("Core ML inference is unavailable")
    reservation = ollama_scheduler.reservation_mib(endpoint, body)
    model = ollama_scheduler.model_identity(endpoint, body, backend="coreml")
    with ollama_scheduler.request_slot(
        priority, reserve_mib=reservation, source="coreml",
        operation=endpoint, model_key=model,
    ):
        return _COREML_HANDLER({
            "command": command,
            "payload": body,
            "timeout": timeout,
        })


def handle_request(value):
    """Handle one validated feature request without exposing provider errors."""
    backend, endpoint, body, timeout, priority = validate_request(value)
    if backend == "coreml":
        return coreml_request(
            endpoint, body, timeout, priority,
            value["coreml_command"], value["coreml_models"],
        )
    return ollama_request(endpoint, body, timeout, priority)


def handlers():
    return {"inference.request": handle_request}


def stop_event():
    stop = threading.Event()

    def request_stop(_signal, _frame):
        stop.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)
    return stop


def serve(socket_path=None):
    path = Path(socket_path) if socket_path is not None else inference_ipc.endpoint()
    stop = stop_event()
    with inference_ipc.listener(path) as server:
        inference_ipc.serve_forever(
            server, handlers(), stop, timeout=MANAGER_TIMEOUT, max_workers=16,
        )
    return 0


def supervise(socket_path=None):
    path = Path(socket_path) if socket_path is not None else inference_ipc.endpoint()
    inference_ipc.check_directory(path, create=True)
    stop = stop_event()
    supervisor_lease = path.with_name(path.name + ".supervisor")
    try:
        with inference_ipc.manager_lease(supervisor_lease):
            command = [
                _sb_sys.executable, str(Path(__file__).resolve()),
                "--serve", "--socket-path", str(path),
            ]
            inference_ipc.supervise_manager(command, stop, stable_after=30)
    except BlockingIOError:
        # Another supervisor already owns this account's manager lifecycle.
        return 0
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--serve", action="store_true")
    mode.add_argument("--supervise", action="store_true")
    parser.add_argument("--socket-path")
    args = parser.parse_args(argv)
    if args.serve:
        return serve(args.socket_path)
    return supervise(args.socket_path)


if __name__ == "__main__":
    raise SystemExit(main())
