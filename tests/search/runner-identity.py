"""Regression tests for resolved local inference runner compatibility."""

import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("runner_identity", ROOT / "scripts/inference/runner-identity.py")
identity = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(identity)


class RunnerIdentityTests(unittest.TestCase):
    def test_equivalent_configuration_and_digest_share_key(self):
        first = identity.runner_identity("ollama", "A" * 64, {
            "num_ctx": 4096, "device": {"index": 0, "type": "gpu"},
        })
        second = identity.runner_identity("ollama", "sha256:" + "a" * 64, {
            "device": {"type": "gpu", "index": 0}, "num_ctx": 4096,
        })
        self.assertEqual(first, second)
        self.assertEqual({first: "resident"}[second], "resident")

    def test_each_identity_dimension_must_match(self):
        digest = "a" * 64
        config = {"num_ctx": 4096, "instance": "local"}
        first = identity.runner_identity("ollama", digest, config)
        for backend, model, settings in (
            ("coreml", digest, config),
            ("ollama", "b" * 64, config),
            ("ollama", digest, {**config, "num_ctx": 8192}),
            ("ollama", digest, {**config, "instance": "other"}),
        ):
            with self.subTest(backend=backend, digest=model, settings=settings):
                self.assertNotEqual(first, identity.runner_identity(backend, model, settings))

    def test_configuration_is_immutable_and_type_sensitive(self):
        config = {"devices": [0, 1], "mmap": True}
        original = identity.runner_identity("ollama", "a" * 64, config)
        config["devices"].reverse()
        self.assertNotEqual(original, identity.runner_identity("ollama", "a" * 64, config))
        self.assertNotEqual(original, identity.runner_identity("ollama", "a" * 64, {
            "devices": [0, 1], "mmap": 1,
        }))
        self.assertEqual(original, identity.runner_identity("ollama", "a" * 64, {
            "devices": [0, 1], "mmap": True,
        }))

    def test_unresolved_identity_rejected(self):
        for backend in ("auto", "unknown", None, []):
            with self.subTest(backend=backend), self.assertRaises(ValueError):
                identity.runner_identity(backend, "a" * 64, {})
        for digest in (None, "", "qwen:latest", "a" * 63, "g" * 64, "a" * 64 + "\n"):
            with self.subTest(digest=digest), self.assertRaises(ValueError):
                identity.runner_identity("ollama", digest, {})
        for config in (None, [], {1: "device"}, {"num_ctx": float("nan")}, {"device": (0, 1)}):
            with self.subTest(config=config), self.assertRaises(ValueError):
                identity.runner_identity("ollama", "a" * 64, config)


if __name__ == "__main__":
    unittest.main()
