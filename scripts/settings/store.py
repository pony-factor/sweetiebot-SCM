"""Global Git-backed settings shared by the Sweetiebot SCM installers and UI."""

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


import subprocess
import sys
from contextvars import ContextVar
from pathlib import Path

from platform_paths import sweetiebot_data, background_process_options
from codex_composer_layout import DEFAULT_LAYOUT_JSON as CODEX_LAYOUT_DEFAULT_JSON
from message_bar import DEFAULT_MESSAGE_BAR_LAYOUT_JSON, MESSAGE_BAR_VISIBILITY_SETTINGS, parse_message_bar_layout


DEFAULT_PLACEHOLDER_PREFIX = "hoof_"
PLACEHOLDER_PREFIX_PATTERN = r"[A-Za-z][A-Za-z0-9_-]{0,14}_"
DEFAULT_WORKBENCH_CSS_PATH = (str(sweetiebot_data() / "workbench.css") if sys.platform == "win32"
                              else "~/Library/Application Support/Sweetiebot/workbench.css")


DEFAULT_SETTINGS = {
    "branchPicker": True,
    "horizontalBranchSelector": True,
    "messageBarLayout": DEFAULT_MESSAGE_BAR_LAYOUT_JSON,
    "ponyBranch": True,
    "branchNameDisabledPacks": "pony-life,idw-comics,g5-remaining,g4-pets",
    "branchCustomNames": "",
    "branchNameImports": "[]",
    "messagePlaceholder": "Message",
    "commitButtonLabel": "Send",
    "commitAndSendButtonLabel": "Send",
    "sourceControlLabel": "Sweetiebot",
    "nativeAppUpdateMode": "default",
    "nativeExtensionAutoCheckUpdates": True,
    "nativeExtensionAutoUpdate": True,
    "automaticAppRepair": True,
    "openPanelOnStartup": True,
    "notificationPosition": "bottom-left",
    "workspaceSearchActivityBar": False,
    "workspaceSearchLabel": "EFS",
    "workspaceSearchPlaceholder": "Search your workspace…",
    "workspaceSearchAskOllama": False,
    "workspaceSearchChatModel": "",
    "workspaceSearchEmbeddingModel": "qwen3-embedding:0.6b",
    "filledButtons": False,
    "commitAndPush": True,
    "branchCleanup": True,
    "autocompleteToggle": True,
    "autoPublishToggle": True,
    "autoPublishNewBranches": False,
    "automaticBranchCleanup": True,
    "automaticWorkspaceCleanup": True,
    "stagingGroups": False,
    "caseOnlyRenameDetection": True,
    "prewarmBranchWorktrees": True,
    "preparedWorktreesPerRepository": "3",
    "replenishPreparedWorktrees": True,
    "preparedWorktreeIdleMinutes": "30",
    "promptForIndependentWorkspaceTrust": True,
    "mergePostStatusUpdates": False,
    "mergeAutoFixCi": True,
    "mergeAutoFixConflicts": False,
    "mergeConflictRunner": "ollama",
    "ollamaConflictModel": "gemma4:26b",
    "gptWebMode": "thinking",
    "gptWebThinkingEffort": "maximum",
    "mergeAutoFixCiMethod": "web",
    "pullRequestAutoRefresh": True,
    "pullRequestRefreshIntervalSeconds": "120",
    "pullRequestQuickMerge": True,
    "autoPublishPullRequests": True,
    "filterSyncCommitSummaries": True,
    "squashOmitBulletsForEmojiTitles": False,
    "squashTrailerSeparatorStyle": "underscores",
    "mergeAutoRefresh": True,
    "mergeRefreshIntervalSeconds": '120',
    "githubRateLimitCooldownSeconds": '900',
    "mergePostSummaries": False,
    "mergeShowPrCommits": True,
    "mergeTimelineTimestampMode": "hidden",
    "mergeSidebarWidthPercent": "37",
    "mergeTimelineHeightPercent": "34",
    "aiReviewAccount": "",
    "aiReviewModel": "qwen2.5-coder:7b",
    "kefaniaAutoShareCodexChat": False,
    "kefaniaUseThemeColors": True,
    "kefaniaShowCloseButton": True,
    "kefaniaCloseAfterMerge": False,
    "kefaniaCloseButtonPosition": "left",
    "ludicrousMode": False,
    "chatgptProjectUrl": "",
    "chatgptReviewProjectUrl": "",
    "ponyReviewVerify": False,
    "ponyReviewCouncil": False,
    "ponyReviewRemoteChecks": False,
    "ponyReviewLinkedContext": False,
    "ponyReviewFeedback": False,
    "ponyReviewMaxTurns": "300",
    "ponyReviewDeadlineMinutes": "120",
    "ponyReviewPublication": "confirm",
    "workspaceSearchAutoReindex": True,
    "hideSCMProgress": True,
    "singleRepositoryPerWindow": True,
    "inlineSuggestions": True,
    "postCommitAction": "none",
    "skipGitHooks": False,
    "workspaceSearchOllamaUrl": "http://127.0.0.1:11434",
    "workspaceSearchMode": "hybrid",
    "workspaceSearchResultLimit": "100",
    "workspaceSearchMaxFiles": "5000",
    "workspaceSearchMaxFileSizeMB": "10",
    "workspaceSearchExclude": "**/{.git,node_modules,dist,build,out,target,.venv,venv,__pycache__,coverage}/**",
    "codexCoauthor": True,
    "codexCoauthorName": "Codex",
    "codexCoauthorEmail": "noreply@openai.com",
    "codexCommitContext": False,
    "codexKeepAwake": True,
    "codexWindowLabel": "Codex",
    "experimentalCodexSidebar": False,
    "experimentalCodexSharedServer": False,
    "experimentalStandaloneScm": False,
    "experimentalStandaloneHistory": False,
    "hideIncomingSyncCount": False,
    "hideOutgoingSyncCount": True,
    "hideIncomingSyncArrow": False,
    "hideOutgoingSyncArrow": False,
    "incomingSyncLabel": "",
    "outgoingSyncLabel": "",
    "blankStateRefresh": True,
    "autoPullClean": True,
    "cloudRepositorySync": False,
    "cmdClickCloseOthers": False,
    "compactWindowButton": True,
    "hideBottomPanelControls": False,
    "fileIconColor": "",
    "customWorkbenchCssPath": DEFAULT_WORKBENCH_CSS_PATH,
    "newWorkspaceWindowButton": True,
    "windowHeading": "",
    "windowName": "",
    "windowShowModifiedStatus": True,
    "windowShowPushingStatus": True,
    "browserGlobeNewTab": False,
    "browserChatgptHome": False,
    "browserHomeUrl": "https://chatgpt.com/",
    "browserSessionCookieDays": "180",
    "graphOpenWorkingFile": True,
    "graphPreferOpenCommit": False,
    "gitGraphRelativeDates": False,
    "aiCommit": True,
    "aiBackend": "ollama",
    "aiCoremlModel": "qwen3.5-2b",
    "aiCoremlLowMemoryModel": "qwen3.5-0.8b",
    "aiCoremlCommand": "~/Library/Application Support/Sweetiebot/ANE/sweetiebot-ane",
    "placeholderPrefix": DEFAULT_PLACEHOLDER_PREFIX,
    "aiDetailedCommitStyle": False,
    "aiTitleExplanations": False,
    "aiCommitFallback": True,
    "aiCommitRequestTimeoutSeconds": "45",
    "aiCommitAttempts": "3",
    "normalizeStagedWhitespace": True,
    "spellcheckManualCommit": False,
    "draftSpellcheckAction": "automatic",
    "draftSpellcheckDelaySeconds": "1.5",
    "draftSpellcheckStyle": "spelling",
    "draftSpellcheckVocabulary": "",
    "draftSpellcheckGuidance": "",
    "draftCommitEmoji": False,
    "postCommitSpellcheck": False,
    "sensitiveScan": False,
    "sensitiveScanModel": "",
    "sensitiveScanVisionModel": "",
    "sensitiveContentPolicies": "{}",
    "inkwellCheckout": "~/GitHub/pony-factor/inkwell-SO",
    "spellcheckChangesEmoji": True,
    "spellcheckDateFormat": "preserve",
    "aiDefaultBranchDescription": True,
    "aiEmojiPriorityRules": True,
    "aiCommitModel": "qwen2.5-coder:7b",
    "spellcheckModel": "qwen2.5:3b",
    "spellcheckThinkingEffort": "default",
    "aiCommitLowMemoryModel": "qwen2.5-coder:3b",
    "aiLowMemoryGiB": "4",
    "aiSystemMemoryReserveMiB": "4096",
    "inferencePriorityCommit": "default",
    "inferencePrioritySearch": "default",
    "inferencePriorityReview": "default",
    "inferencePriorityPrivacy": "default",
    "inferencePriorityInkwell": "default",
    "inferencePrioritySettings": "default",
    "prewarmModels": "",
    "aiModelPicker": True,
    "mcpPullRequest": True,
    "prWarningHighlights": False,
    "mcpPrServer": "codex-drafter",
    "mcpPrTool": "github_create_pull_request",
    "codexUsageResetCountdown": False,
    "codexContinueAtReset": False,
    "codexRateLimitSticker": True,
    "codexHideUsageResetTimes": False,
    "codexUsagePieIndicator": True,
    "codexCloudTasks": False,
    "codexResetTimePieIndicator": False,
    "codexHidePromotions": False,
    "codexHideDictation": False,
    "codexAlwaysIdeContext": True,
    "codexShortModelLabels": False,
    "codexHideChatTimestamps": False,
    "codexShowCannon": False,
    "codexComposerLayout": CODEX_LAYOUT_DEFAULT_JSON,
    "codexFlatComposer": False,
    "codexHideAccessLabel": False,
    "codexInlineLocation": True,
    "codexShowQueuedDelete": True,
    "codexShowQueuePause": False,
    "codexInlineQueuedEditing": True,
    "codexClipboardSubmit": True,
    "codexInterruptOnSendClick": True,
    "codexSendWing": True,
    "codexSendBackground": "",
    "codexNewChatDotColor": "",
    "codexSendForeground": "",
    "codexComposerLabelColor": "",
    "codexDropAccent": "",
    "codexNewChatPlaceholder": "",
    "codexFollowUpPlaceholder": "",
    "defaultBranch": "main",
    "remote": "origin",
    "pullRemote": "auto",
}


