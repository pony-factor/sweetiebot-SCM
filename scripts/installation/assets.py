"""Select all runtime extension assets without a filename-extension allowlist.

Only known local development artifacts, editor swap files, and temporary files
are excluded. New runtime asset formats are packaged without installer edits.
"""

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


import os
import subprocess
from pathlib import Path

IGNORED_DIRECTORIES = frozenset({
    ".git", ".hg", ".svn", ".idea", ".vscode",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    # Provider runtimes are separately reviewed and staged outside the payload.
    "agent-runtimes",
})
IGNORED_FILES = frozenset({".DS_Store", "Thumbs.db", "desktop.ini", ".coverage"})
IGNORED_SUFFIXES = frozenset({".pyc", ".pyo", ".swp", ".swo", ".tmp", ".temp", ".bak"})


def include_runtime_relative(relative: Path) -> bool:
    """Allow every extension file unless it is explicitly known to be junk."""
    relative = Path(relative)
    if not relative.parts or any(part in IGNORED_DIRECTORIES for part in relative.parts):
        return False
    name = relative.name
    return not (name in IGNORED_FILES or name.startswith((".#", "._", ".env."))
                or name == ".env" or name.endswith("~")
                or relative.suffix.lower() in IGNORED_SUFFIXES)


def runtime_files(source_root: Path, *, allow_missing: bool = False) -> dict[Path, Path]:
    """Return source-relative paths, including new/unknown file formats.

    Refuse symlinks so a newly added link cannot copy private files from
    outside the extension source tree into a signed installer or VS Code.
    Partial updater fixtures may omit extension/; real installs may not.
    """
    root = Path(source_root)
    if root.is_symlink() or getattr(root, "is_junction", lambda: False)():
        raise ValueError(f"Invalid symlinked extension source directory: {root}")
    if allow_missing and not root.exists():
        return {}
    if not root.is_dir():
        raise ValueError(f"Invalid extension source directory: {root}")
    files = {}
    for source in root.rglob("*"):
        relative = source.relative_to(root)
        if not include_runtime_relative(relative):
            continue
        if source.is_symlink() or getattr(source, "is_junction", lambda: False)():
            raise ValueError(f"Refusing symlinked extension asset: {source}")
        if source.is_file():
            files[relative] = source
    return dict(sorted(files.items()))


def include_script_relative(relative: Path) -> bool:
    """Keep script resources of any format, excluding local environment files."""
    relative = Path(relative)
    return include_runtime_relative(relative) and relative.suffix.lower() != ".env"


def script_runtime_files(source_root: Path) -> dict[Path, Path]:
    """Use tracked script sources in a checkout, or managed files in a bundle."""
    root = Path(source_root)
    files = {relative: source for relative, source in
             runtime_files(root, allow_missing=True).items()
             if include_script_relative(relative)}
    if (root.parent / ".git").exists():
        # Do not package untracked local files when broadening the format list.
        result = subprocess.run(
            ["git", "-C", str(root.parent), "ls-files", "-z", "--", "scripts"],
            check=True, capture_output=True, timeout=30,
        )
        tracked = {Path(os.fsdecode(name)).relative_to("scripts")
                   for name in result.stdout.split(b"\0") if name}
        files = {relative: source for relative, source in files.items()
                 if relative in tracked}
    return files
