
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

import subprocess
import tempfile
import unittest
from pathlib import Path

import codex_queued_edit as patcher

STORE = ('function hook(thread){let scope=useScope(),host=useHost(thread),get=async()=>manager(scope,host).getTurnCoordinator(),'
         'result={messages:[],visibleMessages:[],actions:actions};return cache?result:result,result}'
         'function wrap(e){return {...e,beginEdit:e.remove,restoreEdit:e.restore}}')
ROWS = ('function Row(e){let {messageId:id,position:position,fullMessageText:text,messageText:preview,hostId:host,isEditing:editing}=e;'
        'let label={"aria-label":intl.formatMessage({id:`composer.queuedMessage.preview.trigger.label`,defaultMessage:`Preview`})};'
        'return jsx("div",{ref:nativeRef,style:style,initial:!1,animate:motion})}function next(){}')
INLINE_STORE = ('function hook(thread){let scope=useScope(),host=useHost(thread),get=async()=>manager(scope,host).getTurnCoordinator();'
                'return{threadKey:{threadId:thread,hostId:host},messages:[],visibleMessages:[],actions:wrap(actions)}}async '
                'function next(){}function wrap(e){return {...e,beginEdit:e.remove,restoreEdit:e.restore}}')
PLAIN_ROWS = ROWS.replace('initial:!1,animate:motion', 'children:content')


