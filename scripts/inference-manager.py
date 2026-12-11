"""Per-account inference manager for shared local commit-generation backends."""
from __future__ import annotations

import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / "importaliases.py").is_file()
                   else _sb_parent / "scripts")
    if (_sb_scripts / "importaliases.py").is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break


import json
import signal
import socket
import threading
import urllib.error
import urllib.request
from pathlib import Path

import coreml_backend
import inference_ipc
import ollama_concurrency
import ollama_scheduler

SERVER_TIMEOUT = 660
MAX_RESPONSE_BYTES = inference_ipc.MAX_FRAME
SUPPORTED_OPERATIONS = frozenset({"/api/generate", "/api/show", "/api/tags"})


class NoOllamaRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoOllamaRedirect())


def _success(result, waited):
    if not isinstance(result, dict):
        return {"ok": False, "error": "invalid", "queue_wait_ms": int(waited * 1000)}
    return {"ok": True, "result": result, "queue_wait_ms": max(0, int(waited * 1000))}


def _failure(error, waited=0, status=None):
    response = {
        "ok": False,
        "error": error,
        "queue_wait_ms": max(0, int(waited * 1000)),
    }
    if status is not None:
        response["status"] = status
    return response


def classify_backend_error(error, waited):
    if isinstance(error, urllib.error.HTTPError):
        return _failure("http", waited, error.code)
    if isinstance(error, TimeoutError):
        return _failure("timeout", waited)
    if isinstance(error, urllib.error.URLError):
        return _failure("transport", waited)
    if isinstance(error, OSError):
        return _failure("transport", waited)
    if isinstance(error, ValueError):
        return _failure("invalid", waited)
    return _failure("backend", waited)


