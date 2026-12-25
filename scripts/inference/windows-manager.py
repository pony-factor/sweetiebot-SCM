"""Windows local inference transport using kernel-identified named-pipe peers."""
from concurrent.futures import ThreadPoolExecutor
import ctypes
from ctypes import wintypes
import json
import os
import subprocess
import sys
import threading
import time

import file_lock
import inference_ipc as ipc
from platform_paths import sweetiebot_data


def process_info(pid):
    """Use the process creation time to distinguish reused Windows PIDs."""
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    process = kernel.OpenProcess(0x1000, False, pid)
    if not process:
        return None
    try:
        created, exited, system, user = (ctypes.c_uint64() for _ in range(4))
        if not kernel.GetProcessTimes(wintypes.HANDLE(process), ctypes.byref(created),
                                      ctypes.byref(exited), ctypes.byref(system), ctypes.byref(user)):
            return None
        if exited.value:
            return None
    finally:
        kernel.CloseHandle(wintypes.HANDLE(process))

    class Entry(ctypes.Structure):
        _fields_ = [
            ("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD),
            ("heap", ctypes.c_size_t), ("module", wintypes.DWORD), ("threads", wintypes.DWORD),
            ("parent", wintypes.DWORD), ("priority", wintypes.LONG), ("flags", wintypes.DWORD),
            ("image", wintypes.WCHAR * 260),
        ]

    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    snapshot = kernel.CreateToolhelp32Snapshot(2, 0)
    if snapshot == ctypes.c_void_p(-1).value:
        return None
    try:
        entry = Entry(size=ctypes.sizeof(Entry))
        valid = kernel.Process32FirstW(wintypes.HANDLE(snapshot), ctypes.byref(entry))
        while valid:
            if entry.pid == pid:
                return entry.parent, str(created.value)
            valid = kernel.Process32NextW(wintypes.HANDLE(snapshot), ctypes.byref(entry))
    finally:
        kernel.CloseHandle(wintypes.HANDLE(snapshot))
    return None


def address(root):
    return rf"\\.\pipe\sweetiebot-inference-{root[0]}-{root[1]}"


def authorized(connection, root, *, server):
    """Check the operating system's peer PID before exchanging any model data."""
    kernel = ctypes.windll.kernel32
    getter = kernel.GetNamedPipeServerProcessId if server else kernel.GetNamedPipeClientProcessId
    pid = wintypes.ULONG()
    return (getter(wintypes.HANDLE(connection.fileno()), ctypes.byref(pid))
            and ipc.is_trusted_descendant(pid.value, *root))


def send(connection, data):
    frame = json.dumps(data, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode("ascii")
    if len(frame) > ipc.MAX_FRAME:
        raise ipc.IPCError("Inference IPC frame too large")
    connection.send_bytes(frame)


def receive(connection, timeout):
    if not connection.poll(timeout):
        raise TimeoutError("Inference IPC deadline exceeded")
    return json.loads(connection.recv_bytes(ipc.MAX_FRAME), parse_constant=ipc.reject_constant)


def exchange(root, message, timeout):
    from multiprocessing.connection import Client
    with Client(address(root), family="AF_PIPE") as connection:
        if not authorized(connection, root, server=True):
            raise ipc.IPCError("Untrusted inference manager")
        send(connection, message)
        return receive(connection, timeout)


def start(root, timeout):
    directory = sweetiebot_data() / "inference"
    directory.mkdir(parents=True, exist_ok=True)
    if not file_lock.private(directory.lstat()):
        raise ipc.IPCError("Unsafe manager directory")
    lease = directory / f"manager-{root[0]}-{root[1]}.lock"
    deadline = time.monotonic() + timeout
    with os.fdopen(file_lock.open_file(lease, os.O_RDWR | os.O_CREAT), "r+b") as handle:
        file_lock.flock(handle, file_lock.LOCK_EX)
        try:
            if exchange(root, {"probe": True}, 1) == {"ready": True}:
                return
        except (OSError, EOFError):
            pass
        from importaliases import script_directory, source_path
        script = source_path(script_directory(__file__), "inference-manager.py")
        child = subprocess.Popen([sys.executable, "-X", "utf8", str(script), "--serve",
                                  "--trusted-root-pid", str(root[0]), "--trusted-root-start", root[1]],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
        # Reap the child without blocking its caller or tying its lifetime to a request.
        threading.Thread(target=child.wait, daemon=True).start()
        while child.poll() is None and time.monotonic() < deadline:
            try:
                if exchange(root, {"probe": True}, 1) == {"ready": True}:
                    return
            except (OSError, EOFError):
                time.sleep(0.05)
    raise ipc.IPCError("The inference manager did not become available")


def request(operation, payload, timeout, startup_timeout=None):
    root = ipc.trusted_launch_root()
    if not ipc.is_trusted_descendant(os.getpid(), *root):
        raise ipc.IPCError("Untrusted inference launch process")
    message = {"version": ipc.VERSION, "operation": operation, "payload": payload}
    if not ipc.valid_request(message):
        raise ipc.IPCError("Invalid inference IPC request")
    try:
        if startup_timeout is not None:
            start(root, startup_timeout)
        response = exchange(root, message, timeout)
    except (OSError, EOFError, ValueError) as error:
        raise ipc.IPCError("Inference IPC request failed") from error
    if (not isinstance(response, dict) or set(response) != {"version", "ok", "result"}
            or response["version"] != ipc.VERSION or response["ok"] is not True):
        raise ipc.IPCError("Inference IPC request failed")
    return response["result"]


def restart():
    try:
        root = ipc.trusted_launch_root()
        if exchange(root, {"restart": True}, 2) == {"accepted": True}:
            return
    except (OSError, EOFError, ValueError):
        pass
    raise ipc.IPCError("Restart was not acknowledged")


def serve(root, handlers, wake, timeout):
    from multiprocessing.connection import Listener
    stop = threading.Event()
    capacity = threading.BoundedSemaphore(16)

    def dispatch(connection):
        with connection:
            try:
                if not authorized(connection, root, server=False):
                    return
                message = receive(connection, 2)
                if stop.is_set():
                    return
                if message == {"probe": True}:
                    send(connection, {"ready": True})
                elif message == {"restart": True}:
                    stop.set()
                    send(connection, {"accepted": True})
                elif ipc.valid_request(message) and not message.get("stream"):
                    if message["operation"] == "inference.request" and message["payload"].get("backend") != "ollama":
                        raise ipc.IPCError("Only the local Ollama backend is supported on Windows.")
                    token = ipc._REQUEST_CONNECTION.set((connection, time.monotonic() + timeout))
                    try:
                        result = handlers[message["operation"]](message["payload"])
                        send(connection, {"version": ipc.VERSION, "ok": True, "result": result})
                    finally:
                        ipc._REQUEST_CONNECTION.reset(token)
            except Exception:
                try:
                    send(connection, {"version": ipc.VERSION, "ok": False})
                except OSError:
                    pass

    def watch():
        while not stop.wait(1):
            wake.observe()
            if not ipc.process_matches(*root):
                stop.set()
        # Wake the blocking accept without issuing any inference work.
        from multiprocessing.connection import Client
        try:
            with Client(address(root), family="AF_PIPE"):
                pass
        except OSError:
            pass

    with ThreadPoolExecutor(max_workers=16) as pool, Listener(address(root), family="AF_PIPE") as listener:
        threading.Thread(target=watch, daemon=True).start()
        while not stop.is_set():
            if not capacity.acquire(timeout=0.25):
                continue
            connection = listener.accept()
            if stop.is_set():
                connection.close()
                break
            pool.submit(dispatch, connection).add_done_callback(lambda _: capacity.release())
    return 0
