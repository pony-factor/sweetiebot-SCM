#!/usr/bin/env python3
"""Apply, validate, or remove the custom VS Code SCM toolkit patch."""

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
from platform_paths import app_resources, application_root, user_data, background_process_options


import argparse
import hashlib
import base64
from contextlib import nullcontext
import json
import os
import re
import shutil
import tempfile
import subprocess
import sys
import workspace_search
import wrapper_dependencies
import ollama_concurrency
import codex_colors
import codex_bundles
import codex_label
import codex_composer
import codex_queued_edit
import codex_usage
import codex_context
import codex_drafts
import codex_keep_awake
import codex_image_drop
import codex_recent_chats
import codex_startup
import codex_sticker
import codex_panel_artwork
import codex_button_icon
import ui_customizations
import github_pr
import github_bot_avatars
import browser_pr
from pathlib import Path
from toolkit_settings import DEFAULT_SETTINGS, DEFAULT_WORKBENCH_CSS_PATH, load_settings, persist_message_bar_layout, read_git_bool, read_git_string, migrate_legacy_git_settings, resolve_workbench_css_path
from branch_names import resolve_runtime_settings

HERE = Path(__file__).resolve().parent
WORKBENCH_ASSETS = HERE.parent / "assets/workbench"
CODEX_ASSETS = HERE.parent / "assets/codex"
TWILIGHT_STOP_PNG = HERE.parent / "assets/imgs/twi-stop.png"
START = '\n/* scm-toolkit:start */\n'
END = '\n/* scm-toolkit:end */\n'
CUSTOM_CSS_START = '\n/* sweetiebot-custom-css:start */\n'
CUSTOM_CSS_END = '\n/* sweetiebot-custom-css:end */\n'
CODEX_START = '\n/* scm-toolkit-codex-countdown:start */\n'
CODEX_END = '\n/* scm-toolkit-codex-countdown:end */\n'
CODEX_HIDE_RESET_START = '\n/* scm-toolkit-codex-hide-reset-times:start */\n'
CODEX_HIDE_RESET_END = '\n/* scm-toolkit-codex-hide-reset-times:end */\n'
CODEX_LIMIT_START = '\n/* scm-toolkit-codex-limit-controls:start */\n'
CODEX_LIMIT_END = '\n/* scm-toolkit-codex-limit-controls:end */\n'
CODEX_PROMOTIONS_START = ui_customizations.PROMOTIONS_START
CODEX_TIMESTAMPS_START = '\n/* scm-toolkit-codex-timestamps:start */\n'
CODEX_TIMESTAMPS_END = '\n/* scm-toolkit-codex-timestamps:end */\n'
CODEX_DICTATION_START = '\n/* scm-toolkit-codex-dictation:start */\n'
CODEX_DICTATION_END = '\n/* scm-toolkit-codex-dictation:end */\n'

CODEX_LABELS_START = '\n/* scm-toolkit-codex-model-labels:start */\n'
CODEX_LABELS_END = '\n/* scm-toolkit-codex-model-labels:end */\n'
CODEX_WINDOW_LABEL_START = '\n/* scm-toolkit-codex-window-label:start */\n'
CODEX_WINDOW_LABEL_END = '\n/* scm-toolkit-codex-window-label:end */\n'
CODEX_EXTENSION_ID = 'openai.chatgpt'


def ai_wrapper_path():
    configured = os.environ.get(
        "SCM_TOOLKIT_AI_WRAPPER_PATH", "~/.local/bin/scm-toolkit-git"
    )
    return Path(configured).expanduser()


def legacy_ai_wrapper_path():
    return Path("~/.local/bin/git-auto-title").expanduser()


def sync_ai_wrapper(remove=False, check=False, destination=None):
    primary = Path(destination) if destination is not None else ai_wrapper_path()
    # Validate the entire source import closure before any managed files change.
    if not remove:
        wrapper_dependencies.validate_imports(HERE)
    primary_files = wrapper_dependencies.wrapper_files(HERE, primary)

    manage_legacy = os.name != "nt" and (destination is None or primary == ai_wrapper_path())
    legacy = legacy_ai_wrapper_path()
    legacy_links = []
    if manage_legacy and legacy != primary and (legacy.exists() or legacy.is_symlink()):
        legacy_links = [
            (legacy, primary),
            (legacy.with_name(legacy.name + "-spellcheck.py"),
             primary.with_name(primary.name + "-spellcheck.py")),
        ]

    for target in primary_files:
        if not remove and target.is_symlink():
            raise RuntimeError(f"Refusing to overwrite symlinked AI wrapper: {target}")

    changed = False
    for target, source in primary_files.items():
        if remove:
            exists = target.exists() or target.is_symlink()
            changed |= exists
            if exists and not check:
                target.unlink()
            continue
        expected = source.read_bytes()
        current = target.read_bytes() if target.exists() else None
        executable = target.exists() and (os.name == "nt" or bool(target.stat().st_mode & 0o111))
        needs_update = current != expected or not executable
        changed |= needs_update
        if needs_update and not check:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(expected)
            target.chmod(0o755)

    for legacy_target, canonical_target in legacy_links:
        if remove:
            exists = legacy_target.exists() or legacy_target.is_symlink()
            changed |= exists
            if exists and not check:
                legacy_target.unlink()
            continue
        points_to_canonical = (
            legacy_target.is_symlink()
            and legacy_target.resolve(strict=False)
            == canonical_target.resolve(strict=False)
        )
        changed |= not points_to_canonical
        if not points_to_canonical and not check:
            if legacy_target.exists() or legacy_target.is_symlink():
                legacy_target.unlink()
            legacy_target.parent.mkdir(parents=True, exist_ok=True)
            legacy_target.symlink_to(canonical_target)

    if not remove and not check:
        wrapper_dependencies.validate_imports(primary.parent)
    return changed


def background_runtime_needs_refresh():
    """An existing detached runtime may remain stale even after every job completes."""
    import background_commit

    target = background_commit.jobs_home() / "runtime"
    if not target.is_dir():
        return False
    expected = wrapper_dependencies.runtime_sources(HERE)
    expected.update({
        "pony-git-publish.js": HERE.parent / "extension/commits/pony/publish.js",
        "push-protection.js": HERE.parent / "extension/commits/push-protection.js",
    })
    return any(not (target / name).is_file()
               or (target / name).read_bytes() != source.read_bytes()
               for name, source in expected.items())


def background_update_guard(args, wrapper):
    if os.name != "nt" or args.codex_only:
        return nullcontext()
    import background_commit
    from windows_tasks import quiesce_commit_worker

    runtime = background_commit.jobs_home() / "runtime/background-commit.py"
    scripts = [runtime, wrapper.with_name("background-commit.py"),
               importaliases.source_path(HERE, "background-commit.py")]
    scripts.extend(path / "background-commit.py" for path in
                   workspace_search.installed_versions(workspace_search.default_extensions_dir()))
    return quiesce_commit_worker(background_commit.LABEL, runtime, scripts, removing=args.uninstall)


def resume_stalled_background_jobs():
    """Restore a detached runtime left stale by earlier installations."""
    import background_commit

    home = background_commit.jobs_home()
    if not home.is_dir():
        return False
    pending = False
    for file in home.glob("*/job.json"):
        if file.is_symlink() or file.parent.is_symlink():
            continue
        try:
            job = background_commit.read_journal(file)
        except (OSError, ValueError, TypeError):
            continue
        if (isinstance(job, dict) and isinstance(job.get("gitdir"), str)
                and isinstance(job.get("root"), str)
                and job.get("phase") not in ("done", "cancelled")):
            pending = True
            break
    if not pending and not background_runtime_needs_refresh():
        return False

    # The login agent runs this detached copy, not the freshly installed wrapper.
    # Refresh it even when there are no pending jobs to launch.
    script = background_commit.runtime()
    wrapper_dependencies.validate_imports(script.parent)
    if pending:
        subprocess.Popen([sys.executable, str(script), "--resume"],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True,
                         **background_process_options())
    return True


def ai_model_picker_path():
    configured = os.environ.get(
        "SCM_TOOLKIT_MODEL_PICKER_PATH", "~/.local/bin/scm-toolkit-models" + (".pyw" if os.name == "nt" else "")
    )
    return Path(configured).expanduser()


def sync_model_picker(enabled=True, remove=False, check=False, destination=None):
    destination = (
        Path(destination) if destination is not None else ai_model_picker_path()
    )
    source = importaliases.source_path(HERE, "model-picker.py")
    should_remove = remove or not enabled

    if should_remove:
        changed = destination.exists() or destination.is_symlink()
        if changed and not check:
            destination.unlink()
        return changed

    if destination.is_symlink():
        raise RuntimeError(f"Refusing to overwrite symlinked model picker: {destination}")

    expected = source.read_bytes()
    current = destination.read_bytes() if destination.exists() else None
    executable = destination.exists() and (os.name == "nt" or bool(destination.stat().st_mode & 0o111))
    changed = current != expected or not executable

    if changed and not check:
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(expected)
        destination.chmod(0o755)

    return changed


def unpack_edit(edit):
    if len(edit) == 2:
        original, replacement = edit
        return original, replacement, 1
    original, replacement, expected_count = edit
    return original, replacement, expected_count


def graph_open_working_file_edits(js):
    anchor = "workbench.scm.action.graph.openFile"
    anchor_index = js.find(anchor)
    if anchor_index < 0:
        raise ValueError(
            "Unsupported VS Code build: Source Control Graph Open File anchor does not match."
        )

    segment = js[anchor_index : anchor_index + 6000]
    pattern = re.compile(
        r"(?P<prefix>[A-Za-z_$][\w$]*\.openEditor\(\{resource:)"
        r"(?P<change>[A-Za-z_$][\w$]*)\.modifiedUri"
        r"(?P<suffix>,label:)"
    )
    matches = list(pattern.finditer(segment))
    if len(matches) != 1:
        raise ValueError(
            "Unsupported VS Code build: Source Control Graph Open File action does not match."
        )

    match = matches[0]
    original = match.group(0)
    # VS Code keeps an untouched browser tab URL as an empty string. Treat that
    # as blank too so native New Tab actions keep receiving the configured home.
    replacement = (
        f'{match.group("prefix")}{match.group("change")}.modifiedUri'
        '.with({scheme:"file",query:""})'
        f'{match.group("suffix")}'
    )
    return [(original, replacement)]


def graph_privacy_audit_edits(js, command):
    """Add a native Graph header action without enabling proposed extension APIs."""
    ident = r"[A-Za-z_$][\w$]*"
    member = rf"{ident}(?:\.{ident})*"
    # Anchor the action to the native refresh registration, not the SCM view
    # title or a DOM label. Capture the actual register function, base class,
    # view ID, icon namespace, and menu ID from the same compiled registration.
    pattern = re.compile(
        rf"(?P<register>{ident})\(class extends (?P<base>{member})\s*"
        rf"\{{constructor\(\)\{{super\(\{{id:[\x22\x27]workbench\.scm\.action\.graph\.refresh[\x22\x27],"
        rf"[^{{}}]{{0,400}}?viewId:(?P<view>{member}),"
        rf"[^{{}}]{{0,200}}?icon:(?P<icons>{member})\.refresh,"
        rf"menu:\{{id:(?P<menu>{member}),group:[\x22\x27]navigation[\x22\x27],"
    )
    matches = list(pattern.finditer(js))
    if len(matches) != 1:
        if "workbench.scm.action.graph.refresh" in js:
            print("Warning: native Graph privacy audit button anchor unavailable; use the Command Palette.", flush=True)
        return []
    match = matches[0]
    # The repository picker uses the context-key expression factory in the
    # immediately preceding native Graph actions. Reuse it for workspace trust.
    nearby = js[max(0, match.start() - 12000):match.start()]
    factories = set(re.findall(
        rf"(?P<factory>{member})\.has\([\x22\x27]scm\.providerCount[\x22\x27]\)",
        nearby,
    ))
    if len(factories) != 1:
        print("Warning: Graph privacy audit workspace-trust anchor unavailable; use the Command Palette.", flush=True)
        return []
    factory = factories.pop()
    action = (
        f'{match["register"]}(class extends {match["base"]}{{constructor(){{super({{'
        'id:"sweetiebot.graph.auditRepositoryPrivacy",title:"Audit Repository Privacy",'
        f'viewId:{match["view"]},f1:!1,icon:{match["icons"]}.shield,'
        f'precondition:{factory}.has("isWorkspaceTrusted"),'
        f'menu:{{id:{match["menu"]},when:{factory}.has("isWorkspaceTrusted"),'
        'group:"navigation",order:900}})}'
        f'async runInView(accessor){{await accessor.get({command}).executeCommand("sweetiebot.auditRepositoryPrivacy")}}'
        '});'
    )
    return [(match.group(0), action + match.group(0))]


def graph_open_commit_action_edits(js):
    """Replace only the native graph row's inline action; keep its context menu."""
    ident = r"[A-Za-z_$][\w$]*"
    # Workbench's history-item renderer has the native hover content and the
    # inline action together. Capture those locals from the same renderer.
    actions_pattern = re.compile(
        rf"(?P<template>{ident})\.actionBar\.context=(?P<item>{ident})[,;]"
        rf"(?P=template)\.actionBar\.setActions\("
        rf"(?P<actions>{ident}\({ident},(?P<quote>[\x22\x27])inline(?P=quote)\)\.primary)\)"
    )
    hover_pattern = re.compile(
        rf"(?P<service>this\.{ident})\.setupDelayedHover\("
        rf"(?P<template>{ident})\.element,\{{\.\.\.(?P<options>{ident}),"
        rf"content(?::(?P<content>{ident}))?\}}"
    )
    # Reject duplicate native action renderers even when only one has a
    # matching nearby hover. Otherwise an unrelated or changed renderer could
    # silently receive the patch, leaving another renderer inconsistent.
    actions = list(actions_pattern.finditer(js))
    if len(actions) != 1:
        raise ValueError(
            "Unsupported VS Code build: Source Control Graph inline action is ambiguous."
        )
    possible = []
    for action in actions:
        nearby = js[max(0, action.start() - 6000):action.start()]
        hovers = [
            match for match in hover_pattern.finditer(nearby)
            if match.group("template") == action.group("template")
        ]
        if len(hovers) == 1:
            possible.append((action, hovers[0]))
    if len(possible) != 1:
        raise ValueError(
            "Unsupported VS Code build: Source Control Graph inline commit action or native hover changed."
        )
    action, hover = possible[0]
    content = hover.group("content") or "content"
    replacement = (
        f'{action.group("template")}.actionBar.context={action.group("item")},'
        f'{action.group("template")}.actionBar.setActions('
        f'scmToolkitGraphCommitActions({action.group("actions")},'
        f'{hover.group("service")},{action.group("template")}.element,'
        f'{content},{hover.group("options")}))'
    )
    return [(action.group(0), replacement)]


def source_control_label_edits(js, label):
    if label == "Source Control":
        return []

    anchor = 'workbench.scm.views.state'
    anchor_indexes = [match.start() for match in re.finditer(re.escape(anchor), js)]
    if len(anchor_indexes) != 1:
        raise ValueError(
            "Unsupported VS Code build: Source Control view-container anchor does not match."
        )

    anchor_index = anchor_indexes[0]
    start = max(0, anchor_index - 800)
    segment = js[start : anchor_index + len(anchor)]
    matches = list(re.finditer(
        r"""title\s*:\s*[\w$]+\(\s*(?:\d+|"[^"]*"|'[^']*')\s*,\s*(["'])Source Control\1\s*\)""",
        segment,
    ))
    if len(matches) != 1:
        raise ValueError(
            "Unsupported VS Code build: Source Control app-bar label does not match."
        )

    match = matches[0]
    suffix = segment[match.end() :]
    original = match.group(0) + suffix
    # localize2 uses the numeric NLS entry before its fallback text. A custom
    # label must supply both title fields directly to bypass that lookup.
    replacement = "title:" + json.dumps({"value": str(label), "original": str(label)}) + suffix
    edits = [(original, replacement)]
    # Moving Changes into the panel uses its view title instead of the original
    # container title. Follow the shared containerTitle variable in that view.
    views = js[anchor_index:anchor_index + 4000]
    identifier = r"[A-Za-z_$][\w$]*"
    view = re.search(
        rf'containerTitle:(?P<title>{identifier}),name:{identifier}\('
        rf'(?:\d+|"[^"]*"),"Changes"\),singleViewPaneContainerTitle:(?P=title)',
        views,
    )
    if view:
        assignments = list(re.finditer(
            rf'(?<![\w$]){re.escape(view.group("title"))}={identifier}\([^;]*?\)',
            views[:view.start()],
        ))
        if len(assignments) != 1:
            raise ValueError("Unsupported VS Code build: Source Control panel title does not match.")
        original = assignments[0].group(0)
        edits.append((original, view.group("title") + "=" + json.dumps(str(label))))
    return edits


