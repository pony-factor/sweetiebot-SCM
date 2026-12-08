"""Real Git publication tests use disposable repositories and synthetic findings."""

from pathlib import Path
import os
import subprocess
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT)]
import importaliases
importaliases.install()

from push_protection import BLOCK_PREFIX, run_git_push
from tests.fixtures.background_commit_support import BackgroundCommitFixture

SYNTHETIC = 'Fixture-Password_49!'


class PublicationTests(BackgroundCommitFixture):
    def push(self, *args):
        return run_git_push('/usr/bin/git', ['push', *args], capture_output=True, text=True)

    def assert_blocked(self, result):
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(BLOCK_PREFIX, result.stderr)
        self.assertNotIn(SYNTHETIC, result.stderr)

    def test_history_keeps_secret_deleted_at_tip_and_no_verify_does_not_bypass(self):
        self.git('commit', '-qm', 'Public initial commit')
        allowed = self.push('origin', 'main')
        self.assertEqual(allowed.returncode, 0, allowed.stderr)
        baseline = self.git('rev-parse', 'HEAD')
        demo = self.repo / 'fixture.txt'
        demo.write_text('password=' + SYNTHETIC + '\n')
        self.git('add', demo.name)
        self.git('commit', '-qm', 'Synthetic sensitive change')
        demo.unlink()
        self.git('add', '-u')
        self.git('commit', '-qm', 'Remove synthetic value')
        self.assert_blocked(self.push('--no-verify', 'origin', 'main'))
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], baseline)

    def test_new_branch_excludes_history_already_published_to_same_remote(self):
        demo = self.repo / 'already-public.txt'
        demo.write_text('password=' + SYNTHETIC + '\n')
        self.git('add', demo.name)
        self.git('commit', '-qm', 'Simulated existing remote history')
        self.git('push', '-q', 'origin', 'main')  # Seed the disposable remote before testing the gate.
        self.git('switch', '-qc', 'clean-topic')
        (self.repo / 'story.txt').write_text('Clean topic\n')
        self.git('add', 'story.txt')
        self.git('commit', '-qm', 'Clean topic')
        result = self.push('origin', 'clean-topic')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_rejects_publication_when_a_required_detector_cannot_scan(self):
        (self.repo / 'unknown.bin').write_bytes(b'\0opaque synthetic content')
        self.git('add', 'unknown.bin')
        self.git('commit', '-qm', 'Synthetic unsupported object')
        self.assert_blocked(self.push('origin', 'main'))
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main'), '')

    def test_scans_annotated_tag_messages_and_commit_messages(self):
        self.git('commit', '-qm', 'Clean initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        self.git('tag', '-a', 'fixture-tag', '-m', 'password=' + SYNTHETIC)
        self.assert_blocked(self.push('origin', 'refs/tags/fixture-tag'))
        self.git('commit', '--allow-empty', '-qm', 'password=' + SYNTHETIC)
        self.assert_blocked(self.push('origin', 'main'))

    def test_preserves_repository_hook_for_clean_push_and_can_skip_only_repository_hook(self):
        hook = self.repo / '.git' / 'hooks' / 'pre-push'
        hook.write_text('#!/bin/sh\nread -r source local target remote || exit 2\necho "synthetic hook rejection" >&2\nexit 1\n')
        hook.chmod(0o700)
        self.git('commit', '-qm', 'Clean initial commit')
        rejected = self.push('origin', 'main')
        self.assertIn('synthetic hook rejection', rejected.stderr)
        self.assertNotIn(BLOCK_PREFIX, rejected.stderr)
        accepted = self.push('--no-verify', 'origin', 'main')
        self.assertEqual(accepted.returncode, 0, accepted.stderr)

    def test_configured_model_failure_blocks_push(self):
        self.git('commit', '-qm', 'Clean initial commit')
        with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(self.root / 'fixture-config')}):
            self.git('config', '--global', 'sweetiebot.sensitive-scan-model', 'fixture:cloud')
            result = self.push('origin', 'main')
        self.assert_blocked(result)
        self.assertIn('contextual-model-invalid', result.stderr)


if __name__ == '__main__':
    unittest.main()
