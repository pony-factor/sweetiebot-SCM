"""Windows storage migration and path selection in disposable directories."""
import sys
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import importaliases
importaliases.install()
import platform_paths
import windows_storage


class WindowsStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / "home"
        self.app = Path(self.temp.name) / "redirected AppData" / "Sweetiebot"
        self.env = patch.dict(os.environ, {"LOCALAPPDATA": str(self.app.parent)}, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)

    def make(self, relative, data):
        path = self.home / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_paths_preserve_overrides(self):
        with patch.object(platform_paths.sys, "platform", "win32"), patch.object(Path, "home", return_value=self.home):
            self.assertEqual(platform_paths.sweetiebot_data(), self.app)
            self.assertEqual(platform_paths.commit_instructions_path(), self.app / "commit-instructions.md")
            self.assertEqual(platform_paths.runtime_log_path(), self.app / "Logs/sweetiebot.log")
            self.assertEqual(platform_paths.cache_directory(), self.app / "Cache")
            self.assertEqual(platform_paths.private_artwork_directory(), self.app / "private")
            with patch.dict(os.environ, {"SWEETIEBOT_LOG_FILE": str(self.home / "custom.log"),
                                         "SCM_TOOLKIT_COMMIT_INSTRUCTIONS": str(self.home / "custom.md")}):
                self.assertEqual(platform_paths.runtime_log_path(), self.home / "custom.log")
                self.assertEqual(platform_paths.commit_instructions_path(), self.home / "custom.md")

    def test_moves_known_state_and_all_logs_without_moving_locks_or_unknown_files(self):
        fixtures = {
            ".config/sweetiebot/commit-instructions.md": "commit-instructions.md",
            ".config/sweetiebot/branch-name-history.json": "branch-name-history.json",
            ".config/sweetiebot/local-squash-receipts/owner--repo-1.json": "local-squash-receipts/owner--repo-1.json",
            ".config/sweetiebot/pause-app-repair": "pause-app-repair",
            ".local/share/sweetiebot/private/codex-panel-artwork": "private/codex-panel-artwork",
            ".cache/sweetiebot/flawless-cannon/revision/example": "Cache/flawless-cannon/revision/example",
            "Library/Caches/Sweetiebot/last-merged-pr-prune": "Cache/last-merged-pr-prune",
            "Library/Logs/Sweetiebot/sweetiebot.log": "Logs/sweetiebot.log",
            "Library/Logs/Sweetiebot/sweetiebot.log.1": "Logs/sweetiebot.log.1",
            "Library/Logs/Sweetiebot/sweetiebot.log.3": "Logs/sweetiebot.log.3",
        }
        for i, source in enumerate(fixtures):
            self.make(source, str(i).encode())
        lock = self.make(".config/sweetiebot/branch-name-history.json.lock", b"")
        other = self.make(".config/sweetiebot/unrelated", b"untouched")
        plan = windows_storage.migration_plan(self.home, self.app)
        self.assertFalse(self.app.exists(), "Planning is read-only")
        windows_storage.migrate(plan)
        for i, (source, target) in enumerate(fixtures.items()):
            self.assertFalse((self.home / source).exists())
            self.assertEqual((self.app / target).read_bytes(), str(i).encode())
        self.assertTrue(lock.exists())
        self.assertEqual(other.read_bytes(), b"untouched")
        self.assertEqual(windows_storage.migration_plan(self.home, self.app), [])

    def test_preserves_current_logs_and_archives_old_rotation(self):
        old = self.make("Library/Logs/Sweetiebot/sweetiebot.log", b"old")
        self.make("Library/Logs/Sweetiebot/sweetiebot.log.1", b"older")
        current = self.app / "Logs/sweetiebot.log"
        current.parent.mkdir(parents=True)
        current.write_bytes(b"current")
        windows_storage.migrate(windows_storage.migration_plan(self.home, self.app))
        self.assertEqual(current.read_bytes(), b"current")
        self.assertEqual((self.app / "Logs/legacy/sweetiebot.log").read_bytes(), b"old")
        self.assertEqual((self.app / "Logs/legacy/sweetiebot.log.1").read_bytes(), b"older")
        self.assertFalse(old.exists())

    def test_conflicting_durable_state_stops_before_writing(self):
        old = self.make(".config/sweetiebot/branch-name-history.json", b"old")
        log = self.make("Library/Logs/Sweetiebot/sweetiebot.log", b"log")
        new = self.app / "branch-name-history.json"
        new.parent.mkdir(parents=True)
        new.write_bytes(b"new")
        with self.assertRaisesRegex(ValueError, "Conflicting Sweetiebot data"):
            windows_storage.migration_plan(self.home, self.app)
        self.assertEqual(old.read_bytes(), b"old")
        self.assertEqual(new.read_bytes(), b"new")
        self.assertTrue(log.exists())
        self.assertFalse((self.app / "Logs").exists())

    def test_explicit_paths_are_untouched(self):
        old = self.make(".config/sweetiebot/commit-instructions.md", b"custom")
        log = self.make("Library/Logs/Sweetiebot/sweetiebot.log", b"custom")
        with patch.dict(os.environ, {"SCM_TOOLKIT_COMMIT_INSTRUCTIONS": str(old),
                                     "SWEETIEBOT_LOG_FILE": str(log)}):
            self.assertEqual(windows_storage.migration_plan(self.home, self.app), [])
        self.assertTrue(old.exists())
        self.assertTrue(log.exists())

    def test_source_retained_until_installer_success(self):
        old = self.make(".config/sweetiebot/commit-instructions.md", b"old")
        migration = windows_storage.migration_plan(self.home, self.app)
        windows_storage.migrate(migration, retire=False)
        self.assertEqual(old.read_bytes(), b"old")
        self.assertEqual((self.app / old.name).read_bytes(), b"old")
        self.assertEqual(windows_storage.retire_sources(migration), [])
        self.assertFalse(old.exists())

    def test_target_created_after_planning_is_not_overwritten(self):
        old = self.make(".config/sweetiebot/commit-instructions.md", b"old")
        plan = windows_storage.migration_plan(self.home, self.app)
        target = self.app / old.name
        target.parent.mkdir(parents=True)
        target.write_bytes(b"new")
        with self.assertRaisesRegex(ValueError, "Storage changed"):
            windows_storage.migrate(plan)
        self.assertEqual(old.read_bytes(), b"old")
        self.assertEqual(target.read_bytes(), b"new")


if __name__ == "__main__":
    unittest.main()