def browser_globe_new_tab_edits(js, home_url=None):
    ident = r"[A-Za-z_$][\w$]*"
    pattern = re.compile(
        rf"id:(?P<commands>{ident})\.OpenOrList,.*?"
        rf"async run\((?P<accessor>{ident})\)\{{"
        rf"let {ident}=(?P=accessor)\.get\({ident}\),"
        rf"{ident}=(?P=accessor)\.get\((?P<service>{ident})\);"
        rf"if\({ident}\.getContextualBrowserViews\(\)\.size>0\)"
    )
    matches = list(pattern.finditer(js))
    if len(matches) != 1:
        raise ValueError("Unsupported VS Code build: browser globe action does not match.")
    match = matches[0]
    original = match.group(0)
    start = f'async run({match.group("accessor")}){{'

    # Preserve the group containing the currently active editor, including
    # splits and auxiliary windows. Scope the override to Sweetiebot's globe;
    # normal Browser: Open commands keep their configured placement.
    options = '{scmToolkitPreferActiveGroup:true}'
    if home_url is not None:
        options = (
            '{url:' + json.dumps(home_url or "https://chatgpt.com/")
            + ',scmToolkitPreferActiveGroup:true}'
        )
    replacement = original.replace(
        start,
        start + f'return {match.group("accessor")}.get({match.group("service")})'
        f'.executeCommand({match.group("commands")}.Open,{options});',
        1,
    )

    # Open accepts URL/side options, but ordinarily resolves the main/default
    # editor group. Honor our opt-in group hint using the active editor pane.
    # Explicit open-to-side still wins, and other calls remain unchanged.
    command_prefix = rf'id:{re.escape(match.group("commands"))}\.'
    open_anchor = command_prefix + 'Open,'
    opens = list(re.finditer(open_anchor, js))
    if len(opens) != 1:
        raise ValueError("Unsupported VS Code build: browser open action does not match.")
    open_segment = js[opens[0].end():opens[0].end() + 8500]
    # A neighboring action can reuse a minified local name for its editor service.
    next_action = re.search(rf'{command_prefix}{ident},', open_segment)
    if next_action:
        open_segment = open_segment[:next_action.start()]
    run = re.search(
        rf'async run\((?P<accessor>{ident}),(?P<arg>{ident})\)\{{',
        open_segment[:2500],
    )
    if not run:
        raise ValueError("Unsupported VS Code build: browser open arguments do not match.")
    body = open_segment[run.end():]
    preferred = re.search(
        rf'(?P<browser>{ident})\.getPreferredGroup\('
        rf'(?P<options>{ident})\.openToSide\?(?P<side>{ident}):'
        rf'(?P<fallback>void 0|undefined)\)',
        body[:2500],
    )
    if not preferred:
        raise ValueError("Unsupported VS Code build: browser open placement does not match.")
    before = body[:preferred.start()]
    after = body[preferred.end():preferred.end() + 4000]
    bindings = re.findall(
        rf'(?<![\w$])({ident})\s*=\s*{re.escape(run.group("accessor"))}'
        rf'\.get\({ident}\)',
        before,
    )
    editors = [
        name for name in bindings
        if re.search(rf'(?<![\w$]){re.escape(name)}\.openEditor\(', after)
    ]
    if len(editors) != 1:
        raise ValueError("Unsupported VS Code build: browser open editor service does not match.")
    native_original = preferred.group(0)
    native_replacement = (
        f'{preferred.group("browser")}.getPreferredGroup('
        f'{preferred.group("options")}.openToSide?{preferred.group("side")}:'
        f'{preferred.group("options")}.scmToolkitPreferActiveGroup?'
        f'{editors[0]}.activeEditorPane?.group:{preferred.group("fallback")})'
    )
    return [(original, replacement), (native_original, native_replacement)]


def browser_cross_window_reopen_edits(js):
    """Reopen foreign browser editor IDs instead of attaching to their native view."""
    anchor = "closed during creation"
    if anchor not in js:
        return []  # Older builds without the native Integrated Browser.

    ident = r"[A-Za-z_$][\w$]*"
    pattern = re.compile(
        rf"getOrCreateLazy\((?P<data>{ident})\)"
        rf"\{{return this\._getOrCreateLazy\((?P=data)\)\}}"
    )
    # Restrict the match to the service containing the browser-creation error,
    # rather than rewriting another module's similarly named public method.
    matches = [
        match for match in pattern.finditer(js)
        if 0 < js.find(anchor, match.end()) - match.end() < 12000
    ]
    if len(matches) != 1:
        raise ValueError(
            "Unsupported VS Code build: browser view window handoff does not match."
        )

    match = matches[0]
    data = match.group("data")
    original = match.group(0)
    # The main process returns an existing browser view without emitting a
    # creation event to a *different* workbench window that imported its ID.
    # Keep locally registered views (also used by native auxiliary windows);
    # otherwise reopen the saved URL under a fresh view ID in the target.
    replacement = (
        f"getOrCreateLazy({data}){{return this._getOrCreateLazy("
        f"this._known.has({data}.id)?{data}:"
        f"{{...{data},id:globalThis.crypto.randomUUID()}})}}"
    )
    return [(original, replacement)]


def browser_chatgpt_home_edits(js, home_url="https://chatgpt.com/"):
    anchor = "Invalid browser view resource:"
    anchor_index = js.find(anchor)
    if anchor_index < 0:
        raise ValueError(
            "Unsupported VS Code build: Integrated Browser resolver anchor does not match."
        )

    segment = js[anchor_index : anchor_index + 4000]
    pattern = re.compile(
        r"(?P<prefix>[A-Za-z_$][\w$]*\.getOrCreateLazy\(\{id:"
        r"[A-Za-z_$][\w$]*\.id,\.\.\.(?:(?P<normalize>[A-Za-z_$][\w$]*)\()?"
        r"(?P<options>[A-Za-z_$][\w$]*)\?\.viewState"
        r"(?(normalize)\)))(?P<suffix>\}\))"
    )
    matches = list(pattern.finditer(segment))
    if len(matches) != 1:
        raise ValueError(
            "Unsupported VS Code build: Integrated Browser resolver does not match."
        )

    match = matches[0]
    original = match.group(0)
    destination = home_url or "https://chatgpt.com/"
    saved_url = f'{match.group("options")}?.viewState?.url'
    if match.group("normalize"):
        saved_url = f'{match.group("normalize")}({match.group("options")}?.viewState)?.url'
    replacement = (
        f'{match.group("prefix")},url:{saved_url}'
        f'||{json.dumps(destination)}{match.group("suffix")}'
    )
    return [(original, replacement)]


def extension_update_toolbar_edits(js):
    changes = []
    search_toolbar = re.search(
        r'extensions-search-actions-container"\)\);this\._register\(this\.instantiationService\.createInstance\('
        r'[\w$]+,[\w$]+,([\w$]+),\{toolbarOptions:', js
    )
    for command in ("checkForUpdates", "updateAllExtensions"):
        anchor = f'id:"workbench.extensions.action.{command}"'
        if anchor not in js:
            continue
        start = js.index(anchor)
        segment = js[start:start + 800]
        match = re.search(r'group:"1_updates",order:[12]', segment)
        if not match:
            raise ValueError("Unsupported VS Code build: extension update menu does not match.")
        original = segment[:match.end()]
        replacement = original
        if search_toolbar:
            # This toolbar belongs to the Extensions search header itself, so
            # its actions survive moving the view between sidebar and panel.
            replacement = replacement.replace(
                'menu:[',
                f'menu:[{{id:{search_toolbar.group(1)},group:"navigation",order:'
                f'{1 if command == "checkForUpdates" else 2}}},',
                1,
            )
        changes.append((original, replacement))
    return changes


def window_title_status_edits(js):
    # Accessibility can append activeEditorState implicitly. Native VS Code only
    # listens for decoration changes when the title template includes it
    # explicitly, leaving e.g. "Modified" behind after an external commit.
    # Subscribe for every active editor, including accessibility mode changes.
    original = (
        'this.titleIncludesEditorState&&this.activeEditorListeners.add('
        'this.decorationsService.onDidChangeDecorations(()=>this.titleUpdater.schedule()))'
    )
    if original not in js:
        if 'checkTitleVariables(){' in js:
            raise ValueError("Unsupported VS Code build: window title status listener does not match.")
        return []  # Older builds and synthetic fixtures without the title service.
    if js.count(original) != 1:
        raise ValueError("Unsupported VS Code build: window title status listener is ambiguous.")
    return [(original, original.removeprefix('this.titleIncludesEditorState&&'))]


def window_title_push_edits(js):
    if 'getFullWindowTitle(){' not in js:
        return []
    registration = 'this.checkTitleVariables(),this.registerListeners()'
    pattern = re.compile(
        r'getFullWindowTitle\(\)\{let\{prefix:([\w$]+),suffix:([\w$]+)\}'
        r'=this\.getTitleDecorations\(\),([\w$]+)='
        r'this\.getWindowTitle\(\)\|\|this\.productService\.nameLong;'
    )
    matches = list(pattern.finditer(js))
    if len(matches) != 1 or js.count(registration) != 1:
        raise ValueError("Unsupported VS Code build: window push title does not match.")
    original = matches[0].group(0)
    replacement = original.replace(
        'this.getWindowTitle()||this.productService.nameLong;',
        '(this.getWindowTitle(this.configurationService.getValue("sweetiebot.windowName")'
        '||this.configurationService.getValue("window.title"))||this.productService.nameLong)'
        '+(this.configurationService.getValue("sweetiebot.windowShowPushingStatus")!==false&&'
        'this.contextKeyService.getContextKeyValue("sweetiebot.pushPending")?" — Pushing":"");',
    )
    return [
        (registration, 'this.checkTitleVariables(),'
         'this.registerVariables([{name:"sweetiebotPushPending",contextKey:"sweetiebot.pushPending"}]),'
         'this.registerListeners()'),
        (original, replacement),
    ]


def window_title_repository_edits(js):
    edits = []
    # A single-root window has a useful name before its workspace label loads.
    root = re.search(r'rootName:([\w$]+),rootPath:[\w$]+,rootNameShort:[\w$]+', js)
    workspace = re.search(r'getWindowTitle\(\)\{let [\w$]+=this.editorService.activeEditor,([\w$]+)=this.contextService.getWorkspace\(\)', js)
    if root and workspace:
        token = workspace.group(1)
        edits.append((root.group(), root.group().replace('rootName:' + root.group(1),
            f'rootName:({root.group(1)}||({token}.folders.length===1?{token}.folders[0].name:""))', 1)))
    # Native SCM normally chooses an active repository from the active editor.
    # With no editor, use the sole visible repository for title context only.
    # The native observable was renamed from _visibleRepositories to _repositories.
    def active_repository(reader):
        visible = f'(this._visibleRepositories??this._repositories)?.read({reader})??[]'
        fallback = f'((repos)=>repos.length===1?{{repository:repos[0]}}:undefined)({visible})'
        return f'(this.scmViewService.activeRepository.read({reader})??{fallback})'

    history = re.search(
        r'this\._activeRepositoryHistoryItemRefName=[\w$]+\(([\w$]+)=>'
        r'this\.scmViewService\.activeRepository\.read\(\1\)\?\.repository'
        r'\.provider\.historyProvider\.read\(\1\)\?\.historyItemRef\.read\(\1\)\?\.name', js)
    if history:
        reader = history.group(1)
        # Git publishes the checkout status independently of the history graph.
        # Use an idle, unambiguous named-branch status before waiting for its
        # history ref. Preserve native history semantics for other SCM providers,
        # detached HEADs, rebases, and ambiguous protected-branch decorations.
        status = (
            f'((provider)=>{{const history=provider?.historyProvider.read({reader})?.historyItemRef.read({reader})?.name;'
            f'const command=provider?.statusBarCommands?.read({reader})?.[0];'
            'if(command?.id!=="git.checkout")return history;'
            r'const match=/^\$\((git-branch|git-branch-changes|git-branch-staged-changes|lock)\) (.+)$/.exec(command.title);'
            'if(!match)return history;let name=match[2];'
            r'if(match[1]==="git-branch-changes")name=name.replace(/\*$/,"");'
            r'else if(match[1]==="git-branch-staged-changes")name=name.replace(/\*?\+$/,"");'
            'else if(match[1]==="lock"&&/[*+!]$/.test(name))return history;'
            f'return name||history;}})({active_repository(reader)}?.repository.provider)'
        )
        prefix = history.group().split('=>', 1)[0] + '=>'
        edits.append((history.group(), prefix + status))
    else:
        # Keep the single-repository fallback for native bundles whose history
        # reference expression differs from the status-aware pattern above.
        history_prefix = re.search(r'this\._activeRepositoryHistoryItemRefName=[\w$]+\(([\w$]+)=>this\.scmViewService\.activeRepository\.read\(\1\)\?\.repository', js)
        if history_prefix:
            reader = history_prefix.group(1)
            active = f'this.scmViewService.activeRepository.read({reader})'
            edits.append((history_prefix.group(), history_prefix.group().replace(active, active_repository(reader), 1)))
    context = re.search(r'let ([\w$]+)=this\.scmViewService\.activeRepository\.read\(([\w$]+)\),([\w$]+)=this\._activeRepositoryHistoryItemRefName\.read\(\2\)', js)
    if context:
        reader = context.group(2)
        active = f'this.scmViewService.activeRepository.read({reader})'
        edits.append((context.group(), context.group().replace(active, active_repository(reader), 1)))
    return edits


def window_title_refresh_edits(js):
    # Resolve the title service's own window, including secondary windows.
    window = re.search(r'doUpdateTitle\(\)\{(?:(?!getFullWindowTitle\(\)\{)[\s\S])*?let [\w$]+=([\w$]+\(this\.windowId,!0\)\.window);', js)
    if not window:
        return []  # Synthetic fixtures without a native window.
    listener = 'registerListeners(){this._register(this.configurationService.onDidChangeConfiguration('
    start = js.rfind(listener, 0, window.start())
    if start < 0:
        raise ValueError('Unsupported VS Code build: window title refresh listener does not match.')
    refresh = (
        'const sweetiebotTitleWindow=' + window.group(1) + ';'
        'const sweetiebotRefreshTitle=()=>this.titleUpdater.schedule();'
        'sweetiebotTitleWindow.addEventListener("focus",sweetiebotRefreshTitle);'
        # Workspace labels and SCM context can arrive after the first render.
        # Retry briefly at startup without keeping an ongoing polling timer.
        'const sweetiebotTitleTimers=[0,250,1000,3000].map(delay=>'
        'sweetiebotTitleWindow.setTimeout(sweetiebotRefreshTitle,delay));'
        'this._register({dispose:()=>{'
        'sweetiebotTitleWindow.removeEventListener("focus",sweetiebotRefreshTitle);'
        'sweetiebotTitleTimers.forEach(timer=>sweetiebotTitleWindow.clearTimeout(timer));}});'
    )
    boundary = re.search(r'}\s*onConfigurationChanged\(', js[start:window.start()])
    if not boundary:
        raise ValueError('Unsupported VS Code build: window title refresh listener boundary does not match.')
    original = js[start:start + boundary.start() + 1]
    return [(original, original.replace('registerListeners(){', 'registerListeners(){' + refresh, 1))]


