"""Keep shared-inference migration and recovery guidance accurate and linked."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
GUIDE = ROOT / "docs" / "shared-inference-migration.md"
INDEX = ROOT / "docs" / "index.md"
TROUBLESHOOTING = ROOT / "docs" / "troubleshooting.md"


class InferenceMigrationDocsTests(unittest.TestCase):
    def test_guide_is_linked_from_the_documentation_index(self):
        index = INDEX.read_text(encoding="utf-8")
        self.assertIn(
            "[Shared inference migration and recovery](shared-inference-migration.md)",
            index,
        )

    def test_troubleshooting_points_to_the_detailed_runbook(self):
        content = TROUBLESHOOTING.read_text(encoding="utf-8")
        self.assertIn(
            "[Shared inference migration and recovery](shared-inference-migration.md)",
            content,
        )
        for symptom in (
            "Local inference manager unavailable",
            "Inference queued or queue full",
            "Ollama cloud status rejected",
            "Interrupted or uncertain inference result",
        ):
            self.assertIn(symptom, content)

    def test_guide_covers_supported_migration_boundaries(self):
        content = " ".join(GUIDE.read_text(encoding="utf-8").lower().split())
        required = (
            "pre-migration source inventory",
            "inference.request",
            "inference.residency",
            "/api/tags",
            "/api/show",
            "/api/generate",
            "/api/embed",
            "/api/chat",
            "withollamalease",
            "request_manager",
            "artifact digest",
            "cloud-disabled",
            "source-policy regression",
            "dedicated ollama launchagent",
        )
        for phrase in required:
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, content)

    def test_recovery_preserves_no_replay_and_non_destructive_rules(self):
        content = " ".join(GUIDE.read_text(encoding="utf-8").lower().split())
        required = (
            "bounded backoff",
            "restart manager",
            "explicit connection refusal",
            "only the read-only /api/tags inventory request is retried",
            "timeouts, connection resets, http errors",
            "not replayed",
            "do not remove them manually",
            "do not start a second ollama serve process",
            "unknown, not empty",
            "preserve the launchagent",
        )
        for phrase in required:
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, content)

    def test_all_relative_markdown_links_resolve(self):
        content = GUIDE.read_text(encoding="utf-8")
        for match in re.finditer(r"\[[^\]]+\]\(([^)]+)\)", content):
            target = match.group(1).split()[0]
            if target.startswith(("https://", "http://", "mailto:", "#")):
                continue
            relative_path = target.split("#", 1)[0]
            if not relative_path:
                continue
            resolved = (GUIDE.parent / relative_path).resolve()
            with self.subTest(target=target):
                self.assertTrue(resolved.is_file(), f"Broken documentation link: {target}")


if __name__ == "__main__":
    unittest.main()
