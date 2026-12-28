"""Resolve imports from the actual rendered installer payload, not source paths."""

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

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import toolkit_settings
import workspace_search
import wrapper_dependencies


class PackagedRuntimeTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt", "Windows holds open files during repair")
    def test_repair_restores_helpers_with_open_extension_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            destination = workspace_search.extension_destination(root)
            destination.mkdir()
            entry = destination / "extension.js"
            entry.write_bytes((workspace_search.SOURCE / "extension.js").read_bytes())
            settings = dict(toolkit_settings.DEFAULT_SETTINGS)
            with entry.open("rb"):
                workspace_search.sync_extension(extensions_dir=root, settings=settings)
                for name in ("branches/workspace/ownership.py", "background-commit.py"):
                    self.assertTrue((destination / name).is_file())
            self.assertFalse(workspace_search.sync_extension(
                extensions_dir=root, settings=settings, check=True))

    def test_all_git_wrapper_python_dependencies_are_packaged(self):
        scripts = Path(__file__).resolve().parents[2] / "scripts"
        runtime = wrapper_dependencies.runtime_sources(scripts)
        packaged = workspace_search.source_files()
        self.assertIn("toolkit-settings.py", runtime)
        self.assertIn("model-keep-alive.json", runtime)
        self.assertIn("inference-ipc.py", runtime)
        self.assertIn("inference-manager.py", runtime)
        self.assertEqual(packaged[Path("model-keep-alive.json")], runtime["model-keep-alive.json"])
        for name, source in runtime.items():
            # Repair sources preserve the checkout layout; executable copies
            # retain the historical flat runtime names.
            key = Path("codex-customizations/scripts") / source.relative_to(scripts)
            self.assertIn(key, packaged, name)
            self.assertEqual(packaged[key].read_bytes(), source.read_bytes())
            self.assertIn(Path(name), packaged, name)
            self.assertEqual(packaged[Path(name)].read_bytes(), source.read_bytes())

    def test_executable_extension_can_import_the_complete_commit_runtime(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for relative, source in workspace_search.source_files().items():
                if len(relative.parts) == 1 and relative.suffix in {'.py', '.json', '.swift', '.ps1'}:
                    (root / relative).write_bytes(source.read_bytes())
            wrapper_dependencies.validate_imports(root)

    def test_upgrade_ignores_stale_underscore_modules(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name, source in wrapper_dependencies.runtime_sources(
                    Path(__file__).resolve().parents[2] / 'scripts').items():
                (root / name).write_bytes(source.read_bytes())
                if '-' in name and name.endswith('.py'):
                    (root / name.replace('-', '_')).write_text(
                        'raise RuntimeError("Stale module loaded")\n')
            wrapper_dependencies.validate_imports(root)

    def test_alias_preserves_earlier_normal_module(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            earlier, later = root / 'earlier', root / 'later'
            earlier.mkdir()
            later.mkdir()
            (earlier / 'sample_module.py').write_text('value = "earlier"\n')
            (later / 'sample-module.py').write_text('value = "later"\n')
            script_dir = Path(__file__).resolve().parents[2] / 'scripts'
            subprocess.run([sys.executable, '-I', '-B', '-c',
                            'import sys; sys.path[:0] = sys.argv[1:]; '
                            'import importaliases; importaliases.install(); '
                            'import sample_module; assert sample_module.value == "earlier"',
                            str(earlier), str(later), str(script_dir)], check=True)

    def test_installed_repair_payload_contains_cannon_and_stop_artwork(self):
        files = workspace_search.source_files()
        for name in ('activity-cannon.png', 'twi-stop.png'):
            key = Path('codex-customizations/assets/imgs') / name
            self.assertIn(key, files)
            self.assertTrue(files[key].read_bytes().startswith(b'\x89PNG\r\n\x1a\n'))


    def test_installer_bundles_merge_dashboard_styles_for_install_and_repair(self):
        # Check the signed app payload as well as the extension's saved repair sources.
        import build_installer_app

        stylesheet = Path('extension/merge/header.css')
        bundled = build_installer_app.source_files()
        self.assertIn(stylesheet, bundled)

        with tempfile.TemporaryDirectory() as temporary:
            payload = Path(temporary)
            for relative, source in bundled.items():
                if relative.parts[0] != 'extension':
                    continue
                target = payload / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(source.read_bytes())

            extension_files = workspace_search.source_files(payload)
            for relative in (Path('merge/header.css'),
                             Path('codex-customizations') / stylesheet):
                self.assertIn(relative, extension_files)
                self.assertEqual(extension_files[relative].read_bytes(),
                                 bundled[stylesheet].read_bytes())

    def test_every_runtime_extension_asset_is_in_both_installer_inventories(self):
        import build_installer_app
        import extension_assets

        runtime = extension_assets.runtime_files(workspace_search.SOURCE)
        signed = build_installer_app.source_files()
        repaired = workspace_search.source_files()
        for relative, source in runtime.items():
            self.assertEqual(signed[Path("extension") / relative], source)
            self.assertEqual(repaired[Path("codex-customizations/extension") / relative], source)
            self.assertIn(relative, repaired)
        self.assertEqual(
            {path.relative_to("extension") for path in signed
             if path.parts[0] == "extension"},
            set(runtime),
        )
        self.assertEqual(
            {path.relative_to("codex-customizations/extension") for path in repaired
             if path.parts[:2] == ("codex-customizations", "extension")},
            set(runtime),
        )

    def test_agent_adapters_are_packaged_without_local_provider_runtimes(self):
        import build_installer_app
        import extension_assets

        signed = build_installer_app.source_files()
        repaired = workspace_search.source_files()
        for name in (
                "agents/contract.js", "agents/registry.js", "agents/runtime.js",
                "agents/runtime-verification.js", "agents/runtime-setup.js",
                "agents/receipts.js", "agents/view.js", "agents/composer.js",
                "agents/markdown.js", "claude/adapter.js", "claude/transport.js",
                "antigravity/adapter.js", "antigravity/transport.js"):
            relative = Path(name)
            self.assertEqual(signed[Path("extension") / relative], repaired[relative])
            self.assertEqual(repaired[Path("codex-customizations/extension") / relative],
                             repaired[relative])
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            staged = root / "agents/agent-runtimes/claude"
            staged.mkdir(parents=True)
            (staged / "private-config.json").write_text("{}")
            (root / "adapter.js").write_text("module.exports = {};")
            self.assertEqual(set(extension_assets.runtime_files(root)), {Path("adapter.js")})

    def test_components_are_packaged_for_install_and_repair(self):
        import build_installer_app
        import extension_assets

        root = workspace_search.SOURCE.parent / "components"
        runtime = extension_assets.runtime_files(root)
        signed = build_installer_app.source_files()
        repaired = workspace_search.source_files()
        for name in ("companion.js", "scm/extension.js", "scm/generate-title.py",
                     "scm/history-view.js", "scm/history.css", "scm/view.css",
                     "codex/sidebar.js", "codex/view.js", "codex/adapter.js"):
            self.assertIn(Path(name), runtime)
        for relative, source in runtime.items():
            path = Path("components") / relative
            self.assertEqual(signed[path], source)
            self.assertEqual(repaired[path], source)
            self.assertEqual(repaired[Path("codex-customizations") / path], source)
        self.assertNotIn(Path("standalone-scm/extension.js"), repaired)
        self.assertNotIn(Path("codex/experimental-sidebar.js"), repaired)
        self.assertNotIn(Path("components/scm/package.json"), repaired)

    def test_component_paths_resolve_in_checkout_and_installed_extension(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for relative, source in workspace_search.source_files().items():
                if relative.parts[0] == "codex-customizations":
                    continue
                target = root / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(workspace_search.expected_bytes(relative, source, dict(toolkit_settings.DEFAULT_SETTINGS)))
            script = r'''
const assert = require("node:assert/strict");
const path = require("node:path");
const root = process.argv[1];
const { componentPath } = require(path.join(root, "ui/component-path"));
const componentRoot = componentPath();
assert.equal(require(path.join(componentRoot, "companion")).companionRoot, require("node:fs").realpathSync(root));
assert.equal(typeof require(componentPath("codex", "sidebar")).registerExperimentalCodex, "function");
assert.equal(typeof require(componentPath("codex", "scm")).repositorySnapshot, "function");
assert.equal(typeof require(componentPath("scm", "pull-requests")).services, "function");
'''
            for layout in (workspace_search.SOURCE, root):
                result = subprocess.run(["node", "-e", script, str(layout)],
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_unknown_formats_are_packaged_and_temporary_files_excluded(self):
        import build_installer_app
        import extension_assets
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "extension"
            nested = source / "merge/future"
            nested.mkdir(parents=True)
            (nested / "renderer.wasm").write_bytes(b"runtime-data")
            (nested / "theme.woff2").write_bytes(b"font-data")
            (source / ".future-config").write_text("keep this")
            (source / ".DS_Store").write_bytes(b"junk")
            (nested / "renderer.js.swp").write_bytes(b"swap")
            (source / ".env.local").write_text("never package a local secret")
            cache = source / "__pycache__"
            cache.mkdir()
            (cache / "cached.pyc").write_bytes(b"cached")
            editor = source / ".vscode"
            editor.mkdir()
            (editor / "settings.json").write_text("{}")
            expected = {
                Path(".future-config"),
                Path("merge/future/renderer.wasm"),
                Path("merge/future/theme.woff2"),
            }
            self.assertEqual(set(extension_assets.runtime_files(source)), expected)
            with patch.object(build_installer_app, "ROOT", root):
                signed = build_installer_app.source_files()
            repaired = workspace_search.source_files(root)
            self.assertEqual(
                {path.relative_to("extension") for path in signed
                 if path.parts[0] == "extension"}, expected,
            )
            self.assertEqual(
                {path for path in repaired if path.parts[0] != "codex-customizations"
                 and path in expected}, expected,
            )
            self.assertEqual(
                {path.relative_to("codex-customizations/extension") for path in repaired
                 if path.parts[:2] == ("codex-customizations", "extension")},
                expected,
            )
            for relative in expected:
                self.assertEqual(signed[Path("extension") / relative].read_bytes(),
                                 (source / relative).read_bytes())
                self.assertEqual(repaired[relative].read_bytes(),
                                 (source / relative).read_bytes())

            external = root / "private.txt"
            external.write_text("outside")
            link = source / "unexpected-link"
            if sys.platform == "win32":
                from unittest.mock import patch
                with patch.object(Path, "is_symlink", lambda path: path == link):
                    link.touch()
                    with self.assertRaisesRegex(ValueError, "symlinked"):
                        extension_assets.runtime_files(source)
            else:
                link.symlink_to(external)
                with self.assertRaisesRegex(ValueError, "symlinked"):
                    extension_assets.runtime_files(source)

    def test_signed_installer_rejects_a_missing_extension_manifest(self):
        import build_installer_app
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            with patch.object(build_installer_app, "ROOT", Path(directory)):
                with self.assertRaisesRegex(FileNotFoundError, "extension/package.json"):
                    build_installer_app.build(Path(directory) / "Installer.app")

    def test_all_installed_relative_javascript_dependencies_resolve(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for relative, source in workspace_search.source_files().items():
                # Check the executable extension, not the bundled repair sources.
                if relative.parts[0] == 'codex-customizations':
                    continue
                target = root / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(workspace_search.expected_bytes(relative, source, dict(toolkit_settings.DEFAULT_SETTINGS)))
            script = r'''
const fs = require('node:fs'), path = require('node:path'), {createRequire} = require('node:module');
const failures = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, {withFileTypes:true})) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.name.endsWith('.js')) {
      const resolve = createRequire(file).resolve;
      for (const match of fs.readFileSync(file,'utf8').matchAll(/\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        try {resolve(match[1]);} catch {failures.push(path.relative(process.argv[1],file) + ' -> ' + match[1]);}
      }
    }
  }
}
walk(process.argv[1]);
// The public merge proof belongs to the full extension, not the flat wrapper.
const root = process.argv[1];
for (const name of ['squash-attribution', 'human-squash-merge']) {
  try {createRequire(path.join(root, 'commits', 'push-protection.js')).resolve('../merge/' + name);}
  catch {failures.push('commits/push-protection.js -> ../merge/' + name);}
}
const standalone = require(path.join(root, 'push-protection.js'));
globalThis.fetch = async () => {console.error('Standalone wrapper must not fetch public evidence'); process.exitCode=1; throw Error('Unexpected fetch');};
standalone.inspectPublicSquashPlan('owner/repo', 1, {headSha:'a'.repeat(40), baseSha:'b'.repeat(40)})
  .then(plan => {if (plan !== null) {console.error('Standalone wrapper issued a public plan'); process.exitCode=1;}})
  .catch(error => {console.error(error); process.exitCode=1;});
if(failures.length) {console.error(failures.join('\n')); process.exitCode=1;}
'''
            result = subprocess.run(['node', '-e', script, str(root)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == '__main__':
    unittest.main()
