#!/usr/bin/env python3
"""Local, dependency-free web configurator for the SCM toolkit."""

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


import base64
import html
import json
import math
import os
import re
import secrets
import shutil
import subprocess
from platform_paths import background_process_options
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from collections.abc import Callable
from contextlib import contextmanager
from pathlib import Path
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from toolkit_settings import (PLACEHOLDER_PREFIX_PATTERN, load_settings, VSCODE_SETTINGS,
                              migrate_legacy_git_settings, read_git_string, resolve_workbench_css_path)
from commit_diagnostics_dashboard import (
    CONCURRENCY_LIMITS_PANEL, DIAGNOSTICS_PANEL, DIAGNOSTICS_SCRIPT, DIAGNOSTICS_STYLE, read_diagnostics,
)
from commit_hotkey import read_commit_hotkey, update_commit_hotkey
from codex_colors import validate_color
import inference_ipc
import codex_sticker
import codex_panel_artwork
import codex_button_icon
from branch_names import load_catalog, merge_catalog, parse_imported_packs, parse_name_list, parse_pack_id_list
from local_setup import (
    configure_signing_key,
    generate_signing_key,
    commit_instructions_path,
    load_commit_instructions,
    open_signing_key_manager,
    save_commit_instructions,
    signing_status,
)
from message_bar import MESSAGE_BAR_VISIBILITY_SETTINGS, parse_message_bar_layout, serialize_message_bar_layout
from message_bar_configurator import MESSAGE_BAR_SCRIPT, MESSAGE_BAR_STYLE, render_message_bar_control
from welcome_tour import WELCOME_MARKUP, WELCOME_STYLE, WELCOME_SCRIPT
from codex_composer_layout import CONFIG_SCRIPT as CODEX_LAYOUT_SCRIPT, CONFIG_STYLE as CODEX_LAYOUT_STYLE, render_control as render_codex_layout_control, serialize_layout as serialize_codex_layout
from window_title_configurator import WINDOW_TITLE_SCRIPT, WINDOW_TITLE_STYLE, render_heading
from github_apps_ui import APP_PANEL, APP_SCRIPT
from github_apps import app_status, save_app, save_mode, check_connection
from ollama_scheduler import request_slot, cancel_inference_request
from sensitive_context import ContextUnavailable, LocalOllama, local_model_tag
from sensitive_policy import POLICY_KEY, parse_policies
from sensitive_policy_settings import render_policy_settings


class NoOllamaRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OLLAMA_URL = "http://127.0.0.1:11434"
MAX_FORM_BYTES = 512 * 1024
GITHUB_LOGIN = re.compile(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?")
GITHUB_DEVICE_URL = "https://github.com/login/device"
STICKER_UPLOAD_LIMIT = codex_sticker.MAX_STICKER_BYTES
COAUTHOR_ICON_UPLOAD_LIMIT = codex_button_icon.MAX_ICON_BYTES

STICKER_SCRIPT = r"""
const stickerPicker = document.getElementById('sticker-upload');
const stickerReset = document.getElementById('sticker-reset');
const stickerStatus = document.getElementById('sticker-status');
stickerPicker?.addEventListener('change', async () => {
  const file = stickerPicker.files?.[0];
  if (!file) return;
  stickerPicker.disabled = true;
  stickerReset.disabled = true;
  stickerStatus.textContent = 'Caching image locally…';
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error('Choose an image under 2 MB.');
    const response = await fetch('/sticker-upload' + location.search, {
      method: 'POST', headers: {'Content-Type': 'application/octet-stream'}, body: file
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Unable to cache the image.');
    stickerStatus.textContent = 'Cached privately. Rebuild and reload Codex to display it.';
  } catch (error) {
    stickerStatus.textContent = 'Image not saved: ' + error.message;
  } finally {
    stickerPicker.value = '';
    stickerPicker.disabled = false;
    stickerReset.disabled = false;
  }
});
stickerReset?.addEventListener('click', async () => {
  stickerPicker.disabled = true;
  stickerReset.disabled = true;
  try {
    const response = await fetch('/sticker-reset' + location.search, {method: 'POST'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Unable to reset sticker.');
    stickerStatus.textContent = 'Bundled Twilight image selected. Rebuild and reload Codex.';
  } catch (error) {
    stickerStatus.textContent = 'Reset failed: ' + error.message;
  } finally {
    stickerPicker.disabled = false;
    stickerReset.disabled = false;
  }
});
"""

# Give the identical local-picker behavior a private scope and distinct routes.
PANEL_ARTWORK_SCRIPT = "{\n" + STICKER_SCRIPT.replace(
    "sticker-", "panel-artwork-"
).replace(
    "Unable to reset sticker.", "Unable to reset panel artwork."
).replace(
    "Bundled Twilight image selected.", "Native Codex panel selected."
) + "\n}"


COAUTHOR_ICON_SCRIPT = r"""
const coauthorIconPicker = document.getElementById('coauthor-icon-upload');
const coauthorIconReset = document.getElementById('coauthor-icon-reset');
const coauthorIconStatus = document.getElementById('coauthor-icon-status');
coauthorIconPicker?.addEventListener('change', async () => {
  const file = coauthorIconPicker.files?.[0];
  if (!file) return;
  coauthorIconPicker.disabled = true;
  coauthorIconReset.disabled = true;
  coauthorIconStatus.textContent = 'Saving icon locally…';
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error('Choose an image under 2 MB.');
    const response = await fetch('/coauthor-icon-upload' + location.search, {
      method: 'POST', headers: {'Content-Type': 'application/octet-stream'}, body: file
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Unable to save the icon.');
    coauthorIconStatus.textContent = 'Custom icon saved locally. Rebuild the app to apply it.';
  } catch (error) {
    coauthorIconStatus.textContent = 'Icon not saved: ' + error.message;
  } finally {
    coauthorIconPicker.value = '';
    coauthorIconPicker.disabled = false;
    coauthorIconReset.disabled = false;
  }
});
coauthorIconReset?.addEventListener('click', async () => {
  coauthorIconPicker.disabled = true;
  coauthorIconReset.disabled = true;
  try {
    const response = await fetch('/coauthor-icon-reset' + location.search, {method: 'POST'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Unable to reset the icon.');
    coauthorIconStatus.textContent = 'Bundled Sweetiebot icon selected. Rebuild the app to apply it.';
  } catch (error) {
    coauthorIconStatus.textContent = 'Reset failed: ' + error.message;
  } finally {
    coauthorIconPicker.disabled = false;
    coauthorIconReset.disabled = false;
  }
});
"""

COMMIT_HOTKEY_STYLE = """
.hotkey-setting{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,420px);align-items:center}
.hotkey-actions{display:grid;grid-template-columns:max-content max-content max-content minmax(0,1fr);align-items:center;gap:8px;min-width:0}
.hotkey-value{font:600 13px ui-monospace,monospace;background:var(--bg);padding:7px 11px;border:1px solid var(--line);border-radius:6px;white-space:nowrap}
.hotkey-actions button{white-space:nowrap}
.hotkey-status{grid-column:1/-1;min-width:0;overflow-wrap:anywhere;color:var(--muted);font-size:12px}
.hotkey-status.error-state{color:#ffb3ad}
@media(max-width:1080px){.hotkey-setting{grid-template-columns:minmax(0,1fr);gap:8px}}
"""
PERMISSIONS_SCRIPT = r"""
document.getElementById('codex-permissions')?.addEventListener('click', async () => {
  const status = document.getElementById('codex-permissions-status');
  try {
    const response = await fetch('/codex-permissions' + location.search, {method:'POST'});
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    status.textContent = 'Choose permissions in the Codex menu.';
  } catch (error) { status.textContent = error.message; }
});
"""


COMMIT_HOTKEY_SCRIPT = r"""
const hotkeyNames = {
  Space:'space', Enter:'enter', Tab:'tab', Escape:'escape',
  Backspace:'backspace', Delete:'delete', Home:'home', End:'end',
  PageUp:'pageup', PageDown:'pagedown', Insert:'insert',
  ArrowLeft:'left', ArrowRight:'right', ArrowUp:'up', ArrowDown:'down',
  Backquote:'backquote', Minus:'minus', Equal:'equal',
  BracketLeft:'bracketleft', BracketRight:'bracketright',
  Backslash:'backslash', Semicolon:'semicolon', Quote:'quote',
  Comma:'comma', Period:'period', Slash:'slash'
};
let activeStopHotkey = null;
function setupCommitHotkey(prefix, command) {
  const hotkeyChange = document.getElementById(prefix + '-change');
  const hotkeyReset = document.getElementById(prefix + '-reset');
  const hotkeyValue = document.getElementById(prefix + '-value');
  const hotkeyStatus = document.getElementById(prefix + '-status');
  if (!hotkeyChange || !hotkeyReset || !hotkeyValue || !hotkeyStatus) return;
  let hotkeyListening = false;
  function finishHotkeyRecording() {
    hotkeyListening = false;
    document.removeEventListener('keydown', captureCommitHotkey, true);
    hotkeyChange.textContent = 'Change';
    if (activeStopHotkey === finishHotkeyRecording) activeStopHotkey = null;
  }
  async function saveCommitHotkey(key) {
    hotkeyChange.disabled = true;
    hotkeyReset.disabled = true;
    hotkeyStatus.classList.remove('error-state');
    hotkeyStatus.textContent = 'Saving…';
    try {
      const response = await fetch('/commit-hotkey' + location.search, {
        method:'POST', body:new URLSearchParams({key, command})
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save shortcut.');
      hotkeyValue.textContent = result.key || 'Unbound';
      hotkeyStatus.textContent = 'Saved to VS Code user keybindings.';
    } catch (error) {
      hotkeyStatus.textContent = error.message;
      hotkeyStatus.classList.add('error-state');
    } finally {
      hotkeyChange.disabled = false;
      hotkeyReset.disabled = false;
    }
  }
  function captureCommitHotkey(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === 'Escape') {
      finishHotkeyRecording();
      hotkeyStatus.textContent = 'Recording cancelled.';
      return;
    }
    if (/^(Shift|Control|Alt|Meta|OS)$/.test(event.key) || event.repeat) return;
    let key = hotkeyNames[event.code];
    if (!key && /^Key[A-Z]$/.test(event.code)) key = event.code.slice(3).toLowerCase();
    if (!key && /^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
    if (!key && /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) key = event.code.toLowerCase();
    if (!key) {
      hotkeyStatus.textContent = 'Unsupported key. Try a letter, number, function, or navigation key.';
      return;
    }
    const mods = [];
    if (event.ctrlKey) mods.push('ctrl');
    if (event.altKey) mods.push('alt');
    if (event.shiftKey) mods.push('shift');
    if (event.metaKey) mods.push('cmd');
    finishHotkeyRecording();
    void saveCommitHotkey([...mods, key].join('+'));
  }
  hotkeyChange.addEventListener('click', () => {
    if (hotkeyListening) { finishHotkeyRecording(); return; }
    if (activeStopHotkey) activeStopHotkey();
    hotkeyListening = true;
    activeStopHotkey = finishHotkeyRecording;
    hotkeyChange.textContent = 'Cancel';
    hotkeyStatus.textContent = 'Press the desired key combination. Escape cancels.';
    hotkeyStatus.classList.remove('error-state');
    document.addEventListener('keydown', captureCommitHotkey, true);
  });
  hotkeyReset.addEventListener('click', () => {
    finishHotkeyRecording();
    void saveCommitHotkey('');
  });
  window.addEventListener('blur', () => {
    if (hotkeyListening) {
      finishHotkeyRecording();
      hotkeyStatus.textContent = 'Recording cancelled.';
    }
  });
}
setupCommitHotkey('commit-hotkey', 'sweetiebot.commit');
setupCommitHotkey('codex-commit-hotkey', 'sweetiebot.commitWithCodex');
"""
def _commit_hotkey_control(
    key: str | None,
    *,
    prefix: str = "commit-hotkey",
    label: str = "Commit hotkey",
    description: str = ("Run the same action as the Source Control Commit button. "
                        "Unbound by default; Reset removes the assignment."),
) -> str:
    available = key is not None
    shown = html.escape(key or "Unbound")
    disabled = "" if available else " disabled"
    hint = ("Only shortcuts explicitly saved by you are active; browser/system "
            "shortcuts may still take precedence." if available else
            "Open this page from Sweetiebot in VS Code to edit its shortcut.")
    return (
        f'<div class="setting hotkey-setting"><span><strong>{html.escape(label)}</strong>'
        f'<small>{html.escape(description)}</small></span>'
        '<div class="hotkey-actions">'
        f'<output id="{prefix}-value" class="hotkey-value">{shown}</output>'
        f'<button type="button" id="{prefix}-change"{disabled}>Change</button>'
        f'<button type="button" id="{prefix}-reset"{disabled}>Reset</button>'
        f'<small id="{prefix}-status" class="hotkey-status" role="status" aria-live="polite">'
        f'{html.escape(hint)}</small></div></div>'
    )


@dataclass(frozen=True)
class Setting:
    name: str
    git_key: str
    label: str
    description: str
    section: str
    kind: str = "bool"
    choices: tuple[str, ...] = ()
    minimum: float | None = None
    maximum: float | None = None


SETTINGS = (
    Setting("pullRequestAutoRefresh", "sweetiebot.pull-request-auto-refresh", "Refresh active Pull Requests tab", "Refresh only while visible and focused; pause after GitHub rate limits.", "GitHub"),
    Setting("pullRequestRefreshIntervalSeconds", "sweetiebot.pull-request-refresh-interval-seconds", "Pull-request refresh interval (seconds)", "Default 120 seconds; choose 30–3600. Manual refresh is unaffected.", "GitHub", "integer", minimum=30, maximum=3600),
    Setting("pullRequestQuickMerge", "sweetiebot.pull-request-quick-merge", "Quick squash-merge button", "Show a merge button beside GitHub pull requests to squash and merge into main without opening them. Requires the GitHub CLI.", "GitHub"),
        Setting("chatgptProjectUrl", "sweetiebot.chatgpt-project-url", "Shared ChatGPT project", "Project for online PR/merge chats and pony research. Blank uses regular chats. Local inference does not use this setting.", "GitHub", "chatgpt_project_url"),
        Setting("chatgptReviewProjectUrl", "sweetiebot.chatgpt-review-project-url", "Codex Pony review project", "Dedicated project for Codex Pony reviews; blank inherits the shared project. Local inference does not use this setting.", "AI", "chatgpt_project_url"),
    Setting("branchPicker", "sweetiebot.branch-picker", "Branch picker", "Show the current branch in the commit-message row.", "Message bar"),
    Setting("horizontalBranchSelector", "sweetiebot.horizontal-branch-selector", "Horizontal branch selector", "Click the branch box beside the message field to open horizontal branch options in the bottom panel. Turn off to open the native branch picker instead.", "Source control"),
    Setting("messageBarLayout", "sweetiebot.message-bar-layout", "Message bar layout", "Arrange the message-bar buttons and add as many separators as you need.", "Message bar", "message_bar"),
    Setting("ponyBranch", "sweetiebot.pony-branch", "Random branch button", "Create a freshly synced branch using the configured branch-name pool.", "Message bar"),
    Setting("messagePlaceholder", "sweetiebot.message-placeholder", "Message placeholder", "Text shown in the Source Control commit-message box. Leave blank to use VS Code\'s default.", "Message bar", "optional_text"),
    Setting("commitButtonLabel", "sweetiebot.commit-button-label", "Commit button label", "Text shown on the primary Source Control commit action.", "Message bar", "text"),
    Setting("commitAndSendButtonLabel", "sweetiebot.commit-and-send-button-label", "Commit and send button label", "Text shown on the primary commit action when git.postCommitCommand is push.", "Message bar", "text"),
    Setting("sourceControlLabel", "sweetiebot.source-control-label", "Source Control label", "Override the Source Control view label shown in the app bar.", "Source control", "text"),
    Setting("nativeAppUpdateMode", "sweetiebot.native-app-update-mode", "VS Code app updates", "Use default for automatic update checks, start to check only at startup, manual to check on demand, or none to disable updates. VS Code keeps its normal update notices.", "Initialization", "select", ("default", "start", "manual", "none")),
    Setting("nativeExtensionAutoCheckUpdates", "sweetiebot.native-extension-auto-check-updates", "Automatically check for VS Code extension updates", "Let VS Code check for updates to installed extensions. Installation is controlled separately.", "Initialization"),
    Setting("nativeExtensionAutoUpdate", "sweetiebot.native-extension-auto-update", "Automatically update VS Code extensions", "Let VS Code automatically install updates for installed extensions. Per-extension overrides and administrator policies still apply.", "Initialization"),
    Setting("automaticAppRepair", "sweetiebot.automatic-app-repair", "Automatically update Sweetiebot and restore patches", "Check for Sweetiebot updates, reapply its patches after VS Code or extension updates, and reload the focused window when required.", "Initialization"),
    Setting("openPanelOnStartup", "sweetiebot.open-panel-on-startup", "Open Sweetiebot on startup", "Open Sweetiebot / Source Control automatically when each VS Code window starts.", "Initialization"),
    Setting("notificationPosition", "sweetiebot.notification-position", "Notification position", "Choose where VS Code notification toasts and the Notification Center appear.", "Source control", "select", ("bottom-left", "bottom-right", "top-right")),
    Setting("filledButtons", "sweetiebot.filled-buttons", "Accent-filled buttons", "Fill the branch and Commit controls with the theme accent instead of outlining them.", "Source control"),
    Setting("commitAndPush", "sweetiebot.commit-and-push", "Show push checkbox", "Show the push-after-committing checkbox beside the message field.", "Message bar"),
    Setting("branchCleanup", "sweetiebot.branch-cleanup", "Branch cleanup", "Show guarded local-branch cleanup controls.", "Message bar"),
    Setting("autocompleteToggle", "sweetiebot.autocomplete-toggle", "Inline code completion", "Show the inline code completion switch in the SCM message row.", "Message bar"),
    Setting("autoPublishToggle", "sweetiebot.auto-publish-toggle", "Auto-publish toggle", "Show the cloud control that publishes newly selected local branches to the configured remote.", "Message bar"),
    Setting("autoPublishNewBranches", "sweetiebot.auto-publish-new-branches", "Automatically publish new branches", "Publish newly selected local branches to the configured remote. Saved as your VS Code user preference; the cloud control reflects this setting.", "Source control"),
    Setting("automaticBranchCleanup", "sweetiebot.automatic-branch-cleanup", "Automatically clean merged branches", "Check for merged branches on startup and every ten minutes, and remove eligible local branches.", "Source control"),
    Setting("experimentalStandaloneScm", "sweetiebot.experimental-standalone-scm", "Standalone Source Control (experimental)", "Show the independent experimental Source Control sidebar in trusted local workspaces. Native Source Control stays available. Off by default.", "Source control"),
    Setting("experimentalStandaloneHistory", "sweetiebot.experimental-standalone-history", "Standalone History Graph (experimental)", "Enable the independent read-only History Graph editor in trusted local workspaces. The native graph stays available. Off by default.", "Source control"),
    Setting("stagingGroups", "sweetiebot.staging-groups", "Three staging groups (experimental)", "Sort staged files into three groups. F10 commits the first nonempty group; ordinary Git commits still include all staged files. Automatic all-file Codex commits pause while enabled.", "Source control"),
    Setting("caseOnlyRenameDetection", "sweetiebot.case-only-rename-detection", "Case-only filename renames", "Detect capitalization-only renames by default. Repository overrides remain supported.", "Source control"),
    Setting("prewarmBranchWorktrees", "sweetiebot.prewarm-branch-worktrees", "Prepare branch worktrees", "Prepare clean detached worktrees for faster new-branch handoffs.", "Source control"),
    Setting("preparedWorktreesPerRepository", "sweetiebot.prepared-worktrees-per-repository", "Prepared worktrees per repository", "Maximum clean standby worktrees per shared Git database.", "Source control", "integer", minimum=1, maximum=6),
    Setting("replenishPreparedWorktrees", "sweetiebot.replenish-prepared-worktrees", "Replenish prepared worktrees", "Refill and refresh standby worktrees while the repository is open.", "Source control"),
    Setting("preparedWorktreeIdleMinutes", "sweetiebot.prepared-worktree-idle-minutes", "Prepared worktree idle minutes", "Idle time before clean, unused standby worktrees are eligible for reclamation.", "Source control", "integer", minimum=5, maximum=1440),
    Setting("promptForIndependentWorkspaceTrust", "sweetiebot.prompt-for-independent-workspace-trust", "Prompt for workspace trust", "Offer the native trust dialog for the Sweetiebot Workspaces parent directory.", "Source control"),
    Setting("automaticWorkspaceCleanup", "sweetiebot.automatic-workspace-cleanup", "Automatically clean merged workspaces", "Remove only inactive Sweetiebot-managed independent workspaces whose pull requests are verified merged into main; preserve dirty files, unmerged branches, and unpublished commits.", "Source control"),
    Setting("hideSCMProgress", "sweetiebot.hide-scm-progress", "Hide Source Control progress bar", "Hide the progress animation during Git operations and background refreshes.", "Source control"),
    Setting("singleRepositoryPerWindow", "sweetiebot.single-repository-per-window", "One Git checkout per window", "Keep Source Control and Codex on the window’s primary checkout, and warn before blocking files from another linked worktree.", "Source control"),
    Setting("inlineSuggestions", "sweetiebot.inline-suggestions", "Inline suggestions", "Enable inline suggestions, including in the commit-message editor.", "Source control"),
    Setting("postCommitAction", "sweetiebot.post-commit-action", "Push after committing", "Checked pushes after committing; unchecked does nothing.", "Message bar", "push_checkbox"),
    Setting("skipGitHooks", "sweetiebot.skip-git-hooks", "Skip Git hooks", "Skip repository Git hooks, including pre-commit and pre-push checks, for Sweetiebot Git operations. Off by default.", "Source control"),
    Setting("codexCoauthor", "sweetiebot.codex-coauthor", "Co-author commit button", "Show the attributed commit action.", "Message bar"),
    Setting("codexCoauthorName", "sweetiebot.codex-coauthor-name", "Commit co-author name", "Display name written into the Co-authored-by trailer; defaults to Codex.", "Message bar", "coauthor_name"),
    Setting("codexCoauthorEmail", "sweetiebot.codex-coauthor-email", "Commit co-author email", "Email in the Co-authored-by trailer. To link a GitHub account, enter an address associated with that account.", "Message bar", "coauthor_email"),
    Setting("codexCommitContext", "sweetiebot.codex-commit-context", "Local commit messages from Codex text", "When the co-author commit message is blank, use this window's current conversation and staged changes with local Ollama. Codex keeps running.", "AI"),
    Setting("codexKeepAwake", "sweetiebot.codex-keep-awake", "Keep awake while Codex works", "Keep the computer and display awake while Codex tasks are running. Enabled by default; VS Code's Codex Keep Awake setting can override it.", "Codex"),
    Setting("experimentalCodexSidebar", "sweetiebot.experimental-codex-sidebar", "Experimental Codex App Server sidebar", "Enable the separate read-only Codex Chats sidebar in trusted local workspaces. The official Codex sidebar remains unchanged. Off by default.", "Codex"),
    Setting("experimentalCodexSharedServer", "sweetiebot.experimental-codex-shared-server", "Experimental shared Codex App Server", "Share one local App Server across experimental CelestAI tabs in a trusted workspace. Requires reviewed Codex 0.177.3 protocol metadata. Off by default; disable to use isolated per-tab processes.", "Codex"),
    Setting("codexWindowLabel", "sweetiebot.codex-window-label", "Codex window label", "Rename the Codex sidebar and its Activity Bar / secondary sidebar title, e.g. CelestAI. Use Codex to restore its original label; apply with app repair and reload VS Code.", "Codex", "text"),
    Setting("hideIncomingSyncCount", "sweetiebot.hide-incoming-sync-count", "Hide incoming count", "Remove the incoming commit count from Sync.", "Source control"),
    Setting("hideOutgoingSyncCount", "sweetiebot.hide-outgoing-sync-count", "Hide outgoing count", "Remove the outgoing commit count from Sync.", "Source control"),
    Setting("hideIncomingSyncArrow", "sweetiebot.hide-incoming-sync-arrow", "Hide incoming sync arrow", "Hide the down arrow in the Source Control Sync button while preserving counts, labels, and sync behavior.", "Source control"),
    Setting("hideOutgoingSyncArrow", "sweetiebot.hide-outgoing-sync-arrow", "Hide outgoing sync arrow", "Hide the up arrow in the Source Control Sync button while preserving counts, labels, and sync behavior.", "Source control"),
    Setting("incomingSyncLabel", "sweetiebot.incoming-sync-label", "Incoming sync label", "Custom name beside the incoming (down-arrow) count in Sync Changes. Leave blank for the native display.", "Source control", "optional_text"),
    Setting("outgoingSyncLabel", "sweetiebot.outgoing-sync-label", "Outgoing sync label", "Custom name beside the outgoing (up-arrow) count in Sync Changes. Leave blank for the native display.", "Source control", "optional_text"),
    Setting("blankStateRefresh", "sweetiebot.blank-state-refresh", "Refresh blank repositories", "Refresh clean repositories so their first new change appears quickly.", "Source control"),
    Setting("autoPullClean", "sweetiebot.auto-pull-clean", "Automatically sync", "Fetch remote updates and fast-forward branches when possible. Runs independently of the push-after-committing checkbox.", "Source control"),
    Setting("cloudRepositorySync", "sweetiebot.cloud-repository-sync", "Sync recent repositories every 15 minutes", "Update existing local main checkouts with upstream commits from the past seven days, even when VS Code is closed. Skips local changes and divergent branches.", "GitHub"),
    Setting("gitGraphRelativeDates", "sweetiebot.git-graph-relative-dates", "Enforce relative dates in Git Graph", "Keep the separate Git Graph extension’s Date column in relative time (for example, 5 minutes ago). Applies on startup and whenever its format changes. Turning this off stops enforcement without resetting Git Graph’s preference.", "Source control"),
    Setting("graphPreferOpenCommit", "sweetiebot.graph-prefer-open-commit", "Show Open Commit instead of Open Changes", "Replace the Source Control Graph’s inline Open Changes action with Open Commit, which shows the native commit-metadata popup. Open Changes remains in the right-click menu. Requires app repair and reload.", "Source control"),
    Setting("graphOpenWorkingFile", "sweetiebot.graph-open-working-file", "Open graph files from working tree", "Make Source Control Graph Open File target the checked-out working-tree file instead of the selected commit snapshot.", "Source control"),
    Setting("normalizeStagedWhitespace", "sweetiebot.normalize-staged-whitespace", "Normalize line endings and whitespace", "Remove trailing spaces on added lines and ensure exactly one final newline in eligible staged text files, preserving LF or CRLF. Applies to ordinary commits and Commit with Codex, including typed messages. Disable to preserve staged file formatting.", "Source control"),
    Setting("compactWindowButton", "sweetiebot.compact-window-button", "Show compact-window button", "Show the title-bar button that switches between compact and restored window sizes.", "Window"),
    Setting("hideBottomPanelControls", "sweetiebot.hide-bottom-panel-controls", "Hide bottom-panel controls", "Hide the Close (X) and Maximize buttons on the bottom panel's top-right title bar. Apply through app repair and reload VS Code.", "Window"),
    Setting("fileIconColor", "sweetiebot.file-icon-color", "Folder and Markdown icon color", "Choose a tint for folder and Markdown icons. Leave blank to use the VS Code file icon theme. Rebuild the app to apply changes.", "Window", "color_picker"),
    Setting("customWorkbenchCssPath", "sweetiebot.custom-workbench-css-path", "Custom workbench CSS file", "Path to a local .css file. Sweetiebot reads it again on every rebuild or repair. Leave blank to disable custom CSS.", "Window", "optional_text"),
    Setting("newWorkspaceWindowButton", "sweetiebot.new-workspace-window-button", "Show new-workspace-window button", "Show the title-bar button that opens the same repository folders in a new workspace window.", "Window"),
    Setting("windowHeading", "sweetiebot.window-heading", "Title-bar heading", "Leave blank to follow VS Code's window.title setting. Use VS Code title variables, e.g. ${rootName} (${activeRepositoryBranchName}). This changes the visible heading independently of the window name.", "Window", "optional_text"),
    Setting("windowName", "sweetiebot.window-name", "Window name", "Name shown in system window switchers. Leave blank to follow VS Code's window.title setting. Use the same title variables as the heading; Pushing is added automatically while publication is pending.", "Window", "optional_text"),
    Setting("windowShowModifiedStatus", "sweetiebot.window-show-modified-status", "Show modified editor status", "Allow VS Code to display Modified or other active editor state in window titles. Disable to hide this status.", "Window"),
    Setting("windowShowPushingStatus", "sweetiebot.window-show-pushing-status", "Show pushing status", "Append Pushing while a background push is pending. Disable to hide the label without changing the actual push.", "Window"),
    Setting("cmdClickCloseOthers", "sweetiebot.cmd-click-close-others", "Cmd-click closes other tabs", "Hold Command while clicking a tab's X to keep that tab open and close the other editors in its group.", "Browser"),
    Setting("browserGlobeNewTab", "sweetiebot.browser-globe-new-tab", "Globe opens a new browser tab", "Click the title-bar globe to open a new Integrated Browser tab directly. Turn off to show the browser URL or tab picker.", "Browser"),
    Setting("browserChatgptHome", "sweetiebot.browser-chatgpt-home", "Custom URL for blank browser tabs", "Open blank Integrated Browser tabs at the URL below while preserving explicit URLs.", "Browser"),
    Setting("browserSessionCookieDays", "sweetiebot.browser-session-cookie-days", "Keep browser session cookies (days)", "Keep session cookies for all sites, including ChatGPT and GitHub, across VS Code restarts. Default 180 days; 0 keeps session cookies only until exit. Server-provided expiry dates and explicit logout are preserved. Applies to the shared browser profile; isolated agent sessions are unchanged.", "Browser", "integer", minimum=0, maximum=4000),
    Setting("browserHomeUrl", "sweetiebot.browser-home-url", "Blank browser tab URL", "Destination for new blank browser tabs. Leave blank to use ChatGPT.", "Browser", "browser_url"),
    Setting("workspaceSearchActivityBar", "sweetiebot.workspace-search-activity-bar", "Standalone Activity Bar", "Move Workspace Search into its own Activity Bar container instead of the Source Control view.", "Search"),
    Setting("workspaceSearchLabel", "sweetiebot.workspace-search-label", "Search label", "Label for the Workspace Search panel and its standalone Activity Bar container.", "Search", "text"),
    Setting("workspaceSearchPlaceholder", "sweetiebot.workspace-search-placeholder", "Search box placeholder", "Text shown inside the empty EFS search field, e.g. SATS. Leave blank for the original hint.", "Search", "optional_text"),
    Setting("workspaceSearchEmbeddingModel", "sweetiebot.workspace-search-embedding-model", "Search embedding model", "Turns workspace passages into searchable meaning. Choose an embedding model, separate from chat models.", "Local Inference", "model"),
    Setting("workspaceSearchAskOllama", "sweetiebot.workspace-search-ask-ollama", "Ask Ollama", "Show the Ask Ollama action in EFS search results.", "Search"),
    Setting("workspaceSearchChatModel", "sweetiebot.workspace-search-chat-model", "Ask Ollama chat model", "Ollama chat model used by Ask Ollama. Leave blank to reuse a compatible loaded local model automatically.", "Local Inference", "optional_model"),
    Setting("workspaceSearchMode", "sweetiebot.workspace-search-mode", "Search ranking", "Default ranking mode for search results.", "Search", "select", ("hybrid", "semantic", "exact")),
    Setting("workspaceSearchAutoReindex", "sweetiebot.workspace-search-auto-reindex", "Automatically refresh search index", "Refresh the workspace search index every two minutes.", "Search"),
    Setting("workspaceSearchResultLimit", "sweetiebot.workspace-search-result-limit", "Search result limit", "Maximum number of result passages shown.", "Search", "integer", minimum=1, maximum=100),
    Setting("workspaceSearchMaxFiles", "sweetiebot.workspace-search-max-files", "Search file limit", "Maximum number of workspace files considered for indexing.", "Search", "integer", minimum=1, maximum=50000),
    Setting("workspaceSearchMaxFileSizeMB", "sweetiebot.workspace-search-max-file-size-mb", "Maximum indexed file size (MB)", "Maximum file size indexed directly.", "Search", "number", minimum=0.1, maximum=100),
    Setting("workspaceSearchExclude", "sweetiebot.workspace-search-exclude", "Search exclusions", "Glob of paths excluded from workspace indexing. Leave blank to use no exclusions.", "Search", "optional_text"),
    Setting("defaultBranch", "sweetiebot.default-branch", "Default branch", "Protected branch and pull-request base.", "Initialization", "text"),
    Setting("remote", "sweetiebot.remote", "Publish remote", "Remote used for branch publishing, pushes, and repository discovery. This does not control default-branch auto-pull.", "Initialization", "text"),
    Setting("pullRemote", "sweetiebot.pull-remote", "Default-branch auto-pull remote", "Use auto to prefer the upstream remote when one exists, falling back to the publish remote. Set origin or another remote to override. Topic branches still follow their tracking branches.", "Initialization", "text"),
    Setting("branchNameDisabledPacks", "sweetiebot.branch-name-disabled-packs", "Name packs", "Enable or disable built-in and imported branch-name packs.", "Branch names", "packs"),
    Setting("branchCustomNames", "sweetiebot.branch-custom-names", "Custom names", "Add your own lowercase branch names, one per line.", "Branch names", "names"),
    Setting("branchNameImports", "sweetiebot.branch-name-imports", "Imported packs", "Paste third-party packs as JSON using id, label, description, and names.", "Branch names", "imports"),
    Setting("spellcheckManualCommit", "sweetiebot.spellcheck-preview", "Automatic draft commit spellcheck", "After 1.5 seconds without typing, correct obvious spelling errors in manual commit subjects using local Ollama. Never blocks a commit, replaces the body, or alters Codex-attributed messages. The manual preview action remains available. Off by default.", "Spellchecker"),
    Setting("draftCommitEmoji", "sweetiebot.draft-commit-emoji", "Add professional emoji to drafted commit titles", "After 1.5 seconds without typing, prefix manual commit subjects with a change-appropriate emoji when they have none. Independent of automatic spelling correction; preserves your emoji, body, and Codex-attributed messages. Uses the built-in title classifier without a second Ollama call. Off by default.", "Spellchecker"),
    Setting("draftSpellcheckAction", "sweetiebot.draft-spellcheck-action", "Correction handling", "Apply verified corrections automatically, or ask for approval in a before-and-after confirmation after typing stops.", "Spellchecker", "select", ("automatic", "review")),
    Setting("draftSpellcheckDelaySeconds", "sweetiebot.draft-spellcheck-delay-seconds", "Idle delay (seconds)", "Wait 0.5–10 seconds after typing before checking the current commit subject. Does not delay Commit.", "Spellchecker", "number", minimum=0.5, maximum=10),
    Setting("draftSpellcheckStyle", "sweetiebot.draft-spellcheck-style", "Correction scope", "Spelling only preserves word and punctuation structure; spelling and grammar also permits small grammatical fixes subject to safety checks.", "Spellchecker", "select", ("spelling", "grammar")),
    Setting("draftSpellcheckVocabulary", "sweetiebot.draft-spellcheck-vocabulary", "Protected vocabulary", "One term or phrase per line. When present, these exact words, brands or technical expressions must remain unchanged.", "Spellchecker", "textarea"),
    Setting("draftSpellcheckGuidance", "sweetiebot.draft-spellcheck-guidance", "Additional correction guidance", "Optional preferences or specialist terminology for the local model. Safety checks, protected tokens and user-selected emoji always take precedence.", "Spellchecker", "textarea"),
    Setting("spellcheckModel", "sweetiebot.spellcheck-model", "Spellcheck model", "Local Ollama model for draft-title, filename, and manual text spelling corrections.", "Local Inference", "model"),
    Setting("spellcheckThinkingEffort", "sweetiebot.spellcheck-thinking-effort", "Spellcheck reasoning effort", "Default uses the model's normal behavior. Low, medium, or high requests supported Ollama thinking levels; models offering only an on/off control use thinking on. Unsupported levels fall back to the model default. Applies to commit-subject spellchecking; does not change normal commit-title generation.", "Local Inference", "select", ("default", "low", "medium", "high")),
    Setting("postCommitSpellcheck", "sweetiebot.post-commit-spellcheck", "Post-commit Markdown spellcheck", "After an automatic commit, ask your local Inkwell SO checkout for Markdown corrections and review them as unstaged edits. Off by default.", "Spellchecker"),
    Setting("inkwellCheckout", "sweetiebot.inkwell-checkout", "Inkwell SO checkout", "Local checkout used for post-commit spellchecking. Set the spelling model and preferences in Inkwell.", "Spellchecker", "text"),
    Setting("spellcheckChangesEmoji", "sweetiebot.spellcheck-changes-emoji", "Add professional emoji to spellcheck commits", "Include the professional leading emoji from normal AI commit-title generation when accepting reviewed Spellcheck Changes. Turn off to omit it without changing title quality, model effort, or attribution. On by default.", "Spellchecker"),
    Setting("spellcheckDateFormat", "sweetiebot.spellcheck-date-format", "Spellcheck Only date format", "Choose one consistent date style for manual local Spellcheck Only reviews. Keep original is the default. Only unambiguous complete dates in editable prose are reformatted; quoted text, code, links, citations, and incomplete or ambiguous dates remain unchanged.", "Spellchecker", "select", ("preserve", "month-first", "day-first", "iso", "us-numeric", "day-numeric")),
    Setting("aiCommit", "sweetiebot.ai-commit", "AI commit titles", "Generate commit messages with the selected local AI backend.", "AI"),
    Setting("aiBackend", "sweetiebot.ai-backend", "Backend preference order", "Choose one backend or the order to try them. If a backend fails or produces no valid message, try the next before using a simple fallback. Core ML requires its bridge and prepared models; Workspace Search still uses Ollama.", "Local Inference", "select", ("ollama", "coreml", "coreml,ollama", "ollama,coreml")),
    Setting("aiCoremlModel", "sweetiebot.ai-coreml-model", "Core ML model", "Registered CoreML-LLM model ID. Default qwen3.5-2b; run sweetiebot-ane --prepare MODEL to download and compile it before use.", "Local Inference", "text"),
    Setting("aiCoremlLowMemoryModel", "sweetiebot.ai-coreml-low-memory-model", "Core ML low-memory model", "Registered smaller CoreML-LLM model ID, used when available RAM falls below your threshold.", "Local Inference", "text"),
    Setting("aiCoremlCommand", "sweetiebot.ai-coreml-command", "Core ML bridge executable", "Absolute path to your locally built sweetiebot-ane bridge. Install instructions in native/coreml-llm-bridge/README.md.", "Local Inference", "text"),
    Setting("placeholderPrefix", "sweetiebot.placeholder-prefix", "Provisional commit prefix", "Customize the temporary title prefix used while background commit titles are generated. Include the trailing underscore; use 2–16 ASCII letters, digits, hyphens, or underscores, starting with a letter. Default: hoof_. Existing jobs retain the prefix they started with.", "Commits", "placeholder_prefix"),
    Setting("sensitiveContentPolicies", POLICY_KEY, "Sensitive content policies", "", "Sensitive Content Protection", "sensitive_policies"),
    Setting("sensitiveScan", "sweetiebot.sensitive-scan", "Scan background commits for sensitive content", "Fallback when a policy inherits this option. Scan changed files locally after creating a local commit or placeholder. These reports are advisory.", "Sensitive Content Protection"),
    Setting("sensitiveScanModel", "sweetiebot.sensitive-scan-model", "Sensitive content scan model", "Fallback text model when a policy inherits its model selection. Contextual scans use a generic automatic commit title and skip post-commit spellcheck.", "Local Inference", "sensitive_model"),
    Setting("sensitiveScanVisionModel", "sweetiebot.sensitive-scan-vision-model", "Sensitive content vision model", "Fallback vision model when a policy inherits its model selection. Local OCR and metadata inspection also work without a vision model.", "Local Inference", "sensitive_model"),
    Setting("aiDetailedCommitStyle", "sweetiebot.ai-detailed-commit-style", "Detailed AI commit descriptions on all branches", "Opt in to generated explanatory commit bodies on topic branches as well as main. Your configured instructions, emoji priorities, and co-author settings apply in both fast and durable modes.", "AI"),
    Setting("aiTitleExplanations", "sweetiebot.ai-title-explanations", "Explain AI commit title choices", "Optional: ask the same Ollama generation request for a short explanation of the title wording. When enabled, diagnostics stores the validated generated title and any valid explanation in local logs and JSON exports, and shows a collapsible Why this title? note. Off by default. Prompts, staged source code/diffs, chat context, commit bodies, credentials, and raw model responses are never logged.", "AI"),
    Setting("aiCommitFallback", "sweetiebot.ai-commit-fallback", "Fall back to simple commit messages", "After failed attempts or when the generation time budget expires, use a simple staged-file message instead of blocking the commit. Missing models fall back immediately. Disable for strict AI-only debugging.", "AI"),
    Setting("aiCommitRequestTimeoutSeconds", "sweetiebot.ai-commit-request-timeout-seconds", "Commit request timeout (seconds)", "Maximum wait for one model request. Choose 1–900 seconds. The overall generation budget is this timeout multiplied by the attempt count.", "AI", "integer", minimum=1, maximum=900),
    Setting("aiCommitAttempts", "sweetiebot.ai-commit-attempts", "Attempts per model step", "Maximum attempts for each emoji check or title-generation step. Choose 1–10. All steps and retries share the calculated overall budget; changes apply to new jobs immediately.", "AI", "integer", minimum=1, maximum=10),
    Setting("aiDefaultBranchDescription", "sweetiebot.ai-default-branch-description", "Default-branch descriptions", "Add a short description when generating commits on the default branch.", "AI"),
    Setting("aiEmojiPriorityRules", "sweetiebot.ai-emoji-priority-rules", "Enforce custom emoji priorities", "Check your custom emoji priority list in order and enforce the first matching rule. Requires a priority list in your commit instructions and can increase generation time. On by default.", "AI"),
    Setting("aiCommitModel", "sweetiebot.ai-commit-model", "Normal model", "Ollama model used when memory is available.", "Local Inference", "model"),
    Setting("aiCommitLowMemoryModel", "sweetiebot.ai-commit-low-memory-model", "Low-memory model", "Smaller Ollama model used below the memory threshold.", "Local Inference", "model"),
    Setting("aiLowMemoryGiB", "sweetiebot.ai-low-memory-gib", "Low-memory threshold (GiB)", "Available-memory threshold for selecting the smaller model.", "Local Inference", "number"),
    Setting("aiSystemMemoryReserveMiB", "sweetiebot.ai-system-memory-reserve-mib", "System memory reserve (MiB)", "Account-wide memory headroom required before overlapping inference requests. Default 4096 MiB. A single request may still run so Ollama can evict idle models.", "Local Inference", "integer", minimum=1, maximum=2147483647),
    Setting("inferencePriorityCommit", "sweetiebot.inference-priority-commit", "Commit generation (Ollama and Core ML) priority", "Default preserves the caller's priority. Explicit choices apply to new requests account-wide; active and queued requests are unchanged.", "Local Inference", "select", ("default", "interactive", "normal", "background")),
    Setting("inferencePrioritySearch", "sweetiebot.inference-priority-search", "Workspace Search priority", "Default preserves the caller's priority. Explicit choices apply to new requests account-wide; active and queued requests are unchanged.", "Local Inference", "select", ("default", "interactive", "normal", "background")),
    Setting("inferencePriorityReview", "sweetiebot.inference-priority-review", "PR review replies priority", "Default preserves the caller's priority. Explicit choices apply to new requests account-wide; active and queued requests are unchanged.", "Local Inference", "select", ("default", "interactive", "normal", "background")),
    Setting("inferencePriorityPrivacy", "sweetiebot.inference-priority-privacy", "Sensitive content scanning priority", "Default preserves the caller's priority. Explicit choices apply to new requests account-wide; active and queued requests are unchanged.", "Local Inference", "select", ("default", "interactive", "normal", "background")),
    Setting("inferencePriorityInkwell", "sweetiebot.inference-priority-inkwell", "Inkwell spellchecking priority", "Default preserves the caller's priority. Explicit choices apply to new requests account-wide; active and queued requests are unchanged.", "Local Inference", "select", ("default", "interactive", "normal", "background")),
    Setting("inferencePrioritySettings", "sweetiebot.inference-priority-settings", "Settings and model picker priority", "Default preserves the caller's priority. Explicit choices apply to new requests account-wide; active and queued requests are unchanged.", "Local Inference", "select", ("default", "interactive", "normal", "background")),
    Setting("prewarmModels", "sweetiebot.prewarm-models", "Startup model prewarming", "Optional ordered list of up to three exact installed local Ollama generation model tags, one per line. Leave blank to disable. Applies on trusted window startup; busy or memory-constrained systems skip prewarming. Does not download models or start Ollama.", "Local Inference", "prewarm_models"),
    Setting("squashOmitBulletsForEmojiTitles", "sweetiebot.squash-omit-bullets-for-emoji-titles", "Omit hyphens when every commit title starts with an emoji", "Remove the leading hyphens only when every included commit title begins with an emoji. Mixed titles keep their bullets. Off by default.", "Pull requests"),
    Setting("squashTrailerSeparatorStyle", "sweetiebot.squash-trailer-separator-style", "Squash co-author separator", "Divider between squash summaries and Co-authored-by trailers: Hyphens (---------), Underscores (__________), or None. Underscores remain the default.", "Pull requests", "select", ("underscores", "hyphens", "none")),
    Setting("filterSyncCommitSummaries", "sweetiebot.filter-sync-commit-summaries", "Exclude sync commits from squash summaries", "Hide routine Sync brach/branch to main commits and their descriptions in generated PR squash summaries, while preserving all author and co-author credits. On by default.", "Pull requests"),
    Setting("mcpPullRequest", "sweetiebot.mcp-pull-request", "Pull-request button", "Draft in ChatGPT and publish with codex-pony. The GitHub app must have access to this repository; click the button for setup help when access is missing.", "Pull requests"),
    Setting("prWarningHighlights", "sweetiebot.pr-warning-highlights", "Highlight PR eligibility warnings", "Opt in to a colored PR warning tooltip when eligibility or setup checks fail. The icon always keeps its normal color.", "Pull requests"),
    Setting("mergeAutoRefresh", "sweetiebot.merge-auto-refresh", "Refresh active merge dashboard", "Refresh GitHub status only while the merge dashboard is visible and its window is focused. Local merge work continues in the background.", "GitHub"),
    Setting("mergeRefreshIntervalSeconds", "sweetiebot.merge-refresh-interval-seconds", "Merge refresh interval (seconds)", "Delay between GitHub status updates in an active merge dashboard. Choose 30–3600 seconds.", "GitHub", "integer", minimum=30, maximum=3600),
    Setting("githubRateLimitCooldownSeconds", "sweetiebot.github-rate-limit-cooldown-seconds", "GitHub rate-limit fallback (seconds)", "Pause when GitHub does not supply a reset time. Choose 60–3600 seconds. Server reset times always take precedence.", "GitHub", "integer", minimum=60, maximum=3600),
    Setting("mergePostStatusUpdates", "sweetiebot.merge-post-status-updates", "Post merge status updates", "Opt in to concise GitHub status comments after verified conflict resolution or repairs.", "Lindsey"),
    Setting("mergeAutoFixCi", "sweetiebot.merge-auto-fix-ci", "Automatically repair failing checks", "Open one repair task per verified failing PR head. Never bypasses merge checks.", "Lindsey"),
    Setting("mergeAutoFixConflicts", "sweetiebot.merge-auto-fix-conflicts", "Automatically repair merge conflicts", "Open one repair task per confirmed conflict after the runner defers it.", "Lindsey"),
    Setting("mergeConflictRunner", "sweetiebot.merge-conflict-runner", "Conflict runner", "Ollama defaults to isolated local review. ChatGPT and Codex are explicit alternatives. Does not change the CI repair runner.", "Lindsey", "select", ("ollama", "web", "codex")),
    Setting("ollamaConflictModel", "sweetiebot.ollama-conflict-model", "Ollama conflict model", "Choose the installed Gemma model for conflict review.", "Lindsey", "select", ("gemma4:26b", "gemma4:31b")),
    Setting("gptWebMode", "sweetiebot.gpt-web-mode", "GPT Web response mode", "Thinking uses the saved reasoning effort. Instant must be available and confirmed before sending.", "GPT Web", "select", ("thinking", "instant")),
    Setting("gptWebThinkingEffort", "sweetiebot.gpt-web-thinking-effort", "GPT Web thinking effort", "Choose the effort for Sweetiebot browser workflows without changing newest-model selection.", "GPT Web", "select", ("maximum", "standard", "high", "extra-high")),
    Setting("mergeAutoFixCiMethod", "sweetiebot.merge-auto-fix-ci-method", "Automatic repair runner", "Choose GPT web or the isolated Codex branch workspace for repairs.", "Lindsey", "select", ("web", "codex")),
    Setting("mergePostSummaries", "sweetiebot.merge-post-summaries", "Post AI merge summaries to GitHub", "Opt in to a concise summary on each selected PR after its merge is verified. Local explanations always remain available. Off by default.", "Lindsey"),
    Setting("mergeShowPrCommits", "sweetiebot.merge-show-pr-commits", "Show PR commits in bulk merge", "Display the selected PR’s commit-history graph in Lindsey’s bulk-merge details. Hide it to give the diff the full width without changing merge behavior. On by default.", "Lindsey"),
    Setting("mergeTimelineTimestampMode", "sweetiebot.merge-timeline-timestamp-mode", "Activity timeline timestamps", "Choose hidden, relative elapsed time, or local clock time in Lindsey’s activity timeline.", "Lindsey", "select", ("hidden", "relative", "clock")),
    Setting("mergeSidebarWidthPercent", "sweetiebot.merge-sidebar-width-percent", "PR list width (%)", "Starting share of the dashboard for the PR list. Drag the vertical divider to adjust it while reviewing.", "Lindsey", "integer", minimum=15, maximum=75),
    Setting("mergeTimelineHeightPercent", "sweetiebot.merge-timeline-height-percent", "Activity timeline height (%)", "Starting share of the left pane below its heading. Drag the timeline’s top divider to adjust it while reviewing.", "Lindsey", "integer", minimum=15, maximum=80),
    Setting("aiReviewModel", "sweetiebot.ai-review-model", "AI review reply model", "Local Ollama model that evaluates the published commit and writes replies to inline PR reviews. Independent of workspace search and commit generation. Download this model before using review replies.", "Local Inference", "model"),
    Setting("ponyReviewVerify", "sweetiebot.pony-review-verify", "Verify findings independently", "Use a separate GPT session to challenge every candidate finding and require exact source quotations.", "Codex Pony Review"),
    Setting("ponyReviewCouncil", "sweetiebot.pony-review-council", "Independent review council", "Use a second separate GPT reviewer for security and reliability. Both reviewers use the same configured GPT destination.", "Codex Pony Review"),
    Setting("ponyReviewRemoteChecks", "sweetiebot.pony-review-remote-checks", "Include GitHub CI context", "Read bounded check and status metadata for the exact PR head using the verified Codex Pony App.", "Codex Pony Review"),
    Setting("ponyReviewLinkedContext", "sweetiebot.pony-review-linked-context", "Include linked PR context", "Read the PR description and bounded same-repository issue references through the verified App.", "Codex Pony Review"),
    Setting("ponyReviewFeedback", "sweetiebot.pony-review-feedback", "Include authorized review feedback", "Read bounded historical review reactions from authorized human collaborators through the verified App.", "Codex Pony Review"),
    Setting("ponyReviewMaxTurns", "sweetiebot.pony-review-max-turns", "Maximum review turns", "Maximum logical GPT turns per review, including council and verification (1–5000).", "Codex Pony Review", "integer", minimum=1, maximum=5000),
    Setting("ponyReviewDeadlineMinutes", "sweetiebot.pony-review-deadline-minutes", "Review time limit (minutes)", "Aggregate engine deadline (1–720 minutes); each browser turn remains separately bounded.", "Codex Pony Review", "integer", minimum=1, maximum=720),
    Setting("ponyReviewPublication", "sweetiebot.pony-review-publication", "Review publication", "Preview only disables GitHub publication; Confirm requires an explicit click and confirmation.", "Codex Pony Review", "select", ("confirm", "preview")),
    Setting("aiReviewAccount", "sweetiebot.ai-review-account", "Dedicated GitHub account", "GitHub username for AI review replies and upstream PRs when Kefania lacks App access. Leave blank to disable this identity.", "AI GitHub Account", "optional_text"),
    Setting("kefaniaAutoShareCodexChat", "sweetiebot.kefania-auto-share-codex-chat", "Publicly share Codex chat when launching Kefania", "OFF by default. Clicking Kefania publishes a public snapshot of the currently open Codex chat, including your prompts and AI replies. Anyone with the link may read it, and the link goes into the PR Source details. Sweetiebot cannot unpublish or revoke a shared chat; treat sharing as permanent. Even when sharing is off, captured chat text is still sent to Kefania in your ChatGPT account as context for drafting the PR.", "Kefania"),
    Setting("kefaniaUseThemeColors", "sweetiebot.kefania-use-theme-colors", "Use VS Code theme colors", "Use the current theme for Kefania buttons, close icons, image controls, and page colors.", "Kefania"),
    Setting("kefaniaCloseAfterMerge", "sweetiebot.kefania-close-after-merge", "Close Kefania after squash and merge", "Close the Kefania confirmation window after GitHub confirms a successful squash and merge.", "Kefania"),
    Setting("kefaniaShowCloseButton", "sweetiebot.kefania-show-close-button", "Show Kefania X button", "Show the close-window X after publishing a PR in Kefania.", "Kefania"),
    Setting("kefaniaCloseButtonPosition", "sweetiebot.kefania-close-button-position", "Kefania X button", "Hide the close-window X or place it on the left, middle (above the pony card), or right after publishing a PR.", "Kefania", "select", ("hidden", "left", "middle", "right")),
    Setting("autoPublishPullRequests", "sweetiebot.auto-publish-pull-requests", "Automatically publish PR drafts", "Publish a completed Kefania PR draft automatically, without clicking the confirmation button. Pony research runs independently.", "Pull requests"),
    Setting("ludicrousMode", "sweetiebot.ludicrous-mode", "Ludicrous mode", "Skip confirmation when you click Squash and merge in Kefania or move a trial workspace to Trash. Skip automatic draft spellcheck for unedited Copilot-generated commit subjects; optional professional emoji still apply.", "Pull requests"),
    Setting("mcpPrServer", "sweetiebot.mcp-pr-server", "Pull-request MCP server", "VS Code MCP server checked before New PR opens. Connect the same server separately in ChatGPT; local servers can use Secure MCP Tunnel.", "Pull requests", "text"),
    Setting("mcpPrTool", "sweetiebot.mcp-pr-tool", "Pull-request MCP tool", "Configured MCP tool name for pull-request integrations.", "Pull requests", "text"),
    Setting("codexUsageResetCountdown", "sweetiebot.codex-usage-reset-countdown", "Relative Codex reset times", "Convert Codex's absolute reset dates and times into live relative countdowns in usage-limit banners (for example, 'resets October 24 at 3 PM' becomes 'resets in 1d 4h').", "Codex"),
    Setting("codexContinueAtReset", "sweetiebot.codex-continue-at-reset", "Resume work after Codex rate limits reset", "Automatically continue an unfinished Codex conversation after a confirmed usage-limit reset. Only acts in the original chat when no draft or queued message is present. Off by default; apply app repair and reload after changing.", "Codex"),
    Setting("codexRateLimitSticker", "sweetiebot.codex-rate-limit-sticker", "Rate-limit sticker", "Show a compact rate-limit image card; customize the image below or keep the bundled Twilight artwork. Independent of the countdown and reset-time settings.", "Codex"),
    Setting("codexHideUsageResetTimes", "sweetiebot.codex-hide-usage-reset-times", "Hide Codex reset times", "Hide reset dates and times in Codex usage menus, dialogs, limit banners, transcript messages, and tooltips, even when the countdown is disabled.", "Codex"),
    Setting("codexUsagePieIndicator", "sweetiebot.codex-usage-pie-indicator", "Five-hour pie and weekly usage bar", "Replace the composer’s + icon with the five-hour remaining-usage pie while retaining the attachment menu. Show the weekly remaining allowance as a thin bar along the bottom of the input.", "Codex"),
    Setting("codexCloudTasks", "sweetiebot.codex-cloud-tasks", "Enable cloud tasks", "Allow Codex’s cloud execution selector. Off by default: tasks stay local and the composer usage indicator opens usage limits directly. Apply through app repair, then reload the intended window.", "Codex"),
    Setting("codexResetTimePieIndicator", "sweetiebot.codex-reset-time-pie-indicator", "Reset countdown pie indicators", "Show a time-remaining pie beside each five-hour and weekly Codex usage-menu reset countdown. Pies empty as the reset approaches; hiding reset times overrides this setting. Off by default.", "Codex"),
    Setting("codexHidePromotions", "sweetiebot.codex-hide-promotions", "Hide Codex promotions", "Hide promotional panels in Codex.", "Codex"),
    Setting("codexShortModelLabels", "sweetiebot.codex-short-model-labels", "Short model labels", "Shorten the active model display: remove GPT, use Med for Medium, Low for Light, and Uber for Extra high.", "Codex"),
    Setting("codexComposerLayout", "sweetiebot.codex-composer-layout", "Composer layout", "Reorder and hide Codex composer controls with a fallback menu.", "Codex", "codex_layout"),
    Setting("codexFlatComposer", "sweetiebot.codex-flat-composer", "Flat prompt box", "Use a compact prompt surface with subtle corners, no shadow, and a theme-colored focus border.", "Codex"),
    Setting("codexHideAccessLabel", "sweetiebot.codex-hide-access-label", "Hide access label", "Show only the icon for the Codex access control, hiding labels such as Full access.", "Codex"),
    Setting("codexShowQueuedDelete", "sweetiebot.codex-show-queued-delete", "Show queued-message Delete button", "Show the trash button beside queued Codex messages. Turn off to hide it; inline editing and Steer remain available. Apply through app repair, then reload the Codex view.", "Codex"),
    Setting("codexShowQueuePause", "sweetiebot.codex-show-queue-pause", "Show Pause queue button", "Show Pause queue / Resume queue above queued Codex messages. Pauses automatic queued sends while allowing the current response to finish. Apply through app repair, then reload the Codex view.", "Codex"),
    Setting("codexInlineQueuedEditing", "sweetiebot.codex-inline-queued-editing", "Edit queued messages inline", "Click queued message text to edit it in place. Automatic turns wait until you save, cancel, or leave the editor.", "Codex"),
    Setting("codexInlineLocation", "sweetiebot.codex-inline-location", "Computer and usage beside access", "Move the native computer and usage control beside the access icon.", "Codex"),
    Setting("codexClipboardSubmit", "sweetiebot.codex-clipboard-submit", "Clipboard Send / Queue button", "Send clipboard text when idle and no messages are waiting; otherwise join the native FIFO queue without interrupting the current task.", "Codex"),
    Setting("codexInterruptOnSendClick", "sweetiebot.codex-interrupt-on-send-click", "Click Send to interrupt Codex", "When on, clicking the normal Send button (also labeled Queue or Steer while working) interrupts the current response and sends your typed message. Enter keeps native queue behavior. Turn off to queue with the button too. The clipboard button keeps its own behavior.", "Codex"),
    Setting("codexSendWing", "sweetiebot.codex-send-wing", "Pegasus wing Send/Stop icons", "Replace the native Send arrow with a white-outline wing and the Stop square with a mirrored wing. Follows theme and Send icon color settings; Queue stays native.", "Codex"),
    Setting("codexSendBackground", "sweetiebot.codex-send-background", "Send button background", "Hex color for the Codex send button. Leave blank to use the theme.", "Codex", "color"),
    Setting("codexNewChatDotColor", "sweetiebot.codex-new-chat-dot-color", "New Chat notification dot", "Hex color for the unread dot on the Codex New Chat icon. Leave blank to follow the Send button background, or the theme if that is unset.", "Codex", "color"),
    Setting("codexSendForeground", "sweetiebot.codex-send-foreground", "Send button icon", "Hex color for the Codex send icon or pegasus-wing outline. Leave blank to use the theme.", "Codex", "color"),
    Setting("codexComposerLabelColor", "sweetiebot.codex-composer-label-color", "Composer control color", "Hex color for Full access, Work locally, and the + add-context control. Leave blank to use the theme.", "Codex", "color"),
    Setting("codexDropAccent", "sweetiebot.codex-drop-accent", "Image drop accent", "Hex color for the drop highlight, border, and attachment prompt. Leave blank to use the theme.", "Codex", "color"),
    Setting("codexAlwaysIdeContext", "sweetiebot.codex-always-ide-context", "Always include IDE context", "Keep the native Codex IDE context preference enabled, including editor selections and open files. Turn this off and rebuild to restore manual control.", "Codex"),
    Setting("codexHideDictation", "sweetiebot.codex-hide-dictation", "Hide dictation button", "Hide the microphone dictation control in Codex chat.", "Codex"),
    Setting("codexHideChatTimestamps", "sweetiebot.codex-hide-chat-timestamps", "Hide chat timestamps", "Hide standalone date/time separators inside Codex conversations.", "Codex"),
    Setting("codexShowCannon", "sweetiebot.codex-show-cannon", "Show cannon", "Replace active and completed work-duration labels with the Flawless cannon and one dot per elapsed minute. Native activity controls remain available.", "Codex"),
    Setting("codexNewChatPlaceholder", "sweetiebot.codex-new-chat-placeholder", "New chat input text", "Replace ‘Do anything’ in a new Codex chat. Leave blank to use the original text. Apply through app repair, then reload VS Code.", "Codex", "optional_text"),
    Setting("codexFollowUpPlaceholder", "sweetiebot.codex-follow-up-placeholder", "Follow-up input text", "Replace ‘Ask for follow-up changes’ in a local Codex chat. Leave blank to use the original text. Apply through app repair, then reload VS Code.", "Codex", "optional_text"),
)


def fetch_ollama_models() -> tuple[list[str], str]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoOllamaRedirect())
    try:
        with request_slot(source="settings", operation="/api/tags"), opener.open(f"{OLLAMA_URL}/api/tags", timeout=2) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except Exception:
        return [], "Ollama was not detected at 127.0.0.1:11434. You can still enter model tags manually."

    models = set()
    for item in payload.get("models", []):
        for key in ("name", "model"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                models.add(value.strip())
    names = sorted(models)
    if names:
        return names, f"Detected {len(names)} local Ollama model{'s' if len(names) != 1 else ''}."
    return [], "Ollama is running locally, but it reported no installed models."


def model_tag(value: str) -> str:
    value = value.strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}", value):
        raise ValueError("Enter a valid Ollama model tag.")
    return value


