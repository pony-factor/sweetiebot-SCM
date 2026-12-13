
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
import shutil
import subprocess
from pathlib import Path
import sys
import install

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from tests.installation.install import workbench_fixture


class GraphCommitActionTests(unittest.TestCase):
    # A compact stand-in for a compiled SCM history renderer: the hover's
    # content, target, and action are all scoped to the same commit row.
    renderer = (
        'this._hoverService.setupDelayedHover(t.element,{...o,content:c},l);'
        't.elementDisposables.add(h);'
        't.actionBar.context=n,t.actionBar.setActions(g(a,"inline").primary)'
    )

    graph_header = (
        'reg(class extends VA{constructor(){super({id:"graph.pick",'
        'menu:{id:M.SCMHistoryTitle,when:C.and(C.has("scm.providerCount"),'
        'C.greater("scm.providerCount",1)),group:"navigation",order:0}})}});'
        'reg(class extends VA{constructor(){super({id:"workbench.scm.action.graph.refresh",'
        'title:loc(42,"Refresh"),viewId:HV,f1:!1,icon:Codicon.refresh,'
        'menu:{id:M.SCMHistoryTitle,group:"navigation",order:1e3}})}'
        'async runInView(a,b){b.refresh()}});'
    )

    def test_privacy_audit_uses_native_graph_header(self):
        edits = install.graph_privacy_audit_edits(self.graph_header, "commandService")
        self.assertEqual(len(edits), 1)
        original, replacement = edits[0]
        self.assertIn('id:"sweetiebot.graph.auditRepositoryPrivacy"', replacement)
        self.assertIn('icon:Codicon.shield', replacement)
        self.assertIn('viewId:HV', replacement)
        self.assertIn('menu:{id:M.SCMHistoryTitle,when:C.has("isWorkspaceTrusted")', replacement)
        self.assertIn('group:"navigation",order:900', replacement)
        self.assertIn('accessor.get(commandService).executeCommand("sweetiebot.auditRepositoryPrivacy")', replacement)
        self.assertTrue(replacement.endswith(original))
        node = shutil.which('node')
        if node:
            subprocess.run([node, '--check'], input=self.graph_header.replace(original, replacement, 1),
                           text=True, check=True, capture_output=True)
        self.assertEqual(install.graph_privacy_audit_edits(self.graph_header * 2, "commandService"), [])
        self.assertEqual(install.graph_privacy_audit_edits(self.graph_header.replace('C.has("scm.providerCount")', 'true'), "commandService"), [])

    def test_privacy_audit_header_round_trip(self):
        original = workbench_fixture() + self.graph_header
        settings = dict(install.DEFAULT_SETTINGS, graphPreferOpenCommit=False)
        patched = install.transform(original, "original-css", settings=settings)
        self.assertIn('id:"sweetiebot.graph.auditRepositoryPrivacy"', patched[0])
        self.assertEqual(install.transform(*patched, settings=settings), patched)
        self.assertEqual(install.transform(*patched, remove=True, settings=settings),
                         (original, "original-css"))

    def test_native_popup_replaces_only_inline_action(self):
        edits = install.graph_open_commit_action_edits(self.renderer)
        self.assertEqual(len(edits), 1)
        original, replacement = edits[0]
        self.assertIn('scmToolkitGraphCommitActions(g(a,"inline").primary,', replacement)
        self.assertIn('this._hoverService,t.element,c,o', replacement)
        self.assertIn('t.actionBar.context=n,', replacement)
        self.assertNotEqual(original, replacement)

    def test_rejects_missing_or_ambiguous_graph_hover(self):
        with self.assertRaisesRegex(ValueError, "Unsupported VS Code build"):
            install.graph_open_commit_action_edits('t.actionBar.context=n,t.actionBar.setActions(g(a,"inline").primary)')
        with self.assertRaisesRegex(ValueError, "Unsupported VS Code build"):
            install.graph_open_commit_action_edits(self.renderer + self.renderer)

    def test_setting_off_preserves_native_action_and_toggle_round_trip(self):
        original_js = workbench_fixture() + self.renderer
        stock = dict(install.DEFAULT_SETTINGS, graphPreferOpenCommit=False)
        custom = dict(stock, graphPreferOpenCommit=True)
        untouched = install.transform(original_js, "original-css", settings=stock)
        self.assertIn('t.actionBar.setActions(g(a,"inline").primary)', untouched[0])
        enabled = install.transform(original_js, "original-css", settings=custom)
        self.assertIn('scmToolkitGraphCommitActions(g(a,"inline").primary,', enabled[0])
        self.assertEqual(install.transform(*enabled, remove=True, settings=custom),
                         (original_js, "original-css"))
        self.assertEqual(install.transform(*enabled, settings=stock), untouched)


if __name__ == "__main__":
    unittest.main()
