"""Test the shared manager's model residency observations without model weights."""
import importlib.util
import re
import sys
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("model_residency", ROOT / "scripts/models/residency.py")
residency = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = residency
SPEC.loader.exec_module(residency)


class ResidencyTests(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.registry = residency.ModelResidencyRegistry(clock=lambda: self.now)

    def refresh(self, *models):
        self.registry.refresh_ollama(lambda: {"models": list(models)})

    def test_inventory_replaces_and_preserves_backend_and_context(self):
        self.assertEqual(self.registry.snapshot(), (False, ()))
        self.refresh({"name": "qwen:latest", "digest": "abc", "context_length": 4096,
                      "size": 100, "size_vram": 75},
                     {"name": "qwen:latest", "digest": "abc", "context_length": 8192})
        self.registry.coreml_loaded("worker-1", "qwen:latest", lambda: True)
        known, models = self.registry.snapshot()
        self.assertTrue(known)
        self.assertEqual(len(models), 3)
        self.assertEqual(models[0].size_vram, 75)
        self.assertEqual(models[1].context_length, 8192)
        self.assertEqual(models[2].backend, "coreml")
        self.refresh()
        self.assertEqual(self.registry.snapshot(), (True, (models[2],)))

    def test_expiry_and_failed_refresh_are_unknown(self):
        self.refresh({"name": "embed:latest"})
        self.now = 11
        self.assertEqual(self.registry.snapshot(), (False, ()))
        self.refresh({"name": "embed:latest"})
        with self.assertRaises(ValueError):
            self.refresh({"name": "valid"}, {"name": "broken", "size": True})
        self.assertEqual(self.registry.snapshot(), (False, ()))
        self.refresh({"name": "embed:latest"})
        def offline():
            raise OSError("unavailable")
        with self.assertRaises(OSError):
            self.registry.refresh_ollama(offline)
        self.assertEqual(self.registry.snapshot(), (False, ()))

    def test_worker_death_and_exit_remove_only_its_models(self):
        alive = [True]
        self.registry.coreml_loaded("a", "one", lambda: alive[0])
        self.registry.coreml_loaded("a", "two", lambda: alive[0])
        self.registry.coreml_loaded("b", "one", lambda: True)
        self.assertEqual(len(self.registry.snapshot()[1]), 3)
        alive[0] = False
        self.assertEqual([m.runner for m in self.registry.snapshot()[1]], ["b"])
        self.registry.coreml_exited("b")
        self.assertEqual(self.registry.snapshot(), (False, ()))

    def test_estimates_installed_weights_by_exact_tag_and_digest(self):
        digest = "a" * 64
        other = "b" * 64
        inventory = {"models": [
            {"name": "model:small", "digest": digest, "size": 3 * 1024**3},
            {"name": "alias:latest", "digest": digest, "size": 3 * 1024**3},
            {"name": "model:large", "digest": other, "size": 20 * 1024**3},
        ]}
        estimate = residency.estimate_ollama_weight_bytes
        self.assertEqual(estimate(inventory, "model:small"), 3 * 1024**3)
        self.assertEqual(estimate(inventory, "model:large"), 20 * 1024**3)
        self.assertEqual(estimate(inventory, "model:large", digest="sha256:" + digest.upper()),
                         3 * 1024**3)
        self.assertIsNone(estimate(inventory, "model"))
        self.assertIsNone(estimate(inventory, "model:small", digest="c" * 64))

    def test_unknown_invalid_and_remote_weight_metadata(self):
        digest = "a" * 64
        estimate = residency.estimate_ollama_weight_bytes
        entry = {"name": "model:latest", "digest": digest, "size": 100}
        for size in (None, 0, -1, True, 1.5, "100", 2**53):
            with self.subTest(size=size):
                self.assertIsNone(estimate({"models": [{**entry, "size": size}]}, "model:latest"))
        for key in ("remote_host", "remote_model"):
            self.assertIsNone(estimate({"models": [{**entry, key: "remote"}]}, "model:latest"))
        for payload in (None, {}, {"models": {}}, {"models": [None]}):
            self.assertIsNone(estimate(payload, "model:latest"))
        self.assertIsNone(estimate({"models": [entry, {**entry, "size": 200}]}, "model:latest"))
        self.assertIsNone(estimate({"models": [entry, {**entry, "digest": "b" * 64}]}, "model:latest"))

    def test_resident_weights_exclude_context_allocations_and_installed_only_models(self):
        digest = "a" * 64
        inventory = {"models": [
            {"name": "model:latest", "digest": digest, "size": 100},
            {"name": "unused:latest", "digest": "b" * 64, "size": 900},
        ]}
        self.assertIsNone(self.registry.resident_weight_bytes(inventory))
        self.refresh({"name": "model:latest", "digest": digest, "size": 500,
                      "size_vram": 300, "context_length": 4096},
                     {"name": "model:latest", "digest": digest, "size": 800,
                      "size_vram": 600, "context_length": 8192})
        self.assertEqual(self.registry.resident_weight_bytes(inventory), 200)
        self.now = 11
        self.assertIsNone(self.registry.resident_weight_bytes(inventory))
        self.refresh()
        self.assertEqual(self.registry.resident_weight_bytes(inventory), 0)

    def test_missing_resident_digest_and_coreml_are_unknown(self):
        inventory = {"models": [{"name": "model:latest", "digest": "a" * 64, "size": 100}]}
        self.refresh({"name": "model:latest"})
        self.assertIsNone(self.registry.resident_weight_bytes(inventory))
        self.refresh({"name": "model:latest", "digest": "b" * 64})
        self.assertIsNone(self.registry.resident_weight_bytes(inventory))
        self.refresh()
        self.registry.coreml_loaded("worker", "model", lambda: True)
        self.assertIsNone(self.registry.resident_weight_bytes(inventory))

    def test_old_poll_cannot_overwrite_newer_inventory(self):
        started, release = threading.Event(), threading.Event()
        def slow():
            started.set()
            if not release.wait(2):
                raise TimeoutError()
            return {"models": [{"name": "old"}]}
        thread = threading.Thread(target=self.registry.refresh_ollama, args=(slow,))
        thread.start()
        try:
            self.assertTrue(started.wait(2))
            self.refresh({"name": "new"})
        finally:
            release.set()
            thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertEqual([m.model for m in self.registry.snapshot()[1]], ["new"])


class StartupPrewarmTests(unittest.TestCase):
    def setUp(self):
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        spec = importlib.util.spec_from_file_location("prewarm_scheduler", ROOT / "scripts/ollama/scheduler.py")
        self.scheduler = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.scheduler)
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.digest = "a" * 64
        self.running = []
        self.installed = [{"name": "model:latest", "digest": self.digest, "size": 1024**3}]
        self.requests = []

        def request(endpoint, payload=None):
            self.requests.append((endpoint, payload))
            if endpoint == "/api/tags":
                return {"models": self.installed}
            self.running.append({"name": payload["model"], "digest": self.digest})
            return {"done": True}

        for key, value in {
            "prewarm_request": request,
            "probe_running_models": lambda: {"models": self.running},
            "available_memory_mib": lambda: 32768,
            "system_memory_reserve_mib": lambda: 4096,
            "probe_swap_activity": lambda: None,
        }.items():
            replacement = patch.object(self.scheduler, key, value)
            replacement.start()
            self.addCleanup(replacement.stop)

    def warm(self, *models):
        return self.scheduler.prewarm_models(models, self.directory)

    def test_disabled_invalid_and_duplicate_tags(self):
        self.assertEqual(self.warm(), [])
        self.assertEqual(self.warm("model", "model:cloud", "--bad"), [])
        self.assertEqual(self.requests, [])
        self.assertEqual(self.warm("model:latest", "model:latest"), ["model:latest"])
        self.assertEqual(self.requests, [
            ("/api/tags", None),
            ("/api/generate", {"model": "model:latest", "stream": False,
                               "options": {"num_ctx": 4096}, "keep_alive": self.scheduler.MODEL_KEEP_ALIVE}),
        ])
        self.assertEqual(self.warm("model:latest"), [])
        self.assertEqual(len(self.requests), 2)
        events = self.scheduler.read_inference_diagnostics(self.directory)
        self.assertEqual([(e["event"], e["model_count"]) for e in events],
                         [("model_prewarmed", 1)])
        self.assertNotIn("model:latest", (self.directory / "inference.jsonl").read_text())
        self.assertNotIn(self.digest, (self.directory / "inference.jsonl").read_text())

    def test_memory_unknown_or_low_never_loads(self):
        from unittest.mock import patch
        for available in (None, 4096):
            with patch.object(self.scheduler, "available_memory_mib", return_value=available):
                self.assertEqual(self.warm("model:latest"), [])
        self.assertTrue(all(endpoint == "/api/tags" for endpoint, _ in self.requests))

    def test_missing_remote_and_busy_never_load(self):
        import os
        self.installed[0]["remote_host"] = "remote"
        self.assertEqual(self.warm("missing:latest", "model:latest"), [])
        self.assertTrue(all(endpoint == "/api/tags" for endpoint, _ in self.requests))
        self.requests.clear()
        fd = self.scheduler.open_lock(self.directory / "active.lock")
        try:
            self.assertTrue(self.scheduler.try_lock(fd))
            self.assertEqual(self.warm("model:latest"), [])
        finally:
            os.close(fd)
        ticket = self.directory / ("ticket-0-1-" + "a" * 32)
        ticket.touch()
        self.assertEqual(self.warm("model:latest"), [])
        self.assertEqual(self.requests, [])

    def test_unknown_running_inventory_and_load_error_are_nonfatal(self):
        from unittest.mock import patch
        with patch.object(self.scheduler, "probe_running_models", side_effect=OSError):
            self.assertEqual(self.warm("model:latest"), [])
        self.assertEqual(self.requests, [])
        with patch.object(self.scheduler, "prewarm_request", side_effect=OSError):
            self.assertEqual(self.warm("model:latest"), [])
        self.assertEqual(self.warm("model:latest"), ["model:latest"])


    def test_unload_idle_exact_tag_and_confirm_inventory(self):
        from unittest.mock import patch
        self.running.append({"name": "model:latest", "digest": self.digest})

        def unload(endpoint, payload=None):
            self.requests.append((endpoint, payload))
            if endpoint == "/api/tags":
                return {"models": self.installed}
            self.running.clear()
            return {"done": True}

        with patch.object(self.scheduler, "prewarm_request", side_effect=unload):
            self.assertEqual(self.scheduler.unload_idle_model("model:latest", self.directory), "unloaded")
            self.assertEqual(self.scheduler.unload_idle_model("model:latest", self.directory), "not-resident")
        self.assertEqual(self.requests, [
            ("/api/tags", None),
            ("/api/generate", {"model": "model:latest", "stream": False, "keep_alive": 0}),
        ])
        events = self.scheduler.read_inference_diagnostics(self.directory)
        self.assertEqual([(e["event"], e["model_count"]) for e in events],
                         [("model_unloaded", 1)])
        self.assertNotIn("model:latest", (self.directory / "inference.jsonl").read_text())

    def test_unload_refuses_busy_invalid_unknown_and_alias(self):
        import os
        from unittest.mock import patch
        unload = lambda name: self.scheduler.unload_idle_model(name, self.directory)
        self.assertEqual(unload("model"), "invalid")
        self.assertEqual(unload("model:cloud"), "invalid")
        self.running.append({"name": "model:latest", "digest": self.digest})
        fd = self.scheduler.open_lock(self.directory / "active.lock")
        try:
            self.assertTrue(self.scheduler.try_lock(fd, shared=True))
            self.assertEqual(unload("model:latest"), "busy")
        finally:
            os.close(fd)
        ticket = self.directory / ("ticket-0-1-" + "a" * 32)
        ticket.touch()
        self.assertEqual(unload("model:latest"), "busy")
        ticket.unlink()
        with patch.object(self.scheduler, "probe_running_models", side_effect=OSError):
            self.assertEqual(unload("model:latest"), "unknown")
        self.running.append({"name": "alias:latest", "digest": self.digest})
        self.assertEqual(unload("model:latest"), "ambiguous")
        self.assertEqual(self.requests, [])

    def test_unload_does_not_claim_success_when_still_resident(self):
        self.running.append({"name": "model:latest", "digest": self.digest})
        self.assertEqual(self.scheduler.unload_idle_model("model:latest", self.directory), "unverified")
        self.assertTrue(self.running)
        self.assertFalse(any(e["event"] == "model_unloaded" for e in
                             self.scheduler.read_inference_diagnostics(self.directory)))


