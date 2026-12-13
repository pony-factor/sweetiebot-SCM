"""Resolve historical Python underscore imports to hyphenated source filenames."""

import importlib.abc
import importlib.machinery
import importlib.util
import sys
from pathlib import Path


# Source-only groups retain the established flat runtime/import names.
CODEX_SOURCES = frozenset({
    "codex-button-icon.py",
    "codex-cannon.py",
    "codex-colors.py",
    "codex-composer-layout.py",
    "codex-composer.py",
    "codex-context.py",
    "codex-drafts.py",
    "codex-image-drop.py",
    "codex-keep-awake.py",
    "codex-label.py",
    "codex-queued-edit.py",
    "codex-recent-chats.py",
    "codex-startup.py",
    "codex-sticker.py",
    "codex-usage.py",
})


def source_path(folder, filename):
    folder = Path(folder)
    if filename in CODEX_SOURCES:
        grouped = folder / "codex" / filename.removeprefix("codex-")
        if grouped.is_file():
            return grouped
    return folder / filename


def script_directory(file):
    parent = Path(file).resolve().parent
    if parent.name == "codex" and (parent.parent / "importaliases.py").is_file():
        return parent.parent
    return parent


class HyphenAliasFinder(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        module = fullname.rpartition(".")[2]
        if "_" not in module or module == "__init__":
            return None
        filename = module.replace("_", "-") + ".py"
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
