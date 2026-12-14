"""Scoped policy, settings, and publication regressions with fictional data."""

import hashlib
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT)]
import importaliases
importaliases.install()

import unittest
from unittest.mock import patch

import configurator
from push_protection import assess, publication_environment, read_review, review_action, review_path, run_git_push
from sensitive_policy import POLICY_KEY, destination_scopes, parse_policies, resolve_policy
from sensitive_policy_settings import render_policy_settings
from tests.fixtures.background_commit_support import BackgroundCommitFixture
from tests.fixtures.configurator_support import form_values


ADDRESS = 'public@fictional-office.org'
CONTRIBUTOR = 'Approved Contributor <contributor@fictional-office.org>'
PASSWORD = 'Fixture_Policy-Key48!'
REPO = 'github.com/fictional/office'


class PolicyTests(unittest.TestCase):
    def resolve(self, config, url='git@github.com:Fictional/Office.git', **defaults):
        return resolve_policy(json.dumps(config), destination_scopes(url), **defaults)

    def test_fixture_digests_require_repository_scope_and_exact_sha256(self):
        digest = 'a' * 64
        for scope in ('global', 'public', 'organization'):
            layer = {'syntheticFixtureDigests': [digest]}
            if scope == 'organization':
                layer = {'github.com/fictional': layer}
            with self.subTest(scope=scope), self.assertRaises(ValueError):
                self.resolve({scope: layer})
        with self.assertRaises(ValueError):
            self.resolve({'repository': {REPO: {'syntheticFixtureDigests': ['a' * 40]}}})
        self.assertEqual({digest.encode()}, self.resolve({
            'repository': {REPO: {'syntheticFixtureDigests': [digest]}}
        }).fixture_digests)
        settings = render_policy_settings({})
        self.assertIn('Approved synthetic fixture SHA-256 digests', settings)
        self.assertIn('Add digest from file', settings)

    def test_priority_public_floor_and_a_separate_private_destination(self):
        config = {
            'global': {'credentials': False, 'pii': False, 'enforcement': 'audit', 'textModel': 'fixture-text'},
            'organization': {'github.com/fictional': {'images': False, 'documents': False}},
            'repository': {
                REPO: {'images': True, 'enforcement': 'review', 'textModel': '', 'visibility': 'public'},
                'github.com/fictional/internal': {'visibility': 'private', 'visionModel': 'fixture-vision'}
            },
            'public': {'credentials': True, 'pii': True, 'enforcement': 'block', 'documents': True}
        }
        public = self.resolve(config)
        self.assertEqual((public.credentials, public.pii, public.images, public.documents), (True, True, True, True))
        self.assertEqual((public.enforcement, public.textModel, public.strict_public), ('block', '', True))
        private = self.resolve(config, 'https://github.com/fictional/internal')
        self.assertEqual((private.credentials, private.pii, private.images, private.documents), (False, False, False, False))
        self.assertEqual((private.enforcement, private.textModel, private.visionModel), ('audit', 'fixture-text', 'fixture-vision'))
        self.assertTrue(self.resolve(config, 'https://github.com/unrelated/unknown.git').strict_public)
        self.assertTrue(self.resolve(config, '/tmp/synthetic-only').strict_public)
        self.assertEqual(destination_scopes('ssh://git@github.com:22/Fictional/Office.git'),
                         destination_scopes('https://git@github.com:443/fictional/office'))
        self.assertNotEqual(destination_scopes('git@forge.invalid:Owner/Repo'),
                            destination_scopes('git@forge.invalid:owner/repo'))

    def test_exact_scope_allowlist_and_custom_detectors(self):
        config = {'organization': {'github.com/fictional': {
            'credentials': False, 'publicEmails': [ADDRESS], 'contributorIdentities': [CONTRIBUTOR],
            'customPatterns': [{'id': 'fixture', 'regex': 'Fictional-Record-[0-9]{5}'}]}},
            'public': {'pii': True}}
        content = '\n'.join([ADDRESS, 'Elsewhere <public+different@fictional-office.org>', CONTRIBUTOR,
            'Different Person <contributor@fictional-office.org>', 'public email: staff@fictional-office.org',
            'password=' + PASSWORD, 'Fictional-Record-92857']).encode()
        findings = self.resolve(config).scanner().scan(content).findings
        self.assertEqual({(item.rule, item.location.line) for item in findings},
                         {('private-email', 2), ('private-email', 4), ('private-email', 5), ('custom.fixture', 7)})
        elsewhere = self.resolve(config, 'https://github.com/unrelated/office')
        self.assertTrue(any(item.rule == 'private-email' and item.location.line == 1
                            for item in elsewhere.scanner().scan(content).findings))
        independent = self.resolve({'global': {'pii': False, 'publicEmails': [ADDRESS]}})
        check = independent.scanner().scan(f'{ADDRESS}\npassword={PASSWORD}'.encode())
        self.assertEqual({finding.category for finding in check.findings}, {'secret'})

    def test_settings_validation_and_rendering(self):
        for invalid in [
            {'global': {'publicEmails': ['*@fictional-office.org']}},
            {'global': {'textModel': 'fixture:cloud'}},
            {'public': {'credentials': False}},
            {'public': {'textModel': ''}},
            {'public': {'enforcement': 'audit'}},
            {'repository': {'https://github.com/owner/repo': {}}},
            {'organization': {'github.com/owner': {'visibility': 'private'}}},
            {'global': {'prohibitedExtensions': ['*.fixture']}},
            {'global': {'prohibitedDirectories': ['exports/internal']}},
            {'global': {'maxFileBytes': True}},
            {'public': {'maxPathBytes': 261}},
        ]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                parse_policies(json.dumps(invalid))
        raw = json.dumps({'repository': {'GitHub.com/Fictional/Office.git': {
            'contributorIdentities': [CONTRIBUTOR], 'visibility': 'public'}}})
        values = form_values()
        values['sensitiveContentPolicies'] = [raw]
        saved = configurator.parse_submission(values)
        self.assertEqual(list(json.loads(saved['sensitiveContentPolicies'])['repository']), [REPO])
        rendered = render_policy_settings(saved['sensitiveContentPolicies'])
        self.assertIn('Add organization policy', rendered)
        self.assertIn('Add repository policy', rendered)
        self.assertIn('Maximum file size (bytes)', rendered)
        self.assertIn('Additional prohibited directories', rendered)
        self.assertIn('&lt;contributor@', rendered)
        self.assertNotIn(CONTRIBUTOR, rendered)
        self.assertNotIn('untrusted-garbage', render_policy_settings('untrusted-garbage'))
        del values['sensitiveContentPolicies']
        with patch.object(configurator, 'read_git_string', return_value=raw):
            older_form = configurator.parse_submission(values)
        self.assertEqual(older_form['sensitiveContentPolicies'], saved['sensitiveContentPolicies'])

    def test_file_policy_scopes_only_add_restrictions_or_lower_limits(self):
        config = {'global': {'prohibitedExtensions': ['.BACKUP'], 'maxPathBytes': 180},
                  'organization': {'github.com/fictional': {'prohibitedDirectories': ['exports']}},
                  'repository': {REPO: {'maxPathBytes': 220, 'maxFileBytes': 2048}},
                  'public': {'maxFileBytes': 1024}}
        policy = self.resolve(config)
        self.assertEqual((policy.maxPathBytes, policy.maxFileBytes), (180, 1024))
        self.assertTrue({'.key', '.backup'} <= set(policy.prohibitedExtensions))
        self.assertTrue({'.ssh', 'exports'} <= set(policy.prohibitedDirectories))


