"""Runner identity must not depend on inference-request contents."""

import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location(
    "inference_runner_identity", Path(__file__).resolve().parents[2] /
    "scripts" / "inference" / "request-runner-identity.py")
identity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(identity)


class RunnerIdentityTests(unittest.TestCase):
    def key(self, payload, backend="ollama", digest="sha256:" + "a" * 64, config=None):
        return identity.runner_identity(backend, digest,
                                        {"num_ctx": 4096} if config is None else config,
                                        payload)

    def test_request_content_sampling_and_response_format_are_excluded(self):
        baseline = self.key({"model": "alias-a", "prompt": "first"})
        payload = {
            "model": "alias-b", "prompt": "second", "system": "instructions",
            "messages": [{"role": "user", "content": "different", "images": ["image"]}],
            "input": ["embedding text"], "format": {"type": "object"},
            "stream": True, "keep_alive": 0, "tools": [{"type": "function"}],
            "options": {"num_ctx": 4096, "temperature": 0.8, "top_p": 0.5,
                        "top_k": 10, "seed": 42, "num_predict": 512,
                        "repeat_penalty": 1.1, "stop": ["stop"]},
        }
        self.assertEqual(baseline, self.key(payload))
        self.assertNotIn("second", repr(baseline))
        self.assertEqual(identity.request_runner_options("ollama", payload), {"num_ctx": 4096})
        self.assertEqual(payload["options"]["temperature"], 0.8)
        self.assertEqual(payload["format"], {"type": "object"})

    def test_load_options_backend_and_artifact_remain_distinct(self):
        baseline = self.key({})
        for field in identity.OLLAMA_RUNNER_OPTIONS:
            with self.subTest(field=field):
                self.assertNotEqual(baseline, self.key({"options": {field: 8192}}))
        self.assertNotEqual(baseline, self.key({}, digest="sha256:" + "b" * 64))
        self.assertNotEqual(baseline, self.key({}, backend="coreml"))
        self.assertNotEqual(baseline, self.key({}, config={"num_ctx": 8192}))
        self.assertEqual(self.key({}, config={"num_ctx": 4096, "num_gpu": 1}),
                         self.key({"options": {"num_gpu": 1, "num_ctx": 4096}}))

    def test_coreml_runtime_configuration_not_request_options(self):
        config = {"runtime": "bridge", "compute_units": "all"}
        key = self.key({}, backend="coreml", config=config)
        self.assertEqual(key, self.key({"prompt": "different", "format": "json",
                                        "options": {"num_predict": 64, "num_ctx": 2048}},
                                       backend="coreml", config=config))
        self.assertNotEqual(key, self.key({}, backend="coreml", config={**config, "runtime": "other"}))

    def test_key_matches_canonical_identity(self):
        digest = "A" * 64
        config = {"num_ctx": 4096}
        key = self.key({"options": {"temperature": 0.5}}, digest=digest, config=config)
        self.assertEqual(key, identity._IDENTITY.runner_identity("ollama", digest, config))
        self.assertEqual(key.model_digest, "sha256:" + "a" * 64)
        self.assertNotEqual(key, self.key({"options": {"num_ctx": 8192}}))
        with self.assertRaises(ValueError):
            self.key({}, digest="model:latest")

    def test_unresolved_backend_or_artifact_rejected(self):
        with self.assertRaises(ValueError):
            self.key({}, backend="auto")
        with self.assertRaises(ValueError):
            self.key({}, digest="")
        with self.assertRaises(TypeError):
            self.key({"options": []})


if __name__ == "__main__":
    unittest.main()
