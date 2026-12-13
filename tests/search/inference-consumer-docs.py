"""Keep the inference-consumer guide aligned with the live manager contract."""
from pathlib import Path
import json
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
DOC = ROOT / "docs/adding-inference-consumers.md"
INDEX = ROOT / "docs/index.md"
SCHEMA = ROOT / "docs/inference-request-schema.md"


class InferenceConsumerGuideTests(unittest.TestCase):
    def test_guide_is_discoverable_from_index_and_schema_reference(self):
        index = INDEX.read_text(encoding="utf-8")
        schema = SCHEMA.read_text(encoding="utf-8")
        self.assertIn("[Adding inference consumers](adding-inference-consumers.md)", index)
        self.assertIn("[Adding inference consumers](adding-inference-consumers.md)", schema)

    def test_guide_describes_the_live_manager_boundary(self):
        content = " ".join(DOC.read_text(encoding="utf-8").lower().split())
        required = (
            "inference.request",
            "inference.residency",
            "/api/tags",
            "/api/show",
            "/api/generate",
            "/api/chat",
            "/api/embed",
            "stream to be false",
            "request_manager()",
            "manager-<pid>-<hash>.sock",
            "manager.sock",
            "socket-path handoff",
            "uncertain",
            "existing compatibility boundary",
            "4 mib",
            "128 kib",
            "262,144-token",
            "32,768-token",
        )
        for phrase in required:
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, content)

    def test_documented_limits_and_client_paths_match_source(self):
        manager = (ROOT / "scripts/inference-manager.py").read_text(encoding="utf-8")
        python_ipc = (ROOT / "scripts/inference-ipc.py").read_text(encoding="utf-8")
        javascript_ipc = (ROOT / "extension/search/inference-ipc.js").read_text(encoding="utf-8")
        self.assertIn(
            'ALLOWED_ENDPOINTS = frozenset({"/api/tags", "/api/show", "/api/generate", "/api/chat"})',
            manager,
        )
        self.assertIn('body.get("stream") is not False', manager)
        self.assertIn(
            "INFERENCE_OPERATIONS = frozenset(('inference.request', 'inference.residency'))",
            python_ipc,
        )
        self.assertIn("f'manager{suffix}.sock'", python_ipc)
        self.assertIn("new Set(['inference.request'])", javascript_ipc)
        self.assertIn(
            "return `/tmp/sweetiebot-inference-${process.getuid()}/manager.sock`;",
            javascript_ipc,
        )

    def test_test_is_registered_in_required_commit_group(self):
        groups = json.loads(
            (ROOT / "scripts/ci/ci-test-groups.json").read_text(encoding="utf-8")
        )
        self.assertIn("search/inference-consumer-docs.py", groups["groups"]["commit"]["tests"])

    def test_guide_links_to_existing_repository_files(self):
        content = DOC.read_text(encoding="utf-8")
        links = re.findall(r"(?<!)\[[^\]]*\]\(([^)]+)\)", content)
        for target in links:
            if target.startswith(("https://", "http://", "mailto:")):
                continue
            relative = target.split("#", 1)[0]
            if relative:
                resolved = (DOC.parent / relative).resolve()
                with self.subTest(target=target):
                    self.assertTrue(resolved.is_file(), f"Missing documentation target: {target}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
