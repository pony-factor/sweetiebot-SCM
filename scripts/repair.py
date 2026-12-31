#!/usr/bin/env python3
"""Serialize automatic app repairs across VS Code windows."""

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


import file_lock as fcntl
from platform_paths import sweetiebot_data
import os
import sys
import subprocess
import tarfile
import time
from pathlib import Path
from update import ReleaseRejected, prepare_update

WINDOWS = os.name == "nt"
RETRY_LATER = 75
# All VS Code windows for this user share the update lock and successful check time.
CHECK_INTERVAL_SECONDS = 60 * 60
FAILURE_BACKOFF_SECONDS = 5 * 60


def recent(path, max_age):
    try:
        age = time.time() - path.stat().st_mtime
    except OSError:
        return False
    return 0 <= age < max_age


def mark(path):
    # A failed cache write must never prevent local repair.
    try:
        path.touch()
    except OSError:
        pass


def restore_core(arguments):
    core_arguments = []
    if '--app' in arguments:
        index = arguments.index('--app')
        core_arguments = arguments[index:index + 2]
    return subprocess.run([sys.executable, '-u',
                           str(Path(__file__).with_name('install.py')),
                           '--core-only', *core_arguments], check=False)


def repair(arguments, *, install=False, rebuild=False):
    install = install or rebuild
    lock_dir = (sweetiebot_data() / 'Cache' if WINDOWS
                else Path.home() / 'Library/Caches/dev.ponyfactor.sweetiebot')
    lock_dir.mkdir(parents=True, exist_ok=True)
    with (lock_dir / 'repair.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | (0 if install else fcntl.LOCK_NB))
        except BlockingIOError:
            print('Another window is updating Sweetiebot; retrying before offering a reload.', flush=True)
            return RETRY_LATER
        # Restore local app customizations before a slow/offline release check,
        # or an incompatible optional extension can hold up the visible repair.
        if not install and not any(flag in arguments for flag in (
                '--check', '--uninstall', '--codex-only', '--ui-only', '--workbench-only', '--core-only')):
            restore_core(arguments)
        checked = lock_dir / 'last-remote-check'
        failed = lock_dir / 'last-remote-failure'
        check_remote = install or not (
            recent(checked, CHECK_INTERVAL_SECONDS)
            or recent(failed, FAILURE_BACKOFF_SECONDS)
        )
        checked_remote = False
        if check_remote:
            try:
                if rebuild:
                    update = prepare_update(lock_dir, force=True, require_release=True)
                else:
                    update = prepare_update(lock_dir, force=True) if install else prepare_update(lock_dir)
                checked_remote = True
            except ReleaseRejected as error:
                mark(failed)
                print(error, file=sys.stderr, flush=True)
                return 1
            except (OSError, subprocess.SubprocessError, ValueError, tarfile.TarError) as error:
                mark(failed)
                if rebuild:
                    print(f"Could not prepare the published Sweetiebot update ({type(error).__name__}).",
                          file=sys.stderr, flush=True)
                    return 1
                print(f"Toolkit update check unavailable ({type(error).__name__}); repairing installed sources.", flush=True)
                update = None
        else:
            # Keep repairing VS Code/Codex from installed sources; skip only the
            # redundant GitHub fetch when another workspace checked recently.
            update = None
        if rebuild and update is None:
            print("No published Sweetiebot update package was available.", file=sys.stderr, flush=True)
            return 1
        for attempt in range(3):
            if not update:
                break
            installer, revision = update
            live_storage = {"env": {**os.environ, "SWEETIEBOT_LIVE_REPAIR": "1"}} if WINDOWS else {}
            result = subprocess.run([sys.executable, str(installer), *arguments], **live_storage)
            if result.returncode == 0:
                (lock_dir / 'installed-revision').write_text(revision + '\n')
                try:
                    update = (prepare_update(lock_dir, require_release=True)
                              if rebuild else prepare_update(lock_dir))
                except ReleaseRejected as error:
                    mark(failed)
                    print(f"Installed Sweetiebot {revision[:8]}. {error}", file=sys.stderr, flush=True)
                    return 1
                except (OSError, subprocess.SubprocessError, ValueError, tarfile.TarError):
                    mark(failed)
                    return 0
                if not update:
                    mark(checked)
                    return 0
                continue
            # A fetched release failed to apply. Running the older bundled
            # installer here can silently undo a newer partial repair.
            mark(failed)
            print('Toolkit update could not be installed; keeping the fetched release for retry.', flush=True)
            return result.returncode
        else:
            print('Published sources are still changing; retrying before offering a reload.', flush=True)
            return RETRY_LATER
        if checked_remote:
            mark(checked)
        # Exec retains the lock until the installer exits, including if the host
        # terminates the repair on shutdown or timeout.
        if WINDOWS:
            return subprocess.call([sys.executable, str(Path(__file__).with_name('install.py')),
                                    *([] if install else ['--repair']), *arguments])
        os.set_inheritable(lock.fileno(), True)
        os.execv(sys.executable, [sys.executable,
            str(Path(__file__).with_name('install.py')), *([] if install else ['--repair']), *arguments])


if __name__ == '__main__':
    arguments = sys.argv[1:]
    install = '--install' in arguments
    if install:
        arguments.remove('--install')
    rebuild = '--rebuild' in arguments
    if rebuild:
        arguments.remove('--rebuild')
    raise SystemExit(repair(arguments, install=install, rebuild=rebuild))