def _global_config(*args):
    return subprocess.run(
        ["git", "config", "--global", *args],
        capture_output=True, text=True, encoding="utf-8", cwd=Path.home(),
        **background_process_options(),
    )


_settings_snapshot = ContextVar("settings_snapshot", default=None)


def _read_global_setting(key, *options):
    snapshot = _settings_snapshot.get()
    if snapshot is not None:
        lookup = key.lower()
        if lookup not in snapshot and lookup.startswith("sweetiebot."):
            lookup = "scm-toolkit." + lookup[len("sweetiebot."):]
        if lookup not in snapshot:
            return subprocess.CompletedProcess([], 1, "", "")
        value = snapshot[lookup]
        if not options:
            return subprocess.CompletedProcess([], 0, value or "", "")
        if value is None or value.lower() in ("true", "yes", "on", "1"):
            return subprocess.CompletedProcess([], 0, "true", "")
        if value.lower() in ("false", "no", "off", "0", ""):
            return subprocess.CompletedProcess([], 0, "false", "")
    result = _global_config(*options, "--get", key)
    # Read-only validation and the configurator preview must also work before
    # the installer has migrated the user's preferences.
    if result.returncode == 1 and key.startswith("sweetiebot."):
        result = _global_config(*options, "--get", "scm-toolkit." + key[len("sweetiebot."):])
    return result


