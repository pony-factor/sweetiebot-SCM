#!/usr/bin/env python3
"""Reversible Sweetiebot composer controls for Codex webview bundles."""

from __future__ import annotations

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


import argparse
import json
import re
from pathlib import Path

START = '\n/* scm-toolkit-codex-composer:start */\n'
END = '\n/* scm-toolkit-codex-composer:end */\n'
LAYOUT_START = '\n/* scm-toolkit-codex-inline-location:start */\n'
LAYOUT_END = '\n/* scm-toolkit-codex-inline-location:end */\n'
PASTE_START = '\n/* scm-toolkit-codex-clipboard:start */\n'
PASTE_END = '\n/* scm-toolkit-codex-clipboard:end */\n'
PASTE_ASSET = script_directory(__file__).parent / 'assets/codex/clipboard-submit.js'
WING_ASSET = script_directory(__file__).parent / 'assets/codex/send-wing.js'
WING_START = '\n/* scm-toolkit-codex-send-wing:start */\n'
WING_END = '\n/* scm-toolkit-codex-send-wing:end */\n'
INTERRUPT_START = '\n/* scm-toolkit-codex-send-interrupt:start */\n'
INTERRUPT_END = '\n/* scm-toolkit-codex-send-interrupt:end */\n'
INTERRUPT_ASSET = script_directory(__file__).parent / 'assets/codex/send-interrupt.js'
ASSET = script_directory(__file__).parent / 'assets/codex/composer/controls.js'
CUSTOM_ASSET = ASSET.parent / 'layout.js'
CUSTOM_START = '\n/* scm-toolkit-codex-composer-layout:start */\n'
CUSTOM_END = '\n/* scm-toolkit-codex-composer-layout:end */\n'
PLACEHOLDER_START = '\n/* scm-toolkit-codex-placeholders:start\n'
PLACEHOLDER_END = '\nscm-toolkit-codex-placeholders:end */\n'
PLACEHOLDER_DISPLAY_START = '\n/* scm-toolkit-codex-placeholder-display:start */\n'
PLACEHOLDER_DISPLAY_END = '\n/* scm-toolkit-codex-placeholder-display:end */\n'


def runtime_payload(name: str, payload: str) -> str:
    """Defer optional DOM work so it cannot abort native module evaluation."""
    label = json.dumps('Sweetiebot: optional ' + name + ' unavailable')
    return (";(() => {\n"
            "const report = () => { try { console.warn(" + label + "); } catch {} };\n"
            "const start = () => { try {\n" + payload + "\n} catch { report(); } };\n"
            "try { if (typeof document === 'undefined') return;\n"
            "const defer = () => setTimeout(start, 0);\n"
            "if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', defer, {once:true});\n"
            "else defer(); } catch { report(); }\n"
            "})();\n")


def modern_composer_bundle(extension_path: Path) -> Path | None:
    """Find the composer in builds that load it as a Webpack async chunk."""
    chunks = extension_path / 'webview/assets/async'
    matches = []
    for path, source in bundles(chunks):
        if ('data-composer-navigation-target' in source
                and 'composer.placeholder.localFollowUp.locally' in source
                and 'data-selected-reasoning-effort' in source):
            matches.append(path)
    if len(matches) > 1:
        raise ValueError('Codex async composer bundle could not be identified uniquely.')
    return next(iter(matches), None)


def has_follow_up_placeholder(source: str) -> bool:
    return any(f'id:{quote}composer.placeholder.localFollowUp.locally{quote}' in source
               for quote in ('`', '"'))


