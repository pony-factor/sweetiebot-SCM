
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

import re
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import install

import codex_usage


FIXTURE = '''function label(e){return (0,R.jsx)(Thing,{id:`composer.mode.local`,rateLimit:limit})}function next(){}
let{data:d}=query(options),u=d===void 0?null:d,plan=u?.plan_type;
className:`hidden in-data-[composer-placement=home]:inline`,children:(0,R.jsx)(label,{...props.localShort})
reset=stamp==null?null:format(stamp),cache[0]=bucket.resetsAt;
(0,R.jsx)(Thing,{title:reset,className:`reset`,children:reset});'''


ASYNC_FIXTURE = """
export const __webpack_modules__={utility(e,t,o){o.d(t,{ComposerUtilityBar:()=>composer});
function summary(){let {data:w}=(0,d.Ul)(usage.Ix),v=void 0===w?null:w,y=v?.plan_type;
return (0,n.jsx)(Heading,{id:"composer.mode.rateLimit.heading"});}
function selection(){let{activeMode:g}=(0,tw.c)(f);return g;}
let composer=(0,u.memo)(function(e){let{conversationId:et}=e;let usage=false;return (0,n.jsx)(native.Trigger,{"aria-label":label,"data-composer-navigation-target":"run-location",categoryLabel:null,collapse:"xs",icon:glyph,indicator:"chevron",value:location,valueClassName:"max-w-40"});});
function bucket(stamp,p){let t,h=[];t=null==stamp?null:(0,format.reset)(stamp),h[0]=p.resetsAt;return t;}
}};
"""