class InferenceManager:
    """Own backend adapters and the account-wide admission path for commit inference."""

    def __init__(self):
        self.coordinator = inference_ipc.ColdStartCoordinator()
        self._coreml_handler = self.coordinator.model_handler(
            self._resolve_coreml_identity,
            self._load_coreml_runner,
            self._execute_coreml,
        )

    @property
    def handlers(self):
        return {
            operation: (lambda payload, operation=operation: self.dispatch(operation, payload))
            for operation in SUPPORTED_OPERATIONS
        }

    @staticmethod
    def _validate_request(operation, request):
        if operation not in SUPPORTED_OPERATIONS or not isinstance(request, dict):
            raise ValueError("Invalid inference manager request")
        backend = request.get("backend")
        expected = {"backend", "source", "priority", "timeout_ms", "payload"}
        if backend == "coreml":
            expected.add("command")
        elif backend != "ollama":
            raise ValueError("Unsupported inference backend")
        if set(request) != expected:
            raise ValueError("Invalid inference manager request fields")
        if request["source"] not in ollama_scheduler.DIAGNOSTIC_SOURCES:
            raise ValueError("Invalid inference request source")
        if request["priority"] not in ollama_scheduler.PRIORITY_ORDER:
            raise ValueError("Invalid inference request priority")
        timeout_ms = request["timeout_ms"]
        if type(timeout_ms) is not int or not 1 <= timeout_ms <= 2**31 - 1:
            raise ValueError("Invalid inference request timeout")
        payload = request["payload"]
        if operation == "/api/tags":
            if backend != "ollama" or payload is not None:
                raise ValueError("Invalid model inventory request")
        elif not isinstance(payload, dict):
            raise ValueError("Invalid inference payload")
        elif not isinstance(payload.get("model"), str) or not payload["model"].strip():
            raise ValueError("Invalid inference model")
        elif operation == "/api/generate" and not isinstance(payload.get("prompt"), str):
            raise ValueError("Invalid generation prompt")
        if backend == "coreml":
            command = request["command"]
            if (operation != "/api/generate" or request["source"] != "coreml"
                    or not isinstance(command, str) or not command.strip()
                    or len(command) > 4096 or "\n" in command or "\r" in command):
                raise ValueError("Invalid Core ML request")
        return request

    @staticmethod
    def _request_slot(operation, payload, request, *, coreml=False):
        inference = isinstance(payload, dict) and operation in ollama_scheduler.INFERENCE_ENDPOINTS
        model_key = ollama_scheduler.model_identity(operation, payload) if inference else ""
        group_key = (ollama_scheduler.model_group_key(operation, payload)
                     if inference and not coreml else "")
        resident_key = (ollama_scheduler.residency_key(operation, payload)
                        if inference and not coreml else None)
        return ollama_scheduler.request_slot(
            request["priority"],
            reserve_mib=ollama_scheduler.reservation_mib(operation, payload),
            source=request["source"],
            operation=operation,
            group_key=group_key,
            resident_key=resident_key,
            model_key=model_key,
        )

    @staticmethod
    def _ollama_json(operation, payload, timeout):
        url = ollama_concurrency.URL + operation
        data = None
        headers = {}
        method = "GET"
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
            method = "POST"
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        with OPENER.open(request, timeout=timeout) as response:
            body = response.read(MAX_RESPONSE_BYTES + 1)
        if len(body) > MAX_RESPONSE_BYTES:
            raise ValueError("Oversized local inference response")
        result = json.loads(body.decode("utf-8"))
        if not isinstance(result, dict):
            raise ValueError("Invalid local inference response")
        return result

    def _run_ollama(self, operation, request):
        payload = ollama_scheduler.inference_payload(operation, request["payload"])
        timeout = request["timeout_ms"] / 1000
        try:
            with self._request_slot(operation, payload, request) as waited:
                try:
                    result = self._ollama_json(operation, payload, timeout)
                except urllib.error.HTTPError as error:
                    return classify_backend_error(error, waited)
                except urllib.error.URLError as error:
                    if (operation != "/api/tags" or payload is not None
                            or not isinstance(error.reason, ConnectionRefusedError)):
                        return classify_backend_error(error, waited)
                    try:
                        ollama_concurrency.recover(
                            ollama_concurrency.URL, min(15, timeout))
                        result = self._ollama_json(operation, payload, timeout)
                    except Exception as retry_error:
                        if isinstance(retry_error, (OSError, RuntimeError)):
                            return _failure("unavailable", waited)
                        return classify_backend_error(retry_error, waited)
                except Exception as error:
                    return classify_backend_error(error, waited)
                return _success(result, waited)
        except TimeoutError:
            return _failure("admission_timeout")
        except Exception:
            return _failure("admission")

    @staticmethod
    def _resolve_coreml_identity(request):
        return str(Path(request["command"]).expanduser().resolve())

    @staticmethod
    def _load_coreml_runner(identity):
        if not coreml_backend.available(identity):
            raise FileNotFoundError("Core ML bridge is unavailable")
        return coreml_backend.worker_for(identity).start()

    @staticmethod
    def _execute_coreml(runner, request):
        return coreml_backend.generate_with_worker(
            runner, request["payload"], request["timeout_ms"] / 1000)

    def _run_coreml(self, operation, request):
        try:
            with self._request_slot(operation, request["payload"], request, coreml=True) as waited:
                try:
                    result = self._coreml_handler(request)
                except Exception as error:
                    return classify_backend_error(error, waited)
                return _success(result, waited)
        except TimeoutError:
            return _failure("admission_timeout")
        except Exception:
            return _failure("admission")

    def dispatch(self, operation, request):
        request = self._validate_request(operation, request)
        if request["backend"] == "coreml":
            return self._run_coreml(operation, request)
        return self._run_ollama(operation, request)


def serve(stop=None, socket_path=None):
    stop = stop or threading.Event()
    manager = InferenceManager()
    with inference_ipc.listener(socket_path) as server:
        inference_ipc.serve_forever(
            server, manager.handlers, stop,
            timeout=SERVER_TIMEOUT,
            max_workers=inference_ipc.DEFAULT_CONNECTION_WORKERS,
        )


def main():
    stop = threading.Event()
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda _signum, _frame: stop.set())
    serve(stop)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