def window_title_naming_edits(js):
    if 'getWindowTitle(){' not in js:
        return []
    start = js.index('getWindowTitle(){')
    end = js.find('isCustomTitleFormat(){', start)
    if end < 0 or js.count('getWindowTitle(){') != 1:
        raise ValueError("Unsupported VS Code build: window naming API does not match.")
    original = js[start:end]
    template = re.search(r'let ([\w$]+)=this.configurationService.getValue\("window.title"\);', original)
    render = re.search(r'return ([\s\S]*)\}$', original)
    if not template or not render:
        raise ValueError("Unsupported VS Code build: window naming template does not match.")
    replacement = original[:render.start()] + (
        f'return ({render.group(1)})+(scmToolkitTitle===undefined&&'
        'this.configurationService.getValue("sweetiebot.windowShowPushingStatus")!==false&&'
        'this.contextKeyService.getContextKeyValue("sweetiebot.pushPending")?" — Pushing":"")}')
    replacement = replacement.replace('getWindowTitle(){', 'getWindowTitle(scmToolkitTitle){', 1)
    replacement = replacement.replace(template.group(0),
        f'let {template.group(1)}=scmToolkitTitle??('
        'this.configurationService.getValue("sweetiebot.windowHeading")'
        '||this.configurationService.getValue("window.title"));'
        'if(this.configurationService.getValue("sweetiebot.windowShowModifiedStatus")===false)'
        f'{template.group(1)}={template.group(1)}.split("${{activeEditorState}}").join("");', 1)
    replacement = replacement.replace('!this.titleIncludesEditorState&&',
        f'this.configurationService.getValue("sweetiebot.windowShowModifiedStatus")!==false&&!{template.group(1)}.includes("${{activeEditorState}}")&&', 1)
    config = re.search(r'onConfigurationChanged\(([\w$]+)\)\{let ([\w$]+)=\1.affectsConfiguration\("window.title"\)', js)
    variables = re.search(r'checkTitleVariables\(\)\{let ([\w$]+)=this.configurationService.getValue\("window.title"\)', js)
    update = re.search(r'doUpdateTitle\(\)\{let ([\w$]+)=this.getFullWindowTitle\(\);if\(\1!==this.title\)\{', js)
    # VS Code 1.147 also refreshes folder-location metadata when the title
    # stays unchanged. Preserve that branch while tracking our visible heading.
    folder_update = re.search(
        r'doUpdateTitle\(\)\{let ([\w$]+)=this.getFullWindowTitle\(\),'
        r'([\w$]+)=this.folderLocationInfo,([\w$]+)=\2\?'
        r'`\$\{\2.uri.toString\(\)\}\|\$\{\2.label\}\|'
        r'\$\{\2.description\?\?""\}\|\$\{\2.icon\?\.id\?\?""\}`:"",'
        r'([\w$]+)=\3!==this.folderLocationKey;'
        r'if\(this.folderLocationKey=\3,\1===this.title\)'
        r'\4&&this.onDidChangeEmitter.fire\(\);else\{', js)
    # VS Code 1.150 includes session workspace metadata in the command-center
    # key. Preserve both native metadata sources and the unchanged-title event.
    session_update = re.search(
        r'doUpdateTitle\(\)\{let ([\w$]+)=this.getFullWindowTitle\(\),'
        r'([\w$]+)=this.folderLocationInfo,([\w$]+)=\2\?'
        r'`\$\{\2.uri.toString\(\)\}\|\$\{\2.label\}\|'
        r'\$\{\2.description\?\?""\}\|\$\{\2.icon\?\.id\?\?""\}`:"",'
        r'([\w$]+)=this.sessionWorkspaceTitle,([\w$]+)=`\$\{\3\}\|'
        r'\$\{\4\?`\$\{\4.label\}\|\$\{\4.icon\?\.id\?\?""\}\|'
        r'\$\{\4.color\?\?""\}\|\$\{\4.branch\?\?""\}`:""\}`,'
        r'([\w$]+)=\5!==this.commandCenterKey;'
        r'if\(this.commandCenterKey=\5,\1===this.title\)'
        r'\6&&this.onDidChangeEmitter.fire\(\);else\{', js)
    folder_update = folder_update or session_update
    if update:
        update_edit = (update.group(0), f'doUpdateTitle(){{let {update.group(1)}=this.getFullWindowTitle(),scmToolkitHeading=this.getWindowTitle();if({update.group(1)}!==this.title||scmToolkitHeading!==this.scmToolkitHeading){{this.scmToolkitHeading=scmToolkitHeading;')
    elif folder_update:
        before = folder_update.group(0)
        after = before.replace('=this.getFullWindowTitle(),', '=this.getFullWindowTitle(),scmToolkitHeading=this.getWindowTitle(),', 1)
        after = after.replace(f'{folder_update.group(1)}===this.title)', f'{folder_update.group(1)}===this.title&&scmToolkitHeading===this.scmToolkitHeading)', 1)
        after += 'this.scmToolkitHeading=scmToolkitHeading;'
        update_edit = (before, after)
    else:
        update_edit = None
    if not config or not variables or not update_edit:
        raise ValueError("Unsupported VS Code build: window naming listeners do not match.")
    focused = f'this.titleIncludesFocusedView={variables.group(1)}.includes("${{focusedView}}")'
    if js.count(focused) != 1:
        raise ValueError("Unsupported VS Code build: window naming focus listener does not match.")
    return [
        (original, replacement),
        update_edit,
        ('isCustomTitleFormat(){', 'isCustomTitleFormat(){if(this.configurationService.getValue("sweetiebot.windowHeading")||(this.configurationService.getValue("sweetiebot.windowShowPushingStatus")!==false&&this.contextKeyService.getContextKeyValue("sweetiebot.pushPending")))return!0;'),
        (config.group(0), config.group(0) + f'||{config.group(1)}.affectsConfiguration("sweetiebot.windowHeading")||{config.group(1)}.affectsConfiguration("sweetiebot.windowName")||{config.group(1)}.affectsConfiguration("sweetiebot.windowShowModifiedStatus")||{config.group(1)}.affectsConfiguration("sweetiebot.windowShowPushingStatus")'),
        (variables.group(0), variables.group(0).replace('this.configurationService.getValue("window.title")',
            '(this.configurationService.getValue("sweetiebot.windowHeading")||this.configurationService.getValue("window.title"))')),
        (focused, f'this.titleIncludesFocusedView=({variables.group(1)}+" "+(this.configurationService.getValue("sweetiebot.windowName")||"")).includes("${{focusedView}}")'),
    ]


def compact_window_edits(js, command="fe", configuration="Xe"):
    # Match the native titlebar layout rather than relying on SCM activation.
    ident = r"[A-Za-z_$][\w$]*"
    pattern = re.compile(
        r"layout\(" + ident + r"," + ident + r"\)\{if\(super\.layout\("
        + ident + r"," + ident + r"\)," + ident
        + r"\(this\.configurationService\)\)\{.{0,500}?"
        + r"this\.nativeHostService\.updateWindowControls"
    )
    matches = list(pattern.finditer(js))
    if len(matches) != 1:
        raise ValueError("Unsupported VS Code build: native titlebar layout does not match.")
    original = matches[0].group(0)
    replacement = original.replace(
        "{if(",
        "{this.instantiationService.invokeFunction(accessor=>scmToolkitMountCompactWindow("
        f"this.element.ownerDocument,this.nativeHostService,accessor.get({command}),"
        f"accessor.get({configuration}),scmToolkitSettings,this.element.ownerDocument!==document));if(",
        1,
    )
    return [(original, replacement)]


def workspace_trust_edits(js):
    ident = r"[A-Za-z_$][\w$]*"
    def unique(pattern):
        matches = re.findall(pattern, js)
        if len(matches) != 1:
            raise ValueError("Unsupported VS Code build: workspace trust API does not match.")
        return matches[0]
    registry = unique(r'(' + ident + r')\.registerCommand\("noop",\(\)=>\{\}\)')
    paths = unique(r'(' + ident + r')=\w+\("pathService"\)')
    requests = unique(r'(' + ident + r')=\w+\("workspaceTrustRequestService"\)')
    original = registry + '.registerCommand("noop",()=>{});'
    replacement = original + registry + '.registerCommand("sweetiebot.requestIndependentWorkspaceTrust",'
    replacement += ('accessor=>scmToolkitRequestIndependentWorkspaceTrust('
                    f'accessor.get({paths}).localUserHome,accessor.get({requests})));')
    replacement += registry + '.registerCommand("sweetiebot.kefaniaThemeColors",()=>scmToolkitKefaniaThemeColors());'
    return [(original, replacement)]


def pr_workspace_explorer_edits(js):
    """Show contents directly in every healthy single-folder workspace.

    This alters the tree input, not the workbench's saved workspace identity.
    """
    marker = "explorer.expandSingleFolderWorkspaces"
    if marker not in js:
        return []  # Synthetic fixtures and older builds without this feature.
    ident = r"[A-Za-z_$][\w$]*"
    # VS Code 1.142 inlines WorkbenchState.FOLDER as 2. VS Code 1.149
    # delegates the native decision to showsSingleFolder. VS Code 1.150
    # no longer passes the roots to that method.
    pattern = re.compile(
        rf"(?P<state>this\.contextService\.getWorkbenchState\(\)!==(?:{ident}\.FOLDER|2)"
        rf"|!this\.showsSingleFolder\((?P<native_roots>{ident})?\))"
        rf"\|\|(?P<roots>{ident})\[0\]\.error"
    )
    matches = [
        match for match in pattern.finditer(js)
        if match["native_roots"] in (None, match["roots"])
        and 0 <= js.find(marker, match.end()) - match.end() < 16000
    ]
    if len(matches) != 1:
        raise ValueError(
            "Unsupported VS Code build: Explorer single-root input anchor does not match."
        )
    match = matches[0]
    roots = match.group("roots")
    replacement = (
        f"({match.group('state')}&&!scmToolkitIsSingleRoot("
        f"this.contextService.getWorkspace(),{roots}))||{roots}[0].error"
    )
    # Scope the label to Explorer; other workspace/window labels stay native.
    # Parameter names vary across builds, so match the setter independently.
    title_pattern = re.compile(
        r"get singleViewPaneContainerTitle\(\)\{return this\.name\}"
        r"get autoReveal\(\)\{return this\._autoReveal\}"
        rf"set autoReveal\((?P<arg>{ident})\)\{{this\._autoReveal=(?P=arg)\}}"
        r"get name\(\)\{return this\.labelService\.getWorkspaceLabel\(this\.contextService\.getWorkspace\(\)(?:,\{withLocation:!0\})?\)\}"
    )
    titles = list(title_pattern.finditer(js))
    if len(titles) != 1:
        raise ValueError("Unsupported VS Code build: Explorer contents title anchor does not match.")
    original_title = titles[0].group(0)
    new_title = original_title.replace(
        "get name(){return ",
        'get name(){return this.contextService.getWorkspace().folders.length===1?this.contextService.getWorkspace().folders[0].name:',
        1,
    )
    return [(match.group(0), replacement), (original_title, new_title)]


def checkout_editor_edits(js, command):
    if 'this.extractEditorResources(' not in js:
        return []
    ident = r'[A-Za-z_$][\w$]*'
    single = (rf'async openEditor\(({ident}),{ident},{ident}\)\{{'
              rf'let {ident},{ident}=({ident})\(\1\)\?{ident}:\1\.options,')
    batch = (rf'async openEditors\(({ident}),{ident},({ident})\)\{{'
             rf'if\(\2\?\.validateTrust&&!await this\.handleWorkspaceTrust\(\1\)\)return\[\];')
    matches = [list(re.finditer(pattern, js)) for pattern in (single, batch)]
    if any(len(group) != 1 for group in matches):
        raise ValueError("Unsupported VS Code build: editor checkout guard anchors do not match.")
    one, many = (group[0] for group in matches)
    check = f"scmToolkitAllowCheckoutEditor(this,{command},"
    return [
        (one[0], one[0].replace('{', f'{{if(!await {check}{one[2]}({one[1]})?{{editor:{one[1]}}}:{one[1]}))return;', 1)),
        (many[0], many[0].replace('{', f'{{{many[1]}=(await Promise.all({many[1]}.map(async entry=>'
         f'await {check}entry)?entry:undefined))).filter(Boolean);if(!{many[1]}.length)return[];', 1)),
    ]


def magic_settings_only_edits(js):
    """Hide Sweetiebot from the native settings presentation, not its registry."""
    ident = r"[A-Za-z_$][\w$]*"
    pattern = re.compile(
        r"\bparseSetting\((?P<key>" + ident + r"),(?P<prop>" + ident
        + r")\)\{(?=if\(!this\.matchesScope\((?P=prop)\)\))"
    )
    matches = list(pattern.finditer(js))
    if len(matches) != 1:
        if "matchesScope(" in js:
            print("Warning: native Settings presentation anchor unavailable; preserving registered settings.", flush=True)
        return []
    match = matches[0]
    original = match.group(0)
    return [(original, original + f'if({match["key"]}.startsWith("sweetiebot."))return;')]


def edits(js=None, settings=None):
    command, notification, configuration, mcp, observe, dimension = "fe", "Le", "Xe", "Me", "pe", "xi"
    ident = r"[A-Za-z_$][\w$]*"

    if js is not None:
        def unique(pattern):
            matches = re.findall(pattern, js)
            if len(matches) != 1:
                raise ValueError("Unsupported VS Code build: internal API does not match.")
            return matches[0]

        command = unique(r"(" + ident + r')=\w+\("commandService"\)')
        notification = unique(r"(" + ident + r')=\w+\("notificationService"\)')
        configuration = unique(r"(" + ident + r')=\w+\("configurationService"\)')
        mcp = unique(r"(" + ident + r')=\w+\("IMcpService"\)')
        observe = unique(
            r"function (" + ident + r")\(s,o=" + ident
            + r"\.ofCaller\(\)\)\{return new " + ident
            + r"\(new " + ident + r"\(void 0,void 0,s\),s,void 0,o\)\}"
        )
        dimension = unique(
            r"t=new (" + ident + r")\(this\.element\.clientWidth-e,o\);if\(t\.width<0\)"
        )

    controls_mount = "this.disposables.add(this.toolbar)}static{this.ValidationTimeouts="
    if js is not None and controls_mount not in js:
        # VS Code 1.149 observes widget size after registering the toolbar.
        mounts = re.findall(
            rf'this\.disposables\.add\(this\.toolbar\);let [^{{}}]{{0,300}}'
            rf'"SCMInputWidget",\(\)=>\{{[^{{}}]{{1,200}}\}}[^{{}}]{{0,100}}'
            rf'this\.disposables\.add\({ident}\.observe\(this\.element\)\)'
            r'\}static\{this\.ValidationTimeouts=',
            js,
        )
        if len(mounts) == 1:
            controls_mount = mounts[0]
    controls_init = (
        f";this.scmToolkitControls=i.invokeFunction(accessor=>scmToolkitCreateControls(this,{observe},"
        f"accessor.get({command}),accessor.get({notification}),"
        f"accessor.get({configuration}),accessor.get({mcp}),scmToolkitSettings))"
    )

    changes = [
        (
            "dispose(){this.disposables?.dispose()}setButton(o){if(this.clear(),!!o){",
            "dispose(){scmToolkitDisposeActionButton(this);this.disposables?.dispose()}"
            "setButton(o){if(scmToolkitDeferActionButtonUpdate(this,o))return;"
            "if(this.clear(),!!o){",
        ),
        (
            "this.button.onDidClick(async()=>await this.executeCommand(o.command.id,...o.command.arguments||[])",
            "this.button.onDidClick(async()=>await scmToolkitRunActionButton(this)",
        ),
        (
            "run:async()=>{await this.executeCommand(n.id,...n.arguments||[])}",
            "run:async()=>{await scmToolkitRunActionButton(this,t,i.indexOf(n))}",
        ),
        (
            controls_mount,
            controls_mount.replace("}static{", controls_init + "}static{", 1),
        ),
        (
            "this.inputEditor.setModel(void 0),this.model=void 0;return}"
            "let e=o.repository.provider.inputBoxTextModel;",
            "this.inputEditor.setModel(void 0),this.model=void 0;"
            "this.scmToolkitControls.bind(void 0);return}"
            "let e=o.repository.provider.inputBoxTextModel;",
        ),
        (
            "this.toolbar.setInput(o),this.model={input:o,textModel:e}}get selections()",
            "this.toolbar.setInput(o),this.model={input:o,textModel:e};"
            "this.scmToolkitControls.bind(o)}get selections()",
        ),
        (
            f"t=new {dimension}(this.element.clientWidth-e,o);if(t.width<0)",
            f"t=new {dimension}(this.element.clientWidth-e-"
            "(this.scmToolkitControls?.width()??0),o);if(t.width<0)",
        ),
    ]
    if js is not None and settings:
        changes.extend(source_control_label_edits(js, settings["sourceControlLabel"]))

    if js is not None and settings and settings.get("graphOpenWorkingFile"):
        changes.extend(graph_open_working_file_edits(js))

    if js is not None:
        changes.extend(graph_privacy_audit_edits(js, command))

    if js is not None and settings and settings.get("graphPreferOpenCommit"):
        changes.extend(graph_open_commit_action_edits(js))

    if js is not None and settings and settings.get("browserGlobeNewTab"):
        home_url = None
        if settings.get("browserChatgptHome"):
            home_url = settings.get("browserHomeUrl", "https://chatgpt.com/")
        changes.extend(browser_globe_new_tab_edits(js, home_url))

    if js is not None:
        changes.extend(checkout_editor_edits(js, command))
        changes.extend(browser_cross_window_reopen_edits(js))
        changes.extend(window_title_status_edits(js))
        changes.extend(window_title_push_edits(js))
        changes.extend(window_title_naming_edits(js))
        changes.extend(window_title_repository_edits(js))
        changes.extend(window_title_refresh_edits(js))
        changes.extend(compact_window_edits(js, command, configuration))
        changes.extend(workspace_trust_edits(js))
        changes.extend(pr_workspace_explorer_edits(js))
        changes.extend(magic_settings_only_edits(js))

    if js is not None and settings and settings.get("browserChatgptHome"):
        changes.extend(browser_chatgpt_home_edits(js, settings.get("browserHomeUrl", "https://chatgpt.com/")))

    if js is not None and settings and settings.get("cmdClickCloseOthers"):
        modifier_pattern = re.compile(
            r"this\.setAltPressed\((" + ident + r")\.altKey\)"
        )
        events = modifier_pattern.findall(js)
        if len(events) != 2:
            raise ValueError(
                "Unsupported VS Code build: tab close-others modifier anchor does not match."
            )

        modifier_edits = {}
        for event in events:
            original = f"this.setAltPressed({event}.altKey)"
            replacement = (
                f"this.setAltPressed({event}.altKey||"
                f"scmToolkitSettings.cmdClickCloseOthers&&{event}.metaKey)"
            )
            key = (original, replacement)
            modifier_edits[key] = modifier_edits.get(key, 0) + 1

        changes.extend(
            (original, replacement, count)
            for (original, replacement), count in modifier_edits.items()
        )

    if js is not None:
        changes.extend(extension_update_toolbar_edits(js))

    return changes


