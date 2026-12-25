
import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parent.parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

from contextlib import ExitStack
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import call, patch

import install
import repair
import toolkit_settings
import workspace_search
from tests.installation.install import GIT_MODEL_FIXTURE, workbench_fixture


class RepairTests(unittest.TestCase):
    def setUp(self):
        # These fixtures exercise the macOS exec and application bundle layout.
        platform = patch.object(repair, "WINDOWS", False)
        platform.start()
        self.addCleanup(platform.stop)
        self.real_restore_core = repair.restore_core
        core = patch.object(repair, 'restore_core')
        self.restore_core = core.start()
        self.addCleanup(core.stop)
        jobs = patch.object(install, 'resume_stalled_background_jobs', return_value=False)
        jobs.start()
        self.addCleanup(jobs.stop)

    def test_windows_install_holds_lock_until_child_finishes(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(repair, "WINDOWS", True), \
                patch.object(repair, "sweetiebot_data", return_value=Path(directory)), \
                patch.object(repair, "prepare_update", return_value=None), \
                patch.object(repair.subprocess, "call", return_value=0) as child:
            self.assertEqual(repair.repair(["--app", "C:/VS Code"]), 0)
            self.assertEqual(child.call_args.args[0][-3:], ["--repair", "--app", "C:/VS Code"])

    def test_local_core_repair_precedes_remote_check(self):
        events = []
        self.restore_core.side_effect = lambda args: events.append(('core', args))
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', side_effect=lambda _cache: events.append(('remote', None))), \
                patch.object(repair.os, 'execv'):
            repair.repair(['--app', '/Custom/Code.app'])
        self.assertEqual(events, [('core', ['--app', '/Custom/Code.app']), ('remote', None)])

    def test_core_preflight_does_not_pass_optional_extension_flags(self):
        with patch.object(repair.subprocess, 'run') as run:
            self.real_restore_core(['--app', '/Custom/Code.app', '--codex-extension', '/optional'])
        self.assertEqual(run.call_args.args[0][-3:], ['--core-only', '--app', '/Custom/Code.app'])

    def test_check_never_runs_mutating_core_preflight(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', return_value=None), patch.object(repair.os, 'execv'):
            repair.repair(['--check'])
        self.restore_core.assert_not_called()

    def test_scoped_repairs_do_not_expand_to_browser_or_workbench(self):
        for flag in ('--codex-only', '--workbench-only', '--core-only', '--ui-only', '--uninstall'):
            with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                    patch.object(repair, 'prepare_update', return_value=None), patch.object(repair.os, 'execv'):
                repair.repair([flag])
        self.restore_core.assert_not_called()

    def test_repair_restores_workbench_and_stale_runtime_tools(self):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root = Path(directory)
            stack.enter_context(patch.object(Path, 'home', return_value=root))
            js, css = root / 'workbench.js', root / 'workbench.css'
            js.write_text(workbench_fixture())
            css.write_text('base')
            # Test the native Git patch against a temporary application bundle
            # rather than relying on a macOS VS Code installation in CI.
            app = root / 'Code.app'
            git_extension = install.app_resources(app) / 'extensions/git/dist/main.js'
            git_extension.parent.mkdir(parents=True)
            git_extension.write_text(
                'class Repository{async commit(e,t=Object.create(null)){'
                'let r=[...this.indexGroup.resourceStates.map(o=>o.resourceUri.fsPath)];'
                'let x=api.workspace.getConfiguration("git",api.Uri.file(this.root));'
                'return "native"}'
                'async updateWhenIdleAndWait(){await this.whenIdleAndFocused(),'
                'await this.status(),await pause(5e3)}}'
                'decorate([debounce(1e3)],Repository.prototype,'
                '"eventuallyUpdateWhenIdleAndWait",1)'
                '\nfunction command(e,a){return telemetry.sendTelemetryEvent("git.command",{command:e}),a.catch(c=>{let l={modal:!0};throw c})}'
                + GIT_MODEL_FIXTURE
            )
            stack.enter_context(patch('sys.argv', ['install.py', '--repair', '--app', str(app)]))
            stack.enter_context(patch.object(install, 'application_paths', side_effect=lambda _app: ('test', [js, css])))
            stack.enter_context(patch.object(install, "registered_codex_extension", return_value=None))
            stack.enter_context(patch.object(install, "migrate_legacy_git_settings"))
            stack.enter_context(patch.object(install, 'load_settings', return_value=dict(toolkit_settings.DEFAULT_SETTINGS)))
            stack.enter_context(patch.object(install.github_pr, 'patch_files', return_value=[]))
            stack.enter_context(patch.object(install.browser_pr, 'patch_files', return_value=[]))
            stack.enter_context(patch.object(install.codex_colors, 'stylesheet_path', return_value=None))
            stack.enter_context(patch.object(install.codex_label, 'patch_file', return_value=None))
            stack.enter_context(patch.object(install, 'codex_bundle_paths', return_value=[]))
            for module in (install.codex_context, install.codex_usage, install.codex_composer):
                stack.enter_context(patch.object(module, 'patch_files', return_value=[]))
            stack.enter_context(patch.object(install.codex_keep_awake, 'patch_file', return_value=None))
            stack.enter_context(patch.object(install.codex_startup, 'patch_file', return_value=None))
            stack.enter_context(patch.object(install, 'persist_message_bar_layout'))
            stack.enter_context(patch.object(install, 'invalidate_extension_cache'))
            extensions = root / 'extensions'
            stack.enter_context(patch.object(workspace_search, 'default_extensions_dir', return_value=extensions))
            extension = stack.enter_context(patch.object(workspace_search, 'sync_extension', wraps=workspace_search.sync_extension))
            stack.enter_context(patch.object(workspace_search, 'remove_legacy_extensions', return_value=False))
            wrapper_path = root / 'bin/scm-toolkit-git'
            stack.enter_context(patch.object(install, 'ai_wrapper_path', return_value=wrapper_path))
            stack.enter_context(patch.object(install, 'legacy_ai_wrapper_path', return_value=root / 'bin/git-auto-title'))
            wrapper = stack.enter_context(patch.object(install, 'sync_ai_wrapper', wraps=install.sync_ai_wrapper))
            picker_path = root / 'bin/scm-toolkit-models'
            stack.enter_context(patch.object(install, 'ai_model_picker_path', return_value=picker_path))
            picker = stack.enter_context(patch.object(install, 'sync_model_picker', wraps=install.sync_model_picker))
            install.main()
            self.assertIn(install.START, js.read_text())
            self.assertIn(install.START, css.read_text())
            self.assertIn(install.BACKGROUND_GIT_START, git_extension.read_text())
            self.assertIn('/* sweetiebot-git-offline:start */', git_extension.read_text())
            self.assertIn('/* sweetiebot-repository-limit:start */', git_extension.read_text())
            destination = workspace_search.extension_destination(extensions)
            helper = wrapper_path.with_name(wrapper_path.name + '-spellcheck.py')
            notice = destination / 'commits' / 'spellcheck' / 'post-commit-notice.js'
            # A later startup must repair these even when the app patch is current.
            helper.write_text('stale helper')
            notice.write_text('stale notice')
            with patch.object(install, 'write_pair') as write:
                install.main()
                write.assert_not_called()
            self.assertEqual(helper.read_bytes(), (install.HERE / 'commits' / 'post-spellcheck.py').read_bytes())
            self.assertEqual(notice.read_bytes(), (workspace_search.SOURCE / 'commits' / 'spellcheck' / notice.name).read_bytes())
            self.assertFalse(install.sync_ai_wrapper(check=True, destination=wrapper_path))
            self.assertFalse(workspace_search.sync_extension(check=True, settings=dict(toolkit_settings.DEFAULT_SETTINGS)))
            picker.assert_not_called()
            picker_path.write_text('stale installed picker')
            install.main()
            self.assertEqual(picker_path.read_bytes(), (install.HERE / 'models' / 'picker.py').read_bytes())
            if os.name != "nt":
                self.assertTrue(picker_path.stat().st_mode & 0o111)

    def test_bundled_repair_has_workbench_assets(self):
        sources = workspace_search.source_files()
        for name in ('picker.js', 'picker.css', 'hide-progress.css', 'outlined-buttons.css', 'file-icon-color.css'):
            self.assertIn(Path('codex-customizations/assets/workbench') / name, sources)
        self.assertIn(Path('codex-customizations/scripts/repair.py'), sources)
        self.assertIn(Path('codex-customizations/scripts/update.py'), sources)
        for name in ('github/pr-refresh.js', 'github/pr-actions.js', 'package.json'):
            self.assertIn(Path('codex-customizations/extension') / name, sources)

    def test_remote_update_check_is_shared_between_windows(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', return_value=None) as prepare, \
                patch.object(repair.os, 'execv') as execute:
            repair.repair(['--app', '/Custom/Code.app'])
            repair.repair(['--app', '/Custom/Code.app'])
            cache = Path(directory) / 'Library/Caches/dev.ponyfactor.sweetiebot'
            prepare.assert_called_once_with(cache)
            self.assertEqual(execute.call_count, 2, 'each window can still repair local files')
            self.assertTrue((cache / 'last-remote-check').is_file())

            # Once the shared hourly check expires, any window may fetch again.
            os.utime(cache / 'last-remote-check', (0, 0))
            repair.repair(['--app', '/Custom/Code.app'])
            self.assertEqual(prepare.call_count, 2)

    def test_failed_remote_check_uses_shared_short_backoff(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', side_effect=OSError('offline')) as prepare, \
                patch.object(repair.os, 'execv') as execute:
            repair.repair([])
            repair.repair([])
            cache = Path(directory) / 'Library/Caches/dev.ponyfactor.sweetiebot'
            self.assertEqual(prepare.call_count, 1)
            self.assertEqual(execute.call_count, 2, 'offline repairs still run in every window')
            self.assertFalse((cache / 'last-remote-check').exists())
            os.utime(cache / 'last-remote-failure', (0, 0))
            repair.repair([])
            self.assertEqual(prepare.call_count, 2, 'failed update checks must retry after backoff')

    def test_busy_lock_skips_repair(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair.fcntl, 'flock', side_effect=BlockingIOError), patch.object(repair.os, 'execv') as execute:
            self.assertEqual(repair.repair([]), repair.RETRY_LATER)
            execute.assert_not_called()

    def test_exec_keeps_lock_and_passes_custom_app_path(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair.os, 'set_inheritable') as inherit, patch.object(repair.os, 'execv') as execute:
            with patch.object(repair, 'prepare_update', return_value=None):
                repair.repair(['--app', '/Custom/Code.app'])
            inherit.assert_called_once()
            self.assertTrue(inherit.call_args.args[1])
            self.assertEqual(execute.call_args.args[1][-3:], ['--repair', '--app', '/Custom/Code.app'])

    def test_update_installs_companion_and_records_only_success(self):
        for code in (0, 1):
            with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                    patch.object(repair, 'prepare_update', side_effect=[(Path('/candidate/scripts/install.py'), 'abc'), None]), \
                    patch.object(repair.subprocess, 'run') as run, patch.object(repair.os, 'execv') as execute:
                run.return_value.returncode = code
                self.assertEqual(repair.repair(['--app', '/Custom/Code.app']), code)
                self.assertNotIn('--repair', run.call_args.args[0])
                marker = Path(directory) / 'Library/Caches/dev.ponyfactor.sweetiebot/installed-revision'
                self.assertEqual(marker.exists(), code == 0)
                execute.assert_not_called()

    def test_manual_install_fetches_even_when_revision_is_already_installed(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', side_effect=[
                    (Path('/candidate/scripts/install.py'), 'abc'), None]) as prepare, \
                patch.object(repair.subprocess, 'run') as run:
            run.return_value.returncode = 0
            self.assertEqual(repair.repair([], install=True), 0)
            self.assertTrue(prepare.call_args_list[0].kwargs['force'])
            self.assertNotIn('--repair', run.call_args.args[0])

    def test_manual_offline_install_refreshes_the_companion(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', side_effect=OSError), \
                patch.object(repair.os, 'execv') as execute:
            repair.repair(['--app', '/Custom/Code.app'], install=True)
            self.assertNotIn('--repair', execute.call_args.args[1])
            self.assertEqual(execute.call_args.args[1][-2:], ['--app', '/Custom/Code.app'])

    def test_settings_rebuild_reports_update_failure_without_running_the_bundled_installer(self):
        for error in (OSError('offline'), repair.ReleaseRejected('Installer preflight failed')):
            with self.subTest(error=error), tempfile.TemporaryDirectory() as directory, \
                    patch.object(Path, 'home', return_value=Path(directory)), \
                    patch.object(repair, 'prepare_update', side_effect=error) as prepare, \
                    patch.object(repair.subprocess, 'run') as run, patch.object(repair.os, 'execv') as execute:
                cache = Path(directory) / 'Library/Caches/dev.ponyfactor.sweetiebot'
                self.assertEqual(repair.repair([], rebuild=True), 1)
                prepare.assert_called_once_with(cache, force=True, require_release=True)
                self.assertTrue((cache / 'last-remote-failure').is_file())
                self.assertFalse((cache / 'last-remote-check').exists())
                run.assert_not_called()
                execute.assert_not_called()

    def test_settings_rebuild_installs_the_published_package(self):
        installer = Path('/candidate/scripts/install.py')
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', side_effect=[(installer, 'abc'), None]) as prepare, \
                patch.object(repair.subprocess, 'run') as run, patch.object(repair.os, 'execv') as execute:
            cache = Path(directory) / 'Library/Caches/dev.ponyfactor.sweetiebot'
            run.return_value.returncode = 0
            self.assertEqual(repair.repair([], rebuild=True), 0)
            self.assertEqual(prepare.call_args_list, [
                call(cache, force=True, require_release=True),
                call(cache, require_release=True),
            ])
            run.assert_called_once_with([repair.sys.executable, str(installer)])
            self.assertEqual((cache / 'installed-revision').read_text(), 'abc\n')
            execute.assert_not_called()

    def test_manifest_cache_is_cleared_without_touching_other_cache_files(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)):
            root = Path(directory)
            app = root / 'Code.app'
            product = install.app_resources(app) / 'product.json'
            product.parent.mkdir(parents=True)
            product.write_text('{"nameShort":"Code"}')
            cache = root / 'Library/Application Support/Code/CachedExtensions'
            cache.mkdir(parents=True)
            (cache / 'user').write_text('old manifest scan')
            (cache / 'builtin').write_text('preserved')
            with patch.object(install, 'user_data', return_value=cache.parent.parent):
                install.invalidate_extension_cache(app)
            self.assertFalse((cache / 'user').exists())
            self.assertTrue((cache / 'builtin').exists())
            if os.name == 'nt':
                return
            (cache / 'user').symlink_to(cache / 'builtin')
            install.invalidate_extension_cache(app)
            self.assertTrue((cache / 'user').is_symlink())

    def test_newer_tip_is_installed_before_returning(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', side_effect=[
                    (Path('/candidate/scripts/install.py'), 'abc'),
                    (Path('/candidate/scripts/install.py'), 'latest'), None]), \
                patch.object(repair.subprocess, 'run') as run:
            run.return_value.returncode = 0
            self.assertEqual(repair.repair([]), 0)
            self.assertEqual(run.call_count, 2)
            marker = Path(directory) / 'Library/Caches/dev.ponyfactor.sweetiebot/installed-revision'
            self.assertEqual(marker.read_text(), 'latest\n')

    def test_offline_update_still_repairs(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, 'home', return_value=Path(directory)), \
                patch.object(repair, 'prepare_update', side_effect=OSError), patch.object(repair.os, 'execv') as execute:
            repair.repair([])
            execute.assert_called_once()
