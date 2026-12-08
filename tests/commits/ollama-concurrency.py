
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
import tempfile
import plistlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import ollama_concurrency as worker


class WorkerTests(unittest.TestCase):
    def agent(self, home, **changes):
        agent = home / "Library/LaunchAgents" / (worker.LABEL + ".plist")
        agent.parent.mkdir(parents=True)
        definition = {
            "Label": worker.LABEL,
            "ProgramArguments": ["/opt/homebrew/bin/ollama", "serve"],
            "EnvironmentVariables": {
                "OLLAMA_HOST": "127.0.0.1:11435",
                "OLLAMA_MODELS": str(home / ".ollama/models"),
            },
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
        with tempfile.TemporaryDirectory() as folder, patch.object(worker.sys, "platform", "darwin"), \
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

    def test_recovery_never_recreates_retired_worker(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(worker.sys, "platform", "darwin"), \
                patch.object(worker, "ready", return_value=False), \
                patch.object(worker.subprocess, "Popen") as spawn:
            with self.assertRaisesRegex(worker.OllamaUnavailable, "retired"):
                worker.recover(worker.LEGACY_URL, 2, Path(folder))
            spawn.assert_not_called()

    def test_recovery_starts_the_cli_on_the_configured_port(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(worker.sys, 'platform', 'linux'), \
                    patch.object(worker.shutil, 'which', return_value='/bin/echo'), \
                    patch.object(worker, 'ready', side_effect=[False, True]), \
                    patch.object(worker.subprocess, 'Popen') as spawn:
                worker.recover('http://127.0.0.1:35434', 2, Path(folder))
            self.assertEqual(spawn.call_args.args[0], ['/bin/echo', 'serve'])
            self.assertEqual(spawn.call_args.kwargs['env']['OLLAMA_HOST'], '127.0.0.1:35434')

    def test_recovery_reports_missing_ollama(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(worker.sys, 'platform', 'linux'), \
                    patch.object(worker.shutil, 'which', return_value=None), \
                    patch.object(worker, 'ready', return_value=False), \
                    self.assertRaisesRegex(worker.OllamaUnavailable, 'Install Ollama'):
                worker.recover(worker.URL, 2, Path(folder))


if __name__ == "__main__":
    unittest.main()
