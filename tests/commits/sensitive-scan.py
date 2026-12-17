"""Regression tests use generated credentials and fictional personal records."""

import base64
import binascii
from dataclasses import asdict
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT)]
import importaliases
importaliases.install()

import background_commit as worker
from sensitive_commit_scan import REPORT_FILE, scan_snapshot
from sensitive_scan import ALPHABET, Finding, Location, MAX_BYTES, Scanner, custom_rules, mnemonic_words
from tests.fixtures.background_commit_support import BackgroundCommitFixture


TOKEN_BODY = 'P7qZ8Hs2dW3fNx6YbV4mR9jtAe5uG1CkL0is'
GITHUB = 'ghp_' + TOKEN_BODY
PASSWORD = 'Rain-Cloud_14!north'


def strkey(version, payload=bytes(range(32))):
    raw = bytes([version << 3]) + payload
    return base64.b32encode(raw + binascii.crc_hqx(raw, 0).to_bytes(2, 'little')).decode()


def wallet_key(payload):
    raw = payload + hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    number = int.from_bytes(raw, 'big')
    digits = []
    while number:
        number, index = divmod(number, 58)
        digits.append(ALPHABET[index])
    return ''.join(reversed(digits))


def phrase(payload):
    size = len(payload) // 4
    bits = f'{int.from_bytes(payload, "big"):0{len(payload) * 8}b}'
    bits += f'{hashlib.sha256(payload).digest()[0]:08b}'[:size]
    words = list(mnemonic_words())
    return ' '.join(words[int(bits[index:index + 11], 2)] for index in range(0, len(bits), 11))


