"""Test the shared manager's model residency observations without model weights."""
import importlib.util
from pathlib import Path
import sys
import threading
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("model_residency", ROOT / "scripts/model-residency.py")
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


if __name__ == "__main__":
    unittest.main()
