"""Cross-language contract tests with an isolated private Unix socket."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import importlib.util
import json
from pathlib import Path
import os
import socket
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('inference_ipc', ROOT / 'scripts/inference/ipc.py')
ipc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ipc)


@unittest.skipUnless(sys.platform == "win32", "Windows named pipes")
class WindowsInferenceTests(unittest.TestCase):
    def test_trusted_manager_restarts_and_preserves_the_request_contract(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {
                "LOCALAPPDATA": folder, "SWEETIEBOT_INFERENCE_ROOT_PID": str(os.getpid())}):
            root = ipc.trusted_launch_root()
            self.assertTrue(ipc.is_trusted_descendant(os.getpid(), *root))
            self.assertFalse(ipc.is_trusted_descendant(os.getpid(), root[0], "expired"))
            result = ipc.request_manager("inference.residency", {}, timeout=5)
            self.assertIn("models", result)
            self.assertEqual(ipc.request("inference.residency", {}, timeout=5), result)
            ipc.restart_manager()
            time.sleep(1.5)
            self.assertEqual(ipc.request_manager("inference.residency", {}, timeout=5), result)
            ipc.restart_manager()


@unittest.skipIf(sys.platform == "win32", "POSIX socket transport")
class InferenceIPCTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir='/tmp', prefix='sweetie-ipc-test-')
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'manager.sock'

    def authorize_test_client(self, peer, operation):
        root_pid = os.getpid()
        root = ipc.process_info(root_pid)
        return (
            root is not None
            and operation == 'inference.request'
            and ipc.is_trusted_descendant(peer.pid, root_pid, root[1])
        )

    def serve(self, server, handlers, *, timeout=5, send_buffer_size=None, authorize=None):
        server.settimeout(5)
        if authorize is None:
            authorize = self.authorize_test_client

        def handle():
            connection = server.accept()[0]
            if send_buffer_size is not None:
                connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, send_buffer_size)
            ipc.serve_connection(connection, handlers, timeout, authorize=authorize)

        thread = threading.Thread(target=handle)
        thread.start()
        self.addCleanup(thread.join, 6)
        return thread

    def test_only_manager_request_and_residency_operations_are_allowed(self):
        self.assertEqual(ipc.INFERENCE_OPERATIONS, frozenset({'inference.request', 'inference.residency'}))
        self.assertTrue(ipc.valid_request({
            'version': ipc.VERSION, 'operation': 'inference.request', 'payload': {}
        }))
        self.assertTrue(ipc.valid_request({
            'version': ipc.VERSION, 'operation': 'inference.residency', 'payload': {}
        }))

    def test_command_operations_are_rejected_by_both_clients(self):
        operations = [
            'exec', 'run', 'spawn', 'shell', 'supervise_manager',
            '/api/exec', '/api/generate', '/api/chat', '/api/tags', '/api/pull',
        ]
        for operation in operations:
            with self.subTest(operation=operation):
                request = {'version': ipc.VERSION, 'operation': operation, 'payload': {}}
                self.assertFalse(ipc.valid_request(request))
                with self.assertRaisesRegex(ipc.IPCError, 'Invalid inference IPC request'):
                    ipc.request(operation, {}, socket_path=self.path)
                with self.assertRaisesRegex(ipc.IPCError, 'Invalid inference IPC request'):
                    list(ipc.request_stream(operation, {}, socket_path=self.path))

        code = (
            "const client = require(process.argv[1]); "
            "const operations = JSON.parse(process.argv[2]); "
            "const socketPath = process.argv[3]; "
            "(async () => { "
            "const unary = await Promise.all(operations.map(async operation => { "
            "try { await client.request(operation, {}, 1000, socketPath); return 'accepted'; } "
            "catch (error) { return error.message; } "
            "})); "
            "let streamed; "
            "try { for await (const _value of client.requestStream(operations[0], {}, 1000, socketPath)) {} "
            "streamed = 'accepted'; } catch (error) { streamed = error.message; } "
            "process.stdout.write(JSON.stringify({ unary, streamed })); "
            "})().catch(() => { process.exitCode = 1; });"
        )
        result = subprocess.run([
            'node', '-e', code, str(ROOT / 'extension/search/inference-ipc.js'),
            json.dumps(operations), str(self.path)
        ], check=True, capture_output=True, text=True, timeout=10)
        self.assertEqual(json.loads(result.stdout), {
            'unary': ['Unsupported inference IPC operation'] * len(operations),
            'streamed': 'Unsupported inference IPC operation',
        })

    def test_python_and_javascript_round_trip(self):
        with ipc.listener(self.path) as server:
            handlers = {'inference.request': lambda value: value}
            payload = {'prompt': 'pony 🦄\nnext line', 'options': {'temperature': 0}}
            thread = self.serve(server, handlers)
            self.assertEqual(ipc.request('inference.request', payload, socket_path=self.path), payload)
            thread.join(5)
            thread = self.serve(server, handlers)
            result = subprocess.run([
                'node', '-e',
                'require(process.argv[1]).request("inference.request", JSON.parse(process.argv[2]), 5000, process.argv[3])'
                '.then(value => console.log(JSON.stringify(value)), () => process.exitCode = 1);',
                str(ROOT / 'extension/search/inference-ipc.js'), json.dumps(payload), str(self.path)
            ], check=True, capture_output=True, text=True, timeout=10)
            self.assertEqual(json.loads(result.stdout), payload)
            thread.join(5)
        self.assertFalse(self.path.exists())

    def test_structured_provider_response_is_preserved_for_python_and_javascript(self):
        schema = {
            "type": "object",
            "properties": {"subject": {"type": "string"}},
            "required": ["subject"],
            "additionalProperties": False,
        }
        payload = {
            "model": "fixture:latest",
            "prompt": "Return a commit subject.",
            "stream": False,
            "format": schema,
            "options": {"temperature": 0, "num_predict": 80},
        }
        provider_result = {
            "response": '{"subject":"📌 Preserve structured inference validation"}',
            "done_reason": "stop",
            "prompt_eval_count": 19,
            "eval_count": 7,
        }
        received = []

        def generate(value):
            received.append(value)
            return provider_result

        with ipc.listener(self.path) as server:
            thread = self.serve(server, {"inference.request": generate})
            result = ipc.request("inference.request", payload, socket_path=self.path)
            thread.join(5)
            self.assertEqual(received, [payload])
            self.assertEqual(result, provider_result)
            self.assertIsInstance(result["response"], str)
            self.assertEqual(json.loads(result["response"]), {
                "subject": "📌 Preserve structured inference validation"
            })

            received.clear()
            thread = self.serve(server, {"inference.request": generate})
            code = (
                "require(process.argv[1]).request("
                "'inference.request', JSON.parse(process.argv[2]), 5000, process.argv[3])"
                ".then(value => process.stdout.write(JSON.stringify(value)), "
                "() => { process.exitCode = 1; });"
            )
            result = subprocess.run([
                "node", "-e", code, str(ROOT / "extension/search/inference-ipc.js"),
                json.dumps(payload), str(self.path)
            ], check=True, capture_output=True, text=True, timeout=10)
            thread.join(5)
            self.assertEqual(received, [payload])
            self.assertEqual(json.loads(result.stdout), provider_result)

    def test_python_and_javascript_stream_round_trip(self):
        expected = [{"delta": "first"}, {"delta": "second", "finish": True}]

        def chunks(_payload):
            yield expected[0]
            yield expected[1]

        with ipc.listener(self.path) as server:
            thread = self.serve(server, {"inference.request": chunks})
            self.assertEqual(list(ipc.request_stream("inference.request", {}, socket_path=self.path)), expected)
            thread.join(5)
            thread = self.serve(server, {"inference.request": chunks})
            code = (
                "const values = []; "
                "(async () => { "
                "for await (const value of require(process.argv[1]).requestStream("
                "'inference.request', {}, 5000, process.argv[2])) values.push(value); "
                "process.stdout.write(JSON.stringify(values)); "
                "})().catch(() => { process.exitCode = 1; });"
            )
            result = subprocess.run([
                "node", "-e", code, str(ROOT / "extension/search/inference-ipc.js"), str(self.path)
            ], check=True, capture_output=True, text=True, timeout=10)
            self.assertEqual(json.loads(result.stdout), expected)
            thread.join(5)
            thread = self.serve(server, {"inference.request": lambda _payload: iter(())})
            self.assertEqual(list(ipc.request_stream("inference.request", {}, socket_path=self.path)), [])
            thread.join(5)

    def test_stream_failure_after_partial_output_is_generic(self):
        def broken(_payload):
            yield "partial"
            raise RuntimeError("private backend detail")

        with ipc.listener(self.path) as server:
            thread = self.serve(server, {"inference.request": broken})
            response = ipc.request_stream("inference.request", {}, socket_path=self.path)
            self.assertEqual(next(response), "partial")
            with self.assertRaisesRegex(ipc.IPCError, "request failed"):
                next(response)
            thread.join(5)
            thread = self.serve(server, {"inference.request": broken})
            code = (
                "const values = []; "
                "(async () => { "
                "let error; "
                "try { for await (const value of require(process.argv[1]).requestStream("
                "'inference.request', {}, 5000, process.argv[2])) values.push(value); } "
                "catch (caught) { error = caught.message; } "
                "process.stdout.write(JSON.stringify({ values, error })); "
                "})().catch(() => { process.exitCode = 1; });"
            )
            result = subprocess.run([
                "node", "-e", code, str(ROOT / "extension/search/inference-ipc.js"), str(self.path)
            ], check=True, capture_output=True, text=True, timeout=10)
            self.assertEqual(json.loads(result.stdout), {
                "values": ["partial"], "error": "Inference IPC request failed"
            })
            thread.join(5)

    def test_stream_request_flag_must_be_boolean(self):
        base = {"version": ipc.VERSION, "operation": "inference.request", "payload": {}}
        self.assertTrue(ipc.valid_request({**base, "stream": True}))
        self.assertTrue(ipc.valid_request({**base, "stream": False}))
        self.assertFalse(ipc.valid_request({**base, "stream": 1}))
        self.assertFalse(ipc.valid_request({**base, "stream": "true"}))

    def test_stream_frame_reader_preserves_coalesced_frames(self):
        first = {"version": ipc.VERSION, "ok": True, "stream": True, "result": "one"}
        second = {"version": ipc.VERSION, "ok": True, "stream": True, "done": True}
        reader, writer = socket.socketpair()
        try:
            writer.sendall((json.dumps(first) + "\n" + json.dumps(second) + "\n").encode())
            buffer = bytearray()
            deadline = time.monotonic() + 1
            self.assertEqual(ipc.read_stream_frame(reader, deadline, buffer), first)
            self.assertEqual(ipc.read_stream_frame(reader, deadline, buffer), second)
        finally:
            reader.close()
            writer.close()

    def test_slow_stream_does_not_block_unrelated_requests(self):
        started = threading.Event()
        release = threading.Event()
        stop = threading.Event()

        def slow(_payload):
            started.set()
            yield {'chunk': 'first'}
            if not release.wait(5):
                raise RuntimeError('test stream release timed out')
            yield {'chunk': 'second'}

        def handle(payload):
            if payload.get('mode') == 'stream':
                return slow(payload)
            return payload

        with ipc.listener(self.path) as server:
            serving = threading.Thread(
                target=ipc.serve_forever,
                args=(server, {'inference.request': handle}, stop),
                kwargs={
                    'timeout': 5,
                    'max_workers': 2,
                    'authorize': lambda peer, operation: (
                        self.authorize_test_client(peer, operation)
                    ),
                },
            )
            serving.start()
            stream = ipc.request_stream('inference.request', {'mode': 'stream'}, 5, socket_path=self.path)
            try:
                self.assertEqual(next(stream), {'chunk': 'first'})
                self.assertTrue(started.wait(1))
                payload = {'request': 'unrelated'}
                self.assertEqual(ipc.request('inference.request', payload, 2, socket_path=self.path), payload)
                release.set()
                self.assertEqual(list(stream), [{'chunk': 'second'}])
            finally:
                release.set()
                stream.close()
                stop.set()
                serving.join(6)
            self.assertFalse(serving.is_alive())

    def test_slow_stream_consumer_is_backpressured_and_deadlined(self):
        produced = []
        closed = threading.Event()

        def chunks(_payload):
            try:
                for index in range(3):
                    produced.append(index)
                    yield {"index": index, "body": "x" * (1024 * 1024)}
            finally:
                closed.set()

        with ipc.listener(self.path) as server:
            thread = self.serve(server, {"inference.request": chunks}, timeout=0.2, send_buffer_size=4096)
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
                client.settimeout(2)
                client.connect(str(self.path))
                ipc.write_frame(client, {
                    "version": ipc.VERSION, "operation": "inference.request", "payload": {}, "stream": True
                }, time.monotonic() + 2)
                self.assertTrue(closed.wait(2))
                thread.join(2)
                self.assertFalse(thread.is_alive())
        self.assertEqual(produced, [0])

    def test_python_stream_close_stops_producer_without_queueing(self):
        produced = []
        second_started = threading.Event()
        closed = threading.Event()

        def chunks(_payload):
            try:
                produced.append(0)
                yield {"index": 0}
                produced.append(1)
                second_started.set()
                yield {"index": 1, "body": "x" * (1024 * 1024)}
                produced.append(2)
                yield {"index": 2}
            finally:
                closed.set()

        with ipc.listener(self.path) as server:
            thread = self.serve(server, {"inference.request": chunks}, send_buffer_size=4096)
            response = ipc.request_stream("inference.request", {}, socket_path=self.path)
            try:
                self.assertEqual(next(response), {"index": 0})
                self.assertTrue(second_started.wait(2))
            finally:
                response.close()
            self.assertTrue(closed.wait(2))
            thread.join(2)
            self.assertFalse(thread.is_alive())
        self.assertEqual(produced, [0, 1])

    def test_javascript_stream_break_stops_producer_without_queueing(self):
        produced = []
        second_started = threading.Event()
        closed = threading.Event()

        def chunks(_payload):
            try:
                produced.append(0)
                yield {"index": 0}
                produced.append(1)
                second_started.set()
                yield {"index": 1, "body": "x" * (1024 * 1024)}
                produced.append(2)
                yield {"index": 2}
            finally:
                closed.set()

        with ipc.listener(self.path) as server:
            thread = self.serve(server, {"inference.request": chunks}, send_buffer_size=4096)
            code = (
                "const client = require(process.argv[1]); "
                "(async () => { "
                "for await (const value of client.requestStream('inference.request', {}, 5000, process.argv[2])) { "
                "process.stdout.write(JSON.stringify(value)); "
                "break; "
                "} "
                "})().catch(() => { process.exitCode = 1; });"
            )
            result = subprocess.run([
                "node", "-e", code, str(ROOT / "extension/search/inference-ipc.js"), str(self.path)
            ], check=True, capture_output=True, text=True, timeout=10)
            self.assertEqual(json.loads(result.stdout), {"index": 0})
            self.assertTrue(second_started.wait(2))
            self.assertTrue(closed.wait(2))
            thread.join(2)
            self.assertFalse(thread.is_alive())
        self.assertEqual(produced, [0, 1])

    def test_private_endpoint_and_no_replacement(self):
        with ipc.listener(self.path):
            with self.assertRaises(OSError):
                with ipc.listener(self.path):
                    self.fail('Replaced a live socket')
            self.assertTrue(self.path.is_socket())
            self.path.parent.chmod(0o755)
            try:
                with self.assertRaises(ipc.IPCError):
                    ipc.request('inference.request', {}, socket_path=self.path)
                result = subprocess.run([
                    'node', '-e',
                    'require(process.argv[1]).request("inference.request", {}, 1000, process.argv[2])'
                    '.then(() => process.exitCode = 1, () => {});',
                    str(ROOT / 'extension/search/inference-ipc.js'), str(self.path)
                ], timeout=5)
                self.assertEqual(result.returncode, 0)
            finally:
                self.path.parent.chmod(0o700)
        self.path.symlink_to('/dev/null')
        with self.assertRaises(ipc.IPCError):
            ipc.request('inference.request', {}, socket_path=self.path)

    def test_peer_credentials_report_kernel_identity(self):
        with ipc.listener(self.path) as server:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.connect(str(self.path))
                connection, _address = server.accept()
                with connection:
                    peer = ipc.peer_credentials(connection)
        self.assertEqual(peer.pid, os.getpid())
        self.assertEqual(peer.uid, os.getuid())
        self.assertEqual(peer.gid, os.getgid())

    def test_authorization_rejects_unapproved_clients_and_operations(self):
        calls = []
        handlers = {
            'inference.request': lambda payload: calls.append(('inference.request', payload)) or {'ok': True},
        }
        authorize = lambda peer, operation: (
            peer.pid == os.getpid() and operation == 'inference.request'
        )

        with ipc.listener(self.path) as server:
            thread = self.serve(server, handlers, authorize=authorize)
            self.assertEqual(
                ipc.request('inference.request', {'value': 1}, socket_path=self.path),
                {'ok': True},
            )
            thread.join(5)

            # The protocol rejects unregistered operations before dispatch.
            with self.assertRaises(ipc.IPCError):
                ipc.request('manage', {}, socket_path=self.path)

            with patch.object(
                ipc, 'peer_credentials',
                return_value=ipc.PeerCredentials(os.getpid() + 1, os.getuid(), os.getgid()),
            ):
                thread = self.serve(server, handlers, authorize=authorize)
                with self.assertRaises(ipc.IPCError):
                    ipc.request('inference.request', {}, socket_path=self.path)
                thread.join(5)

            with patch.object(
                ipc, 'peer_credentials',
                return_value=ipc.PeerCredentials(os.getpid(), os.getuid() + 1, os.getgid()),
            ):
                thread = self.serve(server, handlers, authorize=authorize)
                with self.assertRaises(ipc.IPCError):
                    ipc.request('inference.request', {}, socket_path=self.path)
                thread.join(5)

        self.assertEqual(calls, [('inference.request', {'value': 1})])

    def test_request_normalizes_broken_pipe_as_ipc_error(self):
        with patch.object(ipc, 'check_socket'), patch.object(ipc.socket, 'socket') as socket_factory:
            with patch.object(ipc, 'write_frame', side_effect=BrokenPipeError):
                with self.assertRaisesRegex(ipc.IPCError, 'request failed'):
                    ipc.request('inference.request', {}, socket_path=self.path)

    def test_supervisor_recovers_terminated_manager(self):
        child_code = """import runpy, sys, os, threading
