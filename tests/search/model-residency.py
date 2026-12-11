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
