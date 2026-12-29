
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
import contextlib
import io
import subprocess
import os
import sys
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

import branch_names
import build_installer_app
import install
import toolkit_settings
import wrapper_dependencies
import windows_tasks



# Allow direct script execution as well as the CI unittest module runner.
_sb_root = str(_sb_path(__file__).resolve().parents[2])
if _sb_root not in _sb_sys.path:
    _sb_sys.path.insert(0, _sb_root)

from tests.fixtures.installer_support import (
    SETTINGS, GIT_HISTORY_FIXTURE, GIT_MODEL_FIXTURE, workbench_fixture, pr_explorer_fixture,
    browser_cross_window_fixture, browser_resolver_fixture, browser_open_action_fixture,
)


class WindowAndGitTransformTests(unittest.TestCase):
    def test_windows_task_query_with_utf16_declaration_in_console_output(self):
        task = windows_tasks.task_definition("S-1-5-21", Path("worker.py"), "--resume", 1)
        text = task.decode("utf-16")
        for output in (task, text.encode("utf-16-le"), text.encode("utf-16-be"), text.encode("ascii")):
            with self.subTest(prefix=output[:4]):
                parsed = windows_tasks.parse_task_query(output)
                self.assertEqual(parsed.findtext(".//{*}Interval"), "PT1M")

    def test_windows_update_pauses_only_owned_task_until_workers_finish(self):
        sid = "S-1-5-21"
        script = Path("worker.py")
        with patch.object(windows_tasks.sys, "executable", "C:/Python/python.exe"):
            task = windows_tasks.task_definition(sid, script, "--resume", 1)
        events = []

        def run(args, **kwargs):
            events.append(args[1:])
            return types.SimpleNamespace(returncode=0, stdout=task)

        with patch.object(windows_tasks, "task_identity", return_value=("schtasks", "owned", sid, {})), \
                patch.object(windows_tasks.subprocess, "run", side_effect=run), \
                patch.object(windows_tasks, "background_worker_count", side_effect=[2, 1, 0]) as count, \
                patch.object(windows_tasks.time, "sleep"):
            with windows_tasks.quiesce_commit_worker("label", script, [script]):
                events.append(["refresh"])
            self.assertEqual(count.call_count, 3)
        self.assertEqual(events, [
            ["/query", "/tn", "owned", "/xml"], ["/change", "/tn", "owned", "/disable"],
            ["refresh"], ["/change", "/tn", "owned", "/enable"],
        ])

    def test_windows_update_timeout_restores_schedule_without_refresh(self):
        sid = "S-1-5-21"
        script = Path("worker.py")
        with patch.object(windows_tasks.sys, "executable", "C:/Python/python.exe"):
            task = windows_tasks.task_definition(sid, script, "--resume", 1)
        with patch.object(windows_tasks, "task_identity", return_value=("schtasks", "owned", sid, {})), \
                patch.object(windows_tasks.subprocess, "run", return_value=types.SimpleNamespace(returncode=0, stdout=task)) as run, \
                patch.object(windows_tasks, "background_worker_count", return_value=1):
            with self.assertRaisesRegex(RuntimeError, "background work is still running"):
                with windows_tasks.quiesce_commit_worker("label", script, [script], timeout=0):
                    self.fail("A busy worker must not be replaced")
            self.assertEqual(run.call_args_list[-1].args[0], ["schtasks", "/change", "/tn", "owned", "/enable"])

    def test_windows_update_preserves_disabled_or_custom_task(self):
        sid = "S-1-5-21"
        script = Path("worker.py")
        with patch.object(windows_tasks.sys, "executable", "C:/Python/python.exe"):
            root = windows_tasks.parse_task_query(windows_tasks.task_definition(sid, script, "--resume", 1))
        settings = root.find(".//{*}Settings")
        windows_tasks.xml.SubElement(settings, "Enabled").text = "false"
        with patch.object(windows_tasks, "task_identity", return_value=("schtasks", "owned", sid, {})), \
                patch.object(windows_tasks.subprocess, "run") as run, \
                patch.object(windows_tasks, "background_worker_count", return_value=0):
            run.return_value = types.SimpleNamespace(returncode=0, stdout=windows_tasks.xml.tostring(root, encoding="utf-16"))
            with windows_tasks.quiesce_commit_worker("label", script, [script]):
                pass
            self.assertEqual(run.call_count, 1)
            root.find(".//{*}Arguments").text = "custom-worker"
            run.return_value.stdout = windows_tasks.xml.tostring(root, encoding="utf-16")
            with self.assertRaisesRegex(RuntimeError, "customized"):
                with windows_tasks.quiesce_commit_worker("label", script, [script]):
                    self.fail("Must not touch an unrelated task")
            self.assertEqual(run.call_count, 2)

    def test_windows_git_console_patch_round_trip(self):
        source = 'a.spawn(i,["--version"]);a.spawn(this.path,e,t)'
        with unittest.mock.patch.object(install.os, 'name', 'nt'):
            patched = install.transform_git_windows_hide(source)
            self.assertEqual(patched.count('windowsHide:true'), 2)
            self.assertEqual(install.transform_git_windows_hide(patched), patched)
            self.assertEqual(install.transform_git_windows_hide(patched, remove=True), source)
            legacy = ('a.spawn(i,["--version"]/* sweetiebot-git-probe */,{windowsHide:true});'
                      'a.spawn(this.path,e,{/* sweetiebot-git-command */windowsHide:true,...t})')
            self.assertEqual(install.transform_git_windows_hide(legacy), patched)
            self.assertEqual(install.transform_git_windows_hide(legacy, remove=True), source)
        javascript = ('const assert = require("node:assert/strict"); '
                      'const a = {spawn(program,args,opts){return opts;}}; '
                      'const e = ["status"], t = {windowsHide:false,cwd:"repo"}; '
                      'assert.deepEqual((function(){return ' + patched.split(";")[1] +
                      ';}).call({path:"git"}),{windowsHide:true,cwd:"repo"});')
        result = subprocess.run(["node", "-e", javascript], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_windows_background_git_launches_preserve_foreground_passthrough(self):
        import ai_commit
        import background_commit
        import platform_paths
        import sweetiebot_async_commit
        from types import SimpleNamespace
        flag = 0x08000000
        with patch.object(platform_paths.sys, "platform", "win32"), \
             patch.object(subprocess, "CREATE_NO_WINDOW", flag, create=True), \
             patch.object(subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout="ok", stderr="")) as run, \
             patch.object(subprocess, "Popen", return_value=SimpleNamespace(pid=123)) as launch:
            self.assertEqual(platform_paths.background_process_options(creationflags=0x200,
                env={"fixture":"preserved"}), {"creationflags":flag|0x200,"env":{"fixture":"preserved"}})
            self.assertEqual(ai_commit.git_output("status"), "ok")
            self.assertEqual(run.call_args.kwargs["creationflags"], flag)
            self.assertEqual(background_commit.git("status", creationflags=0x200), "ok")
            self.assertEqual(run.call_args.kwargs["creationflags"], flag|0x200)
            background_commit.launch_job("fixture-job", script="fixture-script")
            self.assertEqual(launch.call_args.kwargs["creationflags"], flag)
            sweetiebot_async_commit.command("git", [], "status", capture_output=True)
            self.assertEqual(run.call_args.kwargs["creationflags"], flag)
            sweetiebot_async_commit.command("git", [], "commit", "-m", "foreground")
            self.assertNotIn("creationflags", run.call_args.kwargs)
        with patch.object(platform_paths.sys, "platform", "linux"):
            self.assertEqual(platform_paths.background_process_options(creationflags=7), {"creationflags":7})
            self.assertEqual(platform_paths.background_process_options(), {})


    def test_native_staging_patch_round_trips_both_git_layouts(self):
        marker = "/* sweetiebot-native-staging:start */"
        for index, scm, worktree in [
            ("_indexGroup", "_sourceControl", "_workingTreeGroup"),
            ("indexGroup", "sourceControl", "workingTreeGroup"),
        ]:
            source = (
                'class GitGroups{constructor(scm){this.' + scm + '=scm,'
                'this.' + index + '=this.' + scm + '.createResourceGroup("index","Staged Changes"),'
                'this.' + worktree + '=this.' + scm + '.createResourceGroup("workingTree","Changes")}}'
                'class RepoApi{#r;constructor(r){this.#r=r,this.rootUri=v.Uri.file(this.#r.root),'
                'this.inputBox=new Input(this.#r),this.state=new State(this.#r)}}'
            )
            patched = install.transform_git_staging_groups(source)
            self.assertEqual(patched.count(marker), 2)
            self.assertEqual(install.transform_git_staging_groups(patched), patched)
            self.assertEqual(install.transform_git_staging_groups(patched, remove=True), source)
            subprocess.run(["node", "--check"], input=patched, text=True, check=True)
        self.assertEqual(install.transform_git_staging_groups("unknown build"), "unknown build")
        with self.assertRaisesRegex(ValueError, "Incomplete native staging groups patch"):
            install.transform_git_staging_groups(marker)

    def test_checkout_editor_guard_patches_single_and_batch_opens(self):
        native = (
            'class EditorService{'
            'async openEditor(e,t,n){let a,b=isTyped(e)?t:e.options,rest=0;}'
            'async openEditors(e,t,n){if(n?.validateTrust&&!await this.handleWorkspaceTrust(e))return[];return e;}'
            'extract(){return this.extractEditorResources([])}}'
        )
        patches = install.checkout_editor_edits(native, 'commands')
        self.assertEqual(len(patches), 2)
        for old, new in patches:
            self.assertIn('scmToolkitAllowCheckoutEditor(this,commands,', new)
            native = native.replace(old, new)
        self.assertIn('isTyped(e)?{editor:e}:e', native)
        self.assertIn('filter(Boolean);if(!e.length)return[];', native)

    def test_native_git_repository_limit_tracks_window_and_setting(self):
        installed = install.transform_git_repository_limit(GIT_MODEL_FIXTURE)
        self.assertEqual(install.transform_git_repository_limit(installed), installed)
        self.assertEqual(install.transform_git_repository_limit(installed, remove=True), GIT_MODEL_FIXTURE)
        script = """
const assert = require('node:assert/strict');
const contains = (folder, path) => path === folder || path.startsWith(folder + '/');
const folder = fsPath => ({uri: {scheme: 'file', fsPath}});
const m = null, f = null;
let enabled, settingChanged;
const api = {workspace: {
    workspaceFolders: [folder('/main')],
    getConfiguration: () => ({get: (name, fallback) => enabled ?? fallback}),
    onDidChangeConfiguration: (listener, model) => { settingChanged ??= listener.bind(model); },
}, window: {visibleTextEditors: []}};
""" + installed + """
(async () => {
    const model = new GitModel();
    const roots = () => model.openRepositories.map(entry => entry.repository.root);
    await Promise.all(['/other', '/main/module', '/main'].map(root => model.openRepository(root)));
    assert.deepEqual(roots(), ['/main']);
    enabled = false;
    await model.openRepository('/other');
    assert.deepEqual(roots(), ['/main', '/other']);
    enabled = true;
    settingChanged({affectsConfiguration: () => true});
    assert.deepEqual(roots(), ['/main']);
    api.workspace.workspaceFolders = [folder('/other')];
    await model.onDidChangeWorkspaceFolders({added: [], removed: []});
    await model.openRepository('/main');
    assert.deepEqual(roots(), ['/other']);
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
        # Run the injected Git model code with two independent checkout paths.
        subprocess.run(['node', '-'], input=script, check=True, text=True)

    def test_native_git_repository_limit_preserves_folder_location_switch(self):
        method = 'async onDidChangeWorkspaceFolders({added:e,removed:t}){'
        switch = (
            'let r=this.workspaceFolderRepositories.getFolderLocationSwitches({added:e,removed:t});'
            'if(r){try{await this.applyRepositoryChanges(r)}catch(n){this.logger.warn(n)}return}'
        )
        discovery = 'try{let n=e.filter(c=>!this.getOpenRepository(c.uri));'
        native = GIT_MODEL_FIXTURE.replace(method + 'try{', method + switch + discovery)
        installed = install.transform_git_repository_limit(native)
        self.assertIn(method + switch + 'try{/* sweetiebot-repository-limit:start */', installed)
        self.assertEqual(install.transform_git_repository_limit(installed), installed)
        self.assertEqual(install.transform_git_repository_limit(installed, remove=True), native)

    def test_window_title_uses_single_repository_before_editor_selection(self):
        native = '''class Title {
getWindowTitle(){let e=this.editorService.activeEditor,t=this.contextService.getWorkspace();let v='',p='',b='';return {rootName:v,rootPath:p,rootNameShort:b}}
}
class Context {
initialize(){this._activeRepositoryHistoryItemRefName=derive(r=>this.scmViewService.activeRepository.read(r)?.repository.provider.historyProvider.read(r)?.historyItemRef.read(r)?.name)}
update(r){let u=this.scmViewService.activeRepository.read(r),p=this._activeRepositoryHistoryItemRefName.read(r);return [u?.repository.provider.name,p]}
}'''
        edits = install.window_title_repository_edits(native)
        self.assertEqual(len(edits), 3)
        for before, after in edits:
            native = native.replace(before, after)
        subprocess.run(['node', '-e', '''
const assert=require('node:assert/strict');
const derive=fn=>({read:fn});
''' + native + '''
const title=new Title();
title.editorService={};title.contextService={getWorkspace:()=>({folders:[{name:'repo'}]})};
assert.equal(title.getWindowTitle().rootName,'repo');
let branch='topic', active, visible=[], command;
const repo={provider:{name:'repo',historyProvider:{read:()=>({historyItemRef:{read:()=>({name:branch})}})},statusBarCommands:{read:()=>[command]}}};
const context=new Context();
context.scmViewService={activeRepository:{read:()=>active}};
context._visibleRepositories={read:()=>visible};context.initialize();
assert.deepEqual(context.update(),[undefined,undefined]);
visible=[repo];assert.deepEqual(context.update(),['repo','topic']);
branch='other';assert.deepEqual(context.update(),['repo','other']);
// Git status changes while the graph still points to the old history ref.
command={id:'git.checkout',title:'$(git-branch) next'};
assert.deepEqual(context.update(),['repo','next']);
command.title='$(git-branch-changes) dirty*';assert.deepEqual(context.update(),['repo','dirty']);
command.title='$(git-branch-staged-changes) plus+*+';assert.deepEqual(context.update(),['repo','plus+']);
command.title='$(lock) protected';assert.deepEqual(context.update(),['repo','protected']);
command.title='$(lock) ambiguous+';assert.deepEqual(context.update(),['repo','other']);
command.title='$(git-branch-conflicts) rebase! (Rebasing)';assert.deepEqual(context.update(),['repo','other']);
command.title='$(tag) release';assert.deepEqual(context.update(),['repo','other']);
command={id:'other.checkout',title:'$(git-branch) wrong'};assert.deepEqual(context.update(),['repo','other']);
command={id:'',title:'$(loading~spin) pending'};assert.deepEqual(context.update(),['repo','other']);
visible=[repo,repo];assert.deepEqual(context.update(),[undefined,undefined]);
active={repository:repo};assert.deepEqual(context.update(),['repo','other']);
active=undefined;delete context._visibleRepositories;context._repositories={read:()=>[repo]};
assert.deepEqual(context.update(),['repo','other']);
'''], check=True, capture_output=True, text=True)

    def test_window_title_refreshes_on_startup_and_focus_without_editors(self):
        native = '''class Title {
registerListeners(){this._register(this.configurationService.onDidChangeConfiguration(()=>{}))}
onConfigurationChanged(){}
doUpdateTitle(){let e=this.getFullWindowTitle();if(e!==this.title){let i=getWindow(this.windowId,!0).window;i.document.title=e}}
}'''
        edits = install.window_title_refresh_edits(native)
        self.assertEqual(len(edits), 1)
        transformed = native
        for before, after in edits:
            self.assertEqual(transformed.count(before), 1)
            transformed = transformed.replace(before, after)
        subprocess.run(['node', '-e', '''
const assert=require('node:assert/strict');
const events=new Map(), timers=new Map(), disposables=[];
const win={document:{title:''},addEventListener:(name,fn)=>events.set(name,fn),
 removeEventListener:(name,fn)=>{assert.equal(events.get(name),fn);events.delete(name)},
 setTimeout:(fn,delay)=>{timers.set(delay,fn);return delay},clearTimeout:id=>timers.delete(id)};
function getWindow(id){assert.equal(id,42);return {window:win}}
''' + transformed + '''
let label='()', updates=0;
const title=new Title();
Object.assign(title,{windowId:42,_register:item=>disposables.push(item),
 configurationService:{onDidChangeConfiguration:()=>({dispose(){}})},
 getFullWindowTitle:()=>label,titleUpdater:{schedule(){updates++;title.doUpdateTitle()}}});
title.registerListeners();
assert.deepEqual([...timers.keys()],[0,250,1000,3000]);
timers.get(0)();assert.equal(win.document.title,'()');
label='repo (branch)';timers.get(250)();assert.equal(win.document.title,label);
label='repo (other)';events.get('focus')();assert.equal(win.document.title,label);
disposables.forEach(item=>item.dispose());
assert.equal(events.size,0);assert.equal(timers.size,0);assert.equal(updates,3);
'''], check=True, capture_output=True, text=True)

    def test_live_component_assets_update_without_repatching_workbench(self):
        import hashlib
        with tempfile.TemporaryDirectory() as root:
            app = Path(root)
            base = app / "sweetiebot"
            self.assertTrue(install.sync_live_components(app, check=True))
            self.assertFalse(base.exists(), "--check must not create component assets")
            self.assertTrue(install.sync_live_components(app))
            self.assertFalse(install.sync_live_components(app, check=True))
            manifest = json.loads((base / "manifest.json").read_text())
            self.assertEqual(manifest["schema"], 1)
            spec = manifest["modules"][0]
            self.assertEqual(spec["name"], "codex-file-drag")
            asset = (base / spec["file"]).read_bytes()
            self.assertEqual(hashlib.sha256(asset).hexdigest(), spec["version"])
            (base / spec["file"]).write_text("// modified")
            self.assertTrue(install.sync_live_components(app, check=True))
            self.assertTrue(install.sync_live_components(app))
            self.assertEqual((base / spec["file"]).read_bytes(), asset)
            self.assertTrue(install.sync_live_components(app, remove=True))
            self.assertFalse(base.exists())
            self.assertFalse(install.sync_live_components(app, remove=True, check=True))

    def test_live_components_reject_symlinked_paths(self):
        with tempfile.TemporaryDirectory() as root:
            app = Path(root)
            elsewhere = app / "elsewhere"
            elsewhere.mkdir()
            (app / "sweetiebot").symlink_to(elsewhere, target_is_directory=True)
            with self.assertRaisesRegex(RuntimeError, "symlinked"):
                install.sync_live_components(app)
            self.assertEqual(list(elsewhere.iterdir()), [])

    def test_window_naming_preserves_defaults_and_independent_templates(self):
        native = '''class Title {
initialize(){this.checkTitleVariables(),this.registerListeners()}
registerListeners(){}
onActiveEditorChange(){this.titleIncludesEditorState&&this.activeEditorListeners.add(this.decorationsService.onDidChangeDecorations(()=>this.titleUpdater.schedule()))}
getFullWindowTitle(){let{prefix:e,suffix:t}=this.getTitleDecorations(),i=this.getWindowTitle()||this.productService.nameLong;return i}
doUpdateTitle(){let e=this.getFullWindowTitle();if(e!==this.title){this.title=e;this.onDidChangeEmitter.fire()}}
onConfigurationChanged(e){let t=e.affectsConfiguration("window.title");t&&this.checkTitleVariables(),t&&this.titleUpdater.schedule()}
checkTitleVariables(){let e=this.configurationService.getValue("window.title");typeof e==="string"&&(this.titleIncludesFocusedView=e.includes("${focusedView}"),this.titleIncludesEditorState=e.includes("${activeEditorState}"))}
getWindowTitle(){let z=this.configurationService.getValue("window.title");typeof z!=="string"&&(z="${rootName}");!this.titleIncludesEditorState&&this.accessibilityService.isScreenReaderOptimized()&&this.configurationService.getValue("accessibility.windowTitleOptimized")&&(z+="${separator}${activeEditorState}");return render(z)}isCustomTitleFormat(){return!1}
}'''
        original = workbench_fixture() + native
        patched = install.transform(original, 'base-css', settings=SETTINGS)
        self.assertEqual(install.transform(*patched, settings=SETTINGS), patched)
        self.assertEqual(install.transform(*patched, remove=True), (original, 'base-css'))
        transformed = native
        for before, after in install.window_title_push_edits(native) + install.window_title_naming_edits(native):
            transformed = transformed.replace(before, after)
        subprocess.run(['node', '-e', r'''
            const assert = require('node:assert/strict');
            const values = {'window.title': '${activeEditorShort} — ${appName}'};
            const tokens = {rootName:'repository',activeRepositoryBranchName:'branch',
                activeEditorShort:'file.md',appName:'Code',focusedView:'Explorer',
                separator:' — ',activeEditorState:'Modified'};
            function render(template) {
                return template.replace(/\$\{([^}]+)\}/g, (_, key) => tokens[key] || '');
            }
        ''' + transformed + '''
            let pending = false, scheduled = 0, changes = 0;
            const title = new Title();
            Object.assign(title, {
                configurationService:{getValue:key => values[key]},
                contextKeyService:{getContextKeyValue:() => pending},
                accessibilityService:{isScreenReaderOptimized:() => false},
                productService:{nameLong:'Code'},
                getTitleDecorations:() => ({}),
                registerVariables:() => {},
                titleUpdater:{schedule:() => scheduled++}
                ,onDidChangeEmitter:{fire:() => changes++}
            });
            title.initialize();
            title.doUpdateTitle();
            assert.equal(changes,1);
            assert.equal(title.getWindowTitle(), 'file.md — Code');
            assert.equal(title.getFullWindowTitle(), 'file.md — Code');
            assert.equal(title.isCustomTitleFormat(), false);
            values['sweetiebot.windowHeading']='${rootName} (${activeRepositoryBranchName})';
            title.onConfigurationChanged({affectsConfiguration:key=>key==='sweetiebot.windowHeading'});
            title.doUpdateTitle();
            assert.equal(changes,2,'heading changes refresh the UI even when the native window name stays the same');
            assert.equal(scheduled,1);
            assert.equal(title.getWindowTitle(),'repository (branch)');
            assert.equal(title.getFullWindowTitle(),'file.md — Code');
            assert.equal(title.isCustomTitleFormat(),true);
            values['sweetiebot.windowName']='${rootName} — ${focusedView}';
            title.onConfigurationChanged({affectsConfiguration:key=>key==='sweetiebot.windowName'});
            assert.equal(title.titleIncludesFocusedView,true);
            assert.equal(title.getFullWindowTitle(),'repository — Explorer');
            pending=true;
            assert.equal(title.getWindowTitle(),'repository (branch) — Pushing');
            assert.equal(title.getFullWindowTitle(),'repository — Explorer — Pushing');
            pending=false;
            values['sweetiebot.windowHeading']='';values['sweetiebot.windowName']='';
            assert.equal(title.getWindowTitle(),'file.md — Code');
            assert.equal(title.getFullWindowTitle(),'file.md — Code');
        '''], check=True, capture_output=True, text=True)

    def test_window_naming_preserves_folder_location_updates(self):
        native = '''class Title {
initialize(){this.checkTitleVariables(),this.registerListeners()}
registerListeners(){this._register(this.configurationService.onDidChangeConfiguration(()=>{}))}
onConfigurationChanged(e){let t=e.affectsConfiguration("window.title");t&&this.checkTitleVariables()}
onActiveEditorChange(){this.titleIncludesEditorState&&this.activeEditorListeners.add(this.decorationsService.onDidChangeDecorations(()=>this.titleUpdater.schedule()))}
checkTitleVariables(){let e=this.configurationService.getValue("window.title");this.titleIncludesFocusedView=e.includes("${focusedView}")}
doUpdateTitle(){let e=this.getFullWindowTitle(),t=this.folderLocationInfo,i=t?`${t.uri.toString()}|${t.label}|${t.description??""}|${t.icon?.id??""}`:"",n=i!==this.folderLocationKey;if(this.folderLocationKey=i,e===this.title)n&&this.onDidChangeEmitter.fire();else{let r=e;let a=getWindow(this.windowId,!0).window;a.document.title=r,this.title=e,this.onDidChangeEmitter.fire()}}
getFullWindowTitle(){let{prefix:e,suffix:t}=this.getTitleDecorations(),i=this.getWindowTitle()||this.productService.nameLong;return i}
getWindowTitle(){let z=this.configurationService.getValue("window.title");return z}isCustomTitleFormat(){return!1}
}'''
        original = workbench_fixture() + native
        patched = install.transform(original, 'base-css', settings=SETTINGS)
        self.assertEqual(install.transform(*patched, settings=SETTINGS), patched)
        self.assertEqual(install.transform(*patched, remove=True), (original, 'base-css'))
        transformed = native
        for before, after in (install.window_title_push_edits(native)
                              + install.window_title_naming_edits(native)
                              + install.window_title_refresh_edits(native)):
            self.assertEqual(transformed.count(before), 1)
            transformed = transformed.replace(before, after)
        subprocess.run(['node', '-e', '''
const assert=require('node:assert/strict');
const win={document:{title:''},addEventListener(){},removeEventListener(){},setTimeout(){},clearTimeout(){}};
function getWindow(){return {window:win}}
''' + transformed + '''
const values={'window.title':'native','sweetiebot.windowName':'fixed','sweetiebot.windowHeading':'heading'};
let changes=0;
const title=new Title();
Object.assign(title,{configurationService:{getValue:key=>values[key],onDidChangeConfiguration:()=>({})},
contextKeyService:{getContextKeyValue:()=>false},productService:{nameLong:'Code'},
getTitleDecorations:()=>({}),onDidChangeEmitter:{fire:()=>changes++},
_register(){},registerVariables(){},titleUpdater:{schedule(){}}});
title.initialize();title.doUpdateTitle();assert.equal(changes,1);assert.equal(win.document.title,'fixed');
title.doUpdateTitle();assert.equal(changes,1);
values['sweetiebot.windowHeading']='new heading';title.doUpdateTitle();
assert.equal(changes,2);assert.equal(title.scmToolkitHeading,'new heading');assert.equal(win.document.title,'fixed');
title.folderLocationInfo={uri:{toString:()=>'/repo'},label:'repo'};title.doUpdateTitle();
assert.equal(changes,3);assert.equal(title.folderLocationKey,'/repo|repo||');
title.doUpdateTitle();assert.equal(changes,3);
values['sweetiebot.windowName']='new title';title.doUpdateTitle();assert.equal(changes,4);
assert.equal(win.document.title,'new title');
'''], check=True, capture_output=True, text=True)

    def test_window_naming_preserves_session_workspace_updates(self):
        native = '''class Title {
initialize(){this.checkTitleVariables(),this.registerListeners()}
registerListeners(){this._register(this.configurationService.onDidChangeConfiguration(()=>{}))}
onConfigurationChanged(e){let t=e.affectsConfiguration("window.title");t&&this.checkTitleVariables()}
onActiveEditorChange(){this.titleIncludesEditorState&&this.activeEditorListeners.add(this.decorationsService.onDidChangeDecorations(()=>this.titleUpdater.schedule()))}
checkTitleVariables(){let e=this.configurationService.getValue("window.title");this.titleIncludesFocusedView=e.includes("${focusedView}")}
doUpdateTitle(){let e=this.getFullWindowTitle(),t=this.folderLocationInfo,i=t?`${t.uri.toString()}|${t.label}|${t.description??""}|${t.icon?.id??""}`:"",n=this.sessionWorkspaceTitle,r=`${i}|${n?`${n.label}|${n.icon?.id??""}|${n.color??""}|${n.branch??""}`:""}`,a=r!==this.commandCenterKey;if(this.commandCenterKey=r,e===this.title)a&&this.onDidChangeEmitter.fire();else{let c=e;let l=getWindow(this.windowId,!0).window;l.document.title=c,this.title=e,this.onDidChangeEmitter.fire()}}
getFullWindowTitle(){let{prefix:e,suffix:t}=this.getTitleDecorations(),i=this.getWindowTitle()||this.productService.nameLong;return i}
getWindowTitle(){let z=this.configurationService.getValue("window.title");return z}isCustomTitleFormat(){return!1}
}'''
        original = workbench_fixture() + native
        patched = install.transform(original, 'base-css', settings=SETTINGS)
        self.assertEqual(install.transform(*patched, settings=SETTINGS), patched)
        self.assertEqual(install.transform(*patched, remove=True), (original, 'base-css'))
        transformed = native
        for before, after in (install.window_title_push_edits(native)
                              + install.window_title_naming_edits(native)
                              + install.window_title_refresh_edits(native)):
            self.assertEqual(transformed.count(before), 1)
            transformed = transformed.replace(before, after)
        subprocess.run(['node', '-e', '''
const assert=require('node:assert/strict');
const win={document:{title:''},addEventListener(){},removeEventListener(){},setTimeout(){},clearTimeout(){}};
function getWindow(){return {window:win}}
''' + transformed + '''
const values={'window.title':'native','sweetiebot.windowName':'fixed','sweetiebot.windowHeading':'heading'};
let changes=0;
const title=new Title();
Object.assign(title,{configurationService:{getValue:key=>values[key],onDidChangeConfiguration:()=>({})},
contextKeyService:{getContextKeyValue:()=>false},productService:{nameLong:'Code'},
getTitleDecorations:()=>({}),onDidChangeEmitter:{fire:()=>changes++},
_register(){},registerVariables(){},titleUpdater:{schedule(){}}});
title.initialize();title.doUpdateTitle();assert.equal(changes,1);assert.equal(win.document.title,'fixed');
title.doUpdateTitle();assert.equal(changes,1);
values['sweetiebot.windowHeading']='new heading';title.doUpdateTitle();
assert.equal(changes,2);assert.equal(title.scmToolkitHeading,'new heading');assert.equal(win.document.title,'fixed');
title.folderLocationInfo={uri:{toString:()=>'/repo'},label:'repo'};title.doUpdateTitle();
assert.equal(changes,3);assert.equal(title.commandCenterKey,'/repo|repo|||');
title.doUpdateTitle();assert.equal(changes,3);
title.sessionWorkspaceTitle={label:'Session',icon:{id:'folder'},color:'blue',branch:'topic'};
title.doUpdateTitle();assert.equal(changes,4);
assert.equal(title.commandCenterKey,'/repo|repo|||Session|folder|blue|topic');
title.doUpdateTitle();assert.equal(changes,4);
title.sessionWorkspaceTitle.branch='other';title.doUpdateTitle();assert.equal(changes,5);
assert.equal(title.commandCenterKey,'/repo|repo|||Session|folder|blue|other');
values['sweetiebot.windowName']='new title';title.doUpdateTitle();assert.equal(changes,6);
assert.equal(win.document.title,'new title');
'''], check=True, capture_output=True, text=True)

    def test_window_push_title_is_reversible_and_tracks_context(self):
        title = (
            'this.checkTitleVariables(),this.registerListeners();'
            'getFullWindowTitle(){let{prefix:e,suffix:t}=this.getTitleDecorations(),'
            'i=this.getWindowTitle()||this.productService.nameLong;return i}'
        )
        original = workbench_fixture() + title
        patched = install.transform(original, 'base-css', settings=SETTINGS)
        self.assertEqual(install.transform(*patched, settings=SETTINGS), patched)
        self.assertEqual(install.transform(*patched, remove=True), (original, 'base-css'))
        transformed = title
        for before, after in install.window_title_push_edits(title):
            transformed = transformed.replace(before, after)
        method = transformed.split(';getFullWindowTitle()', 1)[1]
        subprocess.run(['node', '-e', '''
            const assert = require('node:assert/strict');
            let pending = false;
            const title = {
                getTitleDecorations: () => ({}),
                getWindowTitle: () => 'repository (branch)',
                contextKeyService: {getContextKeyValue(key) {
                    assert.equal(key, 'sweetiebot.pushPending'); return pending;
                }},
                productService: {nameLong: 'Code'},
                configurationService: {getValue: () => ''},
                getFullWindowTitle() ''' + method + '''
            };
            assert.equal(title.getFullWindowTitle(), 'repository (branch)');
            pending = true;
            assert.equal(title.getFullWindowTitle(), 'repository (branch) — Pushing');
            pending = false;
            assert.equal(title.getFullWindowTitle(), 'repository (branch)');
        '''], check=True, capture_output=True, text=True)

    def test_implicit_title_status_refreshes_after_external_commit(self):
        listener = (
            'this.titleIncludesEditorState&&this.activeEditorListeners.add('
            'this.decorationsService.onDidChangeDecorations(()=>this.titleUpdater.schedule()))'
        )
        original = workbench_fixture() + listener
        patched = install.transform(original, 'base-css', settings=SETTINGS)
        self.assertEqual(install.transform(*patched, settings=SETTINGS), patched)
        self.assertEqual(install.transform(*patched, remove=True), (original, 'base-css'))
        _, after = install.window_title_status_edits(listener)[0]
        # The accessibility-generated suffix uses decorations even when the
        # explicit title template does not include activeEditorState.
        subprocess.run(['node', '-e', '''
            const assert = require('node:assert/strict');
            let onDecoration, scheduled = 0, disposed = false;
            const subscriptions = [];
            const service = {
                titleIncludesEditorState: false,
                activeEditorListeners: {add(subscription) {
                    assert.equal(typeof subscription.dispose, 'function');
                    subscriptions.push(subscription);
                }},
                decorationsService: {onDidChangeDecorations(callback) {
                    onDecoration = callback;
                    return {dispose() {disposed = true;}};
                }},
                titleUpdater: {schedule() {scheduled++;}}
            };
        ''' + f'function subscribe() {{{after}}}; subscribe.call(service);' + '''
            assert.equal(typeof onDecoration, 'function');
            onDecoration(); // Git decoration cleared after the external commit.
            assert.equal(scheduled, 1);
            subscriptions.forEach(subscription => subscription.dispose());
            assert.equal(disposed, true);
        '''], check=True, capture_output=True, text=True)

    def test_title_status_rejects_changed_or_ambiguous_native_listener(self):
        listener = (
            'this.titleIncludesEditorState&&this.activeEditorListeners.add('
            'this.decorationsService.onDidChangeDecorations(()=>this.titleUpdater.schedule()))'
        )
        with self.assertRaisesRegex(ValueError, 'window title status listener'):
            install.window_title_status_edits('checkTitleVariables(){}')
        with self.assertRaisesRegex(ValueError, 'ambiguous'):
            install.window_title_status_edits(listener + listener)

    def test_native_status_scheduling_is_fast_and_reversible(self):
        original = ('class Repository{async updateWhenIdleAndWait(){await this.whenIdleAndFocused(),'
                    'await this.status(),await pause(5e3)}}'
                    'decorate([debounce(1e3)],Repository.prototype,"eventuallyUpdateWhenIdleAndWait",1)')
        installed = install.transform_git_refresh(original)
        self.assertEqual(install.transform_git_refresh(installed), installed)
        self.assertEqual(install.transform_git_refresh(installed, remove=True), original)
        # Exercise the transformed scheduling hooks; preserve idle-before-status ordering.
        subprocess.run(['node', '-e', '''
            const assert = require('node:assert/strict');
            const events=[];
            const pause=async ms=>events.push(ms);
            const debounce=ms=>{assert.equal(ms,100);return ()=>{}};
            const decorate=()=>{};
        ''' + installed + '''
            const repo=new Repository();
            repo.whenIdleAndFocused=async()=>events.push('idle');
            repo.status=async()=>events.push('status');
            repo.updateWhenIdleAndWait().then(()=>assert.deepEqual(events,['idle','status',250]));
        '''], check=True, capture_output=True, text=True)
        with self.assertRaisesRegex(ValueError, 'Unsupported native Git status'):
            install.transform_git_refresh(original.replace('debounce(1e3)', 'debounce(2e3)'))
        with self.assertRaisesRegex(ValueError, 'Unsupported native Git status'):
            install.transform_git_refresh(original + original)
        with self.assertRaisesRegex(ValueError, 'Incomplete fast Git status'):
            install.transform_git_refresh(installed.replace('/* sweetiebot-fast-status:end */', '', 1))

    def test_native_history_refs_are_replayed_when_a_worktree_reattaches(self):
        original = GIT_HISTORY_FIXTURE
        installed = install.transform_git_history_attach(original)
        self.assertEqual(install.transform_git_history_attach(installed), installed)
        self.assertEqual(install.transform_git_history_attach(installed, remove=True), original)
        for source, warm_refs in ((original, []), (installed, ['existing-head'])):
            subprocess.run(['node', '-'], text=True, check=True, input=source + '''
                const assert = require('node:assert/strict');
                const refs = [];
                const historyProvider = new GitHistoryProvider();
                new GitSourceControl({ historyProvider }, ref => refs.push(ref));
                assert.deepEqual(refs, [], 'Wait for a cold provider to discover HEAD');
                historyProvider.update('existing-head');
                assert.deepEqual(refs, ['existing-head'], 'Keep forwarding ordinary changes');
                const reattachedRefs = [];
                new GitSourceControl({ historyProvider }, ref => reattachedRefs.push(ref));
                assert.deepEqual(reattachedRefs, ''' + json.dumps(warm_refs) + ''');
                historyProvider.update('next-head');
                assert.equal(reattachedRefs.at(-1), 'next-head');
            ''')

    def test_native_remote_errors_stay_in_git_output(self):
        original = (
            'function command(e,a){return telemetry.sendTelemetryEvent("git.command",{command:e}),'
            'a.catch(c=>{let l={modal:!0};notifications.push(c.message)})}'
        )
        installed = install.transform_git_offline_notifications(original)
        self.assertEqual(install.transform_git_offline_notifications(installed), installed)
        self.assertEqual(install.transform_git_offline_notifications(installed, remove=True), original)
        subprocess.run(['node', '-'], text=True, check=True, input=installed + '''
const assert = require('node:assert/strict');
const telemetry = {sendTelemetryEvent() {}};
const notifications = [];
(async () => {
    const dns = {message: 'Git error', stderr: 'fatal: Could not resolve host: github.com'};
    for (const operation of ['git.push', 'git.fetchAll', 'git.sync', '_git.fetchRepository']) {
        await command(operation, Promise.reject(dns));
    }
    assert.deepEqual(notifications, []);
    await command('git.push', Promise.reject({message: 'Authentication failed'}));
    await command('git.commit', Promise.reject(dns));
    assert.deepEqual(notifications, ['Authentication failed', 'Git error']);
})().catch(error => { console.error(error); process.exitCode = 1; });
''')

    def test_native_push_handoff_is_reversible(self):
        original = ('class Repository{async commit(e,t=Object.create(null)){let r=[...this.indexGroup.resourceStates.map(o=>o.resourceUri.fsPath)];'
                    'let x=api.workspace.getConfiguration("git",api.Uri.file(this.root));}'
                    'async _push(e,t,r=!1,n=!1,o,a=!1){return this.repository.push(e,t,r,n,o,a)}}')
        installed = install.transform_git_background(original)
        self.assertIn('sweetiebot.queuePush', installed)
        self.assertIn('if(!n&&!o&&!a)', installed)
        self.assertIn('sweetiebot-protected-push-fallback:start', installed)
        self.assertIn('throw new Error("Sensitive content protection is unavailable for this native Git push.")', installed)
        self.assertEqual(install.transform_git_background(installed), installed)
        self.assertEqual(install.transform_git_background(installed, remove=True), original)

    def test_native_push_retries_only_the_confirmed_review(self):
        original = (
            'class Repository{async commit(e,t=Object.create(null)){'
            'let r=[...this.indexChanges.map(o=>o.resourceUri.fsPath)];'
            'let x=api.workspace.getConfiguration("git",api.Uri.file(this.root));}'
            'async push(ref){let a=["push"];a.push("origin",ref);'
            'try{await this.exec(a,{env:{GIT_HTTP_USER_AGENT:this.git.userAgent}})}catch(e){throw e}}}'
        )
        installed = install.transform_git_background(original)
        self.assertEqual(install.transform_git_background(installed), installed)
        self.assertEqual(install.transform_git_background(installed, remove=True), original)
        script = r"""
