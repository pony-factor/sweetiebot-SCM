"""Private, versioned local inference IPC for a single OS account."""
from collections import namedtuple
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
import ctypes
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import select
import socket
import stat
import struct
import subprocess
import sys
import threading
import time

if Path(__file__).resolve().parent.name == "inference":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import importaliases
importaliases.install()
import file_lock as fcntl

VERSION = 1
MAX_FRAME = 16 * 1024 * 1024
DEFAULT_TIMEOUT = 300
DEFAULT_CONNECTION_WORKERS = 16
MAX_CONNECTION_WORKERS = 64
MEMORY_RETRY_COOLDOWN = 30
INFERENCE_OPERATIONS = frozenset(('inference.request', 'inference.residency'))

PeerCredentials = namedtuple('PeerCredentials', 'pid uid gid')


class IPCError(Exception):
    """An IPC failure; never includes model input or output."""


class InsufficientMemoryError(MemoryError):
    """Backend adapter reports that a runner cannot fit in available memory."""


class RetryableModelLoadError(Exception):
    """A loader explicitly reports a transient, safe-to-retry startup failure."""


class ModelLoadCooldownError(IPCError):
    """A previous acquisition failed; loading is temporarily suppressed."""

class ColdStartCoordinator:
    """Share acquisition and protect in-use runners within one inference manager.

    The manager supplies a hashable, resolved runner identity and a loader
    that checks its residency registry before starting a runner. This class
    owns no resident models or completed loads. Explicitly transient loader
    failures may be retried with bounded backoff; memory failures and
    ordinary acquisition failures establish their respective temporary
    retry cooldowns. It also tracks usage of explicitly registered,
    manager-owned runners for pressure-driven eviction.
    """

    # Retry only explicitly transient failures; never replay inference.
    RETRY_DELAYS = (0.25, 0.5)
    FAILURE_COOLDOWN = 30

    def __init__(self, *, clock=time.monotonic, sleep=time.sleep, half_life=300, min_idle=5, warm_idle=None):
        if not math.isfinite(half_life) or half_life <= 0 or not math.isfinite(min_idle) or min_idle < 0:
            raise ValueError("Invalid eviction timing")
        if warm_idle is None:
            warm_idle = max(30, min_idle)
        if not math.isfinite(warm_idle) or warm_idle < min_idle:
            raise ValueError("Invalid warm residency timing")
        self._clock = clock
        self._sleep = sleep
        self._half_life = half_life
        self._min_idle = min_idle
        self._warm_idle = warm_idle
        self._owned = {}
        self._pressure_lock = threading.Lock()
        self._lock = threading.Lock()
        self._pending = {}
        self._cooldowns = {}
        self._condition = threading.Condition(self._lock)
        self._active = {}
        self._evicting = set()
        self._memory_failures = {}
        self._memory_clock = clock
        self._request_contexts = set()

    @contextmanager
    def runner_use(self, identity):
        """Protect a resolved identity until acquisition and execution finish."""
        with self._condition:
            self._condition.wait_for(lambda: identity not in self._evicting)
            self._active[identity] = self._active.get(identity, 0) + 1
            self._touch(identity, 1)
        try:
            yield
        finally:
            with self._condition:
                self._touch(identity, 0)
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
            with self._condition:
                self._owned.pop(identity, None)
            return True
        finally:
            with self._condition:
                self._evicting.remove(identity)
                self._condition.notify_all()

    def _touch(self, identity, increment):
        # The condition lock protects both usage claims and eviction statistics.
        record = self._owned.get(identity)
        if record is not None:
            size, reload, last, frequency = record
            now = self._clock()
            frequency *= 2 ** (-max(0, now - last) / self._half_life)
            self._owned[identity] = (size, reload, now, frequency + increment)

    def record_resident(self, identity, *, reclaimable_mib, reload_seconds):
        """Register a successfully loaded, exclusively manager-owned runner.

        Call from its loader under runner_use, after publishing residency.
        Size is reclaimable host memory, not installed artifact size or VRAM
        counted twice. Cost is measured load time in seconds. Do not register
        pinned, external, or shared-process runners without independent unload.
        """
        if type(reclaimable_mib) is not int or reclaimable_mib <= 0:
            raise ValueError("Invalid reclaimable model memory")
        if type(reload_seconds) not in (int, float) or not math.isfinite(reload_seconds) or reload_seconds < 0:
            raise ValueError("Invalid model reload cost")
        with self._condition:
            if identity not in self._active:
                raise IPCError("Resident registration requires a runner-use claim")
            self._owned[identity] = (reclaimable_mib, reload_seconds, self._clock(),
                                     float(self._active[identity]))

    def forget_resident(self, identity):
        """Drop stale ownership after the manager observes independent removal."""
        with self._condition:
            self._owned.pop(identity, None)

    def evict_under_pressure(self, memory_probe, unload_runner, *, required_mib, headroom_mib):
        """Evict idle owned runners until measured headroom suffices.

        The callback revalidates ownership/residency and unloads synchronously,
        or raises. Unknown memory never authorizes eviction. Calls use the
        same identity gate as model_handler; no backend-global unload is safe.
        Returns successfully unloaded identities, not a guarantee of admission.
        """
        if any(type(n) is not int or n < 0 for n in (required_mib, headroom_mib)):
            raise ValueError("Invalid memory budget")
        evicted, skipped = [], set()
        # Serialize pressure passes without holding the runner-use lock during
        # memory probes or backend I/O. Callbacks must not re-enter this method.
        with self._pressure_lock:
            while True:
                try:
                    available = memory_probe()
                except Exception:
                    break
                if type(available) is not int or available < 0 or available >= required_mib + headroom_mib:
                    break
                # Reserve-only pressure must persist past the warm idle window.
                # A real request capacity shortfall can use the shorter safety
                # window. Recompute after each unload rather than carrying the
                # severe-pressure eligibility into the recovery band.
                idle_limit = self._min_idle if available < required_mib else self._warm_idle
                with self._condition:
                    now = self._clock()
                    candidates = [(key, record) for key, record in self._owned.items()
                                  if key not in skipped and key not in self._active
                                  and key not in self._evicting and now - record[2] >= idle_limit]
                    if not candidates:
                        break

                    def score(item):
                        size, reload, last, frequency = item[1]
                        age = max(0, now - last)
                        decayed = frequency * 2 ** (-age / self._half_life)
                        return (1 + decayed) * (1 + reload) / ((1 + age / self._half_life) * size)

                    identity, observed = min(candidates, key=score)

                def revalidate_and_unload(key):
                    # An intervening use, replacement, or removal invalidates
                    # the selection, even if it finished before try_evict.
                    with self._condition:
                        if self._owned.get(key) is not observed:
                            raise IPCError("Eviction candidate changed")
                    unload_runner(key)

                try:
                    if self.try_evict(identity, revalidate_and_unload):
                        evicted.append(identity)
                        continue
                except Exception:
                    # A failed unload must not be counted as reclaimed memory.
                    pass
                skipped.add(identity)
        return tuple(evicted)

    def acquire(self, identity, load_runner):
        """Protect acquisition; callers using the result must hold runner_use."""
        with self.runner_use(identity):
            return self._acquire(identity, load_runner)

    def _record_memory_failure(self, identity):
        # Caller holds the same lock used to admit new acquisitions.
        self._memory_failures[identity] = self._memory_clock() + MEMORY_RETRY_COOLDOWN

    def _acquire(self, identity, load_runner):
        with self._lock:
            now = self._memory_clock()
            for key, deadline in tuple(self._memory_failures.items()):
                if deadline <= now:
                    del self._memory_failures[key]
            if identity in self._memory_failures:
                raise InsufficientMemoryError('Model memory retry is cooling down')
            pending = self._pending.get(identity)
            leader = pending is None
            if leader:
                now = self._clock()
                self._cooldowns = {
                    key: until for key, until in self._cooldowns.items()
                    if until > now
                }
                if identity in self._cooldowns:
                    raise ModelLoadCooldownError('Model loading is temporarily unavailable')
                pending = Future()
                self._pending[identity] = pending
        if not leader:
            return pending.result()

        # Loading one runner must not block acquisition of other identities.
        try:
            for delay in self.RETRY_DELAYS:
                try:
                    runner = load_runner(identity)
                    break
                except RetryableModelLoadError:
                    self._sleep(delay)
            else:
                runner = load_runner(identity)
        except BaseException as error:
            with self._lock:
                if isinstance(error, MemoryError):
                    self._record_memory_failure(identity)
                elif isinstance(error, Exception):
                    self._cooldowns[identity] = self._clock() + self.FAILURE_COOLDOWN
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
                try:
                    return execute(runner, payload)
                except MemoryError:
                    with self._lock:
                        self._record_memory_failure(identity)
                    raise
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

