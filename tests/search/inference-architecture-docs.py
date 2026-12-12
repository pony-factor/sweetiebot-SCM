"""Keep the shared inference guides discoverable and internally linked."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
DOC = ROOT / "docs/shared-inference-architecture.md"
INDEX = ROOT / "docs/index.md"
IDENTITY = ROOT / "docs/inference-runner-identity.md"
RESIDENCY = ROOT / "docs/model-residency.md"


class SharedInferenceArchitectureDocsTests(unittest.TestCase):
    def test_guide_is_linked_from_the_documentation_index(self):
        index = INDEX.read_text(encoding="utf-8")
        self.assertIn("[Shared inference architecture](shared-inference-architecture.md)", index)

    def test_guide_covers_the_current_architecture_and_lifecycle(self):
        content = " ".join(DOC.read_text(encoding="utf-8").lower().split())
        required = (
            "account-wide scheduler",
            "manager ipc",
            "workspace search",
            "inference.request",
            "inference_queued",
            "inference_admitted",
            "inference_finished",
            "trusted launch root",
            "ollama_no_cloud=1",
            "core ml",
            "model residency",
            "not an operating-system network sandbox",
        )
        for phrase in required:
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, content)

    def test_model_compatibility_and_runner_sharing_requirements_are_documented(self):
        identity = " ".join(IDENTITY.read_text(encoding="utf-8").lower().split())
        architecture = " ".join(DOC.read_text(encoding="utf-8").lower().split())
        residency = " ".join(RESIDENCY.read_text(encoding="utf-8").lower().split())
        for phrase in (
            "complete manifest sha-256 digest",
            "missing, malformed, remote, or conflicting metadata",
            "backend instance",
            "effective runner configuration",
            "sampling settings",
            "not digest-aware",
            "does not prove that a runner is currently resident",
        ):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, identity)
        for phrase in (
            "model compatibility and runner sharing",
            "scheduling affinity hint",
            "does not establish alias compatibility",
            "separate trusted launch roots",
            "process-local workers",
        ):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, architecture)
        self.assertIn("separate launch roots", residency)
        self.assertIn("serializes core ml inference", residency)
        self.assertIn("does not merge those process-local workers", residency)

    def test_documentation_guides_link_to_existing_local_sources(self):
        for document in (DOC, IDENTITY, RESIDENCY):
            content = document.read_text(encoding="utf-8")
            links = re.findall(r"\[[^\]]+\]\(([^)]+)\)", content)
            for target in links:
                if target.startswith(("https://", "http://", "mailto:")):
                    continue
                relative = target.split("#", 1)[0]
                if not relative:
                    continue
                resolved = (document.parent / relative).resolve()
                with self.subTest(document=document.name, target=target):
                    self.assertTrue(
                        resolved.is_file(),
                        f"Missing documentation target: {target}",
                    )


if __name__ == "__main__":
    unittest.main(verbosity=2)
