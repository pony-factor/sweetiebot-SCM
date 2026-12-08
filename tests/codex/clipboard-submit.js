const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const hooks = {};
const globals = { __SCM_TOOLKIT_CLIPBOARD_TEST__: hooks };
const document = { body: {}, querySelectorAll: () => [] };
let clipboardText = '';
let timeoutTicks = 0;
let onTimeout = () => {};
const navigator = { clipboard: { readText: async () => clipboardText } };
vm.runInNewContext(fs.readFileSync(
    path.join(__dirname, '../../assets/codex/clipboard-submit.js'), 'utf8'
), {
    globalThis: globals,
    document,
    navigator,
    Event: class { constructor(type) { this.type = type; } },
    setTimeout(resolve) {
        timeoutTicks++;
        onTimeout();
        queueMicrotask(resolve);
    },
    requestAnimationFrame: () => {},
});

function button(name, type = 'button', disabled = false) {
    return {
        id: '',
        type,
        disabled,
        isConnected: true,
        getClientRects: () => [1],
        textContent: '',
        getAttribute: key => key === 'aria-label' ? name : null,
    };
}
const send = button('Send message');
const queue = button('Queue message');
const stop = button('Stop response');
assert.equal(hooks.classify(send), 'send');
assert.equal(hooks.classify(queue), 'queue');
assert.equal(hooks.classify(stop), '');
assert.equal(hooks.chooseAction([send, stop], false), send);
assert.equal(hooks.chooseAction([send, stop, queue], true), queue);
assert.equal(hooks.chooseAction([send, stop], true), null, 'an ambiguous Send must not steer an active turn');
assert.equal(hooks.chooseAction([send, queue], false, true), queue, 'FIFO queue goes first');
assert.equal(hooks.chooseAction([send], false, true), null, 'never leapfrog a pending queue');
assert.equal(hooks.chooseAction([send, queue], false, false), send, 'idle clipboard submits');
assert.equal(hooks.hasPendingQueue({querySelector: () => ({})}), true);
assert.equal(hooks.chooseAction([button('Send', 'submit', true)], false), null);
assert.equal(hooks.chooseAction([button('Stop and send')], true), null, 'never select interruption');

// The clipboard button must remain available for an empty existing chat and
// while Stop replaces Send during a running turn.
const disabledSend = button('Send message', 'submit', true);
const disabledAriaSend = button('Send message');
disabledAriaSend.getAttribute = key => key === 'aria-label' ? 'Send message'
    : key === 'aria-disabled' ? 'true' : null;
assert.equal(hooks.classify(disabledSend), '');
assert.equal(hooks.classify(disabledAriaSend), '');
assert.equal(hooks.chooseMountTarget([disabledSend], false), disabledSend);
assert.equal(hooks.chooseMountTarget([disabledAriaSend], false), disabledAriaSend);
assert.equal(hooks.chooseMountTarget([stop], true), stop);
assert.equal(hooks.chooseMountTarget([stop, disabledSend], true), stop);
assert.equal(hooks.chooseMountTarget([stop, queue], true), queue);
assert.equal(hooks.chooseAction([stop], true), null, 'never click Stop instead of queueing');

// Queue-row Steer buttons appear before the composer in DOM order. They must
// never own the clipboard icon or receive its submission, even before tagging.
const queuedActions = ['[data-composer-rail]', '[data-scm-toolkit-queue-id]', '.scm-toolkit-queue-editor']
    .flatMap(container => ['Steer', 'Queue message', 'Send message', 'Stop response'].map(name => {
        const action = button(name);
        action.closest = selector => selector.includes(container) ? {} : null;
        return action;
    }));
for (const action of queuedActions) {
    assert.equal(hooks.classify(action), '', 'queue controls are not composer actions');
    assert.equal(hooks.chooseMountTarget([action, disabledSend], true), disabledSend);
    assert.equal(hooks.chooseMountTarget([action], true), null);
    assert.equal(hooks.chooseAction([action, queue], true, true), queue);
    assert.equal(hooks.chooseAction([action], true, true), null);
}
const composerSteer = button('Steer');
assert.equal(hooks.chooseMountTarget([...queuedActions, composerSteer], true), composerSteer,
    'the composer primary action can itself be Steer');

