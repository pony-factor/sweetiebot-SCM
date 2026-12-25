"""Resolve historical Python underscore imports to hyphenated source filenames."""

import importlib.abc
import importlib.machinery
import importlib.util
import sys
from pathlib import Path


# Source-only groups retain the established flat runtime/import names.
CODEX_SOURCES = frozenset({
    "codex-button-icon.py",
    "codex-bundles.py",
    "codex-cannon.py",
    "codex-colors.py",
    "codex-composer-layout.py",
    "codex-composer.py",
    "codex-context.py",
    "codex-drafts.py",
    "codex-image-drop.py",
    "codex-keep-awake.py",
    "codex-label.py",
    "codex-panel-artwork.py",
    "codex-queued-edit.py",
    "codex-recent-chats.py",
    "codex-startup.py",
    "codex-sticker.py",
    "codex-usage.py",
})


GROUPED_SOURCES = {
    **{filename: "codex/" + filename.removeprefix("codex-") for filename in CODEX_SOURCES},
    "github-apps.py": "github/apps.py",
    "github-apps-ui.py": "github/apps-ui.py",
    "github-bot-avatars.py": "github/bot-avatars.py",
    "github-pr-reactions.py": "github/pr-reactions.py",
    "github-pr.py": "github/pr.py",
    "message-bar.py": "message-bar/runtime.py",
    "message-bar-configurator.py": "message-bar/configurator.py",
    "branch-names.py": "branches/names.py",
    "branch-name-packs.json": "branches/name-packs.json",
    "merged-branch.py": "branches/merged.py",
    "prune-merged-branches.py": "branches/prune-merged.py",
    "cloud-repo-sync.py": "branches/cloud-repo-sync.py",
    "browser-pr.py": "github/browser-pr.py",
    "sensitive-audit.py": "sensitive/audit.py",
    "sensitive-cache.py": "sensitive/cache.py",
    "sensitive-commit-scan.py": "sensitive/commit-scan.py",
    "sensitive-context.py": "sensitive/context.py",
    "sensitive-local.py": "sensitive/local.py",
    "sensitive-media.py": "sensitive/media.py",
    "sensitive-media.swift": "sensitive/media.swift",
    "sensitive-media.ps1": "sensitive/media.ps1",
    "sensitive-policy-settings.py": "sensitive/policy-settings.py",
    "sensitive-policy.py": "sensitive/policy.py",
    "sensitive-scan.py": "sensitive/scan.py",
    "bip39-english.json": "sensitive/bip39-english.json",
    "push-protection.py": "sensitive/push-protection.py",
    "inference-ipc.py": "inference/ipc.py",
    "inference-manager.py": "inference/manager.py",
    "windows-manager.py": "inference/windows-manager.py",
    "inference-model-aliases.py": "models/aliases.py",
    "inference-request-schema.json": "inference/request-schema.json",
    "inference-runner-identity.py": "inference/request-runner-identity.py",
    "runner-identity.py": "inference/runner-identity.py",
    "model-picker.py": "models/picker.py",
    "model-residency.py": "models/residency.py",
    "model-keep-alive.json": "models/keep-alive.json",
    "ollama-concurrency.py": "ollama/concurrency.py",
    "ollama-scheduler.py": "ollama/scheduler.py",
    "coreml-backend.py": "inference/coreml-backend.py",
    "benchmark-cold-start.py": "diagnostics/cold-start.py",
    "unified-memory-benchmark.py": "diagnostics/unified-memory.py",
    "ai-commit.py": "commits/ai.py",
    "background-commit.py": "commits/background.py",
    "commit-hotkey.py": "commits/hotkey.py",
    "local-codex-commit.py": "commits/local-codex.py",
    "post-commit-spellcheck.py": "commits/post-spellcheck.py",
    "sweetiebot-async-commit.py": "commits/async.py",
    "commit-diagnostics-dashboard.py": "diagnostics/commit-dashboard.py",
    "sweetiebot-diagnostics.py": "diagnostics/runtime.py",
    "configurator.py": "settings/ui.py",
    "configure.py": "settings/configure.py",
    "toolkit-settings.py": "settings/store.py",
    "build-installer-app.py": "installation/build-app.py",
    "extension-assets.py": "installation/assets.py",
    "wrapper-dependencies.py": "installation/wrapper-dependencies.py",
    "local-setup.py": "installation/local-setup.py",
    "workspace-search.py": "search/workspace.py",
    "ui-customizations.py": "ui/customizations.py",
    "welcome-tour.py": "ui/welcome-tour.py",
    "window-title-configurator.py": "ui/window-title-configurator.py",
}
GROUP_DIRECTORIES = frozenset(Path(relative).parts[0] for relative in GROUPED_SOURCES.values())


def source_path(folder, filename):
    folder = Path(folder)
    if filename in GROUPED_SOURCES:
        grouped = folder / GROUPED_SOURCES[filename]
        if grouped.is_file():
            return grouped
    return folder / filename


def script_directory(file):
    parent = Path(file).resolve().parent
    if parent.name in GROUP_DIRECTORIES and (parent.parent / "importaliases.py").is_file():
        return parent.parent
    return parent


class HyphenAliasFinder(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        module = fullname.rpartition(".")[2]
        filename = module.replace("_", "-") + ".py"
        if module == "__init__" or ("_" not in module and filename not in GROUPED_SOURCES):
            return None
        for folder in path if path is not None else sys.path:
            candidate = source_path(folder, filename)
            if candidate.is_file():
                return importlib.util.spec_from_file_location(fullname, candidate)
            # Preserve path precedence when an earlier directory owns the normal
            # spelling, but prefer canonical files over stale siblings on upgrade.
            if importlib.machinery.PathFinder.find_spec(fullname, [folder]) is not None:
                return None
        return None


def install():
    if not any(isinstance(finder, HyphenAliasFinder) for finder in sys.meta_path):
        index = next((i for i, finder in enumerate(sys.meta_path)
                      if finder is importlib.machinery.PathFinder), len(sys.meta_path))
        sys.meta_path.insert(index, HyphenAliasFinder())