@contextmanager
def ollama_request(endpoint: str, payload: dict, timeout: int = 30):
    request = urllib.request.Request(
        OLLAMA_URL + endpoint, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    priority = "background" if endpoint == "/api/pull" else "interactive"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoOllamaRedirect())
    with request_slot(priority, source="settings", operation=endpoint), opener.open(request, timeout=timeout) as response:
        yield response


def validate_models(settings: dict) -> None:
    models, status = fetch_ollama_models()
    installed = {name if ":" in name.rsplit("/", 1)[-1] else name + ":latest" for name in models}
    required = ["workspaceSearchEmbeddingModel"]
    if settings.get("workspaceSearchAskOllama") and settings.get("workspaceSearchChatModel"):
        required.append("workspaceSearchChatModel")
    if settings.get("aiCommit") and (sys.platform == "win32" or settings.get("aiBackend", "ollama") == "ollama"):
        required.extend(["aiCommitModel", "aiCommitLowMemoryModel"])
    if settings.get("spellcheckManualCommit"):
        required.append("spellcheckModel")
    labels = {setting.name: setting.label for setting in SETTINGS}
    for key in required:
        name = model_tag(str(settings[key]))
        normalized = name if ":" in name.rsplit("/", 1)[-1] else name + ":latest"
        if normalized not in installed:
            raise ValueError(f"{labels[key]} ({name}) is not installed. Use its Download button before saving. {status}")
    name = str(settings["workspaceSearchEmbeddingModel"])
    try:
        with ollama_request("/api/show", {"model": name}) as response:
            info = json.loads(response.read())
    except Exception as error:
        raise ValueError(f"Could not check the search embedding model: {error}") from error
    if "embedding" not in info.get("capabilities", []):
        raise ValueError(f"{name} does not support embeddings. Choose an embedding model such as qwen3-embedding:0.6b.")


