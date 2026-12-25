"""Real Git publication tests use disposable repositories and synthetic findings."""

from pathlib import Path
import json
import os
import select
import stat
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT)]
import importaliases
importaliases.install()

from push_protection import (BLOCK_PREFIX, SELF_TEST_SCOPES, assess, navigate_review, publication_environment,
                             current_review, read_review, review_action, review_path, review_previews, run_git_push)
from sensitive_policy import FILE_POLICY_LIMITS, POLICY_KEY, destination_scopes
from platform_paths import pipe_readable
import background_commit as worker
from tests.fixtures.background_commit_support import BackgroundCommitFixture

SYNTHETIC = 'Fixture-Password_49!'


class PublicationTests(BackgroundCommitFixture):
    def push(self, *args):
        return run_git_push(worker.core.REAL_GIT, ['push', *args], capture_output=True, text=True)

    def assert_blocked(self, result):
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(BLOCK_PREFIX, result.stderr)
        self.assertNotIn(SYNTHETIC, result.stderr)

    def test_self_test_fixture_exempts_only_registered_blob_at_own_destination(self):
        fixture = self.repo / 'fixture.txt'
        fixture.write_text('Synthetic test data\npassword=' + SYNTHETIC + '\n')
        self.git('add', fixture.name)
        self.git('commit', '-qm', 'Add synthetic test fixture')
        approved_commit = self.git('rev-parse', 'HEAD').encode()
        approved_blob = self.git('rev-parse', 'HEAD:' + fixture.name).encode()
        _, env = publication_environment()

        with patch('push_protection.SELF_TEST_BLOBS', frozenset({approved_blob})):
            own = assess(worker.core.REAL_GIT, (approved_commit,), (), env, SELF_TEST_SCOPES)
            self.assertEqual([], own['findings'])
            self.assertEqual([], own['issues'])
            other_scope = destination_scopes('https://github.com/fixture/other.git')
            other = assess(worker.core.REAL_GIT, (approved_commit,), (), env, other_scope)
            self.assertIn('password', {item['rule'] for item in other['findings']})

            fixture.write_text(fixture.read_text() + '\n# Changed fixture\n')
            self.git('add', fixture.name)
            self.git('commit', '-qm', 'Edit synthetic test fixture')
            changed = self.git('rev-parse', 'HEAD').encode()
            findings = assess(worker.core.REAL_GIT, (changed,), (), env, SELF_TEST_SCOPES)['findings']
            self.assertEqual(['password'], [item['rule'] for item in findings])
            self.assertNotEqual(approved_blob.decode(), findings[0]['target']['oid'])

            with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(self.root / 'global-git-config')}):
                self.git('config', '--global', POLICY_KEY, json.dumps({'global': {'customPatterns': [
                    {'id': 'fixture-password', 'regex': 'password='}
                ]}}))
                _, custom_env = publication_environment()
                findings = assess(worker.core.REAL_GIT, (approved_commit,), (), custom_env, SELF_TEST_SCOPES)['findings']
            self.assertEqual(['custom.fixture-password'], [item['rule'] for item in findings])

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

    def test_publish_new_branch_without_outgoing_objects(self):
        self.git('commit', '-qm', 'Public baseline')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        baseline = self.git('rev-parse', 'HEAD')
        self.git('switch', '-qc', 'empty-topic')
        config = self.root / 'invalid-policy'
        with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(config)}):
            self.git('config', '--global', POLICY_KEY, '{')
            result = self.push('origin', 'empty-topic')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/empty-topic').split()[0], baseline)
            (self.repo / 'story.txt').write_text('Unpublished change\n')
            self.git('add', 'story.txt')
            self.git('commit', '-qm', 'New content')
            self.assert_blocked(self.push('origin', 'empty-topic'))
            self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/empty-topic').split()[0], baseline)
            self.git('switch', '-qc', 'unpublished-topic')
            self.assert_blocked(self.push('origin', 'unpublished-topic'))
            self.assertFalse(self.git('ls-remote', 'origin', 'refs/heads/unpublished-topic'))

    def test_rejects_publication_when_a_required_detector_cannot_scan(self):
        (self.repo / 'unknown.bin').write_bytes(b'\0opaque synthetic content')
        self.git('add', 'unknown.bin')
        self.git('commit', '-qm', 'Synthetic unsupported object')
        self.assert_blocked(self.push('origin', 'main'))
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main'), '')

    def test_file_defaults_block_deleted_paths_and_oversized_blobs_without_bypass(self):
        (self.repo / 'public-cert.pem').write_text('Fictional public certificate documentation\n')
        self.git('add', 'public-cert.pem')
        self.git('commit', '-qm', 'Safe baseline')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        baseline = self.git('rev-parse', 'HEAD')
        config = self.root / 'audit-policy'
        if os.name == 'nt':
            # Exercise Sweetiebot's policy rather than Git for Windows' path limit.
            self.git('config', '--local', 'core.longpaths', 'true')
        names = ['fixture.PFX', 'samples/.SSH/fictional.txt', '.env.production',
                 'a' * 130 + '/' + 'b' * 130 + '/fixture.txt', 'fixture-large.dat']
        for name in names:
            filename = self.repo / name
            filename.parent.mkdir(parents=True, exist_ok=True)
            filename.write_text('Fictional file contents\n')
        with (self.repo / names[-1]).open('r+b') as oversized:
            oversized.truncate(FILE_POLICY_LIMITS['maxFileBytes'] + 1)
        self.git('add', *names)
        self.git('commit', '-qm', 'Add synthetic restricted files')
        bad_commit = self.git('rev-parse', 'HEAD')
        self.git('rm', '-q', *names)
        self.git('commit', '-qm', 'Remove the synthetic restricted files')
        with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(config)}):
            self.git('config', '--global', POLICY_KEY, json.dumps({'global': {'enforcement': 'audit'}}))
            result = self.push('--no-verify', 'origin', 'main')
            self.assert_blocked(result)
            self.assertIn('file policy violation', result.stderr)
            review = read_review(review_path(worker.core.REAL_GIT))
            self.assertEqual(review['enforcement'], 'block')
            by_rule = {item['rule']: item for item in review['findings']}
            self.assertEqual(set(by_rule), {'prohibited-file-extension', 'prohibited-directory',
                                           'maximum-file-path-length', 'maximum-file-size'})
            self.assertEqual(by_rule['maximum-file-size']['actualBytes'], FILE_POLICY_LIMITS['maxFileBytes'] + 1)
            index = review['findings'].index(by_rule['maximum-file-size'])
            target = navigate_review(worker.core.REAL_GIT, review['id'], index)
            self.assertEqual((target['commit'], target['path']), (bad_commit, names[-1]))
            for name in names:
                self.assertNotIn(name, json.dumps(review) + result.stderr)
            with self.assertRaisesRegex(RuntimeError, 'can be authorized'):
                review_action(worker.core.REAL_GIT, 'authorize', review['id'])
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], baseline)

    def commit_oversized_fixture(self, *, tail=b'', fill=b'.'):
        demo = self.repo / 'large-fixture.txt'
        demo.write_bytes(fill * (FILE_POLICY_LIMITS['maxFileBytes'] + 1) + b'\n' + tail)
        self.git('add', demo.name)
        self.git('commit', '-qm', 'Add oversized synthetic fixture')
        return self.git('rev-parse', 'HEAD')

    def test_complete_size_only_review_publishes_original_history_once(self):
        original = self.commit_oversized_fixture()
        self.git('rm', '-q', 'large-fixture.txt')
        self.git('commit', '-qm', 'Remove oversized fixture from the tip')
        tip = self.git('rev-parse', 'HEAD')
        blocked = self.push('origin', 'main')
        self.assert_blocked(blocked)
        self.assertIn('file-size policy violation', blocked.stderr)
        self.assertNotIn('sensitive-content finding', blocked.stderr)
        storage = review_path(worker.core.REAL_GIT)
        review = read_review(storage)
        self.assertEqual((review['enforcement'], review['issues']), ('review', []))
        self.assertEqual([row['rule'] for row in review['findings']], ['maximum-file-size'])
        self.assertEqual(review['findings'][0]['target']['commit'], original)
        self.assertIn(f"Sweetiebot push review: {review['id']}\n", blocked.stderr)
        self.assertFalse(self.git('ls-remote', 'origin', 'refs/heads/main'))
        with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=review['id']):
            self.assert_blocked(self.push('origin', 'main'))  # A review ID alone is insufficient.
        review_action(worker.core.REAL_GIT, 'authorize', review['id'])
        with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=review['id']):
            allowed = self.push('origin', 'main')
        self.assertEqual(allowed.returncode, 0, allowed.stderr)
        self.assertFalse(storage.exists())
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], tip)

    def test_size_approval_is_invalidated_when_snapshot_changes(self):
        original = self.commit_oversized_fixture()
        self.assert_blocked(self.push('origin', 'main'))
        storage = review_path(worker.core.REAL_GIT)
        review = read_review(storage)
        review_action(worker.core.REAL_GIT, 'authorize', review['id'])
        self.git('commit', '--allow-empty', '-qm', 'Change outgoing snapshot without changing the large blob')
        with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=review['id']):
            self.assert_blocked(self.push('origin', 'main'))
            self.assertNotEqual(read_review(storage)['id'], review['id'])
            self.assertNotIn('authorizedUntil', read_review(storage))
            self.assert_blocked(self.push('origin', original + ':refs/heads/main'))
        self.assertFalse(self.git('ls-remote', 'origin', 'refs/heads/main'))

    def test_oversized_blob_with_sensitive_content_cannot_be_authorized(self):
        self.commit_oversized_fixture(tail=b'password=' + SYNTHETIC.encode() + b'\n')
        result = self.push('origin', 'main')
        self.assert_blocked(result)
        self.assertIn('file-size policy violation', result.stderr)
        self.assertIn('sensitive-content finding', result.stderr)
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertEqual(review['enforcement'], 'block')
        self.assertEqual({row['rule'] for row in review['findings']}, {'maximum-file-size', 'password'})
        with self.assertRaisesRegex(RuntimeError, 'can be authorized'):
            review_action(worker.core.REAL_GIT, 'authorize', review['id'])

    def test_oversized_blob_with_incomplete_scan_cannot_be_authorized(self):
        self.commit_oversized_fixture(fill=b'\0')
        self.assert_blocked(self.push('origin', 'main'))
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertIn('unsupported-binary', review['issues'])
        self.assertEqual([row['rule'] for row in review['findings']], ['maximum-file-size'])
        with self.assertRaisesRegex(RuntimeError, 'only complete scans'):
            review_action(worker.core.REAL_GIT, 'authorize', review['id'])

    def test_size_review_respects_strict_policy_and_scope(self):
        (self.repo / 'fixture.txt').write_text('Fictional document exceeding the scoped limit.\n')
        self.git('add', 'fixture.txt')
        self.git('commit', '-qm', 'Add fictional document')
        with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(self.root / 'size-policy')}):
            for enforcement, expected in [('block', 'block'), ('audit', 'review')]:
                self.git('config', '--global', POLICY_KEY, json.dumps({'global': {
                    'maxFileBytes': 32, 'enforcement': enforcement
                }}))
                result = self.push('origin', 'main')
                self.assert_blocked(result)
                review = read_review(review_path(worker.core.REAL_GIT))
                self.assertEqual((review['enforcement'], review['issues']), (expected, []))
                self.assertEqual([row['rule'] for row in review['findings']], ['maximum-file-size'])
                if enforcement == 'block':
                    with self.assertRaisesRegex(RuntimeError, 'can be authorized'):
                        review_action(worker.core.REAL_GIT, 'authorize', review['id'])
                else:
                    review_action(worker.core.REAL_GIT, 'authorize', review['id'])
                    # Without the exact pending retry ID, even the same push needs fresh approval.
                    self.assert_blocked(self.push('origin', 'main'))
                    self.assertNotIn('authorizedUntil', read_review(review_path(worker.core.REAL_GIT)))

    def test_default_blocks_env_files_and_templates_at_any_depth(self):
        names = {'.env', '.env.example', 'config/.env', 'config/nested/.env.production',
                 'config/.env.sample', 'config/.env.template', 'config/.env.dist'}
        for name in sorted(names):
            file = self.repo / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('PORT=8000\n')
            self.git('add', name)
        self.git('commit', '-qm', 'Add fictional environment files at several depths')
        self.assert_blocked(self.push('origin', 'main'))
        self.assertFalse(self.git('ls-remote', 'origin', 'refs/heads/main'))
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertEqual(review['enforcement'], 'block')
        found = {navigate_review(worker.core.REAL_GIT, review['id'], index)['path']
                 for index, item in enumerate(review['findings']) if item['rule'] == 'prohibited-file-extension'}
        self.assertEqual(found, names)

    def test_custom_file_policy_checks_reused_blob_moved_into_new_path(self):
        (self.repo / 'public.txt').write_text('Safe previously published fixture.\n')
        self.git('add', 'public.txt')
        self.git('commit', '-qm', 'Publish existing blob')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        baseline = self.git('rev-parse', 'HEAD')
        (self.repo / 'exports').mkdir()
        self.git('mv', 'public.txt', 'exports/reused.backup')
        self.git('commit', '-qm', 'Reuse an existing blob at a restricted path')
        with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(self.root / 'file-policy')}):
            self.git('config', '--global', POLICY_KEY, json.dumps({'global': {
                'prohibitedDirectories': ['exports'], 'prohibitedExtensions': ['.backup'],
                'maxFileBytes': 10, 'maxPathBytes': 16}}))
            self.assert_blocked(self.push('origin', 'main'))
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertEqual({item['rule'] for item in review['findings']}, {
            'prohibited-file-extension', 'prohibited-directory', 'maximum-file-size', 'maximum-file-path-length'})
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], baseline)

    def test_file_rules_check_paths_in_annotated_tree_tags(self):
        (self.repo / 'fixture.keystore').write_text('Fictional key store')
        self.git('add', 'fixture.keystore')
        tree = self.git('write-tree')
        self.git('tag', '-a', 'fictional-tree', '-m', 'Synthetic tree tag', tree)
        self.assert_blocked(self.push('origin', 'refs/tags/fictional-tree'))
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertIn('prohibited-file-extension', {item['rule'] for item in review['findings']})

    def test_file_rules_check_merge_paths_even_when_other_parent_is_already_remote(self):
        self.git('commit', '-qm', 'Clean baseline')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        baseline = self.git('rev-parse', 'HEAD')
        self.git('switch', '-qc', 'published-fixture')
        (self.repo / 'fixture.p12').write_text('Fictional certificate bundle')
        self.git('add', 'fixture.p12')
        self.git('commit', '-qm', 'Introduce a fixture on the other branch')
        self.git('push', '-q', 'origin', 'published-fixture')  # Seed prior remote history in the disposable repo.
        self.git('switch', '-q', 'main')
        self.git('merge', '--no-ff', '-qm', 'Bring the fixture into main', 'published-fixture')
        self.assert_blocked(self.push('origin', 'main'))
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertIn('prohibited-file-extension', {item['rule'] for item in review['findings']})
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], baseline)

    def test_scans_annotated_tag_messages_and_commit_messages(self):
        self.git('commit', '-qm', 'Clean initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        self.git('tag', '-a', 'fixture-tag', '-m', 'password=' + SYNTHETIC)
        self.git('commit', '--allow-empty', '-qm', 'password=' + SYNTHETIC)
        for ref, kind in [('refs/tags/fixture-tag', 'tag'), ('main', 'commit')]:
            self.assert_blocked(self.push('origin', ref))
            review = read_review(review_path(worker.core.REAL_GIT))
            index = next(i for i, row in enumerate(review['findings'])
                         if row['rule'] == 'password' and row['target']['kind'] == kind)
            previews = review_previews(worker.core.REAL_GIT, review['id'])
            preview = previews['findings'][index]
            self.assertEqual(previews['lines'][preview['lineId']], 'password=' + SYNTHETIC)
            self.assertEqual(preview['span'], [len('password='), len('password=' + SYNTHETIC)])

    def test_preserves_repository_hook_for_clean_push_and_can_skip_only_repository_hook(self):
        hook = self.repo / '.git' / 'hooks' / 'pre-push'
        hook.write_text('#!/bin/sh\nread -r source local target remote || exit 2\necho "synthetic hook rejection" >&2\nexit 1\n', encoding='utf-8', newline='')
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

    def test_review_historical_navigation_and_exact_one_use_authorization(self):
        self.git('commit', '-qm', 'Public initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        demo = self.repo / 'fixture-review.txt'
        context = 'password="' + SYNTHETIC + '" # <script>synthetic context</script>'
        demo.write_text('\n'.join([context] * 36) + '\n')
        self.git('add', demo.name)
        self.git('commit', '-qm', 'Synthetic sensitive change')
        introduced = self.git('rev-parse', 'HEAD')
        demo.unlink()
        self.git('add', '-u')
        self.git('commit', '-qm', 'Remove synthetic change')
        demo.write_text('Unrelated working copy')
        blocked = self.push('origin', 'main')
        self.assert_blocked(blocked)
        storage = review_path(worker.core.REAL_GIT)
        raw = storage.read_text()  # This temporary fixture record must contain metadata only.
        self.assertNotIn(demo.name, raw)
        self.assertNotIn(SYNTHETIC, raw)
        metadata = storage.lstat()
        self.assertTrue(stat.S_ISREG(metadata.st_mode))
        self.assertEqual(storage.resolve().parent, (self.repo / '.git').resolve())
        if os.name == 'nt':
            # Windows st_mode does not describe the file ACL. Keep the
            # metadata-only assertions and check that this is not a reparse point.
            self.assertFalse(metadata.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
        else:
            self.assertEqual(metadata.st_mode & 0o777, 0o600)
        review = read_review(storage)
        self.assertFalse(review['issues'])
        self.assertIn(f"Sweetiebot push review: {review['id']}\n", blocked.stderr)
        index = next(i for i, item in enumerate(review['findings']) if item['rule'] == 'password')
        target = navigate_review(worker.core.REAL_GIT, review['id'], index)
        self.assertEqual((target['commit'], target['path']), (introduced, demo.name))
        replacement = self.git('hash-object', '-w', demo.name)
        self.git('replace', target['oid'], replacement)
        with patch('push_protection.git_read', wraps=sys.modules['push_protection'].git_read) as read:
            previews = review_previews(worker.core.REAL_GIT, review['id'])
        reads = [call.args[1] for call in read.call_args_list]
        self.assertEqual(sum(args[:2] == ['cat-file', '--batch'] for args in reads), 1)
        matches = [previews['findings'][i] for i, finding in enumerate(review['findings'])
                   if finding['rule'] == 'password']
        self.assertEqual(len(matches), 36)
        self.assertTrue(all(preview['path'] == demo.name for preview in matches))
        for preview in matches:
            line = previews['lines'][preview['lineId']]
            first, last = preview['span']
            self.assertEqual(line, context)
            self.assertEqual(line[first:last], SYNTHETIC)
        self.assertEqual(storage.read_text(), raw)
        command = [sys.executable, str(ROOT / 'scripts/sensitive/push-protection.py'), '--review-previews',
                   worker.core.REAL_GIT, review['id']]
        result = subprocess.run(command, cwd=self.repo, capture_output=True, check=True, text=True)
        self.assertEqual(result.stderr, '')
        self.assertEqual(json.loads(result.stdout), previews)
        with self.assertRaisesRegex(RuntimeError, 'review no longer matches'):
            review_previews(worker.core.REAL_GIT, 'f' * 64)
        rescanned = review_action(worker.core.REAL_GIT, 'rescan', review['id'])
        self.assertEqual(rescanned['id'], review['id'])
        review_action(worker.core.REAL_GIT, 'authorize', review['id'])
        with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW='f' * 64):
            self.assert_blocked(self.push('origin', 'main'))
        with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=review['id']):
            self.assertEqual(self.push('origin', 'main').returncode, 0)
        self.assertFalse(storage.exists())
        self.git('init', '--bare', '-q', str(self.root / 'different-remote'))
        self.git('remote', 'add', 'other', str(self.root / 'different-remote'))
        self.assert_blocked(self.push('other', 'main'))

    def test_review_preview_unavailable_sources_and_unicode_locations(self):
        demo = self.repo / 'unicode-fixture.txt'
        context = '  ﬃ 😀 password="' + SYNTHETIC + '"  '
        demo.write_bytes(('header\r\n' + context + '\r\n').encode('utf-16'))
        binary = self.repo / 'binary-fixture.dat'
        binary.write_bytes(b'\x00\xff\x01')
        self.git('add', demo.name, binary.name)
        self.git('commit', '-qm', 'Synthetic encoding fixtures')
        self.assert_blocked(self.push('origin', 'main'))
        review = read_review(review_path(worker.core.REAL_GIT))
        text_finding = next(row for row in review['findings'] if row['rule'] == 'password')
        binary_target = {**text_finding['target'], 'oid': self.git('rev-parse', 'HEAD:' + binary.name), 'pathId': ''}

        def variant(location=None, **target):
            return {**text_finding, 'target': {**text_finding['target'], **target},
                    'location': {**text_finding['location'], **(location or {})}}

        record = {**review, 'findings': [text_finding, text_finding, variant({'line': 999}),
                                       variant({'encoding': 'embedded-metadata'}),
                                       variant({'encoding': 'pdf-text'}), variant(**binary_target),
                                       variant(oid='f' * 40)]}
        with patch('push_protection.read_review', return_value=record):
            previews = review_previews(worker.core.REAL_GIT, review['id'])
        self.assertEqual(previews['lines'], [context])
        first, duplicate, *unavailable = previews['findings']
        self.assertEqual(first, duplicate)
        self.assertEqual(first['column'], context.index(SYNTHETIC) + 1)
        self.assertEqual(first['span'], [context.index(SYNTHETIC) + 1, context.index(SYNTHETIC) + 1 + len(SYNTHETIC)])
        self.assertEqual([preview['reason'] for preview in unavailable],
                         ['line', 'metadata', 'media', 'binary', 'snapshot'])

    def test_panel_claim_survives_close_and_host_exit_and_is_scoped_to_the_worktree(self):
        self.git('commit', '-qm', 'Public initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        (self.repo / 'story.txt').write_text('password=' + SYNTHETIC + '\n')
        self.git('commit', '-qam', 'Synthetic review')
        self.assert_blocked(self.push('origin', 'main'))
        storage = review_path(worker.core.REAL_GIT)
        first = read_review(storage)
        status = worker.publication_review_status(None, first)
        self.assertIs(status['sensitivePushReviewBackground'], False)
        self.assertEqual(status['sensitivePushReviewAttempt'], first['presentation']['attempt'])
        self.assertNotIn('sensitivePushReviewJob', status)
        command = [sys.executable, str(ROOT / 'scripts/sensitive/push-protection.py')]

        def args(record, mode):
            return [*command, '--hold-review-panel', worker.core.REAL_GIT,
                    record['id'], record['presentation']['attempt'], mode]

        def claim(record, mode, cwd=self.repo):
            process = subprocess.Popen(args(record, mode), cwd=cwd, stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            self.addCleanup(process.wait, timeout=10)
            self.addCleanup(lambda: process.kill() if process.poll() is None else None)
            if os.name == 'nt':
                deadline = time.monotonic() + 10
                while not pipe_readable(process.stdout.fileno()) and time.monotonic() < deadline:
                    time.sleep(0.01)
                readable = pipe_readable(process.stdout.fileno())
            else:
                readable = bool(select.select([process.stdout], [], [], 10)[0])
            self.assertTrue(readable, 'Timed out waiting for the panel lease')
            self.assertEqual(process.stdout.readline(), 'claimed\n')
            return process

        def denied(record, mode='auto', cwd=self.repo):
            result = subprocess.run(args(record, mode), input='', cwd=cwd, capture_output=True, text=True, timeout=10)
            self.assertEqual((result.returncode, result.stdout), (0, ''))

        owner = claim(first, 'auto')
        denied(first, 'auto')
        denied(first, 'explicit')
        worktree = self.root / 'linked'
        self.git('worktree', 'add', '-qb', 'linked', str(worktree))
        denied(first, 'explicit', cwd=worktree)
        with patch.dict(os.environ, SWEETIEBOT_NATIVE_PUSH_ATTEMPT=first['presentation']['attempt']):
            linked = run_git_push(worker.core.REAL_GIT, ['push', 'origin', 'linked'], cwd=worktree,
                                  capture_output=True, text=True)
        self.assert_blocked(linked)
        linked_record = read_review(Path(self.git('rev-parse', '--absolute-git-dir', cwd=worktree)) / storage.name)
        peer = claim(linked_record, 'auto', cwd=worktree)
        peer.communicate('', timeout=10)
        owner.communicate('', timeout=10)  # Closing an editor releases ownership.
        denied(first)  # A new host cannot claim the same attempt automatically.
        reopened = claim(first, 'explicit')
        reopened.kill()  # An extension host can also disappear without disposing its panels.
        reopened.communicate(timeout=10)
        denied(first)
        self.assertEqual(read_review(storage), first)
        self.assertNotIn('authorizedUntil', first)

        self.git('switch', '-qc', 'different-branch')  # Same commit, different branch identity.
        denied(first, 'explicit')
        self.git('switch', '-q', 'main')
        self.git('remote', 'set-url', '--push', 'origin', str(self.root / 'other-destination'))
        denied(first, 'explicit')
        self.git('config', '--unset', 'remote.origin.pushurl')
        superseded = claim(first, 'explicit')
        self.git('commit', '--allow-empty', '-qm', 'Supersede the checkout tip')
        denied(first, 'explicit')
        self.assert_blocked(self.push('origin', 'main'))
        latest = read_review(storage)
        self.assertNotEqual(latest['presentation']['attempt'], first['presentation']['attempt'])
        denied(first, 'explicit')
        replacement = claim(latest, 'auto')
        self.assertEqual(superseded.wait(timeout=10), 0, 'The old host released the worktree before presenting the replacement')
        superseded.communicate()
        replacement.communicate('', timeout=10)
        history = storage.parent / 'sweetiebot-push-review-history'
        self.assertTrue((history / (first['id'] + '.json')).is_file())
        self.assertNotIn('authorizedUntil', read_review(history / (latest['id'] + '.json')))
        with self.assertRaisesRegex(RuntimeError, 'publication attempt is no longer current'):
            review_action(worker.core.REAL_GIT, 'authorize', latest['id'], first['presentation']['attempt'])
        attempt = latest['presentation']['attempt']
        review_action(worker.core.REAL_GIT, 'authorize', latest['id'], attempt)
        with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=latest['id'],
                        SWEETIEBOT_NATIVE_PUSH_ATTEMPT=first['presentation']['attempt']):
            self.assert_blocked(self.push('origin', 'main'))
        with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=latest['id'],
                        SWEETIEBOT_NATIVE_PUSH_ATTEMPT=attempt):
            self.assertEqual(self.push('origin', 'main').returncode, 0)
        self.assertFalse(storage.exists())
        self.assertTrue((history / (latest['id'] + '.json')).is_file())

    def test_cancelled_background_review_cannot_reappear_from_its_saved_scan(self):
        self.git('commit', '-qm', 'Public initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        (self.repo / 'story.txt').write_text('password=' + SYNTHETIC + '\n')
        self.git('add', 'story.txt')
        directory = self.queue(push=True)
        worker.work(directory)
        job = self.job(directory)
        storage = review_path(worker.core.REAL_GIT)
        review = read_review(storage)
        self.assertEqual(worker.publication_review_status(job, review)['sensitivePushReviewJob'], job['id'])
        self.git('switch', '-qc', 'other-branch')
        self.assertEqual(worker.publication_review_status(job, review), {})
        self.git('switch', '-q', 'main')
        self.assertTrue(worker.request_push({'branch': 'main'}, start=False)['queued'])
        self.assertEqual(worker.publication_review_status(self.job(directory), review), {})
        worker.work(directory)
        new_review = read_review(storage)
        self.assertNotEqual(new_review['presentation']['attempt'], review['presentation']['attempt'])
        status_command = [sys.executable, str(ROOT / 'scripts/commits/background.py'), '--publication-review-status']
        status = json.loads(subprocess.check_output(status_command, text=True, timeout=10))
        self.assertEqual(status['sensitivePushBlockedAttempt'], new_review['presentation']['attempt'])
        self.assertEqual(status['sensitivePushReviewJob'], job['id'])
        self.assertIs(status['sensitivePushReviewBackground'], True)
        with self.assertRaisesRegex(RuntimeError, 'attempt changed'):
            worker.control('cancel-reviewed-push', job['id'], review['presentation']['attempt'])
        worker.control('cancel-reviewed-push', job['id'], new_review['presentation']['attempt'])
        self.assertEqual(self.job(directory)['phase'], 'cancelled')
        self.assertEqual(json.loads(subprocess.check_output(status_command, text=True, timeout=10)), {})
        self.assertEqual(worker.publication_review_status(self.job(directory), read_review(storage)), {})
        self.assertIsNotNone(current_review(worker.core.REAL_GIT, read_review(storage)))
        self.assertNotIn('authorizedUntil', read_review(storage))
        self.assertFalse(worker.review_matches_blocked_push({**job, 'push_attempt': 'a' * 32}, review))

    def test_native_attempt_keeps_its_checkout_when_git_negotiation_outlives_a_branch_switch(self):
        self.git('commit', '-qm', 'Public initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        (self.repo / 'story.txt').write_text('password=' + SYNTHETIC + '\n')
        self.git('commit', '-qam', 'Synthetic review')
        directory = self.root / 'prepared-hook'
        directory.mkdir()
        scanner = ROOT / 'scripts/sensitive/push-protection.py'
        args = json.loads(subprocess.check_output([sys.executable, str(scanner), '--prepare', worker.core.REAL_GIT,
                                                  str(directory), 'push', 'origin', 'main'], text=True))
        self.git('switch', '-qc', 'different-branch')
        self.assert_blocked(subprocess.run([worker.core.REAL_GIT, *args], capture_output=True, text=True))
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertIsNone(current_review(worker.core.REAL_GIT, review))
        self.git('switch', '-q', 'main')
        self.assertEqual(current_review(worker.core.REAL_GIT, review), review)

    def test_inspected_merge_plan_scans_and_consumes_review_without_publishing(self):
        self.git('commit', '-qm', 'Public initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        base = self.git('rev-parse', 'HEAD')
        planned = self.repo / 'planned-squash.txt'
        planned.write_text('password=' + SYNTHETIC + '\n')
        self.git('add', planned.name)
        self.git('commit', '-qm', 'Synthetic planned squash')
        local = self.git('rev-parse', 'HEAD')
        remote_url = self.git('remote', 'get-url', 'origin')
        local_ref = f'refs/sweetiebot/merge-plan/pr-12/{local}'
        command = [sys.executable, str(ROOT / 'scripts' / 'sensitive' / 'push-protection.py'),
                   '--inspect-plan', worker.core.REAL_GIT, remote_url, local, base,
                   local_ref, 'refs/heads/main']

        def inspect(expected_review=None):
            env = os.environ.copy()
            env.pop('SWEETIEBOT_EXPECTED_PUSH_REVIEW', None)
            if expected_review:
                env['SWEETIEBOT_EXPECTED_PUSH_REVIEW'] = expected_review
            return subprocess.run(command, cwd=self.repo, capture_output=True, text=True, env=env)

        self.assert_blocked(inspect())
        storage = review_path(worker.core.REAL_GIT)
        review = read_review(storage)
        self.assertIsNotNone(review)
        self.assertTrue(review['findings'])
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], base)

        review_action(worker.core.REAL_GIT, 'authorize', review['id'])
        self.assert_blocked(inspect('f' * 64))
        self.assertTrue(storage.exists(), 'A mismatched review ID must not consume authorization')

        allowed = inspect(review['id'])
        self.assertEqual(allowed.returncode, 0, allowed.stderr)
        self.assertFalse(storage.exists(), 'The exact inspected plan consumes its review authorization')
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], base,
                         'Inspection never publishes the proposed commit')

    def test_size_approval_for_inspected_plan_binds_to_publication_request(self):
        self.git('commit', '-qm', 'Public baseline')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        base = self.git('rev-parse', 'HEAD')
        (self.repo / 'fixture.txt').write_text('Fictional document exceeding the scoped limit.\n')
        self.git('add', 'fixture.txt')
        self.git('commit', '-qm', 'Add fictional document')
        tip = self.git('rev-parse', 'HEAD')
        command = [sys.executable, str(ROOT / 'scripts' / 'sensitive' / 'push-protection.py'),
                   '--inspect-plan', worker.core.REAL_GIT, self.git('remote', 'get-url', 'origin'), tip, base,
                   f'refs/sweetiebot/merge-plan/pr-12/{tip}', 'refs/heads/main']
        with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(self.root / 'size-policy')}):
            self.git('config', '--global', POLICY_KEY, json.dumps({'global': {'maxFileBytes': 32}}))
            self.assert_blocked(subprocess.run([*command, 'a' * 64], capture_output=True, text=True))
            storage = review_path(worker.core.REAL_GIT)
            review = read_review(storage)
            self.assertEqual([row['rule'] for row in review['findings']], ['maximum-file-size'])
            review_action(worker.core.REAL_GIT, 'authorize', review['id'])
            with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=review['id']):
                self.assert_blocked(subprocess.run([*command, 'b' * 64], capture_output=True, text=True))
                self.assertNotEqual(read_review(storage)['id'], review['id'])
                self.assert_blocked(subprocess.run([*command, 'a' * 64], capture_output=True, text=True))

    def test_changed_approved_push_surfaces_fresh_unauthorized_review(self):
        self.git('commit', '-qm', 'Public baseline')
        base = self.git('rev-parse', 'HEAD')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        demo = self.repo / 'fixture.txt'
        demo.write_text('password=' + SYNTHETIC + '\n')
        self.git('add', demo.name)
        self.git('commit', '-qm', 'Synthetic sensitive change')
        storage = review_path(worker.core.REAL_GIT)
        attempt = 'a' * 32
        with patch.dict(os.environ, SWEETIEBOT_BACKGROUND_PUSH_ATTEMPT=attempt):
            self.assert_blocked(self.push('origin', 'main'))
            previous = read_review(storage)
            review_action(worker.core.REAL_GIT, 'authorize', previous['id'], attempt)
            self.git('commit', '--allow-empty', '-qm', 'Changed publication tip')
            with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=previous['id']):
                # A pull through the same adapter ignores push-only authorization.
                adapter = [sys.executable, str(ROOT / 'scripts/sensitive/push-protection.py'),
                           '--git', worker.core.REAL_GIT]
                pull = subprocess.run([*adapter, 'pull', '--tags', 'origin', 'main'],
                                      capture_output=True, text=True)
                self.assertEqual(pull.returncode, 0, pull.stderr)
                self.assertEqual(read_review(storage)['id'], previous['id'])
                held = self.push('origin', 'main')
                self.assert_blocked(held)
            current = read_review(storage)
            self.assertNotEqual(current['id'], previous['id'])
            self.assertNotIn('authorizedUntil', current)
            self.assertNotIn('authorizedAttempt', current)
            self.assertIn(current['id'], held.stderr)
            self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], base)
            review_action(worker.core.REAL_GIT, 'authorize', current['id'], attempt)
            with patch.dict(os.environ, SWEETIEBOT_EXPECTED_PUSH_REVIEW=current['id']):
                self.assertEqual(self.push('origin', 'main').returncode, 0)

    def test_incomplete_review_cannot_be_authorized(self):
        (self.repo / 'unknown.bin').write_bytes(b'\0opaque synthetic input')
        self.git('add', 'unknown.bin')
        self.git('commit', '-qm', 'Synthetic incomplete scan')
        self.assert_blocked(self.push('origin', 'main'))
        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertIn('unsupported-binary', review['issues'])
        with self.assertRaisesRegex(RuntimeError, 'only complete scans'):
            review_action(worker.core.REAL_GIT, 'authorize', review['id'])

    def test_non_commit_ref_outgoing_blob_and_background_publication(self):
        self.git('commit', '-qm', 'Public initial commit')
        self.assertEqual(self.push('origin', 'main').returncode, 0)
        blob = self.git('hash-object', '-w', '--stdin', input='password=' + SYNTHETIC)
        self.assert_blocked(self.push('origin', blob + ':refs/tags/fixture-blob'))
        (self.repo / 'story.txt').write_text('password=' + SYNTHETIC + '\n')
        self.git('add', 'story.txt')
        directory = self.queue(push=True)
        worker.work(directory)
        job = self.job(directory)
        self.assertEqual(job['phase'], 'blocked')
        self.assertIn(BLOCK_PREFIX, job['error'])
        self.assertNotIn(SYNTHETIC, job['error'])

        review = read_review(review_path(worker.core.REAL_GIT))
        self.assertTrue(worker.review_matches_blocked_push(job, review))
        pr_status = worker.pr_commit_status('main')
        self.assertEqual(pr_status['phase'], 'blocked')
        self.assertEqual(pr_status['sensitivePushReviewJob'], job['id'])
        for changes in ({'issues': ['decode-limit']}, {'enforcement': 'block'}, {'roots': ['a' * 40]}):
            with self.subTest(changes=changes), patch.object(worker, 'read_review', return_value={**review, **changes}):
                self.assertNotIn('sensitivePushReviewJob', worker.pr_commit_status('main'))
        with self.assertRaisesRegex(RuntimeError, 'authorization no longer matches'):
            worker.control('retry-reviewed-push', job['id'], review['id'])
        review_action(worker.core.REAL_GIT, 'authorize', review['id'], review['presentation']['attempt'])
        with self.assertRaisesRegex(RuntimeError, 'queued job changed'):
            worker.control('retry-reviewed-push', 'different-job', review['id'])
        with self.assertRaisesRegex(RuntimeError, 'authorization no longer matches'):
            worker.control('retry-reviewed-push', job['id'], 'a' * 64)
        self.assertEqual(self.job(directory)['phase'], 'blocked')
        command = [sys.executable, str(ROOT / 'scripts' / 'commits' / 'background.py')]
        queued_status = json.loads(subprocess.check_output([*command, '--status'], text=True, timeout=10))
        self.assertEqual(queued_status['sensitivePushReviewJob'], job['id'])
        self.assertEqual(queued_status['sensitivePushReview'], review['id'])
        subprocess.run([*command, '--retry-reviewed-push', job['id'], review['id']], check=True, timeout=10)

        deadline = time.monotonic() + 10
        while self.job(directory)['phase'] not in ('done', 'blocked') and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.job(directory)['phase'], 'done')
        self.assertFalse(review_path(worker.core.REAL_GIT).exists())
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main').split()[0], job['sha'])
        self.assertEqual(worker.pr_commit_status('main'), {})


if __name__ == '__main__':
    unittest.main()