// Exercise the composer search as well as the target selector: the original
// bug dropped the entire composer surface when Send was disabled or absent.
function surfaceWith(buttons) {
    const editor = { isConnected: true, getClientRects: () => [1] };
    const root = {
        parentElement: document.body,
        querySelectorAll: selector => selector === 'button' ? buttons : [editor],
        querySelector: () => null,
    };
    editor.parentElement = root;
    document.querySelectorAll = selector => selector.startsWith('textarea:') ? [editor] : [];
    const result = hooks.findSurface();
    assert.equal(result.editor, editor);
    return result;
}
assert.equal(surfaceWith([disabledSend]).mountTarget, disabledSend);
assert.equal(surfaceWith([stop]).mountTarget, stop);
assert.equal(surfaceWith([stop, queue]).mountTarget, queue);
assert.equal(surfaceWith([...queuedActions, disabledSend]).mountTarget, disabledSend,
    'queue controls preceding the empty composer cannot capture its clipboard icon');
const mainSurface = surfaceWith([send]);
const queuedEditor = {isConnected:true,getClientRects:()=>[1],closest:()=>({})};
mainSurface.root.querySelectorAll = selector => selector === 'button' ? [send] : [queuedEditor, mainSurface.editor];
assert.equal(hooks.findSurface().editor, mainSurface.editor, 'clipboard must skip the queued-message editor');
console.log('Codex clipboard button action-selection checks passed.');