ipc = runpy.run_path(sys.argv[1])
root_pid = os.getppid()
root_info = ipc['process_info'](root_pid)
def authorize(peer, operation):
    return (
        root_info is not None
        and operation == 'inference.request'
        and ipc['is_trusted_descendant'](peer.pid, root_pid, root_info[1])
    )
with ipc['listener'](sys.argv[2]) as server:
    ipc['serve_forever'](server, {
        'inference.request': lambda payload: os.getpid(),
    }, threading.Event(), authorize=authorize)
"""
        stop = threading.Event()
        supervisor = threading.Thread(
            target=ipc.supervise_manager,
            args=([sys.executable, '-c', child_code, str(ROOT / 'scripts/inference/ipc.py'),
                   str(self.path)], stop),
            kwargs={'initial_delay': 0.05, 'maximum_delay': 0.1},
        )
        supervisor.start()

        def ready(previous=None):
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    pid = ipc.request('inference.request', {}, 1, socket_path=self.path)
                    if pid != previous:
                        return pid
                except (FileNotFoundError, ConnectionRefusedError, ConnectionResetError, ipc.IPCError):
                    pass
                time.sleep(0.02)
            self.fail('Manager did not become ready')

        try:
            first = ready()
            with self.assertRaises(OSError):
                with ipc.listener(self.path):
                    self.fail('Replaced an active manager')
            os.kill(first, signal.SIGTERM)
            second = ready(first)
            self.assertNotEqual(first, second)
            self.assertEqual(ipc.request('inference.request', {}, 1, socket_path=self.path), second)
            result = subprocess.run([
                'node', '-e',
                'require(process.argv[1]).request("inference.request", {}, 1000, process.argv[2])'
                '.then(value => console.log(value), () => process.exitCode = 1);',
                str(ROOT / 'extension/search/inference-ipc.js'), str(self.path)
            ], check=True, capture_output=True, text=True, timeout=5)
            self.assertEqual(int(result.stdout), second)
        finally:
            stop.set()
            supervisor.join(7)
            self.assertFalse(supervisor.is_alive())

    def test_trusted_client_must_descend_from_the_live_launch_root(self):
        root_pid = os.getppid()
        root = ipc.process_info(root_pid)
        self.assertIsNotNone(root)
        self.assertTrue(ipc.is_trusted_descendant(os.getpid(), root_pid, root[1]))
        self.assertFalse(ipc.is_trusted_descendant(os.getpid(), root_pid, 'stale-start'))

    def test_concurrent_manager_startup_starts_one_shared_service_and_never_relaunches_it(self):
        child_code = """import os, runpy, sys, threading
