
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

import unittest
import json
import os
import stat
from concurrent.futures import ThreadPoolExecutor
import subprocess
import sys
import threading
import time
from contextlib import ExitStack
import tempfile
import plistlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import ollama_concurrency as worker
import ollama_scheduler as scheduler


class WorkerTests(unittest.TestCase):
    def agent(self, home, **changes):
        agent = home / "Library/LaunchAgents" / (worker.LABEL + ".plist")
        agent.parent.mkdir(parents=True)
        definition = {
            "Label": worker.LABEL,
            "ProgramArguments": ["/opt/homebrew/bin/ollama", "serve"],
            "RunAtLoad": True,
            "KeepAlive": True,
            "EnvironmentVariables": {
                "HOME": str(home),
                "OLLAMA_HOST": "127.0.0.1:11435",
                "OLLAMA_MODELS": str(home / ".ollama/models"),
                "OLLAMA_MAX_LOADED_MODELS": "1",
                "OLLAMA_NUM_PARALLEL": "6",
                "OLLAMA_CONTEXT_LENGTH": "4096",
                "OLLAMA_FLASH_ATTENTION": "1",
                "OLLAMA_KV_CACHE_TYPE": "q8_0",
                "OLLAMA_NO_CLOUD": "1",
            },
            # Do not persist prompts or inherited environment values in logs.
            "StandardOutPath": "/dev/null",
            "StandardErrorPath": "/dev/null",
        }
        definition.update(changes)
        agent.write_bytes(plistlib.dumps(definition))
        return agent

    def result(self, code=0, stdout=""):
        return SimpleNamespace(returncode=code, stdout=stdout)

    def test_migrates_only_owned_idle_worker_and_preserves_model_files(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            agent = self.agent(home)
            model = home / ".ollama/models/blobs/model"
            model.parent.mkdir(parents=True)
            model.write_text("weights")
            with patch.object(worker.sys, "platform", "darwin"), \
                    patch.dict(worker.os.environ, {"SCM_TOOLKIT_AI_OLLAMA_URL": ""}), \
                    patch.object(worker, "ready", return_value=True), \
                    patch.object(worker, "api_models", side_effect=[{"local": "digest"}, {"local": "digest"}, {}]), \
                    patch.object(worker.subprocess, "run", side_effect=[
                        self.result(stdout=worker.LEGACY_URL + "\nhttp://127.0.0.1:35434\n"),
                        self.result(stdout=f"  path = {agent}\n"),
                        self.result(), self.result(), self.result(113),
                    ]) as run:
                self.assertTrue(worker.migrate(home))
            calls = [call.args[0] for call in run.call_args_list]
            self.assertEqual(calls[2][-4:], ["--fixed-value", "--unset-all", worker.CONFIG_KEY, worker.LEGACY_URL])
            self.assertEqual(calls[3][1:3], ["bootout", f"gui/{worker.os.getuid()}/{worker.LABEL}"])
            self.assertFalse(agent.exists())
            self.assertEqual(model.read_text(), "weights")

    def test_defers_if_shared_service_unavailable_or_models_missing_or_loaded(self):
        for shared_ready, inventories in [
            (False, []),
            (True, [{}, {"local": "digest"}]),
            (True, [{"local": "digest"}, {"local": "digest"}, {"local": "digest"}]),
        ]:
            with self.subTest(shared_ready=shared_ready, inventories=inventories), tempfile.TemporaryDirectory() as folder:
                home = Path(folder)
                agent = self.agent(home)
                with patch.object(worker.sys, "platform", "darwin"), \
                        patch.dict(worker.os.environ, {"SCM_TOOLKIT_AI_OLLAMA_URL": ""}), \
                        patch.object(worker, "ready", return_value=shared_ready), \
                        patch.object(worker, "api_models", side_effect=inventories), \
                        patch.object(worker.subprocess, "run", side_effect=[
                            self.result(stdout=worker.LEGACY_URL), self.result(stdout=f"path = {agent}"),
                        ]) as run:
                    with self.assertRaises(RuntimeError):
                        worker.migrate(home)
                self.assertEqual(run.call_count, 2)
                self.assertTrue(agent.exists())

    def test_fresh_install_is_noop(self):
        with tempfile.TemporaryDirectory() as folder, \
                    patch.object(worker.sys, "platform", "darwin"), \
                patch.object(worker.subprocess, "run", side_effect=[self.result(1), self.result(113)]) as run, \
                patch.object(worker, "ready") as ready:
            self.assertFalse(worker.migrate(Path(folder)))
            self.assertEqual(run.call_count, 2)
            ready.assert_not_called()

    def test_customized_and_symlinked_agents_are_preserved(self):
        for symlink in (False, True):
            with self.subTest(symlink=symlink), tempfile.TemporaryDirectory() as folder:
                home = Path(folder)
                agent = self.agent(home, ProgramArguments=["/bin/other", "serve"])
                if symlink:
                    target = home / "other.plist"
                    agent.rename(target)
                    agent.symlink_to(target)
                with patch.object(worker.sys, "platform", "darwin"), \
                        patch.object(worker.subprocess, "run", side_effect=[self.result(1), self.result(113)]) as run:
                    with self.assertRaisesRegex(RuntimeError, "preserved"):
                        worker.migrate(home)
                self.assertEqual(run.call_count, 2)
                self.assertTrue(agent.exists())

    def test_known_historical_parallel_counts_are_recognized(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            agent = self.agent(home)
            self.assertTrue(worker.legacy_agent_owned(agent, home))
            definition = plistlib.loads(agent.read_bytes())
            definition["EnvironmentVariables"]["OLLAMA_NUM_PARALLEL"] = "4"
            agent.write_bytes(plistlib.dumps(definition))
            self.assertTrue(worker.legacy_agent_owned(agent, home))

    def test_custom_environment_and_launchd_keys_are_preserved(self):
        for change in ("environment", "logging", "extra"):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as folder:
                home = Path(folder)
                agent = self.agent(home)
                definition = plistlib.loads(agent.read_bytes())
                if change == "environment":
                    definition["EnvironmentVariables"]["OLLAMA_CONTEXT_LENGTH"] = "8192"
                elif change == "logging":
                    definition["StandardOutPath"] = str(home / "ollama.log")
                else:
                    definition["WorkingDirectory"] = str(home)
                agent.write_bytes(plistlib.dumps(definition))
                with patch.object(worker.sys, "platform", "darwin"), \
                        patch.object(worker.subprocess, "run", side_effect=[
                            self.result(1), self.result(113),
                        ]) as run:
                    with self.assertRaisesRegex(RuntimeError, "preserved"):
                        worker.migrate(home)
                self.assertEqual(run.call_count, 2)
                self.assertTrue(agent.exists())

    def test_explicit_legacy_port_override_is_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            agent = self.agent(home)
            with patch.object(worker.sys, "platform", "darwin"), \
                    patch.dict(worker.os.environ, {"SCM_TOOLKIT_AI_OLLAMA_URL": "http://localhost:11435"}), \
                    patch.object(worker.subprocess, "run", side_effect=[self.result(1), self.result(113)]) as run:
                with self.assertRaisesRegex(RuntimeError, "explicit"):
                    worker.migrate(home)
            self.assertTrue(agent.exists())
            self.assertEqual(run.call_count, 2)

    def test_unloaded_agent_and_stale_setting_are_retired_without_starting_worker(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            agent = self.agent(home)
            with patch.object(worker.sys, "platform", "darwin"), \
                    patch.dict(worker.os.environ, {"SCM_TOOLKIT_AI_OLLAMA_URL": ""}), \
                    patch.object(worker, "ready", return_value=True), \
                    patch.object(worker, "api_models", return_value={}), \
                    patch.object(worker.subprocess, "run", side_effect=[
                        self.result(stdout=worker.LEGACY_URL), self.result(113), self.result(),
                    ]) as run:
                self.assertTrue(worker.migrate(home))
            self.assertFalse(agent.exists())
            self.assertEqual(run.call_count, 3)

    def test_interrupted_retirement_can_resume_without_restoring_legacy_setting(self):
        for bootout_failed in (True, False):
            with self.subTest(bootout_failed=bootout_failed), tempfile.TemporaryDirectory() as folder:
                home = Path(folder)
                agent = self.agent(home)
                model = home / ".ollama/models/blobs/model"
                model.parent.mkdir(parents=True)
                model.write_text("weights")
                custom = "http://127.0.0.1:35434"
                registered = self.result(stdout=f"path = {agent}")
                # First attempt removes only the exact generated setting. It
                # then either fails to unload or cannot confirm the unload.
                initial = [
                    self.result(stdout=worker.LEGACY_URL + "\n" + custom),
                    registered, self.result(),
                ]
                if bootout_failed:
                    initial.append(subprocess.CalledProcessError(1, ["launchctl", "bootout"]))
                else:
                    initial.extend([self.result(), registered])
                # The next invocation observes the actual remaining state.
                retry = [self.result(stdout=custom),
                         registered if bootout_failed else self.result(113)]
                if bootout_failed:
                    retry.extend([self.result(), self.result(113)])
                with patch.object(worker.sys, "platform", "darwin"), \
                        patch.dict(worker.os.environ, {"SCM_TOOLKIT_AI_OLLAMA_URL": ""}), \
                        patch.object(worker, "ready", return_value=True), \
                        patch.object(worker, "api_models", return_value={}), \
                        patch.object(worker.subprocess, "run", side_effect=initial) as run:
                    with self.assertRaises((RuntimeError, subprocess.CalledProcessError)):
                        worker.migrate(home)
                    self.assertEqual(run.call_args_list[2].args[0][-4:],
                                     ["--fixed-value", "--unset-all", worker.CONFIG_KEY, worker.LEGACY_URL])
                    self.assertTrue(agent.exists())
                    run.reset_mock()
                    run.side_effect = retry
                    self.assertTrue(worker.migrate(home))
                    self.assertFalse(agent.exists())
                    self.assertFalse(any("--unset-all" in call.args[0] for call in run.call_args_list))
                    run.reset_mock()
                    run.side_effect = [self.result(stdout=custom), self.result(113)]
                    self.assertFalse(worker.migrate(home))
                    self.assertEqual(run.call_count, 2)
                    self.assertEqual(model.read_text(), "weights")

    def test_recovery_never_recreates_retired_worker(self):
        with tempfile.TemporaryDirectory() as folder, \
                    patch.object(worker.sys, "platform", "darwin"), \
                patch.object(worker, "ready", return_value=False), \
                patch.object(worker.subprocess, "Popen") as spawn:
            with self.assertRaisesRegex(worker.OllamaUnavailable, "retired"):
                worker.recover(worker.LEGACY_URL, 2, Path(folder))
            spawn.assert_not_called()

    def test_parallelism_configuration_is_strict_and_bounded(self):
        for raw, expected in (("1", 1), ("4", 4), ("64", 64), ("0", None),
                              ("65", None), ("4.0", None), (" 4", None), ("", None)):
            with self.subTest(raw=raw):
                self.assertEqual(worker.configured_parallelism({"OLLAMA_NUM_PARALLEL": raw}), expected)
        self.assertIsNone(worker.configured_parallelism({}))

    def test_detected_capabilities_separate_server_parallelism_from_batch_api(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(worker, "api_version", return_value="0.3.4"):
                with patch.object(scheduler, "read_backend_capabilities",
                                  return_value={"version": 1, "backend": "ollama", "parallelism": 4}):
                    capabilities = worker.detect_backend_capabilities(state_directory=Path(folder))
        self.assertEqual(capabilities, {
            "backend": "ollama",
            "available": True,
            "version": "0.3.4",
            "concurrency": {
                "max_parallel_requests_per_model": 4,
                "supports_parallel_requests": True,
            },
            "batching": {
                "compatible_generation_requests": True,
                "embedding_inputs": True,
                "generation_input_arrays": False,
            },
            "configuration_source": "sweetiebot-managed",
        })
        with patch.object(worker, "api_version", return_value="0.3.3"):
            with patch.object(scheduler, "read_backend_capabilities", return_value=None):
                capabilities = worker.detect_backend_capabilities(state_directory=Path("/unused"))
        self.assertIsNone(capabilities["concurrency"]["max_parallel_requests_per_model"])
        self.assertIsNone(capabilities["concurrency"]["supports_parallel_requests"])
        self.assertIsNone(capabilities["batching"]["compatible_generation_requests"])
        self.assertFalse(capabilities["batching"]["embedding_inputs"])
        self.assertFalse(capabilities["batching"]["generation_input_arrays"])
        self.assertEqual(capabilities["configuration_source"], "unknown")
        with patch.object(worker, "api_version", return_value=None):
            capabilities = worker.detect_backend_capabilities(state_directory=Path("/unused"))
        self.assertFalse(capabilities["available"])
        self.assertIsNone(capabilities["batching"]["embedding_inputs"])

    def test_recovery_starts_the_cli_on_the_shared_port(self):
        with tempfile.TemporaryDirectory() as folder, \
                    patch.dict(worker.os.environ):
            worker.os.environ["OLLAMA_NO_CLOUD"] = "0"
            worker.os.environ.pop("OLLAMA_MAX_LOADED_MODELS", None)
            worker.os.environ.pop("OLLAMA_NUM_PARALLEL", None)
            with patch.object(worker.sys, 'platform', 'linux'), \
                    patch.object(worker.shutil, 'which', return_value='/bin/echo'), \
                    patch.object(worker, 'ready', side_effect=[False, True]), \
                    patch.object(worker.subprocess, 'Popen') as spawn:
                spawn.return_value.poll.return_value = None
                worker.recover(worker.URL, 2, Path(folder))
            self.assertEqual(spawn.call_args.args[0], ['/bin/echo', 'serve'])
            self.assertEqual(json.loads((Path(folder) / scheduler.BACKEND_CAPABILITIES_FILE).read_text()), {
                "version": 1, "backend": "ollama", "parallelism": 4
            })
            self.assertEqual(spawn.call_args.kwargs['env']['OLLAMA_HOST'], '127.0.0.1:11434')
            self.assertEqual(spawn.call_args.kwargs['env']['OLLAMA_NO_CLOUD'], '1')
            self.assertEqual(worker.os.environ['OLLAMA_NO_CLOUD'], '0')
            self.assertEqual(spawn.call_args.kwargs['env']['OLLAMA_MAX_LOADED_MODELS'], '3')
            self.assertEqual(spawn.call_args.kwargs['env']['OLLAMA_NUM_PARALLEL'], '4')
            self.assertNotIn("OLLAMA_MAX_LOADED_MODELS", worker.os.environ)
            self.assertNotIn("OLLAMA_NUM_PARALLEL", worker.os.environ)

    def test_recovery_preserves_explicit_residency_limit_and_other_settings(self):
        for limit, parallel in (("1", "1"), ("5", "2"), ("0", "6")):
            with self.subTest(limit=limit, parallel=parallel), tempfile.TemporaryDirectory() as folder, \
                    patch.dict(worker.os.environ, {"OLLAMA_MAX_LOADED_MODELS": limit,
                                                   "OLLAMA_NUM_PARALLEL": parallel}), \
                    patch.object(worker, "installed_binary", return_value="/bin/echo"), \
                    patch.object(worker, "ready", side_effect=[False, True]), \
                    patch.object(worker.subprocess, "Popen") as spawn:
                spawn.return_value.poll.return_value = None
                worker.recover(worker.URL, 2, Path(folder))
                self.assertEqual(spawn.call_args.kwargs["env"]["OLLAMA_MAX_LOADED_MODELS"], limit)
                self.assertEqual(spawn.call_args.kwargs["env"]["OLLAMA_NUM_PARALLEL"], parallel)
                self.assertEqual(json.loads((Path(folder) / scheduler.BACKEND_CAPABILITIES_FILE).read_text())["parallelism"], int(parallel))

    def test_recovery_never_restarts_running_shared_server_to_change_residency(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(worker, "ready", return_value=True), \
                patch.object(worker, "installed_binary") as binary, \
                patch.object(worker.subprocess, "Popen") as spawn:
            worker.recover(worker.URL, 2, Path(folder))
            binary.assert_not_called()
            spawn.assert_not_called()

    def test_recovery_defaults_to_the_shared_scheduler_directory(self):
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(scheduler, "scheduler_directory", return_value=Path(folder)), \
                patch.object(worker, "ready", return_value=True), \
                patch.dict(worker.os.environ, {"SWEETIEBOT_COMMIT_JOBS": str(Path(folder) / "unrelated")}):
            worker.recover(worker.URL, 2)
            self.assertTrue((Path(folder) / ".ollama-start-11434.lock").is_file())
            self.assertFalse((Path(folder) / "unrelated").exists())

    def test_recovery_keeps_startup_lease_after_caller_timeout(self):
        # Use a real detached child so this covers kernel lock lifetime, not
        # merely the number of calls made to a mocked subprocess.
        with tempfile.TemporaryDirectory() as folder:
            children = []
            real_popen = subprocess.Popen

            def spawn_child(_args, **kwargs):
                child = real_popen([sys.executable, "-c", "import time; time.sleep(60)"], **kwargs)
                children.append(child)
                return child

            try:
                with patch.object(worker, "installed_binary", return_value=sys.executable), \
                        patch.object(worker, "ready", return_value=False) as ready, \
                        patch.object(worker.subprocess, "Popen", side_effect=spawn_child) as spawn:
                    with self.assertRaises(worker.OllamaUnavailable):
                        worker.recover(worker.URL, 0.3, Path(folder))
                    self.assertIsNone(children[0].poll())
                    self.assertEqual(scheduler.read_backend_capabilities(Path(folder)), {
                        "version": 1, "backend": "ollama", "parallelism": 4
                    })
                    # Another application startup must not launch a duplicate
                    # even though the original caller has released its fd.
                    with self.assertRaises(worker.OllamaUnavailable):
                        worker.recover(worker.URL, 0.3, Path(folder))
                    self.assertEqual(spawn.call_count, 1)
                    # Once ready, callers can reuse the server without waiting
                    # for its lifetime lease to be released.
                    ready.return_value = True
                    worker.recover(worker.URL, 2, Path(folder))
                    self.assertEqual(spawn.call_count, 1)
                    children[0].terminate()
                    children[0].wait(timeout=5)
                    self.assertIsNone(scheduler.read_backend_capabilities(Path(folder)))
                    # Exiting releases the kernel lock, allowing recovery.
                    ready.side_effect = [False, True]
                    worker.recover(worker.URL, 2, Path(folder))
                    self.assertEqual(spawn.call_count, 2)
            finally:
                for child in children:
                    if child.poll() is None:
                        child.kill()
                    child.wait(timeout=5)

    def test_recovery_reports_missing_ollama(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(worker.sys, 'platform', 'linux'), \
                    patch.object(worker.shutil, 'which', return_value=None), \
                    patch.object(worker, 'ready', return_value=False), \
                    self.assertRaisesRegex(worker.OllamaUnavailable, 'Install Ollama'):
                worker.recover(worker.URL, 2, Path(folder))


class SystemMemoryReserveTests(unittest.TestCase):
    def test_global_reserve_is_validated_and_defaults_safely(self):
        for raw, expected in (("8192\n", 8192), ("1\n", 1), ("2147483647", 2147483647),
                              ("0", 4096), ("-1", 4096), ("4.5", 4096),
                              ("2147483648", 4096), ("", 4096), ("invalid", 4096)):
            with self.subTest(raw=raw), patch.object(
                scheduler.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=raw),
            ) as run:
                self.assertEqual(scheduler.system_memory_reserve_mib(), expected)
                self.assertEqual(run.call_args.args[0],
                                 ["git", "config", "--global", "--get", scheduler.SYSTEM_RESERVE_KEY])
                self.assertEqual(run.call_args.kwargs["cwd"], Path.home())
        with patch.object(scheduler.subprocess, "run",
                          return_value=SimpleNamespace(returncode=1, stdout="8192")):
            self.assertEqual(scheduler.system_memory_reserve_mib(), 4096)
        for error in (OSError(), subprocess.TimeoutExpired("git", 2)):
            with patch.object(scheduler.subprocess, "run", side_effect=error):
                self.assertEqual(scheduler.system_memory_reserve_mib(), 4096)


class InferencePriorityPreferenceTests(unittest.TestCase):
    def test_global_preferences_preserve_default_and_validate_choices(self):
        for source, feature in (
            ("commit", "commit"), ("coreml", "commit"), ("search", "search"),
            ("review", "review"), ("privacy", "privacy"), ("inkwell", "inkwell"),
            ("settings", "settings"), ("picker", "settings"),
        ):
            for value, expected in (("normal", "normal"), ("interactive", "interactive"),
                                    ("background", "background"), ("default", "interactive"),
                                    ("invalid", "interactive"), ("", "interactive")):
                with self.subTest(source=source, value=value), patch.object(
                    scheduler.subprocess, "run",
                    return_value=SimpleNamespace(returncode=0, stdout=value),
                ) as run:
                    self.assertEqual(scheduler.preferred_priority("interactive", source), expected)
                    self.assertEqual(run.call_args.args[0], [
                        "git", "config", "--global", "--get",
                        f"sweetiebot.inference-priority-{feature}",
                    ])
                    self.assertEqual(run.call_args.kwargs["cwd"], Path.home())
        with patch.object(scheduler.subprocess, "run") as run:
            self.assertEqual(scheduler.preferred_priority("background", "unknown"), "background")
            run.assert_not_called()
        with patch.object(scheduler.subprocess, "run",
                          return_value=SimpleNamespace(returncode=1, stdout="interactive")):
            self.assertEqual(scheduler.preferred_priority("background", "commit"), "background")
        for error in (OSError(), subprocess.TimeoutExpired("git", 2)):
            with patch.object(scheduler.subprocess, "run", side_effect=error):
                self.assertEqual(scheduler.preferred_priority("background", "commit"), "background")

    def test_effective_priority_reaches_admission_and_diagnostics(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            with patch.object(scheduler, "preferred_priority", return_value="background") as preference:
                with scheduler.request_slot("interactive", directory=directory,
                                            source="review", operation="/api/show"):
                    pass
            preference.assert_called_once_with("interactive", "review")
            records = scheduler.read_inference_diagnostics(directory)
            self.assertEqual(len(records), 3)
            self.assertEqual({record["priority"] for record in records}, {"background"})
            self.assertEqual({record["event"] for record in records}, {
                "inference_queued", "inference_admitted", "inference_finished",
            })


class SharedSchedulerTests(unittest.TestCase):
    def assert_scheduler_record_file(self, directory, path):
        metadata = path.lstat()
        self.assertTrue(stat.S_ISREG(metadata.st_mode))
        self.assertEqual(path.resolve().parent, directory.resolve())
        if os.name == "nt":
            # Windows st_mode only exposes the read-only attribute, not ACLs.
            self.assertFalse(metadata.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
        else:
            self.assertEqual(metadata.st_mode & 0o777, 0o600)

    def test_managed_backend_capabilities_require_the_live_startup_lease(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            self.assertTrue(scheduler.write_backend_capabilities(directory, 4))
            self.assertIsNone(scheduler.read_backend_capabilities(directory))
            code = (
                "import importlib.util, sys, time; from pathlib import Path; "
                "spec=importlib.util.spec_from_file_location('scheduler', sys.argv[1]); "
                "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); "
                "fd=module.open_lock(Path(sys.argv[2]) / '.ollama-start-11434.lock'); "
                "assert module.try_lock(fd); print('ready', flush=True); time.sleep(60)"
            )
            child = subprocess.Popen([sys.executable, "-c", code, scheduler.__file__, folder],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                self.assertEqual(scheduler.read_backend_capabilities(directory), {
                    "version": 1, "backend": "ollama", "parallelism": 4
                })
                self.assertEqual(scheduler.backend_parallelism(directory), 4)
                self.assertEqual(scheduler.model_limits(directory)[1], 4)
            finally:
                child.terminate()
                child.wait(timeout=5)
                child.stdout.close()
                child.stderr.close()
            self.assertIsNone(scheduler.read_backend_capabilities(directory))
            self.assertIsNone(scheduler.backend_parallelism(directory))
            for invalid in (0, 65, True, 4.0):
                self.assertFalse(scheduler.write_backend_capabilities(directory, invalid))

    def test_coreml_identity_serializes_all_models(self):
        first = scheduler.model_identity("/api/generate", {"model": "first"}, backend="coreml")
        second = scheduler.model_identity("/api/generate", {"model": "second"}, backend="coreml")
        self.assertEqual(first, scheduler.COREML_MODEL_KEY)
        self.assertEqual(first, second)
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            kwargs = dict(directory=directory, reserve_mib=8192,
                          memory_probe=lambda: 1000000, source="coreml")
            with scheduler.request_slot(model_key=first, **kwargs):
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot(model_key=second, wait_timeout=.05, **kwargs):
                        self.fail("A second Core ML request bypassed the adapter's serial worker.")

    def test_model_identity_and_configuration(self):
        key = scheduler.model_identity("/api/generate", {"model": "Shared"})
        self.assertEqual(key, scheduler.model_identity("/api/embed", {"model": "shared:latest", "options": {"num_ctx": 8192}}))
        self.assertNotEqual(key, scheduler.model_identity("/api/chat", {"model": "shared:other"}))
        js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
        result = subprocess.run(["node", "-e",
            "console.log(require(process.argv[1]).modelIdentity('/api/chat', {model:'SHARED:latest'}))",
            str(js)], capture_output=True, text=True, check=True, timeout=10)
        self.assertEqual(result.stdout.strip(), key)
        coreml_key = scheduler.model_identity("/api/generate", {"model": "qwen3.5-2b"}, backend="coreml")
        self.assertEqual(coreml_key, scheduler.COREML_MODEL_KEY)
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            setting = directory / scheduler.MODEL_LIMIT_FILE
            self.assertEqual(scheduler.model_limits(directory),
                             ({scheduler.COREML_MODEL_KEY: 1}, 1))
            setting.write_text('{"shared": 2}')
            setting.chmod(0o600)
            with patch.object(scheduler, "backend_parallelism", return_value=4):
                self.assertEqual(scheduler.model_limits(directory),
                                 ({scheduler.COREML_MODEL_KEY: 1, key: 2}, 4))
            for invalid in ('{"shared":true}', '{"shared":0}', '{"shared":65}', '{"shared":1,"shared:latest":2}', '[]'):
                setting.write_text(invalid)
                self.assertEqual(scheduler.model_limits(directory),
                                 ({scheduler.COREML_MODEL_KEY: 1}, 1))

    def test_read_concurrency_limits_matches_admission_and_live_preferences(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder) / "scheduler"
            defaults = scheduler.read_concurrency_limits(directory)
            self.assertEqual(defaults, {
                "global": 4, "noninteractive": 3, "ollamaParallelism": None,
                "ollamaDefault": 1, "coreml": 1, "models": {},
            })
            self.assertFalse(directory.exists())
            directory.mkdir(mode=0o700)
            global_file = directory / scheduler.GLOBAL_LIMIT_FILE
            global_file.write_text("3")
            global_file.chmod(0o600)
            model_file = directory / scheduler.MODEL_LIMIT_FILE
            model_file.write_text('{"Shared": 5, "other:test": 2}')
            model_file.chmod(0o600)
            with patch.object(scheduler, "backend_parallelism", return_value=4):
                snapshot = scheduler.read_concurrency_limits(directory)
                self.assertEqual(snapshot["global"], 3)
                self.assertEqual(snapshot["noninteractive"], 2)
                self.assertEqual(snapshot["ollamaParallelism"], 4)
                self.assertEqual(snapshot["ollamaDefault"], 3)
                limits, fallback = scheduler.model_limits(directory)
                self.assertEqual(snapshot["ollamaDefault"], min(3, fallback))
                for name, value in snapshot["models"].items():
                    key = scheduler.model_identity("/api/generate", {"model": name})
                    self.assertEqual(value, min(3, limits[key]))
                self.assertEqual(snapshot["models"], {"shared:latest": 3, "other:test": 2})
                global_file.write_text("1")
                self.assertEqual(scheduler.read_concurrency_limits(directory)["models"],
                                 {"shared:latest": 1, "other:test": 1})
                model_file.write_text('{"Shared": 5, "shared:latest": 2}')
                invalid = scheduler.read_concurrency_limits(directory)
                self.assertEqual(invalid["models"], {})
                self.assertEqual(invalid["ollamaDefault"], 1)
            model_file.write_text('{"shared": 3}')
            global_file.write_text("4")
            self.assertEqual(scheduler.read_concurrency_limits(directory)["models"],
                             {"shared:latest": 3})
            global_file.write_text("invalid")
            self.assertEqual(scheduler.read_concurrency_limits(directory)["global"], 1)
            directory.chmod(0o755)
            self.assertIsNone(scheduler.read_concurrency_limits(directory))

    def test_unidentified_requests_use_the_global_limit_not_a_model_cap(self):
        self.assertTrue(scheduler.model_available("", {"": 3}, {}, 1))
        self.assertFalse(scheduler.model_available("a" * 64, {"": 1}, {}, 1))

    def test_model_limit_counts_all_priorities_and_preserves_other_capacity(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            setting = directory / scheduler.MODEL_LIMIT_FILE
            setting.write_text('{"shared":1}')
            setting.chmod(0o600)
            key = scheduler.model_identity("/api/generate", {"model": "shared"})
            other = scheduler.model_identity("/api/chat", {"model": "other"})
            kwargs = dict(directory=directory, reserve_mib=8192, memory_probe=lambda: 1000000)
            with scheduler.request_slot("normal", model_key=key, **kwargs):
                self.assertEqual(scheduler.active_model_state(directory)[2], {key: 1})
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot("interactive", model_key=key, wait_timeout=.05, **kwargs):
                        self.fail("Interactive request bypassed model cap")
                with scheduler.request_slot("background", model_key=other, **kwargs):
                    self.assertEqual(scheduler.active_model_state(directory)[2], {key: 1, other: 1})
                setting.write_text('{"shared":2}')
                with scheduler.request_slot("interactive", model_key=key, **kwargs):
                    self.assertEqual(scheduler.active_reservation_state(directory), ([8192, 8192], 1))
            self.assertEqual(scheduler.active_model_state(directory)[2], {})

    def test_saturated_model_does_not_block_other_queued_models(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            key, other = "a" * 64, "b" * 64
            now = time.monotonic_ns()
            def ticket(rank, suffix, model):
                path = directory / f"ticket-{rank}-{now + suffix}-{suffix:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                stack.callback(scheduler.os.close, fd)
                self.assertTrue(scheduler.try_lock(fd))
                scheduler.os.pwrite(fd, model.encode("ascii"), scheduler.TICKET_MODEL_OFFSET)
                return path
            first = ticket(0, 1, key)
            second = ticket(2, 2, other)
            eligible = lambda model: scheduler.model_available(model, {key: 1}, {key: 1}, None)
            self.assertEqual(scheduler.next_ticket(directory, first, eligible=eligible), second)
            self.assertEqual(scheduler.next_ticket(directory, second), first)
            self.assertFalse(scheduler.model_available(key, {"": 1}, {key: 1}, None))

    def test_model_cap_across_processes(self):
        code = (
            "import importlib.util, sys; from pathlib import Path; "
            "spec=importlib.util.spec_from_file_location('scheduler', sys.argv[1]); "
            "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); "
            "lease=module.request_slot(directory=Path(sys.argv[2]), model_key=sys.argv[3], "
            "reserve_mib=8192, memory_probe=lambda:1000000, wait_timeout=.3); "
            "lease.__enter__(); lease.__exit__(None,None,None)"
        )
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            setting = directory / scheduler.MODEL_LIMIT_FILE
            setting.write_text('{"shared":1}')
            setting.chmod(0o600)
            key = scheduler.model_identity("/api/generate", {"model": "shared"})
            other = scheduler.model_identity("/api/generate", {"model": "other"})
            with scheduler.request_slot(directory=directory, model_key=key, reserve_mib=8192,
                                        memory_probe=lambda:1000000):
                def run(model):
                    return subprocess.run([sys.executable, "-c", code, scheduler.__file__, folder, model],
                                          capture_output=True, text=True, timeout=10)
                blocked = run(key)
                self.assertNotEqual(blocked.returncode, 0)
                self.assertIn("TimeoutError", blocked.stderr)
                admitted = run(other)
                self.assertEqual(admitted.returncode, 0, admitted.stderr)

    def test_model_ticket_identity_survives_residency_hints(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            fd = scheduler.open_lock(directory / "ticket", exclusive=True)
            try:
                scheduler.os.write(fd, b"a" * 64)
                scheduler.os.pwrite(fd, b"b" * 64, scheduler.TICKET_MODEL_OFFSET)
                stamp = time.monotonic_ns()
                scheduler.write_residency_hint(fd, stamp)
                self.assertEqual(scheduler.ticket_group(fd), "a" * 64)
                self.assertEqual(scheduler.ticket_model(fd), "b" * 64)
                self.assertTrue(scheduler.read_residency_hint(fd, stamp))
                scheduler.write_residency_hint(fd, 0)
                self.assertEqual(scheduler.ticket_model(fd), "b" * 64)
                self.assertFalse(scheduler.read_residency_hint(fd, stamp))
            finally:
                scheduler.os.close(fd)

    def setUp(self):
        # Scheduler lease tests must not depend on a real local Ollama service.
        probe = patch.object(scheduler, "probe_running_models", return_value={"models": []})
        probe.start()
        self.addCleanup(probe.stop)
        reserve = patch.object(scheduler, "system_memory_reserve_mib", return_value=scheduler.HEADROOM_MIB)
        self.reserve = reserve.start()
        self.addCleanup(reserve.stop)

    def test_residency_reconciles_external_loads_evictions_and_restarts(self):
        first = {"name": "shared:latest", "digest": "a" * 64, "context_length": 4096}
        second = {"name": "external:latest", "digest": "b" * 64, "context_length": 8192}
        alias = {**first, "name": "alias:latest"}
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            def refresh(*models):
                snapshot = scheduler.refresh_ollama_residency(
                    directory, probe=lambda: {"models": list(models)})
                path = directory / "residency.json"
                self.assertEqual(json.loads(path.read_text()), snapshot)
                self.assert_scheduler_record_file(directory, path)
                return snapshot["models"]
            self.assertEqual(refresh(first), [first])
            self.assertEqual(refresh(first, alias, second), [alias, second, first])
            # Same name with a different artifact must replace old evidence.
            changed = {**first, "digest": "c" * 64, "context_length": 16384}
            self.assertEqual(refresh(changed, second), [second, changed])
            self.assertEqual(refresh(), [])  # A successful empty response is authoritative.

    def test_residency_diagnostics_record_only_observed_changes_and_counts(self):
        first = {"name": "PRIVATE/model:one", "digest": "a" * 64, "context_length": 4096}
        second = {"name": "PRIVATE/model:two", "digest": "b" * 64, "context_length": 8192}
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)

            def refresh(*models):
                return scheduler.refresh_ollama_residency(
                    directory, probe=lambda: {"models": list(models)})

            refresh(first)  # First observation is only a baseline.
            self.assertEqual(scheduler.read_inference_diagnostics(directory), [])
            refresh(first, second)
            refresh(first, second)  # Unchanged observations are not reuse evidence.
            refresh(second)
            scheduler.refresh_ollama_residency(directory, probe=lambda: None)
            refresh(first)  # Unknown observations cannot establish eviction or load.
            records = scheduler.read_inference_diagnostics(directory)
            self.assertEqual([(r["event"], r["model_count"]) for r in records],
                             [("model_loaded", 1), ("model_evicted", 1)])
            self.assertTrue(all(r["outcome"] == "observed" for r in records))
            raw = (directory / "inference.jsonl").read_text()
            for secret in ("PRIVATE", first["digest"], second["digest"]):
                self.assertNotIn(secret, raw)
            valid = records[0]
            self.assertIsNone(scheduler.diagnostic_record({**valid, "model_count": True}))
            self.assertIsNone(scheduler.diagnostic_record({**valid, "model_count": -1}))
            sanitized = scheduler.diagnostic_record({
                **valid, "model": "PRIVATE", "prompt": "PRIVATE", "path": "PRIVATE",
            })
            self.assertEqual(sanitized, valid)

    def test_fresh_residency_hint_records_candidate_not_confirmed_reuse(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            actual_next = scheduler.next_ticket
            calls = []

            def delayed_ticket(*args, **kwargs):
                calls.append(1)
                return actual_next(*args, **kwargs) if len(calls) > 1 else None

            key = ("private:latest", 4096)
            with patch.object(scheduler, "backend_parallelism", return_value=2), patch.object(
                scheduler, "next_ticket", side_effect=delayed_ticket
            ), patch.object(scheduler, "probe_running_models", return_value={"models": []}):
                with scheduler.request_slot(directory=directory, source="search", operation="/api/chat",
                                            reserve_mib=8192, memory_probe=lambda: 32768,
                                            group_key="a" * 64, model_key="b" * 64,
                                            resident_key=key, residency_probe=lambda value: value == key):
                    pass
            records = scheduler.read_inference_diagnostics(directory)
            self.assertEqual([r["event"] for r in records], [
                "inference_queued", "inference_admitted", "model_reuse_candidate", "inference_finished",
            ])
            self.assertEqual(len({r["request_id"] for r in records}), 1)
            self.assertEqual(records[2]["outcome"], "candidate")
            self.assertEqual(records[2]["model_count"], 1)
            self.assertNotIn("private:latest", json.dumps(records))

    def test_residency_unavailable_is_not_an_empty_running_inventory(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            model = {"name": "shared", "digest": "a" * 64}
            scheduler.refresh_ollama_residency(directory, probe=lambda: {"models": [model]})
            def unavailable():
                raise TimeoutError("private detail")
            def broken_transport():
                raise RuntimeError("private transport detail")
            for probe in (unavailable, broken_transport, lambda: {},
                          lambda: {"models": [model, {"name": "bad"}]}):
                snapshot = scheduler.refresh_ollama_residency(directory, probe=probe)
                self.assertIsNone(snapshot["models"])
                self.assertEqual(json.loads((directory / "residency.json").read_text()), snapshot)
                self.assertNotIn("private detail", json.dumps(snapshot))
            self.assertEqual(scheduler.refresh_ollama_residency(
                directory, probe=lambda: {"models": [model]})["models"], [model])

    def test_residency_refresh_is_serialized_and_does_not_hold_admission_guard(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            fd = scheduler.open_lock(directory / "residency.lock")
            try:
                self.assertTrue(scheduler.try_lock(fd))
                def unexpected():
                    self.fail("Concurrent refresh started a second probe")
                self.assertIsNone(scheduler.refresh_ollama_residency(directory, probe=unexpected))
            finally:
                scheduler.os.close(fd)
            def probe():
                # Probe may run while another client acquires admission.
                with scheduler.request_slot(directory=directory):
                    return {"models": []}
            self.assertEqual(scheduler.refresh_ollama_residency(directory, probe=probe)["models"], [])

    def test_admitted_ollama_work_reconciles_without_assuming_residency(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            with patch.object(scheduler, "probe_running_models", return_value={"models": []}) as probe:
                with scheduler.request_slot(directory=directory, source="search", operation="/api/chat"):
                    self.assertFalse((directory / "residency.json").exists())
                self.assertEqual(json.loads((directory / "residency.json").read_text())["models"], [])
                with self.assertRaises(RuntimeError):
                    with scheduler.request_slot(directory=directory, source="commit", operation="/api/generate"):
                        raise RuntimeError("inference failed")
                self.assertIsNone(json.loads((directory / "residency.json").read_text())["models"])
                probe.assert_called_once()
                with scheduler.request_slot(directory=directory, source="coreml", operation="/api/generate"):
                    pass
                probe.assert_called_once()
                with scheduler.request_slot(directory=directory, source="search", operation="/api/chat"):
                    pass
                self.assertEqual(json.loads((directory / "residency.json").read_text())["models"], [])
                self.assertEqual(probe.call_count, 2)

    def test_diagnostics_correlate_admission_completion_and_failure_without_content(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            with scheduler.request_slot(directory=directory, source="search", operation="/api/embed",
                                        reserve_mib=8192, memory_probe=lambda: 32768):
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot(directory=directory, source="privacy", operation="/api/chat", wait_timeout=.05):
                        self.fail("Exclusive request bypassed active lease")
            with self.assertRaisesRegex(RuntimeError, "private failure text"):
                with scheduler.request_slot(directory=directory, source="coreml", operation="/api/generate"):
                    raise RuntimeError("private failure text")
            with self.assertRaises(InterruptedError):
                with scheduler.request_slot(directory=directory, cancelled=lambda: True):
                    self.fail("Cancelled request was admitted")
            with patch.object(scheduler, "probe_running_models", return_value={"models": []}):
                with scheduler.request_slot(
                    "background", directory=directory, reserve_mib=0,
                    source="inkwell", operation="/api/chat",
                ):
                    pass
            records = scheduler.read_inference_diagnostics(directory)
            finished = [r for r in records if r["event"] == "inference_finished"]
            self.assertEqual({r["outcome"] for r in finished}, {"completed", "failed", "queue_timeout", "cancelled"})
            completed = next(r for r in finished if r["outcome"] == "completed")
            inkwell = next(r for r in finished if r["source"] == "inkwell")
            self.assertEqual(inkwell["priority"], "background")
            self.assertEqual(inkwell["operation"], "/api/chat")
            self.assertEqual(inkwell["reserve_mib"], 0)
            self.assertNotIn("prompt", inkwell)
            self.assertNotIn("model", inkwell)
            queued = next(r for r in records if r["event"] == "inference_queued" and r["request_id"] == completed["request_id"])
            admitted = next(r for r in records if r["event"] == "inference_admitted" and r["request_id"] == completed["request_id"])
            self.assertEqual(queued["outcome"], "queued")
            self.assertEqual(queued["source"], "search")
            self.assertEqual(queued["queue_ms"], 0)
            self.assertLessEqual(queued["timestamp"], admitted["timestamp"])
            self.assertEqual(admitted["source"], "search")
            self.assertEqual(admitted["available_mib"], 32768)
            self.assertEqual(admitted["active_count"], 1)
            self.assertEqual(completed["reserve_mib"], 8192)
            self.assertIn("queue_ms", completed)
            self.assertIn("duration_ms", completed)
            timed_out = next(r for r in finished if r["outcome"] == "queue_timeout")
            timeout_queued = next(r for r in records if r["event"] == "inference_queued" and r["request_id"] == timed_out["request_id"])
            self.assertEqual(timeout_queued["source"], "privacy")
            cancelled = next(r for r in finished if r["outcome"] == "cancelled")
            self.assertFalse(any(r["event"] == "inference_queued" and r["request_id"] == cancelled["request_id"] for r in records))
            self.assertNotIn("private failure text", (directory / "inference.jsonl").read_text())

    def test_generation_metrics_retained_only_on_successful_generation(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            metrics = {"first_token_estimate_ms": 350,
                       "generation_millitokens_per_second": 20000,
                       "response": "private fixture"}
            with scheduler.request_slot(directory=directory, source="commit",
                                        operation="/api/generate", generation_metrics=metrics):
                pass
            with self.assertRaises(ValueError):
                with scheduler.request_slot(directory=directory, source="commit",
                                            operation="/api/generate", generation_metrics=metrics):
                    raise ValueError("fixture failure")
            with scheduler.request_slot(directory=directory, source="commit",
                                        operation="/api/tags", generation_metrics=metrics):
                pass
            records = scheduler.read_inference_diagnostics(directory)
            measured = [r for r in records if "first_token_estimate_ms" in r]
            self.assertEqual(len(measured), 1)
            self.assertEqual(measured[0]["outcome"], "completed")
            self.assertEqual(measured[0]["event"], "inference_finished")
            self.assertEqual(measured[0]["first_token_estimate_ms"], 350)
            self.assertEqual(measured[0]["generation_millitokens_per_second"], 20000)
            self.assertNotIn("private fixture", json.dumps(records))
            self.assertNotIn("first_token_estimate_ms", scheduler.diagnostic_record({
                **measured[0], "first_token_estimate_ms": True,
            }))

    def test_diagnostics_rotation_and_malformed_record_rejection(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            with patch.object(scheduler, "DIAGNOSTIC_BYTES", 1024):
                for _ in range(8):
                    with scheduler.request_slot(directory=directory):
                        pass
                for name in ("inference.jsonl", "inference.jsonl.1"):
                    self.assertLessEqual((directory / name).stat().st_size, 1024)
                    self.assert_scheduler_record_file(directory, directory / name)
                self.assertTrue(scheduler.read_inference_diagnostics(directory))
            path = directory / "inference.jsonl"
            valid = scheduler.read_inference_diagnostics(directory)[0]
            with path.open("a") as handle:
                handle.write(json.dumps({**valid, "source": ["invalid"]}) + "\n")
                handle.write(json.dumps({**valid, "prompt": "PRIVATE", "model": "PRIVATE", "reserve_mib": "PRIVATE"}) + "\n")
            self.assertNotIn("PRIVATE", json.dumps(scheduler.read_inference_diagnostics(directory)))

    def test_diagnostic_failure_cannot_block_inference(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            (directory / "inference.jsonl").symlink_to(directory / "protected")
            with scheduler.request_slot(directory=directory):
                pass
            self.assertFalse((directory / "protected").exists())

    def test_settings_cancels_only_live_cooperating_requests(self):
        code = (
            "import importlib.util, sys; from pathlib import Path; "
            "spec=importlib.util.spec_from_file_location('scheduler', sys.argv[1]); "
            "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); "
            "directory=Path(sys.argv[2]); module.scheduler_directory=lambda: directory; "
            "sys.argv=['scheduler','--lease','normal','--source','search','--operation','/api/embed']; "
            "raise SystemExit(module.main())"
        )
        import select
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)

            def child():
                proc = subprocess.Popen([sys.executable, "-c", code, scheduler.__file__, folder],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

                def cleanup():
                    if proc.poll() is None:
                        proc.kill()
                    proc.communicate()

                stack.callback(cleanup)
                return proc

            def live(state):
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    for record in scheduler.read_cancellable_requests(directory):
                        if record["state"] == state:
                            return record
                    time.sleep(.02)
                self.fail("Expected live cancellation record did not materialize.")

            stale = directory / ("control-" + "b" * 32)
            stale.touch(mode=0o600)
            protected = directory / "protected"
            protected.write_text("unchanged")
            (directory / ("control-" + "c" * 32)).symlink_to(protected)
            self.assertFalse(scheduler.read_cancellable_requests(directory))
            self.assertFalse(stale.exists())
            self.assertEqual(protected.read_text(), "unchanged")
            active = child()
            self.assertTrue(select.select([active.stdout], [], [], 5)[0])
            self.assertEqual(active.stdout.readline(), b"ready\n")
            admitted = live("admitted")
            queued = child()
            pending = live("queued")
            self.assertNotEqual(pending["requestId"], admitted["requestId"])
            with self.assertRaises(ValueError):
                scheduler.cancel_inference_request("../active.lock", directory)
            self.assertFalse(scheduler.cancel_inference_request("0" * 32, directory))
            self.assertTrue(scheduler.cancel_inference_request(pending["requestId"], directory))
            self.assertEqual(queued.wait(timeout=5), scheduler.CONTROL_CANCELLED_EXIT)
            self.assertFalse(scheduler.cancel_inference_request(pending["requestId"], directory))
            self.assertIsNone(active.poll())
            self.assertTrue(scheduler.cancel_inference_request(admitted["requestId"], directory))
            self.assertTrue(select.select([active.stdout], [], [], 5)[0])
            self.assertEqual(active.stdout.readline(), b"cancel\n")
            self.assertTrue(live("admitted")["cancelRequested"])
            # A cancellation notification is not a completion acknowledgement.
            with self.assertRaises(TimeoutError):
                with scheduler.request_slot(directory=directory, wait_timeout=.05):
                    self.fail("Cancellation released the active lease too early.")
            active.communicate(input=b"2", timeout=5)
            self.assertEqual(active.returncode, 0)
            self.assertFalse(scheduler.read_cancellable_requests(directory))
            self.assertFalse(scheduler.cancel_inference_request(admitted["requestId"], directory))
            with scheduler.request_slot(directory=directory):
                self.assertFalse(scheduler.read_cancellable_requests(directory))
            finished = [r for r in scheduler.read_inference_diagnostics(directory)
                        if r["event"] == "inference_finished"]
            self.assertEqual({r["request_id"] for r in finished if r["outcome"] == "cancelled"},
                             {pending["requestId"], admitted["requestId"]})

    def test_javascript_accepts_settings_cancellation_protocol(self):
        with tempfile.TemporaryDirectory() as folder:
            helper = Path(folder) / "control-helper"
            helper.write_text("#!/bin/sh\nprintf 'ready\\n'\nsleep 0.2\nprintf 'cancel\\n'\ncat >/dev/null\n")
            helper.chmod(0o700)
            js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
            code = (
                "const assert = require('node:assert/strict'); "
                "const { withOllamaLease } = require(process.argv[1]); "
                "let cleaned = false; "
                "const task = signal => new Promise(resolve => { "
                "const finish = () => setTimeout(() => { cleaned = true; resolve({}); }, 20); "
                "if (signal.aborted) finish(); else signal.addEventListener('abort', finish, {once: true}); }); "
                "assert.rejects(withOllamaLease('interactive', task), {name: 'AbortError'}) "
                ".then(() => assert.equal(cleaned, true)).catch(error => { "
                "console.error(error); process.exitCode = 1; });"
            )
            subprocess.run(["node", "-e", code, str(js)], check=True, timeout=10,
                           env={**scheduler.os.environ, "SWEETIEBOT_PYTHON": str(helper)})
            helper.write_text("#!/bin/sh\nexit 76\n")
            code = (
                "const assert = require('node:assert/strict'); "
                "const { withOllamaLease } = require(process.argv[1]); "
                "assert.rejects(withOllamaLease('interactive', () => assert.fail('admitted')), "
                "{name: 'AbortError'}).catch(error => { console.error(error); process.exitCode = 1; });"
            )
            subprocess.run(["node", "-e", code, str(js)], check=True, timeout=10,
                           env={**scheduler.os.environ, "SWEETIEBOT_PYTHON": str(helper)})

    def test_helper_reports_completion_failure_and_abandonment(self):
        code = (
            "import importlib.util, sys; from pathlib import Path; "
            "spec=importlib.util.spec_from_file_location('scheduler', sys.argv[1]); "
            "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); "
            "directory=Path(sys.argv[2]); module.scheduler_directory=lambda: directory; "
            "module.probe_running_models=lambda: {'models': []}; "
            "sys.argv=['scheduler','--lease','normal','--source','search','--operation','/api/embed']; "
            "raise SystemExit(module.main())"
        )
        import select
        with tempfile.TemporaryDirectory() as folder:
            for status in (b"1", b"1:250000000", b"1:invalid", b"0", b""):
                with subprocess.Popen([sys.executable, "-c", code, scheduler.__file__, folder],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                    self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
                    self.assertEqual(proc.stdout.readline(), b"ready\n")
                    proc.communicate(input=status, timeout=5)
                    self.assertEqual(proc.returncode, 0)
            records = scheduler.read_inference_diagnostics(Path(folder))
            self.assertEqual({r["outcome"] for r in records if r["event"] == "inference_finished"},
                             {"completed", "failed", "abandoned"})
            self.assertEqual({r["priority"] for r in records}, {"normal"})
            self.assertEqual([r["ollama_load_ns"] for r in records if "ollama_load_ns" in r],
                             [250000000])

    def test_load_timing_is_bounded_and_only_recorded_on_successful_inference(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            for value in (0, 123456789, -1, True, 2**53, "123"):
                metrics = {"coreml_load_ns": value, "prompt": "PRIVATE"}
                with scheduler.request_slot(directory=directory, source="coreml",
                                            operation="/api/generate", load_metrics=metrics):
                    pass
            with self.assertRaises(RuntimeError):
                with scheduler.request_slot(directory=directory, source="coreml",
                                            operation="/api/generate", load_metrics={"coreml_load_ns": 5}):
                    raise RuntimeError("failed")
            records = scheduler.read_inference_diagnostics(directory)
            self.assertEqual([r["coreml_load_ns"] for r in records if "coreml_load_ns" in r],
                             [0, 123456789])
            lifecycle = [r for r in records if r["event"].startswith("model_")]
            self.assertEqual([(r["event"], r["model_count"]) for r in lifecycle],
                             [("model_reused", 1), ("model_loaded", 1)])
            for event in lifecycle:
                finished = next(r for r in records if r["event"] == "inference_finished"
                                and r["request_id"] == event["request_id"])
                self.assertEqual(finished["outcome"], "completed")
            self.assertNotIn("PRIVATE", json.dumps(records))
        for value in (None, True, -1, 2**53, 0.5, "42"):
            self.assertIsNone(scheduler.response_load_ns({"load_duration": value}))
        self.assertEqual(scheduler.response_load_ns({"load_duration": 0}), 0)

    def test_cross_feature_model_residency_preserves_model_and_options(self):
        for endpoint in ("/api/generate", "/api/chat", "/api/embed"):
            options = {"num_ctx": 8192, "num_predict": 32, "temperature": .2}
            payload = {"model": "shared:local", "options": options, "stream": False}
            prepared = scheduler.inference_payload(endpoint, payload)
            self.assertEqual(prepared, {**payload, "keep_alive": "30m"})
            self.assertIs(prepared["options"], options)
            self.assertNotIn("keep_alive", payload)
            self.assertEqual(scheduler.inference_payload(endpoint, {**payload, "keep_alive": 0})["keep_alive"], 0)
        metadata = {"model": "shared"}
        self.assertIs(scheduler.inference_payload("/api/show", metadata), metadata)
        self.assertIsNone(scheduler.inference_payload("/api/ps", None))


    def test_adaptive_context_keeps_explicit_options_and_embedding_identity(self):
        small = {"model": "shared", "prompt": "short", "options": {"num_predict": 128}}
        large = {**small, "prompt": "é" * 5000}
        a = scheduler.inference_payload("/api/generate", small)
        b = scheduler.inference_payload("/api/generate", large)
        self.assertEqual(a["options"]["num_ctx"], 4096)
        self.assertEqual(b["options"]["num_ctx"], 16384)
        self.assertEqual(b["options"]["num_predict"], 128)
        self.assertNotIn("num_ctx", small["options"])
        explicit = {**large, "options": {"num_ctx": 16384, "num_predict": 200}}
        self.assertEqual(scheduler.inference_payload("/api/generate", explicit)["options"], explicit["options"])
        self.assertGreater(scheduler.reservation_mib("/api/generate", b),
                           scheduler.reservation_mib("/api/generate", a))
        embed = {"model": "vectors", "input": ["one", "two"]}
        self.assertNotIn("options", scheduler.inference_payload("/api/embed", embed))
        self.assertEqual(scheduler.reservation_mib("/api/pull", embed), 0)

    def test_warm_context_tiers_and_retention(self):
        for required, expected in ((1, 4096), (4096, 4096), (4097, 8192),
                                   (6000, 8192), (8192, 8192), (8193, 16384)):
            self.assertEqual(scheduler.warm_context(required), expected)
        for endpoint in ("/api/generate", "/api/chat", "/api/embed", "/api/embeddings"):
            payload = {"model": "warm:latest"}
            self.assertEqual(scheduler.inference_payload(endpoint, payload)["keep_alive"], "30m")
            for lifetime in (0, -1, "2m"):
                explicit = {**payload, "keep_alive": lifetime}
                self.assertEqual(scheduler.inference_payload(endpoint, explicit)["keep_alive"], lifetime)

    def test_residency_preferences_are_live_private_and_shared(self):
        js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
        script = ("const s = require(process.argv[1]); "
                  "console.log(JSON.stringify(JSON.parse(process.argv[3]).map(([e,p]) => "
                  "s.inferencePayload(e,p,process.argv[2]))));")
        cases = [(endpoint, {"model": name, "input": "text"})
                 for endpoint in ("/api/generate", "/api/chat", "/api/embed", "/api/embeddings")
                 for name in ("warm", "WARM:latest", "cold:latest", "other")]
        cases += [("/api/embed", {"model": "warm", "input": "text", "keep_alive": 0}),
                  ("/api/show", {"model": "warm"})]
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            config = directory / "model-residency-preferences.json"

            def check(expected):
                python = [scheduler.inference_payload(e, p, directory) for e, p in cases]
                self.assertEqual([p.get("keep_alive") for p in python], expected * 4 + [0, None])
                node = subprocess.run(["node", "-e", script, str(js), folder, json.dumps(cases)],
                                      capture_output=True, text=True, check=True, timeout=10)
                self.assertEqual(json.loads(node.stdout), python)

            check(["30m"] * 4)
            config.write_text(json.dumps({"default": 120, "models": {"warm": -1, "cold": 0}}))
            config.chmod(0o600)
            check([-1, -1, 0, 120])
            config.write_text(json.dumps({"default": 1800, "models": {"warm": 15}}))
            check([15, 15, "30m", "30m"])
            config.chmod(0o644)
            check(["30m"] * 4)
            config.chmod(0o600)
            for bad in ({"default": True}, {"default": 86401}, {"default": -2},
                        {"default": 1.5}, {"models": {"warm": 0, "WARM:latest": -1}},
                        {"models": []}, {"unknown": 1}):
                config.write_text(json.dumps(bad))
                check(["30m"] * 4)
            config.write_bytes(b"x" * 65537)
            check(["30m"] * 4)
            config.unlink()
            target = directory / "target"
            target.write_text('{"default": 0}')
            target.chmod(0o600)
            config.symlink_to(target)
            check(["30m"] * 4)

    def test_keep_alive_policy_matches_javascript_and_grouping(self):
        policy = json.loads((Path(scheduler.__file__).resolve().parents[1] / "models" / "keep-alive.json").read_text())
        self.assertEqual(scheduler.MODEL_KEEP_ALIVE, policy["default"])
        js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
        cases = [{"model": "warm:latest", "input": "text", **override}
                 for override in ({}, {"keep_alive": 0}, {"keep_alive": -1}, {"keep_alive": "2m"})]
        script = ("const s = require(process.argv[1]); "
                  "console.log(JSON.stringify(JSON.parse(process.argv[2]).map(p => "
                  "[s.inferencePayload('/api/embed', p), s.modelGroupKey('/api/embed', p)])));")
        result = subprocess.run(["node", "-e", script, str(js), json.dumps(cases)],
                                capture_output=True, text=True, check=True, timeout=10)
        expected = [[scheduler.inference_payload("/api/embed", p), scheduler.model_group_key("/api/embed", p)]
                    for p in cases]
        self.assertEqual(json.loads(result.stdout), expected)

    def test_memory_pressure_probe_validates_real_readings(self):
        result = SimpleNamespace(returncode=0, stdout="The system has 51539607552 bytes.\nSystem-wide memory free percentage: 50%\n", stderr="")
        with patch.object(scheduler.subprocess, "run", return_value=result):
            self.assertEqual(scheduler.available_memory_bytes(), 24576 * 1024**2)
            self.assertEqual(scheduler.available_memory_mib(), 24576)
            result.stdout = "System-wide memory free percentage: 50%"
            self.assertIsNone(scheduler.available_memory_mib())
            result.stdout = "The system has 51539607552 bytes.\nSystem-wide memory free percentage: 101%"
            self.assertIsNone(scheduler.available_memory_mib())

    def test_memory_budget_restricts_concurrency_without_preempting_active_work(self):
        self.assertTrue(scheduler.can_admit([], 65536, None))
        self.assertFalse(scheduler.can_admit([8192], 8192, None))
        self.assertFalse(scheduler.can_admit([8192], 8192, 16384))
        self.assertTrue(scheduler.can_admit([8192], 8192, 24576))
        self.assertFalse(scheduler.can_admit([8192] * scheduler.MAX_ACTIVE, 1, 1000000))
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            memory = [65536]
            kwargs = dict(directory=directory, reserve_mib=8192, memory_probe=lambda: memory[0])
            with scheduler.request_slot(**kwargs):
                with scheduler.request_slot(**kwargs):
                    self.assertEqual(sorted(scheduler.active_reservations(directory)), [8192, 8192])
                    memory[0] = 4096
                    with self.assertRaises(TimeoutError):
                        with scheduler.request_slot(**kwargs, wait_timeout=.05):
                            self.fail("Memory pressure admitted an additional request.")
                    self.assertEqual(len(scheduler.active_reservations(directory)), 2)
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot(directory=directory, wait_timeout=.05):
                        self.fail("An exclusive request overlapped an adaptive request.")
                memory[0] = None
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot(**kwargs, wait_timeout=.05):
                        self.fail("Unknown memory admitted an additional request.")
            self.assertEqual(scheduler.active_reservations(directory), [])
            with scheduler.request_slot(**kwargs):
                self.assertEqual(scheduler.active_reservations(directory), [8192])
            # A crashed process leaves unlocked metadata, not a reservation.
            stale = directory / ("active-8192-" + "a" * 32)
            stale.touch(mode=0o600)
            with scheduler.request_slot(**kwargs):
                self.assertFalse(stale.exists())
                self.assertEqual(scheduler.active_reservations(directory), [8192])

    def test_configurable_system_memory_reserve_changes_admission(self):
        self.assertTrue(scheduler.can_admit([8192], 8192, 20480, headroom_mib=4096))
        self.assertFalse(scheduler.can_admit([8192], 8192, 20480, headroom_mib=8192))
        self.assertTrue(scheduler.can_admit([8192], 8192, 24576, headroom_mib=8192))
        self.assertFalse(scheduler.can_admit([8192], 8192, 24576, max_active=1, headroom_mib=8192))
        self.assertFalse(scheduler.can_admit([8192], 8192, 20480, max_active=2, headroom_mib=8192))
        self.assertTrue(scheduler.can_admit([8192], 8192, 24576, max_active=2, headroom_mib=8192))
        self.assertFalse(scheduler.can_admit([8192], 8192, None, headroom_mib=1))
        self.assertTrue(scheduler.can_admit([], 8192, 0, headroom_mib=8192))
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            kwargs = dict(directory=directory, reserve_mib=8192, memory_probe=lambda: 20480)
            with scheduler.request_slot(**kwargs):
                self.reserve.return_value = 8192
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot(**kwargs, wait_timeout=.05):
                        self.fail("Configured headroom was not preserved.")
                self.assertEqual(scheduler.active_reservations(directory), [8192])
                self.reserve.return_value = 4096
                with scheduler.request_slot(**kwargs):
                    self.assertEqual(len(scheduler.active_reservations(directory)), 2)

    def test_active_cancellation_releases_only_its_own_reservation(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            kwargs = dict(directory=directory, reserve_mib=8192, memory_probe=lambda: 1000000)
            with scheduler.request_slot(**kwargs):
                with self.assertRaises(scheduler.ClientCancelled):
                    with scheduler.request_slot(**kwargs):
                        self.assertEqual(len(scheduler.active_reservations(directory)), 2)
                        raise scheduler.ClientCancelled()
                self.assertEqual(scheduler.active_reservations(directory), [8192])
                with scheduler.request_slot(**kwargs):
                    self.assertEqual(len(scheduler.active_reservations(directory)), 2)
            self.assertEqual(scheduler.active_reservations(directory), [])
            finished = [record for record in scheduler.read_inference_diagnostics(directory)
                        if record["event"] == "inference_finished"]
            self.assertEqual(sorted(record["outcome"] for record in finished),
                             ["cancelled", "completed", "completed"])

    def test_interactive_reservation_preserves_capacity_and_memory_limits(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            kwargs = dict(directory=directory, reserve_mib=8192, memory_probe=lambda: 1000000)
            for priority in ("background", "normal", "background"):
                stack.enter_context(scheduler.request_slot(priority, **kwargs))
            self.assertEqual(scheduler.active_reservation_state(directory), ([8192] * 3, 3))
            for priority in ("background", "normal"):
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot(priority, wait_timeout=.05, **kwargs):
                        self.fail("Lower-priority work consumed interactive capacity.")
            with self.assertRaises(TimeoutError):
                with scheduler.request_slot("interactive", wait_timeout=.05,
                                            **{**kwargs, "memory_probe": lambda: 0}):
                    self.fail("Reserved capacity bypassed memory admission.")
            with scheduler.request_slot("interactive", **kwargs):
                self.assertEqual(scheduler.active_reservation_state(directory), ([8192] * 4, 3))
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot("interactive", wait_timeout=.05, **kwargs):
                        self.fail("Interactive work exceeded the total capacity.")
            self.assertEqual(scheduler.active_reservation_state(directory), ([8192] * 3, 3))

        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            kwargs = dict(directory=directory, reserve_mib=8192, memory_probe=lambda: 1000000)
            for _ in range(3):
                stack.enter_context(scheduler.request_slot("interactive", **kwargs))
            # Interactive leases do not count against the lower-priority cap.
            with scheduler.request_slot("normal", **kwargs):
                self.assertEqual(scheduler.active_reservation_state(directory), ([8192] * 4, 1))

    def test_interactive_admission_during_sustained_background_work(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            kwargs = dict(directory=directory, reserve_mib=8192,
                          memory_probe=lambda: 1000000, wait_timeout=5)
            # Keep two background jobs alive for the entire test. Rotate a
            # third job through the remaining lower-priority capacity.
            for _ in range(2):
                stack.enter_context(scheduler.request_slot("background", **kwargs))
            entered = [threading.Event() for _ in range(5)]
            release = [threading.Event() for _ in entered]

            def background(index):
                with scheduler.request_slot("background", **kwargs):
                    entered[index].set()
                    if not release[index].wait(30):
                        raise TimeoutError("Test did not release the background lease.")

            def await_background_ticket():
                deadline = time.monotonic() + 5
                while not list(directory.glob("ticket-1-*")):
                    if time.monotonic() >= deadline:
                        self.fail("Replacement background request did not queue.")
                    time.sleep(.02)

            with ThreadPoolExecutor(max_workers=2) as pool:
                try:
                    current = pool.submit(background, 0)
                    self.assertTrue(entered[0].wait(5))
                    for index in range(1, len(entered)):
                        with self.subTest(round=index):
                            replacement = pool.submit(background, index)
                            await_background_ticket()
                            self.assertFalse(entered[index].is_set())
                            self.assertEqual(scheduler.active_reservation_state(directory),
                                             ([8192] * 3, 3))

                            # A real queued background request must not block
                            # interactive admission or cause preemption.
                            with scheduler.request_slot("interactive", **kwargs):
                                self.assertEqual(scheduler.active_reservation_state(directory),
                                                 ([8192] * 4, 3))
                                self.assertFalse(current.done())
                                self.assertFalse(entered[index].is_set())

                                # The next background request must make
                                # progress while interactive work is active.
                                release[index - 1].set()
                                current.result(5)
                                self.assertTrue(entered[index].wait(5))
                                self.assertEqual(scheduler.active_reservation_state(directory),
                                                 ([8192] * 4, 3))
                            current = replacement
                            self.assertEqual(scheduler.active_reservation_state(directory),
                                             ([8192] * 3, 3))
                    release[-1].set()
                    current.result(5)
                finally:
                    for event in release:
                        event.set()
            self.assertEqual(scheduler.active_reservation_state(directory), ([8192] * 2, 2))
            stack.close()
            self.assertEqual(scheduler.active_reservation_state(directory), ([], 0))
            self.assertFalse(list(directory.glob("ticket-*")))

    def test_benchmark_individual_interactive_latency_under_background_load(self):
        # Measure real scheduler admission and completion latency with a fixed
        # synthetic service time. No installed model or live Ollama is needed.
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(max_workers=1) as pool:
            directory = Path(folder)
            kwargs = dict(directory=directory, reserve_mib=8192,
                          memory_probe=lambda: 1000000, wait_timeout=5)
            samples = []

            def measure(condition, expected_background):
                started = time.monotonic_ns()
                with scheduler.request_slot("interactive", **kwargs):
                    admitted = time.monotonic_ns()
                    self.assertEqual(
                        scheduler.active_reservation_state(directory),
                        ([8192] * (expected_background + 1), expected_background))
                    time.sleep(.01)  # Identical synthetic execution in both conditions.
                finished = time.monotonic_ns()
                samples.append({
                    "condition": condition,
                    "request": sum(sample["condition"] == condition for sample in samples) + 1,
                    "queue_ms": (admitted - started) / 1e6,
                    "completion_ms": (finished - started) / 1e6,
                })

            for _ in range(5):
                measure("idle", 0)

            def queued_background():
                with scheduler.request_slot("background", **kwargs):
                    return True

            with ExitStack() as stack:
                for _ in range(3):
                    stack.enter_context(scheduler.request_slot("background", **kwargs))
                pending = pool.submit(queued_background)
                deadline = time.monotonic() + 3
                while not list(directory.glob("ticket-*")):
                    self.assertFalse(pending.done(), "Background request did not queue")
                    self.assertLess(time.monotonic(), deadline, "No queued background ticket")
                    time.sleep(.01)
                for _ in range(5):
                    measure("background_saturated", 3)
                    self.assertFalse(pending.done(), "Background consumed the reserved slot")
            self.assertTrue(pending.result(5))
            self.assertEqual(scheduler.active_reservations(directory), [])
            self.assertEqual(len(samples), 10)
            for sample in samples:
                self.assertGreaterEqual(sample["queue_ms"], 0)
                self.assertGreaterEqual(sample["completion_ms"], sample["queue_ms"])
                print("interactive-latency-benchmark " + json.dumps(sample, sort_keys=True),
                      flush=True)

    def test_configured_global_limit_and_live_changes(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            setting = directory / scheduler.GLOBAL_LIMIT_FILE

            def configure(value):
                setting.write_text(str(value))
                setting.chmod(0o600)

            self.assertEqual(scheduler.global_active_limit(directory), 4)
            for invalid in ("", "0", "-1", "65", "2.5", "x", "1" * 33):
                configure(invalid)
                self.assertEqual(scheduler.global_active_limit(directory), 1)
            configure(2)
            self.assertEqual(scheduler.global_active_limit(directory), 2)
            kwargs = dict(directory=directory, reserve_mib=8192, memory_probe=lambda: 1000000)
            stack.enter_context(scheduler.request_slot("background", **kwargs))
            with self.assertRaises(TimeoutError):
                with scheduler.request_slot("normal", wait_timeout=.05, **kwargs):
                    self.fail("Configured interactive reserve was consumed.")
            stack.enter_context(scheduler.request_slot("interactive", **kwargs))
            with self.assertRaises(TimeoutError):
                with scheduler.request_slot("interactive", wait_timeout=.05, **kwargs):
                    self.fail("Configured total limit was exceeded.")
            configure(1)
            self.assertEqual(len(scheduler.active_reservations(directory)), 2)
            with self.assertRaises(TimeoutError):
                with scheduler.request_slot("interactive", wait_timeout=.05, **kwargs):
                    self.fail("Lowered limit did not block admission.")
            configure(5)
            for _ in range(3):
                stack.enter_context(scheduler.request_slot("interactive", **kwargs))
            self.assertEqual(len(scheduler.active_reservations(directory)), 5)
            with self.assertRaises(TimeoutError):
                with scheduler.request_slot("interactive", wait_timeout=.05, **kwargs):
                    self.fail("Raised limit was exceeded.")
            stack.close()
            configure(1)
            with scheduler.request_slot("background", **kwargs):
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot("interactive", wait_timeout=.05, **kwargs):
                        self.fail("Single-slot limit was exceeded.")
            with scheduler.request_slot("normal", **kwargs):
                pass
            setting.unlink()
            self.assertEqual(scheduler.global_active_limit(directory), 4)

    def test_configured_global_limit_is_shared_across_processes(self):
        code = (
            "import importlib.util, sys; from pathlib import Path; "
            "spec=importlib.util.spec_from_file_location('scheduler', sys.argv[1]); "
            "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); "
            "lease=module.request_slot(directory=Path(sys.argv[2]), reserve_mib=8192, "
            "memory_probe=lambda: 1000000, wait_timeout=.3); "
            "lease.__enter__(); lease.__exit__(None,None,None)"
        )
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            setting = directory / scheduler.GLOBAL_LIMIT_FILE
            setting.write_text("1")
            setting.chmod(0o600)
            command = [sys.executable, "-c", code, scheduler.__file__, folder]
            with scheduler.request_slot(directory=directory, reserve_mib=8192,
                                        memory_probe=lambda: 1000000):
                result = subprocess.run(command, capture_output=True, text=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Timed out waiting for the shared Ollama request scheduler", result.stderr)
            result = subprocess.run(command, capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_reserved_slot_does_not_promote_aged_background_or_skip_cleanup(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            now = 100 * 10**9
            def ticket(rank, arrival, suffix):
                path = directory / f"ticket-{rank}-{arrival}-{suffix:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                stack.callback(scheduler.os.close, fd)
                self.assertTrue(scheduler.try_lock(fd))
                return path

            aged = ticket(1, now - scheduler.AGING_NS - 1, 1)
            foreground = ticket(0, now - 1, 2)
            stale = directory / f"ticket-2-{now - 10}-{3:032x}"
            stale.touch(mode=0o600)
            with patch.object(scheduler.time, "monotonic_ns", return_value=now):
                self.assertEqual(scheduler.next_ticket(directory, foreground), aged)
                self.assertEqual(scheduler.next_ticket(directory, foreground, interactive_only=True), foreground)
                self.assertFalse(stale.exists())
                foreground.unlink()
                self.assertIsNone(scheduler.next_ticket(directory, aged, interactive_only=True))
                self.assertEqual(scheduler.next_ticket(directory, aged), aged)

    def test_legacy_active_reservations_count_conservatively(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            for index, metadata in enumerate((b"", b"?", b"0", b"2")):
                path = directory / f"active-8192-{index:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                stack.callback(scheduler.os.close, fd)
                self.assertTrue(scheduler.try_lock(fd))
                scheduler.os.write(fd, metadata)
            self.assertEqual(scheduler.active_reservation_state(directory), ([8192] * 4, 3))

    def test_priority_fifo_and_aging_across_workloads(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            # Hold real ticket locks while controlling only the clock, so the
            # queue sees independent live requests with deterministic ages.
            now = 100 * 10**9
            def ticket(rank, arrival, suffix):
                path = directory / f"ticket-{rank}-{arrival}-{suffix:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                stack.callback(scheduler.os.close, fd)
                self.assertTrue(scheduler.try_lock(fd))
                return path

            background = ticket(1, now - 10 * 10**9, 1)
            normal = ticket(2, now - 5 * 10**9, 4)
            later_normal = ticket(2, now - 4 * 10**9, 5)
            foreground = ticket(0, now - 2 * 10**9, 2)
            later_foreground = ticket(0, now - 10**9, 3)
            with patch.object(scheduler.time, "monotonic_ns", return_value=now):
                self.assertEqual(scheduler.next_ticket(directory, background), foreground)
                self.assertEqual(scheduler.next_ticket(directory, later_foreground), foreground)
                # Keep legacy background code 1 below new normal code 2.
                self.assertEqual(scheduler.next_ticket(directory, normal), foreground)
                foreground.unlink()
                self.assertEqual(scheduler.next_ticket(directory, normal), later_foreground)
                later_foreground.unlink()
                self.assertEqual(scheduler.next_ticket(directory, later_normal), normal)
            # Older background work becomes eligible rather than starving
            # under a continuous sequence of newer interactive requests.
            with patch.object(scheduler.time, "monotonic_ns", return_value=now + scheduler.AGING_NS):
                self.assertEqual(scheduler.next_ticket(directory, later_normal), background)
                background.unlink()
                self.assertEqual(scheduler.next_ticket(directory, later_normal), normal)

    def test_group_key_matches_javascript_and_preserves_compatibility(self):
        payload = {"model": "shared:local", "prompt": "first", "options": {
            "num_ctx": 8192, "num_gpu": 1, "temperature": .2, "num_predict": 32}}
        key = scheduler.model_group_key("/api/generate", payload)
        self.assertRegex(key, r"^[0-9a-f]{64}$")
        self.assertEqual(key, scheduler.model_group_key("/api/chat", {
            **payload, "prompt": "different", "options": {
                "num_ctx": 8192, "num_gpu": 1, "temperature": .9, "num_predict": 64}}))
        for changed in (
            {**payload, "model": "other"},
            {**payload, "options": {"num_ctx": 4096, "num_gpu": 1}},
            {**payload, "keep_alive": 0},
            {**payload, "options": {"unknown_runner_option": True}},
        ):
            self.assertNotEqual(key, scheduler.model_group_key("/api/generate", changed))
        self.assertEqual(scheduler.model_group_key("/api/generate", {**payload, "keep_alive": 0}), "")
        self.assertEqual(scheduler.model_group_key("/api/generate", {
            **payload, "options": {"unknown_runner_option": True}}), "")
        self.assertNotEqual(key, scheduler.model_group_key("/api/embed", payload))
        self.assertEqual(scheduler.model_group_key("/api/show", payload), "")
        js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
        result = subprocess.run(["node", "-e",
            "console.log(require(process.argv[1]).modelGroupKey('/api/generate', JSON.parse(process.argv[2])))",
            str(js), json.dumps(payload)], capture_output=True, text=True, check=True, timeout=10)
        self.assertEqual(result.stdout.strip(), key)

    def test_compatible_requests_can_hold_independent_parallel_leases(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            first = scheduler.inference_payload("/api/generate", {
                "model": "shared:local", "prompt": "first", "options": {"num_ctx": 4096}})
            second = scheduler.inference_payload("/api/generate", {
                "model": "shared:local", "prompt": "second", "options": {"num_ctx": 4096}})
            key = scheduler.model_group_key("/api/generate", first)
            self.assertTrue(key)
            self.assertEqual(key, scheduler.model_group_key("/api/generate", second))
            kwargs = dict(directory=directory, reserve_mib=8192, group_key=key,
                          memory_probe=lambda: 65536, wait_timeout=.5)
            with patch.object(scheduler, "backend_parallelism", return_value=4):
                with scheduler.request_slot(**kwargs):
                    with scheduler.request_slot(**kwargs):
                        self.assertEqual(scheduler.active_reservations(directory), [8192, 8192])
                        self.assertEqual(first["prompt"], "first")
                        self.assertEqual(second["prompt"], "second")
                    self.assertEqual(scheduler.active_reservations(directory), [8192])
            self.assertEqual(scheduler.active_reservations(directory), [])

    def test_shared_model_across_repositories_worktrees_and_window_processes(self):
        """Exercise real extension helper leases with a synthetic account and runner."""
        import os
        import select
        import shlex

        js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            root = Path(folder)
            account = root / "account"
            account.mkdir()
            directory = account / "Library/Application Support/Sweetiebot/ollama-scheduler"
            directory.mkdir(parents=True, mode=0o700)
            for name, value in ((scheduler.GLOBAL_LIMIT_FILE, "4"),
                                (scheduler.MODEL_LIMIT_FILE, '{"shared:latest":2}')):
                setting = directory / name
                setting.write_text(value)
                setting.chmod(0o600)

            # Real independent repositories and a linked worktree; no user Git
            # configuration, hooks, installed models, or live Ollama are used.
            env = {"PATH": os.environ["PATH"], "HOME": str(account),
                   "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
            def git(cwd, *args):
                subprocess.run(["git", "-c", "core.hooksPath=" + os.devnull,
                                "-c", "commit.gpgsign=false", "-c", "user.name=Fixture",
                                "-c", "user.email=fixture@example.invalid", *args],
                               cwd=cwd, env=env, check=True, capture_output=True, timeout=15)

            first, second, worktree = (root / name for name in ("repo-a", "repo-b", "linked"))
            for repo in (first, second):
                repo.mkdir()
                git(repo, "init", "-b", "main")
                git(repo, "commit", "--allow-empty", "-m", "fixture")
            git(first, "worktree", "add", "-b", "topic", str(worktree))
            self.assertTrue((worktree / ".git").is_file())

            # Keep production scheduler_directory() and the actual CLI pipe
            # protocol. Substitute only OS account lookup, host capacity, and
            # provider inventory so no machine-specific state can affect CI.
            helper = root / "fixture-helper.py"
            helper.write_text(
                "import functools, importlib.util, pathlib, pwd, sys, types\n"
                "script = pathlib.Path(sys.argv[1])\n"
                "sys.path.insert(0, str(script.parent))\n"
                "spec = importlib.util.spec_from_file_location('scheduler', script)\n"
                "module = importlib.util.module_from_spec(spec)\n"
                "spec.loader.exec_module(module)\n"
                "pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=" + repr(str(account)) + ")\n"
                "module.backend_parallelism = lambda directory: 4\n"
                "module.preferred_priority = lambda priority, source: priority\n"
                "module.system_memory_reserve_mib = lambda: 4096\n"
                "module.request_slot = functools.partial(module.request_slot, "
                "memory_probe=lambda: 1000000, wait_timeout=20)\n"
                "model = dict(name='shared:latest', digest='a'*64, context_length=4096, "
                "size=1024, size_vram=512)\n"
                "module.probe_running_models = lambda: {'models': [model]}\n"
                "module.probe_installed_models = lambda: {'models': [model]}\n"
                "sys.argv = sys.argv[1:]\n"
                "raise SystemExit(module.main())\n"
            )
            launcher = root / "fixture-python"
            launcher.write_text("#!/bin/sh\nexec " + shlex.quote(sys.executable)
                                + " " + shlex.quote(str(helper)) + ' "$@"\n')
            launcher.chmod(0o700)

            code = """
const { withOllamaLease, modelGroupKey, modelIdentity } = require(process.argv[1]);
const prompt = process.argv[2];
const payload = { model: 'shared:latest', prompt, options: { num_ctx: 4096,
  temperature: Number(process.argv[3]) } };
const operation = '/api/generate';
const group = modelGroupKey(operation, payload);
withOllamaLease('interactive', () => new Promise(resolve => {
  console.log(JSON.stringify({ prompt, group, model: modelIdentity(operation, payload) }));
  process.stdin.once('data', () => { process.stdin.pause(); resolve({load_duration: 0}); });
  process.stdin.resume();
}), 8192, 'search', operation, group, payload).catch(error => {
  console.error(error); process.exitCode = 1;
});
"""
            def window(cwd, marker, temperature):
                # Distinct window HOME values must not split the OS-account queue.
                home = root / ("home-" + marker)
                home.mkdir()
                proc = subprocess.Popen(
                    ["node", "-e", code, str(js), marker, str(temperature)],
                    cwd=cwd, env={**env, "HOME": str(home), "SWEETIEBOT_PYTHON": str(launcher)},
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                )
                def cleanup():
                    if proc.poll() is None:
                        proc.kill()
                    proc.communicate(timeout=15)
                stack.callback(cleanup)
                return proc

            def admitted(proc, marker):
                self.assertTrue(select.select([proc.stdout], [], [], 15)[0],
                                "Window never acquired its shared lease")
                line = proc.stdout.readline()
                self.assertTrue(line, "Window exited before admission")
                record = json.loads(line)
                self.assertEqual(record["prompt"], marker)
                return record

            def finish(proc):
                _, stderr = proc.communicate(input="\n", timeout=15)
                self.assertEqual(proc.returncode, 0, stderr)

            def active_models():
                with scheduler.guard(directory):
                    return scheduler.active_model_state(directory)[2]

            a = window(first, "first", 0.1)
            a_record = admitted(a, "first")
            b = window(worktree, "worktree", 0.8)
            b_record = admitted(b, "worktree")
            payload = {"model": "shared:latest", "prompt": "fixture",
                       "options": {"num_ctx": 4096}}
            key = scheduler.model_identity("/api/generate", payload)
            group = scheduler.model_group_key("/api/generate", payload)
            self.assertEqual(a_record["model"], key)
            self.assertEqual(b_record["model"], key)
            self.assertEqual(a_record["group"], group)
            self.assertEqual(b_record["group"], group)
            self.assertEqual(active_models(), {key: 2})

            c = window(second, "second-repo", 0.4)
            deadline = time.monotonic() + 10
            while not list(directory.glob("ticket-*")):
                self.assertLess(time.monotonic(), deadline, "Third window did not queue")
                time.sleep(0.02)
            self.assertFalse(select.select([c.stdout], [], [], 0.1)[0])
            self.assertEqual(active_models(), {key: 2})
            finish(a)
            c_record = admitted(c, "second-repo")
            self.assertEqual(c_record["model"], key)
            self.assertEqual(c_record["group"], group)
            self.assertEqual(active_models(), {key: 2})
            finish(b)
            self.assertEqual(active_models(), {key: 1})
            finish(c)
            self.assertEqual(active_models(), {})
            self.assertFalse(list(directory.glob("ticket-*")))
            snapshot = json.loads((directory / "residency.json").read_text())
            self.assertEqual(len(snapshot["models"]), 1)
            self.assertEqual(snapshot["models"][0]["name"], "shared:latest")
            self.assertEqual(snapshot["models"][0]["digest"], "a" * 64)
            for marker in ("first", "worktree", "second-repo"):
                self.assertFalse((root / ("home-" + marker) / "Library").exists())

    def test_grouping_is_bounded_by_priority_aging_and_admission_count(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            now = 100 * 10**9
            key_a, key_b = "a" * 64, "b" * 64
            def ticket(rank, arrival, suffix, key):
                path = directory / f"ticket-{rank}-{arrival}-{suffix:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                stack.callback(scheduler.os.close, fd)
                self.assertTrue(scheduler.try_lock(fd))
                scheduler.os.write(fd, key.encode("ascii"))
                return path

            oldest = ticket(2, now - 5 * 10**9, 1, key_b)
            same = ticket(2, now - 4 * 10**9, 2, key_a)
            newer = ticket(2, now - 3 * 10**9, 3, key_a)
            with patch.object(scheduler.time, "monotonic_ns", return_value=now):
                self.assertEqual(scheduler.next_ticket(directory, same), oldest)
                scheduler.record_group(directory, key_a, now)
                self.assertEqual(scheduler.next_ticket(directory, oldest), same)
                # A higher priority still wins regardless of model affinity.
                foreground = ticket(0, now - 10**9, 4, key_b)
                self.assertEqual(scheduler.next_ticket(directory, same), foreground)
                foreground.unlink()
                # Unknown/exclusive legacy work cannot be skipped.
                unknown = ticket(2, now - 6 * 10**9, 5, "")
                self.assertEqual(scheduler.next_ticket(directory, same), unknown)
                unknown.unlink()
                scheduler.record_group(directory, key_a, now)
                same.unlink()
                self.assertEqual(scheduler.next_ticket(directory, oldest), newer)
                scheduler.record_group(directory, key_a, now)
                self.assertEqual(scheduler.next_ticket(directory, newer), oldest)
                scheduler.record_group(directory, key_b, now)
                self.assertEqual(scheduler.next_ticket(directory, newer), oldest)
                scheduler.record_group(directory, key_a, now)
            with patch.object(scheduler.time, "monotonic_ns", return_value=now + 26 * 10**9):
                self.assertEqual(scheduler.next_ticket(directory, newer), oldest)

    def test_grouping_requires_observed_backend_parallelism(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            key = "a" * 64
            with scheduler.request_slot(directory=directory, reserve_mib=1, group_key=key):
                self.assertEqual(scheduler.read_group(directory, time.monotonic_ns()), ("", 0))
            with patch.object(scheduler, "backend_parallelism", return_value=1):
                with scheduler.request_slot(directory=directory, reserve_mib=1, group_key=key):
                    self.assertEqual(scheduler.read_group(directory, time.monotonic_ns()), ("", 0))

    def test_group_state_records_only_admission_and_expires(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            key = "a" * 64
            with patch.object(scheduler, "backend_parallelism", return_value=4):
                with scheduler.request_slot(directory=directory, reserve_mib=1, group_key=key):
                    self.assertEqual(scheduler.read_group(directory, time.monotonic_ns()), (key, 1))
                    with self.assertRaises(TimeoutError):
                        with scheduler.request_slot(directory=directory, reserve_mib=1, group_key="b" * 64,
                                                    wait_timeout=.05, memory_probe=lambda: 0):
                            self.fail("Blocked request changed the active group")
                    self.assertEqual(scheduler.read_group(directory, time.monotonic_ns()), (key, 1))
            self.assertEqual(scheduler.read_group(directory, time.monotonic_ns() + scheduler.GROUP_IDLE_NS + 1), ("", 0))
            with scheduler.request_slot(directory=directory):
                self.assertEqual(scheduler.read_group(directory, time.monotonic_ns()), ("", 0))

    def test_invalid_priority_is_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(ValueError, "Unknown Ollama request priority"):
                with scheduler.request_slot("urgent", directory=Path(folder)):
                    self.fail("Unknown priority was admitted")

    def test_resident_hint_requires_matching_local_model_and_context(self):
        payload = {"model": "shared", "prompt": "private", "options": {"num_ctx": 4096, "temperature": 0}}
        key = scheduler.residency_key("/api/generate", payload)
        self.assertEqual(key, ("shared:latest", 4096))
        runner = {"name": "shared:latest", "context_length": 4096}
        self.assertTrue(scheduler.resident_matches({"models": [runner]}, key))
        for invalid in ({"name": "different:latest", "context_length": 4096},
                        {**runner, "context_length": 8192},
                        {**runner, "remote_host": "remote"},
                        {"name": "shared:latest"}):
            self.assertFalse(scheduler.resident_matches({"models": [invalid]}, key))
        self.assertIsNone(scheduler.residency_key("/api/generate", {"model": "shared"}))
        self.assertIsNone(scheduler.residency_key("/api/generate", {**payload, "model": "shared:cloud"}))
        self.assertIsNone(scheduler.residency_key("/api/generate",
                          {**payload, "options": {"num_ctx": 4096, "num_gpu": 0}}))
        self.assertEqual(scheduler.residency_key("/api/embed", {"model": "vectors", "input": ["private"]}),
                         ("vectors:latest", None))

    def test_residency_probe_uses_running_inventory_and_fails_closed(self):
        key = ("shared:latest", 4096)
        with patch.object(scheduler, "probe_running_models") as probe:
            probe.return_value = {"models": [
                {"name": "shared", "context_length": 4096, "digest": "a" * 64}
            ]}
            self.assertTrue(scheduler.probe_residency(key))
            probe.return_value = {"models": [{"name": "shared"}]}
            self.assertFalse(scheduler.probe_residency(key))
            probe.side_effect = OSError("unavailable")
            self.assertFalse(scheduler.probe_residency(key))

    def test_context_size_metadata_matches_javascript(self):
        self.assertEqual(scheduler.context_class(8192), "short")
        self.assertEqual(scheduler.context_class(8193), "long")
        self.assertEqual(scheduler.context_class(0), "")
        js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
        code = (
            "const { contextTokens } = require(process.argv[1]); "
            "console.log([contextTokens('/api/generate', {model:'shared'}), "
            "contextTokens('/api/chat', {model:'shared', options:{num_ctx:16384}}), "
            "contextTokens('/api/tags', {model:'shared'})].join(','));"
        )
        result = subprocess.run(["node", "-e", code, str(js)], capture_output=True,
                                text=True, check=True, timeout=10)
        self.assertEqual(result.stdout.strip(), "4096,16384,0")

    def test_context_queue_fairness_bypasses_blocked_long_work_and_prevents_starvation(self):
        now = 100 * 10**9
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)

            def ticket(rank, arrival, suffix, context, reservation):
                path = directory / f"ticket-{rank}-{arrival}-{suffix:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                stack.callback(scheduler.os.close, fd)
                self.assertTrue(scheduler.try_lock(fd))
                scheduler.os.pwrite(fd, str(context).encode("ascii"), scheduler.TICKET_CONTEXT_OFFSET)
                scheduler.os.pwrite(fd, str(reservation).encode("ascii"), scheduler.TICKET_RESERVATION_OFFSET)
                return path, fd

            long, long_fd = ticket(0, now - 3 * 10**9, 1, 16384, 20000)
            short_a, short_a_fd = ticket(0, now - 2 * 10**9, 2, 4096, 8000)
            short_b, _ = ticket(0, now - 10**9, 3, 4096, 8000)
            model_key = "a" * 64
            scheduler.os.pwrite(long_fd, model_key.encode("ascii"), scheduler.TICKET_MODEL_OFFSET)
            self.assertEqual(scheduler.ticket_model(long_fd), model_key)
            self.assertEqual(scheduler.ticket_context_class(long_fd), "long")
            self.assertEqual(scheduler.ticket_reservation(long_fd), 20000)
            self.assertEqual(scheduler.ticket_context_class(short_a_fd), "short")
            self.assertEqual(scheduler.ticket_reservation(short_a_fd), 8000)
            fits = lambda priority, reservation: reservation is not None and reservation <= 8000
            with patch.object(scheduler.time, "monotonic_ns", return_value=now):
                self.assertEqual(scheduler.next_ticket(directory, long, admissible=fits), short_a)
                scheduler.record_context_admission(directory, short_a, "short")
                self.assertEqual(scheduler.ticket_context_bypasses(long_fd), 1)
                short_a.unlink()
                self.assertEqual(scheduler.next_ticket(directory, long, admissible=fits), short_b)
                scheduler.record_context_admission(directory, short_b, "short")
                self.assertEqual(scheduler.ticket_context_bypasses(long_fd), 2)
                short_b.unlink()
                self.assertEqual(scheduler.next_ticket(directory, long, admissible=fits), long)

        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)

            def ticket(rank, arrival, suffix, context, reservation):
                path = directory / f"ticket-{rank}-{arrival}-{suffix:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                stack.callback(scheduler.os.close, fd)
                self.assertTrue(scheduler.try_lock(fd))
                scheduler.os.pwrite(fd, str(context).encode("ascii"), scheduler.TICKET_CONTEXT_OFFSET)
                scheduler.os.pwrite(fd, str(reservation).encode("ascii"), scheduler.TICKET_RESERVATION_OFFSET)
                return path, fd

            short_a, _ = ticket(0, now - 3 * 10**9, 4, 4096, 8000)
            short_b, _ = ticket(0, now - 2 * 10**9, 5, 4096, 8000)
            long, long_fd = ticket(0, now - 10**9, 6, 16384, 20000)
            with patch.object(scheduler.time, "monotonic_ns", return_value=now):
                self.assertEqual(scheduler.next_ticket(directory, long), short_a)
                scheduler.record_context_admission(directory, short_a, "short")
                self.assertEqual(scheduler.ticket_context_bypasses(long_fd), 1)
                short_a.unlink()
                self.assertEqual(scheduler.next_ticket(directory, long), short_b)
                scheduler.record_context_admission(directory, short_b, "short")
                self.assertEqual(scheduler.ticket_context_bypasses(long_fd), 2)
                short_b.unlink()
                self.assertEqual(scheduler.next_ticket(directory, long), long)

    def test_long_context_admission_waits_for_memory_after_bounded_short_bypasses(self):
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(max_workers=5) as pool:
            directory = Path(folder)
            names = ("active", "long", "short_a", "short_b", "short_c")
            entered = {name: threading.Event() for name in names}
            release = {name: threading.Event() for name in names}

            def hold(name, context, reservation):
                with scheduler.request_slot(directory=directory, reserve_mib=reservation,
                                            context_tokens=context, memory_probe=lambda: 30000,
                                            wait_timeout=5):
                    entered[name].set()
                    if not release[name].wait(5):
                        raise TimeoutError(f"{name} lease was not released")

            def wait_for_tickets(count):
                deadline = time.monotonic() + 5
                while len(list(directory.glob("ticket-0-*"))) < count:
                    if time.monotonic() >= deadline:
                        self.fail("The expected context-class tickets did not queue.")
                    time.sleep(.01)

            try:
                with patch.object(scheduler, "system_memory_reserve_mib", return_value=4096):
                    active = pool.submit(hold, "active", 4096, 8000)
                    self.assertTrue(entered["active"].wait(5))
                    long = pool.submit(hold, "long", 16384, 20000)
                    wait_for_tickets(1)
                    short_a = pool.submit(hold, "short_a", 4096, 8000)
                    self.assertTrue(entered["short_a"].wait(5))
                    short_b = pool.submit(hold, "short_b", 4096, 8000)
                    self.assertTrue(entered["short_b"].wait(5))
                    short_c = pool.submit(hold, "short_c", 4096, 8000)
                    wait_for_tickets(2)
                    self.assertFalse(entered["short_c"].wait(.2))

                    release["short_a"].set()
                    release["short_b"].set()
                    short_a.result(5)
                    short_b.result(5)
                    # Short work would fit now, but the long request has had
                    # its two bypasses and must get the next admission turn.
                    self.assertFalse(entered["short_c"].wait(.2))
                    self.assertFalse(entered["long"].is_set())

                    release["active"].set()
                    active.result(5)
                    self.assertTrue(entered["long"].wait(5))
                    self.assertFalse(entered["short_c"].wait(.2))
                    release["long"].set()
                    long.result(5)
                    self.assertTrue(entered["short_c"].wait(5))
                    release["short_c"].set()
                    short_c.result(5)
            finally:
                for event in release.values():
                    event.set()

    def test_resident_tickets_prefer_same_priority_without_starvation(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            now = 100 * 10**9

            def ticket(rank, age, suffix, warm=False):
                path = directory / f"ticket-{rank}-{now - age * 10**9}-{suffix:032x}"
                fd = scheduler.open_lock(path, exclusive=True)
                scheduler.fcntl.flock(fd, scheduler.fcntl.LOCK_EX)
                stack.callback(scheduler.os.close, fd)
                scheduler.os.write(fd, b"a" * 64)
                if warm:
                    scheduler.write_residency_hint(fd, now)
                    self.assertEqual(path.read_text(), "a" * 64 + " " + str(now))
                return path, fd

            cold, _ = ticket(0, 10, 1)
            warm, warm_fd = ticket(0, 2, 2, True)
            later, _ = ticket(0, 1, 3, True)
            background, _ = ticket(1, 20, 4, True)
            with patch.object(scheduler.time, "monotonic_ns", return_value=now):
                self.assertEqual(scheduler.next_ticket(directory, cold), warm)
                scheduler.write_residency_hint(warm_fd, now - scheduler.RESIDENCY_HINT_NS - 1)
                self.assertEqual(scheduler.next_ticket(directory, cold), later)
            # Once hints expire, restore FIFO. An aged background ticket
            # must also win over later interactive work.
            with patch.object(scheduler.time, "monotonic_ns", return_value=now + 3 * 10**9):
                self.assertEqual(scheduler.next_ticket(directory, warm), cold)
            with patch.object(scheduler.time, "monotonic_ns", return_value=now + 10 * 10**9):
                self.assertEqual(scheduler.next_ticket(directory, later), background)

    def test_detached_commit_work_is_background_and_direct_work_is_interactive(self):
        with patch.dict(scheduler.os.environ, clear=True):
            self.assertEqual(scheduler.workload_priority(), "interactive")
            scheduler.os.environ["SWEETIEBOT_BACKGROUND_JOB"] = "queued-job"
            self.assertEqual(scheduler.workload_priority(), "background")

    def test_queue_uses_one_slot_across_processes_and_recovers_abandoned_tickets(self):
        code = (
            "import importlib.util, sys; from pathlib import Path; "
            "spec=importlib.util.spec_from_file_location('scheduler', sys.argv[1]); "
            "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); "
            "lease=module.request_slot(sys.argv[3], directory=Path(sys.argv[2])); "
            "lease.__enter__(); print('ready', flush=True); sys.stdin.read(1); lease.__exit__(None,None,None)"
        )
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            def child(priority):
                proc = subprocess.Popen([sys.executable, "-c", code, scheduler.__file__, folder, priority],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
                def cleanup():
                    if proc.poll() is None:
                        proc.kill()
                    proc.communicate()
                stack.callback(cleanup)
                return proc
            def await_ticket(rank):
                until = time.monotonic() + 5
                while not list(directory.glob(f"ticket-{rank}-*")):
                    if time.monotonic() >= until:
                        self.fail("The scheduler did not register the queued request.")
                    time.sleep(.02)
            def read_ready(proc):
                import select
                self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
                self.assertEqual(proc.stdout.readline().strip(), "ready")
            with scheduler.request_slot(directory=directory):
                abandoned = child("background")
                await_ticket(1)
                abandoned_ticket, = directory.glob("ticket-1-*")
                abandoned.kill()
                abandoned.wait(timeout=5)
                background = child("background")
                until = time.monotonic() + 5
                while not any(ticket != abandoned_ticket for ticket in directory.glob("ticket-1-*")):
                    if time.monotonic() >= until:
                        self.fail("Background request did not queue.")
                    time.sleep(.02)
                normal = child("normal")
                await_ticket(2)
                interactive = child("interactive")
                await_ticket(0)
                import select
                self.assertFalse(select.select([interactive.stdout, normal.stdout, background.stdout], [], [], .1)[0])
            read_ready(interactive)
            self.assertFalse(select.select([normal.stdout, background.stdout], [], [], .1)[0])
            interactive.kill()
            interactive.wait(timeout=5)
            read_ready(normal)
            self.assertFalse(select.select([background.stdout], [], [], .1)[0])
            normal.stdin.close()
            normal.stdin = None
            normal.wait(timeout=5)
            read_ready(background)
            background.stdin.close()
            background.stdin = None
            background.wait(timeout=5)
            with scheduler.request_slot(directory=directory):
                self.assertFalse(list(directory.glob("ticket-*")))

    def test_queue_reclaims_stale_tickets_and_reserves_interactive_capacity(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)
            stack.enter_context(patch.object(scheduler, "MAX_PENDING", 2))
            stack.enter_context(patch.object(scheduler, "INTERACTIVE_PENDING_RESERVE", 1))
            stale = directory / f"ticket-2-1-{1:032x}"
            stale.touch(mode=0o600)
            background = directory / f"ticket-1-2-{2:032x}"
            fd = scheduler.open_lock(background, exclusive=True)
            stack.callback(scheduler.os.close, fd)
            self.assertTrue(scheduler.try_lock(fd))
            for priority in ("normal", "background"):
                with self.assertRaises(scheduler.QueueFullError):
                    with scheduler.request_slot(priority, directory=directory):
                        self.fail("A lower-priority request consumed reserved queue capacity.")
            self.assertFalse(stale.exists())
            self.assertEqual(list(directory.glob("ticket-*")), [background])
            with scheduler.guard(directory):
                scheduler.check_queue_capacity(directory, "interactive")
            records = scheduler.read_inference_diagnostics(directory)
            self.assertEqual([record["outcome"] for record in records], ["queue_full"] * 2)
            self.assertTrue(all(record["event"] == "inference_finished" for record in records))
            background.unlink()
            with scheduler.request_slot("normal", directory=directory):
                self.assertFalse(list(directory.glob("ticket-*")))

    def test_queue_backpressure_is_atomic_across_processes(self):
        code = (
            "import importlib.util, sys; from pathlib import Path; "
            "spec=importlib.util.spec_from_file_location('scheduler', sys.argv[1]); "
            "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); "
            "directory=Path(sys.argv[2]); module.scheduler_directory=lambda: directory; "
            "module.MAX_PENDING=2; module.INTERACTIVE_PENDING_RESERVE=1; "
            "sys.argv=['scheduler','--lease',sys.argv[3]]; raise SystemExit(module.main())"
        )
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            directory = Path(folder)

            def child(priority):
                proc = subprocess.Popen([sys.executable, "-c", code, scheduler.__file__, folder, priority],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

                def cleanup():
                    if proc.poll() is None:
                        proc.kill()
                    proc.communicate()

                stack.callback(cleanup)
                return proc

            def await_condition(predicate):
                until = time.monotonic() + 5
                while not predicate():
                    if time.monotonic() >= until:
                        self.fail("Expected queue state did not materialize.")
                    time.sleep(.02)

            with scheduler.request_slot(directory=directory):
                contenders = [child("background"), child("background")]
                await_condition(lambda: any(proc.poll() is not None for proc in contenders))
                rejected = [proc for proc in contenders if proc.poll() is not None]
                self.assertEqual(len(rejected), 1)
                self.assertEqual(rejected[0].returncode, scheduler.QUEUE_FULL_EXIT)
                self.assertEqual(len(list(directory.glob("ticket-1-*"))), 1)
                queued = next(proc for proc in contenders if proc.poll() is None)
                interactive = child("interactive")
                await_condition(lambda: len(list(directory.glob("ticket-0-*"))) == 1)
                overflow = child("interactive")
                self.assertEqual(overflow.wait(timeout=5), scheduler.QUEUE_FULL_EXIT)
                self.assertEqual(len(list(directory.glob("ticket-*"))), 2)
                # Cancellation returns queue capacity without disrupting the other request.
                queued.stdin.close()
                queued.stdin = None
                queued.wait(timeout=5)
                self.assertEqual(len(list(directory.glob("ticket-*"))), 1)
                retry = child("normal")
                await_condition(lambda: len(list(directory.glob("ticket-2-*"))) == 1)
                self.assertIsNone(interactive.poll())
                self.assertIsNone(retry.poll())
            import select
            for proc in (interactive, retry):
                self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
                self.assertEqual(proc.stdout.readline(), b"ready\n")
                proc.stdin.write(b"1")
                proc.stdin.flush()
                self.assertEqual(proc.wait(timeout=5), 0)
            self.assertFalse(list(directory.glob("ticket-*")))

    def test_javascript_propagates_queue_full_without_running_task(self):
        with tempfile.TemporaryDirectory() as folder:
            helper = Path(folder) / "queue-full"
            helper.write_text("#!/bin/sh\nexit 75\n")
            helper.chmod(0o700)
            js = Path(__file__).resolve().parents[2] / "extension/search/ollama-scheduler.js"
            code = (
                "const assert = require('node:assert/strict'); "
                "const { withOllamaLease } = require(process.argv[1]); "
                "let ran = false; "
                "assert.rejects(withOllamaLease('interactive', () => { ran = true; }), "
                "{ code: 'OLLAMA_QUEUE_FULL', message: /queue is full/ })"
                ".then(() => assert.equal(ran, false)).catch(error => { "
                "console.error(error); process.exitCode = 1; });"
            )
            subprocess.run(["node", "-e", code, str(js)], check=True, timeout=10,
                           env={**scheduler.os.environ, "SWEETIEBOT_PYTHON": str(helper)})

    def test_queue_timeout_cancels_and_releases_metadata(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            with scheduler.request_slot(directory=directory):
                with self.assertRaises(TimeoutError):
                    with scheduler.request_slot(directory=directory, wait_timeout=.05):
                        self.fail("Concurrent request bypassed the scheduler.")
                self.assertFalse(list(directory.glob("ticket-*")))
            with scheduler.request_slot(directory=directory):
                pass


    def test_swap_activity_uses_real_swap_counters_and_page_sizes(self):
        mac = ("Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
               "Pageouts: 999.\nSwapins: 2.\nSwapouts: 3.\n")
        self.assertEqual(scheduler.parse_swap_activity(mac),
                         {"swap_in_bytes": 32768, "swap_out_bytes": 49152})
        linux = "pgpgout 900\npswpin 4\npswpout 5\n"
        self.assertEqual(scheduler.parse_swap_activity(linux, page_size=4096),
                         {"swap_in_bytes": 16384, "swap_out_bytes": 20480})
        for invalid in ("pswpin 0\n", "pswpin -1\npswpout 2\n",
                        "pswpin 1\npswpout 2\npswpout 3\n",
                        "pswpin 99999999999999999\npswpout 0\n"):
            self.assertIsNone(scheduler.parse_swap_activity(invalid, page_size=4096))
        self.assertIsNone(scheduler.parse_swap_activity(mac.replace("Swapouts:", "Pageouts:")))

    def test_swap_probe_failure_is_unknown(self):
        with patch.object(scheduler.sys, "platform", "darwin"), \
                patch.object(scheduler.subprocess, "run", side_effect=OSError("unavailable")):
            self.assertIsNone(scheduler.probe_swap_activity())
        with patch.object(scheduler.sys, "platform", "unsupported"):
            self.assertIsNone(scheduler.probe_swap_activity())

    def test_memory_observation_distinguishes_unknown_zero_and_reported_vram(self):
        swap = {"swap_in_bytes": 0, "swap_out_bytes": 4096}
        with patch.object(scheduler, "probe_swap_activity", return_value=swap):
            self.assertEqual(scheduler.observed_memory([{"size": 100, "size_vram": 75},
                                                        {"size": 200, "size_vram": 125}]),
                             {**swap, "ollama_model_bytes": 300, "ollama_vram_bytes": 200})
            self.assertEqual(scheduler.observed_memory([]),
                             {**swap, "ollama_model_bytes": 0, "ollama_vram_bytes": 0})
            self.assertEqual(scheduler.observed_memory(None),
                             {**swap, "ollama_model_bytes": None, "ollama_vram_bytes": None})
            self.assertEqual(scheduler.observed_memory([{"size": 100}]),
                             {**swap, "ollama_model_bytes": 100, "ollama_vram_bytes": None})
        with patch.object(scheduler, "probe_swap_activity", return_value=None):
            self.assertIsNone(scheduler.observed_memory([])["swap_in_bytes"])

    def test_reconciled_memory_uses_per_runner_max_and_digest_identity(self):
        first = {"name": "retagged", "digest": "a" * 64, "size": 80, "size_vram": 70}
        second = {"name": "other", "digest": "b" * 64, "size": 300}
        tags = {"models": [
            {"name": "original", "digest": "a" * 64, "size": 100},
            {"name": "retagged", "digest": "c" * 64, "size": 900},
            {"name": "other", "digest": "b" * 64, "size": 200},
        ]}
        with tempfile.TemporaryDirectory() as folder:
            def refresh(models, installed):
                return scheduler.refresh_ollama_residency(
                    Path(folder), probe=lambda: {"models": models},
                    installed_probe=installed)["memory"]
            both = refresh([first, second], lambda: tags)
            self.assertEqual(both["ollama_weight_estimate_bytes"], 300)
            self.assertEqual(both["ollama_model_bytes"], 380)
            self.assertEqual(both["ollama_reconciled_bytes"], 400)
            self.assertEqual(refresh([{"name": "original", "digest": "a" * 64}],
                                     lambda: tags)["ollama_reconciled_bytes"], 100)
            def unavailable():
                raise TimeoutError()
            observed = refresh([first, second], unavailable)
            self.assertIsNone(observed["ollama_weight_estimate_bytes"])
            self.assertEqual(observed["ollama_reconciled_bytes"], 380)
            self.assertIsNone(refresh([{"name": "unknown", "digest": "d" * 64}],
                                      lambda: tags)["ollama_reconciled_bytes"])
            self.assertEqual(refresh([], unavailable)["ollama_reconciled_bytes"], 0)

    def test_memory_metrics_follow_actual_ollama_work_and_are_persisted(self):
        model = {"name": "local", "digest": "a" * 64, "size": 100, "size_vram": 80}
        remote = {**model, "name": "remote", "remote_host": "external"}
        samples = [{"swap_in_bytes": 0, "swap_out_bytes": 0},
                   {"swap_in_bytes": 4096, "swap_out_bytes": 8192}]
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(scheduler, "probe_running_models",
                             return_value={"models": [model, remote]}) as inventory, \
                patch.object(scheduler, "probe_installed_models",
                             return_value={"models": [{**model, "size": 90}]}), \
                patch.object(scheduler, "probe_swap_activity", side_effect=samples):
            directory = Path(folder)
            with scheduler.request_slot(directory=directory, source="search", operation="/api/chat"):
                pass
            inventory.assert_called_once()
            snapshot = json.loads((directory / "residency.json").read_text())
            self.assertEqual(snapshot["memory"], {**samples[1], "ollama_model_bytes": 100,
                                                  "ollama_vram_bytes": 80,
                                                  "ollama_weight_estimate_bytes": 90,
                                                  "ollama_reconciled_bytes": 100})
            records = scheduler.read_inference_diagnostics(directory)
            admitted = next(r for r in records if r["event"] == "inference_admitted")
            finished = next(r for r in records if r["event"] == "inference_finished")
            self.assertEqual(admitted["swap_out_bytes"], 0)
            self.assertEqual(finished["swap_out_bytes"], 8192)
            self.assertEqual(finished["ollama_model_bytes"], 100)
            self.assertEqual(finished["ollama_vram_bytes"], 80)
            self.assertEqual(finished["ollama_weight_estimate_bytes"], 90)
            self.assertEqual(finished["ollama_reconciled_bytes"], 100)


class SchedulingPolicyDocumentationTests(unittest.TestCase):
    def test_priority_and_pending_queue_policy_is_documented(self):
        root = Path(__file__).resolve().parents[2]
        document = (root / "docs/inference/inventory.md").read_text(encoding="utf-8")
        heading = "### Scheduling priorities and queue capacity"
        self.assertIn(heading, document)
        section = document.split(heading, 1)[1].split("\n### ", 1)[0]
        normalized = " ".join(section.split()).lower()
        required = (
            "interactive, normal, then background",
            "caller determines the default class",
            "account-wide per-feature preferences",
            "at least 30 seconds",
            "highest effective queue rank",
            "original class",
            "64 pending tickets",
            "eight slots reserved for interactive",
            "56 pending slots",
            "retryable queue-full result",
            "cancellation, timeout, and abandoned-ticket cleanup",
            "settings-reference.md#inference-priority-preferences",
            "../readme.md#troubleshooting",
        )
        for phrase in required:
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, normalized)
        self.assertTrue((root / "docs/settings-reference.md").is_file())
        self.assertTrue((root / "README.md").is_file())

    def test_interactive_reservation_documentation_matches_scheduler(self):
        root = Path(__file__).resolve().parents[2]
        document = (root / "docs/inference/inventory.md").read_text(encoding="utf-8")
        heading = "### Interactive admission reserve"
        self.assertIn(heading, document)
        section = document.split(heading, 1)[1].split("\n### ", 1)[0]
        normalized = " ".join(section.split()).lower()
        self.assertIn(f"defaults to {scheduler.MAX_ACTIVE}", normalized)
        self.assertIn(f"from 1 through {scheduler.MAX_CONFIGURED_ACTIVE}", normalized)
        self.assertIn("when the ceiling exceeds one", normalized)
        self.assertIn("max(1, ceiling - 1)", normalized)
        self.assertIn("at a ceiling of one", normalized)
        self.assertEqual(scheduler.INTERACTIVE_RESERVED_SLOTS, 1)
        self.assertEqual(scheduler.noninteractive_limit(1), 1)
        self.assertEqual(scheduler.noninteractive_limit(scheduler.MAX_ACTIVE),
                         scheduler.MAX_ACTIVE - 1)
        self.assertEqual(scheduler.noninteractive_limit(scheduler.MAX_CONFIGURED_ACTIVE),
                         scheduler.MAX_CONFIGURED_ACTIVE - 1)

if __name__ == "__main__":
    unittest.main()