class ScannerTests(unittest.TestCase):
    def scan(self, text):
        return Scanner().scan(text.encode() if isinstance(text, str) else text, source=3)

    def assert_rules(self, text, *expected):
        report = self.scan(text)
        actual = {finding.rule for finding in report.findings}
        self.assertTrue(set(expected).issubset(actual), (expected, sorted(actual)))
        return report

    def test_provider_formats_and_generic_entropy(self):
        fixtures = {
            'aws-access-key': 'AKIA' + '7NZ5W49X3D08F2JL',
            'aws-secret-key': 'AWS_SECRET_ACCESS_KEY=' + TOKEN_BODY + 'a3/w',
            'github-token': GITHUB,
            'gitlab-token': 'glpat-' + TOKEN_BODY,
            'slack-token': 'xoxb-8020532101-38179936781-' + TOKEN_BODY[:24],
            'stripe-secret-key': 'sk_live_' + TOKEN_BODY,
            'stripe-test-key': 'sk_test_' + TOKEN_BODY,
            'openai-key': 'sk-proj-' + TOKEN_BODY,
            'anthropic-key': 'sk-ant-api03-' + TOKEN_BODY * 2,
            'google-api-key': 'AIza' + TOKEN_BODY[:35],
            'google-oauth-secret': 'GOCSPX-' + TOKEN_BODY[:28],
            'google-oauth-token': 'ya29.' + TOKEN_BODY,
            'npm-token': 'npm_' + TOKEN_BODY,
            'pypi-token': 'pypi-' + TOKEN_BODY * 2,
            'discord-token': 'M' + TOKEN_BODY[:24] + '.Aa9zP2.' + TOKEN_BODY,
            'sendgrid-token': 'SG.' + TOKEN_BODY[:22] + '.' + (TOKEN_BODY * 2)[:43],
            'shopify-token': 'shpat_' + 'ab234567890d9eabff26fbcdef832d23',
            'generic-secret': 'SERVICE_API_KEY=' + TOKEN_BODY,
        }
        for rule, fixture in fixtures.items():
            with self.subTest(rule=rule):
                self.assert_rules(fixture, rule)
        self.assertFalse(self.scan('API_TOKEN=aaaaaaaaaaaaaaaaaaaaaaaaaaa').findings)

    def test_generic_credential_does_not_flag_runtime_call_assignments(self):
        detector = Scanner()
        for code in ('token = current_work_context.set(work)',
                     'const token = getApplicationRuntimeCredential();',
                     '    session_token = active_window_context.set(work)  # reset handle'):
            with self.subTest(code=code):
                self.assertFalse(detector.scan(code.encode()).findings)
        for text in ('token = current_work_context.set(work',
                     'token: current_work_context.set(work)',
                     'token="current_work_context.set(work)"',
                     '{"token": "aZ0y1b2X3C4v5D6e7F8g9H0j"}',
                     'token = getApplicationRuntimeCredential("aZ0y1b2X3C4v5D6e7F8g9H0j")'):
            with self.subTest(text=text):
                self.assertIn('generic-secret', {entry.rule for entry in detector.scan(text.encode()).findings})
        provider_value = 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789'
        nested = f'token = getApplicationRuntimeCredential("{provider_value}")'
        findings = detector.scan(nested.encode()).findings
        self.assertIn('github-token', {entry.rule for entry in findings})
        self.assertNotIn(provider_value, repr(findings))

    def test_structured_credentials(self):
        basic = base64.b64encode(('fictional-user:' + PASSWORD).encode()).decode()
        jwt_header = base64.urlsafe_b64encode(b'{"alg":"HS256"}').decode().rstrip('=')
        jwt_payload = base64.urlsafe_b64encode(b'{"sub":"fictional"}').decode().rstrip('=')
        jwt = f'{jwt_header}.{jwt_payload}.{TOKEN_BODY}'
        text = '\n'.join([
            json.dumps({'password': PASSWORD, 'client_secret': TOKEN_BODY}),
            'Authorization: Basic ' + basic,
            'Authorization: Bearer ' + TOKEN_BODY,
            'proxy-authorization: Bearer ' + jwt,
            'DB_URL=postgresql://fictional:' + quote(PASSWORD) + '@db.invalid/private',
            '<key>client_secret</key><string>' + TOKEN_BODY + '</string>',
        ])
        self.assert_rules(text, 'oauth-credential', 'password', 'basic-auth', 'bearer-token', 'jwt',
                          'database-uri', 'serialized-credential')
        self.assert_rules('password="sun on fictional hill"', 'password')
        self.assertFalse(self.scan('postgresql://localhost/demo').findings)
        self.assertFalse(self.scan('postgresql://test:${DB_PASSWORD}@db.invalid/db').findings)

    def test_crypto_formats_and_checksums(self):
        key = base64.b64encode(bytes(range(1, 100))).decode()
        for kind in ('OPENSSH PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY',
                     'PGP PRIVATE KEY BLOCK', 'PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'):
            with self.subTest(kind=kind):
                self.assert_rules(f'-----BEGIN {kind}-----\n{key}\n-----END {kind}-----', 'private-key')
        stellar_private = strkey(18)
        self.assert_rules(stellar_private, 'stellar-secret-seed')
        changed = stellar_private[:-1] + ('A' if stellar_private[-1] != 'A' else 'B')
        self.assertFalse(self.scan(changed).findings)
        self.assertFalse(self.scan(strkey(6)).findings)
        self.assertFalse(self.scan(strkey(18, bytes(32))).findings)
        wif = wallet_key(b'\x80' + bytes(range(32)) + b'\x01')
        self.assert_rules(wif, 'wallet-private-key')
        changed_wif = wif[:-1] + ('2' if wif[-1] != '2' else '3')
        self.assertFalse(self.scan(changed_wif).findings)
        self.assert_rules('ETH_PRIVATE_KEY=0x' + bytes(range(32)).hex(), 'raw-signing-key')
        self.assert_rules(json.dumps({'keypair': list(range(64))}), 'keypair-byte-array')
        self.assert_rules(json.dumps({'kty': 'OKP', 'x': TOKEN_BODY, 'crv': 'Ed25519', 'd': TOKEN_BODY}),
                          'jwk-private-key')
        self.assertFalse(self.scan(json.dumps({'kty': 'OKP', 'x': TOKEN_BODY, 'crv': 'Ed25519'})).findings)
        der = bytes.fromhex('302e020100300506032b657004220420') + bytes(range(32))
        self.assert_rules(der, 'binary-private-key')
        self.assert_rules(base64.b64encode(der), 'binary-private-key')

    def test_bip39_vectors_and_near_misses(self):
        for length in (16, 20, 24, 28, 32):
            words = phrase(bytes(range(length)))
            self.assert_rules(words, 'recovery-phrase')
            self.assert_rules(json.dumps({'mnemonic': words.split()}), 'recovery-phrase')
        self.assertFalse(self.scan(phrase(bytes(16))).findings)
        bad = phrase(bytes(range(16))).split()
        del bad[-1]
        self.assertFalse(self.scan(' '.join(bad)).findings)

    def test_fictional_pii_and_financial_fields(self):
        text = '\n'.join([
            'private_email: ada@fictional-scan-fixture.dev', 'mobile_phone: +44 7700 812345',
            'home_address: 27 Imaginary Lane, Storyborough', 'ssn: 457-12-3048',
            'passport_number: F73591264', 'date_of_birth: 1989-04-19', 'patient_name: Ada Storyland',
            'medical_record_id: Z000417', 'card_number: 4929 5000 0000 0017',
            'iban: GB82 WEST 1234 5698 7654 32', 'routing_number: 021000021',
            'checking_account: 710582734', 'cvv: 128',
        ])
        report = self.assert_rules(text, 'private-email', 'international-telephone', 'residential-address',
                                   'us-ssn', 'government-id', 'date-of-birth', 'personal-name', 'medical-id',
                                   'payment-card', 'iban', 'bank-routing-number', 'bank-account-number',
                                   'card-security-code')
        self.assertEqual({'pii', 'financial'}, {finding.category for finding in report.findings})
        self.assertTrue(all(finding.location.source == 3 for finding in report.findings))
        self.assertFalse(self.scan('card_number: 4929 5000 0000 0018').findings)

    def test_public_keys_placeholders_and_intentionally_public_fixtures(self):
        text = '\n'.join([
            'PUBLIC_KEY=' + strkey(6), 'API_KEY=' + strkey(6), 'API_KEY=pk_live_' + TOKEN_BODY,
            'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIVZCSXWJYkT84UxY0zfQ',
            'public_email: press@fictional-scan-fixture.dev', 'public_phone: +1 612-382-9234',
            'support_address: 27 Imaginary Lane, Storyborough', 'author@example.org',
            'phone: (212) 555-0104', 'SSN: 123-45-6789', 'card: 4242 4242 4242 4242',
            'password = "changeme"', 'password = process.env.DB_PASSWORD', 'MY_TOKEN=${MY_TOKEN}',
            'API_KEY=your_api_key', 'PRIVATE_KEY=<redacted>',
            '-----BEGIN PRIVATE KEY-----\n' + 'x' * 48 + '\n-----END PRIVATE KEY-----',
        ])
        self.assertEqual([], self.scan(text).findings)
        self.assert_rules('{"public_email":"press@fictional-scan-fixture.dev",'
                          '"private_email":"ada@fictional-scan-fixture.dev"}', 'private-email')

    def test_unicode_and_obfuscated_email_detection(self):
        self.assert_rules('fixture@例子.公司', 'private-email')
        self.assert_rules('用户@例子.公司', 'private-email')
        self.assert_rules('kontakt@büro.公司', 'private-email')
        self.assert_rules('fictional [at] mailbox [dot] dev', 'obfuscated-email')
        self.assert_rules('ｆｉｃｔｉｏｎａｌ＠ｍａｉｌｂｏｘ．ｄｅｖ', 'private-email')
        self.assertFalse(self.scan('noreply@github.com').findings)
        self.assertFalse(self.scan('123456+fixture@users.noreply.github.com').findings)
        self.assert_rules('noreply@mailbox.dev', 'private-email')

    def test_github_refs_in_documentation_and_workflows_are_not_emails(self):
        for reference in (
            'Pin `actions/checkout@v4.2.0` in the example.',
            'Pin `actions/checkout@v4.2.0-rc.beta` in the example.',
            'Update octo/tools/actions/build@1.2.3-rc.preview before release.',
            '  - uses: "octo/tools/actions/build@release.stable" # pinned',
            '    uses: octo/reusable/.github/workflows/build.yml@release.stable',
        ):
            with self.subTest(reference=reference):
                self.assertFalse(self.scan(reference).findings)

        report = self.scan('Pin `actions/checkout@v4.2.0-rc.beta` and contact ada@fictional-scan-fixture.dev.')
        self.assertEqual(['private-email'], [finding.rule for finding in report.findings])
        self.assert_rules('Contact alerts/build@fictional-scan-fixture.dev.', 'private-email')
        self.assert_rules('Contact alerts/build@1-ops.dev.', 'private-email')

    def test_obfuscated_email_does_not_join_prose_or_match_decimals(self):
        for text in (
            'We met at noon. Please send the draft.',
            'Please send the draft by email at noon.\nThanks again.',
            'We met at\nnoon.\nPlease send the draft.',
            'The total came in at 12.50 today.',
        ):
            with self.subTest(text=text):
                self.assertNotIn('obfuscated-email', {finding.rule for finding in self.scan(text).findings})

        for text in (
            'fictional at mailbox.dev',
            'fictional at mailbox dot dev',
            'fictional (at) team.mailbox (dot) dev',
            'fiktional [at] büro [dot] 公司',
            'fictional [at] mailbox.xn--p1ai',
        ):
            with self.subTest(text=text):
                self.assert_rules(text, 'obfuscated-email')

    def test_international_postal_addresses(self):
        for address in ('123 Fictional Ave.', '12 rue Fictionnelle', 'Musterstraße 12',
                        'PO Box 123', 'address_line_1: 123 Fictional Building'):
            with self.subTest(address=address):
                self.assert_rules(address, 'residential-address')

    def test_encoded_content_and_origin_locations(self):
        blob = ('API_TOKEN=' + TOKEN_BODY).encode()
        for encoding, text in (
            ('base64', base64.urlsafe_b64encode(blob)),
            ('hex', blob.hex().encode()),
            ('url', b'%41%50%49%5F%54%4F%4B%45%4E%3D' + TOKEN_BODY.encode()),
            ('escaped', b'\\u0041PI_TOKEN=' + TOKEN_BODY.encode()),
        ):
            with self.subTest(encoding=encoding):
                report = self.assert_rules(b'nothing\n' + text, 'generic-secret')
                self.assertIn(Location(3, 2, 1, encoding), [item.location for item in report.findings])
        self.assert_rules(('password: ' + PASSWORD).encode('utf-16'), 'password')
        nested = base64.b64encode(base64.b64encode(blob))
        self.assert_rules(nested, 'generic-secret')
        self.assertEqual(self.scan(b'\x00binary').issues, {'unsupported-binary'})
        self.assertEqual(self.scan(b'x' * (MAX_BYTES + 1)).issues, {'file-size-limit'})

    def test_redacted_append_only_report_and_custom_rules(self):
        rules = custom_rules([{'id': 'custom-provider', 'regex': r'CUST:(\w+)', 'group': 1, 'entropy': 3}])
        report = Scanner(rules).scan(f'CUST:{TOKEN_BODY}\n{GITHUB}'.encode())
        detected = next(item for item in report.findings if item.rule == 'github-token')
        self.assertTrue(detected.confirmed_secret)
        self.assertIn('custom.custom-provider', {item.rule for item in report.findings})
        annotation = Finding('likely-test', 'secret', 'low', detected.location, 'contextual')
        merged = report.with_contextual_findings([annotation])
        self.assertIn(detected, merged.findings)
        self.assertIn(annotation, merged.findings)
        self.assertNotIn(TOKEN_BODY, json.dumps([asdict(item) for item in merged.findings]))
        with self.assertRaisesRegex(ValueError, 'Invalid sensitive scan pattern'):
            custom_rules([{'id': 'fixture', 'regex': '('}])