def valid_prewarm_model(name):
    return (isinstance(name, str) and len(name) <= 256
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]*:[A-Za-z0-9][A-Za-z0-9._-]*", name)
            is not None)


def parse_prewarm_models(value):
    """Validate the ordered, explicit startup allowlist without contacting Ollama."""
    names = [line.strip() for line in value.split("\n") if line.strip()]
    if any(not valid_prewarm_model(name) for name in names):
        raise ValueError("Startup prewarming requires exact model tags (name:tag), one per line.")
    names = list(dict.fromkeys(names))
    if len(names) > 3:
        raise ValueError("Startup prewarming supports at most three distinct model tags.")
    return names


def parse_submission(values: dict[str, list[str]]) -> dict[str, bool | str]:
    parsed: dict[str, bool | str] = {}

    imports = parse_imported_packs(values.get("branchNameImports", ["[]"])[0])
    catalog = merge_catalog(load_catalog(), imports)
    known_ids = {str(pack["id"]) for pack in catalog["packs"]}
    rendered_ids = set(values.get("branchNameKnownPack", []))
    enabled_ids = set(values.get("branchNamePack", []))
    unknown_enabled = enabled_ids - known_ids
    if unknown_enabled:
        raise ValueError(f"Unknown branch-name pack: {sorted(unknown_enabled)[0]}")

    disabled = sorted((rendered_ids - enabled_ids) & known_ids)
    parsed["branchNameDisabledPacks"] = ",".join(disabled)
    parsed["branchCustomNames"] = ",".join(
        parse_name_list(values.get("branchCustomNames", [""])[0])
    )
    parsed["branchNameImports"] = json.dumps(imports, separators=(",", ":"))

    for setting in SETTINGS:
        if setting.name == "kefaniaShowCloseButton":
            # The position dropdown supplies this legacy runtime preference.
            continue
        if setting.kind in {"packs", "names", "imports"}:
            continue
        if setting.kind == "codex_layout":
            parsed[setting.name] = serialize_codex_layout(values.get(setting.name, [""])[0])
            continue
        if setting.kind == "message_bar":
            parsed[setting.name] = serialize_message_bar_layout(
                values.get(setting.name, [""])[0]
            )
            continue
        if setting.kind == "push_checkbox":
            parsed[setting.name] = "push" if values.get(setting.name, ["none"])[0] == "push" else "none"
            continue
        if setting.kind == "bool":
            parsed[setting.name] = setting.name in values
            continue

        raw_value = values.get(setting.name, [""])[0]
        if setting.kind == "sensitive_policies":
            if setting.name not in values:
                raw_value = read_git_string(POLICY_KEY, "{}")
            parsed[setting.name] = json.dumps(parse_policies(raw_value), separators=(",", ":"), sort_keys=True)
            continue
        if setting.kind in {"color", "color_picker"}:
            parsed[setting.name] = validate_color(raw_value)
            continue
        if setting.kind == "prewarm_models":
            parsed[setting.name] = "\n".join(parse_prewarm_models(raw_value))
            continue
        if setting.kind == "textarea":
            if "\x00" in raw_value:
                raise ValueError(f"{setting.label} contains an invalid null byte.")
            limit = 5000 if setting.name == "draftSpellcheckVocabulary" else (
                2000 if setting.name == "draftSpellcheckGuidance" else None
            )
            if limit is not None and len(raw_value) > limit:
                raise ValueError(f"{setting.label} must be at most {limit} characters.")
            if setting.name == "draftSpellcheckVocabulary" and len(raw_value.splitlines()) > 100:
                raise ValueError("Protected vocabulary supports at most 100 lines.")
            parsed[setting.name] = raw_value.strip()
            continue

        value = raw_value.strip()
        if setting.name == "aiReviewAccount" and value and not GITHUB_LOGIN.fullmatch(value):
            raise ValueError("Enter a valid GitHub username, not a token or email address.")
        if setting.kind == "chatgpt_project_url":
            if value:
                url = urllib.parse.urlsplit(value)
                if (url.scheme != "https" or url.netloc != "chatgpt.com" or
                        url.query or url.fragment or
                        not re.fullmatch(r"/g/g-p-[A-Za-z0-9-]+/project/?", url.path)):
                    raise ValueError(f"{setting.label} must be a ChatGPT project link like https://chatgpt.com/g/g-p-.../project.")
                value = f"https://chatgpt.com{url.path.rstrip('/')}"
            parsed[setting.name] = value
            continue
        if setting.kind == "browser_url":
            value = value or "https://chatgpt.com/"
            if any(char in value for char in ("\x00", "\n", "\r")) or not urllib.parse.urlparse(value).scheme:
                raise ValueError(f"{setting.label} must be a complete URL, such as https://chatgpt.com/.")
            parsed[setting.name] = value
            continue
        if setting.kind == "sensitive_model":
            if value:
                local_model_tag(value)
            parsed[setting.name] = value
            continue
        if setting.kind == "optional_model":
            if "\x00" in value or "\n" in value or "\r" in value:
                raise ValueError(f"{setting.label} must fit on one line.")
            parsed[setting.name] = value
            continue
        if setting.kind == "select":
            if value not in setting.choices:
                raise ValueError(f"Choose a valid {setting.label.lower()}.")
            if setting.name == "kefaniaCloseButtonPosition":
                parsed["kefaniaShowCloseButton"] = value != "hidden"
                parsed[setting.name] = "left" if value == "hidden" else value
                continue
            parsed[setting.name] = value
            continue
        if setting.kind == "coauthor_name":
            if not value or len(value) > 100 or any(
                ord(char) < 32 or ord(char) == 127 or char in "<>\u2028\u2029"
                for char in value
            ):
                raise ValueError("Commit co-author name must be a single line (1–100 characters) without angle brackets.")
            parsed[setting.name] = value
            continue
        if setting.kind == "coauthor_email":
            if len(value) > 254 or not re.fullmatch(r"[^\s<>@]+@[^\s<>@]+", value):
                raise ValueError("Commit co-author email must be a single valid name@domain address.")
            parsed[setting.name] = value
            continue
        if setting.kind == "placeholder_prefix":
            if not re.fullmatch(PLACEHOLDER_PREFIX_PATTERN, value):
                raise ValueError("Provisional commit prefix must be 2–16 ASCII characters, start with a letter, and end with an underscore; use only letters, digits, hyphens, and underscores.")
            parsed[setting.name] = value
            continue
        if setting.kind == "optional_text":
            if "\x00" in value or "\n" in value or "\r" in value:
                raise ValueError(f"{setting.label} must fit on one line.")
            if setting.name == "customWorkbenchCssPath":
                resolve_workbench_css_path(value)
            parsed[setting.name] = value
            continue
        if not value:
            raise ValueError(f"{setting.label} cannot be empty.")
        if "\x00" in value or "\n" in value or "\r" in value:
            raise ValueError(f"{setting.label} must fit on one line.")
        if setting.kind in {"number", "integer"}:
            try:
                number = float(value)
                if not math.isfinite(number) or number <= 0:
                    raise ValueError
            except ValueError as error:
                raise ValueError(f"{setting.label} must be greater than zero.") from error
            if setting.kind == "integer" and not number.is_integer():
                raise ValueError(f"{setting.label} must be a whole number.")
            if ((setting.minimum is not None and number < setting.minimum)
                    or (setting.maximum is not None and number > setting.maximum)):
                raise ValueError(f"{setting.label} must be between {setting.minimum} and {setting.maximum}.")
            if setting.name == "aiSystemMemoryReserveMiB":
                value = str(int(number))
        parsed[setting.name] = value
    layout = parse_message_bar_layout(parsed["messageBarLayout"])
    active = set(layout["before"] + layout["after"])
    for name, item in MESSAGE_BAR_VISIBILITY_SETTINGS.items():
        parsed[name] = item in active
    if not parsed["commitAndPush"]:
        parsed["postCommitAction"] = "none"
    # The branch machinery also supplies Sync and Home when the picker is hidden.
    parsed["branchPicker"] = bool(active & {"branch", "sync", "home"})
    return parsed


def github_cli_environment() -> dict[str, str]:
    env = dict(os.environ)
    for key in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN",
                "GITHUB_ENTERPRISE_TOKEN", "GH_HOST", "GH_DEBUG", "DEBUG"):
        env.pop(key, None)
    env["GH_PROMPT_DISABLED"] = "1"
    env["GH_NO_UPDATE_NOTIFIER"] = "1"
    env["PATH"] = os.pathsep.join(filter(None, (env.get("PATH"), "/opt/homebrew/bin", "/usr/local/bin")))
    return env


def check_ai_reviewer(account: str) -> dict:
    """Verify the explicitly selected GitHub CLI login without switching accounts."""
    if not GITHUB_LOGIN.fullmatch(account):
        raise ValueError("Enter a valid GitHub username first.")
    env = github_cli_environment()
    options = dict(capture_output=True, text=True, timeout=15, check=True)
    try:
        token = subprocess.run(["gh", "auth", "token", "--hostname", "github.com", "--user", account],
                               env=env, **options, **background_process_options()).stdout.strip()
        if not token or any(char.isspace() for char in token):
            raise RuntimeError("GitHub CLI returned no usable credential.")
        verified_env = dict(env, GH_TOKEN=token, GH_HOST="github.com")
        login = subprocess.run(["gh", "api", "user", "--hostname", "github.com", "--jq", ".login"],
                               env=verified_env, **options, **background_process_options()).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("Could not verify this account. Use Set up account to sign in with GitHub CLI.") from None
    if login.lower() != account.lower():
        raise RuntimeError("GitHub authenticated a different account.")
    return {"login": login}


def setup_ai_reviewer(account: str, report: Callable[[dict], None]) -> dict:
    if not GITHUB_LOGIN.fullmatch(account):
        raise ValueError("Enter a valid GitHub username first.")
    env = github_cli_environment()
    gh = shutil.which("gh", path=env["PATH"])
    if not gh:
        raise RuntimeError("Install GitHub CLI, then click Set up account again.")
    try:
        return check_ai_reviewer(account)
    except RuntimeError:
        pass

    # gh makes the newly authorized account active by default.
    active_command = [gh, "auth", "status", "--active", "--hostname", "github.com",
                      "--json", "hosts", "--jq", '.hosts["github.com"][0].login // empty']
    current = subprocess.run(active_command, env=env, capture_output=True, text=True, timeout=15, **background_process_options()).stdout.strip()
    with subprocess.Popen([gh, "auth", "login", "--hostname", "github.com", "--web", "--clipboard"],
                          env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, text=True) as process:
        timer = threading.Timer(900, process.kill)
        timer.start()
        try:
            code_shown = False
            for line in process.stdout:
                match = re.search(r"\bone-time code\b.*?\b([A-Z0-9]{4}-[A-Z0-9]{4})\b", line, re.IGNORECASE)
                if match and not code_shown:
                    code_shown = True
                    report({"code": match.group(1)})
                    try:
                        webbrowser.open(GITHUB_DEVICE_URL)
                    except (OSError, webbrowser.Error):
                        pass  # The settings page also shows the authorization link.
            if process.wait() != 0:
                raise RuntimeError("GitHub sign-in ended before authorization completed. Try setup again.")
        finally:
            timer.cancel()
            if process.poll() is None:
                process.kill()

    active = subprocess.run(active_command, env=env, capture_output=True, text=True, timeout=15, **background_process_options()).stdout.strip()
    if GITHUB_LOGIN.fullmatch(current) and current.lower() != active.lower():
        restored = subprocess.run([gh, "auth", "switch", "--hostname", "github.com", "--user", current],
                                  env=env, capture_output=True, timeout=15, **background_process_options())
        if restored.returncode != 0:
            raise RuntimeError(f"GitHub CLI could not restore {current} as the active account.")
    try:
        return check_ai_reviewer(account)
    except RuntimeError:
        raise RuntimeError(f"GitHub CLI could not verify {account}. Try setup again and authorize that account on GitHub.") from None


def save_settings(settings: dict[str, bool | str]) -> None:
    git = shutil.which("git")
    if not git:
        raise RuntimeError("Git was not found on PATH.")
    migrate_legacy_git_settings()

    previous: dict[str, str | None] = {}
    for setting in SETTINGS:
        result = subprocess.run(
            [git, "config", "--global", "--get", setting.git_key],
            capture_output=True,
            text=True,
            cwd=Path.home(),
            **background_process_options(),
        )
        if result.returncode not in (0, 1):
            raise RuntimeError(result.stderr.strip() or f"Unable to read {setting.git_key}")
        previous[setting.git_key] = result.stdout.rstrip("\n") if result.returncode == 0 else None

    written: list[Setting] = []
    try:
        for setting in SETTINGS:
            value = settings[setting.name]
            serialized = "true" if value is True else "false" if value is False else str(value)
            result = subprocess.run(
                [git, "config", "--global", "--replace-all", setting.git_key, serialized],
                capture_output=True,
                text=True,
                cwd=Path.home(),
                **background_process_options(),
            )
            if result.returncode != 0:
                raise RuntimeError(result.stderr.strip() or f"Unable to write {setting.git_key}")
            written.append(setting)
    except Exception:
        for setting in reversed(written):
            old_value = previous[setting.git_key]
            args = [git, "config", "--global"]
            if old_value is None:
                args += ["--unset-all", setting.git_key]
            else:
                args += ["--replace-all", setting.git_key, old_value]
            subprocess.run(args, capture_output=True, text=True, cwd=Path.home(), **background_process_options())
        raise


def _pack_controls(current: dict[str, object]) -> str:
    disabled = set(parse_pack_id_list(current.get("branchNameDisabledPacks", "")))
    raw_imports = current.get("branchNameImports", "[]")
    try:
        imports = parse_imported_packs(raw_imports)
        catalog = merge_catalog(load_catalog(), imports)
    except ValueError:
        catalog = load_catalog()

    hidden_inputs = []
    tabs = []
    panels = []
    for index, pack in enumerate(catalog["packs"]):
        pack_id = str(pack["id"])
        label = str(pack["label"])
        description = str(pack.get("description", "")).strip()
        names = [str(name) for name in pack["names"]]
        count = len(names)
        checked = "" if pack_id in disabled else " checked"
        escaped_id = html.escape(pack_id, quote=True)
        selected = "true" if index == 0 else "false"
        tab_index = "0" if index == 0 else "-1"
        hidden = "" if index == 0 else " hidden"
        description_html = html.escape(description or "No description provided.")
        names_html = "".join(
            f'<code class="pack-name">{html.escape(name)}</code>'
            for name in names
        )
        hidden_inputs.append(
            f'<input type="hidden" name="branchNameKnownPack" value="{escaped_id}">'
        )
        tabs.append(
            f'<button type="button" class="pack-tab" role="tab" '
            f'id="pack-tab-{escaped_id}" data-pack-id="{escaped_id}" '
            f'aria-controls="pack-panel-{escaped_id}" aria-selected="{selected}" '
            f'tabindex="{tab_index}"><strong>{html.escape(label)}</strong>'
            f'<small>{count}</small></button>'
        )
        panels.append(
            f'<section class="pack-panel" role="tabpanel" id="pack-panel-{escaped_id}" '
            f'data-pack-id="{escaped_id}" aria-labelledby="pack-tab-{escaped_id}"{hidden}>'
            '<div class="pack-panel-head"><span>'
            f'<strong>{html.escape(label)}</strong><small>{description_html}</small></span>'
            '<label class="pack-enable">'
            f'<input type="checkbox" name="branchNamePack" value="{escaped_id}"{checked}>'
            '<span>Use this bundle</span></label></div>'
            f'<div class="pack-name-heading"><span>{count} name{"s" if count != 1 else ""}</span>'
            '<small>These are the branch names this bundle can generate.</small></div>'
            f'<div class="pack-names">{names_html}</div></section>'
        )
    return (
        '<fieldset class="pack-picker"><legend>Name bundles</legend>'
        '<p>Browse each bundle before deciding whether it belongs in the random branch-name pool.</p>'
        '<div class="pack-toolbar"><input type="search" id="pack-search" '
        'aria-label="Find name bundles or names" placeholder="Find a bundle or name…">'
        '<output id="pack-count" aria-live="polite"></output></div>'
        + "".join(hidden_inputs)
        + '<div class="pack-tabs" role="tablist" aria-label="Branch name bundles">'
        + "".join(tabs) + '</div>'
        + '<div class="pack-panels">' + "".join(panels) + '</div>'
        + '<p id="pack-empty" hidden>No bundles or names match that search.</p></fieldset>'
    )