def process_info(pid):
    """Return a live process's parent PID and start identity, or None."""
    if type(pid) is not int or pid <= 0:
        return None
    try:
        if sys.platform == 'win32':
            import windows_manager
            return windows_manager.process_info(pid)
        if sys.platform.startswith('linux'):
            raw = (Path('/proc') / str(pid) / 'stat').read_text(encoding='utf-8')
            end = raw.rfind(')')
            if end < 0:
                return None
            fields = raw[end + 2:].split()
            if len(fields) <= 19:
                return None
            return int(fields[1]), fields[19]
        if sys.platform == 'darwin':
            result = subprocess.run(
                ['ps', '-o', 'ppid=', '-o', 'lstart=', '-p', str(pid)],
                capture_output=True, text=True, timeout=1, check=False,
            )
            if result.returncode:
                return None
            fields = result.stdout.strip().split(None, 1)
            if len(fields) != 2:
                return None
            return int(fields[0]), fields[1]
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return None


def process_matches(pid, start_identity):
    info = process_info(pid)
    return info is not None and info[1] == str(start_identity)


def is_trusted_descendant(pid, root_pid, root_start):
    """Authorize only a live process in the trusted launcher's process tree."""
    if (type(pid) is not int or type(root_pid) is not int
            or pid <= 0 or root_pid <= 0 or not root_start):
        return False
    root = process_info(root_pid)
    if root is None or root[1] != str(root_start):
        return False
    current = pid
    seen = set()
    for _ in range(64):
        if current in seen:
            return False
        seen.add(current)
        info = process_info(current)
        if info is None:
            return False
        if current == root_pid:
            return info[1] == str(root_start)
        parent = info[0]
        if parent == root_pid:
            return True
        if parent <= 1 or parent == current:
            return False
        current = parent
    return False