def migrate_legacy_git_settings():
    """Move effective scalar preferences, retaining explicit canonical values.

    Copy all missing preferences before deleting any old keys. Git reports the
    origin of each value so cleanup works with both global config locations.
    """
    result = _global_config("--null", "--show-origin", "--get-regexp", r"^scm-toolkit\.")
    if result.returncode == 1:
        return
    if result.returncode != 0:
        raise RuntimeError("Unable to inspect legacy Git settings: " + result.stderr.strip())

    fields = result.stdout.split("\0")
    if fields[-1] != "" or (len(fields) - 1) % 2:
        raise RuntimeError("Unexpected legacy Git configuration format.")
    values = {}
    origins = set()
    for origin, entry in zip(fields[0:-1:2], fields[1:-1:2]):
        key, separator, value = entry.partition("\n")
        if not origin.startswith("file:") or not key.startswith("scm-toolkit."):
            raise RuntimeError("Unexpected legacy Git configuration origin.")
        values[key] = value if separator else "true"
        origins.add((origin[len("file:"):], key))

    for key, value in values.items():
        canonical = "sweetiebot." + key[len("scm-toolkit."):]
        existing = _global_config("--get", canonical)
        if existing.returncode == 0:
            continue
        if existing.returncode != 1:
            raise RuntimeError(f"Unable to inspect {canonical}: {existing.stderr.strip()}")
        saved = _global_config("--replace-all", canonical, value)
        if saved.returncode != 0:
            raise RuntimeError(f"Unable to migrate {canonical}: {saved.stderr.strip()}")

    for filename, key in sorted(origins):
        removed = subprocess.run(
            ["git", "config", "--file", filename, "--unset-all", key],
            capture_output=True, text=True, encoding="utf-8", cwd=Path.home(),
            **background_process_options(),
        )
        if removed.returncode not in (0, 5):
            raise RuntimeError(f"Unable to remove migrated {key}: {removed.stderr.strip()}")


def read_git_bool(key, default):
    try:
        result = _read_global_setting(key, "--type=bool")
    except FileNotFoundError:
        return default

    if result.returncode == 1:
        return default
    if result.returncode != 0:
        raise RuntimeError(f"Unable to read global Git config key {key}: {result.stderr.strip()}")
    return result.stdout.strip() == "true"


def read_git_string(key, default, preserve_empty=False):
    try:
        result = _read_global_setting(key)
    except FileNotFoundError:
        return default

    if result.returncode == 1:
        return default
    if result.returncode != 0:
        raise RuntimeError(f"Unable to read global Git config key {key}: {result.stderr.strip()}")
    value = result.stdout.strip()
    return value if value or preserve_empty else default


def resolve_workbench_css_path(value):
    if not value:
        return None
    path = Path.home() / value[2:] if value.startswith("~/") else Path(value)
    if not path.is_absolute() or path.suffix.lower() != ".css":
        raise ValueError("Enter an absolute path or a path starting with ~/ to a .css file.")
    return path


def load_settings():
    # Avoid hundreds of Git for Windows process launches per settings refresh.
    if sys.platform != "win32":
        return _load_settings()
    try:
        result = _global_config("--null", "--list")
    except FileNotFoundError:
        return _load_settings()
    if result.returncode:
        return _load_settings()
    values = {}
    for record in result.stdout.split("\0"):
        key, separator, value = record.partition("\n")
        if key:
            values[key.lower()] = value if separator else None
    token = _settings_snapshot.set(values)
    try:
        return _load_settings()
    finally:
        _settings_snapshot.reset(token)


