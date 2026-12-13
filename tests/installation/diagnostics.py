
import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

import sweetiebot_diagnostics as diagnostics


class DiagnosticsTests(unittest.TestCase):
    def test_writes_structured_private_log_with_only_allowlisted_fields(self):
        with tempfile.TemporaryDirectory() as temp:
            location = Path(temp) / "nested" / "sweetiebot.log"
            with patch.dict(os.environ, {"SWEETIEBOT_LOG_FILE": str(location)}):
                self.assertTrue(diagnostics.log_event(
                    "commit_title", "output_rejected", model="local",
                    attempt=1, attempts=3, reason="filename_only", outcome="retry",
                    title="PRIVATE GENERATED TITLE", explanation="PRIVATE EXPLANATION",
                    prompt="PRIVATE PROMPT", response="PRIVATE RESPONSE",
                    raw_response="PRIVATE RAW RESPONSE", source_code="PRIVATE SOURCE CODE",
                    credentials="PRIVATE CREDENTIALS", api_key="PRIVATE API KEY",
                    authorization="PRIVATE AUTHORIZATION", password="PRIVATE PASSWORD",
                    diff="PRIVATE DIFF", description="PRIVATE BODY", error="secret",
                ))
            row = json.loads(location.read_text(encoding="utf-8").strip())
            self.assertEqual(row["component"], "commit_title")
            self.assertEqual(row["reason"], "filename_only")
            self.assertEqual(row["attempt"], 1)
            self.assertIn("timestamp", row)
            self.assertNotIn("title", row)
            self.assertNotIn("explanation", row)
            self.assertNotIn("PRIVATE", location.read_text(encoding="utf-8"))
            self.assertEqual(stat.S_IMODE(location.stat().st_mode), 0o600)

    def test_generated_content_requires_explicit_opt_in(self):
        with tempfile.TemporaryDirectory() as temp:
            location = Path(temp) / "sweetiebot.log"
            with patch.dict(os.environ, {"SWEETIEBOT_LOG_FILE": str(location)}):
                self.assertTrue(diagnostics.log_event(
                    "commit_title", "generation_completed",
                    include_generated_content=True,
                    title="🔧 Improve parser validation",
                    explanation="A short validated explanation.",
                    prompt="PRIVATE PROMPT", response="PRIVATE RESPONSE",
                    source_code="PRIVATE SOURCE", credentials="PRIVATE CREDENTIAL",
                ))
            row = json.loads(location.read_text(encoding="utf-8").strip())
            self.assertEqual(row["title"], "🔧 Improve parser validation")
            self.assertEqual(row["explanation"], "A short validated explanation.")
            for secret in ("PRIVATE PROMPT", "PRIVATE RESPONSE", "PRIVATE SOURCE", "PRIVATE CREDENTIAL"):
                self.assertNotIn(secret, location.read_text(encoding="utf-8"))

    def test_rejects_unrecognized_reason_text(self):
        with tempfile.TemporaryDirectory() as temp:
            location = Path(temp) / "sweetiebot.log"
            with patch.dict(os.environ, {"SWEETIEBOT_LOG_FILE": str(location)}):
                self.assertTrue(diagnostics.log_event(
                    "commit_title", "request_failed", reason="PRIVATE API TOKEN"))
            row = json.loads(location.read_text(encoding="utf-8").strip())
            self.assertNotIn("reason", row)

    def test_correlates_events_to_checkout_and_durable_job_without_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            checkout = root / "flawless-GPT"
            nested = checkout / "src" / "core"
            nested.mkdir(parents=True)
            (checkout / ".git").write_text("gitdir: /private/worktree/metadata\\n")
            logfile = root / "events.log"
            with patch.dict(os.environ, {
                "SWEETIEBOT_LOG_FILE": str(logfile),
                "SWEETIEBOT_BACKGROUND_JOB": "7Aq9rE3Dp6P",
            }), patch.object(diagnostics.Path, "cwd", return_value=nested):
                self.assertTrue(diagnostics.log_event(
                    "commit_title", "generation_completed", title="🖌️ Finish title",
                    prompt="PRIVATE PROMPT", diff="PRIVATE DIFF", description="PRIVATE BODY",
                    commit_sha="a" * 40))
            event = json.loads(logfile.read_text())
            self.assertEqual(event["repository"], "flawless-GPT")
            self.assertEqual(event["job_id"], "7Aq9rE3Dp6P")
            self.assertEqual(event["commit_sha"], "a" * 40)
            self.assertNotIn("title", event)
            self.assertNotIn(str(root), logfile.read_text())
            self.assertNotIn("PRIVATE", logfile.read_text())

    def test_invalid_job_ids_and_non_repositories_are_not_logged(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            logfile = root / "events.log"
            with patch.dict(os.environ, {
                "SWEETIEBOT_LOG_FILE": str(logfile),
                "SWEETIEBOT_BACKGROUND_JOB": "../../private/job.json",
            }), patch.object(diagnostics.Path, "cwd", return_value=root):
                self.assertTrue(diagnostics.log_event(
                    "commit_title", "request_failed", repository="../private",
                    job_id="../../other-job", commit_sha="not-a-real-git-hash"))
            event = json.loads(logfile.read_text())
            self.assertNotIn("repository", event)
            self.assertNotIn("job_id", event)
            self.assertNotIn("commit_sha", event)

    def test_rotates_and_bounds_log_size(self):
        with tempfile.TemporaryDirectory() as temp:
            location = Path(temp) / "sweetiebot.log"
            with patch.dict(os.environ, {"SWEETIEBOT_LOG_FILE": str(location)}), patch.object(
                diagnostics, "MAX_LOG_BYTES", 500
            ):
                for index in range(20):
                    self.assertTrue(diagnostics.log_event(
                        "commit_title", "output_rejected", model="local",
                        attempt=index, reason="invalid_message",
                    ))
            self.assertTrue(location.with_name("sweetiebot.log.1").exists())
            self.assertLessEqual(location.stat().st_size, 500)
            self.assertFalse(location.with_name("sweetiebot.log.4").exists())

    def test_bad_log_path_does_not_fail_generation(self):
        with tempfile.TemporaryDirectory() as temp:
            blocking_file = Path(temp) / "file"
            blocking_file.write_text("original")
            with patch.dict(os.environ, {
                "SWEETIEBOT_LOG_FILE": str(blocking_file / "cannot-create.log")
            }):
                self.assertFalse(diagnostics.log_event("commit_title", "failed"))
            self.assertEqual(blocking_file.read_text(), "original")

    def test_rejects_symlinked_log(self):
        with tempfile.TemporaryDirectory() as temp:
            destination = Path(temp) / "private"
            destination.write_text("unchanged")
            log = Path(temp) / "sweetiebot.log"
            log.symlink_to(destination)
            with patch.dict(os.environ, {"SWEETIEBOT_LOG_FILE": str(log)}):
                self.assertFalse(diagnostics.log_event("commit_title", "failed"))
            self.assertEqual(destination.read_text(), "unchanged")


if __name__ == "__main__":
    unittest.main()