def trusted_launch_root():
    """Resolve the trusted application root inherited from the launcher."""
    raw = (os.environ.get('SWEETIEBOT_INFERENCE_ROOT_PID')
           or os.environ.get('VSCODE_PID'))
    if raw:
        try:
            root_pid = int(raw)
        except ValueError:
            raise IPCError('Invalid trusted inference launch PID') from None
    else:
        root_pid = os.getppid()
    info = process_info(root_pid)
    if info is None:
        raise IPCError('Unable to identify the trusted inference launch process')
    return root_pid, info[1]


def endpoint(trusted_root=None):
    suffix = ''
    if trusted_root is not None:
        root_pid, root_start = trusted_root
        token = hashlib.sha256(str(root_start).encode('utf-8')).hexdigest()[:10]
        suffix = f'-{root_pid}-{token}'
    return Path('/tmp') / f'sweetiebot-inference-{os.getuid()}' / f'manager{suffix}.sock'


def peer_credentials(connection):
    """Return kernel-authenticated credentials for a connected local peer."""
    if connection.family != socket.AF_UNIX:
        raise IPCError('Inference IPC requires a Unix-domain socket')

    if sys.platform.startswith('linux') and hasattr(socket, 'SO_PEERCRED'):
        try:
            raw = connection.getsockopt(
                socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('=iII')
            )
            pid, uid, gid = struct.unpack('=iII', raw)
        except (OSError, struct.error):
            raise IPCError('Unable to verify inference IPC peer') from None
    elif sys.platform == 'darwin':
        try:
            # Darwin exposes the peer PID through LOCAL_PEERPID and the
            # effective account credentials through getpeereid(3).
            raw_pid = connection.getsockopt(
                getattr(socket, 'SOL_LOCAL', 0),
                getattr(socket, 'LOCAL_PEERPID', 2),
                struct.calcsize('i'),
            )
            pid = struct.unpack('i', raw_pid)[0]
            getpeereid = ctypes.CDLL(None, use_errno=True).getpeereid
            getpeereid.argtypes = [
                ctypes.c_int, ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)
            ]
            getpeereid.restype = ctypes.c_int
            uid_value, gid_value = ctypes.c_uint(), ctypes.c_uint()
            if getpeereid(
                connection.fileno(), ctypes.byref(uid_value), ctypes.byref(gid_value)
            ) != 0:
                error = ctypes.get_errno()
                raise OSError(error, os.strerror(error))
            uid, gid = uid_value.value, gid_value.value
        except (AttributeError, OSError, struct.error):
            raise IPCError('Unable to verify inference IPC peer') from None
    else:
        raise IPCError('Kernel inference IPC peer credentials are unavailable')

    if pid <= 0 or uid < 0 or gid < 0:
        raise IPCError('Invalid inference IPC peer credentials')
    return PeerCredentials(pid, uid, gid)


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


