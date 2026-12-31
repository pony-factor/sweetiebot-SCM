"""VS Code installation and user data directories."""
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path


def application_root():
    if sys.platform == "win32":
        cli = shutil.which("code.cmd")
        if cli:
            return Path(cli).resolve().parents[1]
        return Path(os.environ["LOCALAPPDATA"]) / "Programs/Microsoft VS Code"
    return Path("/Applications/Visual Studio Code.app")


def app_resources(root):
    root = Path(root)
    if sys.platform != "win32":
        return root / "Contents/Resources/app"
    direct = root / "resources/app"
    if direct.is_dir():
        return direct
    # Recent Windows builds keep the active release in a commit-named folder.
    cli = root / "bin/code.cmd"
    if cli.is_file():
        match = re.search(r"\\([0-9a-f]+)\\resources\\app\\out\\cli\.js",
                          cli.read_bytes().decode("ascii", "ignore"), re.I)
        if match:
            return root / match.group(1) / "resources/app"
    return direct


def user_data():
    if sys.platform == "win32":
        return Path(os.environ["APPDATA"])
    return Path.home() / "Library/Application Support"


def windows_memory():
    import ctypes
    # MEMORYSTATUSEX starts with two DWORDs, then seven DWORDLONG values.
    status = (ctypes.c_ulonglong * 8)()
    status[0] = ctypes.sizeof(status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        return None, None
    return status[1], status[2]


def pipe_readable(fd):
    """Detect data or a disconnected parent on a Windows anonymous pipe."""
    import ctypes
    import msvcrt
    handle = ctypes.c_void_p(msvcrt.get_osfhandle(fd))
    available = ctypes.c_ulong()
    return (not ctypes.windll.kernel32.PeekNamedPipe(
        handle, None, 0, None, ctypes.byref(available), None) or available.value > 0)


def sweetiebot_data():
    if sys.platform == "win32":
        local = Path(os.environ.get("LOCALAPPDATA", ""))
        return (local if local.is_absolute() else Path.home() / "AppData/Local") / "Sweetiebot"
    return user_data() / "Sweetiebot"


def commit_instructions_path():
    default = (sweetiebot_data() / "commit-instructions.md" if sys.platform == "win32"
               else Path.home() / ".config/sweetiebot/commit-instructions.md")
    return Path(os.environ.get("SCM_TOOLKIT_COMMIT_INSTRUCTIONS", default)).expanduser()


def runtime_log_path():
    default = (sweetiebot_data() / "Logs/sweetiebot.log" if sys.platform == "win32"
               else Path.home() / "Library/Logs/Sweetiebot/sweetiebot.log")
    return Path(os.environ.get("SWEETIEBOT_LOG_FILE", default)).expanduser()


def cache_directory():
    return (sweetiebot_data() / "Cache" if sys.platform == "win32"
            else Path.home() / ".cache/sweetiebot")


def private_artwork_directory():
    if sys.platform in ("win32", "darwin"):
        return sweetiebot_data() / "private"
    return Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local/share")) / "sweetiebot/private"


def commit_jobs_directory():
    return Path(os.environ.get("SWEETIEBOT_COMMIT_JOBS",
                               sweetiebot_data() / "commit-jobs")).expanduser()

def background_process_options(**options):
    """Suppress Windows console creation for noninteractive child processes only.

    A GUI-launched Python process has no console to inherit, even when VS Code
    hid the Python process itself. Preserve all caller options and flags.
    Do not use this helper for terminal passthrough or authentication prompts.
    """
    if sys.platform == "win32":
        options["creationflags"] = options.get("creationflags", 0) | subprocess.CREATE_NO_WINDOW
    return options
