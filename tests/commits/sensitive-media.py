"""Media regressions use synthetic document records, barcodes, and metadata."""

import base64
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import time
import unittest
from unittest.mock import patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT)]
import importaliases
importaliases.install()

import background_commit as worker
from push_protection import (ProtectionIncomplete, assess, publication_environment, read_review, review_path,
                             verify_outgoing)
from sensitive_commit_scan import MAX_FILES, scan_snapshot, scan_in_subprocess
from sensitive_media import NativeMedia, Visual, scan_media, scan_visuals
from sensitive_scan import Finding, Location, Report, Scanner
from tests.fixtures.background_commit_support import BackgroundCommitFixture

PREVIEW = 'ZmFrZS1pbWFnZS1maXh0dXJl'
MODEL = 'local-reader:3b'
ENDPOINT = 'http://127.0.0.1:11434'
TOKEN = 'Fixture-Password_49!'
GPS_COORDINATES = '23.452, -82.137'


def office(parts):
    buffer = BytesIO()
    with ZipFile(buffer, 'w') as archive:
        for name, contents in parts.items():
            archive.writestr(name, contents)
    return buffer.getvalue()


def vision_reply(labels):
    return {'done': True, 'message': {'content': json.dumps({'kinds': labels})}}


class MediaTests(BackgroundCommitFixture):
    def test_pdf_encoded_stream_is_excluded_without_skipping_document_content(self):
        # ASCII85-encoded zlib data containing an accidental email-shaped match.
        stream = rb'GaoF(W3#i@2JT.Mn!A55R1[KBXuBLc\T$XKs0cgEZgWLr!>0emR/~>'
        offset = b'0000000019 00000 n \n'
        self.assertEqual([item.rule for item in Scanner().scan(stream).findings], ['private-email'])
        self.assertEqual([item.rule for item in Scanner().scan(offset).findings], ['payment-card'])
        payload = (
            b'%%PDF-1.4\n1 0 obj\n<< /Filter [/ASCII85Decode /FlateDecode] /Length %d >>\nstream\n'
            % len(stream)
            + stream + b'\nendstream\nendobj\nxref\n1 1\n' + offset + b'trailer << /Size 2 >>\n%%EOF\n'
        )
        (self.repo / 'record.pdf').write_bytes(payload)
        self.git('add', 'record.pdf')
        self.git('commit', '-qm', 'Capture synthetic compressed PDF')
        sha = self.git('rev-parse', 'HEAD')
        _, env = publication_environment()
        extraction = {'pages': [{'number': 1, 'text': 'records@fictional-office.org',
                                 'ocr': 'billing@fictional-office.org'}]}
        with patch('sensitive_media.NativeMedia.extract', return_value=extraction) as extract:
            snapshot = scan_snapshot('/usr/bin/git', sha, '')
            publication = assess('/usr/bin/git', (sha.encode(),), (), env)
        self.assertEqual([call.args for call in extract.call_args_list], [('pdf', payload)] * 2)
        for report in (snapshot, publication):
            self.assertEqual(report['issues'], [])
            self.assertEqual([(item['rule'], item['location']['page'], item['location']['encoding'])
                              for item in report['findings']],
                             [('private-email', 1, 'pdf-text'), ('private-email', 1, 'ocr')])

        trailing_text = payload + b'notes@fictional-office.org\n'
        finding, = Scanner().scan(trailing_text).findings
        self.assertEqual((finding.rule, finding.location.line, finding.location.column),
                         ('private-email', payload.count(b'\n') + 1, 1))

    def test_native_batches_scan_late_pages_and_stream_all_previews(self):
        responses = []
        for offset in range(0, 17, 4):
            pages = [{'number': number, 'ocr': 'contact@fictional-office.org', 'image': PREVIEW}
                     for number in range(offset + 1, min(offset + 5, 18))]
            result = {'pages': pages}
            if offset + 4 < 17:
                result['nextOffset'] = offset + 4
            responses.append(result)
        report = Report()
        batches = []

        def consume(documents, visuals):
            batches.append(([item.location.page for item in documents],
                            [item.location.page for item in visuals]))

        with patch('sensitive_media.NativeMedia.extract', side_effect=responses) as extract:
            docs, visuals = scan_media([(1, 'pdf', b'%PDF-1.4', b'fixture')], Scanner(), report,
                                       contextual=True, vision=True, exhaustive=True, consume=consume)
        self.assertEqual([call.kwargs.get('offset', 0) for call in extract.call_args_list], [0, 4, 8, 12, 16])
        self.assertEqual([page for _, images in batches for page in images], list(range(1, 18)))
        self.assertEqual([page for texts, _ in batches for page in texts], list(range(1, 18)))
        self.assertEqual((docs, visuals), ([], []))
        self.assertEqual(report.issues, set())
        self.assertEqual({item.location.page for item in report.findings if item.rule == 'private-email'},
                         set(range(1, 18)))

    def test_ocr_continues_beyond_previous_media_file_count(self):
        report = Report()
        extraction = {'pages': [{'number': 1, 'ocr': 'contact@fictional-office.org'}]}
        with patch('sensitive_media.NativeMedia.extract', return_value=extraction) as extract:
            scan_media([(source, 'image', b'fixture', b'fixture') for source in range(1, 31)],
                       Scanner(), report, exhaustive=True)
        self.assertEqual(extract.call_count, 30)
        self.assertEqual(report.issues, set())
        self.assertEqual({item.location.source for item in report.findings if item.rule == 'private-email'},
                         set(range(1, 31)))

    def test_pdf_helper_failure_retries_text_only_and_marks_vision_incomplete(self):
        path = self.repo / 'fictional-passport.pdf'
        path.write_bytes(b'%PDF-1.4\nFictional content rendered by the mock helper')
        self.git('add', path.name)
        self.git('commit', '-qm', 'Capture a fictional passport PDF')
        sha = self.git('rev-parse', 'HEAD')
        native = NativeMedia(self.root / 'media-runtime', time.monotonic() + 30, False)
        partial = {'pages': [{'number': 1, 'text': 'Passport\nNationality\nDate of birth'}],
                   'author': True, 'visionIncomplete': True}
        failure = subprocess.CalledProcessError(-6, ['synthetic-helper'])
        with (
            patch.object(native, 'executable', return_value='/synthetic-helper'),
            patch.object(native, 'run_extractor', side_effect=[failure, partial]) as extract,
            patch('sensitive_media.NativeMedia', return_value=native),
        ):
            result = scan_snapshot('/usr/bin/git', sha, '')
        self.assertEqual([c.args[0] for c in extract.call_args_list],
                         [['/synthetic-helper', 'pdf'], ['/synthetic-helper', 'pdf', '--pdf-text-only']])
        self.assertEqual(result['issues'], ['media-vision-incomplete'])
        self.assertTrue({'passport', 'document-author-metadata'} <= {f['rule'] for f in result['findings']})

    def test_partial_native_vision_preserves_ocr_email_findings_and_blocks_publication(self):
        address = 'records@fictional-office.org'
        path = self.repo / 'fictional-photo.jpg'
        path.write_bytes(b'\xff\xd8\xffFictional image without embedded text')
        self.git('add', path.name)
        self.git('commit', '-qm', 'Capture a fictional photo')
        sha = self.git('rev-parse', 'HEAD')
        payload = f"refs/heads/main {sha} refs/heads/main {'0' * len(sha)}\n".encode()
        extraction = {'pages': [{'number': 1, 'ocr': 'Private contact ' + address}],
                      'visionIncomplete': True}
        with patch('sensitive_media.NativeMedia.extract', return_value=extraction):
            with self.assertRaisesRegex(ProtectionIncomplete, 'media-vision-incomplete'):
                verify_outgoing('/usr/bin/git', str(self.root / 'remote'), payload)
        report = read_review(review_path('/usr/bin/git'))
        self.assertEqual(report['issues'], ['media-vision-incomplete'])
        finding = next(item for item in report['findings'] if item['rule'] == 'private-email')
        self.assertEqual(finding['location']['encoding'], 'image-ocr')
        self.assertNotIn(address, json.dumps(report))

    def test_pdf_images_and_metadata_are_scanned_from_captured_commit(self):
        pdf = self.repo / 'record.pdf'
        jpg = self.repo / 'photo.jpg'
        pdf.write_bytes(b'%PDF-1.4\nSynthetic PDF fixture')
        jpg.write_bytes(b'\xff\xd8\xffSynthetic photograph fixture')
        self.git('add', 'record.pdf', 'photo.jpg')
        self.git('commit', '-qm', 'Capture fictional media')
        sha = self.git('rev-parse', 'HEAD')
        pdf.write_bytes(b'Worktree edit must not be examined')
        responses = [
            {'pages': [{'number': 1, 'ocr': 'Passport\nNationality\nDate of birth'}],
             'gps': True, 'author': True, 'metadata': [GPS_COORDINATES]},
            {'pages': [{'number': 2, 'text': 'Bank statement\nOpening balance',
                        'ocr': 'Medical record\nPatient diagnosis',
                        'barcodes': [f'WIFI:T:WPA;S:Example Router;P:{TOKEN};;', 'https://example.org/info',
                                     'https://fictional.invalid/login?access_token=fixture-authentication-value']}],
             'author': True},
        ]
        with patch('sensitive_media.NativeMedia.extract', side_effect=responses) as extract:
            report = scan_snapshot(worker.core.REAL_GIT, sha, '')
        self.assertEqual([call.args[0] for call in extract.call_args_list], ['image', 'pdf'])
        self.assertIn(b'Synthetic PDF fixture', extract.call_args_list[-1].args[1])
        indexed = {(item['rule'], item['location']['source'], item['location']['page'])
                   for item in report['findings']}
        self.assertTrue({('gps-metadata', 1, None), ('passport', 1, 1), ('financial-statement', 2, 2),
                         ('medical-record', 2, 2), ('barcode-credential', 2, 2),
                         ('document-author-metadata', 2, None)}.issubset(indexed))
        self.assertFalse(report['issues'])
        self.assertTrue(report['mediaDetected'])
        serialized = json.dumps(report)
        for raw in (GPS_COORDINATES, TOKEN, 'Example Router', 'record.pdf', 'fixture-authentication-value'):
            self.assertNotIn(raw, serialized)

    def test_office_extracts_metadata_text_and_embedded_images_without_following_links(self):
        raw = office({
            'word/document.xml': ('<w:p xmlns:w="urn:fixture"><w:r><w:t>pass</w:t></w:r>'
                                  f'<w:r><w:t>word={TOKEN}</w:t></w:r></w:p>'),
            'docProps/core.xml': '<core xmlns:d="urn:fixture"><d:creator>Made Up Author</d:creator></core>',
            'word/media/image.png': b'\x89PNG\r\n\x1a\nfictional image fixture',
            'word/_rels/document.xml.rels': '<Relationships><Relationship Target="https://example.invalid/never-fetch"/></Relationships>',
            '../../unsafe.png': b'never written',
        })
        (self.repo / 'contract.docx').write_bytes(raw)
        self.git('add', 'contract.docx')
        self.git('commit', '-qm', 'Capture synthetic document')
        sha = self.git('rev-parse', 'HEAD')
        extraction = {'pages': [{'number': 1, 'ocr': 'Driver license\nDate of birth\nExpiration',
                                 'image': PREVIEW}]}
        with patch('sensitive_media.NativeMedia.extract', return_value=extraction) as extract, \
             patch('sensitive_media.LocalOllama.request', side_effect=[
                 {'models': [{'name': MODEL}]},
                 {'capabilities': ['vision'], 'model_info': {'fixture': True}},
                 vision_reply(['identification-card']),
             ]) as request:
            report = scan_snapshot(worker.core.REAL_GIT, sha, '', vision_model=MODEL, endpoint=ENDPOINT)
        self.assertEqual(extract.call_count, 1)
        self.assertEqual(extract.call_args.args[0], 'image')
        self.assertFalse(report['issues'])
        self.assertEqual({item['rule'] for item in report['findings']}, {
            'password', 'document-author-metadata', 'drivers-license', 'identification-card',
        })
        row = next(item for item in report['findings'] if item['rule'] == 'identification-card')
        self.assertEqual(row['origin'], 'contextual')
        self.assertEqual(row['location']['encoding'], 'embedded-vision')
        self.assertEqual(row['location']['page'], 1)
        payload = request.call_args_list[-1].args[1]
        self.assertEqual(payload['model'], MODEL + ':local')
        self.assertEqual(payload['messages'][1]['images'], [PREVIEW])
        for raw in (TOKEN, 'Made Up Author', PREVIEW):
            self.assertNotIn(raw, json.dumps(report))

    def test_untrusted_office_xml_does_not_expand_entities(self):
        raw = office({'content.xml': '<!DOCTYPE data [<!ENTITY fixture "text">]><data>&fixture;</data>'})
        (self.repo / 'contract.odt').write_bytes(raw)
        self.git('add', 'contract.odt')
        self.git('commit', '-qm', 'Capture synthetic document')
        report = scan_snapshot(worker.core.REAL_GIT, self.git('rev-parse', 'HEAD'), '')
        self.assertEqual(report['issues'], ['media-extraction-incomplete'])
        self.assertFalse(report['findings'])

    def test_contextual_results_map_back_to_the_original_pdf_page(self):
        self.git('commit', '-qm', 'Base synthetic text')
        (self.repo / 'messages.pdf').write_bytes(b'%PDF-1.4\nSynthetic conversations fixture')
        self.git('add', 'messages.pdf')
        self.git('commit', '-qm', 'Capture fictional messages')
        extraction = {'pages': [{'number': 3, 'ocr': 'Sensitive fictional conversation'}]}
        classified = Finding('private-correspondence', 'pii', 'medium',
                             Location(MAX_FILES + 1, 1, 1), 'contextual')
        with patch('sensitive_media.NativeMedia.extract', return_value=extraction), \
             patch('sensitive_commit_scan.classify', return_value=([classified], set())) as classify:
            report = scan_snapshot(worker.core.REAL_GIT, self.git('rev-parse', 'HEAD'), self.git('rev-parse', 'HEAD^'),
                                   contextual_model=MODEL, endpoint=ENDPOINT)
        self.assertEqual(classify.call_args.args[0], [(MAX_FILES + 1, 'Sensitive fictional conversation')])
        result, = report['findings']
        self.assertEqual(result['location'], {'source': 1, 'line': 1, 'column': 1, 'encoding': 'ocr', 'page': 3})
        self.assertNotIn('Sensitive fictional conversation', json.dumps(report))

    def test_media_does_not_shadow_text_secrets_or_cryptographic_key_extensions(self):
        pem = base64.b64encode(bytes(range(1, 65))).decode()
        (self.repo / 'synthetic.key').write_text(
            f'-----BEGIN PRIVATE KEY-----\n{pem}\n-----END PRIVATE KEY-----\n')
        (self.repo / 'mislabeled.jpg').write_text('password=' + TOKEN + '\n')
        self.git('add', 'synthetic.key', 'mislabeled.jpg')
        self.git('commit', '-qm', 'Capture synthetic key and mislabeled data')
        with patch('sensitive_media.NativeMedia.extract', return_value={'incomplete': True}):
            report = scan_snapshot(worker.core.REAL_GIT, self.git('rev-parse', 'HEAD'), '')
        self.assertEqual({item['rule'] for item in report['findings']}, {'private-key', 'password'})
        self.assertEqual(report['issues'], ['media-extraction-incomplete'])

    def test_background_captures_vision_model_and_keeps_other_ai_off_media(self):
        self.git('config', 'sweetiebot.sensitive-scan', 'true')
        with patch.object(worker.core, 'git_config_string', side_effect=lambda key, default: (
                MODEL if key == 'sweetiebot.sensitive-scan-vision-model' else default)):
            directory = self.queue(message='')
        self.assertEqual(self.job(directory)['sensitive_vision_model'], MODEL)
        with patch.object(worker, 'scan_in_subprocess', return_value={
            'findings': [], 'issues': [], 'mediaDetected': True,
        }) as scan, patch.object(worker.core, 'generate_message') as title, \
                patch.object(worker, 'start_spellcheck') as spellcheck:
            worker.work(directory)
        self.assertEqual(scan.call_args.args[4], MODEL)
        title.assert_not_called()
        spellcheck.assert_not_called()
        self.assertEqual(self.job(directory)['phase'], 'done')