def read_stream_frame(connection, deadline, buffer):
    """Read one NDJSON response while preserving any subsequent buffered frames."""
    while True:
        newline = buffer.find(b'\n')
        if newline >= 0:
            if newline > MAX_FRAME:
                raise IPCError('Inference IPC frame too large')
            data = bytes(buffer[:newline])
            del buffer[:newline + 1]
            try:
                return json.loads(data.decode('utf-8'), parse_constant=reject_constant)
            except (ValueError, RecursionError):
                raise IPCError('Invalid inference IPC JSON') from None
        if len(buffer) > MAX_FRAME:
            raise IPCError('Inference IPC frame too large')
        connection.settimeout(remaining(deadline))
        chunk = connection.recv(min(65536, MAX_FRAME + 1 - len(buffer)))
        if not chunk:
            raise IPCError('Incomplete inference IPC stream')
        buffer.extend(chunk)


def valid_request(value):
    if not isinstance(value, dict):
        return False
    keys = set(value)
    return (keys in ({'version', 'operation', 'payload'},
                     {'version', 'operation', 'payload', 'stream'})
            and type(value['version']) is int and value['version'] == VERSION
            and type(value['operation']) is str and value['operation'] in INFERENCE_OPERATIONS
            and isinstance(value['payload'], dict)
            and ('stream' not in value or type(value['stream']) is bool))


_REQUEST_CONNECTION = ContextVar("inference_request_connection", default=None)


def request_cancelled():
    """Detect a disconnected client without consuming another protocol frame."""
    context = _REQUEST_CONNECTION.get()
    if context is None:
        return False
    connection, deadline = context
    if time.monotonic() >= deadline:
        return True
    try:
        # The protocol permits exactly one request per connection. Readability
        # after its frame means EOF, reset, or unexpected additional input.
        if os.name == "nt":
            return connection.poll(0)
        return bool(select.select([connection], [], [], 0)[0])
    except (OSError, ValueError):
        return True


def ensure_request_active():
    if request_cancelled():
        raise InterruptedError("Inference client disconnected or deadline expired")