def transform_placeholders(source: str, settings: dict) -> str:
    """Replace native placeholder expressions with reversible plain text literals."""
    if source.count(PLACEHOLDER_DISPLAY_START) != source.count(PLACEHOLDER_DISPLAY_END) or source.count(PLACEHOLDER_DISPLAY_START) > 1:
        raise ValueError("Incomplete Codex placeholder display patch.")
    if PLACEHOLDER_DISPLAY_START in source:
        before, rest = source.split(PLACEHOLDER_DISPLAY_START, 1)
        _, after = rest.split(PLACEHOLDER_DISPLAY_END, 1)
        source = before + after
    if source.count(PLACEHOLDER_START) != source.count(PLACEHOLDER_END) or source.count(PLACEHOLDER_START) > 1:
        raise ValueError("Incomplete Codex placeholder patch.")
    if PLACEHOLDER_START in source:
        before, rest = source.split(PLACEHOLDER_START, 1)
        metadata, after = rest.split(PLACEHOLDER_END, 1)
        source = before + after
        for original, replacement in reversed(json.loads(metadata)):
            if source.count(replacement) != 1:
                raise ValueError("Installed Codex placeholder patch changed.")
            source = source.replace(replacement, original, 1)
    edits = []
    for name, key in (
        ("codexNewChatPlaceholder", "homePage.composer.placeholder.askAnything.v2"),
        ("codexFollowUpPlaceholder", "composer.placeholder.localFollowUp.locally"),
    ):
        value = str(settings.get(name, "")).strip()
        if not value:
            continue
        pattern = (r'(?<![\w$])[\w$]+\.formatMessage\(\{id:(?P<quote>[`"])' + re.escape(key)
                   + r'(?P=quote),defaultMessage:(?P=quote)(?:\\.|(?!(?P=quote))[^\\])*(?P=quote)'
                   + r',description:(?P=quote)(?:\\.|(?!(?P=quote))[^\\])*(?P=quote)\}\)')
        matches = list(re.finditer(pattern, source))
        if len(matches) != 1:
            raise ValueError(f"Codex placeholder {key} could not be identified uniquely.")
        original = matches[0][0]
        replacement = '(' + json.dumps(value, ensure_ascii=True) + f'/* scm-toolkit:{name} */)'
        source = source.replace(original, replacement, 1)
        edits.append([original, replacement])
    if edits:
        metadata = json.dumps(edits, ensure_ascii=True).replace('*', '\\u002a')
        source += PLACEHOLDER_START + metadata + PLACEHOLDER_END
        payload = (ASSET.parent.parent / 'placeholders.js').read_text(encoding="utf-8").replace(
            '__SCM_TOOLKIT_PLACEHOLDERS__', json.dumps([
                str(settings.get(name, '')).strip()
                for name in ('codexNewChatPlaceholder', 'codexFollowUpPlaceholder')
                if str(settings.get(name, '')).strip()
            ], ensure_ascii=True))
        source += PLACEHOLDER_DISPLAY_START + runtime_payload('placeholders', payload) + PLACEHOLDER_DISPLAY_END
    return source


def transform(source: str) -> str:
    """Remove the retired composer payload and restore any source it replaced."""
    if source.count(START) != source.count(END) or source.count(START) > 1:
        raise ValueError("Incomplete Codex composer patch.")
    if START not in source:
        return source

    before, rest = source.split(START, 1)
    payload, after = rest.split(END, 1)
    source = before + after
    metadata = re.search(r"^/\* edits:(.*?) \*/$", payload, re.MULTILINE)
    if metadata is None:
        raise ValueError("Codex composer patch is missing edit metadata.")

    for original, replacement in reversed(json.loads(metadata[1])):
        if source.count(replacement) != 1:
            raise ValueError("Installed Codex composer patch changed.")
        source = source.replace(replacement, original, 1)
    return source


def clipboard_module(bundle_path: Path) -> str | None:
    """Resolve Codex's native app-service facade without depending on its build hash."""
    matches = [path for path, source in bundles(bundle_path.parent)
               if re.search(r'export\{[^}]*\bas appServices\b', source)]
    if len(matches) != 1:
        # Browser clipboard remains available on an explicit user action.
        return None
    return './' + matches[0].name


EDITOR_ANCHOR = r'this\.dictation=new [\w$]+(?:\.[\w$]+)*\([\w$]+,\(\)=>this\.isInputActive\)(?P<delimiter>[},;])'
# The native editor registers Queue alongside its submit shortcut override.
# Webpack may emit qualified imported callees and comma-separated cache
# assignments between the cleanup callback and its layout effect.
QUEUE_SHORTCUT = re.compile(
    r'(?P<editor>[\w$]+)\.setSubmitShortcutOverride\(null\)\).{0,600}?'
    r'\b(?P<react>[\w$]+)\.useLayoutEffect\)\([\w$]+,[\w$]+\)[;,].{0,12000}?'
    r'(?P<registration>(?:\(0,[\w$]+\.[\w$]+\)|[\w$]+(?:\.[\w$]+)?)'
    r'\((?P<quote>[`\"])composer\.queue(?P=quote),(?P<queue>[\w$]+),(?P<options>[\w$]+)\))'
)


