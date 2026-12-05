"""Check real Codex queue bundles without launching Codex or modifying its files."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
import importaliases
importaliases.install()
import codex_queued_edit as patcher
import codex_composer as composer


def installed_extension(directory):
    candidates = sorted(path for path in Path(directory).glob('openai.chatgpt-*') if path.is_dir())
    if len(candidates) != 1:
        raise ValueError('Expected exactly one freshly installed openai.chatgpt extension.')
    return candidates[0]


def check(extension, report):
    extension = Path(extension)
    manifest = json.loads((extension / 'package.json').read_text())
    if manifest.get('publisher', '').lower() != 'openai' or manifest.get('name') != 'chatgpt':
        raise ValueError('Expected the official openai.chatgpt package.')
    report['version'] = manifest['version']
    report['platform'] = manifest.get('__metadata', {}).get('targetPlatform', 'unspecified')
    patches = patcher.patch_files(extension)
    if len(patches) != 2:
        raise ValueError('Expected both native queue store and row adapters.')
    for path, original, patched in patches:
        kind = 'store' if 'scmToolkitRegisterQueueStore(' in patched.split(patcher.START)[0] else 'rows'
        entry = {'file': str(path.relative_to(extension)), 'adapter': kind, 'status': 'checking'}
        report['assets'].append(entry)
        pristine = patcher.transform(original, kind, False)
        entry['sha256'] = hashlib.sha256(pristine.encode()).hexdigest()
        if patcher.transform(patched, kind) != patched:
            raise ValueError(f'{kind} adapter is not idempotent.')
        if patcher.transform(patched, kind, False) != pristine:
            raise ValueError(f'{kind} adapter cannot restore the exact original bundle.')
        result = subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                                text=True, capture_output=True, timeout=60)
        if result.returncode:
            raise ValueError(f'{kind} adapter produces invalid JavaScript (Node exit {result.returncode}).')
        if path.read_text() != original:
            raise ValueError('Compatibility checks must leave the installed bundle unchanged.')
        entry['status'] = 'passed'
    if {entry['adapter'] for entry in report['assets']} != {'store', 'rows'}:
        raise ValueError('Both distinct queue adapters must pass.')
    check_clipboard(extension, report)
    report['status'] = 'passed'


def clipboard_shapes(source):
    """Summarize nearby native syntax without logging source or identifiers."""
    token = re.compile(r'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|\d+|[^\s])''')
    shapes = []
    for anchor in ('composer.queue', 'setSubmitShortcutOverride(null)', 'this.dictation=new'):
        occurrences = list(re.finditer(re.escape(anchor), source))
        for match in occurrences[:3]:
            start = max(0, match.start() - 160)
            end = min(len(source), match.end() + 180)
            names = {}
            def shape(fragment):
                result = []
                for item in token.finditer(fragment):
                    value = item[0]
                    if value[0] in "\"'`":
                        result.append('S')
                    elif re.fullmatch(patcher.IDENT, value):
                        result.append('I' + str(names.setdefault(value, len(names))))
                    elif value.isdigit():
                        result.append('N')
                    else:
                        result.append(value if value in '.,;(){}[]:?!<>=+-*/&|%' else '_')
                return ' '.join(result)
            shapes.append(f'{anchor} ({len(occurrences)}): '
                          + shape(source[start:match.start()]) + ' @ ' + shape(source[match.end():end]))
    return shapes


def check_clipboard(extension, report):
    """Exercise the production clipboard patch against the installed bundles."""
    assets = extension / 'webview/assets'
    matches = []
    diagnostics = []
    native_diagnostics = []
    for path in sorted(assets.rglob('*.js')):
        source = path.read_text()
        if 'composer.queue' not in source:
            continue
        edit = composer.clipboard_queue_edit(source)
        if edit is None:
            if 'setSubmitShortcutOverride' in source and len(native_diagnostics) < 3:
                native_diagnostics.append(clipboard_shapes(source))
            elif len(diagnostics) < 2:
                diagnostics.append(clipboard_shapes(source))
        if edit is not None:
            matches.append((path, edit))
    if len(matches) != 1:
        raise ValueError(f'Expected exactly one native clipboard Queue registration; found {len(matches)}. '
                         f'Anonymized candidate shapes: {native_diagnostics or diagnostics}')
    queue_path, (_, replacement) = matches[0]
    queue_verified = False
    editor_verified = False
    payload_verified = False
    async_composer = composer.modern_composer_bundle(extension)
    for path, original, patched in composer.patch_files(extension, inline=False, paste_button=True,
                                                        async_composer=async_composer):
        if patched == original:
            continue
        entry = {'file': str(path.relative_to(extension)), 'adapter': 'clipboard', 'status': 'checking',
                 'sha256': hashlib.sha256(original.encode()).hexdigest()}
        report['assets'].append(entry)
        native = patched.split(composer.PASTE_START, 1)[0]
        if path == queue_path:
            if native.count(replacement) != 1:
                raise ValueError('Native clipboard Queue hook was not injected exactly once.')
            queue_verified = True
        editor_verified |= 'this.view.dom.__scmToolkitComposer=this' in native
        payload_verified |= 'scmToolkitCodexClipboardSubmit = true' in patched
        module = composer.clipboard_module(path)
        if composer.transform_layout(patched, False, True, module) != patched:
            raise ValueError('Clipboard patch is not idempotent.')
        if composer.transform_layout(patched, False) != original:
            raise ValueError('Clipboard patch cannot restore the exact original bundle.')
        result = subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                                text=True, capture_output=True, timeout=60)
        if result.returncode:
            raise ValueError(f'Clipboard patch produces invalid JavaScript (Node exit {result.returncode}).')
        if path.read_text() != original:
            raise ValueError('Compatibility checks must leave the installed bundle unchanged.')
        entry['status'] = 'passed'
    if not (queue_verified and editor_verified and payload_verified):
        raise ValueError('Expected native clipboard Queue hook, editor bridge, and clipboard button payload.')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument('--extension', type=Path)
    selection.add_argument('--extensions-dir', type=Path)
    parser.add_argument('--channel', choices=('stable', 'pre-release'), default='stable')
    parser.add_argument('--report', type=Path, required=True)
    args = parser.parse_args(argv)
    report = {'channel': args.channel, 'status': 'failed', 'assets': []}
    try:
        extension = args.extension or installed_extension(args.extensions_dir)
        check(extension, report)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        # No bundle contents, profiles, credentials or Node diagnostic source.
        report['error'] = str(error)
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + '\n')
    if report['status'] != 'passed':
        print(f"Codex {report.get('version', 'unknown')} ({args.channel}): {report['error']}", file=sys.stderr)
        return 1
    print(f"Codex {report['version']} ({args.channel}): queue adapters and clipboard patch pass syntax, idempotence and exact restoration.")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