class CommitScanTests(BackgroundCommitFixture):
    def test_off_by_default_and_runs_only_after_local_placeholder(self):
        directory = self.queue()
        with patch.object(worker, 'scan_in_subprocess') as scan:
            worker.work(directory)
        scan.assert_not_called()

        self.git('config', 'sweetiebot.sensitive-scan', 'true')
        fixture = self.repo / '.env.synthetic'
        fixture.write_text('GH_TOKEN=' + GITHUB + '\n')
        self.git('add', fixture.name)
        directory = self.queue(message='', push=True)
        before = self.job(directory)
        self.assertTrue(before['provisional'])
        self.assertNotIn('sensitiveScan', before)
        self.assertFalse((self.repo / '.git' / REPORT_FILE).exists())
        fixture.write_text('GH_TOKEN=redacted\n')
        self.git('add', fixture.name)
        self.git('config', 'sweetiebot.sensitive-scan', 'false')

        with patch.object(worker.core, 'generate_message') as generate, patch.object(worker, 'start_spellcheck') as spellcheck:
            worker.work(directory)
        generate.assert_not_called()
        spellcheck.assert_not_called()
        after = self.job(directory)
        self.assertEqual(after['phase'], 'blocked')
        self.assertEqual(self.git('rev-parse', 'HEAD'), after['sha'])
        self.assertEqual(self.git('ls-remote', 'origin', 'refs/heads/main'), '')
        self.assertEqual(self.git('diff', '--cached', '--name-only'), fixture.name)
        self.assertTrue(any(item['rule'] == 'github-token' for item in after['sensitiveScan']['findings']))
        status = subprocess.check_output([sys.executable, str(ROOT / 'scripts/commits/background.py'), '--status'])
        self.assertIn(b'github-token', status)
        self.assertIn(b'sensitivePushReview', status)
        self.assertNotIn(GITHUB.encode(), status)
        self.assertNotIn(fixture.name.encode(), status)

    def test_empty_parent_and_safe_missing_custom_rules(self):
        self.git('commit', '-qm', 'Synthetic first commit')
        sha = self.git('rev-parse', 'HEAD')
        scan = scan_snapshot(worker.core.REAL_GIT, sha, '', rules_path=str(self.root / 'missing'))
        self.assertEqual(scan['filesScanned'], 1)
        self.assertEqual(scan['issues'], ['custom-rules-unavailable'])
        self.assertFalse(scan['findings'])

    def test_clean_snapshot_keeps_normal_title_generation(self):
        self.git('config', 'sweetiebot.sensitive-scan', 'true')
        directory = self.queue(message='')
        with patch.object(worker.core, 'generate_message', return_value=('🧪 Generated from fixture', '')) as generate:
            worker.work(directory)
        generate.assert_called_once()
        job = self.job(directory)
        self.assertEqual(job['phase'], 'done')
        self.assertEqual(job['sensitiveScan']['findings'], [])
        self.assertEqual(job['sensitiveScan']['issues'], [])
        self.assertEqual(self.git('log', '-1', '--format=%s'), '🧪 Generated from fixture')

    def test_gitleaks_adapter_filters_raw_report_values_and_errors(self):
        self.git('commit', '-qm', 'Synthetic first commit')
        sha = self.git('rev-parse', 'HEAD')
        executable = self.root / 'gitleaks-test'
        metadata = f'{b"fixture-key".hex()}\t{b"story.txt".hex()}\t1\t4'
        executable.write_text(f'''#!/bin/sh
while [ "$1" != "--report-path" ]; do shift; done
printf "%s\\n" '{metadata}' > "$2"
echo {TOKEN_BODY}
echo {TOKEN_BODY} >&2
exit 42
''')
        executable.chmod(0o700)
        report = scan_snapshot(worker.core.REAL_GIT, sha, '', gitleaks=str(executable))
        self.assertEqual(report['issues'], ['gitleaks-incomplete'])
        self.assertEqual(report['findings'][0]['rule'], 'gitleaks.fixture-key')
        self.assertNotIn(TOKEN_BODY, json.dumps(report))
        executable.write_text(f'#!/bin/sh\necho {TOKEN_BODY} >&2\nexit 1\n')
        report = scan_snapshot(worker.core.REAL_GIT, sha, '', gitleaks=str(executable))
        self.assertEqual(report['issues'], ['gitleaks-unavailable'])
        self.assertNotIn(TOKEN_BODY, json.dumps(report))


if __name__ == '__main__':
    unittest.main()
