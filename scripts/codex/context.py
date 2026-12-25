"""Guarded patches for window-local Codex snapshots and explicit thread handoff."""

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
from codex_bundles import bundles


import json
from pathlib import Path
import re

HERE = script_directory(__file__)
ASSETS = HERE.parent / "assets/codex"
START = '\n/* scm-toolkit-codex-context:start */\n'
END = '\n/* scm-toolkit-codex-context:end */\n'
HOST_ANCHOR = re.compile(
    r'(?<![\w$])(?P<subscriptions>[\w$]+)\.push\((?P<vscode>[\w$]+)\.window\.registerWebviewViewProvider\('
    r'(?P<type>[\w$]+)\.viewType,(?P<provider>[\w$]+),'
)
WEBVIEW_ANCHOR = re.compile(r'(?<![\w$])(?P<api>[\w$]+)=acquireVsCodeApi\(\)')
QUEUE_COMPLETION = re.compile(
    r'turnCompleted:\(\{conversationId:(?P<thread>[\w$]+),status:(?P<status>[\w$]+)\}\)=>'
    r'\{(?P=status)==="interrupted"&&this\.mutate\('
)
QUEUE_DEFERRAL = re.compile(r'deferAutomaticTurns\((?P<thread>[\w$]+)\)\{if\(this\.disposed\)')
QUEUE_DISPATCH = re.compile(
    r'if\(this\.execution==null\|\|this\.pending\.has\((?P<thread>[\w$]+)\)'
    r'\|\|this\.automaticTurnDeferrals\.has\((?P=thread)\)\)return;'
)


def queue_edits(source):
    completions = list(QUEUE_COMPLETION.finditer(source))
    deferrals = list(QUEUE_DEFERRAL.finditer(source))
    dispatches = list(QUEUE_DISPATCH.finditer(source))
    if len(completions) != 1 or len(deferrals) != 1 or len(dispatches) != 1:
        return []
    completion, deferral, dispatch = completions[0], deferrals[0], dispatches[0]
    original = completion[0]
    replacement = original.replace('})=>', ',turnId:sweetiebotTurnId})=>', 1).replace(
        '&&this.mutate(', f'&&!scmToolkitIsCheckoutInterrupt(this,{completion["thread"]},sweetiebotTurnId)&&this.mutate(', 1
    )
    return [(original, replacement), (deferral[0], deferral[0].replace(
        '){if(', ',sweetiebotPause){if(sweetiebotPause==="sweetiebot-user-pause"&&this.options.hostId==="local")'
        f'return scmToolkitUserQueuePause(this,{deferral["thread"]},arguments[2]);if(', 1
    )), (dispatch[0], 'if(scmToolkitLoadingCheckoutHandoff.has(this))return;' + dispatch[0])]


def transform(source, kind, enabled=True):
    import codex_drafts
    had_drafts = kind == 'host' and codex_drafts.HOST_START in source
    if had_drafts:
        source = codex_drafts.transform_host(source, False)
    if source.count(START) != source.count(END) or source.count(START) > 1:
        raise ValueError('Incomplete Codex context patch; refusing to overwrite it.')
    if START in source:
        before, remainder = source.split(START, 1)
        payload, after = remainder.split(END, 1)
        metadata = re.search(r'^/\* edit:(.*?) \*/$', payload, re.MULTILINE)
        if metadata is None:
            raise ValueError('Codex context patch is missing restoration metadata.')
        edits = json.loads(metadata.group(1))
        if isinstance(edits[0], str):
            edits = [edits]
        source = before + after
        for original, replacement in reversed(edits):
            if source.count(replacement) != 1:
                raise ValueError('Installed Codex context patch changed; refusing to overwrite it.')
            source = source.replace(replacement, original, 1)
    if not enabled:
        return codex_drafts.transform_host(source) if had_drafts else source
    pattern = HOST_ANCHOR if kind == 'host' else WEBVIEW_ANCHOR
    matches = list(pattern.finditer(source))
    if len(matches) != 1:
        raise ValueError(f'Unsupported Codex build: {kind} context anchor is ambiguous or missing.')
    match = matches[0]
    original = match.group(0)
    queue = queue_edits(source) if kind == 'host' else []
    if kind == 'host':
        replacement = original.replace('.push(',
            f'.push(scmToolkitRegisterCodexSnapshotProvider({match["provider"]},{match["vscode"]}),'
            f'scmToolkitRegisterCodexWorkspaceHandoff({match["provider"]},{match["vscode"]}{",true" if queue else ""}),'
            f'scmToolkitRegisterCodexPermissions({match["provider"]},{match["vscode"]}),', 1)
    else:
        # The API acquisition may initialize a variable declaration. Keep the
        # binding intact and wrap the initializer, returning the original API.
        replacement = (f'{match["api"]}=(sweetiebotApi=>{{'
                       'scmToolkitRegisterCodexSnapshot(sweetiebotApi);'
                       'scmToolkitRegisterCodexPermissionsMenu(sweetiebotApi);'
                       'return sweetiebotApi})(acquireVsCodeApi())')
    edits = [(original, replacement), *queue]
    for old, new in edits:
        source = source.replace(old, new, 1)
    helper = (ASSETS / f'context-{kind}.js').read_text(encoding="utf-8")
    if kind == 'webview':
        helper = (ASSETS / 'composer/focus.js').read_text(encoding="utf-8") + '\n' + (ASSETS / 'rate-limit-continuation.js').read_text(encoding="utf-8") + '\n' + helper
    if kind == 'host':
        direction = HERE.parent / 'extension/branches/experiment/direction.js'
        helper += '\n' + direction.read_text(encoding="utf-8").split('module.exports = ', 1)[1]
        helper += '\n' + (ASSETS / 'workspace-handoff-host.js').read_text(encoding="utf-8")
    helper += '\n' + (ASSETS / f'permissions-{kind}.js').read_text(encoding="utf-8")
    result = (source + START + '/* edit:' + json.dumps(edits) + ' */\n'
              + helper + END)
    return codex_drafts.transform_host(result) if had_drafts else result


def patch_files(extension_path=None, enabled=True):
    candidates = ([Path(extension_path)] if extension_path is not None else
                  sorted((Path.home() / '.vscode/extensions').glob('openai.chatgpt-*'), reverse=True))
    if not candidates:
        if enabled:
            raise ValueError('The Codex extension is not installed.')
        return []
    extension = candidates[0]
    host = extension / 'out/extension.js'
    if not host.is_file():
        if enabled:
            raise ValueError('The Codex extension host bundle was not found.')
        return []
    webviews = []
    for path, text in bundles(extension / 'webview/assets'):
        if START in text or ('acquireVsCodeApi()' in text and WEBVIEW_ANCHOR.search(text)):
            webviews.append(path)
    if len(webviews) != 1:
        if enabled:
            raise ValueError('The Codex webview API bundle could not be identified.')
        return []
    results = []
    for path, kind in [(host, 'host'), (webviews[0], 'webview')]:
        old = path.read_text(encoding="utf-8")
        results.append((path, old, transform(old, kind, enabled)))
    return results