def serve_stream(connection, handler, payload, deadline):
    """Stream one frame at a time so slow consumers backpressure the handler."""
    iterator = None
    try:
        result = handler(payload)
        if isinstance(result, (str, bytes, bytearray, dict)):
            raise IPCError('Streaming inference handler must return an iterable')
        iterator = iter(result)
        # Do not prefetch or queue results: finish each socket write before
        # requesting the next item, so a slow consumer cannot grow a response queue.
        while True:
            ensure_request_active()
            try:
                item = next(iterator)
            except StopIteration:
                break
            ensure_request_active()
            write_frame(connection, {
                'version': VERSION, 'ok': True, 'stream': True, 'result': item
            }, deadline)
        write_frame(connection, {
            'version': VERSION, 'ok': True, 'stream': True, 'done': True
        }, deadline)
    except Exception:
        # A stream may fail after partial output; never expose backend details.
        try:
            write_frame(connection, {'version': VERSION, 'ok': False, 'stream': True}, deadline)
        except (OSError, IPCError):
            pass
    finally:
        # A failed or stalled write must release generator-owned request resources.
        close = getattr(iterator, 'close', None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


def serve_connection(connection, handlers, timeout=DEFAULT_TIMEOUT, *, authorize):
    """Handle one connection after kernel and manager authorization."""
    if not callable(authorize):
        connection.close()
        raise ValueError('Invalid inference IPC authorization callback')
    deadline = time.monotonic() + timeout
    streaming = False
    with connection:
        try:
            peer = peer_credentials(connection)
            if peer.uid != os.getuid():
                raise IPCError('Unauthorized inference IPC client')
            message = read_frame(connection, deadline)
            streaming = isinstance(message, dict) and message.get('stream') is True
            if not valid_request(message):
                raise IPCError('Unsupported inference IPC request')
            if authorize(peer, message['operation']) is not True:
                raise IPCError('Unauthorized inference IPC client')
            if message['operation'] not in handlers:
                raise IPCError('Unsupported inference IPC request')
            handler = handlers[message['operation']]
            token = _REQUEST_CONNECTION.set((connection, deadline))
            try:
                ensure_request_active()
                if streaming:
                    serve_stream(connection, handler, message['payload'], deadline)
                else:
                    result = handler(message['payload'])
                    ensure_request_active()
                    # Preserve provider output unchanged; operation consumers own parsing and validation.
                    write_frame(connection, {'version': VERSION, 'ok': True, 'result': result}, deadline)
            finally:
                _REQUEST_CONNECTION.reset(token)
        except Exception:
            # Do not expose exception details, model data, or arbitrary paths.
            response = {'version': VERSION, 'ok': False}
            if streaming:
                response['stream'] = True
            try:
                write_frame(connection, response, deadline)
            except (OSError, IPCError):
                pass


def serve_forever(server, handlers, stop, timeout=DEFAULT_TIMEOUT, *, authorize,
                  max_workers=DEFAULT_CONNECTION_WORKERS):
    """Serve bounded connections using a mandatory client authorization policy.

    Each connection owns one worker through its complete response stream. When
    every worker is occupied, leave new connections in the listener backlog
    instead of accumulating an unbounded executor queue.
    """
    if type(max_workers) is not int or not 1 <= max_workers <= MAX_CONNECTION_WORKERS:
        raise ValueError('Invalid inference IPC worker count')
    if not callable(getattr(stop, 'is_set', None)):
        raise ValueError('Invalid inference IPC stop event')
    if not callable(authorize):
        raise ValueError('Invalid inference IPC authorization callback')

    previous_timeout = server.gettimeout()
    server.settimeout(0.25)
    capacity = threading.BoundedSemaphore(max_workers)
    executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix='inference-ipc')
    try:
        while not stop.is_set():
            if not capacity.acquire(timeout=0.25):
                continue
            try:
                connection, _address = server.accept()
            except socket.timeout:
                capacity.release()
                continue
            except OSError:
                capacity.release()
                if stop.is_set():
                    break
                raise
            if stop.is_set():
                connection.close()
                capacity.release()
                break
            try:
                future = executor.submit(
                    serve_connection, connection, handlers, timeout, authorize=authorize
                )
            except BaseException:
                connection.close()
                capacity.release()
                raise
            future.add_done_callback(lambda _future: capacity.release())
    finally:
        try:
            executor.shutdown(wait=True)
        finally:
            server.settimeout(previous_timeout)