class PolicyPublicationTests(BackgroundCommitFixture):
    def setUp(self):
        super().setUp()
        self.policy_env = patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(self.root / 'global-git-config')})
        self.policy_env.start()
        self.addCleanup(self.policy_env.stop)

    def policy(self, options):
        self.git('config', '--global', POLICY_KEY, json.dumps(options))

    def push(self):
        return run_git_push('/usr/bin/git', ['push', 'origin', 'main'], capture_output=True, text=True)

    def fixture_commit(self):
        (self.repo / 'fixture.txt').write_text('password=' + PASSWORD + '\n' + ADDRESS)
        self.git('add', 'fixture.txt')
        self.git('commit', '-qm', 'Fictional policy fixture')

    def test_fixture_header_requires_approved_contents_and_destination(self):
        marker = b'# sweetiebot/artificial-stable\n'
        approved = marker + f'password={PASSWORD}\n'.encode()
        unmarked = f'password={PASSWORD}\n'.encode()
        old_marker = b'# sweetiebot: synthetic-fixture\n' + unmarked
        scopes = destination_scopes('git@github.com:fictional/office.git')
        _, env = publication_environment()
        fixture = self.repo / 'fixture.py'
        fixture.write_bytes(approved)
        self.git('add', fixture.name)
        self.git('commit', '-qm', 'Marked synthetic fixture')
        original = self.git('rev-parse', 'HEAD').encode()

        def scan(commit, destination=scopes, excluded=()):
            return assess('/usr/bin/git', (commit,), excluded, env, destination)

        self.assertEqual(['password'], [row['rule'] for row in scan(original)['findings']])
        self.policy({'repository': {REPO: {'syntheticFixtureDigests': [
            hashlib.sha256(content).hexdigest() for content in (approved, unmarked, old_marker)
        ]}}})
        self.assertEqual([], scan(original)['findings'])
        other = destination_scopes('git@github.com:fictional/elsewhere.git')
        self.assertEqual(['password'], [row['rule'] for row in scan(original, other)['findings']])

        for content in (approved + b'# An edit changes the approved digest.\n', unmarked, old_marker):
            fixture.write_bytes(content)
            self.git('add', fixture.name)
            self.git('commit', '-qm', 'Change fixture bytes')
            revision = self.git('rev-parse', 'HEAD').encode()
            self.assertTrue(scan(revision, excluded=(original,))['findings'])
            original = revision

        (self.repo / '.env').write_bytes(approved)
        self.git('add', '.env')
        self.git('commit', '-qm', 'Exercise file policy with approved fixture bytes')
        revision = self.git('rev-parse', 'HEAD').encode()
        self.assertEqual('block', scan(revision, excluded=(original,))['enforcement'])

    def test_audit_allows_findings_but_rejects_incomplete_coverage(self):
        self.policy({'global': {'enforcement': 'audit', 'publicEmails': [ADDRESS]}})
        self.fixture_commit()
        self.assertEqual(self.push().returncode, 0)
        review = read_review(review_path('/usr/bin/git'))
        self.assertEqual(review['enforcement'], 'audit')
        self.assertEqual({finding['category'] for finding in review['findings']}, {'secret'})
        self.assertNotIn(PASSWORD, json.dumps(review))
        self.assertNotIn(ADDRESS, json.dumps(review))
        with self.assertRaisesRegex(RuntimeError, 'can be authorized'):
            review_action('/usr/bin/git', 'authorize', review['id'])

        (self.repo / 'opaque.bin').write_bytes(b'\0opaque fixture')
        self.git('add', 'opaque.bin')
        self.git('commit', '-qm', 'Opaque policy fixture')
        failure = self.push()
        self.assertNotEqual(failure.returncode, 0)
        self.assertIn('unsupported-binary', failure.stderr)

    def test_stricter_policy_invalidates_existing_bypass(self):
        self.fixture_commit()
        self.assertNotEqual(self.push().returncode, 0)
        path = review_path('/usr/bin/git')
        review = read_review(path)
        review_action('/usr/bin/git', 'authorize', review['id'])
        self.policy({'public': {'enforcement': 'block'}})
        self.assertNotEqual(self.push().returncode, 0)
        updated = read_review(path)
        self.assertEqual(updated['enforcement'], 'block')
        self.assertNotEqual(review['id'], updated['id'])
        with self.assertRaisesRegex(RuntimeError, 'can be authorized'):
            review_action('/usr/bin/git', 'authorize', updated['id'])
        self.assertFalse(self.git('ls-remote', 'origin', 'refs/heads/main'))

    def test_strict_public_policy_accepts_only_approved_git_identity(self):
        self.git('config', 'user.name', 'Approved Contributor')
        self.git('config', 'user.email', 'contributor@fictional-office.org')
        self.git('commit', '-qm', 'Fictional contribution')
        self.policy({'public': {'enforcement': 'block'}})
        self.assertNotEqual(self.push().returncode, 0)
        self.policy({'public': {'enforcement': 'block', 'contributorIdentities': [CONTRIBUTOR]}})
        self.assertEqual(self.push().returncode, 0)

    def test_independent_media_and_credential_switches_in_actual_push(self):
        (self.repo / 'photo.png').write_bytes(b'\x89PNG\r\n\x1a\ninvalid synthetic image')
        self.fixture_commit()
        self.git('add', 'photo.png')
        self.git('commit', '-qm', 'Fictional image fixture')
        self.policy({'global': {'credentials': False, 'pii': False, 'images': False, 'documents': True}})
        self.assertEqual(self.push().returncode, 0)
        (self.repo / 'locked.doc').write_bytes(b'\0synthetic unsupported document')
        self.git('add', 'locked.doc')
        self.git('commit', '-qm', 'Fictional document fixture')
        blocked = self.push()
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn('unsupported-document', blocked.stderr)
        self.policy({'global': {'credentials': False, 'pii': False, 'documents': False}})
        self.assertEqual(self.push().returncode, 0)


if __name__ == '__main__':
    unittest.main()