def _load_settings():
    settings = {}
    for name, default in DEFAULT_SETTINGS.items():
        git_key = SETTING_KEYS[name]
        if name == "messagePlaceholder":
            value = read_git_string(git_key, None, preserve_empty=True)
            if value is None:
                value = "Message" if read_git_bool("sweetiebot.short-placeholder", True) else ""
            settings[name] = value
        elif isinstance(default, bool):
            settings[name] = read_git_bool(git_key, default)
        else:
            settings[name] = read_git_string(
                git_key,
                default,
                preserve_empty=name in {
                    "branchNameDisabledPacks", "customWorkbenchCssPath",
                    # An explicit empty optional model is a user selection, not
                    # permission to substitute a future shared backend default.
                    "workspaceSearchChatModel", "sensitiveScanModel",
                    "sensitiveScanVisionModel",
                },
            )
    for name in settings:
        if name.startswith("inferencePriority") and settings[name] not in {
            "default", "interactive", "normal", "background",
        }:
            settings[name] = "default"
    # Honor an existing right-hand preference until the user saves a dropdown choice.
    new_position = read_git_string(SETTING_KEYS["kefaniaCloseButtonPosition"], None)
    if new_position is None:
        settings["kefaniaCloseButtonPosition"] = (
            "left" if read_git_bool("sweetiebot.kefania-close-button-left", True) else "right"
        )
    elif new_position not in {"left", "middle", "right"}:
        settings["kefaniaCloseButtonPosition"] = "left"
    if settings["squashTrailerSeparatorStyle"] not in {"underscores", "hyphens", "none"}:
        settings["squashTrailerSeparatorStyle"] = "underscores"
    if settings["postCommitAction"] not in {"none", "push"}:
        settings["postCommitAction"] = "none"
    # Represent legacy disabled buttons in the layout so the editor reflects
    # existing preferences before its first save.
    try:
        layout = parse_message_bar_layout(settings["messageBarLayout"])
    except ValueError:
        return settings
    changed = False
    if settings["commitAndPush"] and not any("push" in items for items in layout.values()):
        layout["after"].insert(0, "push")
        changed = True
    disabled = {item for name, item in MESSAGE_BAR_VISIBILITY_SETTINGS.items() if not settings[name]}
    if not settings["branchPicker"]:
        disabled.update(("sync", "home"))
    if changed or any(item in disabled for items in layout.values() for item in items):
        import json
        settings["messageBarLayout"] = json.dumps({
            zone: [item for item in items if item not in disabled]
            for zone, items in layout.items()
        }, separators=(",", ":"))
    return settings


def persist_message_bar_layout(settings):
    """Pin the initial layout so future default changes do not reorder it."""
    key = SETTING_KEYS["messageBarLayout"]
    if read_git_string(key, None, preserve_empty=True) is not None:
        return
    result = subprocess.run(
        ["git", "config", "--global", key, str(settings["messageBarLayout"])],
        capture_output=True, text=True, encoding="utf-8", cwd=Path.home(),
        **background_process_options(),
    )
    if result.returncode != 0:
        raise RuntimeError("Unable to save the message bar layout: " + result.stderr.strip())