def strip_payload(text):
    if START not in text:
        return text
    if text.count(START) != 1 or text.count(END) != 1:
        raise ValueError("Unexpected toolkit patch markers; refusing to modify this file.")
    before, rest = text.split(START, 1)
    _, after = rest.split(END, 1)
    return before + after


def strip_codex_payload(text):
    if CODEX_START not in text:
        return text
    if text.count(CODEX_START) != 1 or text.count(CODEX_END) != 1:
        raise ValueError("Unexpected Codex countdown patch markers; refusing to modify this file.")
    before, rest = text.split(CODEX_START, 1)
    _, after = rest.split(CODEX_END, 1)
    return before + after


def strip_codex_timestamps_payload(text):
    if CODEX_TIMESTAMPS_START not in text:
        return text
    if text.count(CODEX_TIMESTAMPS_START) != 1 or text.count(CODEX_TIMESTAMPS_END) != 1:
        raise ValueError("Unexpected Codex timestamp patch markers; refusing to modify this file.")
    before, rest = text.split(CODEX_TIMESTAMPS_START, 1)
    _, after = rest.split(CODEX_TIMESTAMPS_END, 1)
    return before + after


def codex_resolved_countdown_edits(js):
    """Newer builds resolve banner templates in an imported copy helper."""
    ident = r'[A-Za-z_$][\w$]*'
    aliases = set()
    for imported in re.finditer(r'import\{([^}]+)\}from["\']\./banner-copy-[^"\']+\.js["\'];', js):
        for specifier in imported[1].split(','):
            alias = re.fullmatch(rf'{ident}(?: as ({ident}))?', specifier.strip())
            if alias:
                aliases.add(alias[1] or specifier.strip())
    edits = []
    for binding in re.finditer(rf'let\{{title:({ident}),description:({ident})\}}=({ident}),', js):
        following = js[binding.end():binding.end() + 8000]
        if 'codex.rateLimitUpsellBanner.dismiss' not in following:
            continue
        before = js[max(0, binding.start() - 1000):binding.start()]
        calls = [match for match in re.finditer(
            rf'(?<![\w$]){re.escape(binding[3])}=({ident})\(({ident}),({ident})\),', before
        ) if match[1] in aliases]
        spans = list(re.finditer(
            rf'\(0,({ident})\.jsx\)\(`span`,\{{[^}}]*children:{re.escape(binding[2])}\}}\)', following))
        if not calls:
            continue
        if len(calls) != 1 or len(spans) != 1:
            raise ValueError('Unsupported Codex extension build: resolved usage-banner anchor is ambiguous.')
        call = calls[0]
        if f'{call[2]}.banner_type' not in following or f'{call[2]}.ctas' not in following:
            raise ValueError('Unsupported Codex extension build: resolved usage-banner input does not match.')
        edits.append((call[0], f'{binding[3]}=scmToolkitUsageResetCopy({call[2]},{call[3]},{call[1]},{spans[0][1]}.jsx),'))
    if len(edits) > 1:
        raise ValueError('Unsupported Codex extension build: resolved usage-banner anchor is ambiguous.')
    return edits


def codex_countdown_edits(js):
    identifier = r"[A-Za-z_$][\w$]*"
    pattern = re.compile(
        rf"(?<![\w$])(?P<title>{identifier})=(?P<date>{identifier})==null\?"
        rf"(?P<banner>{identifier})\.title:(?P=banner)\.title\.replaceAll\(`\{{time\}}`,(?P=date)\),"
        rf"(?P<description>{identifier})=(?P=date)==null\?(?P=banner)\.description:"
        rf"(?P=banner)\.description\.replaceAll\(`\{{time\}}`,(?P=date)\),"
    )
    matches = list(pattern.finditer(js))
    if not matches:
        resolved = codex_resolved_countdown_edits(js)
        if resolved:
            return resolved + codex_transcript_countdown_edits(js)
        return [codex_countdown_edit(js)]
    if len(matches) != 1:
        raise ValueError("Unsupported Codex extension build: usage-banner anchor is ambiguous.")
    match = matches[0]
    segment = js[match.end():match.end() + 8000]
    jsx = re.search(rf"\(0,({identifier})\.jsx\)\(`span`,\{{[^}}]*children:", segment)
    if jsx is None or "codex.rateLimitUpsellBanner.dismiss" not in segment:
        raise ValueError("Unsupported Codex extension build: usage-banner JSX anchor does not match.")
    banner = match.group("banner")
    edits = [(match.group(0),
        f'{match.group("title")}=scmToolkitUsageResetMessage({banner}.title,{banner}.reset_at,{jsx.group(1)}.jsx),'
        f'{match.group("description")}=scmToolkitUsageResetMessage({banner}.description,{banner}.reset_at,{jsx.group(1)}.jsx),')]
    weekly = re.compile(
        rf"(?<![\w$])(?P<display>{identifier})=(?P<date>{identifier})==null\?"
        rf"(?P<banner>{identifier})\.description:(?P=banner)\.description\.replace\(`\{{time\}}`,(?P=date)\),"
    )
    for match in weekly.finditer(js):
        before = js[max(0, match.start() - 4000):match.start()]
        reset = re.search(rf"({identifier}\.weeklyWindow\.resetsAt)==null\?null:", before)
        jsx = re.search(rf"\(0,({identifier})\.jsx\)", before)
        if reset is None or jsx is None:
            raise ValueError("Unsupported Codex extension build: weekly-reset anchor does not match.")
        edits.append((match.group(0),
            f'{match.group("display")}=scmToolkitUsageResetMessage({match.group("banner")}.description,{reset.group(1)},{jsx.group(1)}.jsx),'))
    edits.extend(codex_transcript_countdown_edits(js))
    return edits


def codex_transcript_countdown_edits(js):
    anchor = 'localConversation.usageLimit.upgrade.noReset'
    if anchor not in js:
        return []  # Older builds have no separate transcript usage-limit message.
    identifier = r"[A-Za-z_$][\w$]*"
    start = js.index(anchor)
    before = js[max(0, start - 3000):start]
    formatter = list(re.finditer(
        rf"(?P<display>{identifier})=(?P<reset>{identifier})==null\?null:"
        rf"{identifier}\({identifier},(?P=reset)\)", before))
    jsx = re.search(rf"\(0,({identifier})\.jsx\)", js[start:start + 5000])
    if len(formatter) != 1 or jsx is None:
        raise ValueError("Unsupported Codex extension build: transcript reset-time anchor does not match.")
    match = formatter[0]
    edits = [(match.group(0),
        f'{match.group("display")}={match.group("reset")}==null?null:'
        f'(0,{jsx.group(1)}.jsx)(`scm-toolkit-usage-reset-countdown`,'
        f'{{"reset-at":{match.group("reset")}}})')]
    messages = list(re.finditer(
        r"id:`localConversation\.usageLimit\.(?:upgrade|upgradeOrAddCredits|addCredits|retry)`,"
        r"defaultMessage:`[^`]*\bat \{resetDate\}[^`]*`", js))
    if not messages:
        raise ValueError("Unsupported Codex extension build: transcript usage-limit messages do not match.")
    for match in messages:
        original = match.group(0)
        replacement = original.replace('`,defaultMessage:', '.countdown`,defaultMessage:')
        replacement = replacement.replace('at {resetDate}', 'in {resetDate}')
        edits.append((original, replacement))
    return edits


def codex_rate_limit_script(sticker_enabled=True, cannon_enabled=False):
    """Embed user-private cached artwork or bundled Twilight in the local Codex webview."""
    script = (CODEX_ASSETS / "rate-limit-controls.js").read_text(encoding="utf-8")
    placeholder = '"__SCM_TOOLKIT_TWILIGHT_STOP_IMAGE__"'
    enabled_placeholder = '"__SCM_TOOLKIT_RATE_LIMIT_STICKER_ENABLED__"'
    if script.count(placeholder) != 1 or script.count(enabled_placeholder) != 1:
        raise ValueError("Codex sticker placeholders must each occur exactly once.")
    data_url = ""
    if sticker_enabled:
        custom = codex_sticker.load_sticker()
        if custom is None:
            png = TWILIGHT_STOP_PNG.read_bytes()
            if not png.startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError("Codex bundled Twilight sticker is not a PNG.")
            mime, data = "image/png", png
        else:
            mime, data = custom
        data_url = "data:" + mime + ";base64," + base64.b64encode(data).decode("ascii")
    script = (script.replace(placeholder, json.dumps(data_url))
              .replace(enabled_placeholder, "true" if sticker_enabled else "false"))
    if cannon_enabled:
        image = (CODEX_ASSETS.parent / 'imgs/activity-cannon.png').read_bytes()
        script += ('\nglobalThis.scmToolkitActivityCannonEnabled=true;globalThis.scmToolkitActivityCannonImage='
                   + json.dumps('data:image/png;base64,' + base64.b64encode(image).decode('ascii')) + ';\n'
                   + (CODEX_ASSETS / 'activity-cannon.js').read_text(encoding="utf-8"))
    return script


def codex_transcript_compact_edits(js, hide_reset_times=False):
    """Compact native warnings; hiding reset times also compacts timed warnings."""
    pattern = re.compile(
        r'id:`(?P<id>localConversation\.usageLimit\.[A-Za-z.]+)`,'
        r'defaultMessage:`(?P<message>[^`]*)`'
    )
    edits = []
    for match in pattern.finditer(js):
        key, message = match['id'], match['message']
        if '{resetDate}' in message and not hide_reset_times:
            continue
        if '.noReset' not in key and not re.search(
            r'\b(?:usage limit|try again later|rate limit)\b', message, re.I
        ):
            continue
        edits.append((match.group(0),
            f'id:`{key}.scmShort`,defaultMessage:`Rate limited`'))
    return edits


def codex_hidden_limit_banner_edits(js):
    """Remove the native composer's timed copy before React's first paint."""
    if 'codex.rateLimitUpsellBanner.dismiss' not in js:
        return []
    ident = r'[A-Za-z_$][\w$]*'
    pattern = re.compile(
        rf'(?P<title>{ident})=(?P<date>{ident})==null\?'
        rf'(?P<banner>{ident})\.title:(?P=banner)\.title\.replaceAll\(`\{{time\}}`,(?P=date)\),'
        rf'(?P<description>{ident})=(?P=date)==null\?'
        rf'(?P=banner)\.description:(?P=banner)\.description\.replaceAll\(`\{{time\}}`,(?P=date)\),')
    edits = [(match[0], f'{match["title"]}="Rate limited",{match["description"]}="",')
             for match in pattern.finditer(js)]
    # Newer Codex builds resolve backend banner copy as one object.
    resolved = list(re.finditer(rf'let\{{title:({ident}),description:({ident})\}}=({ident}),', js))
    for match in resolved:
        following = js[match.end():match.end() + 8000]
        if 'id:`codex.rateLimitUpsellBanner.dismiss`' not in following:
            continue
        original = match[0]
        edits.append((original, original.replace('}=' + match[3] + ',',
                      '}=scmToolkitCompactHiddenLimitBanner(' + match[3] + '),')))
        # Carry the exact pre-render compaction decision into the DOM. The
        # sticker must not rediscover a banner after its copy/CTAs are removed.
        description = re.search(
            rf'\(0,{ident}\.jsx\)\(`span`,\{{[^{{}}]*\bchildren:{match[2]}\}}\)',
            following)
        if description:
            span = description[0]
            edits.append((span, span.replace('`span`,{',
                '`span`,{"data-scm-toolkit-rate-limited":'
                f'scmToolkitIsHiddenLimitBanner({match[3]})?"true":void 0,', 1)))
        ctas = re.search(rf'let ({ident})=({ident})\.ctas\.filter\(({ident})\);', following)
        if ctas:
            edits.append((ctas[0], f'let {ctas[1]}=scmToolkitIsHiddenLimitBanner({match[3]})?[]:{ctas[2]}.ctas.filter({ctas[3]});'))
    return edits


def strip_codex_dictation_payload(text):
    if CODEX_DICTATION_START not in text:
        return text
    if text.count(CODEX_DICTATION_START) != 1 or text.count(CODEX_DICTATION_END) != 1:
        raise ValueError("Unexpected Codex dictation patch markers; refusing to modify this file.")
    before, rest = text.split(CODEX_DICTATION_START, 1)
    _, after = rest.split(CODEX_DICTATION_END, 1)
    return before + after


def codex_countdown_edit(js):
    matches = []
    pattern = re.compile(
        r"(?P<display>[A-Za-z_$][\w$]*)=(?P<reset>[A-Za-z_$][\w$]*)==null\?null:"
        r"(?P<formatter>[A-Za-z_$][\w$]*)\((?P<intl>[A-Za-z_$][\w$]*),"
        r"(?P=reset),(?P<flag>[A-Za-z_$][\w$]*)\),"
    )
    title = "You’re out of Codex messages"
    for match in pattern.finditer(js):
        if title in js[match.end() : match.end() + 40_000]:
            matches.append(match)

    if len(matches) != 1:
        raise ValueError("Unsupported Codex extension build: reset-time anchor does not match.")

    match = matches[0]
    jsx_match = re.search(
        r"\(0,([A-Za-z_$][\w$]*)\.jsx\)\([^,]+,\{id:"
        r"`codex\.upsellBanner\.general\.title`,defaultMessage:"
        r"`You’re out of Codex messages`",
        js[match.end() : match.end() + 40_000],
    )
    if jsx_match is None:
        raise ValueError("Unsupported Codex extension build: JSX anchor does not match.")

    jsx = jsx_match.group(1)
    original = match.group(0)
    replacement = (
        f'{match.group("display")}={match.group("reset")}==null?null:'
        f'(0,{jsx}.jsx)(`scm-toolkit-usage-reset-countdown`,{{'
        f'"reset-at":{match.group("reset")}'
        '}),'
    )
    return original, replacement