def clipboard_queue_edit(source: str) -> tuple[str, str] | None:
    if 'composer.queue' not in source or 'setSubmitShortcutOverride(null)' not in source:
        return None
    matches = list(QUEUE_SHORTCUT.finditer(source))
    if len(matches) != 1:
        return None
    match = matches[0]
    react, editor, queue, options = (match[name] for name in ('react', 'editor', 'queue', 'options'))
    original = match['registration']
    if source.count(original) != 1:
        return None
    # Publish the committed shortcut on its own editor and clean up on remount.
    replacement = (
        f'{original},(0,{react}.useLayoutEffect)(()=>{{'
        f'const editor={editor}.view.dom;'
        f'editor.__scmToolkitQueueClipboard={options}.enabled?{queue}:null;'
        'return()=>{delete editor.__scmToolkitQueueClipboard}'
        f'}},[{editor},{queue},{options}.enabled])'
    )
    return original, replacement


def transform_layout(source: str, inline: bool = True, paste_button: bool = False,
                     native_clipboard_module: str | None = None, wing_button: bool = False,
                     interrupt_send: bool = False, composer_layout: str | None = None) -> str:
    """Place the native computer/usage control beside access without changing React source."""
    source = transform(source)
    if source.count(LAYOUT_START) != source.count(LAYOUT_END) or source.count(LAYOUT_START) > 1:
        raise ValueError("Incomplete Codex inline-location patch.")
    if LAYOUT_START in source:
        before, rest = source.split(LAYOUT_START, 1)
        _, after = rest.split(LAYOUT_END, 1)
        source = before + after
    if source.count(PASTE_START) != source.count(PASTE_END) or source.count(PASTE_START) > 1:
        raise ValueError("Incomplete Codex clipboard patch.")
    if PASTE_START in source:
        before, rest = source.split(PASTE_START, 1)
        payload, after = rest.split(PASTE_END, 1)
        source = before + after
        metadata = re.search(r'^/\* edits:(.*?) \*/$', payload, re.MULTILINE)
        if metadata is None:
            raise ValueError('Codex clipboard patch is missing restoration metadata.')
        for original, replacement in reversed(json.loads(metadata[1])):
            if source.count(replacement) != 1:
                raise ValueError('Installed Codex clipboard editor hook changed.')
            source = source.replace(replacement, original, 1)
    if source.count(CUSTOM_START) != source.count(CUSTOM_END) or source.count(CUSTOM_START) > 1:
        raise ValueError("Incomplete Codex composer layout patch.")
    if CUSTOM_START in source:
        before, rest = source.split(CUSTOM_START, 1)
        _, after = rest.split(CUSTOM_END, 1)
        source = before + after
    is_composer = 'composer.placeholder.localFollowUp.locally' in source
    if source.count(WING_START) != source.count(WING_END) or source.count(WING_START) > 1:
        raise ValueError('Incomplete Codex send wing patch.')
    if WING_START in source:
        before, rest = source.split(WING_START, 1)
        _, after = rest.split(WING_END, 1)
        source = before + after
    if source.count(INTERRUPT_START) != source.count(INTERRUPT_END) or source.count(INTERRUPT_START) > 1:
        raise ValueError('Incomplete Codex Send interrupt patch.')
    if INTERRUPT_START in source:
        before, rest = source.split(INTERRUPT_START, 1)
        _, after = rest.split(INTERRUPT_END, 1)
        source = before + after
    queue_edit = clipboard_queue_edit(source) if paste_button and 'composer.queue' in source else None
    if is_composer or re.search(EDITOR_ANCHOR, source) or queue_edit:
        if wing_button and is_composer:
            source += WING_START + ';\n' + runtime_payload('send wing', WING_ASSET.read_text(encoding="utf-8")) + WING_END
        if interrupt_send and is_composer:
            source += INTERRUPT_START + ';\n' + runtime_payload('send interrupt', INTERRUPT_ASSET.read_text(encoding="utf-8")) + INTERRUPT_END
        if inline and is_composer:
            source += LAYOUT_START + ';\n' + runtime_payload('composer layout', ASSET.read_text(encoding="utf-8")) + LAYOUT_END
        if composer_layout is not None and is_composer:
            from codex_composer_layout import parse_layout
            payload = CUSTOM_ASSET.read_text(encoding="utf-8").replace(
                "__SCM_TOOLKIT_COMPOSER_LAYOUT__", json.dumps(parse_layout(composer_layout)))
            source += CUSTOM_START + ";\n" + runtime_payload("composer custom layout", payload) + CUSTOM_END
        if paste_button:
            edits = []
            anchors = list(re.finditer(EDITOR_ANCHOR, source))
            if len(anchors) > 1:
                raise ValueError('Codex native clipboard editor could not be identified uniquely.')
            if anchors:
                original = anchors[0][0]
                delimiter = anchors[0]['delimiter']
                # Preserve constructor comma sequences and the value of later assignments.
                if delimiter == ',':
                    replacement = original[:-1] + ',(()=>{try{this.view.dom.__scmToolkitComposer=this}catch{}})(),'
                else:
                    replacement = original[:-1] + ';try{this.view.dom.__scmToolkitComposer=this}catch{}' + delimiter
                source = source.replace(original, replacement, 1)
                edits.append([original, replacement])
            if queue_edit:
                original, replacement = queue_edit
                source = source.replace(original, replacement, 1)
                edits.append([original, replacement])
            payload = PASTE_ASSET.read_text(encoding="utf-8").replace(
                'null /* scm-toolkit-native-clipboard */',
                json.dumps(native_clipboard_module) + ' /* scm-toolkit-native-clipboard */')
            if not is_composer:
                payload = ''
            source += PASTE_START + ';\n/* edits:' + json.dumps(edits) + ' */\n' + (runtime_payload('clipboard control', payload) if payload else '') + PASTE_END
    return source