// Exercise the actual asynchronous clipboard path, not only action selection.
// A populated new-chat composer must be replaced and automatically submitted
// even when React initially leaves Send disabled.
async function runClipboardChecks() {
    const browserRead = navigator.clipboard.readText;
    navigator.clipboard.readText = async () => { throw new Error('NotAllowedError'); };
    globals.scmToolkitReadCodexClipboard = async () => 'clipboard on first click';
    assert.equal(await hooks.readClipboard(), 'clipboard on first click',
        'the host reads the clipboard even when the webview cannot access it');
    delete globals.scmToolkitReadCodexClipboard;
    assert.equal(await hooks.readClipboard(async module => {
        assert.equal(module, './index.extension-fixture.js');
        return { appServices: { clipboard: { readText: async () => 'native clipboard' } } };
    }, './index.extension-fixture.js'), 'native clipboard', 'native service works when browser clipboard access is denied');
    await assert.rejects(hooks.readClipboard(async () => { throw new Error('host unavailable'); },
        './index.extension-fixture.js'), /NotAllowedError/);
    navigator.clipboard.readText = async () => 'browser fallback';
    assert.equal(await hooks.readClipboard(async () => { throw new Error('module renamed'); }, './old-module.js'), 'browser fallback');
    assert.equal(await hooks.readClipboard(async () => ({}), './changed-exports.js'), 'browser fallback');
    navigator.clipboard.readText = browserRead;
    let nativeClicks = 0;
    let inputValues = [];
    const submit = button('Send message', 'submit', true);
    const editor = {
        value: 'old text on new-chat page',
        isConnected: true,
        getClientRects: () => [1],
        querySelector: () => null,
        dispatchEvent(event) {
            assert.equal(event.type, 'input');
            inputValues.push(this.value);
        },
    };
    const root = {
        isConnected: true,
        parentElement: document.body,
        querySelectorAll: selector => selector === 'button' ? [submit] : [editor],
        querySelector: () => null,
    };
    editor.parentElement = root;
    document.querySelectorAll = selector => selector.startsWith('textarea:') ? [editor] : [];
    submit.click = () => {
        nativeClicks++;
        editor.value = ''; // Codex clears its submitted message.
    };
    const clipboardButton = {
        disabled: false,
        title: '',
        setAttribute() {},
    };
    clipboardText = 'replace me with clipboard text';
    timeoutTicks = 0;
    onTimeout = () => { if (timeoutTicks === 4) submit.disabled = false; };
    await hooks.sendClipboard(clipboardButton);
    assert.equal(nativeClicks, 1, 'automatically clicks Send when it becomes ready');
    assert.deepEqual(inputValues, [clipboardText], 'overwrites the prefilled draft');
    assert.equal(editor.value, '', 'does not restore the old draft after sending');
    assert.equal(clipboardButton.disabled, false);

    // When Send never becomes enabled, do not click an unrelated control
    // or quietly revert to the prior draft. Leave the clipboard visible.
    editor.value = 'different existing draft';
    submit.disabled = true;
    clipboardText = 'another clipboard message';
    inputValues = [];
    timeoutTicks = 0;
    onTimeout = () => {};
    await hooks.sendClipboard(clipboardButton);
    assert.equal(timeoutTicks, 25, 'waits for React to enable native Send');
    assert.equal(nativeClicks, 1, 'never clicks a disabled Send control');
    assert.equal(editor.value, clipboardText, 'leaves the replacement text for manual submission');
    assert.match(clipboardButton.title, /not ready/);

    // Preserve rich context (attachments or mentions), which cannot be
    // safely represented by clipboard plain text.
    editor.value = 'draft with attachment';
    editor.querySelector = () => ({});
    clipboardText = 'must not replace attachment';
    await hooks.sendClipboard(clipboardButton);
    assert.equal(editor.value, 'draft with attachment');
    assert.equal(nativeClicks, 1);

    // Codex's ProseMirror view changes synchronously, while its persisted
    // React draft may still be empty. The clipboard action must send the
    // live editor text without depending on that lagging saved value.
    editor.querySelector = () => null;
    submit.disabled = false;
    let liveText = 'old ProseMirror text';
    let persistedText = '';
    let setCalls = 0;
    editor.__scmToolkitComposer = {
        view: {
            isDestroyed: false,
            state: { doc: {
                content: { size: 1 },
                textBetween: () => liveText,
            } },
        },
        getPersistedText: () => persistedText,
        setPromptText(text, options) {
            assert.equal(options.format, 'plain');
            liveText = text;
            setCalls++;
        },
    };
    submit.click = () => { nativeClicks++; liveText = ''; };
    clipboardText = 'send from the live ProseMirror document';
    timeoutTicks = 0;
    await hooks.sendClipboard(clipboardButton);
    assert.equal(nativeClicks, 2, 'clicks native Send even when persistence lags');
    assert.equal(setCalls, 1);
    assert.equal(liveText, '', 'native Send clears the submitted document');

    // Modern Codex exposes Steer as its primary action, without a Stop button.
    // Explicit native queue submission must override that primary default.
    let queued = 0;
    const nativeProps = {
        isResponseInProgress: true,
        onStop() { throw Error('clipboard must never stop the response'); },
        async handleSubmit(options) {
            assert.equal(options.followUpSubmitAction, 'queue');
            queued++;
            liveText = '';
        },
    };
    submit.getAttribute = key => key === 'aria-label' ? 'Steer' : null;
    submit.__reactFiber$fixture = {memoizedProps:nativeProps};
    submit.click = () => { throw Error('primary click would steer'); };
    await hooks.sendClipboard(clipboardButton);
    assert.equal(queued, 1, 'running follow-up explicitly enters the queue');
    assert.equal(liveText, '');
    nativeProps.isResponseInProgress = false;
    root.querySelector = selector => selector.includes('queue-id') ? {} : null;
    await hooks.sendClipboard(clipboardButton);
    assert.equal(queued, 2, 'idle pending queue also retains FIFO order');
    const currentRoot = {stateNode:{current:null}};
    currentRoot.stateNode.current = currentRoot;
    const committed = {memoizedProps:nativeProps,return:currentRoot};
    submit.__reactFiber$fixture = {memoizedProps:{...nativeProps, handleSubmit(){throw Error('stale callback');}},
        return:{stateNode:currentRoot.stateNode},alternate:committed};
    assert.equal(hooks.nativeSubmit(submit), nativeProps, 'uses the committed React handler');
    await hooks.sendClipboard(clipboardButton);
    assert.equal(queued, 3);
    delete submit.__reactFiber$fixture;
    root.querySelector = () => null;
    submit.getAttribute = key => key === 'aria-label' ? 'Send message' : null;
    submit.click = () => { nativeClicks++; liveText = ''; };

    // Current Codex puts running state on the footer turn. Its click handler
    // always chooses the primary action, while the editor's shortcut queues.
    submit.getAttribute = key => key === 'aria-label' ? 'Steer' : null;
    submit.__reactFiber$fixture = {memoizedProps: {
        turn: {serverInProgress: true},
        onStop() { throw Error('clipboard must never stop the response'); },
        handleSubmit() { throw Error('modern footer submit would steer'); },
    }};
    submit.click = () => { throw Error('primary click would steer'); };
    editor.__scmToolkitQueueClipboard = null;
    timeoutTicks = 0;
    onTimeout = () => {
        if (timeoutTicks === 4) {
            editor.__scmToolkitQueueClipboard = () => {
                queued++;
                liveText = '';
            };
        }
    };
    clipboardText = 'queue on the current composer';
    await hooks.sendClipboard(clipboardButton);
    assert.equal(timeoutTicks, 4, 'waits for the committed Queue shortcut to become enabled');
    assert.equal(queued, 4, 'queues while the modern footer exposes Steer');
    assert.equal(liveText, '');
    submit.getAttribute = key => key === 'aria-label' ? 'Stop response' : null;
    await hooks.sendClipboard(clipboardButton);
    assert.equal(queued, 5, 'queues when Stop is the only visible action');
    assert.equal(liveText, '');
    submit.getAttribute = key => key === 'aria-label' ? 'Send message' : null;
    submit.__reactFiber$fixture.memoizedProps.turn.serverInProgress = false;
    root.querySelector = selector => selector.includes('queue-id') ? {} : null;
    await hooks.sendClipboard(clipboardButton);
    assert.equal(queued, 6, 'joins the existing queue while the current composer is idle');
    assert.equal(liveText, '');
    root.querySelector = () => null;
    delete editor.__scmToolkitQueueClipboard;
    delete submit.__reactFiber$fixture;
    submit.getAttribute = key => key === 'aria-label' ? 'Send message' : null;
    submit.click = () => { nativeClicks++; liveText = ''; };

    // Clipboard reads can await a host/permission roundtrip. User edits during
    // that await must survive rather than being overwritten and submitted.
    const savedRead = navigator.clipboard.readText;
    navigator.clipboard.readText = async () => { liveText = 'typed while awaiting clipboard'; return 'clipboard after delay'; };
    await hooks.sendClipboard(clipboardButton);
    assert.equal(liveText, 'typed while awaiting clipboard');
    assert.equal(nativeClicks, 2);
    assert.match(clipboardButton.title, /preserved/);
    navigator.clipboard.readText = savedRead;

    // If the native editor silently declines the replacement, never submit
    // its older nonempty draft, even when a Send button is already enabled.
    liveText = 'do not send this old draft';
    editor.__scmToolkitComposer.setPromptText = () => {};
    clipboardText = 'new clipboard prompt';
    timeoutTicks = 0;
    await hooks.sendClipboard(clipboardButton);
    assert.equal(nativeClicks, 2, 'does not submit an unchanged old draft');
    assert.equal(timeoutTicks, 25, 'waits for the new text instead of guessing');
    assert.equal(liveText, 'do not send this old draft');
    assert.match(clipboardButton.title, /not ready/);

    // An upstream editor API change must preserve the native draft. Never
    // fall back to execCommand/contenteditable writes and accidentally submit it.
    delete editor.value;
    editor.textContent = 'preserve this native draft';
    delete editor.__scmToolkitComposer;
    editor.focus = () => { throw new Error('must not focus or rewrite an unsupported editor'); };
    await hooks.sendClipboard(clipboardButton);
    assert.equal(editor.textContent, 'preserve this native draft');
    assert.equal(nativeClicks, 2);
    assert.match(clipboardButton.title, /Could not insert/);
    editor.__scmToolkitComposer = { view: { isDestroyed: false } };
    await hooks.sendClipboard(clipboardButton);
    assert.equal(nativeClicks, 2, 'missing native methods never send the old draft');
    assert.equal(editor.textContent, 'preserve this native draft');
}
runClipboardChecks().then(() => console.log('Codex clipboard submission checks passed.')).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
