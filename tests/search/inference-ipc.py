"""Cross-language contract tests with an isolated private Unix socket."""
import importlib.util
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('inference_ipc', ROOT / 'scripts/inference-ipc.py')
ipc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ipc)


class InferenceIPCTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir='/tmp', prefix='sweetie-ipc-test-')
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'manager.sock'

    def serve(self, server, handlers):
        server.settimeout(5)
        thread = threading.Thread(target=lambda: ipc.serve_connection(server.accept()[0], handlers, 5))
        thread.start()
        self.addCleanup(thread.join, 6)
        return thread

    def test_python_and_javascript_round_trip(self):
        with ipc.listener(self.path) as server:
            handlers = {'echo': lambda value: value}
            payload = {'prompt': 'pony 🦄\nnext line', 'options': {'temperature': 0}}
            thread = self.serve(server, handlers)
            self.assertEqual(ipc.request('echo', payload, socket_path=self.path), payload)
            thread.join(5)
            thread = self.serve(server, handlers)
            result = subprocess.run([
                'node', '-e',
                'require(process.argv[1]).request("echo", JSON.parse(process.argv[2]), 5000, process.argv[3])'
                '.then(value => console.log(JSON.stringify(value)), () => process.exitCode = 1);',
                str(ROOT / 'extension/search/inference-ipc.js'), json.dumps(payload), str(self.path)
            ], check=True, capture_output=True, text=True, timeout=10)
            self.assertEqual(json.loads(result.stdout), payload)
            thread.join(5)
        self.assertFalse(self.path.exists())

    def test_private_endpoint_and_no_replacement(self):
        with ipc.listener(self.path):
            with self.assertRaises(OSError):
                with ipc.listener(self.path):
                    self.fail('Replaced a live socket')
            self.assertTrue(self.path.is_socket())
            self.path.parent.chmod(0o755)
            try:
                with self.assertRaises(ipc.IPCError):
                    ipc.request('echo', {}, socket_path=self.path)
                result = subprocess.run([
                    'node', '-e',
                    'require(process.argv[1]).request("echo", {}, 1000, process.argv[2])'
                    '.then(() => process.exitCode = 1, () => {});',
                    str(ROOT / 'extension/search/inference-ipc.js'), str(self.path)
                ], timeout=5)
                self.assertEqual(result.returncode, 0)
            finally:
                self.path.parent.chmod(0o700)
        self.path.symlink_to('/dev/null')
        with self.assertRaises(ipc.IPCError):
            ipc.request('echo', {}, socket_path=self.path)

    def test_invalid_requests_do_not_dispatch(self):
        calls = []
        with ipc.listener(self.path) as server:
            for frame in (b'{bad}\n', b'{"version":2,"operation":"echo","payload":{}}\n',
                          b'{"version":1,"operation":"unknown","payload":{}}\n', b'{}\n{}\n'):
                thread = self.serve(server, {'echo': calls.append})
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.settimeout(5)
                    client.connect(str(self.path))
                    client.sendall(frame)
                    self.assertEqual(json.loads(client.recv(1024)), {'version': 1, 'ok': False})
                thread.join(5)
        self.assertEqual(calls, [])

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