SETTING_KEYS = {
    "branchPicker": "sweetiebot.branch-picker",
    "horizontalBranchSelector": "sweetiebot.horizontal-branch-selector",
    "messageBarLayout": "sweetiebot.message-bar-layout",
    "ponyBranch": "sweetiebot.pony-branch",
    "branchNameDisabledPacks": "sweetiebot.branch-name-disabled-packs",
    "branchCustomNames": "sweetiebot.branch-custom-names",
    "branchNameImports": "sweetiebot.branch-name-imports",
    "messagePlaceholder": "sweetiebot.message-placeholder",
    "commitButtonLabel": "sweetiebot.commit-button-label",
    "commitAndSendButtonLabel": "sweetiebot.commit-and-send-button-label",
    "sourceControlLabel": "sweetiebot.source-control-label",
    "nativeAppUpdateMode": "sweetiebot.native-app-update-mode",
    "nativeExtensionAutoCheckUpdates": "sweetiebot.native-extension-auto-check-updates",
    "nativeExtensionAutoUpdate": "sweetiebot.native-extension-auto-update",
    "automaticAppRepair": "sweetiebot.automatic-app-repair",
    "openPanelOnStartup": "sweetiebot.open-panel-on-startup",
    "notificationPosition": "sweetiebot.notification-position",
    "workspaceSearchActivityBar": "sweetiebot.workspace-search-activity-bar",
    "workspaceSearchLabel": "sweetiebot.workspace-search-label",
    "workspaceSearchPlaceholder": "sweetiebot.workspace-search-placeholder",
    "workspaceSearchAskOllama": "sweetiebot.workspace-search-ask-ollama",
    "workspaceSearchChatModel": "sweetiebot.workspace-search-chat-model",
    "workspaceSearchEmbeddingModel": "sweetiebot.workspace-search-embedding-model",
    "filledButtons": "sweetiebot.filled-buttons",
    "commitAndPush": "sweetiebot.commit-and-push",
    "branchCleanup": "sweetiebot.branch-cleanup",
    "autocompleteToggle": "sweetiebot.autocomplete-toggle",
    "autoPublishToggle": "sweetiebot.auto-publish-toggle",
    "autoPublishNewBranches": "sweetiebot.auto-publish-new-branches",
    "automaticBranchCleanup": "sweetiebot.automatic-branch-cleanup",
    "automaticWorkspaceCleanup": "sweetiebot.automatic-workspace-cleanup",
    "stagingGroups": "sweetiebot.staging-groups",
    "caseOnlyRenameDetection": "sweetiebot.case-only-rename-detection",
    "prewarmBranchWorktrees": "sweetiebot.prewarm-branch-worktrees",
    "preparedWorktreesPerRepository": "sweetiebot.prepared-worktrees-per-repository",
    "replenishPreparedWorktrees": "sweetiebot.replenish-prepared-worktrees",
    "preparedWorktreeIdleMinutes": "sweetiebot.prepared-worktree-idle-minutes",
    "promptForIndependentWorkspaceTrust": "sweetiebot.prompt-for-independent-workspace-trust",
    "mergePostStatusUpdates": "sweetiebot.merge-post-status-updates",
    "mergeAutoFixCi": "sweetiebot.merge-auto-fix-ci",
    "mergeAutoFixConflicts": "sweetiebot.merge-auto-fix-conflicts",
    "mergeConflictRunner": "sweetiebot.merge-conflict-runner",
    "ollamaConflictModel": "sweetiebot.ollama-conflict-model",
    "gptWebMode": "sweetiebot.gpt-web-mode",
    "gptWebThinkingEffort": "sweetiebot.gpt-web-thinking-effort",
    "mergeAutoFixCiMethod": "sweetiebot.merge-auto-fix-ci-method",
    "pullRequestAutoRefresh": "sweetiebot.pull-request-auto-refresh",
    "pullRequestRefreshIntervalSeconds": "sweetiebot.pull-request-refresh-interval-seconds",
    "pullRequestQuickMerge": "sweetiebot.pull-request-quick-merge",
    "autoPublishPullRequests": "sweetiebot.auto-publish-pull-requests",
    "filterSyncCommitSummaries": "sweetiebot.filter-sync-commit-summaries",
    "squashOmitBulletsForEmojiTitles": "sweetiebot.squash-omit-bullets-for-emoji-titles",
    "squashTrailerSeparatorStyle": "sweetiebot.squash-trailer-separator-style",
    "mergeAutoRefresh": "sweetiebot.merge-auto-refresh",
    "mergeRefreshIntervalSeconds": "sweetiebot.merge-refresh-interval-seconds",
    "githubRateLimitCooldownSeconds": "sweetiebot.github-rate-limit-cooldown-seconds",
    "mergePostSummaries": "sweetiebot.merge-post-summaries",
    "mergeShowPrCommits": "sweetiebot.merge-show-pr-commits",
    "mergeTimelineTimestampMode": "sweetiebot.merge-timeline-timestamp-mode",
    "mergeSidebarWidthPercent": "sweetiebot.merge-sidebar-width-percent",
    "mergeTimelineHeightPercent": "sweetiebot.merge-timeline-height-percent",
    "kefaniaAutoShareCodexChat": "sweetiebot.kefania-auto-share-codex-chat",
    "kefaniaUseThemeColors": "sweetiebot.kefania-use-theme-colors",
    "kefaniaShowCloseButton": "sweetiebot.kefania-show-close-button",
    "kefaniaCloseAfterMerge": "sweetiebot.kefania-close-after-merge",
    "aiReviewAccount": "sweetiebot.ai-review-account",
    "aiReviewModel": "sweetiebot.ai-review-model",
    "kefaniaCloseButtonPosition": "sweetiebot.kefania-close-button-position",
    "ludicrousMode": "sweetiebot.ludicrous-mode",
    "chatgptProjectUrl": "sweetiebot.chatgpt-project-url",
    "chatgptReviewProjectUrl": "sweetiebot.chatgpt-review-project-url",
    "ponyReviewVerify": "sweetiebot.pony-review-verify",
    "ponyReviewCouncil": "sweetiebot.pony-review-council",
    "ponyReviewRemoteChecks": "sweetiebot.pony-review-remote-checks",
    "ponyReviewLinkedContext": "sweetiebot.pony-review-linked-context",
    "ponyReviewFeedback": "sweetiebot.pony-review-feedback",
    "ponyReviewMaxTurns": "sweetiebot.pony-review-max-turns",
    "ponyReviewDeadlineMinutes": "sweetiebot.pony-review-deadline-minutes",
    "ponyReviewPublication": "sweetiebot.pony-review-publication",
    "workspaceSearchAutoReindex": "sweetiebot.workspace-search-auto-reindex",
    "hideSCMProgress": "sweetiebot.hide-scm-progress",
    "singleRepositoryPerWindow": "sweetiebot.single-repository-per-window",
    "inlineSuggestions": "sweetiebot.inline-suggestions",
    "postCommitAction": "sweetiebot.post-commit-action",
    "skipGitHooks": "sweetiebot.skip-git-hooks",
    "workspaceSearchOllamaUrl": "sweetiebot.workspace-search-ollama-url",
    "workspaceSearchMode": "sweetiebot.workspace-search-mode",
    "workspaceSearchResultLimit": "sweetiebot.workspace-search-result-limit",
    "workspaceSearchMaxFiles": "sweetiebot.workspace-search-max-files",
    "workspaceSearchMaxFileSizeMB": "sweetiebot.workspace-search-max-file-size-mb",
    "workspaceSearchExclude": "sweetiebot.workspace-search-exclude",
    "codexCoauthor": "sweetiebot.codex-coauthor",
    "codexCoauthorName": "sweetiebot.codex-coauthor-name",
    "codexCoauthorEmail": "sweetiebot.codex-coauthor-email",
    "codexCommitContext": "sweetiebot.codex-commit-context",
    "codexKeepAwake": "sweetiebot.codex-keep-awake",
    "codexWindowLabel": "sweetiebot.codex-window-label",
    "experimentalCodexSidebar": "sweetiebot.experimental-codex-sidebar",
    "experimentalCodexSharedServer": "sweetiebot.experimental-codex-shared-server",
    "experimentalStandaloneScm": "sweetiebot.experimental-standalone-scm",
    "experimentalStandaloneHistory": "sweetiebot.experimental-standalone-history",
    "hideIncomingSyncCount": "sweetiebot.hide-incoming-sync-count",
    "hideOutgoingSyncCount": "sweetiebot.hide-outgoing-sync-count",
    "hideIncomingSyncArrow": "sweetiebot.hide-incoming-sync-arrow",
    "hideOutgoingSyncArrow": "sweetiebot.hide-outgoing-sync-arrow",
    "incomingSyncLabel": "sweetiebot.incoming-sync-label",
    "outgoingSyncLabel": "sweetiebot.outgoing-sync-label",
    "blankStateRefresh": "sweetiebot.blank-state-refresh",
    "autoPullClean": "sweetiebot.auto-pull-clean",
    "cloudRepositorySync": "sweetiebot.cloud-repository-sync",
    "cmdClickCloseOthers": "sweetiebot.cmd-click-close-others",
    "compactWindowButton": "sweetiebot.compact-window-button",
    "hideBottomPanelControls": "sweetiebot.hide-bottom-panel-controls",
    "fileIconColor": "sweetiebot.file-icon-color",
    "customWorkbenchCssPath": "sweetiebot.custom-workbench-css-path",
    "newWorkspaceWindowButton": "sweetiebot.new-workspace-window-button",
    "windowHeading": "sweetiebot.window-heading",
    "windowName": "sweetiebot.window-name",
    "windowShowModifiedStatus": "sweetiebot.window-show-modified-status",
    "windowShowPushingStatus": "sweetiebot.window-show-pushing-status",
    "browserGlobeNewTab": "sweetiebot.browser-globe-new-tab",
    "browserChatgptHome": "sweetiebot.browser-chatgpt-home",
    "browserHomeUrl": "sweetiebot.browser-home-url",
    "browserSessionCookieDays": "sweetiebot.browser-session-cookie-days",
    "graphOpenWorkingFile": "sweetiebot.graph-open-working-file",
    "graphPreferOpenCommit": "sweetiebot.graph-prefer-open-commit",
    "gitGraphRelativeDates": "sweetiebot.git-graph-relative-dates",
    "aiCommit": "sweetiebot.ai-commit",
    "aiBackend": "sweetiebot.ai-backend",
    "aiCoremlModel": "sweetiebot.ai-coreml-model",
    "aiCoremlLowMemoryModel": "sweetiebot.ai-coreml-low-memory-model",
    "aiCoremlCommand": "sweetiebot.ai-coreml-command",
    "placeholderPrefix": "sweetiebot.placeholder-prefix",
    "aiDetailedCommitStyle": "sweetiebot.ai-detailed-commit-style",
    "aiTitleExplanations": "sweetiebot.ai-title-explanations",
    "aiCommitFallback": "sweetiebot.ai-commit-fallback",
    "aiCommitRequestTimeoutSeconds": "sweetiebot.ai-commit-request-timeout-seconds",
    "aiCommitAttempts": "sweetiebot.ai-commit-attempts",
    "normalizeStagedWhitespace": "sweetiebot.normalize-staged-whitespace",
    "spellcheckManualCommit": "sweetiebot.spellcheck-preview",
    "draftSpellcheckAction": "sweetiebot.draft-spellcheck-action",
    "draftSpellcheckDelaySeconds": "sweetiebot.draft-spellcheck-delay-seconds",
    "draftSpellcheckStyle": "sweetiebot.draft-spellcheck-style",
    "draftSpellcheckVocabulary": "sweetiebot.draft-spellcheck-vocabulary",
    "draftSpellcheckGuidance": "sweetiebot.draft-spellcheck-guidance",
    "draftCommitEmoji": "sweetiebot.draft-commit-emoji",
    "postCommitSpellcheck": "sweetiebot.post-commit-spellcheck",
    "sensitiveScan": "sweetiebot.sensitive-scan",
    "sensitiveScanModel": "sweetiebot.sensitive-scan-model",
    "sensitiveScanVisionModel": "sweetiebot.sensitive-scan-vision-model",
    "sensitiveContentPolicies": "sweetiebot.sensitive-content-policies",
    "inkwellCheckout": "sweetiebot.inkwell-checkout",
    "spellcheckChangesEmoji": "sweetiebot.spellcheck-changes-emoji",
    "spellcheckDateFormat": "sweetiebot.spellcheck-date-format",
    "aiDefaultBranchDescription": "sweetiebot.ai-default-branch-description",
    "aiEmojiPriorityRules": "sweetiebot.ai-emoji-priority-rules",
    "aiCommitModel": "sweetiebot.ai-commit-model",
    "spellcheckModel": "sweetiebot.spellcheck-model",
    "spellcheckThinkingEffort": "sweetiebot.spellcheck-thinking-effort",
    "aiCommitLowMemoryModel": "sweetiebot.ai-commit-low-memory-model",
    "aiLowMemoryGiB": "sweetiebot.ai-low-memory-gib",
    "aiSystemMemoryReserveMiB": "sweetiebot.ai-system-memory-reserve-mib",
    "inferencePriorityCommit": "sweetiebot.inference-priority-commit",
    "inferencePrioritySearch": "sweetiebot.inference-priority-search",
    "inferencePriorityReview": "sweetiebot.inference-priority-review",
    "inferencePriorityPrivacy": "sweetiebot.inference-priority-privacy",
    "inferencePriorityInkwell": "sweetiebot.inference-priority-inkwell",
    "inferencePrioritySettings": "sweetiebot.inference-priority-settings",
    "prewarmModels": "sweetiebot.prewarm-models",
    "aiModelPicker": "sweetiebot.ai-model-picker",
    "mcpPullRequest": "sweetiebot.mcp-pull-request",
    "prWarningHighlights": "sweetiebot.pr-warning-highlights",
    "mcpPrServer": "sweetiebot.mcp-pr-server",
    "mcpPrTool": "sweetiebot.mcp-pr-tool",
    "codexUsageResetCountdown": "sweetiebot.codex-usage-reset-countdown",
    "codexContinueAtReset": "sweetiebot.codex-continue-at-reset",
    "codexRateLimitSticker": "sweetiebot.codex-rate-limit-sticker",
    "codexHideUsageResetTimes": "sweetiebot.codex-hide-usage-reset-times",
    "codexUsagePieIndicator": "sweetiebot.codex-usage-pie-indicator",
    "codexCloudTasks": "sweetiebot.codex-cloud-tasks",
    "codexResetTimePieIndicator": "sweetiebot.codex-reset-time-pie-indicator",
    "codexHidePromotions": "sweetiebot.codex-hide-promotions",
    "codexHideDictation": "sweetiebot.codex-hide-dictation",
    "codexAlwaysIdeContext": "sweetiebot.codex-always-ide-context",
    "codexShortModelLabels": "sweetiebot.codex-short-model-labels",
    "codexHideChatTimestamps": "sweetiebot.codex-hide-chat-timestamps",
    "codexShowCannon": "sweetiebot.codex-show-cannon",
    "codexComposerLayout": "sweetiebot.codex-composer-layout",
    "codexFlatComposer": "sweetiebot.codex-flat-composer",
    "codexHideAccessLabel": "sweetiebot.codex-hide-access-label",
    "codexInlineLocation": "sweetiebot.codex-inline-location",
    "codexShowQueuedDelete": "sweetiebot.codex-show-queued-delete",
    "codexShowQueuePause": "sweetiebot.codex-show-queue-pause",
    "codexInlineQueuedEditing": "sweetiebot.codex-inline-queued-editing",
    "codexClipboardSubmit": "sweetiebot.codex-clipboard-submit",
    "codexInterruptOnSendClick": "sweetiebot.codex-interrupt-on-send-click",
    "codexSendWing": "sweetiebot.codex-send-wing",
    "codexSendBackground": "sweetiebot.codex-send-background",
    "codexNewChatDotColor": "sweetiebot.codex-new-chat-dot-color",
    "codexSendForeground": "sweetiebot.codex-send-foreground",
    "codexComposerLabelColor": "sweetiebot.codex-composer-label-color",
    "codexDropAccent": "sweetiebot.codex-drop-accent",
    "codexNewChatPlaceholder": "sweetiebot.codex-new-chat-placeholder",
    "codexFollowUpPlaceholder": "sweetiebot.codex-follow-up-placeholder",
    "defaultBranch": "sweetiebot.default-branch",
    "remote": "sweetiebot.remote",
    "pullRemote": "sweetiebot.pull-remote",
}


