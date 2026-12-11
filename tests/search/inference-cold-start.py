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


    def test_concurrent_requests_have_independent_contexts_and_cache(self):
        runner = object()
        contexts = []
        released = []
        both = threading.Barrier(2, timeout=5)

        def create(loaded):
            self.assertIs(loaded, runner)
            context = {'kv': []}
            contexts.append(context)
            return context

        def execute(context, payload):
            context['kv'].append(payload['token'])
            both.wait()
            self.assertFalse(self.coordinator.try_evict('model', lambda key: None))
            return list(context['kv'])

        handler = self.coordinator.context_model_handler(
            lambda payload: 'model', lambda key: runner, create, execute, released.append)
        first = self.pool.submit(handler, {'token': 'first'})
        second = self.pool.submit(handler, {'token': 'second'})
        self.assertEqual(first.result(10), ['first'])
        self.assertEqual(second.result(10), ['second'])
        self.assertEqual(len(contexts), 2)
        self.assertIsNot(contexts[0], contexts[1])
        self.assertIsNot(contexts[0]['kv'], contexts[1]['kv'])
        self.assertCountEqual(released, contexts)
        self.assertTrue(self.coordinator.try_evict('model', lambda key: None))

    def test_context_failure_releases_only_its_own_state(self):
        runner = object()
        released = []
        active = {'kv': []}

        def execute(context, payload):
            context['kv'].append(payload['token'])
            if payload.get('hold'):
                self.started.set()
                self.wait(self.release)
                return list(context['kv'])
            raise RuntimeError('inference failed')

        def create(loaded):
            return {'kv': []}

        handler = self.coordinator.context_model_handler(
            lambda payload: 'model', lambda key: runner,
            lambda loaded: active, execute, released.append)
        first = self.pool.submit(handler, {'token': 'first', 'hold': True})
        self.wait(self.started)
        with self.assertRaisesRegex(ValueError, 'already in use'):
            handler({'token': 'alias'})
        self.assertEqual(released, [])
        other = self.coordinator.context_model_handler(
            lambda payload: 'model', lambda key: runner, create, execute, released.append)
        with self.assertRaisesRegex(RuntimeError, 'inference failed'):
            other({'token': 'second'})
        self.assertEqual(released, [{'kv': ['second']}])
        self.assertFalse(self.coordinator.try_evict('model', lambda key: None))
        self.release.set()
        self.assertEqual(first.result(5), ['first'])
        self.assertIs(released[-1], active)
        self.assertTrue(self.coordinator.try_evict('model', lambda key: None))

    def test_context_allocation_and_release_failures_drop_runner_claim(self):
        runner = object()
        context = object()

        def fail(*args):
            raise RuntimeError('context failure')

        for create, release in ((fail, lambda value: None), (lambda loaded: context, fail)):
            handler = self.coordinator.context_model_handler(
                lambda payload: 'model', lambda key: runner, create,
                lambda value, payload: None, release)
            with self.assertRaisesRegex(RuntimeError, 'context failure'):
                handler({})
            self.assertTrue(self.coordinator.try_evict('model', lambda key: None))
        handler = self.coordinator.context_model_handler(
            lambda payload: 'model', lambda key: runner, lambda loaded: context,
            lambda value, payload: value, lambda value: None)
        self.assertIs(handler({}), context)

class IdleEvictionTests(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.free = 0
        self.unloaded = []
        self.coordinator = ipc.ColdStartCoordinator(clock=lambda: self.now, min_idle=5)

    def register(self, identity, *, size=100, reload=0):
        def load(key):
            self.coordinator.record_resident(key, reclaimable_mib=size, reload_seconds=reload)
            return key

        handler = self.coordinator.model_handler(lambda payload: identity, load, lambda runner, payload: runner)
        self.assertEqual(handler({}), identity)

    def unload(self, identity):
        self.unloaded.append(identity)
        self.free += 100

    def evict(self, required, *, probe=None, unload=None):
        return self.coordinator.evict_under_pressure(
            probe or (lambda: self.free), unload or self.unload, required_mib=required, headroom_mib=0)

    def test_pressure_rechecks_and_protects_active_recent_and_external(self):
        self.register('old')
        self.register('active')
        self.now = 10
        self.register('recent')
        with self.coordinator.runner_use('active'):
            self.assertEqual(self.evict(0), ())
            self.assertEqual(self.evict(300), ('old',))
        self.assertEqual(self.unloaded, ['old'])
        self.now = 20
        self.assertEqual(len(self.evict(300)), 2)
        self.assertEqual(set(self.unloaded), {'old', 'active', 'recent'})

    def test_frequency_recency_reload_cost_and_reclaimable_size(self):
        self.register('cold')
        self.register('expensive', reload=20)
        self.register('frequent')
        for _ in range(10):
            with self.coordinator.runner_use('frequent'):
                pass
        self.now = 10
        self.register('recent')
        self.register('large', size=400)
        self.now = 20
        self.assertEqual(self.evict(100), ('large',))
        self.assertEqual(self.evict(200), ('cold',))
        self.assertEqual(self.evict(300), ('recent',))
        self.assertEqual(self.evict(400), ('frequent',))

    def test_unknown_memory_and_failed_unload(self):
        self.register('failed')
        self.register('good')
        self.now = 10
        self.assertEqual(self.evict(100, probe=lambda: None), ())
        def unload(key):
            if key == 'failed':
                raise OSError('unload failed')
            self.unload(key)
        self.assertEqual(self.evict(200, unload=unload), ('good',))
        self.assertEqual(self.evict(200), ('failed',))

    def test_rechecks_memory_and_removes_successfully_unloaded_stats(self):
        self.register('one')
        self.register('two')
        self.now = 10
        self.assertEqual(self.evict(100), ('one',))
        self.assertEqual(self.evict(100), ())
        self.register('one')
        self.assertEqual(self.evict(200), ('two',))
        self.now = 20
        self.assertEqual(self.evict(300), ('one',))

    def test_registration_requires_claim_and_forgetting_removes_candidate(self):
        with self.assertRaises(ipc.IPCError):
            self.coordinator.record_resident('unowned', reclaimable_mib=100, reload_seconds=0)
        self.register('gone')
        self.coordinator.forget_resident('gone')
        self.now = 10
        self.assertEqual(self.evict(100), ())

    def test_intervening_use_invalidates_candidate_before_unload(self):
        self.register('model')
        self.now = 10
        original = self.coordinator.try_evict

        def race(identity, callback):
            with self.coordinator.runner_use(identity):
                pass
            return original(identity, callback)

        with patch.object(self.coordinator, 'try_evict', side_effect=race):
            self.assertEqual(self.evict(100), ())
        self.assertEqual(self.unloaded, [])
        self.now = 20
        self.assertEqual(self.evict(100), ('model',))


if __name__ == '__main__':
    unittest.main()
