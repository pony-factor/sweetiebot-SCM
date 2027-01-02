
import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from contextlib import ExitStack, contextmanager
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "scm_toolkit_ai_commit", Path(__file__).parents[3] / "scripts/commits/ai.py"
)
ai_commit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ai_commit)


class TitleTests(unittest.TestCase):
    def setUp(self):
        backend = patch.object(ai_commit, "coreml_backend_enabled", return_value=False)
        backend.start()
        self.addCleanup(backend.stop)
        instructions = patch.object(ai_commit, "commit_custom_instructions", return_value="")
        instructions.start()
        self.addCleanup(instructions.stop)
        sleeper = patch.object(ai_commit.time, "sleep")
        self.sleep = sleeper.start()
        self.addCleanup(sleeper.stop)

    def test_budget_setting_is_validated_and_read_for_each_generation(self):
        for value in ('', '0', '-1', '901', '2.5', 'nan', 'invalid'):
            with self.subTest(value=value), patch.object(ai_commit, 'git_config_string', return_value=value):
                self.assertEqual(ai_commit.generation_budget_seconds(), 135)
        bounded = ai_commit.generation_budget(lambda: ai_commit.GENERATION_DEADLINE.get())
        with patch.object(ai_commit, 'git_config_string', side_effect=['1', '2', '900', '10']), \
                patch.object(ai_commit.time, 'monotonic', return_value=10):
            self.assertEqual(bounded(), 12)
            self.assertEqual(bounded(), 9010)
        self.assertIsNone(ai_commit.GENERATION_DEADLINE.get())
        self.assertIsNone(ai_commit.GENERATION_OPTIONS.get())

    def test_generation_timeout_warns_without_replaying_the_request(self):
        warnings = []
        with ExitStack() as stack:
            stack.enter_context(patch.object(ai_commit, "configured_backends", return_value=("ollama",)))
            stack.enter_context(patch.object(ai_commit, "commit_fallback_enabled", return_value=True))
            stack.enter_context(patch.object(ai_commit, "installed_local_model_names", return_value={"local"}))
            stack.enter_context(patch.object(ai_commit, "configured_models", return_value=("local", "local")))
            stack.enter_context(patch.object(ai_commit, "recent_subjects", return_value=""))
            stack.enter_context(patch.object(ai_commit, "log_event"))
            request = stack.enter_context(patch.object(ai_commit.inference_ipc, "request_manager",
                return_value={"manager_error": "timeout", "queue_wait_ms": 0}))
            stack.callback(ai_commit.OLLAMA_WARNING.reset, ai_commit.OLLAMA_WARNING.set(warnings.append))
            title, _ = ai_commit.generate_message("", "+Fix handler", ["app.py"], file_context_override="")
        request.assert_called_once()
        self.assertTrue(title)
        self.assertEqual(len(warnings), 1)
        self.assertIn("Ollama timed out", warnings[0])

    def test_transient_failures_retry_then_accept_success(self):
        with ExitStack() as stack:
            for name, value in [
                ("installed_local_model_names", {"local"}), ("selected_model", ("local", False)),
                ("configured_models", ("local", "small")), ("recent_subjects", ""),
                ("staged_file_context", "Change totals: 1 modified"),
            ]:
                stack.enter_context(patch.object(ai_commit, name, return_value=value))
            generate = stack.enter_context(patch.object(ai_commit, "ollama_json", side_effect=[
                ai_commit.urllib.error.URLError(ConnectionRefusedError()),
                TimeoutError(),
                {"response": '{"subject":"📝 Record DTC exhibit references","description":""}'},
            ]))
            self.assertEqual(ai_commit.generate_message("", "+DTC exhibit references", ["notes.md"]),
                             ("📝 Record DTC exhibit references", ""))
            self.assertEqual(generate.call_count, 3)
            self.assertEqual([call.args[0] for call in self.sleep.call_args_list], [1, 2])

    def test_http_failure_retries_three_times_then_falls_back(self):
        with ExitStack() as stack:
            for name, value in [
                ("installed_local_model_names", {"local"}), ("selected_model", ("local", False)),
                ("configured_models", ("local", "small")), ("recent_subjects", ""),
                ("staged_file_context", ""),
            ]:
                stack.enter_context(patch.object(ai_commit, name, return_value=value))
            error = ai_commit.urllib.error.HTTPError("http://127.0.0.1:11434/api/generate", 400, "bad request", {}, None)
            generate = stack.enter_context(patch.object(ai_commit, "ollama_json", side_effect=error))
            self.assertEqual(
                ai_commit.generate_message("", "+Exhibit references", ["notes.md"]),
                ("📝 Update `notes.md`", ""),
            )
            self.assertEqual(generate.call_count, 3)
            self.assertEqual([call.args[0] for call in self.sleep.call_args_list], [1, 2])

    def test_configured_attempt_count_limits_title_generation(self):
        with ExitStack() as stack:
            for name, value in [('installed_local_model_names', {'local'}),
                                ('selected_model', ('local', False)),
                                ('configured_models', ('local', 'small')),
                                ('staged_file_context', ''), ('recent_subjects', ''),
                                ('commit_fallback_enabled', True)]:
                stack.enter_context(patch.object(ai_commit, name, return_value=value))
            stack.enter_context(patch.object(ai_commit, 'git_config_string',
                                             side_effect=lambda key, default: '2' if key.endswith('attempts') else default))
            request = stack.enter_context(patch.object(ai_commit, 'ollama_json', return_value={'response': '{}'}))
            self.assertEqual(ai_commit.generate_message('', '+Fix handler', ['app.py']), ('🔧 Update `app.py`', ''))
            self.assertEqual(request.call_count, 2)

    def test_configured_request_timeout_can_exceed_old_transport_default(self):
        bounded = ai_commit.generation_budget(lambda: ai_commit.ollama_json('/api/generate', {'model': 'local'}))
        with ExitStack() as stack:
            stack.enter_context(patch.object(
                ai_commit, 'git_config_string',
                side_effect=lambda key, default: '900' if key.endswith('timeout-seconds')
                else '2' if key.endswith('attempts') else default,
            ))
            request = stack.enter_context(patch.object(
                ai_commit.inference_ipc, 'request_manager',
                return_value={'manager_result': {}, 'queue_wait_ms': 0},
            ))
            bounded()
        operation, manager_request = request.call_args.args
        self.assertEqual(operation, 'inference.request')
        self.assertEqual(manager_request['timeout'], 900)
        self.assertGreaterEqual(
            request.call_args.kwargs['timeout'],
            900 + ai_commit.ollama_scheduler.WAIT_SECONDS,
        )

    def test_required_model_reports_timeout_connection_and_http_failures(self):
        failures = [
            (TimeoutError("timed out"), "request timed out"),
            (ai_commit.urllib.error.URLError(TimeoutError("timed out")), "request timed out"),
            (ai_commit.urllib.error.URLError(ConnectionRefusedError()), "Check that Ollama is running"),
            (ai_commit.urllib.error.HTTPError("http://127.0.0.1:11434/api/generate", 503, "busy", {}, None), "HTTP 503 for model local"),
        ]
        for error, expected in failures:
            if isinstance(error, ai_commit.urllib.error.HTTPError):
                self.addCleanup(error.close)
            with self.subTest(error=error), ExitStack() as stack:
                for name, value in [
                    ("installed_local_model_names", {"local"}),
                    ("selected_model", ("local", False)),
                    ("configured_models", ("local", "small")),
                    ("recent_subjects", ""), ("staged_file_context", ""),
                ]:
                    stack.enter_context(patch.object(ai_commit, name, return_value=value))
                generate = stack.enter_context(patch.object(ai_commit, "ollama_json", side_effect=error))
                with self.assertRaisesRegex(RuntimeError, expected):
                    ai_commit.generate_message("", "", ["a.py"], require_model=True)
                self.assertEqual(generate.call_count, 3)

    def test_generated_context_uses_stable_tiers_without_overriding_user_choice(self):
        with patch.dict(ai_commit.os.environ):
            ai_commit.os.environ.pop("SCM_TOOLKIT_AI_NUM_CTX", None)
            self.assertEqual(ai_commit.generated_context(5000), 8192)
            self.assertEqual(ai_commit.generated_context(6000), 8192)
            ai_commit.os.environ["SCM_TOOLKIT_AI_NUM_CTX"] = "5000"
            self.assertEqual(ai_commit.generated_context(5000), 5000)

    def test_ollama_request_uses_default_manager_timeout(self):
        response = {'manager_result': {'response': 'ok'}, 'queue_wait_ms': 0}
        with patch.object(ai_commit.inference_ipc, 'request_manager', return_value=response) as request:
            self.assertEqual(
                ai_commit.ollama_json('/api/generate', {'model': 'local'}),
                {'response': 'ok'},
            )
        operation, manager_request = request.call_args.args
        self.assertEqual(operation, 'inference.request')
        self.assertEqual(manager_request['endpoint'], '/api/generate')
        self.assertEqual(manager_request['payload'], {'model': 'local'})
        self.assertEqual(manager_request['timeout'], 300)
        self.assertGreaterEqual(
            request.call_args.kwargs['timeout'],
            300 + ai_commit.ollama_scheduler.WAIT_SECONDS,
        )

    def test_expired_budget_falls_back_before_retrying(self):
        clock = [0.0]
        def timeout(*args, **kwargs):
            clock[0] = 135.0
            raise TimeoutError()
        with ExitStack() as stack:
            for name, value in [('installed_local_model_names', {'local'}),
                                ('selected_model', ('local', False)),
                                ('configured_models', ('local', 'small')),
                                ('staged_file_context', ''), ('recent_subjects', ''),
                                ('commit_fallback_enabled', True)]:
                stack.enter_context(patch.object(ai_commit, name, return_value=value))
            stack.enter_context(patch.object(ai_commit.time, 'monotonic', side_effect=lambda: clock[0]))
            request = stack.enter_context(patch.object(ai_commit, 'ollama_json', side_effect=timeout))
            logs = stack.enter_context(patch.object(ai_commit, 'log_event'))
            self.assertEqual(ai_commit.generate_message('', '+Fix handler', ['app.py']),
                             ('🔧 Update `app.py`', ''))
            request.assert_called_once()
            self.sleep.assert_not_called()
            self.assertEqual(logs.call_args_list[-1].kwargs['reason'], 'deadline_exceeded')
            self.assertIsNone(ai_commit.GENERATION_DEADLINE.get())

    def test_commit_endpoint_normalizes_legacy_ports_and_rejects_remote_addresses(self):
        response = {'manager_result': {}, 'queue_wait_ms': 0}
        with ExitStack() as stack:
            stack.enter_context(patch.dict(
                ai_commit.os.environ, {'SCM_TOOLKIT_AI_OLLAMA_URL': 'http://127.0.0.1:35434'}
            ))
            request = stack.enter_context(patch.object(
                ai_commit.inference_ipc, 'request_manager', return_value=response
            ))
            self.assertEqual(ai_commit.configured_ollama_endpoint(), 'http://127.0.0.1:35434')
            ai_commit.ollama_json('/api/tags')
        operation, manager_request = request.call_args.args
        self.assertEqual(operation, 'inference.request')
        self.assertEqual(manager_request['backend'], 'ollama')
        self.assertEqual(manager_request['endpoint'], '/api/tags')
        self.assertNotIn('endpoint_url', manager_request)
        for url in ['https://example.com', 'http://example.com',
                    'http://user:password@localhost:35434', 'http://localhost:35434/path']:
            with self.subTest(url=url), ExitStack() as stack:
                stack.enter_context(patch.dict(
                    ai_commit.os.environ, {'SCM_TOOLKIT_AI_OLLAMA_URL': url}
                ))
                request = stack.enter_context(patch.object(
                    ai_commit.inference_ipc, 'request_manager'
                ))
                with self.assertRaisesRegex(ValueError, 'local HTTP'):
                    ai_commit.ollama_json('/api/tags')
                request.assert_not_called()

    def test_commit_endpoint_rejects_redirects(self):
        handler = ai_commit.NoOllamaRedirect()
        self.assertIsNone(handler.redirect_request(None, None, 302, "", {}, "http://localhost:11435"))

    def test_model_discovery_is_delegated_to_shared_manager(self):
        response = {
            'manager_result': {'models': [{'name': 'local'}]},
            'queue_wait_ms': 0,
        }
        with ExitStack() as stack:
            stack.enter_context(patch.dict(
                ai_commit.os.environ, {'SCM_TOOLKIT_AI_OLLAMA_URL': 'http://127.0.0.1:11434'}
            ))
            request = stack.enter_context(patch.object(
                ai_commit.inference_ipc, 'request_manager', return_value=response
            ))
            self.assertEqual(ai_commit.installed_local_model_names(require_service=True), {'local'})
        operation, manager_request = request.call_args.args
        self.assertEqual(operation, 'inference.request')
        self.assertEqual(manager_request['backend'], 'ollama')
        self.assertEqual(manager_request['endpoint'], '/api/tags')
        self.assertEqual(request.call_count, 1)

    def test_inventory_retries_before_generation_with_its_own_budget(self):
        inventory = {"manager_result": {"models": [{"name": "local"}]}, "queue_wait_ms": 0}
        generated = {
            "manager_result": {
                "response": '{"subject":"Record recovery references","description":""}',
            },
            "queue_wait_ms": 0,
        }
        for failure, reason in (
            (TimeoutError(), "inference_manager_unavailable"),
            ({"manager_error": "transport", "queue_wait_ms": 0}, "ollama_unreachable"),
        ):
            with self.subTest(reason=reason), ExitStack() as stack:
                now = [100.0]
                outcomes = iter((failure, inventory, generated))

                def respond(_operation, request, **_kwargs):
                    if request["endpoint"] == "/api/tags":
                        now[0] += 5
                    response = next(outcomes)
                    if isinstance(response, Exception):
                        raise response
                    return response

                for name, value in [
                    ("configured_backends", ("ollama",)),
                    ("configured_models", ("local", "small")),
                    ("generation_integer_setting", 3),
                    ("selected_model", ("local", False)),
                    ("configured_ollama_endpoint", "http://127.0.0.1:11434"),
                    ("emoji_priority_enabled", False), ("recent_subjects", ""),
                ]:
                    stack.enter_context(patch.object(ai_commit, name, return_value=value))
                stack.enter_context(patch.object(ai_commit.time, "monotonic", side_effect=lambda: now[0]))
                request = stack.enter_context(patch.object(
                    ai_commit.inference_ipc, "request_manager", side_effect=respond,
                ))
                events = stack.enter_context(patch.object(ai_commit, "log_event"))
                title, _ = ai_commit.generate_message(
                    "", "+Record recovery references.", ["sep6.mdx"],
                    require_model=True, file_context_override="",
                )
                self.assertIn("Record recovery references", title)
                self.assertEqual([call.args[1]["endpoint"] for call in request.call_args_list],
                                 ["/api/tags", "/api/tags", "/api/generate"])
                self.assertEqual([call.args[1]["timeout"] for call in request.call_args_list],
                                 [10, 10, 3])
                self.assertEqual([call.kwargs["timeout"] for call in request.call_args_list[:2]],
                                 [12, 12])
                failure_event = events.call_args_list[0]
                self.assertEqual(failure_event.args, ("commit_title", "model_discovery_failed"))
                self.assertEqual(failure_event.kwargs["reason"], reason)
                self.assertEqual(failure_event.kwargs["outcome"], "retry")

    def test_inventory_exhaustion_uses_fallback_without_submitting_generation(self):
        response = {"manager_error": "timeout", "queue_wait_ms": 0}
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "diagnostics.log"
            with patch.object(ai_commit, "configured_backends", return_value=("ollama",)), \
                    patch.object(ai_commit, "commit_fallback_enabled", return_value=True), \
                    patch.object(ai_commit.inference_ipc, "request_manager", return_value=response) as request, \
                    patch.dict(os.environ, {"SWEETIEBOT_LOG_FILE": str(log)}):
                self.assertIn("Update `sep6.mdx`", ai_commit.generate_message(
                    "", "+Fix handler", ["sep6.mdx"], file_context_override="",
                )[0])
            events = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual([call.args[1]["endpoint"] for call in request.call_args_list],
                         ["/api/tags", "/api/tags"])
        self.assertEqual([event["outcome"] for event in events], ["retry", "stopped", "fallback"])
        self.assertEqual({event["reason"] for event in events}, {"model_inventory_timed_out"})

    def test_valid_empty_inventory_and_permanent_http_error_do_not_retry(self):
        for response in (
            {"manager_result": {"models": []}, "queue_wait_ms": 0},
            {"manager_error": "http", "status": 403, "queue_wait_ms": 0},
        ):
            with self.subTest(response=response), patch.object(
                ai_commit.inference_ipc, "request_manager", return_value=response,
            ) as request:
                if "manager_error" in response:
                    with self.assertRaises(ai_commit.OllamaConnectionError):
                        ai_commit.installed_local_model_names(require_service=True)
                else:
                    self.assertEqual(ai_commit.installed_local_model_names(require_service=True), set())
                request.assert_called_once()

    def test_busy_ollama_inventory_is_reported_without_client_retry(self):
        response = {'manager_error': 'http', 'status': 503, 'queue_wait_ms': 0}
        with patch.object(ai_commit.inference_ipc, 'request_manager', return_value=response) as request:
            with self.assertRaisesRegex(ai_commit.OllamaConnectionError, 'model list'):
                ai_commit.ollama_json('/api/tags')
        request.assert_called_once()

    def test_missing_ollama_reports_service_problem_and_preserves_fallback(self):
        unavailable = ai_commit.OllamaConnectionError("Install Ollama.", "ollama_missing")
        warnings = []
        token = ai_commit.OLLAMA_WARNING.set(warnings.append)
        try:
            with patch.object(ai_commit, 'installed_local_model_names', side_effect=unavailable), \
                    patch.object(ai_commit, 'configured_backends', return_value=('ollama',)), \
                    patch.object(ai_commit, 'commit_fallback_enabled', return_value=True):
                self.assertEqual(ai_commit.generate_message('', '+Fix handler', ['app.py']),
                                 ('🔧 Update `app.py`', ''))
                with self.assertRaisesRegex(ai_commit.OllamaConnectionError, 'Install Ollama'):
                    ai_commit.generate_message('', '+Fix handler', ['app.py'], require_model=True)
        finally:
            ai_commit.OLLAMA_WARNING.reset(token)
        self.assertEqual(warnings, ['Install Ollama.', 'Install Ollama.'])

    def test_commit_endpoint_defaults_to_shared_ollama(self):
        response = {'manager_result': {}, 'queue_wait_ms': 0}
        with ExitStack() as stack:
            stack.enter_context(patch.dict(ai_commit.os.environ, {'SCM_TOOLKIT_AI_OLLAMA_URL': ''}))
            stack.enter_context(patch.object(
                ai_commit, 'git_config_string', side_effect=lambda key, default: default
            ))
            request = stack.enter_context(patch.object(
                ai_commit.inference_ipc, 'request_manager', return_value=response
            ))
            ai_commit.ollama_json('/api/tags')
        operation, manager_request = request.call_args.args
        self.assertEqual(operation, 'inference.request')
        self.assertEqual(manager_request['backend'], 'ollama')
        self.assertEqual(manager_request['endpoint'], '/api/tags')
        self.assertIsNone(manager_request['payload'])

    def test_commit_endpoint_normalizes_git_setting_without_environment_override(self):
        response = {'manager_result': {}, 'queue_wait_ms': 0}
        with ExitStack() as stack:
            stack.enter_context(patch.dict(ai_commit.os.environ, {'SCM_TOOLKIT_AI_OLLAMA_URL': ''}))
            stack.enter_context(patch.object(
                ai_commit, 'git_config_string', return_value='http://127.0.0.1:35434'
            ))
            request = stack.enter_context(patch.object(
                ai_commit.inference_ipc, 'request_manager', return_value=response
            ))
            self.assertEqual(ai_commit.configured_ollama_endpoint(), 'http://127.0.0.1:35434')
            ai_commit.ollama_json('/api/tags')
        operation, manager_request = request.call_args.args
        self.assertEqual(operation, 'inference.request')
        self.assertEqual(manager_request['backend'], 'ollama')
        self.assertEqual(manager_request['endpoint'], '/api/tags')


if __name__ == "__main__":
    unittest.main()