class QueuedEditPatchTests(unittest.TestCase):
    def test_adapters_are_idempotent_and_fully_reversible(self):
        for kind, source in [('store', STORE), ('store', INLINE_STORE), ('rows', ROWS), ('rows', PLAIN_ROWS)]:
            with self.subTest(kind=kind):
                patched = patcher.transform(source, kind)
                self.assertEqual(patcher.transform(patched, kind), patched)
                self.assertEqual(patcher.transform(patched, kind, False), source)
                subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                               text=True, capture_output=True, check=True)
        self.assertIn('scmToolkitRegisterQueueStore(thread,host,result,()=>manager(scope,host).getTurnCoordinator())', patcher.transform(STORE, 'store'))
        self.assertIn('ref:scmToolkitQueueRowRef(nativeRef,id,host)', patcher.transform(ROWS, 'rows'))

    def test_discovers_row_with_message_object_and_separate_preview_component(self):
        row = (
            'function Row(e){let {message:message,position:position,isPaused:paused,hostId:host,'
            'isEditing:editing,isQueueingEnabled:enabled}=e;'
            'return jsx("div",{ref:nativeRef,style:style,children:content})}'
        )
        preview = (
            'function Preview(){return jsx("div",{"aria-label":intl.formatMessage('
            '{id:"composer.queuedMessage.preview.trigger.label",defaultMessage:"Preview"})})}'
        )
        for extra in ('', 'isEditDisabled:denied,'):
            with self.subTest(extra=extra):
                source = row.replace('isQueueingEnabled:', extra + 'isQueueingEnabled:') + preview
                with tempfile.TemporaryDirectory() as temp:
                    assets = Path(temp) / 'webview' / 'assets'
                    assets.mkdir(parents=True)
                    (assets / 'store.js').write_text(STORE)
                    (assets / 'generic-preview.js').write_text(preview)
                    (assets / 'rows.js').write_text(source)
                    patches = patcher.patch_files(temp)
                    self.assertEqual([path.name for path, _, _ in patches], ['store.js', 'rows.js'])
                    patched = patches[1][2]
                self.assertIn('ref:scmToolkitQueueRowRef(nativeRef,message.id,host)', patched)
                self.assertIn('"data-scm-toolkit-queue-preview":!0', patched)
                self.assertEqual(patcher.transform(patched, 'rows'), patched)
                self.assertEqual(patcher.transform(patched, 'rows', False), source)
                subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                               text=True, capture_output=True, check=True)

        # An unrelated or duplicated field is not the known release shape.
        for extra in ('unrelated:thing,', 'isEditDisabled:a,isEditDisabled:b,'):
            source = row.replace('isQueueingEnabled:', extra + 'isQueueingEnabled:') + preview
            with self.subTest(extra=extra), self.assertRaisesRegex(ValueError, 'Unsupported Codex queued-message'):
                patcher.transform(source, 'rows')

    def test_queue_store_return_at_end_of_async_module(self):
        for source in (
            STORE.replace('return cache?result:result,result}', 'return result;}'),
            INLINE_STORE.split('async function next()', 1)[0].rstrip() + ';export{hook};',
            INLINE_STORE.replace('}}async ', '};}async '),
        ):
            with self.subTest(source=source):
                patched = patcher.transform(source, 'store')
                self.assertIn('return scmToolkitRegisterQueueStore(', patched)
                self.assertEqual(patcher.transform(patched, 'store'), patched)
                self.assertEqual(patcher.transform(patched, 'store', False), source)
                subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                               text=True, capture_output=True, check=True)

    def test_queue_store_preserves_new_coordinator_receivers_and_native_host(self):
        for receiver in ('manager(host)', 'manager()', 'service.manager(scope,host)',
                         '(0,service.manager)(scope,host)', 'manager(scope,host.id)',
                         'manager(scope,useHost(thread))', 'service'):
            with self.subTest(receiver=receiver):
                source = INLINE_STORE.replace('manager(scope,host)', receiver)
                patched = patcher.transform(source, 'store')
                self.assertIn('()=>'+receiver+'.getTurnCoordinator()', patched)
                self.assertEqual(patcher.transform(patched, 'store'), patched)
                self.assertEqual(patcher.transform(patched, 'store', False), source)
                script = ('globalThis.useScope=()=>"scope";globalThis.useHost=()=>"local";'
                          'const coordinator={deferAutomaticTurns(){}};'
                          'const service={manager:()=>service,getTurnCoordinator:()=>coordinator};'
                          'globalThis.manager=()=>service;'
                          'const actions={get(){return {id:"queued"}},send(){},remove(){},restore(){}};'
                          + patched +
                          ';const store=hook("thread");const adapter=globalThis.scmToolkitQueuedEditCurrent;'
                          'if(adapter.threadId!=="thread"||adapter.hostId!=="local"||adapter.coordinator()!==coordinator'
                          '||adapter.actions!==store.actions)throw Error("native store capabilities were not preserved");')
                subprocess.run(['node', '--input-type=module'], input=script,
                               text=True, capture_output=True, check=True)

    def test_adjacent_async_callback_is_not_part_of_the_store(self):
        source = INLINE_STORE.replace('manager(scope,host)', '(0,service.manager)(scope,host)').replace(
            '}}async ', '}}const unrelated=async()=>{await(0,other.manager)(scope,host).getTurnCoordinator()};async ')
        patched = patcher.transform(source, 'store')
        self.assertIn('()=>'+ '(0,service.manager)(scope,host).getTurnCoordinator()', patched)
        self.assertIn('scmToolkitRegisterQueueStore(thread,host,', patched)
        self.assertIn('const unrelated=async()=>{await(0,other.manager)(scope,host).getTurnCoordinator()}', patched)
        self.assertEqual(patcher.transform(patched, 'store'), patched)
        self.assertEqual(patcher.transform(patched, 'store', False), source)
        subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                       text=True, capture_output=True, check=True)

    def test_native_getter_is_used_when_returned_action_accesses_coordinator(self):
        source = INLINE_STORE.replace('actions:wrap(actions)', 'actions:wrap(actions),other:()=>other.getTurnCoordinator()')
        patched = patcher.transform(source, 'store')
        self.assertIn('},get)}', patched)
        self.assertEqual(patcher.transform(patched, 'store'), patched)
        self.assertEqual(patcher.transform(patched, 'store', False), source)
        subprocess.run(['node', '--input-type=module', '--check'], input=patched,
                       text=True, capture_output=True, check=True)

    def test_memoized_native_factory_captures_its_own_getter_not_outer_host(self):
        # Codex 26.1218 memoizes a store returned by an anonymous factory.
        # The outer host and inner getter use the same minified identifier.
        for getter in ('()=>manager(scope,host).getTurnCoordinator()',
                       'async()=>manager(scope,host).getTurnCoordinator()'):
            with self.subTest(getter=getter):
                source = (
                    'function hook(thread){let result,d=useHost(thread),scope=useScope(),'
                    'key={threadId:thread,hostId:d};return cache.has(thread)?result=cache.get(thread):'
                    '(result=function(scope,key,host,{messages,visibleMessages}){let d=' + getter + ';'
                    'return{threadKey:key,messages:messages,visibleMessages:visibleMessages,'
                    'actions:{get:actions.get,send:actions.send,beginEdit:actions.remove,restoreEdit:actions.restore,'
                    'other:()=>other.getTurnCoordinator()}}}'
                    '(scope,key,d,{messages:[],visibleMessages:[]}),cache.set(thread,result)),result}'
                )
                patched = patcher.transform(source, 'store')
                self.assertIn('scmToolkitBindQueueCoordinator({threadKey:', patched)
                self.assertIn('scmToolkitRegisterQueueStore(thread,void 0,result,void 0)', patched)
                self.assertEqual(patcher.transform(patched, 'store'), patched)
                self.assertEqual(patcher.transform(patched, 'store', False), source)
                script = (
                    'const cache=new Map(),coordinators=new Map();'
                    'const useScope=()=>({}),useHost=thread=>thread+"-host";'
                    'const manager=(scope,host)=>({getTurnCoordinator:()=>{'
                    'let coordinator=coordinators.get(host);if(!coordinator)coordinators.set(host,coordinator={host});'
                    'return coordinator}});'
                    'const actions={get(){},send(){},remove(){},restore(){}};'
                    + patched +
                    ';const first=hook("first"),second=hook("second"),reused=hook("first");'
                    'const adapter=globalThis.scmToolkitQueuedEditCurrent;'
                    'if(first!==reused||first===second||adapter.actions!==first.actions'
                    '||adapter.hostId!=="first-host"||adapter.threadId!=="first"'
                    '||typeof adapter.coordinator!=="function")throw Error("wrong native adapter");'
                    'if((await adapter.coordinator()).host!=="first-host")throw Error("wrong coordinator");'
                    'const secondAdapter=globalThis.scmToolkitQueuedEditStores.get(JSON.stringify(["second-host","second"]));'
                    'if((await secondAdapter.coordinator()).host!=="second-host")throw Error("shared wrong coordinator");'
                )
                subprocess.run(['node', '--input-type=module'], input=script,
                               text=True, capture_output=True, check=True)

    def test_ambiguous_coordinator_receivers_are_refused(self):
        source = INLINE_STORE.replace('return{threadKey:', 'other.getTurnCoordinator();return{threadKey:')
        with self.assertRaisesRegex(ValueError, 'coordinator call shape') as error:
            patcher.transform(source, 'store')
        message = str(error.exception)
        self.assertIn('accesses=2, matches=2, distinct=2', message)
        self.assertIn('.CALL()', message)
        for native in ('manager', 'other', 'threadKey', 'getTurnCoordinator'):
            self.assertNotIn(native, message)

    def test_queue_store_reports_unsupported_return_shape(self):
        source = INLINE_STORE.replace('return{threadKey:', 'return factory({threadKey:').replace(
            'actions:wrap(actions)}}async ', 'actions:wrap(actions)})}async ')
        with self.assertRaisesRegex(ValueError, 'return expression shape'):
            patcher.transform(source, 'store')

    def test_plain_row_ref_is_scoped_to_native_queue_component(self):
        unrelated = 'function other(){return jsx("div",{ref:otherRef,style:otherStyle,children:content})}'
        source = unrelated + PLAIN_ROWS
        patched = patcher.transform(source, 'rows')
        self.assertIn(unrelated, patched)
        self.assertIn('ref:scmToolkitQueueRowRef(nativeRef,id,host),style:style,children:', patched)
        self.assertIn('"data-scm-toolkit-queue-preview":!0', patched)
        self.assertEqual(patcher.transform(patched, 'rows', False), source)

    def test_inline_store_keeps_native_actions_and_registers_the_coordinator(self):
        script = ('globalThis.useScope=()=>"scope";globalThis.useHost=()=>"local";'
                  'const coordinator={deferAutomaticTurns(){}};globalThis.manager=()=>({getTurnCoordinator:()=>coordinator});'
                  'const actions={get(){return {id:"queued"}},send(){},remove(){},restore(){}};'
                  + patcher.transform(INLINE_STORE, 'store') +
                  ';const store=hook("thread");const adapter=globalThis.scmToolkitQueuedEditCurrent;'
                  'if(adapter.threadId!=="thread"||adapter.hostId!=="local"||adapter.coordinator()!==coordinator'
                  '||store.actions.beginEdit!==actions.remove||store.actions.restoreEdit!==actions.restore'
                  '||adapter.actions!==store.actions)throw Error("native store capabilities were not preserved");')
        subprocess.run(['node', '--input-type=module'], input=script,
                       text=True, capture_output=True, check=True)

    def test_discovery_uses_capabilities_and_never_partially_installs(self):
        with tempfile.TemporaryDirectory() as directory:
            assets = Path(directory) / 'webview/assets'
            assets.mkdir(parents=True)
            (assets / 'renamed-store.js').write_text(STORE)
            with self.assertRaisesRegex(ValueError, 'Unsupported'):
                patcher.patch_files(directory)
            (assets / 'renamed-rows.js').write_text(ROWS)
            patches = patcher.patch_files(directory)
            self.assertEqual(len(patches), 2)
            self.assertEqual((assets / 'renamed-store.js').read_text(), STORE)
            (assets / 'duplicate.js').write_text(STORE)
            with self.assertRaisesRegex(ValueError, 'Unsupported'):
                patcher.patch_files(directory)

    def test_restoration_refuses_changed_or_incomplete_patches(self):
        patched = patcher.transform(STORE, 'store')
        changed = patched.replace('scmToolkitRegisterQueueStore(thread,', 'changedAdapter(thread,', 1)
        for source in (changed, STORE + patcher.START):
            with self.assertRaises(ValueError):
                patcher.transform(source, 'store', False)

    def test_missing_native_capability_is_refused_without_mutation(self):
        for kind, source in [('store', STORE.replace('getTurnCoordinator()', 'changed()')), ('rows', ROWS.replace('ref:nativeRef', 'ref:changed()'))]:
            with self.assertRaisesRegex(ValueError, 'Unsupported'):
                patcher.transform(source, kind)


if __name__ == '__main__':
    unittest.main()