def patch_files(extension_path: Path | None = None, inline: bool | None = None, paste_button: bool = False, wing_button: bool = False, interrupt_send: bool = False, composer_layout: str | None = None, *, async_composer: Path | None = None):
    """Plan edits for the composer and its native clipboard modules."""
    candidates = (
        [Path(extension_path)]
        if extension_path is not None
        else sorted((Path.home() / ".vscode/extensions").glob("openai.chatgpt-*"), reverse=True)
    )
    for candidate in candidates:
        for path, original in bundles(candidate / "webview/assets", recursive=True):
            if inline is None:
                if START in original:
                    yield path, original, transform(original)
            elif (
                any(marker in original for marker in (
                    START, LAYOUT_START, PASTE_START, WING_START, INTERRUPT_START, CUSTOM_START,
                ))
                or path == async_composer
                or async_composer is None and has_follow_up_placeholder(original)
                or paste_button and (clipboard_queue_edit(original) is not None or re.search(EDITOR_ANCHOR, original))
            ):
                module = clipboard_module(path) if paste_button else None
                yield path, original, transform_layout(original, inline, paste_button, module, wing_button, interrupt_send, composer_layout)


def repair(extension_path: Path | None = None) -> list[Path]:
    """Validate every affected bundle first, then remove the retired patch."""
    patches = list(patch_files(extension_path))
    for path, original, _ in patches:
        if path.read_text(encoding="utf-8") != original:
            raise RuntimeError(f"Codex bundle changed during validation: {path}")

    written: list[tuple[Path, str]] = []
    try:
        for path, original, restored in patches:
            written.append((path, original))
            path.write_text(restored)
    except OSError:
        for path, original in reversed(written):
            try:
                path.write_text(original)
            except OSError:
                pass
        raise
    return [path for path, _, _ in patches]


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Remove Sweetiebot's retired Codex composer patch from installed OpenAI extensions."
    )
    parser.add_argument(
        "--extension",
        type=Path,
        help="Repair one OpenAI Codex VS Code extension directory instead of scanning ~/.vscode/extensions.",
    )
    args = parser.parse_args()
    repaired = repair(args.extension)
    if repaired:
        for path in repaired:
            print(f"Restored {path}")
        print("Reload Visual Studio Code to start Codex with the restored webview bundle.")
    else:
        print("No retired Sweetiebot Codex composer patch was found.")


if __name__ == "__main__":
    main()