class ResidencyDocumentationTests(unittest.TestCase):
    def test_admission_budget_matches_scheduler_defaults_and_contract(self):
        documentation = (ROOT / "docs/inference/model-residency.md").read_text(encoding="utf-8")
        normalized = " ".join(documentation.split())
        scheduler = (ROOT / "scripts/ollama/scheduler.py").read_text(encoding="utf-8")

        for name in ("BASE_RESERVATION_MIB", "HEADROOM_MIB"):
            match = re.search(rf"^{name} = ([0-9]+)$", scheduler, re.MULTILINE)
            self.assertIsNotNone(match, f"Missing scheduler constant: {name}")
            self.assertIn(f"{int(match.group(1)):,} MiB", documentation)

        for name in ("MAX_ACTIVE", "INTERACTIVE_RESERVED_SLOTS"):
            match = re.search(rf"^{name} = ([0-9]+)$", scheduler, re.MULTILINE)
            self.assertIsNotNone(match, f"Missing scheduler constant: {name}")
            self.assertIn(f"`{name} = {match.group(1)}`", documentation)

        self.assertIn("BASE_RESERVATION_MIB + max(context, input_bytes(payload))", scheduler)
        self.assertIn("BASE_RESERVATION_MIB + max(num_ctx, input_bytes)", documentation)
        for phrase in (
            "memory_pressure -Q",
            "sweetiebot.ai-system-memory-reserve-mib",
            "exclusive compatibility lane",
            "Ollama's ability to evict idle models",
            "capacity-shortfall",
            "reserve-pressure",
            "within-budget",
            "unknown",
        ):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, normalized)

    def test_residency_policy_is_discoverable_and_documented(self):
        documentation = (ROOT / "docs/inference/model-residency.md").read_text(encoding="utf-8").lower()
        index = (ROOT / "docs/index.md").read_text(encoding="utf-8").lower()
        self.assertIn("[model residency and memory budgeting](inference/model-residency.md)", index)
        for phrase in (
            "ten seconds",
            "30-minute default",
            "model-residency-preferences.json",
            "indefinite retention",
            "optional startup prewarming",
            "manual idle-model unloading",
            "core ml",
        ):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, documentation)


if __name__ == "__main__":
    unittest.main()
