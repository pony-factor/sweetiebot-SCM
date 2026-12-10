"""Model artifact identity regressions; no model downloads or server needed."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("inference_model_aliases", ROOT / "scripts/inference-model-aliases.py")
aliases = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(aliases)

A = "a" * 64
B = "b" * 64


def artifact(model, rows, backend="ollama"):
    return aliases.resolve_model_artifact(backend, model, {"models": rows})


class ModelAliasTests(unittest.TestCase):
    def test_identical_manifest_aliases(self):
        rows = [{"name": "primary:latest", "model": "primary", "digest": A},
                {"name": "team/copy:7b", "digest": "sha256:" + A.upper()}]
        self.assertEqual(artifact("primary", rows), ("ollama", "sha256:" + A))
        self.assertEqual(artifact("primary:latest", rows), artifact("team/copy:7b", rows))

    def test_different_artifacts_and_backends(self):
        rows = [{"name": "same:7b", "digest": A, "size": 123},
                {"name": "same:3b", "digest": B, "size": 123}]
        self.assertNotEqual(artifact("same:7b", rows), artifact("same:3b", rows))
        self.assertIsNone(artifact("same:7b", rows, "coreml"))
        self.assertIsNone(artifact("same:7b", rows, "auto"))

    def test_unknown_and_remote_artifacts(self):
        rows = [{"name": "missing:latest"}, {"name": "short:latest", "digest": A[:12]},
                {"name": "remote:latest", "digest": A, "remote_host": "example.invalid"},
                {"name": "cloud:cloud", "digest": A},
                {"name": "remote-model:latest", "digest": A, "remote_model": "remote"}]
        for name in ("missing", "short", "remote", "cloud:cloud", "remote-model", "unknown"):
            with self.subTest(name=name):
                self.assertIsNone(artifact(name, rows))
        self.assertIsNone(aliases.resolve_model_artifact("ollama", "missing", {}))

    def test_ambiguous_metadata_is_not_rehabilitated(self):
        good = {"name": "alias", "digest": A}
        for conflicting in ({"name": "alias:latest", "digest": B}, {"name": "alias"},
                            {"name": "alias", "model": "different", "digest": A},
                            {"name": "alias", "digest": A, "remote_model": "remote"}):
            for rows in ([good, conflicting, good], [conflicting, good, good]):
                with self.subTest(rows=rows):
                    self.assertIsNone(artifact("alias", rows))
        self.assertEqual(artifact("alias", [good, good]), ("ollama", "sha256:" + A))

    def test_tag_retargeting_and_deletion(self):
        rows = [{"name": "primary", "digest": A}, {"name": "copy", "digest": A}]
        self.assertEqual(artifact("primary", rows), artifact("copy", rows))
        rows[1]["digest"] = B
        self.assertNotEqual(artifact("primary", rows), artifact("copy", rows))
        rows.pop()
        self.assertIsNone(artifact("copy", rows))


if __name__ == "__main__":
    unittest.main()
