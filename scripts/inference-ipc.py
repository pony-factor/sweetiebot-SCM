"""Private, versioned local inference IPC for a single OS account."""
from concurrent.futures import Future
from contextlib import contextmanager
import errno
import fcntl
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import threading
import time

VERSION = 1
MAX_FRAME = 16 * 1024 * 1024
DEFAULT_TIMEOUT = 300


class IPCError(Exception):
    """An IPC failure; never includes model input or output."""


class ColdStartCoordinator:
    """Share acquisition and protect in-use runners within one inference manager.

    The manager supplies a hashable, resolved runner identity and a loader
    that checks its residency registry before starting a runner. This class
    owns no resident models and does not cache failures or completed loads.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._pending = {}
        self._condition = threading.Condition(self._lock)
        self._active = {}
        self._evicting = set()
        self._request_contexts = set()

    @contextmanager
    def runner_use(self, identity):
        """Protect a resolved identity until acquisition and execution finish."""
        with self._condition:
            self._condition.wait_for(lambda: identity not in self._evicting)
            self._active[identity] = self._active.get(identity, 0) + 1
        try:
            yield
        finally:
            with self._condition:
                count = self._active[identity] - 1
                if count:
                    self._active[identity] = count
                else:
                    del self._active[identity]

    def try_evict(self, identity, unload_runner):
        """Run a synchronous intentional unload only when no caller uses it.

        The callback must revalidate the resident target and complete its
        unload (or raise) before returning. It must not acquire the identity
        being evicted. False means the callback was not invoked.
        """
        with self._condition:
            if identity in self._active or identity in self._evicting:
                return False
            self._evicting.add(identity)
        try:
            unload_runner(identity)
            return True
        finally:
            with self._condition:
                self._evicting.remove(identity)
                self._condition.notify_all()

    def acquire(self, identity, load_runner):
        """Protect acquisition; callers using the result must hold runner_use."""
        with self.runner_use(identity):
            return self._acquire(identity, load_runner)

    def _acquire(self, identity, load_runner):
        with self._lock:
            pending = self._pending.get(identity)
            leader = pending is None
            if leader:
                pending = Future()
                self._pending[identity] = pending
        if not leader:
            return pending.result()

        # Loading one runner must not block acquisition of other identities.
        try:
            runner = load_runner(identity)
        except BaseException as error:
            with self._lock:
                pending.set_exception(error)
                del self._pending[identity]
            raise
        with self._lock:
            pending.set_result(runner)
            del self._pending[identity]
        return runner

    def model_handler(self, resolve_identity, load_runner, execute):
        """Register model-backed IPC operations against the same coordinator.

        Identity resolution is independent of the request's inference inputs.
        Every caller executes its own operation after obtaining the runner;
        execution results, errors, and payloads are never coalesced.
        """
        def handle(payload):
            identity = resolve_identity(payload)
            with self.runner_use(identity):
                runner = self._acquire(identity, load_runner)
                return execute(runner, payload)
        return handle


    def context_model_handler(self, resolve_identity, load_runner, create_context,
                              execute, release_context):
        """Run each request with a separately allocated backend inference context.

        The runner owns shareable model weights; create_context(runner) must
        allocate independent mutable inference state (including any KV cache)
        or obtain a backend slot with equivalent isolation. It must not return
        the runner itself or reuse a live context. The synchronous execute
        callback receives only that context and its own request payload.
        release_context(context) must finish cleanup before returning.
        """
        def run(runner, payload):
            context = create_context(runner)
            if context is None or context is runner:
                raise ValueError('Expected a separate request inference context')
            key = id(context)
            with self._lock:
                if key in self._request_contexts:
                    # Do not release a context still owned by another request.
                    raise ValueError('Inference context is already in use')
                self._request_contexts.add(key)
            try:
                return execute(context, payload)
            finally:
                try:
                    release_context(context)
                finally:
                    with self._lock:
                        self._request_contexts.remove(key)
        return self.model_handler(resolve_identity, load_runner, run)


def endpoint():
    return Path('/tmp') / f'sweetiebot-inference-{os.getuid()}' / 'manager.sock'


def check_directory(path, create=False):
    # /tmp is a system-owned sticky directory on supported POSIX systems.
    root = path.parent.parent.stat()
    if root.st_uid != 0 or not root.st_mode & stat.S_ISVTX:
        raise IPCError('Unsafe inference IPC root')
    if create:
        path.parent.mkdir(mode=0o700, exist_ok=True)
    info = path.parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise IPCError('Unsafe inference IPC directory')


def check_socket(path):
    check_directory(path)
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
        raise IPCError('Unsafe inference IPC socket')


@contextmanager
def manager_lease(path):
    """Serialize listener ownership across processes; never unlink the lease file."""
    lock = path.with_name(path.name + '.lock')
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
            raise IPCError('Unsafe inference manager lease')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def remove_stale_socket(path):
    try:
        check_socket(path)
    except FileNotFoundError:
        return
    # A live legacy listener might not yet hold the new lease. Never remove a
    # responsive endpoint or treat timeouts/permission errors as termination.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.25)
        try:
            probe.connect(str(path))
        except ConnectionRefusedError:
            path.unlink()
        else:
            raise OSError(errno.EADDRINUSE, 'Inference manager already listening')


@contextmanager
def listener(socket_path=None):
    """Own the listener and recover a stale endpoint after manager termination."""
    path = Path(socket_path) if socket_path is not None else endpoint()
    check_directory(path, create=True)
    with manager_lease(path), socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        remove_stale_socket(path)
        server.bind(str(path))
        info = path.lstat()
        try:
            path.chmod(0o600)
            server.listen(16)
            yield server
        finally:
            try:
                current = path.lstat()
                if (current.st_dev, current.st_ino) == (info.st_dev, info.st_ino):
                    path.unlink()
            except FileNotFoundError:
                pass


def supervise_manager(command, stop, *, initial_delay=0.25, maximum_delay=5, stable_after=30):
    """Restart a trusted manager command after exit; stop only on supervisor shutdown.

    The caller owns the supervisor and supplies a threading.Event. The command
    must be a trusted local installation command, never IPC request data.
    In-flight requests are not replayed by the supervisor.
    """
    if not 0 < initial_delay <= maximum_delay or stable_after <= 0:
        raise ValueError('Invalid manager restart policy')
    delay = initial_delay
    while not stop.is_set():
        started = time.monotonic()
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, close_fds=True)
        try:
            while child.poll() is None and not stop.wait(0.05):
                pass
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
        if time.monotonic() - started >= stable_after:
            delay = initial_delay
        if stop.wait(delay):
            break
        delay = min(maximum_delay, delay * 2)


def remaining(deadline):
    value = deadline - time.monotonic()
    if value <= 0:
        raise TimeoutError('Inference IPC deadline exceeded')
    return value


def write_frame(connection, value, deadline):
    data = json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(',', ':')).encode('utf-8')
    if len(data) > MAX_FRAME:
        raise IPCError('Inference IPC frame too large')
    connection.settimeout(remaining(deadline))
    connection.sendall(data + b'\n')


def reject_constant(_value):
    raise ValueError('Invalid JSON constant')


def read_frame(connection, deadline):
    data = bytearray()
    while True:
        connection.settimeout(remaining(deadline))
        chunk = connection.recv(min(65536, MAX_FRAME + 1 - len(data)))
        if not chunk:
            raise IPCError('Incomplete inference IPC frame')
        data.extend(chunk)
        if b'\n' in chunk:
            if data[-1] != 10 or data.count(b'\n') != 1:
                raise IPCError('Invalid inference IPC framing')
            try:
                return json.loads(data[:-1].decode('utf-8'), parse_constant=reject_constant)
            except (ValueError, RecursionError):
                raise IPCError('Invalid inference IPC JSON') from None
        if len(data) > MAX_FRAME:
            raise IPCError('Inference IPC frame too large')


def valid_request(value):
    return (isinstance(value, dict) and set(value) == {'version', 'operation', 'payload'}
            and type(value['version']) is int and value['version'] == VERSION
            and isinstance(value['operation'], str) and isinstance(value['payload'], dict))


def serve_connection(connection, handlers, timeout=DEFAULT_TIMEOUT):
    """Handle one connection using only the manager's explicitly registered operations."""
    deadline = time.monotonic() + timeout
    with connection:
        try:
            message = read_frame(connection, deadline)
            if not valid_request(message) or message['operation'] not in handlers:
                raise IPCError('Unsupported inference IPC request')
            result = handlers[message['operation']](message['payload'])
            write_frame(connection, {'version': VERSION, 'ok': True, 'result': result}, deadline)
        except Exception:
            # Do not expose exception details, model data, or arbitrary paths.
            try:
                write_frame(connection, {'version': VERSION, 'ok': False}, deadline)
            except (OSError, IPCError):
                pass


def request(operation, payload, timeout=DEFAULT_TIMEOUT, *, socket_path=None):
    message = {'version': VERSION, 'operation': operation, 'payload': payload}
    if not valid_request(message):
        raise IPCError('Invalid inference IPC request')
    deadline = time.monotonic() + timeout
    path = Path(socket_path) if socket_path is not None else endpoint()
    check_socket(path)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(remaining(deadline))
        connection.connect(str(path))
        write_frame(connection, message, deadline)
        response = read_frame(connection, deadline)
    if (not isinstance(response, dict) or set(response) != {'version', 'ok', 'result'}
            or type(response['version']) is not int or response['version'] != VERSION or response['ok'] is not True):
        raise IPCError('Inference IPC request failed')
    return response['result']