def request(operation, payload, timeout=DEFAULT_TIMEOUT, *, socket_path=None):
    """Return the operation result unchanged; consumers own output validation."""
    if os.name == "nt":
        import windows_manager
        return windows_manager.request(operation, payload, timeout)
    message = {'version': VERSION, 'operation': operation, 'payload': payload}
    if not valid_request(message):
        raise IPCError('Invalid inference IPC request')
    deadline = time.monotonic() + timeout
    path = Path(socket_path) if socket_path is not None else endpoint()
    check_socket(path)
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(remaining(deadline))
            connection.connect(str(path))
            write_frame(connection, message, deadline)
            response = read_frame(connection, deadline)
    except BrokenPipeError:
        # A peer may reject and close before the client finishes its first write.
        raise IPCError('Inference IPC request failed') from None
    if (not isinstance(response, dict) or set(response) != {'version', 'ok', 'result'}
            or type(response['version']) is not int or response['version'] != VERSION or response['ok'] is not True):
        raise IPCError('Inference IPC request failed')
    return response['result']


def request_stream(operation, payload, timeout=DEFAULT_TIMEOUT, *, socket_path=None):
    """Yield provider result items unchanged without replaying the request."""
    message = {'version': VERSION, 'operation': operation, 'payload': payload, 'stream': True}
    if not valid_request(message):
        raise IPCError('Invalid inference IPC request')
    deadline = time.monotonic() + timeout
    path = Path(socket_path) if socket_path is not None else endpoint()
    check_socket(path)
    buffer = bytearray()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(remaining(deadline))
        connection.connect(str(path))
        write_frame(connection, message, deadline)
        while True:
            response = read_stream_frame(connection, deadline, buffer)
            if (not isinstance(response, dict) or type(response.get('version')) is not int
                    or response['version'] != VERSION or response.get('stream') is not True):
                raise IPCError('Invalid inference IPC stream response')
            keys = set(response)
            if keys == {'version', 'ok', 'stream', 'result'} and response['ok'] is True:
                yield response['result']
            elif (keys == {'version', 'ok', 'stream', 'done'} and response['ok'] is True
                  and response['done'] is True):
                if buffer:
                    raise IPCError('Invalid inference IPC framing')
                return
            elif keys == {'version', 'ok', 'stream'} and response['ok'] is False:
                raise IPCError('Inference IPC request failed')
            else:
                raise IPCError('Invalid inference IPC stream response')


def manager_available(path):
    """Probe a validated endpoint without dispatching an inference request."""
    try:
        check_socket(path)
    except FileNotFoundError:
        return False
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.25)
        try:
            probe.connect(str(path))
        except (ConnectionRefusedError, FileNotFoundError):
            return False
        return True


def restart_control_path(path):
    """Use a separate, narrowly scoped control socket, not the inference RPC."""
    return path.with_name(path.name + ".ctl")


def serve_restart_control(server, stop, trusted_root):
    """Accept only a fixed graceful restart request from the trusted launch tree."""
    server.settimeout(0.25)
    while not stop.is_set():
        try:
            connection, _address = server.accept()
        except socket.timeout:
            continue
        with connection:
            try:
                peer = peer_credentials(connection)
                if (peer.uid != os.getuid()
                        or not is_trusted_descendant(peer.pid, *trusted_root)):
                    continue
                deadline = time.monotonic() + 1
                message = read_frame(connection, deadline)
                if (not isinstance(message, dict) or set(message) != {"restart"}
                        or message["restart"] is not True or stop.is_set()):
                    continue
                # Stop accepting new inference work; serve_forever drains its
                # admitted handlers before the supervised process exits.
                stop.set()
                write_frame(connection, {"accepted": True}, deadline)
            except (OSError, IPCError, ValueError):
                # No request replay or process signalling on a failed handshake.
                continue