const assert = require('node:assert/strict');
const reviewId = 'a'.repeat(64);
const events = [];
let approve, failures, includeReview;
const api = {Uri: {file: path => path}, commands: {async executeCommand(command, ...args) {
    events.push([command, ...args]);
    switch (command) {
      case 'sweetiebot.prepareProtectedPush':
        return {directory: 'lease-' + events.length, args: ['--protected', ...args[1]],
            attempt: String(events.length).padStart(32, '0')};
      case 'sweetiebot.confirmProtectedPushRetry':
        assert.equal(args[2], reviewId);
        assert.equal(args[3], events.find(e => e[0] === 'exec')[2].SWEETIEBOT_NATIVE_PUSH_ATTEMPT);
        return approve ? reviewId : undefined;
    }
}}};
SOURCE
const repository = new Repository();
repository.root = '/fixture';
repository.git = {path: '/git', userAgent: 'fixture-vscode'};
repository.exec = async (args, {env}) => {
    events.push(['exec', args, env]);
    if (failures-- > 0) throw {stderr: 'Sweetiebot sensitive content protection blocked publication'
        + (includeReview ? '\nSweetiebot push review: ' + reviewId + '\n' : '')};
};

(async () => {
    approve = true;
    failures = 1;
    includeReview = true;
    await repository.push('HEAD:refs/heads/topic');
    assert.deepEqual(events.map(e => e[0]), [
        'sweetiebot.prepareProtectedPush', 'exec', 'sweetiebot.releaseProtectedPush',
        'sweetiebot.confirmProtectedPushRetry', 'sweetiebot.prepareProtectedPush',
        'exec', 'sweetiebot.releaseProtectedPush',
    ]);
    assert.deepEqual(events[1][1], events[5][1], 'Both attempts use the original push arguments');
    assert.equal(events[5][2].GIT_HTTP_USER_AGENT, 'fixture-vscode');
    assert.equal(events[5][2].SWEETIEBOT_EXPECTED_PUSH_REVIEW, reviewId);
    assert.equal(events[5][2].SWEETIEBOT_NATIVE_PUSH_ATTEMPT, events[1][2].SWEETIEBOT_NATIVE_PUSH_ATTEMPT);
    for (const [confirmed, blocked, recorded, attempts] of [
        [false, 1, true, 1], [true, 2, true, 2], [true, 1, false, 1],
    ]) {
        events.length = 0;
        approve = confirmed;
        failures = blocked;
        includeReview = recorded;
        await assert.rejects(repository.push('HEAD:refs/heads/topic'), /blocked publication/);
        assert.equal(events.filter(e => e[0] === 'exec').length, attempts);
        assert.equal(events.filter(e => e[0] === 'sweetiebot.confirmProtectedPushRetry').length, recorded ? 1 : 0);
        assert.equal(events.filter(e => e[0] === 'sweetiebot.reviewSensitivePush').length, 0);
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
""".replace('SOURCE', installed)
        subprocess.run(['node', '-e', script], check=True)

    def test_native_undo_handoff_is_reversible(self):
        original = (
            'class Repository{async commit(e,t=Object.create(null)){let r=[...this.indexGroup.resourceStates.map(o=>o.resourceUri.fsPath)];'
            'let x=api.workspace.getConfiguration("git",api.Uri.file(this.root));}'
            'async undoCommit(e){let r=await e.getCommit("HEAD");await e.reset("HEAD~");e.inputBox.value=r.message}}'
        )
        installed = install.transform_git_background(original)
        self.assertIn('api.commands.executeCommand("sweetiebot.undoPendingCommit",api.Uri.file(e.root),r.hash)', installed)
        self.assertIn('await e.status();return;', installed)
        self.assertEqual(install.transform_git_background(installed), installed)
        self.assertEqual(install.transform_git_background(installed, remove=True), original)

    def test_native_commit_handoff_captures_both_push_command_names(self):
        import subprocess
        original = 'class Repository{async commit(e,t=Object.create(null)){let r=[...this.indexGroup.resourceStates.map(o=>o.resourceUri.fsPath)];let x=api.workspace.getConfiguration("git",api.Uri.file(this.root));this.nativePostCommitCommand=t.postCommitCommand;return "native"}}'
        installed = install.transform_git_background(original)
        self.assertNotIn('durableBackgroundCommits', installed)
        self.assertIn('all:t.all', installed)
        self.assertNotIn('!t.all', installed)
        self.assertEqual(install.transform_git_background(installed), installed)
        self.assertEqual(install.transform_git_background(installed, remove=True), original)
        script = """
const assert = require('node:assert/strict');
const requests=[];
const preferenceRequests=[];
let pushDefault = false;
let preferenceFailure = false;
let hasCompanion = true;
let result = {queued: true};
const api = {
    Uri: {file: path => path},
    extensions: {getExtension: id => hasCompanion && id === 'pony-factor.sweetiebot-scm'},
    workspace: {isTrusted: true, getConfiguration: () => undefined},
    commands: {async executeCommand(id, root, options) {
        if (id === 'sweetiebot.pushAfterCommit') {
            preferenceRequests.push(root);
            if (preferenceFailure) throw new Error('Push preference unavailable');
            return root === '/test' || pushDefault;
        }
        assert.equal(id, 'sweetiebot.queueCommit');
        requests.push(options);
        return result;
    }}
};
SOURCE
(async()=>{for(const push of ['push','git.push']){
 const repo=new Repository();repo.root='/test';repo.inputBox={};repo.getInputTemplate=async()=>'';
 await repo.commit('Captured',{postCommitCommand:push});assert.equal(requests.at(-1).push,true);
}const repo=new Repository();repo.root='/test';repo.inputBox={};repo.getInputTemplate=async()=>'';repo.indexGroup={resourceStates:[]};
assert.equal(await repo.commit('special',{amend:true}),'native');assert.equal(requests.length,2);
assert.equal(requests[0].onlyIfPending, undefined);
assert.equal(await repo.commit('Local', {postCommitCommand: null}), undefined);
assert.equal(requests.at(-1).message, 'Local');
assert.equal(requests.at(-1).push, false);
assert.equal(await repo.commit('', {postCommitCommand: 'git.push'}), undefined);
assert.equal(requests.at(-1).message, '');
assert.equal(requests.at(-1).push, true);
assert.equal(await repo.commit('Empty', {empty: true}), 'native');
repo.mergeInProgress = true;
assert.equal(await repo.commit('Merge', {}), 'native');
repo.mergeInProgress = false;
repo.cherryPickInProgress = true;
assert.equal(await repo.commit('Cherry-pick', {}), 'native');
repo.cherryPickInProgress = false;
hasCompanion = false;
assert.equal(await repo.commit('Without companion', {}), 'native');
hasCompanion = true;
repo._operations = {isRunning: kind => kind === 'Commit'};
assert.equal(await repo.commit('Duplicate',{}),undefined);
assert.equal(requests.length,4,'Special modes and duplicate clicks must not enqueue');
repo._operations = undefined;
result = {queued: false, pushAfterCommit: false};
assert.equal(await repo.commit('Local fallback',{postCommitCommand:'git.push'}), 'native');
assert.equal(repo.nativePostCommitCommand, null);
result = {queued: false, pushAfterCommit: true};
assert.equal(await repo.commit('Push fallback',{postCommitCommand:null}), 'native');
assert.equal(repo.nativePostCommitCommand, 'git.push');
assert.deepEqual(preferenceRequests, [], 'explicit queue results bypass preference lookup');
result = {queued: false};
assert.equal(await repo.commit('Remembered checkout', {postCommitCommand:'push'}), 'native');
assert.equal(repo.nativePostCommitCommand, 'git.push');
repo.root = '/new-checkout';
assert.equal(await repo.commit('Unchecked checkout', {postCommitCommand:'push'}), 'native');
assert.equal(repo.nativePostCommitCommand, null);
pushDefault = true;
assert.equal(await repo.commit('Inherited opt-in', {postCommitCommand:'push'}), 'native');
assert.equal(repo.nativePostCommitCommand, 'git.push');
assert.equal(await repo.commit('Explicit local fallback', {postCommitCommand:null}), 'native');
assert.equal(repo.nativePostCommitCommand, null);
preferenceFailure = true;
assert.equal(await repo.commit('Preference lookup failed', {postCommitCommand:'push'}), 'native');
assert.equal(repo.nativePostCommitCommand, null);
assert.deepEqual(preferenceRequests, ['/test', '/new-checkout', '/new-checkout', '/new-checkout']);
})().catch(e=>{console.error(e);process.exitCode=1});
""".replace('SOURCE', installed)
        subprocess.run(['node', '-e', script], check=True, capture_output=True)

    def test_native_commit_handoff_uses_detached_repository_draft(self):
        import subprocess
        original = (
            'class Repository{async commit(e,t=Object.create(null)){'
            'let r=[...this.indexChanges.map(o=>o.resourceUri.fsPath)];'
            'let x=api.workspace.getConfiguration("git",api.Uri.file(this.root));return "native"}}'
        )
        installed = install.transform_git_background(original)
        self.assertEqual(install.transform_git_background(installed), installed)
        self.assertEqual(install.transform_git_background(installed, remove=True), original)
        script = """
const assert = require('node:assert/strict');
const api = {
    Uri: {file: path => path},
    extensions: {getExtension: () => true},
    workspace: {isTrusted: true, getConfiguration() {}},
    commands: {async executeCommand(id, root, options) {
        assert.equal(id, 'sweetiebot.queueCommit');
        assert.equal(options.message, '');
        return {queued: true};
    }}
};
SOURCE
(async () => {
    const repo = new Repository();
    repo.root = '/test';
    repo.inputBoxValue = 'draft';
    repo.getInputTemplate = async () => 'template';
    assert.equal(await repo.commit('', {}), undefined);
    assert.equal(repo.inputBoxValue, 'template');
})().catch(error => { console.error(error); process.exitCode = 1; });
""".replace('SOURCE', installed)
        subprocess.run(['node', '-e', script], check=True, capture_output=True)

if __name__ == "__main__":
    unittest.main()