def _setting_control(setting: Setting, current: object) -> str:
    if setting.name == "kefaniaShowCloseButton":
        return ""
    if setting.name in MESSAGE_BAR_VISIBILITY_SETTINGS or setting.name == "inlineSuggestions":
        disabled = "" if current is True else " disabled"
        return f'<input type="hidden" name="{html.escape(setting.name, quote=True)}" value="true"{disabled}>'
    if setting.name in {"messagePlaceholder", "postCommitAction", "postCommitSpellcheck", "codexContinueAtReset", "commitButtonLabel", "commitAndSendButtonLabel", "windowHeading"}:
        return ""
    if setting.kind == "codex_layout":
        return ""
    if setting.kind == "message_bar":
        return render_message_bar_control(current)

    label = html.escape(setting.label)
    description = html.escape(setting.description)
    name = html.escape(setting.name, quote=True)
    if setting.kind == "bool":
        checked = " checked" if current is True else ""
        return (
            '<label class="setting toggle-row">'
            f'<span><strong>{label}</strong><small>{description}</small></span>'
            f'<input type="checkbox" name="{name}" value="true"{checked}>'
            '<span class="toggle" aria-hidden="true"></span></label>'
        )

    if setting.kind == "packs":
        return ""

    if setting.kind == "names":
        value = "\n".join(parse_name_list(current))
        return (
            '<label class="setting textarea-row">'
            f'<span><strong>{label}</strong><small>{description}</small></span>'
            f'<textarea name="{name}" rows="6" spellcheck="false" '
            f'placeholder="rainy-day&#10;my-oc">{html.escape(value)}</textarea></label>'
        )

    if setting.kind == "prewarm_models":
        return (
            '<label class="setting textarea-row">'
            f'<span><strong>{label}</strong><small>{description}</small></span>'
            f'<textarea name="{name}" rows="3" spellcheck="false" '
            f'placeholder="qwen2.5-coder:7b">{html.escape(str(current or ""))}</textarea></label>'
        )

    if setting.kind == "textarea":
        return (
            '<label class="setting textarea-row">'
            f'<span><strong>{label}</strong><small>{description}</small></span>'
            f'<textarea name="{name}" rows="8" spellcheck="true">{html.escape(str(current or ""))}</textarea></label>'
        )

    if setting.kind == "imports":
        raw = str(current or "[]")
        try:
            value = json.dumps(parse_imported_packs(raw), indent=2)
        except ValueError:
            value = raw
        return (
            '<label class="setting textarea-row">'
            f'<span><strong>{label}</strong><small>{description} '
            'Example: [{"id":"friends","label":"Friends","names":["name-one","name-two"]}]'
            '</small></span>'
            f'<textarea name="{name}" rows="8" spellcheck="false">{html.escape(value)}</textarea></label>'
        )

    value = html.escape(str(current), quote=True)
    if setting.kind == "select":
        backend_labels = {"ollama": "Ollama only", "coreml": "Core ML only",
                          "coreml,ollama": "Core ML → Ollama", "ollama,coreml": "Ollama → Core ML"}
        date_labels = {"preserve": "Keep original formatting", "month-first": "May 6, 2026",
                       "day-first": "6 May 2026", "iso": "2026-05-06",
                       "us-numeric": "05/06/2026 (MM/DD/YYYY)",
                       "day-numeric": "06/05/2026 (DD/MM/YYYY)"}
        display_labels = (backend_labels if setting.name == "aiBackend"
                          else date_labels if setting.name == "spellcheckDateFormat"
                          else {"default": "Default (caller priority)"} if setting.name.startswith("inferencePriority") else {})
        options = "".join(
            f'<option value="{html.escape(choice, quote=True)}"'
            + (' selected' if choice == str(current) else '')
            + f'>{html.escape(display_labels.get(choice, choice.capitalize() if choice else "None"))}</option>'
            for choice in setting.choices
        )
        return (
            '<label class="setting field-row">'
            f'<span><strong>{label}</strong><small>{description}</small></span>'
            f'<select name="{name}">{options}</select></label>'
        )
    if setting.kind == "color_picker":
        return (
            '<div class="setting field-row">'
            f'<span><label for="{name}"><strong>{label}</strong></label><small>{description}</small></span>'
            '<div class="color-picker">'
            f'<input id="{name}" type="text" name="{name}" value="{value}" placeholder="Use VS Code theme" '
            'autocomplete="off" spellcheck="false">'
            f'<input id="{name}-picker" type="color" aria-label="Pick {label.lower()}">'
            f'<button id="{name}-reset" type="button">Use theme</button></div></div>'
        )
    attrs = ' type="text"'
    if setting.kind in {"number", "integer"}:
        minimum = setting.minimum if setting.minimum is not None else 0.1
        maximum = f' max="{setting.maximum}"' if setting.maximum is not None else ''
        step = '1' if setting.kind == "integer" else '0.1'
        attrs = f' type="number" min="{minimum}"{maximum} step="{step}" inputmode="decimal"'
    list_attr = ' list="ollama-models"' if setting.kind in {"model", "optional_model"} else ""
    if setting.kind == "color":
        required = ' placeholder="#43AF49"'
    elif setting.kind == "optional_text":
        required = (' placeholder="VS Code default"'
                    if setting.name in {"windowHeading", "windowName"} else "")
    elif setting.kind == "chatgpt_project_url":
        required = ' placeholder="https://chatgpt.com/g/g-p-.../project"'
    elif setting.kind == "browser_url":
        required = ' placeholder="https://chatgpt.com/"'
    elif setting.kind == "sensitive_model":
        placeholder = ('OCR and metadata only' if setting.name == 'sensitiveScanVisionModel'
                       else 'Optional local text model')
        required = f' placeholder="{placeholder}"'
    elif setting.kind == "optional_model":
        required = ' placeholder="Choose a chat model"'
    else:
        required = " required"
    if setting.kind in {"model", "optional_model", "sensitive_model"}:
        download = ('' if setting.kind == "sensitive_model" else
                    f'<button type="button" class="download-model" data-model="{name}">Download</button>')
        return (
            '<div class="setting field-row model-row">'
            f'<span><label for="{name}"><strong>{label}</strong></label><small>{description}</small>'
            f'<small class="model-status" data-model="{name}" role="status"></small></span>'
            f'<div class="model-picker" data-model-picker="{name}">'
            f'<input id="{name}"{attrs} name="{name}" value="{value}"{required} autocomplete="off" '
            f'role="combobox" aria-autocomplete="list" aria-expanded="false" '
            f'aria-controls="{name}-options">'
            f'<button type="button" class="model-picker-toggle" data-model="{name}" '
            f'aria-label="Choose {label}" aria-expanded="false">▾</button>'
            f'<div id="{name}-options" class="model-options" role="listbox" hidden></div></div>'
            f'{download}</div>'
        )
    input_class = ' class="compact-number"' if setting.name == "aiLowMemoryGiB" else ""
    budget_output = ('<small><output id="commit-generation-budget" aria-live="polite"></output></small>'
                     if setting.name == 'aiCommitAttempts' else '')
    return (
        '<label class="setting field-row">'
        f'<span><strong>{label}</strong><small>{description}</small>{budget_output}</span>'
        f'<input{attrs}{input_class} name="{name}" value="{value}"{list_attr}{required}></label>'
    )



def _commit_instructions_control() -> str:
    instructions = html.escape(load_commit_instructions())
    instructions_path = html.escape(str(commit_instructions_path()), quote=True)
    return (
        '<label class="setting textarea-row"><span><strong>Sweetiebot commit instructions</strong>'
        f'<small>Edit the standalone local instruction file at <code>{instructions_path}</code>. '
        'Sweetiebot reads this file directly; it is not synchronized with ChatGPT or another agent.</small></span>'
        f'<textarea name="commitInstructions" rows="8" spellcheck="false">{instructions}</textarea></label>'
    )


def _local_setup_controls() -> str:
    status = signing_status()
    configured = str(status.get("configured") or "").upper()
    keys = list(status.get("keys") or [])
    options = []
    for key in keys:
        fingerprint = str(key.get("fingerprint") or "").upper()
        if not fingerprint:
            continue
        uid = str(key.get("uid") or "").strip()
        label = uid or fingerprint
        if uid:
            label += f" · {fingerprint[-16:]}"
        selected = " selected" if fingerprint == configured else ""
        options.append(
            f'<option value="{html.escape(fingerprint, quote=True)}"{selected}>'
            f'{html.escape(label)}</option>'
        )
    if not options:
        empty_label = (
            "No local OpenPGP signing keys found"
            if status.get("gpgAvailable")
            else "Cannot list OpenPGP keys: GnuPG unavailable"
        )
        options.append(f'<option value="">{empty_label}</option>')

    signing_format = str(status.get("format") or "openpgp")
    if not status.get("enabled"):
        configured_label = "Git commit signing is disabled."
        if configured:
            configured_label += f" A signing key is configured: {configured[-16:]}."
    elif configured:
        configured_label = f"Git commit signing is enabled with {configured[-16:]} ({signing_format})."
        if signing_format == "openpgp" and status.get("gpgAvailable") and not any(
            str(key.get("fingerprint") or "").upper().endswith(configured.removeprefix("0X").rstrip("!"))
            for key in keys
        ):
            configured_label += " The configured key was not found among local OpenPGP keys."
    else:
        configured_label = "Git commit signing is enabled, but no signing key is explicitly configured."
    if not status.get("gpgAvailable"):
        configured_label += " GnuPG is unavailable; local OpenPGP keys could not be checked."

    key_disabled = "" if keys else " disabled"
    generate_disabled = "" if status.get("gpgAvailable") else " disabled"
    return (
        '<div class="setting field-row"><span><strong>Git signing key</strong>'
        '<small>Private key material stays in your local OpenPGP key store and secure pinentry/key manager. '
        'Sweetiebot only reads public fingerprints and tells Git which local key to use.</small>'
        f'<small id="signing-key-status">{html.escape(configured_label)}</small></span>'
        '<div class="signing-actions">'
        f'<select id="signing-key" aria-label="Local OpenPGP signing key"{key_disabled}>{"".join(options)}</select>'
        f'<button type="button" id="use-signing-key"{key_disabled}>Use key</button>'
        f'<button type="button" id="generate-signing-key"{generate_disabled}>Create key</button>'
        '<button type="button" id="open-signing-key-manager">Open key manager</button>'
        '</div></div>'
    )

