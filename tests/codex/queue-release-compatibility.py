"""Regression coverage for the real-release compatibility CI entry point."""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
spec = importlib.util.spec_from_file_location('queue_release_check', ROOT / 'scripts/ci/check-codex-queue-compatibility.py')
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)
from tests.codex.queued_edit import INLINE_STORE, ROWS


CLIPBOARD = (
    'function connect(f,R,register,queue,options){'
    'const setup=(()=>()=>f.setSubmitShortcutOverride(null));'
    'const deps=[f];(0,R.useLayoutEffect)(setup,deps);'
    'register(`composer.queue`,queue,options);}'
    'class Editor{constructor(){this.dictation=new Dictation(x,()=>this.isInputActive)}}'
    'const placeholder={id:`composer.placeholder.localFollowUp.locally`};'
)


class QueueReleaseCompatibilityTests(unittest.TestCase):
    def fixture(self, directory, store=INLINE_STORE, rows=ROWS, clipboard=CLIPBOARD):
        extension = Path(directory) / 'extensions/openai.chatgpt-1.2.3'
        assets = extension / 'webview/assets'
        assets.mkdir(parents=True)
        (extension / 'package.json').write_text(json.dumps({
            'publisher': 'OpenAI', 'name': 'chatgpt', 'version': '1.2.3'}))
        (assets / 'native-store.js').write_text(store)
        (assets / 'native-rows.js').write_text(rows)
        (assets / 'native-clipboard.js').write_text(clipboard)
        return extension

    def run_probe(self, directory):
        report = Path(directory) / 'artifacts/report.json'
        with redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()):
            result = probe.main(['--extensions-dir', str(Path(directory) / 'extensions'),
                                 '--channel', 'pre-release', '--report', str(report)])
        return result, json.loads(report.read_text())

    def test_real_bundle_contract_passes_without_changing_the_input(self):
        with TemporaryDirectory() as directory:
            extension = self.fixture(directory)
            before = {path: path.read_bytes() for path in extension.rglob('*') if path.is_file()}
            result, report = self.run_probe(directory)
            self.assertEqual(result, 0)
            self.assertEqual(report['status'], 'passed')
            self.assertEqual(report['version'], '1.2.3')
            self.assertEqual(report['channel'], 'pre-release')
            self.assertEqual({entry['adapter'] for entry in report['assets']}, {'store', 'rows', 'clipboard'})
            self.assertTrue(all(len(entry['sha256']) == 64 for entry in report['assets']))
            self.assertTrue(all(path.read_bytes() == data for path, data in before.items()))

    def test_async_bundles_and_double_quoted_native_messages(self):
        with TemporaryDirectory() as directory:
            extension = self.fixture(directory)
            assets = extension / 'webview/assets'
            chunks = assets / 'async'
            chunks.mkdir()
            for path in assets.glob('*.js'):
                source = path.read_text().replace(chr(96), '"')
                if path.name == 'native-store.js':
                    source = source.replace('manager(scope,host)', 'manager(host)')
                if path.name == 'native-clipboard.js':
                    source += ('const attrs={"data-composer-navigation-target":"reasoning",'
                               '"data-selected-reasoning-effort":"medium"};')
                (chunks / path.name).write_text(source)
                path.unlink()
            # A localization chunk is not a native queued-message component.
            (chunks / 'translations.js').write_text(
                'const translation={id:"composer.queuedMessage.preview.trigger.label",defaultMessage:"Preview"};')
            before = {path: path.read_bytes() for path in extension.rglob('*') if path.is_file()}
            result, report = self.run_probe(directory)
            self.assertEqual(result, 0, report)
            self.assertEqual({entry['adapter'] for entry in report['assets']}, {'store', 'rows', 'clipboard'})
            self.assertTrue(all(path.read_bytes() == data for path, data in before.items()))

    def test_native_rows_without_default_message_still_pass(self):
        with TemporaryDirectory() as directory:
            extension = self.fixture(directory, rows=ROWS.replace(',defaultMessage:`Preview`', ''))
            before = {path: path.read_bytes() for path in extension.rglob('*') if path.is_file()}
            result, report = self.run_probe(directory)
            self.assertEqual(result, 0, report)
            self.assertTrue(all(path.read_bytes() == data for path, data in before.items()))

    def test_webpack_clipboard_imports_and_constructor_sequence(self):
        clipboard = CLIPBOARD.replace(
            'register(`composer.queue`,queue,options);',
            '(0,imports.register)("composer.queue",queue,options);').replace(
            '(0,R.useLayoutEffect)(setup,deps);',
            '(0,R.useLayoutEffect)(setup,deps),cache=deps;').replace(
            'new Dictation(x,()=>this.isInputActive)}',
            'new imports.Dictation(x,()=>this.isInputActive),this.other=1}')
        with TemporaryDirectory() as directory:
            extension = self.fixture(directory, clipboard=clipboard)
            before = {path: path.read_bytes() for path in extension.rglob('*') if path.is_file()}
            result, report = self.run_probe(directory)
            self.assertEqual(result, 0, report)
            self.assertTrue(all(path.read_bytes() == data for path, data in before.items()))

    def test_future_native_store_drift_is_a_failing_ci_check(self):
        with TemporaryDirectory() as directory:
            extension = self.fixture(directory, store=INLINE_STORE.replace('getTurnCoordinator()', 'changedCoordinator()'))
            before = (extension / 'webview/assets/native-store.js').read_bytes()
            result, report = self.run_probe(directory)
            self.assertEqual(result, 1)
            self.assertEqual(report['status'], 'failed')
            self.assertIn('Unsupported Codex queue', report['error'])
            self.assertEqual((extension / 'webview/assets/native-store.js').read_bytes(), before)

    def test_syntax_failure_is_reported_without_uploading_bundle_contents(self):
        with TemporaryDirectory() as directory:
            self.fixture(directory, rows=ROWS + ';const = "private diagnostic fixture";')
            result, report = self.run_probe(directory)
            self.assertEqual(result, 1)
            self.assertIn('invalid JavaScript', report['error'])
            self.assertNotIn('private diagnostic fixture', json.dumps(report))

    def test_missing_or_ambiguous_clipboard_queue_registration_fails(self):
        for clipboard in (CLIPBOARD.replace('composer.queue', 'composer.changed'),
                          CLIPBOARD + CLIPBOARD.replace('connect(', 'connectOther(')):
            with self.subTest(clipboard=clipboard), TemporaryDirectory() as directory:
                self.fixture(directory, clipboard=clipboard)
                result, report = self.run_probe(directory)
                self.assertEqual(result, 1)
                self.assertIn('exactly one native clipboard Queue registration', report['error'])

    def test_clipboard_diagnostics_do_not_disclose_identifiers_or_strings(self):
        source = 'secretHandler("composer.queue",secretQueue,{enabled:true}); secretEditor.setSubmitShortcutOverride(null);'
        shapes = str(probe.clipboard_shapes(source))
        self.assertIn('composer.queue', shapes)
        self.assertIn('setSubmitShortcutOverride(null)', shapes)
        self.assertNotIn('secretHandler', shapes)
        self.assertNotIn('secretQueue', shapes)
        self.assertNotIn('secretEditor', shapes)

    def test_missing_clipboard_editor_bridge_fails(self):
        with TemporaryDirectory() as directory:
            self.fixture(directory, clipboard=CLIPBOARD.replace('this.dictation=new', 'this.other=new'))
            result, report = self.run_probe(directory)
            self.assertEqual(result, 1)
            self.assertIn('editor bridge', report['error'])

    def test_missing_or_multiple_installs_never_silently_skip_checks(self):
        with TemporaryDirectory() as directory:
            result, report = self.run_probe(directory)
            self.assertEqual(result, 1)
            self.assertIn('exactly one', report['error'])
            self.fixture(directory)
            (Path(directory) / 'extensions/openai.chatgpt-other').mkdir()
            result, report = self.run_probe(directory)
            self.assertEqual(result, 1)
            self.assertIn('exactly one', report['error'])


if __name__ == '__main__':
    unittest.main()