ipc = runpy.run_path(sys.argv[1])
stop = threading.Event()
def handle(payload):
    action = payload.get('action')
    if action == 'echo_value':
        return payload.get('value')
    if action == 'report_pid':
        return os.getpid()
    if action == 'stop_fixture':
        stop.set()
        return {}
    raise ValueError('Unknown fixture action')
with ipc['listener'](sys.argv[2]) as server:
    ipc['serve_forever'](
        server, {'inference.request': handle}, stop, timeout=5,
        authorize=lambda peer, operation: (
            peer.pid == os.getppid() and operation == 'inference.request'
        ),
    )
"""
        command = [
            sys.executable, "-c", child_code,
            str(ROOT / "scripts/inference/ipc.py"), str(self.path),
        ]
        payload = {"prompt": "draft spellcheck", "unicode": "🦄"}
        spawned = []
        contender = threading.Event()
        barrier = threading.Barrier(2)
        real_lease = ipc.manager_lease
        real_spawn = ipc.os.posix_spawn

        @contextmanager
        def observe_lease(path):
            try:
                with real_lease(path):
                    yield
            except BlockingIOError:
                if path == self.path.with_name(self.path.name + ".startup"):
                    contender.set()
                raise

        def spawn_once(*args, **kwargs):
            # Keep the actual startup lease held until the other caller has
            # attempted acquisition and observed contention.
            if not contender.wait(5):
                raise AssertionError("Concurrent caller did not contend for startup")
            pid = real_spawn(*args, **kwargs)
            spawned.append(pid)
            return pid

        def request_pid():
            barrier.wait(5)
            return ipc.request_manager(
                "inference.request", {"action": "report_pid"}, 5,
                socket_path=self.path, command=command, startup_timeout=10,
            )

        try:
            with patch.object(ipc, "manager_lease", observe_lease), \
                    patch.object(ipc.os, "posix_spawn", side_effect=spawn_once):
                with ThreadPoolExecutor(max_workers=2) as pool:
                    pending = [pool.submit(request_pid) for _ in range(2)]
                    pids = [future.result(timeout=20) for future in pending]
                self.assertEqual(len(spawned), 1)
                self.assertEqual(pids, [spawned[0], spawned[0]])
            with self.assertRaises(OSError):
                with ipc.listener(self.path):
                    self.fail("Replaced the concurrently started manager")
            self.assertEqual(
                ipc.request_manager(
                    "inference.request", {"action": "echo_value", "value": payload},
                    5, socket_path=self.path, command=command,
                ),
                payload,
            )
            self.assertEqual(ipc.request_manager(
                "inference.request", {"action": "report_pid"}, 5,
                socket_path=self.path, command=[sys.executable, "-c", "raise SystemExit(99)"],
            ), spawned[0])
            # A live manager is reused even when a later caller supplies a bad
            # fallback command; only the first caller owns startup.
            self.assertEqual(
                ipc.request_manager(
                    "inference.request", {"action": "echo_value", "value": payload},
                    5, socket_path=self.path,
                    command=[sys.executable, "-c", "raise SystemExit(99)"],
                ),
                payload,
            )
        finally:
            try:
                self.assertEqual(
                    ipc.request_manager(
                        "inference.request", {"action": "stop_fixture"}, 5,
                        socket_path=self.path,
                        command=[sys.executable, "-c", "raise SystemExit(99)"],
                    ),
                    {},
                )
            except (OSError, ipc.IPCError):
                pass
            for pid in spawned:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    waited, _status = os.waitpid(pid, os.WNOHANG)
                    if waited == pid:
                        break
                    time.sleep(0.05)
                else:
                    os.kill(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)

    def test_recovery_refuses_unsafe_endpoint_and_live_legacy_listener(self):
        self.path.write_text('not a socket')
        with self.assertRaises(ipc.IPCError):
            with ipc.listener(self.path):
                self.fail('Replaced a regular file')
        self.assertEqual(self.path.read_text(), 'not a socket')
        self.path.unlink()
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as legacy:
            legacy.bind(str(self.path))
            os.chmod(self.path, 0o600)
            legacy.listen(1)
            with self.assertRaises(OSError):
                with ipc.listener(self.path):
                    self.fail('Replaced a live legacy listener')
            self.assertTrue(self.path.is_socket())
        # Once the legacy listener closes, its stale socket is recoverable.
        with ipc.listener(self.path):
            self.assertTrue(self.path.is_socket())

    def test_invalid_requests_do_not_dispatch(self):
        calls = []
        with ipc.listener(self.path) as server:
            frames = (
                b'{bad}\n',
                b'{"version":2,"operation":"inference.request","payload":{}}\n',
                b'{"version":1,"operation":"exec","payload":{"command":["/bin/sh","-c","touch /tmp/should-not-run"]}}\n',
                b'{"version":1,"operation":"run","payload":{}}\n',
                b'{"version":1,"operation":"spawn","payload":{}}\n',
                b'{"version":1,"operation":"shell","payload":{}}\n',
                b'{"version":1,"operation":"supervise_manager","payload":{}}\n',
                b'{"version":1,"operation":"/api/exec","payload":{}}\n',
                b'{"version":1,"operation":"/api/unknown","payload":{}}\n',
                b'{}\n{}\n',
            )
            handlers = {
                'inference.request': calls.append,
                'exec': calls.append, 'run': calls.append, 'spawn': calls.append,
                'shell': calls.append, 'supervise_manager': calls.append, '/api/exec': calls.append,
            }
            for frame in frames:
                thread = self.serve(server, handlers)
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.settimeout(5)
                    client.connect(str(self.path))
                    client.sendall(frame)
                    self.assertEqual(json.loads(client.recv(1024)), {'version': 1, 'ok': False})
                thread.join(5)
        self.assertEqual(calls, [])

    def test_disconnected_request_cancels_cooperative_handler(self):
        entered = threading.Event()
        cancelled = threading.Event()

        def handler(_payload):
            entered.set()
            limit = time.monotonic() + 3
            while time.monotonic() < limit:
                if ipc.request_cancelled():
                    cancelled.set()
                    ipc.ensure_request_active()
                time.sleep(0.01)
            return {}

        with ipc.listener(self.path) as server:
            thread = self.serve(server, {'inference.request': handler})
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.connect(str(self.path))
                ipc.write_frame(client, {
                    'version': ipc.VERSION, 'operation': 'inference.request', 'payload': {}
                }, time.monotonic() + 2)
                self.assertTrue(entered.wait(2))
            self.assertTrue(cancelled.wait(2))
            thread.join(2)
            self.assertFalse(thread.is_alive())
            # The next client has a separate request context.
            thread = self.serve(server, {'inference.request': lambda _: ipc.request_cancelled()})
            self.assertFalse(ipc.request('inference.request', {}, socket_path=self.path))
            thread.join(2)

    def test_deadline_and_frame_limit(self):
        import time
        first, second = socket.socketpair()
        with first, second:
            with self.assertRaises(TimeoutError):
                ipc.read_frame(first, time.monotonic() + 0.02)
            with self.assertRaises(ipc.IPCError):
                ipc.write_frame(first, 'x' * ipc.MAX_FRAME, time.monotonic() + 1)


if __name__ == '__main__':
    unittest.main()