def transform_codex(js, enabled=False, hide_promotions=False, hide_timestamps=False, hide_dictation=False, remove=False, short_model_labels=False, hide_reset_times=False, window_label="Codex", sticker_enabled=True, cannon_enabled=False):
    if js.count(CODEX_LABELS_START) != js.count(CODEX_LABELS_END) or js.count(CODEX_LABELS_START) > 1:
        raise ValueError("Incomplete Codex model-label patch; refusing to overwrite it.")
    if CODEX_LABELS_START in js:
        before, rest = js.split(CODEX_LABELS_START, 1)
        _, after = rest.split(CODEX_LABELS_END, 1)
        js = before + after
    if js.count(CODEX_WINDOW_LABEL_START) != js.count(CODEX_WINDOW_LABEL_END) or js.count(CODEX_WINDOW_LABEL_START) > 1:
        raise ValueError("Incomplete Codex window-label patch; refusing to overwrite it.")
    if CODEX_WINDOW_LABEL_START in js:
        before, rest = js.split(CODEX_WINDOW_LABEL_START, 1)
        _, after = rest.split(CODEX_WINDOW_LABEL_END, 1)
        js = before + after
    js = codex_image_drop.transform(js, remove=remove)
    js = codex_recent_chats.transform(js, remove=remove)
    if js.count(CODEX_LIMIT_START) != js.count(CODEX_LIMIT_END) or js.count(CODEX_LIMIT_START) > 1:
        raise ValueError("Incomplete Codex limit-controls patch.")
    if CODEX_LIMIT_START in js:
        before, rest = js.split(CODEX_LIMIT_START, 1)
        payload, after = rest.split(CODEX_LIMIT_END, 1)
        js = before + after
        match = re.search(r'^/\* edits:(.*?) \*/$', payload, re.MULTILINE)
        if match is None:
            raise ValueError("Codex limit-controls metadata missing.")
        for original, replacement in reversed(json.loads(match[1])):
            if js.count(replacement) != 1:
                raise ValueError("Codex limit-controls patch changed; refusing to remove unrelated edits.")
            js = js.replace(replacement, original, 1)
    if js.count(CODEX_HIDE_RESET_START) != js.count(CODEX_HIDE_RESET_END) or js.count(CODEX_HIDE_RESET_START) > 1:
        raise ValueError("Incomplete Codex reset-time hiding patch; refusing to overwrite it.")
    if CODEX_HIDE_RESET_START in js:
        before, rest = js.split(CODEX_HIDE_RESET_START, 1)
        payload, after = rest.split(CODEX_HIDE_RESET_END, 1)
        js = before + after
        saved = re.search(r'^/\* edits:(.*?) \*/$', payload, re.MULTILINE)
        for original, replacement in reversed(json.loads(saved[1]) if saved else []):
            if js.count(replacement) != 1:
                raise ValueError('Codex reset-time patch changed; refusing to remove unrelated edits.')
            js = js.replace(replacement, original, 1)
    if CODEX_DICTATION_START in js:
        js = strip_codex_dictation_payload(js)
    if CODEX_TIMESTAMPS_START in js:
        js = strip_codex_timestamps_payload(js)
    if CODEX_PROMOTIONS_START in js:
        js = ui_customizations.promotions(js, False)

    installed = CODEX_START in js
    if installed:
        payload = js.split(CODEX_START, 1)[1].split(CODEX_END, 1)[0]
        saved = re.search(r"^/\* edit:(.*?) \*/$", payload, re.MULTILINE)
        if saved is None:
            raise ValueError("Installed Codex countdown patch is missing its edit metadata.")
        metadata = json.loads(saved.group(1))
        edits = metadata["edits"] if isinstance(metadata, dict) else [metadata]
        js = strip_codex_payload(js)
        for original, replacement in reversed(edits):
            if js.count(replacement) != 1:
                raise ValueError(
                    "Installed Codex countdown patch changed; refusing to remove unrelated edits."
                )
            js = js.replace(replacement, original, 1)

    if not remove and enabled:
        edits = codex_countdown_edits(js)
        for original, replacement in edits:
            if js.count(original) != 1:
                raise ValueError("Unsupported Codex extension build: reset-time anchor is ambiguous.")
            js = js.replace(original, replacement, 1)
        js = (
            js
            + CODEX_START
            + "/* edit:"
            + json.dumps({"edits": edits})
            + " */\n"
            + (CODEX_ASSETS / "countdown.js").read_text(encoding="utf-8")
            + CODEX_END
        )

    if not remove and codex_bundle_matches(js):
        edits = codex_transcript_compact_edits(js, hide_reset_times=hide_reset_times)
        if hide_reset_times:
            edits.extend(codex_hidden_limit_banner_edits(js))
        for original, replacement in edits:
            if js.count(original) != 1:
                raise ValueError("Unsupported Codex build: ambiguous transcript limit message.")
            js = js.replace(original, replacement, 1)
        js += (CODEX_LIMIT_START + "/* edits:" + json.dumps(edits) + " */\n"
               + codex_rate_limit_script(sticker_enabled=sticker_enabled, cannon_enabled=cannon_enabled)
               + CODEX_LIMIT_END)

    if not remove and hide_reset_times:
        js += (
            CODEX_HIDE_RESET_START
            + (CODEX_ASSETS / "hide/reset-times.js").read_text(encoding="utf-8")
            + CODEX_HIDE_RESET_END
        )

    if not remove and hide_promotions:
        js = ui_customizations.promotions(js, True)

    if not remove and hide_timestamps:
        js += (
            CODEX_TIMESTAMPS_START
            + (CODEX_ASSETS / "hide/chat-timestamps.js").read_text(encoding="utf-8").replace(
                '__SCM_TOOLKIT_ACTIVITY_CANNON__',
                'data:image/png;base64,' + base64.b64encode(
                    (HERE.parent / 'assets/imgs/activity-cannon.png').read_bytes()).decode('ascii'))
            + CODEX_TIMESTAMPS_END
        )

    if not remove and hide_dictation:
        js += (
            CODEX_DICTATION_START
            + (CODEX_ASSETS / "hide/dictation.js").read_text(encoding="utf-8")
            + CODEX_DICTATION_END
        )

    if not remove and short_model_labels:
        js += CODEX_LABELS_START + (CODEX_ASSETS / "short-model-labels.js").read_text(encoding="utf-8") + CODEX_LABELS_END

    if not remove and window_label != "Codex":
        # Use the manifest's already-validated, single-line custom label.
        label = codex_label._validate_label(window_label)
        script = (CODEX_ASSETS / "window-label.js").read_text(encoding="utf-8").replace(
            "__SCM_TOOLKIT_CODEX_WINDOW_LABEL__", json.dumps(label, ensure_ascii=True)
        )
        js += CODEX_WINDOW_LABEL_START + script + CODEX_WINDOW_LABEL_END

    return js

BACKGROUND_GIT_START = '/* sweetiebot-background-commit:start */'
BACKGROUND_GIT_END = '/* sweetiebot-background-commit:end */'


def transform_git_windows_hide(source, remove=False):
    """Hide Windows consoles for native Git discovery and repository commands."""
    probe = '/* sweetiebot-git-probe */,{windowsHide:true}'
    legacy = '/* sweetiebot-git-command */windowsHide:true,...'
    command = '/* sweetiebot-git-command */...'
    source = source.replace(probe, '')
    source = re.sub(r'\{' + re.escape(legacy) + r'([A-Za-z_$][\w$]*)\}', r'\1', source)
    source = re.sub(r'\{' + re.escape(command) + r'([A-Za-z_$][\w$]*),windowsHide:true\}', r'\1', source)
    if remove or os.name != 'nt':
        return source
    ident = r'[A-Za-z_$][\w$]*'
    launches = list(re.finditer(rf'\.spawn\(this\.path,{ident},({ident})\)', source))
    if len(launches) != 1:
        print('Warning: unsupported native Git spawn layout. Skipping Windows console patch.')
        return source
    launch = launches[0]
    options = launch[1]
    source = source[:launch.start(1)] + '{' + command + options + ',windowsHide:true}' + source[launch.end(1):]
    return re.sub(rf'(\.spawn\({ident},\["--version"\])\)', lambda match: match[1] + probe + ')', source)


def transform_git_staging_groups(source, remove=False):
    """Expose native staging-group presentation without altering Git's logical index."""
    start = '/* sweetiebot-native-staging:start */'
    end = '/* sweetiebot-native-staging:end */'
    source = re.sub(re.escape(start) + '.*?' + re.escape(end), '', source, flags=re.DOTALL)
    if start in source or end in source:
        raise ValueError('Incomplete native staging groups patch.')
    if remove:
        return source
    ident = r'[A-Za-z_$][\w$]*'
    creation = re.compile(
        r'this\.(?P<index>_?indexGroup)=this\.(?P<scm>_?sourceControl)\.createResourceGroup'
        r'\("index",[^;]*?\),(?=this\._?workingTreeGroup=this\.(?P=scm)\.createResourceGroup\("workingTree",)'
    )
    bridge = re.compile(
        rf'this\.rootUri={ident}\.Uri\.file\(this\.(?P<model>#{ident})\.root\),'
        rf'(?=this\.inputBox=new {ident}\(this\.(?P=model)(?:\.inputBox)?\),this\.state=new )'
    )
    creates, bridges = list(creation.finditer(source)), list(bridge.finditer(source))
    if len(creates) != 1 or len(bridges) != 1:
        return source
    key = 'Symbol.for("sweetiebot.nativeStaging.v1")'
    match = creates[0]
    args = f'this,this.{match["index"]},this.{match["scm"]},"{match["index"]}",{key}'
    body = Path(__file__).with_name('installation').joinpath('native-staging.js').read_text(encoding="utf-8").strip()
    # Both insertions are removable markers; no stock bytes are replaced.
    insertions = [
        (match.end(), start + '(' + body + ')(' + args + '),' + end),
        (bridges[0].end(), start + f'this[{key}]=this.{bridges[0]["model"]}[{key}]??this.{bridges[0]["model"]}.sourceControl?.[{key}],' + end),
    ]
    for offset, code in sorted(insertions, reverse=True):
        source = source[:offset] + code + source[offset:]
    return source


def transform_git_refresh(source, remove=False):
    """Shorten native status scheduling without bypassing Git's idle guards."""
    start = '/* sweetiebot-fast-status:'
    end = '/* sweetiebot-fast-status:end */'
    patch = re.compile(re.escape(start) + r'(1e3|1000|5e3|5000)\*/(?:100|250)' + re.escape(end))
    source = patch.sub(lambda match: match[1], source)
    if start in source or end in source:
        raise ValueError('Incomplete fast Git status patch.')
    if remove:
        return source
    ident = r'[A-Za-z_$][\w$]*'
    patterns = (
        (rf'({ident}\(\[{ident}\()(1e3|1000)(\)\],{ident}\.prototype,"eventuallyUpdateWhenIdleAndWait",1\))', '100'),
        (rf'(async updateWhenIdleAndWait\(\)\{{await this.whenIdleAndFocused\(\),await this.status\(\),await {ident}\()(5e3|5000)(\)\}})', '250'),
    )
    for pattern, delay in patterns:
        if len(re.findall(pattern, source)) != 1:
            raise ValueError('Unsupported native Git status scheduling.')
        source = re.sub(pattern, lambda match: match[1] + start + match[2] + '*/' + delay + end + match[3], source)
    return source


def transform_git_history_attach(source, remove=False):
    """Publish cached history refs when a Git repository gets a new SCM view."""
    start = '/* sweetiebot-git-history-attach:start */'
    end = '/* sweetiebot-git-history-attach:end */'
    if (source.count(start), source.count(end)) not in ((0, 0), (2, 2)):
        raise ValueError('Incomplete Git history attachment patch.')
    source = re.sub(re.escape(start) + r'.*?' + re.escape(end), '', source, flags=re.DOTALL)
    if start in source or end in source:
        raise ValueError('Incomplete Git history attachment patch.')
    if remove:
        return source

    provider_method = 'async provideHistoryItemRefs('
    attachment = re.compile(r'this\.sourceControl\.historyProvider=([\w$]+)\.historyProvider,')
    attachments = list(attachment.finditer(source))
    if (source.count(provider_method) != 1 or len(attachments) != 1
            or 'this._onDidChangeCurrentHistoryItemRefs.fire()' not in source):
        raise ValueError('Unsupported native Git history provider attachment.')
    # The extension host subscribes during the assignment but only forwards
    # later events. Replaying the refs also handles reattaching a warm worktree.
    method = ('publishAttachedHistoryRefs(){if(this.currentHistoryItemRef)'
              'this._onDidChangeCurrentHistoryItemRefs.fire()}')
    match = attachments[0]
    edits = (
        (source.index(provider_method), method),
        (match.end(), f'{match[1]}.historyProvider.publishAttachedHistoryRefs(),'),
    )
    for offset, code in sorted(edits, reverse=True):
        source = source[:offset] + start + code + end + source[offset:]
    return source


def transform_git_background(source, remove=False):
    for start, end in ((BACKGROUND_GIT_START, BACKGROUND_GIT_END),
                       ('/* sweetiebot-background-push:start */', '/* sweetiebot-background-push:end */'),
                       ('/* sweetiebot-protected-push:start */', '/* sweetiebot-protected-push:end */'),
                       ('/* sweetiebot-protected-push-finally:start */', '/* sweetiebot-protected-push-finally:end */'),
                       ('/* sweetiebot-protected-push-env:start */', '/* sweetiebot-protected-push-env:end */'),
                       ('/* sweetiebot-protected-push-fallback:start */', '/* sweetiebot-protected-push-fallback:end */'),
                       ('/* sweetiebot-background-undo:start */', '/* sweetiebot-background-undo:end */')):
        if source.count(start) != source.count(end) or source.count(start) > 1:
            raise ValueError('Incomplete background Git patch.')
        if start in source:
            before, remainder = source.split(start, 1)
            _, after = remainder.split(end, 1)
            source = before + after
    if remove:
        return source
    ident = r'[A-Za-z_$][\w$]*'
    pattern = re.compile(
        rf'async commit\(({ident}),({ident})=Object.create\(null\)\)\{{'
        rf'(?=let {ident}=\[\.\.\.this\.(indexGroup\.resourceStates|indexChanges)\.map\()'
    )
    matches = list(pattern.finditer(source))
    if len(matches) != 1:
        raise ValueError('Unsupported native Git staged commit lifecycle.')
    match = matches[0]
    message, options, staged_resources = match.groups()
    api = re.search(rf'({ident})\.workspace.getConfiguration\("git",\1\.Uri.file\(this.root\)\)', source[match.end():match.end()+1800])
    if not api:
        raise ValueError('Unsupported native Git configuration API.')
    vscode = api[1]
    draft = 'this.inputBoxValue' if staged_resources == 'indexChanges' else 'this.inputBox.value'
    offset = match.end()
    injection = (BACKGROUND_GIT_START
        + 'if(this._operations?.isRunning("Commit"))return;'
        + f'if(!{options}.amend&&!{options}.empty&&!this.rebaseCommit&&!this.mergeInProgress&&!this.cherryPickInProgress&&{vscode}.workspace.isTrusted&&{vscode}.extensions.getExtension("pony-factor.sweetiebot-scm"))'
        + '{let sweetiebotResult=await '
        + f'{vscode}.commands.executeCommand("sweetiebot.queueCommit",{vscode}.Uri.file(this.root),'
        + '{'
        + f'message:{message}??"",all:{options}.all,push:{options}.postCommitCommand===void 0?void 0:({options}.postCommitCommand==="push"||{options}.postCommitCommand==="git.push"),followPushCheckbox:true,'
        + f'sign:{options}.signCommit,signoff:{options}.signoff,noVerify:{options}.noVerify'
        + '});if(sweetiebotResult?.queued||sweetiebotResult?.cancelled){'
        + f'if(sweetiebotResult.queued){draft}=await this.getInputTemplate();'
        + 'return}'
        + f'if(typeof sweetiebotResult?.pushAfterCommit==="boolean"){options}={{...{options},postCommitCommand:sweetiebotResult.pushAfterCommit?"git.push":null}};'
        + f'else if({options}.postCommitCommand!==null){options}={{...{options},postCommitCommand:(await {vscode}.commands.executeCommand("sweetiebot.pushAfterCommit",{vscode}.Uri.file(this.root)).catch(()=>false))===true?"git.push":null}};'
        + '}'
        + BACKGROUND_GIT_END)
    source = source[:offset] + injection + source[offset:]
    push = re.search(rf'async _push\(({ident}),({ident}),({ident})=!1,({ident})=!1,({ident}),({ident})=!1\)\{{', source)
    if push:
        remote, branch, upstream, tags, force, all_tags = push.groups()
        handoff = ('/* sweetiebot-background-push:start */'
            + f'if(!{tags}&&!{force}&&!{all_tags})'
            + '{let sweetiebotPush=await '
            + f'{vscode}.commands.executeCommand("sweetiebot.queuePush",{vscode}.Uri.file(this.root),'
            + '{' + f'remote:{remote},branch:{branch}'
            + '});if(sweetiebotPush?.queued)return;}'
            + '/* sweetiebot-background-push:end */')
        source = source[:push.end()] + handoff + source[push.end():]
    # Guard the low-level native transport after Git has assembled force, tag
    # and upstream options. Its own exec still supplies VS Code credentials.
    native_push = re.search(
        rf'async push\([^)]*\)\{{let ({ident})=\["push"\];[^\n]{{0,2500}}?'
        rf'try\{{(?=await this\.exec\(\1,\{{env:\{{GIT_HTTP_USER_AGENT:this\.git\.userAgent\}}\}}\)\}}catch)',
        source)
    if native_push:
        argv = native_push[1]
        execution = f'await this.exec({argv},{{env:{{GIT_HTTP_USER_AGENT:this.git.userAgent}}}})'
        begin = ('/* sweetiebot-protected-push:start */'
                 'let sweetiebotExpectedReview,sweetiebotAttempt;'
                 'for(;;){'
                 f'const sweetiebotLease=await {vscode}.commands.executeCommand("sweetiebot.prepareProtectedPush",'
                 f'{vscode}.Uri.file(this.root),{argv},this.git.path);'
                 'if(!sweetiebotLease?.args)throw new Error("Sensitive content protection is unavailable.");'
                 'sweetiebotAttempt??=sweetiebotLease.attempt;'
                 'let sweetiebotReviewId,sweetiebotBlocked;try{'
                 f'const {{args:{argv}}}=sweetiebotLease;'
                 '/* sweetiebot-protected-push:end */')
        end = ('/* sweetiebot-protected-push-finally:start */'
               ';break'
               '}catch(sweetiebotPushError){'
               'const sweetiebotStderr=String(sweetiebotPushError.stderr||"");'
               'if(!sweetiebotStderr.includes("Sweetiebot sensitive content protection blocked publication"))throw sweetiebotPushError;'
               r'sweetiebotReviewId=/^Sweetiebot push review: ([a-f0-9]{64})\r?$/m.exec(sweetiebotStderr)?.[1];'
               'sweetiebotBlocked=new Error("Sweetiebot sensitive content protection blocked publication.");}'
               f'finally{{await {vscode}.commands.executeCommand("sweetiebot.releaseProtectedPush",'
               'sweetiebotLease.directory).then(()=>{},()=>{})}'
               'if(sweetiebotExpectedReview||!sweetiebotReviewId||!sweetiebotAttempt)throw sweetiebotBlocked;'
               f'sweetiebotExpectedReview=await {vscode}.commands.executeCommand("sweetiebot.confirmProtectedPushRetry",'
               f'{vscode}.Uri.file(this.root),this.git.path,sweetiebotReviewId,sweetiebotAttempt);'
               'if(!sweetiebotExpectedReview)throw sweetiebotBlocked;}'
               '/* sweetiebot-protected-push-finally:end */')
        offset = native_push.end()
        guarded_execution = execution.replace('this.git.userAgent',
            'this.git.userAgent/* sweetiebot-protected-push-env:start */'
            ',SWEETIEBOT_EXPECTED_PUSH_REVIEW:sweetiebotExpectedReview??""'
            ',SWEETIEBOT_NATIVE_PUSH_ATTEMPT:sweetiebotAttempt??""'
            '/* sweetiebot-protected-push-env:end */', 1)
        source = source[:offset] + begin + guarded_execution + end + source[offset + len(execution):]
    elif push:
        offset = source.index('/* sweetiebot-background-push:end */', push.end()) + len('/* sweetiebot-background-push:end */')
        fallback = ('/* sweetiebot-protected-push-fallback:start */'
                    'throw new Error("Sensitive content protection is unavailable for this native Git push.");'
                    '/* sweetiebot-protected-push-fallback:end */')
        source = source[:offset] + fallback + source[offset:]
    undo = re.search(rf'async undoCommit\(({ident})\)\{{.{{0,500}}?let ({ident})=await \1\.getCommit\("HEAD"\);', source)
    if undo:
        repository, commit = undo.groups()
        handoff = ('/* sweetiebot-background-undo:start */'
                   + f'if({commit}.parents.length<=1&&{vscode}.extensions.getExtension("pony-factor.sweetiebot-scm")'
                   + f'&&await {vscode}.commands.executeCommand("sweetiebot.undoPendingCommit",'
                   + f'{vscode}.Uri.file({repository}.root),{commit}.hash))'
                   + f'{{await {repository}.status();return;}}'
                   + '/* sweetiebot-background-undo:end */')
        source = source[:undo.end()] + handoff + source[undo.end():]
    return source