def restart_manager(*, socket_path=None, trusted_root=None):
    """Request a graceful restart of an existing manager in this launch tree."""
    if os.name == "nt":
        import windows_manager
        return windows_manager.restart()
    root = trusted_root if trusted_root is not None else trusted_launch_root()
    if not is_trusted_descendant(os.getpid(), *root):
        raise IPCError("The inference manager belongs to another launch tree")
    path = Path(socket_path) if socket_path is not None else endpoint(root)
    control = restart_control_path(path)
    try:
        check_socket(control)
        deadline = time.monotonic() + 2
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(remaining(deadline))
            connection.connect(str(control))
            write_frame(connection, {"restart": True}, deadline)
            result = read_frame(connection, deadline)
        if (not isinstance(result, dict) or set(result) != {"accepted"}
                or result["accepted"] is not True):
            raise IPCError("Invalid restart acknowledgement")
    except (OSError, IPCError, ValueError):
        raise IPCError("Restart was not acknowledged. Check the manager before retrying.") from None


def ensure_manager(*, socket_path=None, command=None, startup_timeout=5,
                   trusted_root=None):
    """Start one manager for a live trusted launch tree.

    A separate startup lease prevents simultaneous clients from launching
    duplicate supervisors. The manager authorizes only descendants of the
    recorded launch root and stops when that root exits.
    """
    if (type(startup_timeout) not in (int, float) or not math.isfinite(startup_timeout)
            or startup_timeout <= 0):
        raise ValueError("Invalid inference manager startup timeout")
    if command is None and trusted_root is None:
        trusted_root = trusted_launch_root()
    path = Path(socket_path) if socket_path is not None else endpoint(trusted_root)
    check_directory(path, create=True)
    if manager_available(path):
        return path

    if command is None:
        root_pid, root_start = trusted_root
        script = Path(__file__).with_name("manager.py") if Path(__file__).name == "ipc.py" else Path(__file__).with_name("inference-manager.py")
        command = [
            sys.executable, str(script), "--supervise", "--socket-path", str(path),
            "--trusted-root-pid", str(root_pid), "--trusted-root-start", str(root_start),
        ]
    else:
        command = [str(part) for part in command]
    if not command or not command[0]:
        raise ValueError("Invalid inference manager command")

    deadline = time.monotonic() + startup_timeout
    startup_lease = path.with_name(path.name + ".startup")
    try:
        with manager_lease(startup_lease):
            if manager_available(path):
                return path
            try:
                file_actions = [
                    (os.POSIX_SPAWN_OPEN, 0, os.devnull, os.O_RDONLY, 0),
                    (os.POSIX_SPAWN_OPEN, 1, os.devnull, os.O_WRONLY, 0),
                    (os.POSIX_SPAWN_OPEN, 2, os.devnull, os.O_WRONLY, 0),
                ]
                os.posix_spawn(
                    command[0], command, os.environ.copy(),
                    file_actions=file_actions, setpgroup=0,
                )
            except OSError:
                raise IPCError("Unable to start the inference manager") from None
            while time.monotonic() < deadline:
                if manager_available(path):
                    return path
                time.sleep(min(0.05, max(0, deadline - time.monotonic())))
    except BlockingIOError:
        # Another client owns startup; wait for its listener instead of spawning
        # another supervisor or taking over a possibly live manager.
        while time.monotonic() < deadline:
            if manager_available(path):
                return path
            time.sleep(min(0.05, max(0, deadline - time.monotonic())))

    raise IPCError("The inference manager did not become available")

def request_manager(operation, payload, timeout=DEFAULT_TIMEOUT, *, socket_path=None,
                    startup_timeout=5, command=None):
    """Ensure the trusted launch tree's manager is listening, then dispatch once."""
    if os.name == "nt":
        import windows_manager
        return windows_manager.request(operation, payload, timeout, startup_timeout)
    trusted_root = trusted_launch_root() if command is None else None
    path = Path(socket_path) if socket_path is not None else endpoint(trusted_root)
    path = ensure_manager(
        socket_path=path, command=command, startup_timeout=startup_timeout,
        trusted_root=trusted_root,
    )
    return request(operation, payload, timeout, socket_path=path)