# Gear-page names mapped to the settings consumed by VS Code at runtime.
VSCODE_SETTINGS = {
    "workspaceSearch": {
        "embeddingModel": "workspaceSearchEmbeddingModel",
        "chatModel": "workspaceSearchChatModel",
        "placeholder": "workspaceSearchPlaceholder",
        "askOllama": "workspaceSearchAskOllama",
        "ollamaUrl": "workspaceSearchOllamaUrl",
        "mode": "workspaceSearchMode",
        "resultLimit": "workspaceSearchResultLimit",
        "maxFiles": "workspaceSearchMaxFiles",
        "maxFileSizeMB": "workspaceSearchMaxFileSizeMB",
        "exclude": "workspaceSearchExclude",
        "autoReindex": "workspaceSearchAutoReindex",
    },
    "vscodeSettings": {
        "experimentalCodexSidebar": "experimentalCodexSidebar",
        "experimentalCodexSharedServer": "experimentalCodexSharedServer",
        "experimentalStandaloneScm": "experimentalStandaloneScm",
        "experimentalStandaloneHistory": "experimentalStandaloneHistory",
        "compactWindowButton": "compactWindowButton",
        "hideBottomPanelControls": "hideBottomPanelControls",
        "newWorkspaceWindowButton": "newWorkspaceWindowButton",
        "windowHeading": "windowHeading",
        "windowName": "windowName",
        "windowShowModifiedStatus": "windowShowModifiedStatus",
        "windowShowPushingStatus": "windowShowPushingStatus",
        "automaticAppRepair": "automaticAppRepair",
        "openPanelOnStartup": "openPanelOnStartup",
        "sourceControlLabel": "sourceControlLabel",
        "messageBarLayout": "messageBarLayout",
        "messagePlaceholder": "messagePlaceholder",
        "commitButtonLabel": "commitButtonLabel",
        "commitAndSendButtonLabel": "commitAndSendButtonLabel",
        "hideIncomingSyncCount": "hideIncomingSyncCount",
        "hideOutgoingSyncCount": "hideOutgoingSyncCount",
        "hideIncomingSyncArrow": "hideIncomingSyncArrow",
        "hideOutgoingSyncArrow": "hideOutgoingSyncArrow",
        "incomingSyncLabel": "incomingSyncLabel",
        "outgoingSyncLabel": "outgoingSyncLabel",
        "autoPublishNewBranches": "autoPublishNewBranches",
        "automaticBranchCleanup": "automaticBranchCleanup",
        "automaticWorkspaceCleanup": "automaticWorkspaceCleanup",
        "stagingGroups": "stagingGroups",
        "caseOnlyRenameDetection": "caseOnlyRenameDetection",
        "prewarmBranchWorktrees": "prewarmBranchWorktrees",
        "prewarmModels": "prewarmModels",
        "preparedWorktreesPerRepository": "preparedWorktreesPerRepository",
        "replenishPreparedWorktrees": "replenishPreparedWorktrees",
        "preparedWorktreeIdleMinutes": "preparedWorktreeIdleMinutes",
        "promptForIndependentWorkspaceTrust": "promptForIndependentWorkspaceTrust",
        "mergePostStatusUpdates": "mergePostStatusUpdates",
        "mergeAutoFixCi": "mergeAutoFixCi",
        "mergeAutoFixConflicts": "mergeAutoFixConflicts",
        "mergeConflictRunner": "mergeConflictRunner",
        "ollamaConflictModel": "ollamaConflictModel",
        "gptWebMode": "gptWebMode",
        "gptWebThinkingEffort": "gptWebThinkingEffort",
        "mergeAutoFixCiMethod": "mergeAutoFixCiMethod",
        "singleRepositoryPerWindow": "singleRepositoryPerWindow",
        "cloudRepositorySync": "cloudRepositorySync",
        "gitGraphRelativeDates": "gitGraphRelativeDates",
        "pullRequestAutoRefresh": "pullRequestAutoRefresh",
        "prWarningHighlights": "prWarningHighlights",
        "pullRequestRefreshIntervalSeconds": "pullRequestRefreshIntervalSeconds",
        "pullRequestQuickMerge": "pullRequestQuickMerge",
        "autoPublishPullRequests": "autoPublishPullRequests",
        "filterSyncCommitSummaries": "filterSyncCommitSummaries",
        "squashOmitBulletsForEmojiTitles": "squashOmitBulletsForEmojiTitles",
        "squashTrailerSeparatorStyle": "squashTrailerSeparatorStyle",
        "mergeAutoRefresh": "mergeAutoRefresh",
        "mergeRefreshIntervalSeconds": "mergeRefreshIntervalSeconds",
        "githubRateLimitCooldownSeconds": "githubRateLimitCooldownSeconds",
        "mergePostSummaries": "mergePostSummaries",
        "mergeShowPrCommits": "mergeShowPrCommits",
        "mergeTimelineTimestampMode": "mergeTimelineTimestampMode",
        "mergeSidebarWidthPercent": "mergeSidebarWidthPercent",
        "mergeTimelineHeightPercent": "mergeTimelineHeightPercent",
        "kefaniaAutoShareCodexChat": "kefaniaAutoShareCodexChat",
        "kefaniaUseThemeColors": "kefaniaUseThemeColors",
        "kefaniaShowCloseButton": "kefaniaShowCloseButton",
        "kefaniaCloseAfterMerge": "kefaniaCloseAfterMerge",
        "kefaniaCloseButtonPosition": "kefaniaCloseButtonPosition",
        "chatgptProjectUrl": "chatgptProjectUrl",
        "chatgptReviewProjectUrl": "chatgptReviewProjectUrl",
        "ponyReviewVerify": "ponyReviewVerify",
        "ponyReviewCouncil": "ponyReviewCouncil",
        "ponyReviewRemoteChecks": "ponyReviewRemoteChecks",
        "ponyReviewLinkedContext": "ponyReviewLinkedContext",
        "ponyReviewFeedback": "ponyReviewFeedback",
        "ponyReviewMaxTurns": "ponyReviewMaxTurns",
        "ponyReviewDeadlineMinutes": "ponyReviewDeadlineMinutes",
        "ponyReviewPublication": "ponyReviewPublication",
        "spellcheckDateFormat": "spellcheckDateFormat",
        "aiReviewModel": "aiReviewModel",
        "codexKeepAwake": "codexKeepAwake",
        "codexContinueAtReset": "codexContinueAtReset",
    },
    "appUpdateSettings": {"mode": "nativeAppUpdateMode"},
    "extensionUpdateSettings": {"autoCheckUpdates": "nativeExtensionAutoCheckUpdates", "autoUpdate": "nativeExtensionAutoUpdate"},
    "workbenchNotificationSettings": {"position": "notificationPosition"},
    "editorSettings": {"inlineSuggest.enabled": "inlineSuggestions"},
    "gitSettings": {"postCommitCommand": "postCommitAction"},
}