class CodexUsageTests(unittest.TestCase):
    def test_async_utility_bundle_uses_native_query_and_preserves_run_location(self):
        with TemporaryDirectory() as directory:
            chunks = Path(directory) / 'webview/assets/async'
            chunks.mkdir(parents=True)
            (chunks / 'locale.js').write_text('const labels={"composer.mode.rateLimit.heading":"Usage remaining"};')
            bundle = chunks / '123.hash.js'
            bundle.write_text(ASYNC_FIXTURE)
            [(path, original, patched)] = codex_usage.patch_files(
                directory, pie_indicator=True, reset_time_pie=True
            )
        self.assertEqual(path, bundle)
        self.assertEqual(original, ASYNC_FIXTURE)
        self.assertIn('(0,d.Ul)(usage.Ix)?.data;', patched)
        self.assertIn('(0,tw.c)(scmToolkitUsageProps.conversationId)?.activeMode?.settings?.model', patched)
        self.assertIn('return scmToolkitUsagePercent==null?scmToolkitUsageProps.fallback:', patched)
        self.assertIn('scm-toolkit-usage-meter', patched)
        self.assertIn('"aria-label":label,"data-composer-navigation-target":"run-location"', patched)
        self.assertIn('fallback:glyph,conversationId:et}),indicator:"chevron",value:location', patched)
        self.assertIn('const scmToolkitPreserveRunLocation = true', patched)
        self.assertIn('"reset-at":p.resetsAt,"window-minutes":p.windowDurationMins,"show-pie":"true"', patched)
        self.assertEqual(codex_usage.transform(
            patched, pie_indicator=True, reset_time_pie=True, model_bridge=True), patched)
        self.assertEqual(codex_usage.transform(patched, enabled=False), original)
        self.assertEqual(codex_usage.transform(patched, reset_countdown=False), original)
        hidden = codex_usage.transform(
            patched, hide_reset_times=True, pie_indicator=True, model_bridge=True)
        self.assertIn('t=null,h[0]=p.resetsAt', hidden)
        self.assertNotIn('"show-pie":"true"', hidden)
        checked = subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                                 text=True, capture_output=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_async_direct_calls_in_windows_bundle(self):
        source = (ASYNC_FIXTURE.replace("(0,tw.c)(f)", "tw.c(f)")
                  .replace("(0,d.Ul)(usage.Ix)", "d.Ul(usage.Ix)")
                  .replace("(0,format.reset)(stamp)", "format.reset(stamp)"))
        patched = codex_usage.transform(source, pie_indicator=True, model_bridge=True)
        self.assertIn("tw.c(scmToolkitUsageProps.conversationId)", patched)
        self.assertIn("d.Ul(usage.Ix)?.data", patched)
        self.assertIn("scm-toolkit-menu-reset", patched)
        self.assertEqual(codex_usage.transform(patched, enabled=False), source)

    def test_async_model_bridge_captures_code_setting_for_external_model(self):
        patched = codex_usage.transform(
            ASYNC_FIXTURE, pie_indicator=False, reset_countdown=False, model_bridge=True)
        checked = subprocess.run(['node', '--input-type=module'], input=f'''
            import assert from 'node:assert/strict';
            const tw = {{c: () => ({{activeMode: {{settings: {{
                model: 'ollama/qwen2.5:7b', reasoningEffort: 'high'
            }}}}}})}};
            const n = {{jsx: (tag, props) => typeof tag === 'function' ? tag(props) : ({{tag, props}})}};
            const u = {{memo: component => component}};
            const native = {{Trigger: 'trigger'}};
            const label = 'Run location';
            const location = 'local';
            const glyph = {{icon: 'native'}};
            {patched.split(codex_usage.START, 1)[0]}
            const exports = {{}};
            __webpack_modules__.utility(null, exports, {{d: Object.assign}});
            const composer = exports.ComposerUtilityBar();
            const rendered = composer({{conversationId: 'chat'}});
            assert.equal(rendered.tag, 'trigger');
            assert.deepEqual({{...globalThis.scmToolkitActiveCodexModels}}, {{
                chat: {{model: 'ollama/qwen2.5:7b', effort: 'high'}},
            }});
            assert.equal(globalThis.scmToolkitActiveCodexModel.conversationId, 'chat');
            assert.equal(globalThis.scmToolkitActiveCodexModel.model, 'ollama/qwen2.5:7b');
        ''', text=True, capture_output=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_async_usage_icon_renders_before_usage_query_is_available(self):
        patched = codex_usage.transform(ASYNC_FIXTURE, pie_indicator=True)
        checked = subprocess.run(['node', '--input-type=module'], input=f'''
            import assert from 'node:assert/strict';
            let queryResult;
            const d = {{Ul: (key) => {{
                assert.equal(key, 'usage');
                return queryResult;
            }}}};
            const usage = {{Ix: 'usage'}};
            const tw = {{c: () => ({{activeMode: {{settings: {{model: 'gpt-6.2-sol'}}}}}})}};
            const n = {{jsx: (tag, props) => typeof tag === 'function' ? tag(props) : ({{tag, props}})}};
            const u = {{memo: (component) => component}};
            const native = {{Trigger: 'trigger'}};
            const label = 'Run location';
            const location = 'local';
            const scmToolkitRemainingUsage = (data, model) => model === 'gpt-6.2-sol' ? data?.remaining : null;
            const scmToolkitWeeklyRemainingUsage = (data, model) => model === 'gpt-6.2-sol' ? data?.weekly : null;
            const glyph = {{icon: 'native'}};
            {patched.split(codex_usage.START, 1)[0]}
            const exports = {{}};
            __webpack_modules__.utility(null, exports, {{d: Object.assign}});
            const composer = exports.ComposerUtilityBar();
            assert.equal(composer({{conversationId: 'chat'}}).props.icon, glyph);
            queryResult = {{data: {{remaining: 0, weekly: 71}}}};
            assert.deepEqual(composer({{conversationId: 'chat'}}).props.icon, {{
                tag: 'scm-toolkit-usage-meter', props: {{percent: 0, 'weekly-percent': 71}},
            }});
        ''', text=True, capture_output=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_async_api_key_label_only_replaces_the_local_laptop(self):
        fixture = ASYNC_FIXTURE.replace('function summary()', 'var d=o("reader");function summary()')
        fixture = fixture.replace('let usage=false;return', (
            'let cache=[],selected;'
            'e.remote?(selected=remoteIcon):(selected=(0,n.jsx)("icon",{asset:laptop.asset}),'
            'cache[0]=selected);let glyph=selected;return'
        ))
        with TemporaryDirectory() as directory:
            chunks = Path(directory) / 'webview/assets/async'
            chunks.mkdir(parents=True)
            (chunks / 'utility.js').write_text(fixture)
            (chunks / 'auth.js').write_text(
                'const modules={auth(e,t,n){n.d(t,{chatGptAuthenticatedAccountId$:()=>state.id,'
                'PO:()=>state.PO,})}};')
            [(path, original, patched)] = codex_usage.patch_files(
                directory, pie_indicator=False, reset_countdown=False, cloud_tasks=True)
        self.assertEqual(codex_usage.transform(patched, enabled=False), original)
        self.assertEqual(codex_usage.transform(
            patched, reset_countdown=False, cloud_tasks=True, auth_signal=('auth', 'PO'),
            model_bridge=True), patched)
        checked = subprocess.run(['node', '--input-type=module'], input=f'''
            import assert from 'node:assert/strict';
            let auth;
            const load = id => ({{
                auth: {{PO: 'auth status'}},
                reader: {{Ul: signal => {{
                    assert.equal(signal, 'auth status');
                    return auth;
                }}}},
            }})[id];
            load.d = Object.assign;
            const n = {{jsx: (tag, props) => typeof tag === 'function' ? tag(props) : ({{tag, props}})}};
            const u = {{memo: component => component}};
            const tw = {{c: () => ({{activeMode: {{settings: {{model: 'gpt-6.2-sol'}}}}}})}};
            const native = {{Trigger: 'trigger'}};
            const laptop = {{asset: Symbol('laptop')}};
            const remoteIcon = {{props: {{asset: Symbol('remote')}}}};
            const label = 'Run location';
            const location = 'Native location';
            {patched.split(codex_usage.START, 1)[0]}
            const exports = {{}};
            __webpack_modules__.utility(null, exports, load);
            const composer = exports.ComposerUtilityBar();
            for (auth of [undefined, {{authMethod: 'chatgpt'}}, {{authMethod: 'amazonBedrock'}}]) {{
                const local = composer({{}}).props;
                assert.equal(local.value, null);
                assert.equal(local.indicator, 'none');
                assert.deepEqual(local.style, {{paddingInlineEnd: 0}});
                assert.equal(local.icon.props.asset, laptop.asset);
                assert.equal(local['aria-label'], label);
            }}
            auth = {{authMethod: 'apikey'}};
            const local = composer({{}}).props;
            assert.equal(local.value, 'API on');
            assert.equal(local.icon.tag, 'svg');
            assert.equal(local['aria-label'], 'API on. Select where to run the chat');
            assert.equal(local['data-composer-navigation-target'], 'run-location');
            assert.equal(local.indicator, 'chevron');
            assert.equal(local.style, undefined);
            const remote = composer({{remote: true}}).props;
            assert.equal(remote.value, location);
            assert.equal(remote.indicator, 'chevron');
            assert.equal(remote.icon, remoteIcon);
        ''', text=True, capture_output=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_usage_meter_and_native_local_mode_are_reversible(self):
        original = FIXTURE + '''function mode(e){let t=cache(3),{composerMode:n,setComposerMode:r}=e,[open,setOpen]=(0,React.useState)(false);return n}'''
        for cloud in (False, True):
            patched = codex_usage.transform(original, pie_indicator=True, cloud_tasks=cloud)
            self.assertIn('jsx)(`scm-toolkit-usage-meter`,{percent,"weekly-percent":scmToolkitWeeklyRemainingUsage(usage)??"unavailable"})', patched)
            self.assertIn('e=scmToolkitLocalComposerProps(e,React.useEffect);', patched)
            self.assertIn(f'const scmToolkitCloudTasks = {str(cloud).lower()}', patched)
            self.assertEqual(codex_usage.transform(patched, pie_indicator=True, cloud_tasks=cloud), patched)
            self.assertEqual(codex_usage.transform(patched, enabled=False), original)
        with self.assertRaisesRegex(ValueError, 'native execution mode controls'):
            codex_usage.transform(original.replace('React.useState', 'React.futureState'), pie_indicator=True)

    def test_local_usage_menu_renders_its_native_contents_directly(self):
        original = FIXTURE + """
function summary(){let heading={id:`composer.mode.rateLimit.heading`},panel;panel=(0,R.jsx)(Submenu,{trigger:row,children:body});return panel}
const trigger={"aria-label":label,"data-composer-navigation-target":`run-location`,categoryLabel:null,collapse:`xs`,icon:glyph,indicator:`chevron`,value:label,valueClassName:`max-w-40`};
let usage=available&&(0,R.jsx)(summary,{rateLimits:limits,activeLimitName:active,planType:plan,selectedModel:model});
const menu={className:`flex max-w-78 min-w-[175px] flex-col`,children:[heading,local,remote,worktree,start,divider,footer]};
"""
        local = codex_usage.transform(original, pie_indicator=True)
        self.assertIn('"aria-label":`Usage remaining`', local)
        self.assertIn('"data-scm-toolkit-direct-usage":true', local)
        self.assertIn('panel=(body)', local)
        self.assertIn('min-w-[175px] flex-col`,children:usage', local)
        self.assertEqual(codex_usage.transform(local, pie_indicator=True), local)
        cloud = codex_usage.transform(local, pie_indicator=True, cloud_tasks=True)
        self.assertIn('children:[heading,local,remote,worktree,start,divider,footer]', cloud)
        self.assertIn('panel=(0,R.jsx)(Submenu', cloud)
        self.assertNotIn('"data-scm-toolkit-direct-usage":true', cloud)
        self.assertEqual(codex_usage.transform(cloud, enabled=False), original)

    def test_combined_usage_and_reset_patches_parse_as_es_module(self):
        original = """function label(e){return (0,R.jsx)(Thing,{id:`composer.mode.local`,rateLimit:limit})}function next(){}
let{data:d}=query(options),u=d===void 0?null:d,plan=u?.plan_type;
const home={className:`hidden in-data-[composer-placement=home]:inline`,children:(0,R.jsx)(label,{...props.localShort})};
let reset,cache=[null];reset=stamp==null?null:format(stamp),cache[0]=bucket.resetsAt;
(0,R.jsx)(Thing,{title:reset,className:`reset`,children:reset});"""
        for pie in (False, True):
            with self.subTest(pie=pie):
                usage = codex_usage.transform(original, hide_reset_times=True, pie_indicator=pie, reset_countdown=False)
                combined = install.transform_codex(usage, hide_reset_times=True, sticker_enabled=False)
                checked = subprocess.run(['node', '--input-type=module', '--check'], input=combined,
                                         text=True, capture_output=True)
                self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_reset_customizations_are_idempotent_and_reversible(self):
        for hide in (False, True):
            with self.subTest(hide=hide):
                patched = codex_usage.transform(FIXTURE, hide_reset_times=hide)
                self.assertEqual(codex_usage.transform(patched, hide_reset_times=hide), patched)
                self.assertEqual(codex_usage.transform(patched, enabled=False), FIXTURE)
                if hide:
                    self.assertIn('reset=null,cache[0]=bucket.resetsAt', patched)
                else:
                    self.assertIn('"reset-at":bucket.resetsAt', patched)

    def test_reset_time_pie_is_opt_in_reversible_and_independent(self):
        patched = codex_usage.transform(FIXTURE, reset_countdown=False, reset_time_pie=True)
        self.assertIn('"show-pie":"true"', patched)
        self.assertIn('"window-minutes":bucket.windowDurationMins', patched)
        self.assertEqual(codex_usage.transform(patched, reset_countdown=False, reset_time_pie=True), patched)
        self.assertEqual(codex_usage.transform(patched, enabled=False), FIXTURE)
        self.assertNotIn('"show-pie":"true"', codex_usage.transform(FIXTURE, reset_countdown=True))
        hidden = codex_usage.transform(FIXTURE, reset_time_pie=True, hide_reset_times=True)
        self.assertNotIn('"show-pie":"true"', hidden)

    def test_hide_only_is_independent_of_countdown(self):
        patched = codex_usage.transform(FIXTURE, hide_reset_times=True, reset_countdown=False)
        self.assertIn('scmToolkitStripUsageResetTime', patched)
        self.assertIn('function label(e)', patched.split(codex_usage.START)[0])
        self.assertEqual(codex_usage.transform(patched, hide_reset_times=True, reset_countdown=False), patched)
        self.assertEqual(codex_usage.transform(patched, enabled=False), FIXTURE)


if __name__ == '__main__':
    unittest.main()