class VisionSafetyTests(unittest.TestCase):
    def test_visual_model_must_be_local_and_vision_capable(self):
        target = Visual(Location(1, 1, 1, 'vision', 1), PREVIEW)
        report = Report([Finding('gps-metadata', 'pii', 'high', Location(1, 1, 1, 'metadata'))])
        with patch('sensitive_media.LocalOllama.request', side_effect=[
            {'models': [{'name': MODEL}]},
            {'capabilities': ['completion'], 'model_info': {'fixture': True}},
        ]) as request:
            scan_visuals([target], MODEL, ENDPOINT, None, report)
        self.assertEqual(report.issues, {'vision-model-not-local'})
        self.assertEqual(len(report.findings), 1)
        self.assertEqual([call.args[0] for call in request.call_args_list], ['/api/tags', '/api/show'])

    def test_vision_response_cannot_persist_model_generated_values(self):
        target = Visual(Location(1, 1, 1, 'vision', 1), PREVIEW)
        report = Report()
        with patch('sensitive_media.LocalOllama.request', side_effect=[
            {'models': [{'name': MODEL}]},
            {'capabilities': ['vision'], 'model_info': {'fixture': True}},
            vision_reply([TOKEN]),
            vision_reply(['private-conversation']),
        ]):
            scan_visuals([target, target], MODEL, ENDPOINT, None, report)
        self.assertEqual(report.issues, {'vision-response-invalid'})
        self.assertEqual([item.rule for item in report.findings], ['private-conversation'])

    def test_scan_timeout_uses_latest_complete_media_checkpoint(self):
        import subprocess
        lines = [
            {'scanStage': 'media', 'findings': [], 'issues': []},
            {'scanStage': 'vision', 'findings': [{'rule': 'gps-metadata'}], 'issues': []},
        ]
        output = ('\n'.join(json.dumps(line) for line in lines) + '\n{"unfinished"').encode()
        with patch('sensitive_commit_scan.subprocess.run',
                   side_effect=subprocess.TimeoutExpired(['worker'], 1, output=output)):
            result = scan_in_subprocess('worker.py', 'a' * 40, '', vision_model=MODEL)
        self.assertEqual(result['findings'], [{'rule': 'gps-metadata'}])
        self.assertEqual(result['issues'], ['vision-time-limit'])
        self.assertNotIn('scanStage', result)


if __name__ == '__main__':
    unittest.main()