def _open_kefania_setup() -> dict[str, object]:
    """Start or reuse the local Kefania setup UI from authenticated Sweetiebot Settings."""
    directory = importaliases.script_directory(__file__)
    # The installed companion keeps codex beside configurator.py; the source
    # checkout keeps it under extension/ beside scripts/.
    launchers = [directory / "codex" / "kefania" / "setup.js",
                 directory.parent / "extension" / "codex" / "kefania" / "setup.js"]
    launcher = next((candidate for candidate in launchers if candidate.is_file()), None)
    if launcher is None:
        raise RuntimeError("Kefania setup launcher is missing. Rebuild Sweetiebot, then retry.")
    node = (shutil.which("node") or next(
        (path for path in ("/opt/homebrew/bin/node", "/usr/local/bin/node")
         if Path(path).is_file()), None
    ))
    if not node:
        raise RuntimeError("Node.js is unavailable. Install Node.js to open Kefania setup.")
    try:
        result = subprocess.run(
            [node, str(launcher)], capture_output=True, text=True, timeout=20,
            cwd=str(launcher.parent.parent.parent),
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError("Unable to launch Kefania's local setup service.") from error
    if result.returncode != 0:
        lines = (result.stderr or "").strip().splitlines()
        raise RuntimeError(lines[-1][:300] if lines else "Kefania setup could not start.")
    try:
        payload = json.loads(result.stdout)
        url = urllib.parse.urlsplit(payload["url"])
        if (url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port
                or url.path != "/" or url.query or url.fragment
                or url.username or url.password):
            raise ValueError("Invalid setup URL")
    except (KeyError, TypeError, ValueError) as error:
        raise RuntimeError("Kefania returned an invalid local setup URL.") from error
    return {"url": payload["url"], "reused": payload.get("reused") is True}


BUILD_REVISION_FILE = importaliases.script_directory(__file__) / "build-revision.json"


def read_build_revision() -> str:
    """Read the commit captured when this copy of Sweetiebot was installed."""
    try:
        payload = json.loads(BUILD_REVISION_FILE.read_text())
    except (OSError, ValueError, TypeError):
        return ""
    revision = payload.get("commit") if isinstance(payload, dict) else None
    return revision if isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", revision) else ""


def read_build_committed_at() -> int | None:
    try:
        payload = json.loads(BUILD_REVISION_FILE.read_text())
    except (OSError, ValueError, TypeError):
        return None
    timestamp = payload.get("committed_at") if isinstance(payload, dict) else None
    return timestamp if type(timestamp) is int and timestamp > 0 else None


SIDEBAR_CATEGORIES = (
    ("Source Control & Commits", ("Message bar", "Source control", "Commits", "Sensitive Content Protection")),
    ("Branches & Workspaces", ("Branch names",)),
    ("AI & Spellcheck", ("Local Inference", "AI", "GPT Web", "Spellchecker", "Search")),
    ("GitHub & Pull Requests", ("Pull requests", "Codex Pony Review", "Kefania", "AI GitHub Account", "Lindsey", "GitHub", "GitHub Apps")),
    ("Interface & Customization", ("Codex", "Window", "Browser")),
    ("System & Diagnostics", ("Initialization", "Diagnostics")),
)


def render_form(
    current: dict[str, object],
    models: list[str],
    ollama_status: str,
    token: str,
    action_label: str,
    error: str = "",
    *,
    finish_on_save: bool = True,
    server_instance: str = "",
    commit_hotkey: str | None = None,
    codex_commit_hotkey: str | None = None,
    build_revision: str | None = None,
    build_committed_at: int | None = None,
) -> str:
    current = dict(current)
    if current.get("kefaniaShowCloseButton") is False:
        current["kefaniaCloseButtonPosition"] = "hidden"
    sections = []
    tabs = []
    section_names = list(dict.fromkeys(setting.section for setting in SETTINGS))
    section_names.remove("GitHub")
    section_names.insert(section_names.index("Codex"), "GitHub")
    section_names.insert(section_names.index("GitHub") + 1, "GitHub Apps")
    section_names.append("Diagnostics")

    # Keep all existing pages and future sections reachable without changing settings.
    groups = []
    covered = set()
    for label, members in SIDEBAR_CATEGORIES:
        matches = [name for name in members if name in section_names]
        if matches:
            groups.append((label, matches))
            covered.update(matches)
    remaining = [name for name in section_names if name not in covered]
    if remaining:
        groups.append(("Other", remaining))
    section_names = [name for _, members in groups for name in members]
    group_starts = {members[0]: label for label, members in groups}
    group_ends = {members[-1] for _, members in groups}
    for index, section in enumerate(section_names):
        controls = "".join(
            _setting_control(setting, current.get(setting.name, ""))
            for setting in SETTINGS
            if setting.section == section and setting.kind != "sensitive_policies"
            and not (sys.platform == "win32" and (setting.name.startswith("aiCoreml") or setting.name == "aiBackend"))
        )
        if section == "Sensitive Content Protection":
            controls = render_policy_settings(current.get("sensitiveContentPolicies", "{}")) + (
                '<details class="settings-group"><summary>Inherited scan settings</summary><p>Choose fallback scan models in Local Inference.</p>' + controls + '</details>'
            )
        if section == "Local Inference":
            groups = (
                ("Shared service and memory", ("aiSystemMemoryReserveMiB",)),
                ("Inference priority preferences", ("inferencePriorityCommit", "inferencePrioritySearch", "inferencePriorityReview", "inferencePriorityPrivacy", "inferencePriorityInkwell", "inferencePrioritySettings")),
                ("Startup prewarming", ("prewarmModels",)),
                ("Commit title models", ("aiBackend", "aiCommitModel", "aiCommitLowMemoryModel", "aiLowMemoryGiB", "aiCoremlModel", "aiCoremlLowMemoryModel", "aiCoremlCommand",)),
                ("Spellcheck", ("spellcheckModel", "spellcheckThinkingEffort",)),
                ("Workspace Search", ("workspaceSearchEmbeddingModel", "workspaceSearchChatModel",)),
                ("PR review replies", ("aiReviewModel",)),
                ("Sensitive content scan defaults", ("sensitiveScanModel", "sensitiveScanVisionModel",)),
            )
            by_name = {setting.name: setting for setting in SETTINGS}
            controls = (
                '<p>Manage shared local inference and independent feature models here. '
                'Changing a model does not change other features or their saved preferences.</p>'
                '<p>Shared Ollama endpoint: <code>http://127.0.0.1:11434</code> (fixed).</p>'
                + '<div class="setting"><span><strong>Restart inference manager</strong>'
                  '<small>Stop accepting new requests and finish accepted work before restarting this launch tree’s manager. '
                  'Ollama and other launch trees are not restarted.</small></span>'
                  '<button type="button" id="restart-inference-manager">Restart manager</button>'
                  '<output id="restart-inference-status" role="status" aria-live="polite"></output></div>'
                + CONCURRENCY_LIMITS_PANEL
                + "".join(
                    f'<div class="settings-group"><h3>{heading}</h3>'
                    + "".join(_setting_control(by_name[name], current.get(name, "")) for name in names
                              if sys.platform != "win32" or (name != "aiBackend" and not name.startswith("aiCoreml")))
                    + '</div>'
                    for heading, names in groups
                )
            )
        if section == "AI":
            controls = (
                '<div class="settings-group"><h3>AI commit generation</h3>'
                + '<p>Choose backend and models in Local Inference.</p>'
                + _commit_instructions_control() + controls + '</div>'
            )
        if section == "AI GitHub Account":
            controls += '<p>Choose the AI review reply model in Local Inference.</p>'
            controls += ('<div class="setting"><span><strong>Account connection</strong>'
                         '<small>Enter the GitHub username above, then authorize that account in your browser.</small></span>'
                         '<button type="button" id="ai-review-setup">Set up account</button>'
                         '<button type="button" id="ai-review-check">Test connection</button>'
                         '<output id="ai-review-status" role="status" aria-live="polite">Not checked</output>'
                         f'<a id="ai-review-device" href="{GITHUB_DEVICE_URL}" target="_blank" rel="noopener noreferrer" hidden>Open GitHub authorization</a></div>')
        if section == "Diagnostics":
            controls = DIAGNOSTICS_PANEL
        if section == "GitHub Apps":
            controls = APP_PANEL
        if section == "Codex":
            time_settings = {
                "codexKeepAwake", "codexUsageResetCountdown", "codexContinueAtReset", "codexHideUsageResetTimes",
                "codexUsagePieIndicator", "codexResetTimePieIndicator", "codexHideChatTimestamps", "codexShowCannon",
            }
            controls = "".join(
                f'<div class="settings-group"><h3>{heading}</h3>'
                + "".join(
                    _setting_control(setting, current.get(setting.name, ""))
                    for setting in SETTINGS
                    if setting.section == section and (setting.name in time_settings) == is_time
                )
                + '</div>'
                for heading, is_time in (("Time", True), ("Customization", False))
            )
        if section == "Codex":
            controls = render_codex_layout_control(current.get("codexComposerLayout", "")) + controls
            controls += '<div class="setting"><span><strong>Codex permissions</strong><small>Use Codex’s permissions menu, including its access confirmations.</small></span><button type="button" id="codex-permissions">Change permissions…</button><span id="codex-permissions-status" role="status"></span></div>'
            image_status = ("Custom image cached on this computer" if codex_sticker.sticker_path().is_file()
                            else "Bundled Twilight image")
            controls += (
                '<div class="setting sticker-setting"><span><strong>Rate-limit sticker image</strong>'
                '<small>PNG, JPEG, GIF or WebP up to 2 MB. Stored in your private local app data, '
                'not in Git, settings sync or a remote URL. Rebuild/reload Codex after changing.</small></span>'
                '<div class="sticker-actions"><input type="file" id="sticker-upload" '
                'accept=".png,.jpg,.jpeg,.gif,.webp,image/png,image/jpeg,image/gif,image/webp" '
                'aria-label="Choose rate-limit sticker artwork">'
                '<button type="button" id="sticker-reset">Use bundled image</button>'
                f'<output id="sticker-status" role="status" aria-live="polite">{html.escape(image_status)}</output>'
                '</div></div>'
            )
            artwork_status = ("Custom artwork cached on this computer" if codex_panel_artwork.artwork_path().is_file()
                              else "Native Codex panel")
            controls += (
                '<div class="setting sticker-setting"><span><strong>Codex panel artwork</strong>'
                '<small>Add a decorative image to the Codex new-chat panel. PNG, JPEG, GIF or WebP up to 2 MB. '
                'Stored privately on this computer; rebuild and reload Codex to apply.</small></span>'
                '<div class="sticker-actions"><input type="file" id="panel-artwork-upload" '
                'accept=".png,.jpg,.jpeg,.gif,.webp,image/png,image/jpeg,image/gif,image/webp" '
                'aria-label="Choose Codex panel artwork">'
                '<button type="button" id="panel-artwork-reset">Use native panel</button>'
                f'<output id="panel-artwork-status" role="status" aria-live="polite">{html.escape(artwork_status)}</output>'
                '</div></div>'
            )
        if section == "Window":
            controls = render_heading(current.get("windowHeading", "")) + controls
        if section == "Message bar":
            layout_setting = next(setting for setting in SETTINGS if setting.kind == "message_bar")
            controls = render_message_bar_control(
                current.get(layout_setting.name, ""), current.get("messagePlaceholder", ""),
                current.get("postCommitAction", "none"),
                current.get("commitButtonLabel", "Commit"), current.get("commitAndSendButtonLabel", "Commit and push"),
                post_spellcheck=current.get("postCommitSpellcheck", False),
                codex_continue=current.get("codexContinueAtReset", False),
            )
            controls += "".join(
                _setting_control(setting, current.get(setting.name, ""))
                for setting in SETTINGS
                if setting.section == section and setting.kind != "message_bar"
            )
        if section == "Message bar":
            controls += _commit_hotkey_control(commit_hotkey)
            controls += _commit_hotkey_control(
                codex_commit_hotkey,
                prefix="codex-commit-hotkey",
                label="Commit with Codex co-author hotkey",
                description=("Run the same action as the Codex co-author commit button, "
                             "including its configured trailer and commit flow. "
                             "Independently configurable and unbound by default."),
            )
        if section == "Message bar":
            icon_status = ("Custom icon stored on this computer" if codex_button_icon.icon_path().is_file()
                           else "Bundled Sweetiebot icon")
            controls += (
                '<div class="setting sticker-setting"><span><strong>Codex co-author button icon</strong>'
                '<small>Uses sweetiebot.png by default. Upload PNG, JPEG, GIF or WebP up to 2 MB. '
                'Stored privately on this computer, not in Git or settings sync. '
                'Rebuild and reload the app after changing.</small></span>'
                '<div class="sticker-actions"><input type="file" id="coauthor-icon-upload" '
                'accept=".png,.jpg,.jpeg,.gif,.webp,image/png,image/jpeg,image/gif,image/webp" '
                'aria-label="Choose Codex co-author button artwork">'
                '<button type="button" id="coauthor-icon-reset">Use Sweetiebot icon</button>'
                f'<output id="coauthor-icon-status" role="status" aria-live="polite">{html.escape(icon_status)}</output>'
                '</div></div>'
            )
        if section == "Branch names":
            controls = _pack_controls(current) + controls
        if section == "Source control":
            controls += (
                '<div class="setting"><span><strong>Commit hotkeys</strong>'
                '<small>Configure the normal Commit and Commit with Codex co-author '
                'shortcuts independently in the Message bar tab. Both start unbound.</small>'
                '</span></div>'
            )
            controls += _local_setup_controls()
        if section == "Lindsey":
            controls = (
                '<div class="setting"><span><strong>Lindsey review comments</strong>'
                '<small>Configure the Lindsey GitHub App that signs automatic review and '
                'merge comments. The App, not your personal GitHub user, is the comment author. '
                'Use Check comment permissions to verify repository access without posting '
                'anything.</small></span>'
                '<button type="button" id="lindsey-comments-settings">'
                'Configure Lindsey comments</button></div>'
            ) + controls
        if section == "Pull requests":
            squash_formatting = {"squashOmitBulletsForEmojiTitles", "filterSyncCommitSummaries", "squashTrailerSeparatorStyle"}
            controls = (
                '<div class="settings-group"><h3>Squash formatting</h3>'
                + "".join(_setting_control(setting, current.get(setting.name, ""))
                          for setting in SETTINGS if setting.name in squash_formatting)
                + '</div><div class="settings-group"><h3>Pull requests</h3>'
                + "".join(_setting_control(setting, current.get(setting.name, ""))
                          for setting in SETTINGS if setting.section == section
                          and setting.name not in squash_formatting)
                + '</div>'
            )
            controls = (
                '<div class="setting"><span><strong>Codex Pony repository access</strong>'
                '<small>New PR requires Codex Pony to be installed on the repository owner’s account or organization, '
                'with this repository included in its access. Installing it on another account does not grant access here. '
                '<a href="https://github.com/settings/apps/codex-pony/installations" target="_blank" rel="noopener noreferrer">'
                'Manage app access</a>. After setup, click New PR and choose Retry to refresh the access check.</small></span></div>'
            ) + controls
        status = ""
        if section == "Local Inference":
            status = f'<p class="status">{html.escape(ollama_status)}</p>'
        if section == "Search":
            controls = '<p>Choose search embedding and chat models in Local Inference.</p>' + controls
        if section == "Spellchecker":
            draft_controls = {"spellcheckManualCommit", "draftSpellcheckAction",
                              "draftSpellcheckDelaySeconds", "draftSpellcheckStyle",
                              "draftSpellcheckVocabulary", "draftSpellcheckGuidance",
                              "draftCommitEmoji"}
            controls = (
                '<div class="settings-group"><h3>While drafting a commit</h3>'
                + '<p>Choose the spellcheck model and reasoning effort in Local Inference.</p>'
                + "".join(_setting_control(setting, current.get(setting.name, ""))
                          for setting in SETTINGS if setting.section == section
                          and setting.name in draft_controls)
                + '</div><div class="settings-group"><h3>Local Spellcheck Only</h3>'
                + "".join(_setting_control(setting, current.get(setting.name, ""))
                          for setting in SETTINGS if setting.name == "spellcheckDateFormat")
                + '</div><div class="settings-group"><h3>After committing</h3>'
                + "".join(_setting_control(setting, current.get(setting.name, ""))
                          for setting in SETTINGS if setting.section == section
                          and setting.name not in draft_controls
                          and setting.name != "spellcheckDateFormat")
                + '<div class="setting"><span><strong>Opt out in one repository</strong>'
                  '<small>Keep the global Spellcheck toggle on, but stop automatic post-commit '
                  'Markdown corrections in a particular repository. In that repository, add '
                  '<code>&quot;sweetiebot.postCommitSpellcheck&quot;: false</code> to '
                  '<code>.vscode/settings.json</code>. Other repositories still spellcheck. '
                  'Remove the entry or set it to <code>true</code> to restore spellcheck there. '
                  'Draft commit checks and manual Spellcheck Only remain available.</small>'
                  '</span></div></div>'
            )
        tab_id = f"settings-tab-{index}"
        panel_id = f"settings-panel-{index}"
        selected = "true" if index == 0 else "false"
        tabindex = "0" if index == 0 else "-1"
        hidden = "" if index == 0 else " hidden"
        if section in group_starts:
            tabs.append(
                '<div class="settings-tab-group" role="presentation">'
                '<div class="settings-tab-category" aria-hidden="true">'
                f'{html.escape(group_starts[section])}</div>'
            )
        tabs.append(
            f'<button class="settings-tab" type="button" role="tab" id="{tab_id}" '
            f'aria-controls="{panel_id}" aria-selected="{selected}" tabindex="{tabindex}">'
            f'{html.escape("Apps" if section == "GitHub Apps" else section)}</button>'
        )
        if section in group_ends:
            tabs.append('</div>')
        sections.append(
            f'<section class="settings-panel" id="{panel_id}" role="tabpanel" '
            f'aria-labelledby="{tab_id}"{hidden}><h2>{html.escape(section)}</h2>{status}{controls}</section>'
        )

    error_html = f'<div class="error" role="alert">{html.escape(error)}</div>' if error else ""
    action = "/save?token=" + urllib.parse.quote(token)
    models_json = json.dumps(models).replace("<", "\\u003c")
    instance_json = json.dumps(server_instance).replace("<", "\\u003c")
    submit_label = action_label
    submit_hidden = "" if finish_on_save else " hidden"
    revision = read_build_revision() if build_revision is None else build_revision
    committed_at = read_build_committed_at() if build_revision is None else build_committed_at
    age_text = ""
    age_label = ""
    if type(committed_at) is int and committed_at > 0:
        minutes = max(0, int((time.time() - committed_at) // 60))
        if minutes == 0:
            age_label = "just now"
        else:
            if minutes < 2 * 60:
                count, unit = minutes, "minute"
            elif minutes < 48 * 60:
                count, unit = minutes // 60, "hour"
            else:
                count, unit = minutes // (24 * 60), "day"
            age_label = f'{count} {unit}{"s" if count != 1 else ""} ago'
        age_text = f'<small class="settings-build-age">{age_label}</small>'
        age_label = f", {age_label}"
    revision_pill = (
        f'<span class="settings-build-revision" '
        f'title="Built from commit {revision}" '
        f'aria-label="Built from commit {revision}{age_label}">{revision[:8]}{age_text}</span>'
        if isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", revision)
        else ""
    )
    logo_url = "data:image/png;base64," + base64.b64encode(codex_button_icon.BUNDLED_ICON.read_bytes()).decode("ascii")
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sweetiebot</title><style>
:root{{color-scheme:dark;--bg:#0d1117;--panel:#161b22;--line:#30363d;--text:#f0f6fc;--muted:#8b949e;--accent:#2f81f7;--danger:#f85149}}
*{{box-sizing:border-box}}body{{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}}
main{{width:min(1120px,calc(100% - 32px));margin:40px auto 96px}}header{{margin-bottom:24px}}.settings-header{{display:flex;justify-content:space-between;align-items:flex-start;gap:18px}}.settings-header>div:first-child{{min-width:0}}.rebuild-actions{{display:flex;flex-direction:column;align-items:flex-end;gap:7px;min-width:160px}}.rebuild-actions output{{font-size:12px;max-width:290px;text-align:right;color:var(--muted)}}.rebuild-actions output.error-state{{color:#ffb3ad}}h1{{margin:0 0 8px;font-size:30px}}header p,.status{{color:var(--muted)}}
.settings-brand{{display:flex;align-items:center;gap:12px;flex-wrap:wrap}}.settings-brand img{{width:48px;height:48px;object-fit:contain;flex:none}}
.settings-build-revision{{display:inline-flex;flex-direction:column;align-items:center;flex:none;padding:3px 9px;border:1px solid var(--line);border-radius:999px;background:var(--panel);color:var(--muted);font:600 11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.02em}}
.settings-build-revision .settings-build-age{{margin:0;font:400 10px/1.2 system-ui,sans-serif;letter-spacing:normal}}
.settings-panel{{margin:0;padding:8px 20px;background:var(--panel);border:1px solid var(--line);border-radius:12px}}.settings-panel[hidden]{{display:none}}h2{{font-size:16px;margin:10px 0}}
.settings-group h3{{font-size:14px;margin:14px 0 4px;color:var(--muted)}}.settings-group+.settings-group{{margin-top:18px;padding-top:4px;border-top:1px solid var(--line)}}
.sticker-actions{{display:flex;flex-direction:column;align-items:flex-start;gap:8px;max-width:55%}}.sticker-actions input{{max-width:100%;font:inherit}}.sticker-actions output{{font-size:12px;color:var(--muted)}}.sticker-setting{{align-items:flex-start}}
.setting{{display:flex;align-items:center;gap:20px;min-height:62px;padding:10px 0;border-top:1px solid var(--line)}}.setting:first-of-type{{border-top:0}}.setting>span:first-child{{flex:1;min-width:0}}strong,small{{display:block}}small{{margin-top:2px;color:var(--muted)}}.model-row{{gap:12px;overflow:visible}}.model-row button{{flex:none}}.model-picker{{position:relative;width:min(280px,38%);flex:none}}.model-row .model-picker input{{width:100%;padding-right:36px}}.model-picker-toggle{{position:absolute;top:1px;right:1px;bottom:1px;width:32px;padding:0;border:0;border-left:1px solid var(--line);border-radius:0 5px 5px 0;background:var(--bg);color:var(--muted)}}.model-picker-toggle:hover,.model-picker-toggle[aria-expanded="true"]{{background:color-mix(in srgb,var(--accent) 12%,var(--bg));color:var(--text)}}.model-options{{position:absolute;top:calc(100% + 4px);left:0;right:0;z-index:1000;max-height:220px;overflow:auto;padding:4px;border:1px solid var(--line);border-radius:7px;background:var(--panel);box-shadow:0 10px 30px #0008}}.model-options[hidden]{{display:none}}.model-option{{display:block;width:100%;padding:7px 9px;border:0;border-radius:5px;background:transparent;color:var(--text);text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}}.model-option:hover,.model-option:focus,.model-option[aria-selected="true"]{{outline:0;background:color-mix(in srgb,var(--accent) 18%,var(--panel))}}.model-option-empty{{padding:8px;color:var(--muted);font-size:12px}}button:disabled{{opacity:.6;cursor:default}}
.field-row input,.field-row select,.textarea-row textarea{{width:min(440px,52%);padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--text);font:inherit}}.signing-actions{{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;width:min(520px,56%)}}.signing-actions select{{flex:1 1 240px;min-width:0;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--text);font:inherit}}.field-row input.compact-number{{width:76px;min-width:76px;flex:none;text-align:right;font-variant-numeric:tabular-nums}}.textarea-row textarea{{resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}}
.color-picker{{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;max-width:100%}}.field-row .color-picker input[type="text"]{{width:155px;max-width:100%}}.field-row .color-picker input[type="color"]{{width:40px;height:36px;padding:4px;cursor:pointer}}.color-picker button{{white-space:nowrap}}
.toggle-row input{{position:absolute;opacity:0;pointer-events:none}}.toggle{{position:relative;width:42px;height:24px;flex:none;border-radius:99px;background:#484f58;transition:.15s}}.toggle:after{{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:white;transition:.15s}}input:checked+.toggle{{background:var(--accent)}}input:checked+.toggle:after{{transform:translateX(18px)}}input:focus-visible+.toggle,.field-row input:focus,.field-row select:focus,.textarea-row textarea:focus{{outline:2px solid var(--accent);outline-offset:2px}}
.actions{{position:fixed;bottom:12px;left:16px;right:16px;z-index:1100;display:flex;justify-content:flex-end;align-items:center;gap:10px;pointer-events:none}}.actions>*{{pointer-events:auto}}.save-status{{position:relative;display:grid;place-items:center;flex:none;width:28px;height:28px;margin-right:auto;border:1px solid var(--line);border-radius:50%;background:var(--bg);color:#3fb950;font-size:0}}.save-status::before{{content:"✓";position:absolute;inset:0;display:grid;place-items:center;width:16px;height:16px;margin:auto;font-size:16px;line-height:1}}.save-status[data-state="pending"]{{color:var(--muted)}}.save-status[data-state="pending"]::before{{content:"•"}}.save-status[data-state="saving"]{{color:var(--accent)}}.save-status[data-state="saving"]::before{{content:"";width:16px;height:16px;border:2px solid var(--line);border-top-color:currentColor;border-radius:50%;transform-origin:center;animation:save-spin .8s linear infinite}}.save-status.error-state{{color:#ffb3ad}}.save-status.error-state::before{{content:"!";font-weight:700}}.save-status:hover::after,.save-status:focus-visible::after{{content:attr(title);position:absolute;bottom:calc(100% + 8px);left:0;width:max-content;max-width:min(360px,calc(100vw - 32px));padding:6px 9px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--text);font-size:12px;overflow-wrap:anywhere}}.save-status:focus-visible{{outline:2px solid var(--accent);outline-offset:2px}}@keyframes save-spin{{to{{transform:rotate(360deg)}}}}@media(prefers-reduced-motion:reduce){{.save-status[data-state="saving"]::before{{animation:none}}}}button{{padding:9px 15px;border:1px solid var(--line);border-radius:7px;background:transparent;color:var(--text);font:inherit;cursor:pointer}}button.primary{{border-color:var(--accent);background:var(--accent);font-weight:600}}.error{{margin-bottom:16px;padding:12px;border:1px solid var(--danger);border-radius:8px;color:#ffb3ad}}
.settings-layout{{display:grid;grid-template-columns:230px minmax(0,1fr);gap:18px;align-items:start}}
.settings-panels{{min-width:0}}
.settings-tabs{{position:sticky;top:20px;display:flex;flex-direction:column;gap:13px;max-height:calc(100vh - 80px);overflow-y:auto;scrollbar-width:thin;padding:12px 10px;border:1px solid var(--line);border-radius:14px;background:var(--panel)}}
.settings-tab-group{{display:flex;flex-direction:column;gap:6px;min-width:0}}
.settings-tab-group+.settings-tab-group{{padding-top:12px;border-top:1px solid var(--line)}}
.settings-tab-category{{display:grid;place-items:center;width:100%;min-width:0;min-height:29px;margin-bottom:2px;padding:5px 9px;border:1px solid color-mix(in srgb,var(--accent) 24%,var(--line));border-radius:999px;background:color-mix(in srgb,var(--accent) 7%,var(--panel));color:color-mix(in srgb,var(--text) 72%,var(--muted));font-size:11px;line-height:1.35;font-weight:700;letter-spacing:.025em;text-align:center;text-wrap:balance;overflow-wrap:anywhere}}
.settings-tab{{display:flex;align-items:center;justify-content:center;width:100%;min-height:38px;padding:8px 12px;border:1px solid transparent;border-radius:999px;text-align:center;white-space:normal;text-wrap:balance;color:var(--muted);font-weight:600;line-height:1.35;transition:background-color .15s ease,border-color .15s ease,color .15s ease,box-shadow .15s ease}}
.settings-tab:hover{{border-color:color-mix(in srgb,var(--accent) 18%,var(--line));background:color-mix(in srgb,var(--accent) 9%,var(--panel));color:var(--text)}}
.settings-tab[aria-selected="true"]{{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 16%,var(--panel));color:var(--text);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 24%,transparent)}}
.settings-tab:focus-visible{{outline:2px solid var(--accent);outline-offset:2px}}
@media(prefers-reduced-motion:reduce){{.settings-tab{{transition:none}}}}
{MESSAGE_BAR_STYLE}
{CODEX_LAYOUT_STYLE}
{WINDOW_TITLE_STYLE}
{COMMIT_HOTKEY_STYLE}
{DIAGNOSTICS_STYLE}
{WELCOME_STYLE}
.pack-picker{{margin:12px 0;padding:14px;border:1px solid var(--line);border-radius:10px;min-width:0}}.pack-picker legend{{font-weight:600;padding:0 6px}}.pack-picker>p{{margin:0 0 12px;color:var(--muted)}}.pack-toolbar{{display:flex;align-items:center;gap:12px;margin-bottom:12px}}.pack-toolbar input{{width:100%;min-width:0;padding:8px 10px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--text);font:inherit}}.pack-toolbar output{{white-space:nowrap;color:var(--muted);font-size:12px}}.pack-tabs{{display:flex;gap:6px;overflow-x:auto;padding:2px 2px 8px;scrollbar-width:thin}}.pack-tab{{display:inline-flex;align-items:center;gap:7px;min-width:max-content;padding:7px 10px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--muted);white-space:nowrap}}.pack-tab strong{{font-size:13px;color:var(--text)}}.pack-tab small{{font-size:11px;color:var(--muted)}}.pack-tab::before{{content:"";width:7px;height:7px;border-radius:50%;background:#484f58;flex:none}}.pack-tab.is-enabled::before{{background:var(--accent)}}.pack-tab[aria-selected="true"]{{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 14%,var(--bg));color:var(--text)}}.pack-tab:focus-visible{{outline:2px solid var(--accent);outline-offset:1px}}.pack-tab[hidden]{{display:none}}.pack-panels{{margin-top:4px}}.pack-panel{{padding:14px;border:1px solid var(--line);border-radius:9px;background:var(--bg)}}.pack-panel[hidden]{{display:none}}.pack-panel-head{{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;padding-bottom:12px;border-bottom:1px solid var(--line)}}.pack-panel-head>span{{min-width:0}}.pack-panel-head strong{{display:block;font-size:14px}}.pack-panel-head small{{display:block;margin-top:4px;color:var(--muted);line-height:1.4}}.pack-enable{{display:flex;align-items:center;gap:7px;flex:none;padding:7px 9px;border:1px solid var(--line);border-radius:7px;cursor:pointer;font-size:12px;font-weight:600}}.pack-enable:has(input:checked){{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,var(--bg))}}.pack-enable input{{accent-color:var(--accent);width:15px;height:15px;margin:0}}.pack-name-heading{{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:12px 0 8px}}.pack-name-heading>span{{font-size:12px;font-weight:600}}.pack-name-heading small{{color:var(--muted);font-size:11px}}.pack-names{{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px;max-height:250px;overflow:auto;padding:2px}}.pack-name{{display:block;overflow:hidden;text-overflow:ellipsis;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--text);font:12px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap}}#pack-empty{{margin-top:10px}}
@media(max-width:760px){{.settings-header{{flex-wrap:wrap}}.rebuild-actions{{align-items:flex-start}}.rebuild-actions output{{text-align:left}}main{{width:min(100% - 20px,1120px);margin-top:20px}}.settings-layout{{grid-template-columns:1fr}}.settings-tabs{{position:static;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));max-height:none;overflow:visible}}.settings-tab-group+.settings-tab-group{{padding-top:0;border-top:0}}.field-row,.textarea-row{{align-items:flex-start;flex-direction:column;gap:8px}}.model-picker{{width:100%}}.field-row input,.field-row select,.textarea-row textarea,.signing-actions{{width:100%}}}}
@media(max-width:460px){{.settings-tabs{{grid-template-columns:1fr}}}}
</style></head><body><main><header class="settings-header"><div><h1 class="settings-brand"><img src="{logo_url}" alt="" width="48" height="48">Sweetiebot{revision_pill}</h1><p>Configure locally. Settings stay in global Git config or Sweetiebot local files, and signing secrets never enter this page.</p></div><div class="rebuild-actions"><button type="button" id="rebuild-app" title="Manually update and restore Sweetiebot app customizations">Rebuild app</button><output id="rebuild-status" role="status" aria-live="polite"></output></div></header>
{WELCOME_MARKUP}
{error_html}<form method="post" action="{action}"><div class="settings-layout">
<nav class="settings-tabs" role="tablist" aria-orientation="vertical" aria-label="Settings categories">{''.join(tabs)}</nav>
<div class="settings-panels">{''.join(sections)}</div>
</div>
<div class="actions"><output id="save-status" class="save-status" data-state="saved" title="Saved" tabindex="0" role="status" aria-live="polite" aria-atomic="true">Saved</output><button class="primary" type="submit" name="action" value="save"{submit_hidden}>{html.escape(submit_label)}</button></div></form>
<script>
{COMMIT_HOTKEY_SCRIPT}
{CODEX_LAYOUT_SCRIPT}
{APP_SCRIPT}
{STICKER_SCRIPT}
{PANEL_ARTWORK_SCRIPT}
{COAUTHOR_ICON_SCRIPT}
{PERMISSIONS_SCRIPT}
{DIAGNOSTICS_SCRIPT}
const restartInference = document.getElementById('restart-inference-manager');
if (restartInference) {{
  restartInference.addEventListener('click', async () => {{
    if (!window.confirm('Restart the inference manager after accepted requests finish? New requests may temporarily fail. Ollama will not be restarted.')) return;
    const status = document.getElementById('restart-inference-status');
    restartInference.disabled = true;
    status.textContent = 'Requesting restart…';
    try {{
      const response = await fetch('/inference-manager/restart' + location.search, {{method: 'POST'}});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Restart was not acknowledged.');
      status.textContent = 'Restart accepted. The manager will restart after accepted requests finish.';
    }} catch (error) {{
      status.textContent = error.message || 'Restart was not acknowledged.';
      restartInference.disabled = false;
    }}
  }});
}}
const settingsForm = document.querySelector('form');
const saveStatus = document.getElementById('save-status');
const fileIconHex = document.getElementById('fileIconColor');
const fileIconPicker = document.getElementById('fileIconColor-picker');
const fileIconReset = document.getElementById('fileIconColor-reset');
function updateFileIconPicker() {{
  let hex = fileIconHex.value.trim();
  if (/^#[0-9a-f]{{3,4}}$/i.test(hex)) {{
    hex = '#' + [...hex.slice(1)].map(digit => digit + digit).join('');
  }}
  fileIconPicker.value = /^#[0-9a-f]{{6}}([0-9a-f]{{2}})?$/i.test(hex) ? hex.slice(0, 7) : '#43af49';
  fileIconReset.disabled = !fileIconHex.value;
}}
fileIconHex.addEventListener('input', updateFileIconPicker);
fileIconPicker.addEventListener('change', () => {{
  fileIconHex.value = fileIconPicker.value;
  fileIconHex.dispatchEvent(new Event('input', {{bubbles: true}}));
}});
fileIconReset.addEventListener('click', () => {{
  fileIconHex.value = '';
  fileIconHex.dispatchEvent(new Event('input', {{bubbles: true}}));
  fileIconHex.focus();
}});
updateFileIconPicker();
function setSaveStatus(message, state) {{
  saveStatus.textContent = message;
  saveStatus.title = message;
  saveStatus.dataset.state = state;
  saveStatus.classList.toggle('error-state', state === 'error');
}}
const commitRequestTimeout = settingsForm.elements.namedItem('aiCommitRequestTimeoutSeconds');
const commitAttempts = settingsForm.elements.namedItem('aiCommitAttempts');
function updateCommitGenerationBudget() {{
  const output = document.getElementById('commit-generation-budget');
  const seconds = Number(commitRequestTimeout.value);
  const attempts = Number(commitAttempts.value);
  output.textContent = commitRequestTimeout.checkValidity() && commitAttempts.checkValidity()
    ? `Overall budget: ${{seconds * attempts}} seconds (${{seconds}} × ${{attempts}}).`
    : 'Enter a valid timeout and attempt count to calculate the overall budget.';
}}
commitRequestTimeout.addEventListener('input', updateCommitGenerationBudget);
commitAttempts.addEventListener('input', updateCommitGenerationBudget);
updateCommitGenerationBudget();
let autosaveTimer = null;
let saveChain = Promise.resolve();
let editVersion = 0;
let pushEditVersion = 0;
let savedPushEditVersion = 0;
const finishOnSave = {json.dumps(finish_on_save)};

async function persistSettings() {{
  const version = editVersion;
  setSaveStatus('Saving…', 'saving');
  const data = new FormData(settingsForm);
  data.delete('action');
  const pushVersion = pushEditVersion;
  if (pushVersion !== savedPushEditVersion) data.set('pushPreferenceChanged', 'true');
  try {{
    const response = await fetch('/autosave' + location.search, {{
      method: 'POST',
      body: new URLSearchParams(data)
    }});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to save settings.');
    savedPushEditVersion = pushVersion;
    if (version === editVersion) setSaveStatus('Saved', 'saved');
    return true;
  }} catch (error) {{
    setSaveStatus('Not saved: ' + error.message, 'error');
    return false;
  }}
}}

function queueAutosave() {{
  saveChain = saveChain.then(() => persistSettings(), () => persistSettings());
  return saveChain;
}}

function scheduleAutosave(event) {{
  const target = event.target;
  if (!target?.name || target.name === 'action') return;
  editVersion++;
  if (target.name === 'postCommitAction') pushEditVersion++;
  clearTimeout(autosaveTimer);
  setSaveStatus('Unsaved changes', 'pending');
  autosaveTimer = setTimeout(() => {{
    autosaveTimer = null;
    void queueAutosave();
  }}, 500);
}}

if (settingsForm) {{
  // A check box must never publish future chats before the user accepts the
  // irreversible-publication warning. Other settings retain normal autosave.
  settingsForm.addEventListener('input', event => {{
    if (!['kefaniaAutoShareCodexChat', 'postCommitAction'].includes(event.target?.name)) scheduleAutosave(event);
  }});
  settingsForm.addEventListener('change', event => {{
    if (event.target?.name === 'kefaniaAutoShareCodexChat' && event.target.checked &&
        !window.confirm('Enable public chat sharing for Kefania? Every time you click Kefania, Sweetiebot will publish a snapshot of the currently open Codex chat, including your prompts and AI replies. Anyone with its link can read it, and the link may appear in a public GitHub pull request. Sweetiebot has no way to unpublish or revoke the shared chat. Continue?')) {{
      event.target.checked = false;
      return;
    }}
    scheduleAutosave(event);
  }});
  settingsForm.addEventListener('submit', async event => {{
    event.preventDefault();
    if (autosaveTimer) {{
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
      queueAutosave();
    }}
    if (await saveChain === false) return;
    if (finishOnSave) HTMLFormElement.prototype.submit.call(settingsForm);
  }});
}}

const rebuildButton = document.getElementById('rebuild-app');
const rebuildStatus = document.getElementById('rebuild-status');
async function pollRebuildStatus() {{
  try {{
    const response = await fetch('/rebuild-status' + location.search, {{cache: 'no-store'}});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to read rebuild status.');
    rebuildButton.disabled = Boolean(result.running);
    rebuildStatus.textContent = result.message || '';
    rebuildStatus.classList.toggle('error-state', Boolean(result.error));
    if (result.running) setTimeout(pollRebuildStatus, 1500);
  }} catch (error) {{
    rebuildButton.disabled = false;
    rebuildStatus.textContent = 'Status unavailable: ' + error.message;
    rebuildStatus.classList.add('error-state');
  }}
}}
rebuildButton?.addEventListener('click', async () => {{
  if (!window.confirm('Update and reinstall Sweetiebot app customizations now? This window will reload unless browser changes require you to fully quit and restart VS Code.')) return;
  rebuildButton.disabled = true;
  rebuildStatus.textContent = 'Saving settings…';
  if (autosaveTimer) {{
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    queueAutosave();
  }}
  if ((await saveChain) === false) {{
    rebuildButton.disabled = false;
    rebuildStatus.textContent = 'Fix unsaved settings before rebuilding.';
    rebuildStatus.classList.add('error-state');
    return;
  }}
  try {{
    const response = await fetch('/rebuild' + location.search, {{method: 'POST'}});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to start rebuild.');
    rebuildStatus.classList.remove('error-state');
    void pollRebuildStatus();
  }} catch (error) {{
    rebuildButton.disabled = false;
    rebuildStatus.textContent = 'Rebuild failed: ' + error.message;
    rebuildStatus.classList.add('error-state');
  }}
}});
void pollRebuildStatus();

async function runLocalSetupAction(path, values = {{}}) {{
  setSaveStatus('Working…', 'saving');
  try {{
    const response = await fetch(path + location.search, {{
      method: 'POST',
      body: new URLSearchParams(values)
    }});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to complete local setup.');
    setSaveStatus(result.message || 'Done', 'saved');
    if (result.reload) location.reload();
  }} catch (error) {{
    setSaveStatus('Setup failed: ' + error.message, 'error');
  }}
}}

const aiReviewAccount = document.querySelector('[name="aiReviewAccount"]');
const aiReviewStatus = document.getElementById('ai-review-status');
const aiReviewCheck = document.getElementById('ai-review-check');
const aiReviewSetup = document.getElementById('ai-review-setup');
const aiReviewDevice = document.getElementById('ai-review-device');
aiReviewAccount?.addEventListener('input', () => {{ aiReviewStatus.textContent = 'Not checked'; }});
aiReviewSetup?.addEventListener('click', async () => {{
  const account = aiReviewAccount.value.trim();
  aiReviewSetup.disabled = aiReviewCheck.disabled = aiReviewAccount.readOnly = true;
  aiReviewStatus.textContent = 'Starting GitHub sign-in…';
  try {{
    const response = await fetch('/ai-review/setup' + location.search, {{
      method: 'POST', body: new URLSearchParams({{account}})
    }});
    if (!response.ok) throw new Error((await response.json()).error || 'Could not start GitHub sign-in.');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let login;
    while (true) {{
      const {{value, done}} = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\\n');
      buffer = lines.pop();
      for (const line of lines) {{
        const result = JSON.parse(line);
        if (result.error) throw new Error(result.error);
        if (result.code) {{
          aiReviewStatus.textContent = 'Enter code ' + result.code + ' on GitHub and authorize ' + account + '.';
          aiReviewDevice.hidden = false;
        }}
        if (result.login) login = result.login;
      }}
    }}
    if (!login) throw new Error('GitHub sign-in was interrupted. Try setup again.');
    aiReviewAccount.value = login;
    aiReviewStatus.textContent = 'Authenticated as ' + login + '. Save these settings to use this account.';
  }} catch (error) {{
    aiReviewStatus.textContent = error.message;
  }} finally {{
    aiReviewDevice.hidden = true;
    aiReviewSetup.disabled = aiReviewCheck.disabled = aiReviewAccount.readOnly = false;
  }}
}});
aiReviewCheck?.addEventListener('click', async () => {{
  const account = aiReviewAccount.value.trim();
  aiReviewCheck.disabled = aiReviewSetup.disabled = true;
  aiReviewStatus.textContent = 'Checking…';
  try {{
    const response = await fetch('/ai-review/check' + location.search, {{
      method: 'POST', body: new URLSearchParams({{account}})
    }});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not verify account.');
    if (aiReviewAccount.value.trim() === account) aiReviewStatus.textContent = 'Authenticated as ' + result.login;
  }} catch (error) {{
    if (aiReviewAccount.value.trim() === account) aiReviewStatus.textContent = error.message;
  }} finally {{ aiReviewCheck.disabled = aiReviewSetup.disabled = false; }}
}});
const useSigningKey = document.getElementById('use-signing-key');
const signingKey = document.getElementById('signing-key');
if (useSigningKey && signingKey) {{
  useSigningKey.addEventListener('click', () => {{
    if (signingKey.value) void runLocalSetupAction('/configure-signing-key', {{ fingerprint: signingKey.value }});
  }});
}}
document.getElementById('generate-signing-key')?.addEventListener('click', () => {{
  void runLocalSetupAction('/generate-signing-key');
}});
document.getElementById('open-signing-key-manager')?.addEventListener('click', () => {{
  void runLocalSetupAction('/open-signing-key-manager');
}});

const settingsTabs = [...document.querySelectorAll('.settings-tab')];
const settingsPanels = [...document.querySelectorAll('.settings-panel')];

function activateSettingsCategory(tab, focus = false) {{
  if (!tab) return;
  for (const item of settingsTabs) {{
    const active = item === tab;
    item.setAttribute('aria-selected', active ? 'true' : 'false');
    item.tabIndex = active ? 0 : -1;
  }}
  for (const panel of settingsPanels) panel.hidden = panel.id !== tab.getAttribute('aria-controls');
  if (focus) tab.focus();
}}

for (const tab of settingsTabs) {{
  tab.addEventListener('click', () => activateSettingsCategory(tab));
  tab.addEventListener('keydown', event => {{
    const index = settingsTabs.indexOf(tab);
    let nextIndex = index;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % settingsTabs.length;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + settingsTabs.length) % settingsTabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = settingsTabs.length - 1;
    else return;
    event.preventDefault();
    activateSettingsCategory(settingsTabs[nextIndex], true);
  }});
}}

{MESSAGE_BAR_SCRIPT}
{WINDOW_TITLE_SCRIPT}

const packSearch = document.getElementById('pack-search');
const packTabs = [...document.querySelectorAll('.pack-tab')];
const packPanels = [...document.querySelectorAll('.pack-panel')];
let activePackId = packTabs.find(tab => tab.getAttribute('aria-selected') === 'true')?.dataset.packId || '';

function packPanel(id) {{
  return packPanels.find(panel => panel.dataset.packId === id);
}}

function activatePack(id, focus = false) {{
  const nextTab = packTabs.find(tab => tab.dataset.packId === id && !tab.hidden);
  if (!nextTab) return;
  activePackId = id;
  for (const tab of packTabs) {{
    const active = tab === nextTab;
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
  }}
  for (const panel of packPanels) panel.hidden = panel.dataset.packId !== id;
  if (focus) nextTab.focus();
}}

function updatePacks() {{
  const query = packSearch.value.trim().toLocaleLowerCase();
  let visible = 0;
  let selected = 0;
  for (const tab of packTabs) {{
    const panel = packPanel(tab.dataset.packId);
    const searchable = (tab.textContent + ' ' + (panel?.textContent || '')).toLocaleLowerCase();
    tab.hidden = !!query && !searchable.includes(query);
    if (!tab.hidden) visible++;
    const checkbox = panel?.querySelector('input[name="branchNamePack"]');
    const enabled = !!checkbox?.checked;
    tab.classList.toggle('is-enabled', enabled);
    if (enabled) selected++;
  }}
  const activeTab = packTabs.find(tab => tab.dataset.packId === activePackId);
  if (!activeTab || activeTab.hidden) {{
    const firstVisible = packTabs.find(tab => !tab.hidden);
    if (firstVisible) activatePack(firstVisible.dataset.packId);
    else for (const panel of packPanels) panel.hidden = true;
  }}
  document.getElementById('pack-count').textContent = `${{selected}} / ${{packTabs.length}} selected`;
  document.getElementById('pack-empty').hidden = visible > 0;
}}

if (packSearch) {{
  packSearch.addEventListener('input', updatePacks);
  for (const tab of packTabs) {{
    tab.addEventListener('click', () => activatePack(tab.dataset.packId));
    tab.addEventListener('keydown', event => {{
      const visibleTabs = packTabs.filter(item => !item.hidden);
      const index = visibleTabs.indexOf(tab);
      let nextIndex = index;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % visibleTabs.length;
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + visibleTabs.length) % visibleTabs.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = visibleTabs.length - 1;
      else return;
      event.preventDefault();
      activatePack(visibleTabs[nextIndex].dataset.packId, true);
    }});
  }}
  for (const panel of packPanels) {{
    panel.querySelector('input[name="branchNamePack"]')?.addEventListener('change', updatePacks);
  }}
  updatePacks();
}}

let installedModels = {models_json};
const scanModelEndpoints = {{
  sensitiveScanModel: '/sensitive-scan-models', sensitiveScanVisionModel: '/sensitive-scan-vision-models'
}};
const scanModelCatalogs = new Map();
const loadingScanModels = new Set();
const normalizeModel = name => name.split('/').pop().includes(':') ? name : name + ':latest';
const modelPickers = document.getElementsByClassName('model-picker');

function modelInput(picker) {{
  return picker.querySelector('input[role="combobox"]');
}}

function scanModelEndpoint(picker) {{
  return picker.dataset.modelEndpoint || scanModelEndpoints[modelInput(picker).id];
}}

function closeModelPicker(picker) {{
  const input = modelInput(picker);
  const toggle = picker.querySelector('.model-picker-toggle');
  const options = picker.querySelector('.model-options');
  options.hidden = true;
  input.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-expanded', 'false');
}}

function focusModelInput(picker) {{
  const input = modelInput(picker);
  if (document.activeElement === input) return;
  picker.dataset.suppressOpen = 'true';
  input.focus();
}}

function renderModelOptions(picker, filter = '') {{
  const input = modelInput(picker);
  const options = picker.querySelector('.model-options');
  const needle = filter.trim().toLocaleLowerCase();
  const scanEndpoint = scanModelEndpoint(picker);
  const catalog = scanEndpoint ? (scanModelCatalogs.get(scanEndpoint) ?? []) : installedModels;
  const matches = catalog.filter(name => !needle || name.toLocaleLowerCase().includes(needle));
  options.replaceChildren();
  if (!matches.length) {{
    const empty = document.createElement('div');
    empty.className = 'model-option-empty';
    empty.textContent = scanEndpoint && loadingScanModels.has(scanEndpoint) ? 'Checking local models…' : catalog.length
      ? 'No installed models match. You can still enter a model tag manually.'
      : 'No installed models. You can still enter a model tag manually.';
    options.append(empty);
  }} else {{
    for (const name of matches) {{
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'model-option';
      option.setAttribute('role', 'option');
      option.dataset.value = name;
      option.textContent = name;
      option.setAttribute(
        'aria-selected',
        normalizeModel(name) === normalizeModel(input.value.trim()) ? 'true' : 'false'
      );
      options.append(option);
    }}
  }}
}}

function openModelPicker(picker, filter = '') {{
  const input = modelInput(picker);
  const toggle = picker.querySelector('.model-picker-toggle');
  const options = picker.querySelector('.model-options');
  picker.dataset.modelFilter = filter;
  const scanEndpoint = scanModelEndpoint(picker);
  if (scanEndpoint && !scanModelCatalogs.has(scanEndpoint) && !loadingScanModels.has(scanEndpoint)) {{
    loadingScanModels.add(scanEndpoint);
    fetch(scanEndpoint + location.search).then(response => response.json()).then(result => {{
      scanModelCatalogs.set(scanEndpoint, Array.isArray(result.models) ? result.models : []);
    }}).catch(() => {{ scanModelCatalogs.set(scanEndpoint, []); }}).finally(() => {{
      loadingScanModels.delete(scanEndpoint);
      for (const active of modelPickers) {{
        if (scanModelEndpoint(active) === scanEndpoint && !active.querySelector('.model-options').hidden) {{
          renderModelOptions(active, active.dataset.modelFilter);
        }}
      }}
    }});
  }}
  renderModelOptions(picker, filter);
  options.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  toggle.setAttribute('aria-expanded', 'true');
}}

function chooseModel(picker, value) {{
  const input = modelInput(picker);
  input.value = value;
  input.dispatchEvent(new Event('input', {{ bubbles: true }}));
  input.dispatchEvent(new Event('change', {{ bubbles: true }}));
  closeModelPicker(picker);
  focusModelInput(picker);
}}

function bindModelPicker(picker) {{
  const input = modelInput(picker);
  const toggle = picker.querySelector('.model-picker-toggle');
  const options = picker.querySelector('.model-options');

  input.addEventListener('focus', () => {{
    if (picker.dataset.suppressOpen) {{
      delete picker.dataset.suppressOpen;
      return;
    }}
    openModelPicker(picker);
  }});
  input.addEventListener('input', () => openModelPicker(picker, input.value));
  input.addEventListener('keydown', event => {{
    if (event.key === 'Escape') {{
      closeModelPicker(picker);
      return;
    }}
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    openModelPicker(picker);
    options.querySelector('.model-option')?.focus();
  }});

  toggle.addEventListener('mousedown', event => event.preventDefault());
  toggle.addEventListener('click', () => {{
    if (options.hidden) {{
      openModelPicker(picker);
      input.focus();
    }} else {{
      closeModelPicker(picker);
      focusModelInput(picker);
    }}
  }});

  options.addEventListener('mousedown', event => event.preventDefault());
  options.addEventListener('click', event => {{
    const option = event.target.closest('.model-option');
    if (option) chooseModel(picker, option.dataset.value);
  }});
  options.addEventListener('keydown', event => {{
    const option = event.target.closest('.model-option');
    if (!option) return;
    const choices = [...options.querySelectorAll('.model-option')];
    const index = choices.indexOf(option);
    if (event.key === 'Enter' || event.key === ' ') {{
      event.preventDefault();
      chooseModel(picker, option.dataset.value);
    }} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {{
      event.preventDefault();
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      choices[(index + offset + choices.length) % choices.length]?.focus();
    }} else if (event.key === 'Escape') {{
      event.preventDefault();
      closeModelPicker(picker);
      focusModelInput(picker);
    }}
  }});
}}

for (const picker of modelPickers) bindModelPicker(picker);
document.addEventListener('sweetiebot:model-picker-added', event => bindModelPicker(event.detail));

document.addEventListener('pointerdown', event => {{
  for (const picker of modelPickers) {{
    if (!picker.contains(event.target)) closeModelPicker(picker);
  }}
}});

function updateModelRows() {{
  for (const button of document.querySelectorAll('.download-model')) {{
    const input = document.getElementById(button.dataset.model);
    const status = document.querySelector('.model-status[data-model="' + button.dataset.model + '"]');
    if (button.dataset.busy) continue;
    const installed = installedModels.map(normalizeModel).includes(normalizeModel(input.value.trim()));
    status.textContent = !input.value.trim() ? 'Choose a model' : installed ? 'Installed locally' : 'Not installed — download to finish setup';
    button.disabled = installed || !input.value.trim();
    button.textContent = installed ? 'Installed' : 'Download';
  }}
}}
for (const button of document.querySelectorAll('.download-model')) {{
  document.getElementById(button.dataset.model).addEventListener('input', updateModelRows);
  button.addEventListener('click', async () => {{
    const input = document.getElementById(button.dataset.model);
    const status = document.querySelector('.model-status[data-model="' + button.dataset.model + '"]');
    button.dataset.busy = 'true'; button.disabled = true; input.disabled = true;
    const saveButton = document.querySelector('button[value="save"]');
    if (saveButton) saveButton.disabled = true;
    try {{
      status.textContent = 'Starting download…';
      const response = await fetch('/pull' + location.search, {{method: 'POST', body: new URLSearchParams({{model: input.value}})}});
      if (!response.ok) throw new Error((await response.json()).error);
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = ''; let success = false;
      while (true) {{
        const {{value, done}} = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), {{stream: !done}});
        const lines = buffer.split('\\n'); buffer = lines.pop();
        for (const line of lines) {{
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.error) throw new Error(event.error);
          status.textContent = event.total ? 'Downloading ' + Math.round(100 * (event.completed || 0) / event.total) + '%' : event.status === 'success' ? 'Installed locally' : 'Preparing model…';
          success ||= event.status === 'success';
        }}
        if (done) break;
      }}
      if (!success) throw new Error('Download interrupted. Retry to resume.');
      const list = await fetch('/models' + location.search).then(r => r.json());
      installedModels = list.models;
      for (const picker of modelPickers) {{
        if (!picker.querySelector('.model-options').hidden) renderModelOptions(picker);
      }}
      delete button.dataset.busy;
      updateModelRows();
    }} catch (error) {{ status.textContent = 'Could not download: ' + error.message; button.disabled = false; }}
    finally {{
      delete button.dataset.busy; input.disabled = false;
      if (saveButton) saveButton.disabled = !!document.querySelector('.download-model[data-busy]');
    }}
  }});
}}
updateModelRows();

{WELCOME_SCRIPT}
const settingsServerInstance = {instance_json};
if (settingsServerInstance) {{
  setInterval(async () => {{
    try {{
      const response = await fetch('/health' + location.search, {{cache: 'no-store'}});
      if (!response.ok) return;
      const status = await response.json();
      if (status.instance && status.instance !== settingsServerInstance) {{
        location.reload();
        return;
      }}
      // Respect in-progress edits while reflecting changes made in VS Code itself.
      if (!autosaveTimer && saveStatus.textContent === 'Saved') {{
        for (const [name, value] of Object.entries(status.windowSettings || {{}})) {{
          const input = settingsForm.elements.namedItem(name);
          if (input && input !== document.activeElement) {{
            if (input.type === 'checkbox' && typeof value === 'boolean') input.checked = value;
            else if (typeof value === 'string') {{
              input.value = value;
              if (name === 'windowHeading') window.refreshHeadingEditor?.(value);
            }}
          }}
        }}
      }}
    }} catch {{
      // The extension may be reloading. Keep the page and retry the same stable URL.
    }}
  }}, 1500);
}}
</script>
</main></body></html>"""


def extension_settings_payload(settings: dict[str, bool | str], *, push_changed: bool = True) -> dict[str, object]:
    payload = {
        # Keep legacy URL settings readable for migration, but never write them
        # from Magic Settings: the shared service has a fixed endpoint.
        group: {key: settings[name] for key, name in names.items()
                if name != "workspaceSearchOllamaUrl"}
        for group, names in VSCODE_SETTINGS.items()
    }
    # The layout form always serializes a checkbox value (including a hidden
    # control's implicit "none"). Only user edits may change checkout permission.
    if not push_changed:
        payload.pop("gitSettings", None)
    for key in ("resultLimit", "maxFiles"):
        payload["workspaceSearch"][key] = int(settings[VSCODE_SETTINGS["workspaceSearch"][key]])
    payload["workspaceSearch"]["maxFileSizeMB"] = float(settings["workspaceSearchMaxFileSizeMB"])
    payload["vscodeSettings"]["prewarmModels"] = parse_prewarm_models(str(settings["prewarmModels"]))
    payload["vscodeSettings"]["pullRequestRefreshIntervalSeconds"] = int(settings["pullRequestRefreshIntervalSeconds"])
    for key in ("ponyReviewMaxTurns", "ponyReviewDeadlineMinutes"):
        payload["vscodeSettings"][key] = int(settings[key])
    for key in ("mergeSidebarWidthPercent", "mergeTimelineHeightPercent", "mergeRefreshIntervalSeconds", "githubRateLimitCooldownSeconds", "preparedWorktreesPerRepository", "preparedWorktreeIdleMinutes"):
        payload["vscodeSettings"][key] = int(settings[key])
    return payload


def apply_vscode_settings(current, payload):
    for group, names in VSCODE_SETTINGS.items():
        for key, name in names.items():
            if key in payload.get(group, {}):
                value = payload[group][key]
                if name == "prewarmModels":
                    # Mirror the runtime's accepted startup list, never a workspace override.
                    value = "\n".join(list(dict.fromkeys(
                        model for model in value if valid_prewarm_model(model)
                    ))[:3]) if isinstance(value, list) else ""
                current[name] = value
    if current.get("postCommitAction") not in {"none", "push"}:
        current["postCommitAction"] = "none"


def _result_page(saved: bool) -> str:
    title = "Configuration saved" if saved else "Configuration cancelled"
    detail = "Return to the terminal to continue." if saved else "No settings were changed."
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title><style>body{{margin:0;background:#0d1117;color:#f0f6fc;font:16px system-ui;display:grid;min-height:100vh;place-items:center}}main{{text-align:center;padding:32px}}p{{color:#8b949e}}</style></head><body><main><h1>{title}</h1><p>{detail} You may close this tab.</p></main></body></html>"""


def _manual_rebuild() -> dict:
    """Run the explicit installer without changing the automatic-repair preference."""
    root = importaliases.script_directory(__file__)
    candidates = (root / "codex-customizations" / "scripts" / "repair.py", root / "repair.py")
    script = next((candidate for candidate in candidates if candidate.is_file()), None)
    if script is None:
        raise RuntimeError("The bundled repair installer is missing.")
    try:
        result = subprocess.run(
            [sys.executable, str(script), "--rebuild"],
            cwd=Path.home(), capture_output=True, text=True, timeout=900, check=False,
        )
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("The rebuild exceeded 15 minutes. Check the installer logs.") from error
    except OSError as error:
        raise RuntimeError(f"Could not start the repair installer: {error}") from error
    if result.returncode != 0:
        lines = (result.stderr or result.stdout).strip().splitlines()
        detail = lines[-1][:240] if lines else "Check the installer output."
        raise RuntimeError(f"Installer exited with status {result.returncode}: {detail}")
    restart_required = "Browser session changes require a full VS Code quit and restart" in result.stdout
    revision = read_build_revision()
    summary = f"Rebuilt Sweetiebot {revision[:8]}." if revision else "Rebuild complete."
    action = (
        "Fully quit VS Code (Cmd+Q), then reopen it to apply browser session changes. Reload Window is not sufficient."
        if restart_required else
        "Run Developer: Reload Window in VS Code to apply it."
    )
    return {"message": f"{summary} {action}", "summary": summary, "restartRequired": restart_required}


def run_configurator(
    current: dict[str, object],
    action_label: str = "Done",
    *,
    open_browser: bool = True,
    port: int = 0,
    token: str | None = None,
    parent_pid: int | None = None,
    keybindings_file: Path | None = None,
) -> bool:
    token = token or secrets.token_urlsafe(24)
    server_instance = secrets.token_urlsafe(12)
    outcome: dict[str, bool | None] = {"saved": None}
    session_settings = dict(current)
    hotkey_lock = threading.Lock()
    app_lock = threading.Lock()
    ai_setup_lock = threading.Lock()
    rebuild_lock = threading.Lock()
    rebuild_status = {"running": False, "finished": False, "error": False, "message": ""}

    def rebuild_worker() -> None:
        restart_required = False
        try:
            result = _manual_rebuild()
            message = result["message"]
            restart_required = result["restartRequired"]
            failed = False
        except Exception as error:
            message = f"Rebuild failed: {error}"
            failed = True
        with rebuild_lock:
            if not failed and not restart_required and parent_pid is not None:
                message = f"{result['summary']} Reloading this VS Code window…"
            rebuild_status.update(running=False, finished=True, error=failed, message=message,
                                  restartRequired=restart_required)
        if not failed and parent_pid is not None:
            # The owning extension host reloads only its own VS Code window.
            # Failed rebuilds keep the settings page and error visible.
            print(json.dumps({"rebuildComplete": True, "restartRequired": restart_required}), flush=True)

    class Handler(BaseHTTPRequestHandler):
        def _send(self, content: str, status: int = 200) -> None:
            body = content.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, payload: dict, status: int = 200) -> None:
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _authorized(self) -> bool:
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            return secrets.compare_digest(query.get("token", [""])[0], token)

        def do_GET(self) -> None:
            if not self._authorized():
                self._send("<h1>Not found</h1>", 404)
                return
            path = urllib.parse.urlsplit(self.path).path
            if path == "/rebuild-status":
                with rebuild_lock:
                    status = dict(rebuild_status)
                self._send_json(status)
                return
            if path == "/health":
                self._send_json({
                    "instance": server_instance,
                    "windowSettings": {
                        name: session_settings.get(name, "")
                        for name in ("windowHeading", "windowName", "windowShowModifiedStatus", "windowShowPushingStatus")
                    },
                })
                return
            if path == "/github-apps":
                self._send_json(app_status())
                return
            if path == "/diagnostics":
                self._send_json(read_diagnostics())
                return
            if path == "/models":
                names, status = fetch_ollama_models()
                self._send_json({"models": names, "status": status})
                return
            if path in ("/sensitive-scan-models", "/sensitive-scan-vision-models"):
                from ai_commit import configured_ollama_endpoint
                try:
                    client = LocalOllama(configured_ollama_endpoint())
                    names = client.models("vision") if path.endswith("-vision-models") else client.models()
                except (ContextUnavailable, OSError, TypeError):
                    names = []
                self._send_json({"models": names})
                return
            names, status = fetch_ollama_models()
            try:
                hotkey = read_commit_hotkey(keybindings_file) if keybindings_file else None
            except (OSError, ValueError):
                hotkey = None
            try:
                codex_hotkey = read_commit_hotkey(
                    keybindings_file, "sweetiebot.commitWithCodex"
                ) if keybindings_file else None
            except (OSError, ValueError):
                codex_hotkey = None
            self._send(render_form(
                session_settings,
                names,
                status,
                token,
                action_label,
                finish_on_save=open_browser,
                server_instance=server_instance,
                commit_hotkey=hotkey,
                codex_commit_hotkey=codex_hotkey,
            ))

        def do_POST(self) -> None:
            if not self._authorized():
                self._send("<h1>Not found</h1>", 404)
                return
            if (urllib.parse.urlsplit(self.path).path.startswith(("/github-apps/", "/ai-review/", "/diagnostics/cancel-inference"))
                    or urllib.parse.urlsplit(self.path).path in ("/kefania-setup/open", "/inference-manager/restart",
                        "/panel-artwork-upload", "/panel-artwork-reset")):
                expected = f"http://127.0.0.1:{self.server.server_port}"
                if self.headers.get("Origin") != expected or self.headers.get("Host") != expected[7:]:
                    self._send_json({"error": "Invalid settings origin."}, 403)
                    return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send("<h1>Invalid request</h1>", 400)
                return
            path = urllib.parse.urlsplit(self.path).path
            max_length = (COAUTHOR_ICON_UPLOAD_LIMIT if path == "/coauthor-icon-upload"
                          else STICKER_UPLOAD_LIMIT if path == "/sticker-upload"
                          else codex_panel_artwork.MAX_ARTWORK_BYTES if path == "/panel-artwork-upload" else MAX_FORM_BYTES)
            if length < 0 or length > max_length:
                self._send_json({"error": "Request too large."}, 413)
                return
            data = self.rfile.read(length)
            if path == "/inference-manager/restart":
                if data:
                    self._send_json({"error": "Unexpected restart request body."}, 400)
                    return
                try:
                    inference_ipc.restart_manager()
                except (inference_ipc.IPCError, OSError):
                    self._send_json({"error": "Restart was not acknowledged. Open Settings from the manager’s VS Code launch tree and check the manager before retrying."}, 409)
                    return
                self._send_json({"accepted": True}, 202)
                return
            if path == "/diagnostics/cancel-inference":
                if length > 128 or self.headers.get("Content-Type") != "application/json":
                    self._send_json({"error": "Invalid cancellation request."}, 400)
                    return
                try:
                    payload = json.loads(data)
                    if not isinstance(payload, dict) or set(payload) != {"requestId"}:
                        raise ValueError("Invalid cancellation request.")
                    accepted = cancel_inference_request(payload["requestId"])
                except (ValueError, UnicodeError):
                    self._send_json({"error": "Invalid cancellation request."}, 400)
                    return
                except OSError:
                    self._send_json({"error": "Cancellation control unavailable."}, 503)
                    return
                self._send_json({"cancelRequested": accepted}, 200 if accepted else 409)
                return
            if path == "/kefania-setup/open":
                try:
                    self._send_json(_open_kefania_setup())
                except RuntimeError as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path == "/codex-permissions":
                if parent_pid is None:
                    self._send_json({"error": "Open Magic Settings from VS Code to change Codex permissions."}, 409)
                    return
                print(json.dumps({"codexPermissions": True}), flush=True)
                self._send_json({"opened": True})
                return
            if path == "/sticker-upload":
                # Reject cross-origin requests; the token is required as well.
                origin = self.headers.get("Origin")
                if origin and origin != f"http://127.0.0.1:{self.server.server_port}":
                    self._send_json({"error": "Invalid origin."}, 403)
                    return
                try:
                    codex_sticker.save_sticker(data)
                    self._send_json({"saved": True})
                except (OSError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path == "/sticker-reset":
                try:
                    codex_sticker.clear_sticker()
                    self._send_json({"saved": True})
                except (OSError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path in ("/panel-artwork-upload", "/panel-artwork-reset"):
                try:
                    if path == "/panel-artwork-upload":
                        if self.headers.get("Content-Type") != "application/octet-stream":
                            raise ValueError("Choose a local raster image file.")
                        codex_panel_artwork.save_artwork(data)
                    else:
                        if data:
                            raise ValueError("Unexpected reset request body.")
                        codex_panel_artwork.clear_artwork()
                    self._send_json({"saved": True})
                except (OSError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path in ("/coauthor-icon-upload", "/coauthor-icon-reset"):
                origin = self.headers.get("Origin")
                if origin and origin != f"http://127.0.0.1:{self.server.server_port}":
                    self._send_json({"error": "Invalid origin."}, 403)
                    return
                try:
                    if path == "/coauthor-icon-upload":
                        codex_button_icon.save_icon(data)
                    else:
                        codex_button_icon.clear_icon()
                    self._send_json({"saved": True})
                except (OSError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            values = urllib.parse.parse_qs(data.decode("utf-8"), keep_blank_values=True)
            if urllib.parse.urlsplit(self.path).path == "/sync-window-settings":
                # The live VS Code user configuration is authoritative for these fields.
                names = ("windowHeading", "windowName")
                statuses = ("windowShowModifiedStatus", "windowShowPushingStatus")
                if any(len(values.get(name, [])) != 1 or
                       len(values[name][0]) > 4096 or
                       "\n" in values[name][0] or "\r" in values[name][0]
                       for name in names) or any(values.get(name) not in (["true"], ["false"])
                                                 for name in statuses):
                    self._send_json({"error": "Invalid window settings."}, 400)
                    return
                session_settings.update({name: values[name][0] for name in names})
                session_settings.update({name: values[name][0] == "true" for name in statuses})
                self._send_json({"synced": True})
                return
            if urllib.parse.urlsplit(self.path).path == "/rebuild":
                with rebuild_lock:
                    if rebuild_status["running"]:
                        self._send_json({"error": "A rebuild is already running."}, 409)
                        return
                    rebuild_status.update(running=True, finished=False, error=False, message="Rebuilding Sweetiebot…")
                    threading.Thread(target=rebuild_worker, daemon=True).start()
                self._send_json({"started": True})
                return
            if urllib.parse.urlsplit(self.path).path == "/pull":
                started = False
                try:
                    name = model_tag(values.get("model", [""])[0])
                    with ollama_request("/api/pull", {"model": name, "stream": True}, timeout=3600) as response:
                        self.send_response(200)
                        self.send_header("Content-Type", "application/x-ndjson")
                        self.send_header("Cache-Control", "no-store")
                        self.end_headers()
                        started = True
                        for line in response:
                            self.wfile.write(line)
                            self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass
                except Exception as error:
                    if not started:
                        self._send_json({"error": str(error)}, 400)
                    else:
                        self.wfile.write(b'{"error":"Download interrupted. Retry the download."}\n')
                return
            path = urllib.parse.urlsplit(self.path).path
            if path == "/ai-review/setup":
                if not ai_setup_lock.acquire(blocking=False):
                    self._send_json({"error": "GitHub sign-in is already in progress."}, 409)
                    return
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()

                    def report(event: dict) -> None:
                        self.wfile.write((json.dumps(event) + "\n").encode())
                        self.wfile.flush()

                    try:
                        report(setup_ai_reviewer(values.get("account", [""])[0].strip(), report))
                    except (ValueError, RuntimeError) as error:
                        report({"error": str(error)})
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    except (subprocess.SubprocessError, OSError):
                        report({"error": "GitHub CLI could not complete sign-in. Try setup again."})
                except (BrokenPipeError, ConnectionResetError):
                    pass
                finally:
                    ai_setup_lock.release()
                return
            if path == "/ai-review/check":
                try:
                    self._send_json(check_ai_reviewer(values.get("account", [""])[0].strip()))
                except (RuntimeError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path.startswith("/github-apps/"):
                try:
                    with app_lock:
                        if path == "/github-apps/save":
                            result = save_app(values)
                        elif path == "/github-apps/mode":
                            result = save_mode(values.get("mode", [""])[0])
                        elif path == "/github-apps/check":
                            result = check_connection(values.get("role", [""])[0], values.get("repository", [""])[0])
                        else:
                            self._send_json({"error": "Unknown App action."}, 404)
                            return
                    self._send_json(result)
                except (RuntimeError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                except Exception:
                    self._send_json({"error": "App setup could not complete. Check local Git and Keychain access."}, 400)
                return
            if path == "/commit-hotkey":
                if not keybindings_file:
                    self._send_json({"error": "Open Settings through VS Code to edit shortcuts."}, 409)
                    return
                try:
                    with hotkey_lock:
                        key = update_commit_hotkey(
                            keybindings_file, values.get("key", [""])[0],
                            values.get("command", ["sweetiebot.commit"])[0],
                        )
                    self._send_json({"saved": True, "key": key})
                except (OSError, RuntimeError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path == "/configure-signing-key":
                try:
                    fingerprint = values.get("fingerprint", [""])[0]
                    configured = configure_signing_key(fingerprint)
                    self._send_json({"message": f"Git signing key set to {configured[-16:]}.", "reload": True})
                except (RuntimeError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path == "/generate-signing-key":
                try:
                    fingerprint = generate_signing_key()
                    self._send_json({"message": f"Created and selected signing key {fingerprint[-16:]}.", "reload": True})
                except (RuntimeError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path == "/open-signing-key-manager":
                try:
                    manager = open_signing_key_manager()
                    self._send_json({"message": f"Opened {manager}.", "reload": False})
                except (RuntimeError, ValueError) as error:
                    self._send_json({"error": str(error)}, 400)
                return
            if path == "/autosave":
                parsed = {}
                try:
                    parsed = parse_submission(values)
                    save_settings(parsed)
                    save_commit_instructions(values.get("commitInstructions", [""])[0])
                except (RuntimeError, ValueError) as error:
                    self._send_json({"saved": False, "error": str(error)}, 400)
                    return
                session_settings.update(parsed)
                if not open_browser:
                    print(json.dumps(extension_settings_payload(
                        parsed, push_changed=values.get("pushPreferenceChanged") == ["true"]
                    )), flush=True)
                self._send_json({"saved": True})
                return
            if values.get("action", [""])[0] == "cancel":
                outcome["saved"] = False
                self._send(_result_page(False))
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            parsed = {}
            try:
                parsed = parse_submission(values)
                if open_browser:
                    validate_models(parsed)
                save_settings(parsed)
                save_commit_instructions(values.get("commitInstructions", [""])[0])
            except (RuntimeError, ValueError) as error:
                if not open_browser:
                    self._send_json({"saved": False, "error": str(error)}, 400)
                    return
                names, status = fetch_ollama_models()
                submitted = dict(session_settings)
                submitted.update(parsed)
                self._send(render_form(
                    submitted,
                    names,
                    status,
                    token,
                    action_label,
                    str(error),
                    server_instance=server_instance,
                ), 400)
                return
            session_settings.update(parsed)
            outcome["saved"] = True
            if not open_browser:
                print(json.dumps(extension_settings_payload(
                    parsed, push_changed=values.get("pushPreferenceChanged") == ["true"]
                )), flush=True)
            if open_browser:
                self._send(_result_page(True))
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            else:
                self._send_json({"saved": True})

        def log_message(self, _format: str, *_args: object) -> None:
            return

    class SettingsHTTPServer(ThreadingHTTPServer):
        allow_reuse_address = True

    server = SettingsHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{server.server_port}/?token={urllib.parse.quote(token)}"
    if open_browser:
        print(f"Sweetiebot SCM configurator: {url}")
        if not webbrowser.open(url):
            print("Open the URL above in a browser.")
    else:
        print(json.dumps({"url": url}), flush=True)
    stopped = threading.Event()
    if parent_pid:
        from sweetiebot_async_commit import alive

        def watch_parent():
            while not stopped.wait(1):
                if not alive(parent_pid):
                    server.shutdown()
                    return
        threading.Thread(target=watch_parent, daemon=True).start()
    try:
        server.serve_forever(poll_interval=0.1)
    except KeyboardInterrupt:
        print("\nConfiguration cancelled.")
    finally:
        stopped.set()
        server.server_close()
    return outcome["saved"] is True


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-browser", action="store_true", help="Send the URL to the calling extension.")
    parser.add_argument("--vscode-settings", help="Current feature preferences supplied by the companion extension.")
    parser.add_argument("--keybindings-file", type=Path, help="VS Code user/profile keybindings.json supplied by the extension.")
    parser.add_argument("--port", type=int, default=0, help="Reuse a stable localhost port for the settings page.")
    parser.add_argument("--token", help="Reuse the settings page authentication token.")
    parser.add_argument("--parent-pid", type=int, help="Stop when the owning extension host exits.")
    parser.add_argument(
        "--open-panel-on-startup",
        choices=("true", "false"),
        help="Current VS Code user setting supplied by the companion extension.",
    )
    args = parser.parse_args()
    current = load_settings()
    if args.vscode_settings is not None:
        apply_vscode_settings(current, json.loads(args.vscode_settings))
    if args.open_panel_on_startup is not None:
        current["openPanelOnStartup"] = args.open_panel_on_startup == "true"
    if args.port < 0 or args.port > 65535:
        parser.error("--port must be between 0 and 65535")
    if args.parent_pid is not None and args.parent_pid <= 0:
        parser.error("--parent-pid must be positive")
    run_configurator(
        current,
        open_browser=not args.no_browser,
        port=args.port,
        token=args.token,
        parent_pid=args.parent_pid,
        keybindings_file=args.keybindings_file,
    )
