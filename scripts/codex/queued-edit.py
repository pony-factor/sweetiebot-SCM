"""Reversible native queue adapters; optional UI code is isolated from module loading."""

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

from codex_composer import runtime_payload

ASSETS = script_directory(__file__).parent / 'assets/codex'
START = '\n/* sweetiebot-codex-queued-edit:start */\n'
END = '\n/* sweetiebot-codex-queued-edit:end */\n'
IDENT = r'[A-Za-z_$][\w$]*'
# Match the native coordinator receiver, rather than requiring one particular
# minifier's two-argument manager invocation. Permit member calls, wrapped
# imported callees and simple nested arguments, but not arbitrary JS syntax.
MEMBER = rf'{IDENT}(?:\.{IDENT})*'
ARGUMENTS = r'\((?:[^(){};]|\([^(){};]*\))*\)'
RECEIVER = rf'(?:{MEMBER}|\(0,\s*{MEMBER}\))(?:\.{IDENT}|{ARGUMENTS})*?'
COORDINATOR_CALL = re.compile(rf'(?<![\w$.])(?P<receiver>{RECEIVER})\.getTurnCoordinator\(\)')


LEGACY_ROW_PROPS = re.compile(
    rf'\{{messageId:(?P<id>{IDENT}),position:{IDENT},fullMessageText:{IDENT},'
    rf'[^{{}}]*?hostId:(?P<host>{IDENT}),isEditing:'
)
MESSAGE_ROW_PROPS = re.compile(
    rf'\{{message:(?P<message>{IDENT}),position:{IDENT},isPaused:{IDENT},'
    # Codex 26.1215 inserted an explicit edit-disabled flag into the row.
    rf'hostId:(?P<host>{IDENT}),isEditing:{IDENT},(?:isEditDisabled:{IDENT},)?isQueueingEnabled:'
)

# Scope a candidate to its own closing brace, not the next named function:
# async modules may contain intervening arrow functions or anonymous callbacks.
BRACE_TOKEN = re.compile(r'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|/\*[\s\S]*?\*/|//[^\r\n]*|[{}])''')
NATIVE_GETTER = re.compile(rf'(?<![\w$.])(?P<name>{IDENT})=(?:async\s*)?\(\)\s*=>\s*(?P<call>{RECEIVER}\.getTurnCoordinator\(\))(?=;return\s*\{{)')


def function_end(source, opening):
    depth = 0
    for token in BRACE_TOKEN.finditer(source, opening):
        if token[0] == '{':
            depth += 1
        elif token[0] == '}':
            depth -= 1
            if depth == 0:
                return token.end()
    raise ValueError('Unsupported Codex queue store function boundary.')


def brace_depth(source, opening, offset):
    return sum(1 if token[0] == '{' else -1 if token[0] == '}' else 0
               for token in BRACE_TOKEN.finditer(source, opening, offset))


def coordinator_shape(body, matches):
    """Describe unsupported syntax without exposing native bundle text."""
    # Only punctuation and anonymous token classes leave the probe.
    token = re.compile(r'''(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|[A-Za-z_$][\w$]*|\d+|[^\s]''')
    shapes = []
    for call in list(re.finditer(r'\.getTurnCoordinator\(\)', body))[:6]:
        start = max(0, call.start() - 100)
        end = min(len(body), call.end() + 45)
        def category(value):
            if value[0] in "\"'`":
                return 'S'
            if re.fullmatch(IDENT, value):
                return 'I'
            if value.isdigit():
                return 'N'
            return value if value in '.,;(){}[]:?!<>=+-*/&|%' else '_'
        before = ''.join(category(m[0]) for m in token.finditer(body[start:call.start()]))
        after = ''.join(category(m[0]) for m in token.finditer(body[call.end():end]))
        shapes.append(before + '.CALL()' + after)
    return (f'accesses={body.count(".getTurnCoordinator()")}, matches={len(matches)}, '
            f'distinct={len(set(matches))}, shapes={shapes}')