def transform_git_offline_notifications(source, remove=False):
    """Leave expected transport failures in Git Output instead of prompting."""
    start = '/* sweetiebot-git-offline:start */'
    end = '/* sweetiebot-git-offline:end */'
    if source.count(start) != source.count(end) or source.count(start) > 1:
        raise ValueError('Incomplete Git offline notification patch.')
    source = re.sub(re.escape(start) + r'.*?' + re.escape(end), '', source, flags=re.DOTALL)
    if remove:
        return source

    ident = r'[A-Za-z_$][\w$]*'
    pattern = (
        rf'\.sendTelemetryEvent\("git\.command",\{{command:({ident})\}}\),'
        rf'{ident}\.catch\(({ident})=>\{{(?=let {ident}=\{{modal:!0\}})'
    )
    matches = list(re.finditer(pattern, source))
    if len(matches) != 1:
        raise ValueError('Unsupported native Git command error handler.')
    match = matches[0]
    command, error = match.groups()
    # Share the workbench's transport classifier across the two runtimes.
    picker = (WORKBENCH_ASSETS / 'picker.js').read_text(encoding="utf-8")
    classifier = re.search(r'function scmToolkitGitRemoteUnavailable\(error\) \{\n.*?\n\}', picker, re.DOTALL)
    if not classifier:
        raise ValueError('Missing Git remote failure classifier.')
    injection = (
        start
        + rf'if(/^(?:git\.(?:fetch|pull|push|sync|publish)|_git\.(?:fetch|pull))/.test({command})'
        + f'&&({classifier[0]})({error}))return;'
        + end
    )
    return source[:match.end()] + injection + source[match.end():]


def transform_git_repository_limit(source, remove=False):
    """Keep the Git model on the primary checkout for this window."""
    start = '/* sweetiebot-repository-limit:start */'
    end = '/* sweetiebot-repository-limit:end */'
    if source.count(start) != source.count(end):
        raise ValueError('Incomplete Git repository limit patch.')
    source = re.sub(re.escape(start) + r'.*?' + re.escape(end), '', source, flags=re.DOTALL)
    if remove:
        return source

    ident = r'[A-Za-z_$][\w$]*'
    workspace_change = (
        rf'async onDidChangeWorkspaceFolders\(\{{added:({ident}),removed:{ident}\}}\)\{{'
        rf'(?:try\{{|let {ident}=this\.workspaceFolderRepositories\.getFolderLocationSwitches\('
        rf'.{{0,800}}?try\{{(?=let {ident}=\1\.filter\())'
    )
    contains_path = re.search(rf'\.some\(({ident})=>({ident})\(\1\.uri\.fsPath,{ident}\.repository\.root\)\)', source)
    configuration_listener = (
        rf'({ident})\.workspace\.onDidChangeConfiguration\(this\.onDidChangeConfiguration,this,this\.disposables\)'
    )
    resolve_root = (
        rf'let\{{repositoryRoot:({ident}),unsafeRepositoryMatch:{ident}\}}=await this\.getRepositoryRoot\({ident}\);'
    )
    # Check before the native trust prompt and again before registration, since
    # workspace folders and settings can change while the prompt is open.
    register_repository = rf'let {ident}=this\.git\.open\(({ident}),{ident},{ident},this\.logger\)'
    patterns = (workspace_change, configuration_listener, resolve_root, register_repository)
    matches = [list(re.finditer(pattern, source)) for pattern in patterns]
    if not contains_path or any(len(group) != 1 for group in matches):
        raise ValueError('Unsupported native Git repository discovery lifecycle.')
    folders, listener, resolved, register = (group[0] for group in matches)
    if not folders.start() < resolved.start() < register.start() or resolved[1] != register[1]:
        raise ValueError('Unsupported native Git repository registration.')
    api, contains, root = listener[1], contains_path[2], resolved[1]
    open_method = source.rfind('async openRepository(', folders.end(), resolved.start())
    if open_method < 0:
        raise ValueError('Unsupported native Git repository open method.')

    methods = f"""
    sweetiebotLimitsRepositories() {{
        return {api}.workspace.getConfiguration("sweetiebot").get("singleRepositoryPerWindow", true);
    }}
    sweetiebotSelectRepository(root, reconcile = false) {{
        if (!this.sweetiebotLimitsRepositories()) return true;
        const folders = ({api}.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === "file");
        const priority = path => {{
            for (const [index, folder] of folders.entries()) {{
                const workspacePath = folder.uri.fsPath;
                const parent = {contains}(path, workspacePath);
                const child = {contains}(workspacePath, path);
                if (parent || child) return index * 3 + (parent && child ? 0 : parent ? 1 : 2);
            }}
            return folders.length ? Infinity : 0;
        }};
        let best = Infinity;
        let keep;
        for (const entry of this.openRepositories) {{
            const rank = priority(entry.repository.root);
            if (rank < best) {{
                best = rank;
                keep = entry;
            }}
        }}
        const accept = root !== undefined && priority(root) < best;
        if (reconcile && (accept || root === undefined)) {{
            // Dispose the model entry without marking the repository as manually closed.
            for (const entry of [...this.openRepositories]) {{
                if (accept || entry !== keep) entry.dispose();
            }}
        }}
        return accept;
    }}
    """
    folder_update = (
        f'if(this.sweetiebotLimitsRepositories()){{this.sweetiebotSelectRepository(undefined,true);'
        f'{folders[1]}={api}.workspace.workspaceFolders??[];}}'
    )
    setting_update = f"""{api}.workspace.onDidChangeConfiguration(event => {{
        if (!event.affectsConfiguration("sweetiebot.singleRepositoryPerWindow")) return;
        if (this.sweetiebotLimitsRepositories()) {{
            this.sweetiebotSelectRepository(undefined, true);
        }}
        void this.scanWorkspaceFolders();
        void this.onDidChangeVisibleTextEditors({api}.window.visibleTextEditors);
    }}, this, this.disposables),"""
    edits = (
        (folders.end(), folder_update),
        (listener.start(), setting_update),
        (open_method, methods),
        (resolved.end(), f'if(!this.sweetiebotSelectRepository({root}))return;'),
        (register.start(), f'if(!this.sweetiebotSelectRepository({root},true))return;'),
    )
    for offset, insertion in sorted(edits, reverse=True):
        source = source[:offset] + start + insertion + end + source[offset:]
    return source


def remove_legacy_branch_picker(js, css):
    # The predecessor picker owns the same widget hooks. Leaving its saved
    # anchors in comments can make a new install patch metadata instead of code.
    start, end = '/* studio-scm-branch-picker:start */', '/* studio-scm-branch-picker:end */'
    for source in (js, css):
        if source.count(start) != source.count(end) or source.count(start) > 1:
            raise ValueError('Incomplete legacy Studio branch picker patch.')
    if start not in js:
        return js, css
    before, rest = js.split(start, 1)
    payload, after = rest.split(end, 1)
    saved = re.search(r'^/\* edits:(.*?) \*/$', payload, re.MULTILINE)
    if not saved:
        raise ValueError('Legacy Studio branch picker is missing its edit metadata.')
    js = before + after
    for original, replacement in reversed(json.loads(saved.group(1))):
        if js.count(replacement) != 1:
            raise ValueError('Legacy Studio branch picker changed; refusing unrelated edits.')
        js = js.replace(replacement, original, 1)
    if start in css:
        before, rest = css.split(start, 1)
        _, after = rest.split(end, 1)
        css = before + after
    return js, css


def transform(js, css, remove=False, settings=None):
    installed = START in js
    if installed != (START in css):
        raise ValueError("Incomplete toolkit installation; refusing to overwrite it.")

    if installed:
        payload = js.split(START, 1)[1].split(END, 1)[0]
        saved = re.search(r"^/\* edits:(.*?) \*/$", payload, re.MULTILINE)
        previous = json.loads(saved.group(1)) if saved else edits()
        js, css = strip_payload(js), strip_payload(css)

        # Later patches can modify earlier replacements (for example the
        # repository-name fallback inside the window-title method).
        for edit in reversed(previous):
            original, replacement, expected_count = unpack_edit(edit)
            # An earlier Explorer title repair updated the code without its
            # saved metadata. Accept only that exact, known toolkit revision.
            if expected_count == 1 and js.count(replacement) == 0:
                native_title = re.fullmatch(
                    r'get singleViewPaneContainerTitle\(\)\{return this\.name\}'
                    r'get autoReveal\(\)\{return this\._autoReveal\}'
                    r'set autoReveal\((?P<arg>[A-Za-z_$][\w$]*)\)\{this\._autoReveal=(?P=arg)\}'
                    r'get name\(\)\{return this\.labelService\.getWorkspaceLabel\(this\.contextService\.getWorkspace\(\)\)\}',
                    original,
                )
                legacy_title = original.replace(
                    'get name(){return ',
                    'get name(){return this.contextService.getWorkspace().folders.length===1?"Contents":',
                    1,
                )
                if native_title and replacement == legacy_title:
                    replacement = legacy_title.replace(
                        '?"Contents":',
                        '?this.contextService.getWorkspace().folders[0].name:',
                        1,
                    )
            if js.count(replacement) != expected_count:
                raise ValueError(
                    "Installed toolkit patch changed; refusing to remove unrelated edits."
                )
            js = js.replace(replacement, original, expected_count)

    js, css = remove_legacy_branch_picker(js, css)

    if remove:
        return js, css

    settings = load_settings() if settings is None else settings
    runtime_settings = resolve_runtime_settings(settings)
    runtime_settings.pop("customWorkbenchCssPath", None)
    runtime_settings.pop("fileIconColor", None)
    runtime_settings["codexCoauthorIconDataUrl"] = codex_button_icon.icon_data_url()
    changes = edits(js, settings=settings)
    for edit in changes:
        original, replacement, expected_count = unpack_edit(edit)
        if js.count(original) != expected_count:
            raise ValueError("Unsupported VS Code build: SCM widget anchor does not match.")
        js = js.replace(original, replacement, expected_count)

    js += (
        START
        + "const scmToolkitSettings = "
        + json.dumps(runtime_settings, separators=(",", ":"))
        + ";\n"
        + "/* edits:"
        + json.dumps(changes)
        + " */\n"
        + (WORKBENCH_ASSETS / "picker.js").read_text(encoding="utf-8")
        + "\n"
        + (WORKBENCH_ASSETS / "graph-commit-actions.js").read_text(encoding="utf-8")
        + "\n"
        + (WORKBENCH_ASSETS / "branch-strip.js").read_text(encoding="utf-8")
        + "\n"
        + (WORKBENCH_ASSETS / "message-bar.js").read_text(encoding="utf-8")
        + "\n"
        + (WORKBENCH_ASSETS / "live-runtime.js").read_text(encoding="utf-8")
        + "\n"
        + (WORKBENCH_ASSETS / "checkout-editor.js").read_text(encoding="utf-8")
        + END
    )
    toolkit_css = (WORKBENCH_ASSETS / "picker.css").read_text(encoding="utf-8")
    toolkit_css += "\n" + (WORKBENCH_ASSETS / "branch-strip.css").read_text(encoding="utf-8")
    file_icon_color = codex_colors.validate_color(settings.get("fileIconColor", ""))
    if file_icon_color:
        # Use the icon's alpha as a mask so the tint preserves the theme's artwork.
        svg = (
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<filter id="tint" color-interpolation-filters="sRGB">'
            f'<feFlood flood-color="{file_icon_color}"/>'
            '<feComposite in2="SourceAlpha" operator="in"/>'
            '</filter></svg>'
        )
        encoded = base64.b64encode(svg.encode("ascii")).decode("ascii")
        toolkit_css += "\n" + (WORKBENCH_ASSETS / "file-icon-color.css").read_text(encoding="utf-8").replace(
            "__FILE_ICON_FILTER__", f'url("data:image/svg+xml;base64,{encoded}#tint")'
        )
    if settings.get("hideSCMProgress", True):
        toolkit_css += "\n" + (WORKBENCH_ASSETS / "hide-progress.css").read_text(encoding="utf-8")
    if settings.get("hideBottomPanelControls", False):
        toolkit_css += "\n" + (WORKBENCH_ASSETS / "hide-bottom-panel-controls.css").read_text(encoding="utf-8")
    if not settings["filledButtons"]:
        toolkit_css += "\n" + (WORKBENCH_ASSETS / "outlined-buttons.css").read_text(encoding="utf-8")
    css += START + toolkit_css + END
    return js, css


def sync_live_components(workbench_dir, remove=False, check=False):
    """Keep individually versioned modules outside the patched VS Code bundle."""
    directory = Path(workbench_dir) / "sweetiebot"
    if directory.is_symlink():
        raise RuntimeError("Refusing symlinked Sweetiebot component directory.")
    manifest = directory / "manifest.json"
    modules = [("codex-file-drag", "codex-file-drag.js")]
    files = []
    entries = []
    for name, filename in modules:
        source = (WORKBENCH_ASSETS / filename).read_bytes()
        files.append((directory / filename, source))
        entries.append(dict(name=name, file=filename,
                            version=hashlib.sha256(source).hexdigest()))
    payload = (json.dumps({"schema": 1, "modules": entries},
                          separators=(",", ":"), sort_keys=True) + "\n").encode("utf-8")
    # The manifest is the commit point: publish it after all module files so
    # a running window never sees a revision before its code is on disk.
    files.append((manifest, payload))
    changed = False
    for target, data in files:
        if target.is_symlink():
            raise RuntimeError(f"Refusing symlinked Sweetiebot component: {target}")
        exists = target.is_file()
        if target.exists() and not exists:
            raise RuntimeError(f"Refusing non-file Sweetiebot component: {target}")
        old = target.read_bytes() if exists else None
        differs = exists if remove else old != data
        changed |= differs
        if check or not differs:
            continue
        if remove:
            target.unlink()
            continue
        directory.mkdir(parents=True, exist_ok=True)
        # Replace each file atomically. Temporary files stay next to the target.
        fd, temporary = tempfile.mkstemp(prefix=".sweetiebot-component-", dir=directory)
        try:
            with os.fdopen(fd, "wb") as output:
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    if remove and not check and directory.is_dir():
        try:
            directory.rmdir()
        except OSError:
            pass
    return changed


def application_paths(app_path):
    app = app_resources(app_path)
    package = app / "package.json"
    version = json.loads(package.read_text(encoding="utf-8"))["version"]
    workbench = app / "out/vs/workbench"
    return version, [
        workbench / "workbench.desktop.main.js",
        workbench / "workbench.desktop.main.css",
    ]


