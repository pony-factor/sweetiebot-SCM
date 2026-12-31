"""Migrate only recognized Sweetiebot-owned Windows application data."""
import os
from pathlib import Path
import shutil
import stat
import tempfile

from platform_paths import sweetiebot_data


def _same_contents(left, right):
    if left.stat().st_size != right.stat().st_size:
        return False
    with left.open("rb") as a, right.open("rb") as b:
        while True:
            chunk = a.read(1024 * 1024)
            if chunk != b.read(1024 * 1024):
                return False
            if not chunk:
                return True


def _kind(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0):
        raise ValueError(f"Refusing to migrate a linked storage path: {path}")
    if stat.S_ISDIR(info.st_mode):
        return "directory"
    if stat.S_ISREG(info.st_mode):
        return "file"
    raise ValueError(f"Unexpected Sweetiebot storage entry: {path}")


def _regular_files(directory):
    """Do not descend through symlinks/junctions or touch unrecognized roots."""
    kind = _kind(directory)
    if kind is None:
        return
    if kind != "directory":
        raise ValueError(f"Expected a storage directory: {directory}")
    for child in sorted(directory.iterdir()):
        if _kind(child) == "directory":
            yield from _regular_files(child)
        else:
            yield child


def _check_parents(path, root):
    for parent in path.parents:
        if parent == root.parent:
            break
        kind = _kind(parent)
        if kind not in (None, "directory"):
            raise ValueError(f"Expected a storage directory: {parent}")


def migration_plan(home=None, destination=None):
    """Return source/target pairs; conflicts in durable state stop migration."""
    home = Path(home) if home is not None else Path.home()
    destination = Path(destination) if destination is not None else sweetiebot_data()
    config = home / ".config/sweetiebot"
    legacy_logs = home / "Library/Logs/Sweetiebot"
    legacy_cannon = home / ".cache/sweetiebot/flawless-cannon"
    artwork = Path(os.environ.get("XDG_DATA_HOME") or home / ".local/share") / "sweetiebot/private"
    candidates = []

    def add(source, target, root, archive=False):
        _check_parents(source, root)
        kind = _kind(source)
        if kind is None:
            return
        if kind != "file":
            raise ValueError(f"Expected a Sweetiebot file: {source}")
        if source.resolve() == target.resolve():
            return
        candidates.append((source, target, archive))

    if not os.environ.get("SCM_TOOLKIT_COMMIT_INSTRUCTIONS"):
        add(config / "commit-instructions.md", destination / "commit-instructions.md", config)
    for name in ("branch-name-history.json", "pause-app-repair"):
        add(config / name, destination / name, config)
    receipts = config / "local-squash-receipts"
    _check_parents(receipts / "entry", config)
    if _kind(receipts) is not None:
        if _kind(receipts) != "directory":
            raise ValueError(f"Expected a storage directory: {receipts}")
        for source in sorted(receipts.glob("*.json")):
            add(source, destination / receipts.name / source.name, config)
    for name in ("codex-rate-limit-sticker", "codex-coauthor-button-icon", "codex-panel-artwork"):
        add(artwork / name, destination / "private" / name, artwork)
    old_stamp = home / "Library/Caches/Sweetiebot/last-merged-pr-prune"
    add(old_stamp, destination / "Cache" / old_stamp.name, old_stamp.parent, archive=True)

    # Cache data is reconstructible, but preserve any existing bytes.
    _check_parents(legacy_cannon / "entry", legacy_cannon)
    for source in _regular_files(legacy_cannon):
        add(source, destination / "Cache/flawless-cannon" / source.relative_to(legacy_cannon),
            legacy_cannon, archive=True)

    # Keep a complete old rotation together if the new log already exists.
    # Do not touch an explicitly configured log destination.
    if not os.environ.get("SWEETIEBOT_LOG_FILE"):
        logs = destination / "Logs"
        _check_parents(legacy_logs / "entry", legacy_logs)
        existing_logs = any(_kind(logs / name) is not None for name in (
            "sweetiebot.log", "sweetiebot.log.1", "sweetiebot.log.2", "sweetiebot.log.3"))
        target_logs = logs / "legacy" if existing_logs else logs
        for source in _regular_files(legacy_logs):
            add(source, target_logs / source.relative_to(legacy_logs), legacy_logs, archive=True)

    result = []
    for source, target, archive in candidates:
        _check_parents(target, destination)
        kind = _kind(target)
        if kind is not None:
            if kind == "file" and _same_contents(source, target):
                pass
            elif archive:
                original = target
                index = 1
                while _kind(target) is not None:
                    if _kind(target) == "file" and _same_contents(source, target):
                        break
                    target = original.with_name(f"{original.name}.legacy-{index}")
                    index += 1
            else:
                raise ValueError(f"Conflicting Sweetiebot data: {source} and {target}. "
                                 "Close all Sweetiebot windows and reconcile both files before installing.")
        result.append((source, target))
    return result


def migrate(plan, *, retire=True):
    """Publish complete copies without overwriting existing data."""
    for source, target in plan:
        if _kind(source) is None:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if _kind(target) is None:
            fd, temporary = tempfile.mkstemp(prefix=".migration-", dir=target.parent)
            os.close(fd)
            try:
                shutil.copy2(source, temporary)
                # Windows rename fails if the destination exists. For tests on
                # other platforms, link gives the same no-overwrite guarantee.
                if os.name == "nt":
                    os.rename(temporary, target)
                else:
                    os.link(temporary, target)
            finally:
                Path(temporary).unlink(missing_ok=True)
        if _kind(target) != "file" or not _same_contents(source, target):
            raise ValueError(f"Storage changed during migration: {source} and {target}. Both files retained.")
    if retire:
        retire_sources(plan)


def retire_sources(plan):
    """Only retire verified originals after the installer succeeds."""
    retained = []
    for source, target in plan:
        if _kind(source) is None:
            continue
        if _kind(target) == "file" and _same_contents(source, target):
            source.unlink()
        else:
            retained.append(source)
    return retained