def transform(source, kind, enabled=True):
    if source.count(START) != source.count(END) or source.count(START) > 1:
        raise ValueError('Incomplete Codex queued-edit patch.')
    if START in source:
        before, rest = source.split(START, 1)
        payload, after = rest.split(END, 1)
        metadata = re.search(r'^/\* edits:(.*?) \*/$', payload, re.M)
        if metadata is None:
            raise ValueError('Codex queued-edit restoration metadata is missing.')
        source = before + after
        for original, replacement in reversed(json.loads(metadata[1])):
            if source.count(replacement) != 1:
                raise ValueError('Installed Codex queued-edit patch changed.')
            source = source.replace(replacement, original, 1)
    if not enabled:
        return source
    edits = []
    if kind == 'store':
        declarations = list(re.finditer(rf'function ({IDENT})\(([^)]*)\)\{{', source))
        candidates = []
        for index, match in enumerate(declarations):
            end = declarations[index + 1].start() if index + 1 < len(declarations) else len(source)
            body = source[match.start():end]
            if 'visibleMessages:' in body and 'getTurnCoordinator()' in body and 'actions:' in body:
                end = function_end(source, match.end() - 1)
                body = source[match.start():end]
                if 'visibleMessages:' in body and 'getTurnCoordinator()' in body and 'actions:' in body:
                    candidates.append((match, body))
        if len(candidates) != 1:
            raise ValueError('Unsupported Codex queue store adapter.')
        declaration, body = candidates[0]
        matches = [match[0] for match in COORDINATOR_CALL.finditer(body)]
        calls = set(matches)
        # Every native coordinator access must be accounted for; do not
        # silently choose a partial or unrelated receiver from this hook.
        getter = None
        getters = list(NATIVE_GETTER.finditer(body))
        nested_getters = [candidate for candidate in getters
                          if brace_depth(body, declaration.end() - declaration.start() - 1,
                                         candidate.start()) > 1]
        if nested_getters or len(calls) != 1 or len(matches) != body.count('.getTurnCoordinator()'):
            # A direct native getter immediately preceding the store return is
            # authoritative, even when a returned action accesses a coordinator.
            if len(getters) != 1:
                raise ValueError('Unsupported Codex queue store capabilities: coordinator call shape; '
                                 + coordinator_shape(body, matches))
            getter = getters[0]
            call = getter['call']
        else:
            call = calls.pop()
        legacy = re.fullmatch(rf'(?:{MEMBER}|\(0,\s*{MEMBER}\))\(({IDENT}),({IDENT})\)\.getTurnCoordinator\(\)', call)
        # Older stores omit threadKey; only their known two-argument form
        # supplies a fallback. New stores expose the authoritative host key.
        host = legacy[2] if legacy is not None else 'void 0'
        # The function boundary excludes trailing exports and unrelated code.
        tail = r'(?=;?\}\s*$)'
        result = re.search(rf'(?P<prefix>,|return\s+)(?P<value>{IDENT})' + tail, body)
        inline = re.search(r'return\s*(\{threadKey:[\s\S]*?\})' + tail, body)
        if result is None and inline is None:
            raise ValueError('Unsupported Codex queue store capabilities: return expression shape.')
        coordinator = getter['name'] if getter is not None else '()=>'+call
        nested_edit = None
        if getter is not None and getter in nested_getters:
            # The native memoized hook may construct its store in an anonymous
            # factory. Capture the getter in that factory's lexical scope,
            # rather than accidentally exporting a shadowing outer host ID.
            returned = re.match(r';return\s*(\{threadKey:)', body[getter.end():])
            if returned is None or result is None:
                raise ValueError('Unsupported Codex queue store capabilities: nested coordinator return shape.')
            opening = getter.end() + returned.start(1)
            ending = function_end(body, opening)
            native_store = body[opening:ending]
            if ('visibleMessages:' not in native_store or 'actions:' not in native_store
                    or not re.match(r';?\}', body[ending:]) or ending > result.start()):
                raise ValueError('Unsupported Codex queue store capabilities: nested coordinator return shape.')
            nested_edit = (declaration.start() + opening, native_store,
                           ' scmToolkitBindQueueCoordinator(' + native_store + ',' + getter['name'] + ')')
            # Only the returned store's thread key can identify its host.
            host, coordinator = 'void 0', 'void 0'
        if result is not None:
            original = result[0]
            replacement = (result['prefix'] + 'scmToolkitRegisterQueueStore(' + declaration[2] + ',' + host + ','
                           + result['value'] + ',' + coordinator + ')')
            offset = declaration.start() + result.start()
        else:
            # Wrap the exact native object, retaining its action wrapper.
            original = inline[0]
            replacement = ('return scmToolkitRegisterQueueStore(' + declaration[2] + ',' + host
                           + ',' + inline[1] + ',' + coordinator + ')')
            offset = declaration.start() + inline.start()
        # Restrict replacement to the selected native hook's return expression.
        source = source[:offset] + replacement + source[offset + len(original):]
        edits.append([original, replacement])
        if nested_edit is not None:
            offset, original, replacement = nested_edit
            source = source[:offset] + replacement + source[offset + len(original):]
            edits.append([original, replacement])
    elif kind == 'rows':
        rows = [*LEGACY_ROW_PROPS.finditer(source), *MESSAGE_ROW_PROPS.finditer(source)]
        if len(rows) != 1:
            raise ValueError('Unsupported Codex queued-message row adapter.')
        props = rows[0]
        message_id = props['id'] if props.re is LEGACY_ROW_PROPS else props['message'] + '.id'
        # Codex replaced the motion row with a plain div in 26.1120. Scope
        # the ref to the queue component so unrelated native refs stay intact.
        row = source
        declarations = list(re.finditer(rf'function {IDENT}\([^)]*\)\{{', source))
        preceding = [match for match in declarations if match.start() < props.start()]
        if preceding:
            start = preceding[-1].start()
            end = next((match.start() for match in declarations if match.start() > props.start()), len(source))
            row = source[start:end]
        refs = list(re.finditer(rf'ref:({IDENT}),style:({IDENT}),(?:initial:!1,animate:|children:)', row))
        preview = list(re.finditer(rf'"aria-label":{IDENT}\.formatMessage\(\{{id:(?P<quote>[`\"])composer\.queuedMessage\.preview\.trigger\.label(?P=quote)', source))
        if len(refs) != 1 or len(preview) != 1:
            raise ValueError('Unsupported Codex queued-message row adapter.')
        original = refs[0][0]
        replacement = original.replace('ref:'+refs[0][1], 'ref:scmToolkitQueueRowRef('+refs[0][1]+','+message_id+','+props['host']+')', 1)
        edits.append([original, replacement])
        edits.append([preview[0][0], '"data-scm-toolkit-queue-preview":!0,' + preview[0][0]])
        for original, replacement in edits:
            if source.count(original) != 1:
                raise ValueError('Ambiguous Codex queued-message adapter.')
            source = source.replace(original, replacement, 1)
    else:
        raise ValueError('Unknown Codex queued-edit adapter kind.')
    helper = (ASSETS / 'queued-edit-bridge.js').read_text(encoding="utf-8")
    if kind == 'rows':
        helper += runtime_payload('queued-message editing', (ASSETS / 'queued-edit.js').read_text(encoding="utf-8"))
    return source + START + '/* edits:' + json.dumps(edits) + ' */\n' + helper + END