def codex_bundle_matches(text):
    if CODEX_LIMIT_START in text or ('localConversation.usageLimit.' in text and 'defaultMessage:' in text):
        return True
    if codex_recent_chats.START in text or (codex_recent_chats.ANCHOR in text and 'defaultMessage:' in text):
        return True
    if CODEX_START in text or CODEX_PROMOTIONS_START in text or CODEX_TIMESTAMPS_START in text or CODEX_DICTATION_START in text:
        return True

    if CODEX_WINDOW_LABEL_START in text:
        return True
    if CODEX_LABELS_START in text or ('data-selected-reasoning-effort' in text and 'data-composer-navigation-target' in text):
        return True

    # Discover by feature, independently of compiler output and patch support.
    # Allow a renamed/portaled rate-limit alert in the composer bundle even
    # when its wording and React markup changed. Do not match bare translation
    # dictionaries or arbitrary unrelated pages on a single keyword.
    if (re.search(r'(?:rate[-_]?limit|usage[-_]?limit|quota[-_]?exhaust|rateLimit|usageLimit)', text, re.I)
            and ('data-composer-navigation-target' in text
                 or ('data-testid' in text and ('role:' in text or 'aria-live' in text)))):
        return True
    # Translation dictionaries contain the same IDs, but no defaultMessage.
    if ("You’re out of Codex messages" in text
            or ('codex.rateLimitUpsellBanner.dismiss' in text
                and ('defaultMessage:' in text or '.reset_at' in text))
            or ('dragCounterRef:' in text and re.search(r'addEventListener\([`\"\']dragenter[`\"\']', text))):
        return True

    return "Enable Fast mode" in text


