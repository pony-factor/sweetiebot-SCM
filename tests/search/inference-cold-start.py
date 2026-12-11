"""Concurrent model acquisition through the shared IPC handler boundary."""
from concurrent.futures import Future, ThreadPoolExecutor
import importlib.util
from pathlib import Path
import socket
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('inference_ipc', ROOT / 'scripts/inference-ipc.py')
ipc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ipc)


class ColdStartTests(unittest.TestCase):
    def setUp(self):
        self.coordinator = ipc.ColdStartCoordinator()
        self.started = threading.Event()
        self.joined = threading.Event()
        self.release = threading.Event()
        self.pool = ThreadPoolExecutor(max_workers=4)
        self.addCleanup(self.pool.shutdown)
        self.addCleanup(self.release.set)
        joined = self.joined

        class TrackingFuture(Future):
            def result(self, timeout=None):
                joined.set()
                return super().result(timeout)

        future_patch = patch.object(ipc, 'Future', TrackingFuture)
        future_patch.start()
        self.addCleanup(future_patch.stop)

    def wait(self, event):
        self.assertTrue(event.wait(5), 'Timed out waiting for concurrent acquisition')

    def call(self, handlers, operation, payload):
        server, client = socket.socketpair()
        self.pool.submit(ipc.serve_connection, server, handlers, 10)
        with client:
            deadline = time.monotonic() + 10
            ipc.write_frame(client, {'version': 1, 'operation': operation, 'payload': payload}, deadline)
            return ipc.read_frame(client, deadline)

    def test_different_operations_share_start_but_not_inference(self):
        loads = []
        runner = object()
        identity = ('ollama', 'same-digest', (('num_ctx', 4096),))

        def load(key):
            loads.append(key)
            self.started.set()
            self.wait(self.release)
            return runner

        def execute(loaded, payload):
            self.assertIs(loaded, runner)
            return payload['input']

        handlers = {
            operation: self.coordinator.model_handler(lambda payload: identity, load, execute)
            for operation in ('search', 'review')
        }
        first = self.pool.submit(self.call, handlers, 'search', {'input': 'first'})
        self.wait(self.started)
        second = self.pool.submit(self.call, handlers, 'review', {'input': 'second'})
        self.wait(self.joined)
        self.release.set()
        self.assertEqual(first.result(10), {'version': 1, 'ok': True, 'result': 'first'})
        self.assertEqual(second.result(10), {'version': 1, 'ok': True, 'result': 'second'})
        self.assertEqual(loads, [identity])

    def test_start_failure_reaches_waiters_and_allows_retry(self):
        calls = []

        def fail(key):
            calls.append(key)
            self.started.set()
            self.wait(self.release)
            raise RuntimeError('load failed')

        first = self.pool.submit(self.coordinator.acquire, 'model', fail)
        self.wait(self.started)
        second = self.pool.submit(self.coordinator.acquire, 'model', fail)
        self.wait(self.joined)
        self.release.set()
        for result in (first, second):
            with self.assertRaisesRegex(RuntimeError, 'load failed'):
                result.result(5)
        self.assertEqual(calls, ['model'])
        self.assertEqual(self.coordinator.acquire('model', lambda key: 'ready'), 'ready')

    def test_distinct_identities_progress_and_completed_loads_are_not_cached(self):
        def load(key):
            self.started.set()
            self.wait(self.release)
            return 'first runner'

        first = self.pool.submit(self.coordinator.acquire, ('ollama', 'digest', 4096), load)
        self.wait(self.started)
        second = self.pool.submit(self.coordinator.acquire, ('ollama', 'digest', 8192), lambda key: 'other runner')
        self.assertEqual(second.result(5), 'other runner')
        self.release.set()
        self.assertEqual(first.result(5), 'first runner')
        self.assertEqual(self.coordinator.acquire(('ollama', 'digest', 4096), lambda key: 'new runner'), 'new runner')


if __name__ == '__main__':
    unittest.main()
