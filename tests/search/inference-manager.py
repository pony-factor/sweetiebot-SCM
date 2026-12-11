"""Regression tests for the shared inference manager's backend adapters."""
from contextlib import contextmanager
import importlib.util
import json
from pathlib import Path
import sys
import urllib.error
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "inference_manager", ROOT / "scripts" / "inference-manager.py")
manager = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(manager)


class FakeResponse:
    def __init__(self, value):
        self.body = json.dumps(value).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, limit=-1):
        return self.body if limit < 0 else self.body[:limit]


class FakeOpener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        value = self.responses.pop(0)
        if isinstance(value, BaseException):
            raise value
        return value


class InferenceManagerTests(unittest.TestCase):
    def setUp(self):
        self.service = manager.InferenceManager()

    @contextmanager
    def admitted(self, *_args, **_kwargs):
        yield 0

    @staticmethod
    def envelope(payload, *, backend="ollama", source="commit", priority="background",
                 timeout_ms=5000, command=None):
        result = {
            "backend": backend,
            "source": source,
            "priority": priority,
            "timeout_ms": timeout_ms,
            "payload": payload,
        }
        if command is not None:
            result["command"] = command
        return result

    def test_ollama_generation_uses_the_shared_scheduler_and_loopback_transport(self):
        provider_result = {"response": '{"subject":"🔩 Route commit inference"}', "done_reason": "stop"}
        opener = FakeOpener(FakeResponse(provider_result))
        captured = {}

        @contextmanager
        def slot(*args, **kwargs):
            captured["slot"] = (args, kwargs)
            yield 1.25

        payload = {
            "model": "qwen2.5-coder:7b",
            "prompt": "Private commit context",
            "stream": False,
            "options": {"num_ctx": 4096, "temperature": 0},
        }
        with patch.object(manager, "OPENER", opener), patch.object(
            manager.ollama_scheduler, "request_slot", side_effect=slot
        ):
            result = self.service.dispatch(
                "/api/generate", self.envelope(payload))

        self.assertEqual(result, {
            "ok": True, "result": provider_result, "queue_wait_ms": 1250,
        })
        request, timeout = opener.requests[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:11434/api/generate")
        self.assertEqual(request.get_method(), "POST")
        sent = json.loads(request.data.decode("utf-8"))
        self.assertEqual(sent["model"], payload["model"])
        self.assertEqual(sent["prompt"], payload["prompt"])
        self.assertEqual(sent["options"], payload["options"])
        self.assertIn("keep_alive", sent)
        self.assertEqual(timeout, 5)
        args, kwargs = captured["slot"]
        self.assertEqual(args[0], "background")
        self.assertEqual(kwargs["source"], "commit")
        self.assertEqual(kwargs["operation"], "/api/generate")
        self.assertTrue(kwargs["reserve_mib"] > 0)

    def test_only_refused_model_discovery_attempts_service_recovery(self):
        opener = FakeOpener(
            urllib.error.URLError(ConnectionRefusedError()),
            FakeResponse({"models": [{"name": "qwen2.5-coder:7b"}]}),
        )
        with patch.object(manager, "OPENER", opener), patch.object(
            manager.ollama_concurrency, "recover"
        ) as recover, patch.object(
            manager.ollama_scheduler, "request_slot", side_effect=self.admitted
        ):
            result = self.service.dispatch(
                "/api/tags", self.envelope(None, timeout_ms=3000))

        self.assertTrue(result["ok"])
        self.assertEqual(result["result"]["models"][0]["name"], "qwen2.5-coder:7b")
        recover.assert_called_once_with(manager.ollama_concurrency.URL, 3)
        self.assertEqual(len(opener.requests), 2)
        self.assertEqual(opener.requests[0][0].get_method(), "GET")

    def test_generation_connection_refusal_does_not_restart_ollama(self):
        opener = FakeOpener(urllib.error.URLError(ConnectionRefusedError()))
        with patch.object(manager, "OPENER", opener), patch.object(
            manager.ollama_concurrency, "recover"
        ) as recover, patch.object(
            manager.ollama_scheduler, "request_slot", side_effect=self.admitted
        ):
            result = self.service.dispatch(
                "/api/generate",
                self.envelope({"model": "model:latest", "prompt": "test"}))

        self.assertEqual(result, {
            "ok": False, "error": "transport", "queue_wait_ms": 0,
        })
        recover.assert_not_called()

    def test_coreml_generation_uses_the_manager_owned_worker_and_shared_scheduler(self):
        worker = Mock()
        worker.start.return_value = worker
        payload = {"model": "local-model", "prompt": "Private prompt", "options": {"num_predict": 32}}
        command = "/Applications/Sweetiebot/bridge"
        captured = {}

        @contextmanager
        def slot(*args, **kwargs):
            captured["slot"] = (args, kwargs)
            yield 0.5

        with patch.object(manager.coreml_backend, "available", return_value=True), patch.object(
            manager.coreml_backend, "worker_for", return_value=worker
        ) as worker_for, patch.object(
            manager.coreml_backend, "generate_with_worker", return_value={"response": "ok"}
        ) as generate, patch.object(
            manager.ollama_scheduler, "request_slot", side_effect=slot
        ):
            result = self.service.dispatch(
                "/api/generate",
                self.envelope(payload, backend="coreml", source="coreml",
                              command=command, timeout_ms=6000))

        identity = str(Path(command).expanduser().resolve())
        worker_for.assert_called_once_with(identity)
        worker.start.assert_called_once_with()
        generate.assert_called_once_with(worker, payload, 6)
        self.assertEqual(result, {
            "ok": True, "result": {"response": "ok"}, "queue_wait_ms": 500,
        })
        args, kwargs = captured["slot"]
        self.assertEqual(args[0], "background")
        self.assertEqual(kwargs["source"], "coreml")
        self.assertEqual(kwargs["group_key"], "")
        self.assertIsNone(kwargs["resident_key"])

    def test_request_validation_rejects_unknown_fields_and_unsupported_operations(self):
        request = self.envelope({"model": "model:latest", "prompt": "test"})
        with self.assertRaises(ValueError):
            self.service.dispatch("/api/generate", {**request, "repository": "/private"})
        with self.assertRaises(ValueError):
            self.service.dispatch("/api/generate", {**request, "priority": "urgent"})
        with self.assertRaises(ValueError):
            self.service.dispatch(
                "/api/show",
                self.envelope({"model": "model:latest"}, backend="coreml",
                              source="coreml", command="/tmp/bridge"))

    def test_provider_response_size_is_bounded(self):
        oversized = FakeResponse({"response": "x" * manager.MAX_RESPONSE_BYTES})
        with patch.object(manager, "OPENER", FakeOpener(oversized)), patch.object(
            manager.ollama_scheduler, "request_slot", side_effect=self.admitted
        ):
            result = self.service.dispatch(
                "/api/generate",
                self.envelope({"model": "model:latest", "prompt": "test"}))
        self.assertEqual(result["ok"], False)
        self.assertEqual(result["error"], "invalid")


if __name__ == "__main__":
    unittest.main()
