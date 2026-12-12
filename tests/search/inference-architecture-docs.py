"""Keep the shared inference architecture guide discoverable and internally linked."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
DOC = ROOT / "docs/shared-inference-architecture.md"
INDEX = ROOT / "docs/index.md"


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

    def test_guide_links_to_existing_local_sources(self):
        content = DOC.read_text(encoding="utf-8")
        links = re.findall(r"\[[^\]]+\]\(([^)]+)\)", content)
        for target in links:
            if target.startswith(("https://", "http://", "mailto:")):
                continue
            relative = target.split("#", 1)[0]
            if not relative:
                continue
            resolved = (DOC.parent / relative).resolve()
            with self.subTest(target=target):
                self.assertTrue(resolved.is_file(), f"Missing documentation target: {target}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