def patch_files(extension_path=None, enabled=True):
    candidates = ([Path(extension_path)] if extension_path is not None else
                  sorted((Path.home() / '.vscode/extensions').glob('openai.chatgpt-*'), reverse=True))
    if not candidates:
        return []
    found = {'store': [], 'rows': []}
    for path, source in bundles(candidates[0] / 'webview/assets', recursive=True):
        if 'beginEdit:' in source and 'restoreEdit:' in source and 'visibleMessages:' in source and '.getTurnCoordinator()' in source:
            found['store'].append((path, source))
        elif ('composer.queuedMessage.preview.trigger.label' in source and 'defaultMessage:' in source
              and (LEGACY_ROW_PROPS.search(source) or MESSAGE_ROW_PROPS.search(source))):
            found['rows'].append((path, source))
        elif START in source:
            kind = 'store' if 'scmToolkitRegisterQueueStore(' in source.split(START, 1)[0] else 'rows'
            found[kind].append((path, source))
    if enabled and any(len(paths) != 1 for paths in found.values()):
        raise ValueError('Unsupported Codex queue editing: native capabilities were not identified uniquely '
                         f"(store={len(found['store'])}, rows={len(found['rows'])}).")
    return [(path, old, transform(old, kind, enabled))
            for kind, paths in found.items() for path, old in paths]
