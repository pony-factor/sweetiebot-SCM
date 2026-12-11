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


    def test_acquisition_and_execution_are_protected(self):
        executing = threading.Event()
        finish = threading.Event()
        self.addCleanup(finish.set)
        identity = ('ollama', 'digest', 4096)
        unloaded = []

        def load(key):
            self.started.set()
            self.wait(self.release)
            return key

        def execute(runner, payload):
            executing.set()
            self.wait(finish)
            return runner

        handler = self.coordinator.model_handler(lambda payload: identity, load, execute)
        result = self.pool.submit(handler, {})
        self.wait(self.started)
        self.assertFalse(self.coordinator.try_evict(identity, unloaded.append))
        self.release.set()
        self.wait(executing)
        self.assertFalse(self.coordinator.try_evict(identity, unloaded.append))
        self.assertTrue(self.coordinator.try_evict(('ollama', 'other', 4096), unloaded.append))
        finish.set()
        self.assertEqual(result.result(5), identity)
        self.assertTrue(self.coordinator.try_evict(identity, unloaded.append))
        self.assertEqual(unloaded, [('ollama', 'other', 4096), identity])

    def test_multiple_users_keep_runner_protected_until_last_exit(self):
        second_started = threading.Event()
        second_release = threading.Event()
        self.addCleanup(second_release.set)
        unloaded = []

        def execute(runner, payload):
            if payload['first']:
                self.started.set()
                self.wait(self.release)
            else:
                second_started.set()
                self.wait(second_release)

        handler = self.coordinator.model_handler(lambda payload: 'model', lambda key: key, execute)
        first = self.pool.submit(handler, {'first': True})
        self.wait(self.started)
        second = self.pool.submit(handler, {'first': False})
        self.wait(second_started)
        self.release.set()
        first.result(5)
        self.assertFalse(self.coordinator.try_evict('model', unloaded.append))
        second_release.set()
        second.result(5)
        self.assertTrue(self.coordinator.try_evict('model', unloaded.append))
        self.assertEqual(unloaded, ['model'])

    def test_eviction_excludes_new_acquisitions_without_blocking_other_runners(self):
        waiting = threading.Event()
        loaded = []
        condition = self.coordinator._condition
        original_wait = condition.wait

        def wait_for_eviction(timeout=None):
            waiting.set()
            return original_wait(timeout)

        def unload(key):
            self.started.set()
            self.wait(self.release)

        eviction = self.pool.submit(self.coordinator.try_evict, 'model', unload)
        self.wait(self.started)
        with patch.object(condition, 'wait', side_effect=wait_for_eviction):
            request = self.pool.submit(self.coordinator.acquire, 'model', loaded.append)
            self.wait(waiting)
            self.assertFalse(self.coordinator.try_evict('model', loaded.append))
            other = self.pool.submit(self.coordinator.acquire, 'other', lambda key: key)
            self.assertEqual(other.result(5), 'other')
            self.assertEqual(loaded, [])
            self.release.set()
            self.assertTrue(eviction.result(5))
            request.result(5)
        self.assertEqual(loaded, ['model'])

    def test_failures_release_runner_and_eviction_claims(self):
        def fail(*args):
            raise RuntimeError('failed')

        with self.assertRaisesRegex(RuntimeError, 'failed'):
            self.coordinator.acquire('model', fail)
        handler = self.coordinator.model_handler(lambda payload: 'model', lambda key: key, fail)
        with self.assertRaisesRegex(RuntimeError, 'failed'):
            handler({})
        with self.assertRaisesRegex(RuntimeError, 'failed'):
            self.coordinator.try_evict('model', fail)
        self.assertEqual(self.coordinator.acquire('model', lambda key: key), 'model')
        self.assertTrue(self.coordinator.try_evict('model', lambda key: None))


class MemoryCooldownTests(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.coordinator = ipc.ColdStartCoordinator()
        self.coordinator._memory_clock = lambda: self.now
        self.loads = []
        self.unloads = []

    def fail_load(self, identity):
        self.loads.append(identity)
        self.coordinator.try_evict('idle', self.unloads.append)
        raise ipc.InsufficientMemoryError('insufficient memory')

    def test_memory_failure_prevents_repeated_load_and_eviction(self):
        with self.assertRaises(ipc.InsufficientMemoryError):
            self.coordinator.acquire('large', self.fail_load)
        for self.now in (1, 10, 29):
            with self.assertRaisesRegex(ipc.InsufficientMemoryError, 'cooling down'):
                self.coordinator.acquire('large', self.fail_load)
        self.assertEqual(self.loads, ['large'])
        self.assertEqual(self.unloads, ['idle'])
        self.assertEqual(self.coordinator.acquire('small', lambda key: key), 'small')
        self.now = 30
        with self.assertRaisesRegex(ipc.InsufficientMemoryError, 'insufficient memory'):
            self.coordinator.acquire('large', self.fail_load)
        self.assertEqual(self.loads, ['large', 'large'])
        self.now = 59
        with self.assertRaisesRegex(ipc.InsufficientMemoryError, 'cooling down'):
            self.coordinator.acquire('large', self.fail_load)
        self.now = 60
        self.assertEqual(self.coordinator.acquire('large', lambda key: key), 'large')
        self.assertEqual(self.coordinator._memory_failures, {})

    def test_execution_memory_failure_blocks_next_load_without_replay(self):
        calls = []

        def load(key):
            self.loads.append(key)
            return key

        def execute(runner, payload):
            calls.append(runner)
            raise MemoryError('allocation failed')

        handler = self.coordinator.model_handler(lambda payload: 'large', load, execute)
        with self.assertRaisesRegex(MemoryError, 'allocation failed'):
            handler({})
        with self.assertRaisesRegex(ipc.InsufficientMemoryError, 'cooling down'):
            handler({})
        self.assertEqual(self.loads, ['large'])
        self.assertEqual(calls, ['large'])
        self.assertTrue(self.coordinator.try_evict('large', self.unloads.append))
        self.now = 30
        self.assertEqual(self.coordinator.acquire('large', load), 'large')

    def test_concurrent_retry_attempts_never_invoke_loader(self):
        with self.assertRaises(ipc.InsufficientMemoryError):
            self.coordinator.acquire('large', self.fail_load)
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = [pool.submit(self.coordinator.acquire, 'large', self.fail_load)
                       for _ in range(12)]
            for future in futures:
                with self.assertRaisesRegex(ipc.InsufficientMemoryError, 'cooling down'):
                    future.result(5)
        self.assertEqual(self.loads, ['large'])
        self.assertEqual(self.unloads, ['idle'])


if __name__ == '__main__':
    unittest.main()
