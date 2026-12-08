"""Regression tests for the native GitHub avatar provider patch."""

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
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import github_bot_avatars as avatars
import install


FIXTURE = """
const setting = "github.showAvatar";
function nativeAvatar(id, size) {
  return "https://avatars.githubusercontent.com/u/" + id + "?s=" + size;
}
class Provider {
  async provideAvatar(repository, query) {
    return new Map(query.commits.map(commit => [
      commit.hash, commit.url || nativeAvatar(commit.id, query.size)
    ]));
  }
}
"""


class GitHubBotAvatarTests(unittest.TestCase):
    def test_reversible_and_guarded(self):
        updated = avatars.transform(FIXTURE)
        self.assertEqual(avatars.transform(updated), updated)
        self.assertEqual(avatars.transform(updated, remove=True), FIXTURE)
        with self.assertRaises(ValueError):
            avatars.transform(FIXTURE + FIXTURE)
        with self.assertRaises(ValueError):
            avatars.transform(updated.replace(avatars.END, ""))

    def test_manifest_entrypoint_and_uninstall(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            root = app / "Contents/Resources/app/extensions/github"
            root.mkdir(parents=True)
            (root / "package.json").write_text(json.dumps({"main": "./extension.js"}))
            path = root / "extension.js"
            path.write_text(FIXTURE)
            [(target, old, new)] = avatars.patch_files(app)
            self.assertEqual((target, old), (path, FIXTURE))
            path.write_text(new)
            self.assertEqual(avatars.patch_files(app, remove=True), [(path, new, FIXTURE)])

    def test_core_repair_keeps_avatar_patch_independent(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            root = app / "Contents/Resources/app/extensions/github"
            root.mkdir(parents=True)
            (root / "package.json").write_text(json.dumps({"main": "./extension.js"}))
            path = root / "extension.js"
            path.write_text(FIXTURE)
            browser = app / "browser.js"
            browser.write_text("unchanged")
            with patch.object(install, "repair_workbench") as workbench, \
                    patch.object(install.browser_pr, "patch_files",
                                 return_value=[(browser, "unchanged", "unchanged")]):
                install.repair_core(app, {}, check=True)
                self.assertEqual(path.read_text(), FIXTURE)
                workbench.side_effect = ValueError("unsupported workbench")
                with self.assertRaisesRegex(ValueError, "unsupported workbench"):
                    install.repair_core(app, {})
                self.assertEqual(path.read_text(), avatars.transform(FIXTURE))

    def test_real_javascript_provider(self):
        check = r"""
const assert = require("node:assert/strict");
const calls = [];
globalThis.fetch = async (url, options) => {
  assert.equal(options.redirect, "error");
  calls.push(url);
  const id = Number(url.split("/").pop());
  if (id === 4) throw Error("offline");
  return { ok: true, json: async () => ({
    id: id === 6 ? 999 : id,
    type: id === 3 ? "User" : "Bot",
    avatar_url: id === 5 ? "https://example.invalid/in/5" :
      "https://avatars.githubusercontent.com/in/" + (id + 100) + "?v=4"
  }) };
};
const commits = [
  { hash: "a", id: 1, authorEmail: "1+any-app[bot]@users.noreply.github.com" },
  { hash: "b", id: 2, authorEmail: "2+sync@users.noreply.github.com" },
  { hash: "c", id: 3, authorEmail: "3+human@users.noreply.github.com" },
  { hash: "d", id: 4, authorEmail: "4+offline[bot]@users.noreply.github.com" },
  { hash: "e", id: 5, authorEmail: "5+bad[bot]@users.noreply.github.com" },
  { hash: "f", id: 6, authorEmail: "6+wrong[bot]@users.noreply.github.com" },
  { hash: "g", id: 1, authorEmail: "1+any-app[bot]@users.noreply.github.com" },
  { hash: "h", id: 7, authorEmail: "7+another[bot]@users.noreply.github.com",
    url: "https://avatars.githubusercontent.com/in/123?s=32" },
  { hash: "i", id: 8, authorEmail: "person@example.org" }
];
(async () => {
  const provider = new Provider();
  const result = await provider.provideAvatar({}, { commits, size: 32 });
  assert.equal(result.get("a"), "https://avatars.githubusercontent.com/in/101?v=4&s=32");
  assert.equal(result.get("b"), "https://avatars.githubusercontent.com/in/102?v=4&s=32");
  assert.equal(result.get("g"), result.get("a"));
  for (const [hash, id] of [["c",3],["d",4],["e",5],["f",6],["i",8]])
    assert.equal(result.get(hash), nativeAvatar(id, 32));
  assert.equal(result.get("h"), commits[7].url);
  assert.equal(calls.length, 6);
  await provider.provideAvatar({}, { commits, size: 64 });
  assert.equal(calls.length, 6);
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
        subprocess.run(["node", "-e", avatars.transform(FIXTURE) + check], check=True)


if __name__ == "__main__":
    unittest.main()