def _codex_registry_entries(extensions):
    try:
        installed = json.loads((extensions / "extensions.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return []
    return [entry for entry in installed
            if entry.get("identifier", {}).get("id", "").lower() == CODEX_EXTENSION_ID]


def _codex_registry_entry(extensions, extension_path):
    candidate = Path(extension_path).resolve()
    for entry in _codex_registry_entries(extensions):
        location = entry.get("relativeLocation", "")
        if (location.startswith("openai.chatgpt-") and Path(location).name == location
                and (extensions / location).resolve() == candidate):
            return entry
    return None


def _codex_extension_is_stable(extension_path, metadata=None, *, allow_prerelease=False):
    try:
        package = json.loads((Path(extension_path) / "package.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return False
    if allow_prerelease:
        return (isinstance(package, dict) and package.get("publisher") == "openai"
                and package.get("name") == "chatgpt")
    if package.get("preview") is True:
        return False
    metadata = metadata or {}
    return not (metadata.get("isPreReleaseVersion") is True
                or metadata.get("preRelease") is True)


def codex_bundle_paths(extension_path=None):
    if extension_path is None:
        extension_path = registered_codex_extension(Path.home() / ".vscode/extensions")
    candidates = [extension_path] if extension_path is not None else []

    matches = []
    for candidate in candidates:
        assets = candidate / "webview/assets"
        if not assets.is_dir():
            continue
        for path in assets.glob("*.js"):
            text = path.read_text(encoding="utf-8")
            if codex_bundle_matches(text) or codex_image_drop.START in text:
                matches.append(path)
    return sorted(matches)


def codex_bundle_path(extension_path=None):
    paths = codex_bundle_paths(extension_path)
    # Compatibility for callers needing one bundle: prefer the usage UI.
    return max(paths, key=lambda path: 'codex.rateLimitUpsellBanner.dismiss' in path.read_text(encoding="utf-8"), default=None)

def write_pair(paths, new_contents, old_contents):
    written = []
    try:
        for path, content, original in zip(paths, new_contents, old_contents):
            written.append((path, original))
            path.write_text(content, encoding="utf-8", newline="")
    except OSError:
        for path, original in written:
            try:
                path.write_text(original, encoding="utf-8", newline="")
            except OSError:
                pass
        raise


def apply_custom_workbench_css(css, source_path=DEFAULT_WORKBENCH_CSS_PATH, *, remove=False):
    if CUSTOM_CSS_START in css or CUSTOM_CSS_END in css:
        if css.count(CUSTOM_CSS_START) != 1 or css.count(CUSTOM_CSS_END) != 1:
            raise ValueError("Unexpected Sweetiebot custom CSS patch markers.")
        before, block = css.split(CUSTOM_CSS_START, 1)
        if CUSTOM_CSS_END not in block:
            raise ValueError("Unexpected Sweetiebot custom CSS patch marker order.")
        _, after = block.split(CUSTOM_CSS_END, 1)
        css = before + after
    if remove:
        return css

    source = resolve_workbench_css_path(source_path)
    if source is None:
        return css
    try:
        custom = source.read_text(encoding="utf-8-sig").strip()
    except FileNotFoundError:
        if source_path != DEFAULT_WORKBENCH_CSS_PATH:
            print("Warning: The custom workbench CSS file set in Magic Settings was not found.")
        return css
    if not custom:
        return css
    if any(marker.strip() in custom for marker in (START, END, CUSTOM_CSS_START, CUSTOM_CSS_END)):
        raise ValueError("The custom workbench CSS file contains a reserved patch marker.")
    return css + CUSTOM_CSS_START + custom + CUSTOM_CSS_END


def invalidate_extension_cache(app):
    """Discard only VS Code's manifest scan so the next reload sees new labels."""
    try:
        product = json.loads((app_resources(app) / 'product.json').read_text(encoding="utf-8"))
        name = product.get('nameShort')
        if not isinstance(name, str) or not name or Path(name).name != name or name in ('.', '..'):
            return
        cache = user_data() / name / 'CachedExtensions/user'
        if not cache.is_symlink() and cache.is_file():
            cache.unlink()
    except (OSError, ValueError) as error:
        print(f'Could not reset the VS Code extension manifest cache ({type(error).__name__}); another reload may be needed.')


def plan_workbench(app, settings, *, remove=False):
    version, paths = application_paths(app)
    old = [path.read_text(encoding="utf-8") for path in paths]
    new = list(transform(*old, remove=remove, settings=settings))
    new[1] = apply_custom_workbench_css(
        new[1], settings.get("customWorkbenchCssPath", DEFAULT_WORKBENCH_CSS_PATH),
        remove=remove,
    )
    components_changed = sync_live_components(paths[0].parent, remove=remove, check=True)
    return version, paths, old, new, components_changed


def repair_workbench(app, settings, *, check=False):
    """Restore SCM independently of optional extension patch compatibility."""
    version, paths, old, new, components_changed = plan_workbench(app, settings)
    if check:
        print(f"Validated SCM workbench repair for VS Code {version}; no files changed.")
        return
    if old != [path.read_text(encoding="utf-8") for path in paths]:
        raise RuntimeError("VS Code changed during validation; retry the command.")
    if old != new:
        backup = Path(tempfile.mkdtemp(prefix="sweetiebot-scm-repair-"))
        for path in paths:
            shutil.copy2(path, backup / path.name)
        write_pair(paths, new, old)
        print(f"Previous workbench files saved to {backup}")
    if components_changed:
        sync_live_components(paths[0].parent)
    print(f"Restored SCM workbench for VS Code {version}. Reload the intended window to apply the change.")


def repair_browser(app, *, check=False):
    """Restore the shared profile independently of workbench compatibility."""
    try:
        patches = browser_pr.patch_files(app)
    except (ValueError, OSError) as error:
        print(f"Warning: browser repair skipped: {error}", flush=True)
    else:
        paths, old, new = map(list, zip(*patches))
        if not check and old != new:
            if old != [path.read_text(encoding="utf-8") for path in paths]:
                raise RuntimeError("VS Code changed during validation; retry the command.")
            backup = Path(tempfile.mkdtemp(prefix="sweetiebot-browser-repair-"))
            for path in paths:
                shutil.copy2(path, backup / path.name)
            write_pair(paths, new, old)
            print(f"Previous browser files saved to {backup}")
        if any(path.name == 'mainImpl.js' and previous != updated
               for path, previous, updated in patches):
            print("Browser session changes require a full VS Code quit and restart after installation; Reload Window is not sufficient.", flush=True)


def repair_core(app, settings, *, check=False):
    """Recover update-sensitive UI and profile routing without optional extensions."""
    workbench_error = None
    try:
        repair_workbench(app, settings, check=check)
    except (ValueError, OSError) as error:
        workbench_error = error
        print(f"Warning: workbench repair skipped: {error}; continuing browser repair.", flush=True)
    repair_browser(app, check=check)
    # Avatar compatibility must not prevent independent workbench or browser recovery.
    try:
        avatar_patches = github_bot_avatars.patch_files(app)
    except (ValueError, OSError) as error:
        print(f"Warning: GitHub history avatar repair skipped: {error}", flush=True)
    else:
        if avatar_patches:
            paths, old, new = map(list, zip(*avatar_patches))
            if not check and old != new:
                if old != [path.read_text(encoding="utf-8") for path in paths]:
                    raise RuntimeError("VS Code changed during validation; retry the command.")
                backup = Path(tempfile.mkdtemp(prefix="sweetiebot-avatar-repair-"))
                for path in paths:
                    shutil.copy2(path, backup / path.name)
                write_pair(paths, new, old)
                print(f"Previous GitHub history avatar files saved to {backup}")
    if workbench_error is not None:
        # Preserve the failure status rather than claiming the entire repair
        # succeeded; the independent browser patch above is still usable.
        raise workbench_error
    if not check:
        print("Sweetiebot core repair complete.", flush=True)


def registered_codex_extension(extensions, *, allow_prerelease=False):
    for entry in _codex_registry_entries(extensions):
        location = entry.get("relativeLocation", "")
        if location.startswith("openai.chatgpt-") and Path(location).name == location:
            candidate = extensions / location
            if (candidate / "package.json").is_file() and _codex_extension_is_stable(
                    candidate, entry.get("metadata"), allow_prerelease=allow_prerelease):
                return candidate
    return None


def plan_codex_patches(args, settings):
    """Plan optional Codex edits without changing the independent app plan."""
    # VS Code can retain an older build whose directory sorts above the active
    # build when the numeric build number gains a digit.
    extensions = Path.home() / ".vscode/extensions"
    allow_prerelease = getattr(args, "allow_codex_prerelease", False)
    extension_path = args.codex_extension or registered_codex_extension(
        extensions, allow_prerelease=allow_prerelease)
    if extension_path is None and os.name == "nt":
        if args.uninstall:
            return [], [], []
        if _codex_registry_entries(extensions):
            raise ValueError("No stable Codex extension was found in the VS Code registry. "
                             "To validate a pre-release, use --codex-only --allow-codex-prerelease --check.")
        raise ValueError("No active Codex extension was found.")
    if args.codex_extension is not None:
        entry = _codex_registry_entry(extensions, extension_path)
        has_manifest = (Path(extension_path) / "package.json").is_file()
        if ((has_manifest or entry is not None)
                and not _codex_extension_is_stable(
                    extension_path, entry.get("metadata") if entry else None,
                    allow_prerelease=allow_prerelease)):
            raise ValueError("The selected OpenAI Codex extension is a pre-release; use the stable extension.")

    with codex_bundles.bundle_index(extension_path if os.name == "nt" else None):
        return _plan_codex_patches(args, settings, extension_path)


def _plan_codex_patches(args, settings, extension_path):
    paths, old, new = [], [], []
    label_patch = codex_label.patch_file(
        extension_path,
        label=settings["codexWindowLabel"],
        remove=args.uninstall,
    )
    if label_patch is not None:
        label_path, label_old, label_new = label_patch
        paths.append(label_path)
        old.append(label_old)
        new.append(label_new)

    async_composer = (codex_composer.modern_composer_bundle(extension_path)
                      if extension_path is not None else None)
    color_path = codex_colors.stylesheet_path(extension_path)
    if color_path is not None:
        color_old = color_path.read_text(encoding="utf-8")
        color_new = codex_colors.transform(color_old, settings, remove=args.uninstall)
        paths.append(color_path)
        old.append(color_old)
        new.append(color_new)
    elif async_composer is not None:
        # This layout loads its native CSS asynchronously. Scope our rules to the
        # extension document so they apply independently of that chunk layout.
        color_new = codex_colors.transform('', settings, remove=args.uninstall)
    elif (any(settings.get(key) for key in codex_colors.COLOR_SETTINGS)
          or settings.get("codexHideAccessLabel", False)
          or settings.get("codexFlatComposer", False)
          or settings.get("codexShowQueuePause", False)
          or not settings.get("codexShowQueuedDelete", True)):
        raise ValueError("The installed Codex composer stylesheet could not be identified.")

    if color_path is not None or async_composer is not None:
        color_index = (extension_path / 'webview/index.html' if async_composer is not None
                       else color_path.parent.parent / 'index.html')
        if color_index.is_file():
            index_old = color_index.read_text(encoding="utf-8")
            paths.append(color_index)
            old.append(index_old)
            new.append(codex_colors.webview_appearance(index_old, color_new, remove=args.uninstall))

    for path, context_old, context_new in codex_context.patch_files(
        extension_path, enabled=not args.uninstall
    ):
        paths.append(path)
        old.append(context_old)
        new.append(context_new)

    # Draft isolation runs even when read-only Codex commit context is disabled.
    # Compose with the context patch rather than overwriting its webview edits.
    keep_ide_context = settings.get("codexAlwaysIdeContext", True) and not args.uninstall
    try:
        draft_patches = codex_drafts.patch_files(
            extension_path, enabled=not args.uninstall, keep_ide_context=keep_ide_context
        )
    except ValueError as error:
        if args.codex_only or not str(error).startswith('Unsupported Codex '):
            raise
        print(f"Warning: {error} Skipping optional Codex draft isolation.")
        draft_patches = []
    for draft_path, draft_old, draft_new in draft_patches:
        if draft_path in paths:
            index = paths.index(draft_path)
            draft_transform = (codex_drafts.transform_host if draft_path.name == 'extension.js'
                               else codex_drafts.transform_attachments if draft_path.name.startswith('composer-view-state-')
                               else codex_drafts.transform_webview)
            kwargs = {} if draft_transform is codex_drafts.transform_attachments else {
                'keep_ide_context': keep_ide_context,
            }
            new[index] = draft_transform(new[index], enabled=not args.uninstall, **kwargs)
        else:
            paths.append(draft_path)
            old.append(draft_old)
            new.append(draft_new)

    startup_patch = codex_startup.patch_file(extension_path, remove=args.uninstall)
    if startup_patch is not None:
        startup_path, startup_old, startup_new = startup_patch
        if startup_path in paths:
            index = paths.index(startup_path)
            new[index] = codex_startup.transform(new[index], remove=args.uninstall)
        else:
            paths.append(startup_path)
            old.append(startup_old)
            new.append(startup_new)

    codex_paths = [async_composer] if async_composer is not None else codex_bundle_paths(extension_path)
    promotions_entry = None
    if extension_path is not None:
        index = extension_path / 'webview/index.html'
        if index.is_file():
            # The document's scripts execute before lazy features are mounted.
            promotions_entry = next((path for path in ui_customizations.webview_modules(index) if path.is_file()), None)
    try:
        awake_patch = codex_keep_awake.patch_file(
            extension_path, enabled=settings.get("codexKeepAwake", True), remove=args.uninstall
        )
    except ValueError as error:
        if args.codex_only or not str(error).startswith('Unsupported Codex build:'):
            raise
        print(f"Warning: {error} Skipping optional Codex keep-awake customization.")
        awake_patch = None
    if awake_patch is not None:
        awake_path, awake_old, awake_new = awake_patch
        if awake_path in paths:
            index = paths.index(awake_path)
            new[index] = codex_keep_awake.transform(
                new[index], settings.get("codexKeepAwake", True), args.uninstall
            )
        else:
            paths.append(awake_path)
            old.append(awake_old)
            new.append(awake_new)
    usage_pie = settings.get("codexUsagePieIndicator", True)
    hide_reset_times = settings.get("codexHideUsageResetTimes", False)
    reset_time_pie = settings.get("codexResetTimePieIndicator", False) and not hide_reset_times
    for usage_path, usage_old, usage_new in codex_usage.patch_files(
        extension_path,
        enabled=not args.uninstall,
        hide_reset_times=hide_reset_times,
        pie_indicator=usage_pie,
        reset_countdown=settings["codexUsageResetCountdown"] and not hide_reset_times,
        reset_time_pie=reset_time_pie,
        cloud_tasks=settings.get("codexCloudTasks", False),
    ):
        paths.append(usage_path)
        old.append(usage_old)
        new.append(usage_new)

    # Clean the legacy source edits while retaining the requested native-control placement.
    inline_location = settings["codexInlineLocation"] and not args.uninstall
    clipboard_submit = settings["codexClipboardSubmit"] and not args.uninstall
    send_wing = settings.get("codexSendWing", True) and not args.uninstall
    interrupt_send = settings.get("codexInterruptOnSendClick", True) and not args.uninstall
    composer_layout = settings.get("codexComposerLayout") if not args.uninstall else None
    for composer_path, composer_old, composer_new in codex_composer.patch_files(
        extension_path, inline=inline_location, paste_button=clipboard_submit,
        wing_button=send_wing, interrupt_send=interrupt_send,
        composer_layout=composer_layout, async_composer=async_composer,
    ):
        if composer_path in paths:
            index = paths.index(composer_path)
            new[index] = codex_composer.transform_layout(
                new[index], inline_location, clipboard_submit,
                codex_composer.clipboard_module(composer_path) if clipboard_submit else None, send_wing, interrupt_send, composer_layout)
        else:
            paths.append(composer_path)
            old.append(composer_old)
            new.append(composer_new)

        index = paths.index(composer_path)
        if (codex_composer.has_follow_up_placeholder(new[index])
                or codex_composer.PLACEHOLDER_START in new[index]):
            new[index] = codex_composer.transform_placeholders(
                new[index], {} if args.uninstall else settings
            )

    try:
        queue_edit_patches = codex_queued_edit.patch_files(
            extension_path, enabled=settings.get("codexInlineQueuedEditing", True) and not args.uninstall)
    except ValueError as error:
        if not str(error).startswith('Unsupported Codex '):
            raise
        print(f"Warning: {error} Native queued-message controls remain available.")
        queue_edit_patches = []
    for path, queue_old, queue_new in queue_edit_patches:
        if path in paths:
            index = paths.index(path)
            kind = 'store' if 'visibleMessages:' in queue_old else 'rows'
            new[index] = codex_queued_edit.transform(new[index], kind,
                settings.get("codexInlineQueuedEditing", True) and not args.uninstall)
        else:
            paths.append(path)
            old.append(queue_old)
            new.append(queue_new)

    should_find_codex = (
        settings["codexUsageResetCountdown"]
        or hide_reset_times
        or settings["codexHidePromotions"]
        or settings["codexHideChatTimestamps"]
        or settings["codexShowCannon"]
        or settings["codexHideDictation"]
        or settings["codexShortModelLabels"]
        or settings["codexWindowLabel"] != "Codex"
        or args.uninstall
    )
    if not codex_paths and should_find_codex:
        message = "OpenAI Codex extension webview bundle was not found or is unsupported."
        if args.codex_only:
            raise ValueError(message)
        print(f"Warning: {message} Skipping optional Codex customizations.")
    for codex_path in codex_paths:
        existing_index = paths.index(codex_path) if codex_path in paths else None
        codex_old = new[existing_index] if existing_index is not None else codex_path.read_text(encoding="utf-8")
        try:
            codex_new = transform_codex(
                codex_old,
                enabled=settings["codexUsageResetCountdown"] and not hide_reset_times and (
                    CODEX_START in codex_old or 'codex.rateLimitUpsellBanner.dismiss' in codex_old
                    or 'You’re out of Codex messages' in codex_old
                ),
                hide_reset_times=hide_reset_times,
                hide_promotions=settings["codexHidePromotions"] and promotions_entry is None,
                hide_timestamps=settings["codexHideChatTimestamps"],
                hide_dictation=settings["codexHideDictation"],
                short_model_labels=settings["codexShortModelLabels"],
                window_label=settings["codexWindowLabel"],
                sticker_enabled=settings["codexRateLimitSticker"],
                cannon_enabled=settings["codexShowCannon"],
                remove=args.uninstall,
            )
        except ValueError as error:
            if (
                args.codex_only
                or CODEX_START in codex_old
                or CODEX_LIMIT_START in codex_old
                or CODEX_PROMOTIONS_START in codex_old
                or CODEX_TIMESTAMPS_START in codex_old
                or CODEX_DICTATION_START in codex_old
                or CODEX_LABELS_START in codex_old
                or CODEX_WINDOW_LABEL_START in codex_old
            ):
                raise
            print(f"Warning: {error} Skipping optional Codex customizations.")
        else:
            if existing_index is not None:
                new[existing_index] = codex_new
            else:
                paths.append(codex_path)
                old.append(codex_old)
                new.append(codex_new)

    if promotions_entry is not None:
        enabled = settings['codexHidePromotions'] and not args.uninstall
        if promotions_entry in paths:
            index = paths.index(promotions_entry)
            new[index] = ui_customizations.promotions(new[index], enabled)
        else:
            before = promotions_entry.read_text(encoding="utf-8")
            after = ui_customizations.promotions(before, enabled)
            if before != after:
                paths.append(promotions_entry)
                old.append(before)
                new.append(after)

    panel_artwork = codex_panel_artwork.plan(extension_path, remove=args.uninstall)
    if panel_artwork is not None:
        panel_path, panel_old, panel_new = panel_artwork
        paths.append(panel_path)
        old.append(panel_old)
        new.append(panel_new)

    return paths, old, new


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--app",
        type=Path,
        default=application_root(),
        help="VS Code installation directory containing Code.exe or the macOS application bundle",
    )
    parser.add_argument("--uninstall", action="store_true", help="Remove the toolkit patch")
    parser.add_argument("--check", action="store_true", help="Validate without writing")
    parser.add_argument(
        "--configure",
        action="store_true",
        help="Configure in a local browser before installing",
    )
    parser.add_argument(
        "--codex-only",
        action="store_true",
        help="Only install or remove optional Codex webview customizations",
    )
    parser.add_argument(
        "--codex-extension",
        type=Path,
        help="Path to an OpenAI Codex VS Code extension directory",
    )
    parser.add_argument("--allow-codex-prerelease", action="store_true",
                        help="Allow a pre-release Codex build for explicit Codex-only operations")
    parser.add_argument("--ui-only", action="store_true", help="Update Codex UI and EFS view labels/icons without host or workbench patches")
    parser.add_argument("--repair", action="store_true", help="Repair app patches and refresh companion tools")
    parser.add_argument("--workbench-only", action="store_true", help="Restore only SCM workbench patches and live components, independently of Codex patches")
    parser.add_argument("--core-only", action="store_true", help="Restore SCM and shared browser profiles before checking optional integrations or remote updates")
    args = parser.parse_args()
    if args.allow_codex_prerelease and not args.codex_only:
        parser.error("--allow-codex-prerelease requires --codex-only")
    if args.core_only and (args.uninstall or args.configure or args.codex_only or args.ui_only or args.codex_extension or args.workbench_only):
        parser.error("--core-only cannot be combined with other scoped or uninstall operations")
    if args.workbench_only and (args.uninstall or args.configure or args.codex_only or args.ui_only or args.codex_extension):
        parser.error("--workbench-only cannot be combined with --uninstall, --configure, --codex-only, --ui-only, or --codex-extension")
    if args.repair and (args.uninstall or args.configure or args.codex_only):
        parser.error("--repair cannot be combined with --uninstall, --configure, or --codex-only")

    if args.configure and (args.uninstall or args.check or args.codex_only):
        parser.error("--configure cannot be combined with --uninstall, --check, or --codex-only")

    if args.ui_only and (args.uninstall or args.configure or args.repair or args.codex_only):
        parser.error("--ui-only cannot be combined with uninstall, configure, repair, or codex-only")
    if not (args.check or args.uninstall or args.configure):
        migrate_legacy_git_settings()
    settings = load_settings()
    if args.core_only:
        repair_core(args.app, settings, check=args.check)
        return
    if args.workbench_only:
        repair_workbench(args.app, settings, check=args.check)
        return
    if args.ui_only:
        manifest = codex_label.manifest_path(args.codex_extension)
        if manifest is None:
            raise ValueError("The Codex extension is not installed.")
        patches = ui_customizations.plan(manifest.parent, settings)
        if not args.check:
            ui_customizations.apply(patches)
            invalidate_extension_cache(args.app)
        print(f"UI customizations {'validated' if args.check else 'updated'}: {len(patches)} files. Reload only the intended test window to activate them.")
        return
    if sys.platform == "win32" and args.configure:
        import windows_storage
        if windows_storage.migration_plan():
            raise ValueError("Run scripts/install.cmd with VS Code closed before configuring migrated Windows storage.")
    if args.configure:
        from configurator import run_configurator

        if not run_configurator(settings, action_label="Save and install"):
            print("Installation cancelled; no toolkit settings were changed.")
            return
        settings = load_settings()
    migration = []
    if sys.platform == "win32" and not (args.check or args.uninstall or args.codex_only):
        import windows_storage
        migration = windows_storage.migration_plan()
        if migration:
            if args.repair or os.environ.get("VSCODE_PID") or os.environ.get("SWEETIEBOT_LIVE_REPAIR"):
                raise ValueError("Sweetiebot storage migration requires all VS Code windows to be closed. "
                                 "Run scripts/install.cmd outside VS Code to migrate the existing files and logs.")
    try:
        if migration:
            with background_update_guard(args, ai_wrapper_path()):
                migration = windows_storage.migration_plan()
                windows_storage.migrate(migration, retire=False)
                args.storage_migration_guarded = True
                try:
                    install_toolkit(args, settings)
                finally:
                    args.storage_migration_guarded = False
                retained = windows_storage.retire_sources(migration)
                print(f"Migrated {len(migration) - len(retained)} Sweetiebot storage files to Local AppData.")
                if retained:
                    print("Some originals changed during installation and were retained; "
                          "reconcile them before the next upgrade: " + ", ".join(map(str, retained)))
        else:
            install_toolkit(args, settings)
    except (ValueError, OSError) as error:
        if not args.uninstall and not args.codex_only:
            print(f"Warning: toolkit installation stopped. {error}", flush=True)
            print("Continuing browser repair.", flush=True)
            try:
                repair_browser(args.app, check=args.check)
            except (ValueError, OSError) as browser_error:
                print(f"Warning: independent browser repair failed. {browser_error}", flush=True)
            if not args.check:
                # Native Git and workbench validation can fail before the
                # installer reaches Codex. Restore its handoff independently.
                codex_args = argparse.Namespace(**{**vars(args), "codex_only": True})
                try:
                    install_toolkit(codex_args, settings)
                except (ValueError, OSError) as codex_error:
                    print(f"Warning: independent Codex repair failed. {codex_error}", flush=True)
                else:
                    print("Sweetiebot independent Codex repair complete.", flush=True)
        raise


def install_toolkit(args, settings):
    if args.codex_only:
        version, _ = application_paths(args.app)
        paths, old, new = [], [], []
        components_changed = False
    else:
        version, paths, old, new, components_changed = plan_workbench(
            args.app, settings, remove=args.uninstall,
        )
        workbench_paths = list(paths)
    legacy_changed = not args.codex_only and workspace_search.remove_legacy_extensions(check=True)
    wrapper_path = ai_wrapper_path()
    wrapper_changed = (
        False
        if args.codex_only
        else sync_ai_wrapper(
            remove=args.uninstall, check=True, destination=wrapper_path
        )
    )
    model_picker_path = ai_model_picker_path()
    # Repair an existing enabled picker without installing an optional picker
    # that was absent, so old model discovery also uses the new scheduler.
    refresh_picker = not args.codex_only and (not args.repair or (
        settings["aiModelPicker"] and model_picker_path.is_file() and not model_picker_path.is_symlink()
    ))
    model_picker_changed = (
        False
        if not refresh_picker
        else sync_model_picker(
            enabled=settings["aiModelPicker"],
            remove=args.uninstall,
            check=True,
            destination=model_picker_path,
        )
    )
    workspace_search_changed = (
        False
        if args.codex_only
        else workspace_search.sync_extension(
            remove=args.uninstall,
            check=True,
            settings=settings,
        )
    )

    if not args.codex_only:
        git_extension = app_resources(args.app) / 'extensions/git/dist/main.js'
        git_old = git_extension.read_text(encoding="utf-8")
        paths.append(git_extension)
        old.append(git_old)
        git_new = git_old
        for transform_git in (transform_git_background, transform_git_refresh, transform_git_history_attach,
                              transform_git_offline_notifications, transform_git_repository_limit,
                              transform_git_staging_groups, transform_git_windows_hide):
            git_new = transform_git(git_new, remove=args.uninstall)
        new.append(git_new)
        for avatar_path, avatar_old, avatar_new in github_bot_avatars.patch_files(args.app, remove=args.uninstall):
            paths.append(avatar_path)
            old.append(avatar_old)
            new.append(avatar_new)
        for browser_path, browser_old, browser_new in browser_pr.patch_files(args.app, remove=args.uninstall):
            paths.append(browser_path)
            old.append(browser_old)
            new.append(browser_new)
        for github_path, github_old, github_new in github_pr.patch_files(remove=args.uninstall):
            paths.append(github_path)
            old.append(github_old)
            new.append(github_new)

    codex_skipped = False
    try:
        codex_paths, codex_old, codex_new = plan_codex_patches(args, settings)
    except (ValueError, OSError) as error:
        if args.codex_only or args.uninstall:
            raise
        codex_skipped = True
        print(f"Warning: Codex customizations skipped: {error} Existing Codex files were preserved; independent SCM and browser repairs will continue.")
    else:
        paths.extend(codex_paths)
        old.extend(codex_old)
        new.extend(codex_new)
    browser_restart_required = any(
        path.name == 'mainImpl.js' and previous != updated
        for path, previous, updated in zip(paths, old, new)
    )

    runtime_changed = not args.codex_only and not args.uninstall and background_runtime_needs_refresh()
    if (
        old == list(new)
        and not wrapper_changed
        and not model_picker_changed
        and not workspace_search_changed
        and not legacy_changed
        and not components_changed
        and not runtime_changed
    ):
        if not args.check and not args.uninstall and not args.codex_only:
            ollama_concurrency.migrate_if_needed()
        if not args.check and not args.repair:
            invalidate_extension_cache(args.app)
        action = "not installed" if args.uninstall else "already up to date"
        target = "SCM and browser patches (Codex customizations skipped)" if codex_skipped else "SCM toolkit"
        print(f"{target} is {action} for VS Code {version}.")
        return

    if not args.check:
        with (nullcontext() if getattr(args, "storage_migration_guarded", False)
              else background_update_guard(args, wrapper_path)):
            if not args.codex_only:
                workspace_search.remove_legacy_extensions()
            if old != list(new):
                if old != [path.read_text(encoding="utf-8") for path in paths]:
                    changed = [str(path) for path, expected in zip(paths, old) if path.read_text(encoding="utf-8") != expected]
                    raise RuntimeError("VS Code changed during validation; retry the command. Changed assets: " + ', '.join(changed))
                write_pair(paths, new, old)
            if not args.codex_only:
                sync_live_components(workbench_paths[0].parent, remove=args.uninstall)
                sync_ai_wrapper(remove=args.uninstall, destination=wrapper_path)
                workspace_search.sync_extension(remove=args.uninstall, settings=settings)
                if not args.uninstall:
                    ollama_concurrency.migrate_if_needed()
                if not args.uninstall and resume_stalled_background_jobs():
                    print("Refreshed the Sweetiebot background runtime and resumed any unfinished commits.")
            if refresh_picker:
                sync_model_picker(
                    enabled=settings["aiModelPicker"],
                    remove=args.uninstall,
                    destination=model_picker_path,
                )
            if workspace_search_changed or any(
                path.name == 'package.json' and previous != updated
                for path, previous, updated in zip(paths, old, new)
            ) or not args.repair:
                invalidate_extension_cache(args.app)
            if not args.codex_only and os.name == "nt" and args.uninstall:
                from windows_tasks import configure_task
                for label in ("dev.ponyfactor.sweetiebot-cloud-repos", "dev.ponyfactor.sweetiebot-commits"):
                    configure_task(label, None, None, 0, enabled=False)

    if not args.check and not args.uninstall and not args.codex_only:
        persist_message_bar_layout(settings)
    action = "Validated" if args.check else "Removed" if args.uninstall else "Installed"
    target = ("SCM and browser patches (Codex customizations skipped)" if codex_skipped
              else "Codex customizations" if args.codex_only else "SCM toolkit")
    if old == list(new) and not args.uninstall and components_changed:
        print(f"{action} live Sweetiebot workbench components for VS Code {version}; no window reload required.")
    else:
        print(f"{action} {target} for VS Code {version}. Reload VS Code to apply the change.")
    if browser_restart_required:
        print("Browser session changes require a full VS Code quit and restart after installation; Reload Window is not sufficient.")
    if not args.codex_only and not args.repair:
        if args.uninstall:
            if os.name != "nt":
                print("Clear VS Code git.path if it still points to the removed SCM toolkit wrapper.")
        else:
            print(f"AI commit wrapper: {wrapper_path}")
            if os.name == "nt":
                print("Windows uses the installed Git executable for VS Code git.path.")
            if settings["aiModelPicker"]:
                print(f"AI model picker: {model_picker_path}")
            else:
                print("AI model picker: disabled by sweetiebot.ai-model-picker")
            print(f"Workspace Search extension: {workspace_search.extension_destination()}")
            if os.name != "nt":
                print(
                    "Set VS Code git.path to that absolute path and "
                    "git.useEditorAsCommitInput to true."
                )


if __name__ == "__main__":
    main()
