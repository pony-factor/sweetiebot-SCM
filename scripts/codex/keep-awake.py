"""Guarded, reversible Codex host patch for macOS idle-sleep prevention."""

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

from importaliases import script_directory


import json
from pathlib import Path
import re

START = '\n/* scm-toolkit-codex-keep-awake:start */\n'
END = '\n/* scm-toolkit-codex-keep-awake:end */\n'
ANCHOR = re.compile(
    r'(?P<subscriptions>[\w$]+)\.push\((?P<connection>[\w$]+)\.registerInternalNotificationHandler\('
    r'[\w$]+=>\{[\w$]+\.method===\"turn/completed\"&&[\w$]+\.invalidateGitReadCachesForTurn\('
)
VSCODE = re.compile(
    r'(?P<subscriptions>[\w$]+)\.push\((?P<vscode>[\w$]+)\.window\.registerUriHandler\('
)
ASSET = script_directory(__file__).parent / 'assets/codex/keep-awake.js'


def transform(source, enabled=True, remove=False):
    if source.count(START) != source.count(END) or source.count(START) > 1:
        raise ValueError('Incomplete Codex keep-awake patch; refusing to overwrite it.')
    if START in source:
        before, remainder = source.split(START, 1)
        payload, after = remainder.split(END, 1)
        metadata = re.search(r'^/\* edit:(.*?) \*/$', payload, re.MULTILINE)
        if metadata is None:
            raise ValueError('Codex keep-awake patch is missing restoration metadata.')
        original, replacement = json.loads(metadata.group(1))
        source = before + after
        if source.count(replacement) != 1:
            raise ValueError('Installed Codex keep-awake patch changed; refusing to overwrite it.')
        source = source.replace(replacement, original, 1)
    if remove:
        return source
    matches = list(ANCHOR.finditer(source))
    if len(matches) != 1:
        raise ValueError('Unsupported Codex build: keep-awake activity anchor is ambiguous or missing.')
    match = matches[0]
    # New bundles also contain a separate URI handler for fallback activation.
    # Use the VS Code import owned by the same activation subscription list.
    vscode = {item['vscode'] for item in VSCODE.finditer(source)
              if item['subscriptions'] == match['subscriptions']}
    if len(vscode) != 1:
        raise ValueError('Unsupported Codex build: keep-awake activity anchor is ambiguous or missing.')
    original = match.group(0)
    replacement = original.replace('.push(',
        f'.push(scmToolkitRegisterCodexKeepAwake({match["connection"]},{next(iter(vscode))},{str(enabled).lower()}),', 1)
    helper = script_directory(__file__).parent / 'components/codex/awake-command.js'
    windows = helper.read_text(encoding="utf-8").split('module.exports =', 1)[0]
    return (source.replace(original, replacement, 1) + START
            + '/* edit:' + json.dumps([original, replacement]) + ' */\n' + windows + ASSET.read_text(encoding="utf-8") + END)


def patch_file(extension_path=None, enabled=True, remove=False):
    candidates = ([Path(extension_path)] if extension_path is not None else
                  sorted((Path.home() / '.vscode/extensions').glob('openai.chatgpt-*'), reverse=True))
    if not candidates:
        return None
    path = candidates[0] / 'out/extension.js'
    if not path.is_file():
        return None
    old = path.read_text(encoding="utf-8")
    return path, old, transform(old, enabled, remove)
