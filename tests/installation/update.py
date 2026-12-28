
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

import io
import os
import sys
import json
import subprocess
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import update
import wrapper_dependencies


def archive(entries):
    if 'scripts/install.py' in entries:
        entries = {'scripts/platform-paths.py': 'platform helper', **entries}
        if 'scripts/workspace-search.py' not in entries:
            entries.setdefault('scripts/search/workspace.py', 'install_extension(in_place=True)')
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w') as files:
        for name, contents in entries.items():
            info = tarfile.TarInfo(name)
            data = contents.encode()
            info.size = len(data)
            files.addfile(info, io.BytesIO(data))
        link = tarfile.TarInfo('scripts/link.py')
        link.type, link.linkname = tarfile.SYMTYPE, '/outside'
        files.addfile(link)
    return output.getvalue()


class UpdateTests(unittest.TestCase):
    def setUp(self):
        # Archive fixtures below describe packaging, not executable installers.
        self.import_check = patch.object(update, 'installer_imports', return_value=True)
        self.real_import_check = update.installer_imports
        self.import_check.start()
        self.addCleanup(self.import_check.stop)

    def test_locked_cache_fetch_recovers_without_touching_existing_lock(self):
        for lock_name in ('shallow.lock', 'FETCH_HEAD.lock'):
            with self.subTest(lock=lock_name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                repository = root / 'upstream.git'
                repository.mkdir()
                lock = repository / lock_name
                lock.write_bytes(b'owned by another fetch')
                payload = {'scripts/install.py': 'installer', 'scripts/update.py': 'updater',
                           'scripts/repair.py': 'repair --core-only'}
                calls = []

                def run_git(target, *args):
                    calls.append((target, args))
                    if args[0] == 'fetch' and target == repository:
                        raise subprocess.CalledProcessError(128, 'git', stderr=(
                            f"fatal: Unable to create '{lock}': File exists.\n".encode()))
                    if args[0] == 'show':
                        return b'abc\n1700000000\n'
                    if args[0] == 'archive':
                        return archive(payload)
                    return b''

                with patch.object(update, 'git', side_effect=run_git):
                    installer, revision = update.prepare_update(root, force=True)
                self.assertEqual(revision, 'abc')
                self.assertEqual(installer.read_text(), 'installer')
                self.assertEqual(json.loads((root / 'candidate/scripts/build-revision.json').read_text()),
                                 {'commit': 'abc', 'committed_at': 1700000000})
                self.assertEqual(lock.read_bytes(), b'owned by another fetch')
                recovery = next(target for target, args in calls if args[0] == 'init')
                self.assertNotEqual(recovery, repository)
                self.assertFalse(recovery.exists(), 'temporary recovery cache must be cleaned up')
                self.assertEqual([target for target, args in calls if args[0] == 'fetch'],
                                 [repository, recovery])

    def test_fetch_errors_do_not_retry_indefinitely_or_hide_other_failures(self):
        for detail, attempts in ((b'fatal: network unavailable', 1),
                                 (b"fatal: Unable to create '/cache/shallow.lock': File exists.", 2)):
            with self.subTest(detail=detail), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / 'upstream.git').mkdir()
                failure = subprocess.CalledProcessError(128, 'git', stderr=detail)

                def run_git(_target, *args):
                    if args[0] == 'fetch':
                        raise failure
                    return b''

                with patch.object(update, 'git', side_effect=run_git) as run:
                    with self.assertRaises(subprocess.CalledProcessError):
                        update.prepare_update(root, force=True)
                self.assertEqual(sum(call.args[1] == 'fetch' for call in run.call_args_list), attempts)
                self.assertEqual(list(root.glob('upstream-recovery-*')), [])

    def test_installer_import_check_catches_runtime_errors_without_running_main(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'scripts').mkdir()
            installer = root / 'scripts/install.py'
            installer.write_text('raise TypeError("unsupported annotation")\n')
            self.assertFalse(self.real_import_check(root))
            installer.write_text('if __name__ == "__main__":\n    raise RuntimeError("must not install")\n')
            scripts = installer.parent
            (scripts / 'wrapper_dependencies.py').write_text(
                'def wrapper_files(*args):\n    return {}\n')
            manifest = root / 'package.json'
            manifest.write_text('{}')
            (scripts / 'workspace_search.py').write_text(
                'from pathlib import Path\n'
                'def source_files():\n    return {Path("package.json"): Path("../package.json")}\n')
            self.assertTrue(self.real_import_check(root))
            manifest.unlink()
            self.assertFalse(self.real_import_check(root))

    def test_candidate_preflight_rejects_missing_wrapper_resource(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scripts = root / 'scripts'
            scripts.mkdir()
            repo = Path(update.__file__).resolve().parent.parent
            for source in wrapper_dependencies.wrapper_files(
                    repo / 'scripts', Path('git-wrapper')).values():
                target = root / source.relative_to(repo)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(source.read_bytes())
            (scripts / 'install.py').write_text(
                'import importaliases\nimportaliases.install()\n')
            (root / 'package.json').write_text('{}')
            (scripts / 'workspace_search.py').write_text(
                'from pathlib import Path\n'
                'def source_files():\n    return {Path("package.json"): Path("../package.json")}\n')
            self.assertTrue(self.real_import_check(root))
            (scripts / 'sensitive' / 'media.swift').unlink()
            self.assertFalse(self.real_import_check(root))

    def test_new_script_resource_formats_survive_all_packaging_paths(self):
        import build_installer_app
        entries = {
            'scripts/future/renderer.wasm': 'runtime bytes',
            'scripts/future/helper': 'extensionless resource',
            'scripts/sensitive-media.swift': 'native helper',
            'scripts/config.env': 'local config',
            'scripts/.env.local': 'local config',
            'scripts/__pycache__/cache.pyc': 'cache',
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive(entries), root)
            repair = update.source_files(root)
            with patch.object(build_installer_app, 'ROOT', root):
                signed = build_installer_app.source_files()
            for name, content in entries.items():
                relative = Path(name)
                if name in ('scripts/config.env', 'scripts/.env.local',
                            'scripts/__pycache__/cache.pyc'):
                    self.assertFalse((root / relative).exists())
                    continue
                self.assertEqual((root / relative).read_text(), content)
                self.assertEqual(repair[Path('codex-customizations') / relative], root / relative)
                self.assertEqual(signed[relative], root / relative)

    def test_local_script_packaging_excludes_untracked_files(self):
        import extension_assets
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scripts = root / 'scripts'
            scripts.mkdir()
            subprocess.run(['git', 'init', '-q', str(root)], check=True)
            (scripts / 'runtime.wasm').write_text('tracked resource')
            (scripts / 'private.json').write_text('untracked local file')
            subprocess.run(['git', '-C', str(root), 'add', 'scripts/runtime.wasm'], check=True)
            self.assertEqual(extension_assets.script_runtime_files(scripts),
                             {Path('runtime.wasm'): scripts / 'runtime.wasm'})

    def test_manual_rebuild_rejects_an_unloadable_release(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'upstream.git').mkdir()
            payload = {'scripts/install.py': 'installer', 'scripts/update.py': 'updater',
                       'scripts/repair.py': 'repair --core-only'}
            with patch.object(update, 'installer_imports', return_value=False):
                with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                    self.assertIsNone(update.prepare_update(root, force=True))
                with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]), \
                        self.assertRaisesRegex(update.ReleaseRejected, 'Sweetiebot abc: .*installer preflight'):
                    update.prepare_update(root, force=True, require_release=True)

    def test_updater_preserves_arbitrary_extension_runtime_formats(self):
        entries = {
            "extension/merge/future/view.wasm": "runtime data",
            "extension/merge/header.css": "layout",
            "extension/other/config.extensionless": "custom data",
            "extension/.DS_Store": "junk",
            "extension/__pycache__/module.pyc": "junk",
            "extension/.vscode/settings.json": "local config",
            "extension/.env.local": "secret",
            "extension/merge/unfinished.js.swp": "swap",
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive(entries), root)
            allowed = {Path(path) for path in entries if path in (
                "extension/merge/future/view.wasm",
                "extension/merge/header.css",
                "extension/other/config.extensionless",
            )}
            actual = {path.relative_to(root) for path in root.rglob("*") if path.is_file()}
            self.assertEqual(actual, allowed)
            installed = update.source_files(root)
            for relative in allowed:
                self.assertEqual((root / relative).read_text(), entries[relative.as_posix()])
                self.assertEqual(
                    installed[Path("codex-customizations") / relative], root / relative,
                )

    def test_update_html_guard_recognizes_legacy_and_shared_runtime_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory)
            scripts = candidate / "scripts"
            scripts.mkdir()
            installer = scripts / "update.py"
            workspace = scripts / "workspace-search.py"
            installer.write_text('FORMATS = {"extension": {".js", ".html"}}')
            workspace.write_text('FORMATS = {"extension": {".js", ".html"}}')
            self.assertTrue(update.release_retains_extension_html(candidate))
            installer.write_text("from extension_assets import include_runtime_relative")
            workspace.write_text("from extension_assets import runtime_files")
            self.assertFalse(update.release_retains_extension_html(candidate))
            (scripts / "extension-assets.py").write_text("# inventory")
            self.assertTrue(update.release_retains_extension_html(candidate))
            workspace.write_text("# missing runtime inventory")
            self.assertFalse(update.release_retains_extension_html(candidate))

    def test_grouped_sources_preserve_legacy_updater_contract(self):
        root = Path(update.__file__).resolve().parent.parent
        scripts = root / "scripts"
        self.assertTrue((scripts / "extension-assets.py").is_file())
        workspace = (scripts / "workspace-search.py").read_text()
        self.assertIn("from extension_assets import", workspace)
        self.assertIn("runtime_files", workspace)
        browser = (scripts / "browser-pr.py").read_text()
        grouped = (scripts / "github" / "browser-pr.py").read_text()
        self.assertIn(update.SHARED_PROFILE_MARKER, browser)
        self.assertIn(update.SHARED_PROFILE_MARKER, grouped)
        self.assertTrue(update.release_retains_extension_html(root))

    def test_nested_images_survive_all_distribution_paths(self):
        import build_installer_app
        entries = {
            'assets/imgs/twi-stop.png': 'sticker',
            'assets/imgs/more/another.PNG': 'another sticker',
            'assets/imgs/more/animation.webp': 'animation',
            'assets/imgs/ignored.txt': 'excluded',
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive(entries), root)
            bundled = update.source_files(root)
            with patch.object(build_installer_app, 'ROOT', root):
                installer = build_installer_app.source_files()
            for name, contents in entries.items():
                asset = Path(name)
                if asset.suffix == '.txt':
                    self.assertFalse((root / asset).exists())
                    continue
                self.assertEqual((root / asset).read_text(), contents)
                self.assertEqual(bundled[Path('codex-customizations') / asset], root / asset)
                self.assertEqual(installer[asset], root / asset)

    def test_draft_confirmation_survives_update_and_installer_packaging(self):
        import build_installer_app
        import subprocess
        asset = Path('extension/ui/draft-confirmation.html')
        module = Path('extension/codex/draft-handoff.js')
        repo = Path(update.__file__).resolve().parent.parent
        entries = {path.as_posix(): (repo / path).read_text() for path in (asset, module)}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive(entries), root)
            self.assertEqual((root / asset).read_text(), entries[asset.as_posix()])
            bundled = update.source_files(root)
            self.assertEqual(bundled[Path('codex-customizations') / asset], root / asset)
            self.assertIn(asset, build_installer_app.source_files())
            result = subprocess.run(['node', '-e', 'require(process.argv[1])', str(root / module)],
                                    text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_github_reaction_asset_survives_update_and_bundled_repair(self):
        asset = Path('assets/github/pr-reaction-hover.js')
        contents = (Path(update.__file__).resolve().parent.parent / asset).read_text()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive({asset.as_posix(): contents}), root)
            self.assertEqual((root / asset).read_text(), contents)
            bundled = update.source_files(root)
            self.assertEqual(bundled[Path('codex-customizations') / asset], root / asset)

    def test_extract_and_package_component_sources(self):
        entries = {
            "components/codex/sidebar.js": "module.exports = {};",
            "components/scm/view.css": "body {}",
            "components/scm/.env": "excluded",
            "components/scm/.git/config": "excluded",
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive(entries), root)
            bundled = update.source_files(root)
            for name in ("components/codex/sidebar.js", "components/scm/view.css"):
                relative = Path(name)
                self.assertEqual((root / relative).read_text(), entries[name])
                self.assertEqual(bundled[relative], root / relative)
                self.assertEqual(bundled[Path("codex-customizations") / relative], root / relative)
            self.assertFalse((root / "components/scm/.env").exists())
            self.assertFalse((root / "components/scm/.git/config").exists())

    def test_extract_only_distribution_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive({'scripts/update.py': 'ok', '../escape.py': 'bad',
                                           'scripts/config.env': 'excluded', 'README.md': 'excluded',
                                           'assets/browser/pull-request-submit.js': 'browser'}), root)
            self.assertEqual([p.relative_to(root).as_posix() for p in root.rglob('*') if p.is_file()],
                             ['scripts/update.py', 'assets/browser/pull-request-submit.js'])
            self.assertFalse((root / 'scripts/link.py').exists())

    def test_updates_use_sources_without_a_generated_installer_app(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            update.extract_sources(archive({
                'scripts/branch-name-packs.json': '{"version": 1}',
                'Sweetiebot Installer.app/Contents/Resources/toolkit/scripts/branch-name-packs.json': 'stale',
            }), root)
            self.assertEqual(
                (root / 'scripts/branch-name-packs.json').read_text(),
                '{"version": 1}',
            )
            self.assertFalse((root / 'Sweetiebot Installer.app').exists())

    def test_skip_old_bootstrap(self):
        for supports_updates in (False, True):
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                payload = {'scripts/install.py': 'installer',
                           update.SHARED_PROFILE_SOURCE.as_posix(): update.SHARED_PROFILE_MARKER,
                    update.THINKING_ASSET.as_posix(): 'thinking guard'}
                if supports_updates:
                    payload['scripts/update.py'] = 'updater'
                    payload['scripts/repair.py'] = 'repair --core-only'
                with patch.object(update, 'git', side_effect=[b'', b'', b'abc\n', archive(payload)]):
                    result = update.prepare_update(root)
                self.assertEqual(result is not None, supports_updates)

    def test_pr_release_cannot_reinstall_a_bootstrap_that_drops_html(self):
        for broken in ('update.py', 'workspace-search.py', 'asset', None):
            with self.subTest(broken=broken), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / 'upstream.git').mkdir()
                payload = {
                    'scripts/install.py': 'installer', 'scripts/repair.py': 'repair --core-only',
                    'scripts/update.py': 'FORMATS = {"extension": {".js", ".html"}}',
                    'scripts/workspace-search.py': 'FORMATS = {"extension": {".js", ".html"}}\ninstall_extension(in_place=True)',
                    'extension/codex/draft-handoff.js': 'handoff',
                    'extension/ui/draft-confirmation.html': '<html>confirmation</html>',
                    update.SHARED_PROFILE_SOURCE.as_posix(): update.SHARED_PROFILE_MARKER,
                    update.THINKING_ASSET.as_posix(): 'thinking guard',
                }
                if broken == 'asset':
                    del payload['extension/ui/draft-confirmation.html']
                elif broken:
                    payload['scripts/' + broken] = 'FORMATS = {"extension": {".js"}}'
                with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                    result = update.prepare_update(root)
                self.assertEqual(result is not None, broken is None)

    @unittest.skipUnless(os.name == "nt", "Windows locks the running extension")
    def test_automatic_update_preserves_in_place_windows_repair(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'upstream.git').mkdir()
            payload = {'scripts/install.py': 'installer', 'scripts/update.py': 'updater',
                       'scripts/repair.py': 'repair --core-only',
                       update.THINKING_ASSET.as_posix(): 'thinking guard',
                       update.SHARED_PROFILE_SOURCE.as_posix(): update.SHARED_PROFILE_MARKER,
                       'scripts/search/workspace.py': 'shutil.rmtree(destination)'}
            with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                self.assertIsNone(update.prepare_update(root))
            del payload['scripts/search/workspace.py']
            with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                self.assertIsNotNone(update.prepare_update(root))

    def test_automatic_update_cannot_drop_the_installed_thinking_guard(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'upstream.git').mkdir()
            payload = {'scripts/install.py': 'installer', 'scripts/update.py': 'updater',
                       'scripts/repair.py': 'repair --core-only'}
            for force in (False, True):
                with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                    result = update.prepare_update(root, force=force)
                self.assertEqual(result is not None, force)

    def test_automatic_update_preserves_shared_browser_sign_ins(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'upstream.git').mkdir()
            payload = {'scripts/install.py': 'installer', 'scripts/update.py': 'updater',
                       'scripts/repair.py': 'repair --core-only',
                       update.THINKING_ASSET.as_posix(): 'thinking guard'}
            for profile in (None, 'SHARED_BROWSER_PROFILE = 5', 'SHARED_BROWSER_PROFILE = 6',
                            update.SHARED_PROFILE_MARKER):
                if profile is not None:
                    payload[update.SHARED_PROFILE_SOURCE.as_posix()] = profile
                for force in (False, True):
                    with self.subTest(profile=profile, force=force), patch.object(
                            update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                        result = update.prepare_update(root, force=force)
                    self.assertEqual(result is not None, force or profile == update.SHARED_PROFILE_MARKER)

    def test_automatic_update_retains_local_first_recovery_until_published(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'upstream.git').mkdir()
            payload = {'scripts/install.py': 'installer', 'scripts/update.py': 'updater',
                       'scripts/repair.py': 'older repair',
                       update.THINKING_ASSET.as_posix(): 'thinking guard',
                       update.SHARED_PROFILE_SOURCE.as_posix(): update.SHARED_PROFILE_MARKER}
            for force in (False, True):
                with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                    self.assertEqual(update.prepare_update(root, force=force) is not None, force)
            payload['scripts/repair.py'] = 'repair --core-only'
            with patch.object(update, 'git', side_effect=[b'', b'abc\n', archive(payload)]):
                self.assertIsNotNone(update.prepare_update(root))

    def test_same_revision_repairs_missing_or_stale_installed_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache, extensions = root / 'cache', root / 'extensions'
            cache.mkdir()
            (cache / 'upstream.git').mkdir()
            (cache / 'installed-revision').write_text('abc\n')
            payload = {
                'scripts/install.py': 'installer', 'scripts/update.py': 'updater',
                'scripts/repair.py': 'repair --core-only', 'scripts/codex/composer.py': 'new placeholders',
                update.SHARED_PROFILE_SOURCE.as_posix(): update.SHARED_PROFILE_MARKER,
                    update.THINKING_ASSET.as_posix(): 'thinking guard',
                'scripts/commits/ai.py': 'current Git wrapper',
                'scripts/commits/async.py': 'current async helper',
                'scripts/commits/post-spellcheck.py': 'current spellcheck helper',
                'extension/commits/spellcheck/post-commit-notice.js': 'current notice handler',
                'extension/package.json': '{"publisher":"pony-factor","name":"sweetiebot-scm","version":"0.3.2"}',
            }
            # Model a complete published runtime, not only the historically
            # hard-coded three modules. The updater checks every local import.
            script_dir = Path(update.__file__).resolve().parent
            payload.update({source.relative_to(script_dir.parent).as_posix(): source.read_text(encoding="utf-8")
                            for source in wrapper_dependencies.wrapper_files(script_dir, Path('git-wrapper')).values()})
            destination = extensions / 'pony-factor.sweetiebot-scm-0.3.2'
            installed = destination / 'codex-customizations'
            wrapper = root / 'bin/scm-toolkit-git'
            helper = wrapper.with_name(wrapper.name + '-spellcheck.py')

            def prepare(force=False):
                with patch.object(update, 'git', side_effect=[b'', b'abc\n1795000000\n', archive(payload)]), patch.dict(update.os.environ, {'SCM_TOOLKIT_AI_WRAPPER_PATH': str(wrapper)}), patch.object(Path, 'home', return_value=root):
                    return update.prepare_update(cache, extensions, force=force)

            self.assertIsNotNone(prepare())
            self.assertEqual(
                json.loads((cache / "candidate/scripts/build-revision.json").read_text()),
                {"commit": "abc", "committed_at": 1795000000},
            )
            update.extract_sources(archive(payload), installed)
            # Matching bundle metadata is insufficient without active runtime files.
            self.assertIsNotNone(prepare())
            for relative, source in update.source_files(cache / 'candidate').items():
                if source.is_file():
                    target = destination / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(source.read_bytes())
            wrapper.parent.mkdir()
            wrapper.write_text(payload['scripts/commits/ai.py'])
            helper.write_text(payload['scripts/commits/post-spellcheck.py'])
            wrapper.chmod(0o755)
            helper.chmod(0o755)
            async_helper = wrapper.with_name('sweetiebot-async-commit.py')
            self.assertIsNotNone(prepare())
            async_helper.write_text(payload['scripts/commits/async.py'])
            async_helper.chmod(0o755)
            self.assertIsNotNone(prepare())
            for target, source in wrapper_dependencies.wrapper_files(cache / 'candidate/scripts', wrapper).items():
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(source.read_bytes())
                target.chmod(0o755)
            self.assertIsNone(prepare())
            legacy = root / '.local/bin/git-auto-title'
            legacy.parent.mkdir(parents=True)
            legacy.write_text('old standalone wrapper')
            if sys.platform == 'win32':
                self.assertIsNone(prepare())
            else:
                self.assertIsNotNone(prepare())
                legacy.unlink()
                legacy.symlink_to(wrapper)
                self.assertIsNotNone(prepare())
                legacy.with_name(legacy.name + '-spellcheck.py').symlink_to(helper)
                self.assertIsNone(prepare())
            for target in [destination / 'commits' / 'spellcheck' / 'post-commit-notice.js', destination / 'ai-commit.py', wrapper, helper, async_helper]:
                expected = target.read_bytes()
                target.write_text('stale runtime')
                self.assertIsNotNone(prepare())
                target.write_bytes(expected)
                self.assertIsNone(prepare())
            helper.chmod(0o644)
            if sys.platform != "win32":
                self.assertIsNotNone(prepare())
            helper.chmod(0o755)
            self.assertIsNone(prepare())
            self.assertIsNotNone(prepare(force=True))
            (installed / 'scripts/codex/composer.py').write_text('old composer')
            self.assertIsNotNone(prepare())
            (installed / 'scripts/codex/composer.py').unlink()
            self.assertIsNotNone(prepare())
