"""Concurrent model acquisition through the shared IPC handler boundary."""
from concurrent.futures import Future, ThreadPoolExecutor
import importlib.util
import os
from pathlib import Path
import socket
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('inference_ipc', ROOT / 'scripts/inference/ipc.py')
ipc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ipc)


class ColdStartTests(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.delays = []
        self.coordinator = ipc.ColdStartCoordinator(
            clock=lambda: self.now, sleep=self.delays.append)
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
        self.pool.submit(
            ipc.serve_connection, server, handlers, 10,
            authorize=lambda peer, operation: (
                peer.pid == os.getpid() and operation == 'inference.request'
            ),
        )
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
            'inference.request': self.coordinator.model_handler(lambda payload: identity, load, execute)
        }
        first = self.pool.submit(self.call, handlers, 'inference.request', {
            'endpoint': '/api/generate', 'input': 'first'
        })
        self.wait(self.started)
        second = self.pool.submit(self.call, handlers, 'inference.request', {
            'endpoint': '/api/chat', 'input': 'second'
        })
        self.wait(self.joined)
        self.release.set()
        self.assertEqual(first.result(10), {'version': 1, 'ok': True, 'result': 'first'})
        self.assertEqual(second.result(10), {'version': 1, 'ok': True, 'result': 'second'})
        self.assertEqual(loads, [identity])

    def test_concurrent_sampling_options_share_runner_without_sharing_settings(self):
        # Resolve real runner keys, then overlap both executions on one runner.
        spec = importlib.util.spec_from_file_location(
            'inference_runner_identity', ROOT / 'scripts/inference/request-runner-identity.py')
        identity = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(identity)
        runner = object()
        loads = []
        overlap = threading.Barrier(2)
        first_options = {'num_ctx': 4096, 'temperature': 0.0, 'seed': 7,
                         'top_p': 0.2, 'top_k': 5, 'repeat_penalty': 1.1,
                         'num_predict': 12, 'stop': ['first']}
        second_options = {'num_ctx': 4096, 'temperature': 0.9, 'seed': 19,
                          'top_p': 0.95, 'top_k': 40, 'repeat_penalty': 1.3,
                          'num_predict': 128, 'stop': ['second']}

        def resolve(payload):
            return identity.runner_identity('ollama', 'a' * 64,
                                            {'num_ctx': 4096}, payload)

        def load(key):
            loads.append(key)
            self.started.set()
            self.wait(self.release)
            return runner

        def execute(loaded, payload):
            self.assertIs(loaded, runner)
            options = payload['options']
            overlap.wait(5)
            return options

        handlers = {
            'inference.request': self.coordinator.model_handler(resolve, load, execute)
        }
        first = self.pool.submit(self.call, handlers, 'inference.request',
                                 {'endpoint': '/api/generate', 'model': 'model', 'options': first_options})
        self.wait(self.started)
        second = self.pool.submit(self.call, handlers, 'inference.request',
                                  {'endpoint': '/api/chat', 'model': 'model', 'options': second_options})
        self.wait(self.joined)
        self.release.set()
        self.assertEqual(first.result(10),
                         {'version': 1, 'ok': True, 'result': first_options})
        self.assertEqual(second.result(10),
                         {'version': 1, 'ok': True, 'result': second_options})
        self.assertEqual(loads, [resolve({'options': first_options})])

    def test_incompatible_runner_configurations_isolate_concurrent_acquisition(self):
        spec = importlib.util.spec_from_file_location(
            'inference_runner_identity', ROOT / 'scripts/inference/request-runner-identity.py')
        identity = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(identity)
        defaults = {'num_ctx': 4096, 'num_batch': 128, 'num_gpu': 1}

        def resolve(payload):
            return identity.runner_identity('ollama', 'a' * 64, defaults, payload)

        # Hold the baseline cold start while incompatible requests complete.
        # A compatible request must still join the original pending load.
        baseline = {'options': {}, 'prompt': 'baseline'}
        compatible = {'options': {'temperature': 0.9}, 'prompt': 'compatible'}
        incompatible = [
            {'options': {'num_ctx': 8192}, 'prompt': 'context'},
            {'options': {'num_batch': 256}, 'prompt': 'batch'},
            {'options': {'num_gpu': 0}, 'prompt': 'device'},
        ]
        baseline_key = resolve(baseline)
        loads = []
        runners = {}

        def load(key):
            loads.append(key)
            runner = runners.setdefault(key, object())
            if key == baseline_key:
                self.started.set()
                self.wait(self.release)
            return runner

        def execute(runner, payload):
            return runner, payload['prompt']

        handler = self.coordinator.model_handler(resolve, load, execute)
        first = self.pool.submit(handler, baseline)
        try:
            self.wait(self.started)
            for payload in incompatible:
                with self.subTest(options=payload['options']):
                    key = resolve(payload)
                    self.assertNotEqual(key, baseline_key)
                    other_runner, prompt = self.pool.submit(handler, payload).result(5)
                    self.assertIs(other_runner, runners[key])
                    self.assertIsNot(other_runner, runners[baseline_key])
                    self.assertEqual(prompt, payload['prompt'])
            second = self.pool.submit(handler, compatible)
            self.wait(self.joined)
            self.assertFalse(first.done())
            self.assertFalse(second.done())
        finally:
            self.release.set()

        self.assertEqual(first.result(5), (runners[baseline_key], 'baseline'))
        self.assertEqual(second.result(5), (runners[baseline_key], 'compatible'))
        self.assertEqual(loads, [baseline_key] + [resolve(p) for p in incompatible])
        self.assertEqual(len(set(runners.values())), 4)

    def test_start_failure_reaches_waiters_and_cools_down(self):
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
        self.assertEqual(self.delays, [])
        with self.assertRaises(ipc.ModelLoadCooldownError):
            self.coordinator.acquire('model', fail)
        self.assertEqual(calls, ['model'])
        self.assertEqual(self.coordinator.acquire('other', lambda key: 'ready'), 'ready')
        self.now = self.coordinator.FAILURE_COOLDOWN - 1
        with self.assertRaises(ipc.ModelLoadCooldownError):
            self.coordinator.acquire('model', fail)
        self.now += 1
        self.assertEqual(self.coordinator.acquire('model', lambda key: 'ready'), 'ready')

    def test_transient_retries_are_shared_and_stop_on_success(self):
        calls = []

        def load(key):
            calls.append(key)
            if len(calls) == 1:
                self.started.set()
                self.wait(self.release)
            if len(calls) < 3:
                raise ipc.RetryableModelLoadError('not ready')
            return 'ready'

        first = self.pool.submit(self.coordinator.acquire, 'model', load)
        self.wait(self.started)
        second = self.pool.submit(self.coordinator.acquire, 'model', load)
        self.wait(self.joined)
        self.release.set()
        self.assertEqual(first.result(5), 'ready')
        self.assertEqual(second.result(5), 'ready')
        self.assertEqual(calls, ['model'] * 3)
        self.assertEqual(self.delays, [0.25, 0.5])
        self.assertEqual(self.coordinator.acquire('model', lambda key: 'still ready'), 'still ready')

    def test_retry_exhaustion_starts_cooldown_after_final_attempt(self):
        calls = []

        def fail(key):
            calls.append(key)
            self.now += 10
            raise ipc.RetryableModelLoadError('not ready')

        with self.assertRaises(ipc.RetryableModelLoadError):
            self.coordinator.acquire('model', fail)
        self.assertEqual(calls, ['model'] * 3)
        self.assertEqual(self.delays, [0.25, 0.5])
        self.now += self.coordinator.FAILURE_COOLDOWN - 1
        with self.assertRaises(ipc.ModelLoadCooldownError):
            self.coordinator.acquire('model', fail)
        self.assertEqual(len(calls), 3)
        self.now += 1
        self.assertEqual(self.coordinator.acquire('model', lambda key: key), 'model')
        self.assertEqual(self.coordinator._cooldowns, {})

    def test_execution_and_interruption_do_not_trigger_loading_retries(self):
        executions = []

        def fail(runner, payload):
            executions.append(runner)
            raise ipc.RetryableModelLoadError('execution failed')

        handler = self.coordinator.model_handler(lambda payload: 'model', lambda key: key, fail)
        with self.assertRaises(ipc.RetryableModelLoadError):
            handler({})
        self.assertEqual(executions, ['model'])
        self.assertEqual(self.delays, [])
        self.assertEqual(self.coordinator.acquire('model', lambda key: key), 'model')

        def interrupted(key):
            raise KeyboardInterrupt()

        with self.assertRaises(KeyboardInterrupt):
            self.coordinator.acquire('model', interrupted)
        self.assertEqual(self.coordinator.acquire('model', lambda key: key), 'model')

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
        self.assertTrue(self.coordinator.try_evict('model', lambda key: None))
        self.now += self.coordinator.FAILURE_COOLDOWN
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

    def test_reserve_only_pressure_keeps_warm_runner_and_restarts_idle_window(self):
        self.register('model')
        self.now = 10
        self.free = 100
        def reserve_pressure():
            return self.coordinator.evict_under_pressure(
                lambda: self.free, self.unload, required_mib=100, headroom_mib=50)
        self.assertEqual(reserve_pressure(), ())
        self.now = 29
        with self.coordinator.runner_use('model'):
            pass
        self.now = 30
        self.assertEqual(reserve_pressure(), ())
        self.now = 58
        self.assertEqual(reserve_pressure(), ())
        self.now = 59
        self.assertEqual(reserve_pressure(), ('model',))

    def test_capacity_shortfall_uses_short_window_only_until_recovery(self):
        self.register('one')
        self.register('two')
        self.now = 4
        def pressure():
            return self.coordinator.evict_under_pressure(
                lambda: self.free, self.unload, required_mib=100, headroom_mib=100)
        self.assertEqual(pressure(), ())
        self.now = 5
        self.assertEqual(pressure(), ('one',))
        self.assertEqual(self.free, 100)
        self.assertEqual(pressure(), ())
        self.now = 30
        self.assertEqual(pressure(), ('two',))

    def test_warm_window_configuration_preserves_minimum_idle(self):
        for invalid in (4, float('nan'), float('inf')):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                ipc.ColdStartCoordinator(min_idle=5, warm_idle=invalid)
        self.coordinator = ipc.ColdStartCoordinator(clock=lambda: self.now, min_idle=40)
        self.register('model')
        self.free = 100
        self.now = 39
        def pressure():
            return self.coordinator.evict_under_pressure(
                lambda: self.free, self.unload, required_mib=100, headroom_mib=50)
        self.assertEqual(pressure(), ())
        self.now = 40
        self.assertEqual(pressure(), ('model',))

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
