'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { gzipSync, gunzipSync } = require('node:zlib');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(require('node:path').join(__dirname, '../../../assets/browser/pull-request-submit.js'), 'utf8');
function fixture({ url = 'https://chatgpt.com/?q=Draft%20PR&sweetiebot_pr=1', text = 'Draft PR', disabled = false, label = 'Send prompt', sidebar = false, projectComposer = false, resultLinks = [], assistantCodes = [], conversationCodes = [], modernAssistantCodes = [], assistantText = '', streaming = false, backgroundStreaming = false, hiddenStop = false, hiddenStopAncestor = false, recoveredCallback, streamError = false, hiddenRetry = false, retryStartsStreaming = true, thinkingReady = true, formatInserted = text => text } = {}) {
  let clicks = 0, sidebarClicks = 0, now = 0, timerId = 0;
  let currentAssistantText = assistantText;
  let ponyWarning, ponyWarningVisible = true, latestTurnIsAssistant = true;
  const timers = new Map();
  const userMessages = [];
  const listeners = new Map();
  const composer = { innerText: text, getClientRects: () => [1], focus() {} };
  const sidebarButton = { disabled: false, getAttribute: key => key === 'aria-label' ? 'Hide sidebar' : null,
    getClientRects: () => [1], click: () => { sidebarClicks++; sidebar = false; } };
  const button = { disabled, getAttribute: key => key === 'aria-label' ? label : null,
    getClientRects: () => [1], click: () => { clicks++; } };
  const navigations = [], retryNotices = [], stagedRequests = [];
  let retries = 0;
  const retryButton = { disabled: false, textContent: 'Retry',
    parentElement: { textContent: 'Error in message stream Retry' },
    getAttribute: () => null, getClientRects: () => hiddenRetry ? [] : [1],
    insertAdjacentElement(position, notice) { assert.equal(position, 'afterend'); retryNotices.push(notice); },
    click() { retries++; if (retryStartsStreaming) { streamError = false; streaming = true; } } };

  const location = value => Object.assign(new URL(value), {assign(value){navigations.push(value);}});
  const persisted = new Map(['oai/apps/lightweight-web/composerDraft/v1', 'oai/apps/conversationDrafts'].map(key => [key, 'Keep the unrelated user draft']));
  class Storage {
    getItem(key) { return persisted.get(key) ?? null; }
    setItem(key,value) { persisted.set(key,String(value)); }
    removeItem(key) { persisted.delete(key); }
  }
  const window = { location: location(url), Storage, localStorage:new Storage() }; window.top = window;
  const history = { state: {}, replaceState(state, title, url) { window.location = location(url); } };
  vm.runInNewContext(source, { window, history, URL, URLSearchParams, Buffer, TextEncoder, Date: { now: () => now },
    sweetiebotEnsureMaximumThinking: () => thinkingReady,
    require(name) {
      if (name === 'node:zlib') return { gzipSync, gunzipSync };
      if (name === 'node:crypto') return { createHash: crypto.createHash };
      if (name === 'node:http') return { request(options, callback) {
        const request = new EventEmitter();
        request.end = body => {
          stagedRequests.push({options,body});
          const response = new EventEmitter();
          response.statusCode=201;
          callback(response);
          process.nextTick(() => {
            response.emit('data',JSON.stringify({id:JSON.parse(body).id}));
            response.emit('end');
          });
        };
        request.destroy=()=>request.emit('error', Error('Aborted'));
        return request;
      } };
      assert.equal(name,'electron');return {ipcRenderer:{async invoke(channel){assert.equal(channel,'sweetiebot:merge-collector'); if(!recoveredCallback) throw Error('No active merge'); return recoveredCallback;}},contextBridge:{executeInMainWorld({func}){vm.runInNewContext('('+func.toString()+')()', {window});}}};
    },
    clearTimeout: id => timers.delete(id), setTimeout: callback => { timers.set(++timerId, callback); return timerId; },
    document: { readyState: 'complete', createElement() { return { style: {}, setAttribute() {}, remove() { this.removed = true; } }; }, execCommand(command, ui, value) { if (command === 'selectAll') return true; if (command === 'delete') composer.innerText = ''; else { assert.equal(command, 'insertText'); composer.innerText = formatInserted(value); } listeners.get('input')?.forEach(callback => callback({ type: 'input', isTrusted: true })); return true; }, querySelector: selector => selector === '#prompt-textarea' ? (projectComposer ? null : composer) :
      selector === '[contenteditable="true"][role="textbox"].ProseMirror' ? composer :
      selector.includes('Hide sidebar') ? (sidebar ? sidebarButton : null) :
      selector.includes('Stop streaming') ? (streaming ? button : null) : button,
      querySelectorAll: selector => {
        if (selector === '[data-message-author-role="user"]') return userMessages;
        if (selector === '[data-testid^="conversation-turn-"], article[data-turn]') return [{
          matches: () => latestTurnIsAssistant, querySelector: () => null,
          querySelectorAll: () => ponyWarning ? [{ textContent: 'This content can’t be shown for safety reasons',
            getClientRects: () => ponyWarningVisible ? [1] : [], closest: () => null }] : []
        }];
        if (selector.includes('Stop streaming')) return streaming ? [{ ...button, getClientRects: () => backgroundStreaming ? [] : [1] }] : hiddenStopAncestor ? [{closest:()=>({hidden:true}),getClientRects:()=>[]}] : hiddenStop ? [{getClientRects:()=>[]}] : [];
        const message = values => ({ textContent: currentAssistantText || values.join(' '), querySelectorAll(selector) {
          assert.equal(selector, 'pre code, pre, [data-testid="code-block"]');
          return values.map(textContent => ({ textContent }));
        } });
        if (selector === '[data-message-author-role="assistant"]') return assistantCodes.length || currentAssistantText ? [message(assistantCodes)] : [];
        // The role is on a header sibling, not an ancestor of the code block.
        if (selector === '[data-conversation-role="assistant"]') return conversationCodes.length ? [{ parentElement: message(conversationCodes) }] : [];
        if (selector === '[data-markdown-text-style="assistant-message"]') return modernAssistantCodes.length ? [message(modernAssistantCodes)] : [];
        if (selector === 'button') return streamError ? [retryButton] : [];
        assert.equal(selector, 'a[href]', 'Collect exact nonce callbacks across ChatGPT message layouts');
        return resultLinks.map(href=>({href}));
      },
      addEventListener: (name, callback) => {
        const callbacks = listeners.get(name) || new Set(); callbacks.add(callback); listeners.set(name, callbacks);
      },
      removeEventListener: (name, callback) => listeners.get(name)?.delete(callback) } });
  return { composer, button, window, listeners, navigations, stagedRequests, persisted, setStreaming(value){streaming=value;}, setStreamError(value){streamError=value;}, retryButton, retries:()=>retries, retryNotices, setThinkingReady(value){thinkingReady=value;}, clicks: () => clicks,
    acknowledgeSend() { userMessages.push({ textContent: composer.innerText }); composer.innerText = ''; },
    navigate(url) { window.location = location(url); },
    setPonyWarning(visible = true, assistant = true) { ponyWarning = true; ponyWarningVisible = visible; latestTurnIsAssistant = assistant; },
    sidebarClicks: () => sidebarClicks, setAssistantText(value){currentAssistantText = value;}, revealSidebar: () => { sidebar = true; },
    tick(ms = 250) { now += ms; const pending = [...timers.values()]; timers.clear(); pending.forEach(callback => callback()); } };
}
// Both URL-fragment and legacy query launches use the same readiness gates.
function settleExisting(f) { f.tick(750); f.tick(750); }
let f = fixture({ disabled: true });
assert.equal(f.clicks(), 0);
f.button.disabled = false; settleExisting(f); assert.equal(f.clicks(), 1);
assert.equal(f.window.location.search, ''); f.tick(); assert.equal(f.clicks(), 1);
f = fixture();
settleExisting(f);
f.tick(250);
assert.equal(f.clicks(), 1, 'A Send click must not repeat while awaiting confirmation');
f.composer.innerText = '';
f.tick(250);
f.composer.innerText = 'Draft PR';
f.tick(3000); f.tick(750);
assert.equal(f.clicks(), 1, 'Clearing the draft prohibits replay even if it later reappears');
f = fixture({ thinkingReady: false });
f.tick(750); assert.equal(f.clicks(), 0, 'Never send before maximum thinking is confirmed');
f.setThinkingReady(true); f.tick(); f.tick(750); assert.equal(f.clicks(), 1);
f = fixture({ text: '' }); f.tick(750); assert.equal(f.clicks(), 0);
f.composer.innerText = 'Draft\nPR'; f.tick(); f.tick(750); assert.equal(f.clicks(), 1);
f = fixture({ text: 'Different draft' }); settleExisting(f); assert.equal(f.clicks(), 0);
f = fixture({ disabled: true }); f.listeners.get('input').forEach(callback => callback({ type: 'input', isTrusted: true }));
f.button.disabled = false; settleExisting(f); assert.equal(f.clicks(), 0);
f = fixture({ disabled: true }); f.tick(180000); f.button.disabled = false; settleExisting(f); assert.equal(f.clicks(), 0);
for (const label of ['Stop', 'Start Voice']) { f = fixture({ label }); settleExisting(f); assert.equal(f.clicks(), 0); }
f = fixture({ url: 'https://chatgpt.com/g/g-p-test123/project?q=Draft%20PR&sweetiebot_pr=1' });
settleExisting(f); assert.equal(f.clicks(), 1);
f = fixture({ url: 'https://chatgpt.com/g/g-p-test123/project?q=Draft%20PR&sweetiebot_pr=1', projectComposer: true, label: 'Send' });
settleExisting(f); assert.equal(f.clicks(), 1);
f = fixture({ projectComposer: true, text: 'Edited project draft', label: 'Send' });
settleExisting(f); assert.equal(f.clicks(), 0);
f = fixture({ disabled: true }); f.window.location.pathname = '/c/new';
f.button.disabled = false; settleExisting(f); assert.equal(f.clicks(), 0);
for (const url of ['https://chatgpt.com/?q=Draft%20PR', 'https://example.com/?q=Draft%20PR&sweetiebot_pr=1', 'https://chatgpt.com/c/123?q=Draft%20PR&sweetiebot_pr=1']) {
  f = fixture({ url }); settleExisting(f); assert.equal(f.clicks(), 0);
}
f = fixture({ sidebar: true });
assert.equal(f.sidebarClicks(), 1);
settleExisting(f); assert.equal(f.clicks(), 1);
f.revealSidebar(); f.tick(); assert.equal(f.sidebarClicks(), 1); // User can reopen it.
f = fixture(); // Sidebar can hydrate after sending and SPA navigation.
settleExisting(f);
f.window.location.pathname = '/c/new'; f.revealSidebar(); f.tick();
assert.equal(f.sidebarClicks(), 1); assert.equal(f.clicks(), 1);
f = fixture({ url: 'https://chatgpt.com/?q=Draft%20PR', sidebar: true });
assert.equal(f.sidebarClicks(), 0);
f = fixture(); f.tick(60000); f.revealSidebar(); f.tick(); assert.equal(f.sidebarClicks(), 0);
f = fixture();
f.listeners.get('click').forEach(callback => callback({ isTrusted: true,
  target: { closest: () => ({ getAttribute: () => 'Show sidebar' }) } }));
f.revealSidebar(); f.tick(); assert.equal(f.sidebarClicks(), 0);
console.log('Browser PR Send-button and sidebar checks passed.');

const fragmentUrl = 'https://chatgpt.com/g/g-p-test123/project#sweetiebot_pr=1&q=' + encodeURIComponent('Draft PR');
f = fixture({ url: fragmentUrl, text: '', disabled: true });
assert.equal(f.composer.innerText, '');
assert.equal(f.window.location.hash, '', 'Clear the payload before ChatGPT hydrates');
f.tick(749); assert.equal(f.composer.innerText, '');
f.tick(1); assert.equal(f.composer.innerText, 'Draft PR');
assert.equal(f.clicks(), 0);
f.button.disabled = false; f.tick();
f.tick(749); assert.equal(f.clicks(), 0);
f.tick(1); assert.equal(f.clicks(), 1);
assert.equal(f.window.location.hash, '');
f.acknowledgeSend(); f.tick(2500); assert.equal(f.clicks(), 1);
f = fixture({ url: fragmentUrl, text: '', formatInserted: text => text.replace('Draft PR', 'DraftPR') });
f.tick(750); f.tick(); f.tick(750);
assert.equal(f.clicks(),1,'Own inserted text tolerates composer whitespace formatting');
f = fixture({ url: fragmentUrl, text: 'Keep my draft' });
settleExisting(f); assert.equal(f.composer.innerText, 'Keep my draft'); assert.equal(f.clicks(), 0);
f = fixture({ url: fragmentUrl, text: '', disabled: true });
f.listeners.get('input').forEach(callback => callback({ type: 'input', isTrusted: true }));
f.button.disabled = false; settleExisting(f); assert.equal(f.clicks(), 0);
const largePrompt = 'Evidence 🫧 & backrefs\n'.repeat(6000);
f = fixture({ url: 'https://chatgpt.com/#sweetiebot_pr=1&q=' + encodeURIComponent(largePrompt), text: '' });
assert.equal(f.composer.innerText, '');
f.tick(); assert.equal(f.clicks(), 0, 'Reject an oversized encoded launch');
// Batch merge URLs use the same guarded readiness-based send as PR drafting.
const mergeUrl = 'https://chatgpt.com/g/g-p-test123/project#sweetiebot_merge=1&q=' + encodeURIComponent('Merge #41 & #42');
f = fixture({ url: mergeUrl, text: '', disabled: true });
assert.equal(f.composer.innerText, '', 'Wait for the composer to settle before inserting');
assert.equal(f.window.location.hash, '', 'Remove the merge payload before hydration');
f.tick(749); assert.equal(f.composer.innerText, '');
f.tick(1); assert.equal(f.composer.innerText, 'Merge #41 & #42');
assert.equal(f.clicks(), 0);
f.button.disabled = false; f.tick();
f.tick(749); assert.equal(f.clicks(), 0, 'Wait for the enabled Send button to settle');
f.tick(1); assert.equal(f.clicks(), 1);
f.acknowledgeSend(); f.tick(2500);
assert.equal(f.clicks(), 1, 'Send the acknowledged merge prompt only once');
f = fixture({ url: mergeUrl, text: 'Keep my draft', disabled: true });
f.tick(750); f.tick();
assert.equal(f.composer.innerText, 'Merge #41 & #42', 'Isolate a restored draft in this workflow tab');
assert.equal(f.persisted.get('oai/apps/conversationDrafts'), 'Keep the unrelated user draft');
f.button.disabled = false; f.tick(); f.tick(750);
assert.equal(f.clicks(), 1);
f.acknowledgeSend(); f.tick();
f = fixture({ url: 'https://chatgpt.com/#sweetiebot_merge=1&q=User%20edited', text: '' });
f.listeners.get('input').forEach(callback => callback({ type: 'input', isTrusted: true }));
f.tick(); assert.equal(f.clicks(), 0, 'Respect user editing');
f = fixture({ url: 'https://chatgpt.com/?sweetiebot_merge=1&q=Not%20fragment', text: 'Not fragment' });
f.tick(); assert.equal(f.clicks(), 0, 'Do not auto-send unmarked query-only merge requests');
f = fixture({ url: 'https://chatgpt.com/#sweetiebot_pr=1&sweetiebot_merge=1&q=Ambiguous', text: 'Ambiguous' });
f.tick(); assert.equal(f.clicks(), 0, 'Reject ambiguous launch markers');
for (const flag of ['sweetiebot_pr=1', 'sweetiebot_merge=1', 'sweetiebot_merge=1&sweetiebot_sync_preview=1']) {
  const url = 'https://chatgpt.com/#' + flag + '&q=Shared%20sender';
  f = fixture({ url, text: '', thinkingReady: false });
  f.tick(749); assert.equal(f.composer.innerText, '', flag);
  f.tick(1); assert.equal(f.composer.innerText, 'Shared sender', flag);
  f.tick(750); assert.equal(f.clicks(), 0, flag);
  f.setThinkingReady(true); f.tick();
  f.tick(749); assert.equal(f.clicks(), 0, flag);
  f.tick(1); assert.equal(f.clicks(), 1, flag);
  f.tick(1999); assert.equal(f.clicks(), 1, flag);
  f.tick(1); f.tick(749); assert.equal(f.clicks(), 1, flag);
  f.tick(1); assert.equal(f.clicks(), 2, flag);
  f.acknowledgeSend(); f.tick(3000);
  assert.equal(f.clicks(), 2, 'Acknowledged send does not replay: ' + flag);
}
console.log('Fragment and merge handoff checks passed.');

const mergeCallback = 'http://127.0.0.1:1234/lindsey-merge/11111111-2222-4333-8444-555555555555';
const mergeReturn = mergeCallback + '#result=' + encodeURIComponent(JSON.stringify({ version: 1, repository: 'owner/repo', results: [] }));
const fallbackGzUrl=mergeCallback+'#result_gz='+gzipSync(Buffer.from(JSON.stringify({version:1,repository:'owner/repo',results:[]})),{level:9}).toString('base64url');
f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: 'Merge #41 & #42', resultLinks: [mergeReturn], streaming: true });
f.tick(2500); assert.equal(f.navigations.length, 0);
f.setStreaming(false); f.tick(2500);
assert.deepEqual(f.navigations, [mergeReturn], 'Collect a completed local merge result automatically for sequential continuation');
const compactPayload={version:1,repository:'owner/repo',results:[{number:41,patch:'diff --git a/b b/b\\n'+'+updated\\n'.repeat(100)}]};
const compactUrl=mergeCallback+'#result_gz='+gzipSync(Buffer.from(JSON.stringify(compactPayload)),{level:9}).toString('base64url');
f=fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),text:'',resultLinks:[compactUrl]});
f.tick(250);f.tick(2500);f.tick(2500);
assert.deepEqual(f.navigations,[compactUrl],'Complete compressed Apply with Lindsey links are accepted');
const badCompact=compactUrl.slice(0,-6)+'invalid';
f=fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),text:'',resultLinks:[badCompact]});
f.tick(2500);
assert.equal(f.navigations.length,0,'Corrupt gzip data never triggers local execution');
const partialLinks = [mergeCallback + '#result=' + encodeURIComponent('{"version":1,"repository":"owner/repo","results":[{"patch":"unfinished')];
f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: '', resultLinks: partialLinks });
f.tick(2500);
assert.equal(f.navigations.length, 0, 'A streaming or malformed JSON href cannot leave the GPT response');
f.tick(25 * 60 * 1000);
partialLinks.push(mergeReturn); f.tick(); f.tick(2500);
assert.deepEqual(f.navigations, [mergeReturn], 'Merge collection still works after a long conflict review');
f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: '',
  assistantCodes: [JSON.stringify({ version: 1, repository: 'owner/repo', results: [] })] });
f.tick(2500);
assert.deepEqual(f.navigations, [fallbackGzUrl], 'Complete assistant JSON recovers an omitted final apply link');
// The live ChatGPT conversation layout uses data-conversation-role.
f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: '',
  conversationCodes: [JSON.stringify({ version: 1, repository: 'owner/repo', results: [] })], streaming: true });
f.tick(2500);
assert.equal(f.navigations.length, 0, 'New conversation markup still waits for response completion');
f.setStreaming(false); f.tick(2500);
assert.deepEqual(f.navigations, [fallbackGzUrl], 'Collect final handoffs from the current ChatGPT conversation markup');
f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: '',
  modernAssistantCodes: [JSON.stringify({ version: 1, repository: 'owner/repo', results: [] })], streaming: true });
f.tick(2500);
assert.equal(f.navigations.length, 0, 'Current assistant Markdown waits for the response to finish');
f.setStreaming(false); f.tick(2500);
assert.deepEqual(f.navigations, [fallbackGzUrl], 'Current assistant Markdown without the old role attribute reaches the handoff');
const resumeUrl='https://chatgpt.com/g/g-p-test123/c/11111111-2222-4333-8444-555555555555?sweetiebot_launch=resume#'+new URLSearchParams({sweetiebot_merge:'1',sweetiebot_collect:'1',return_to:mergeCallback});
f=fixture({url:resumeUrl,text:'Keep this unsent draft',assistantCodes:[JSON.stringify({version:1,repository:'owner/repo',results:[]})],sidebar:true});
f.tick(2500);
assert.deepEqual(f.navigations,[fallbackGzUrl],'An existing completed conversation can resume its nonce-bound collector with a compressed handoff');
assert.equal(f.composer.innerText,'Keep this unsent draft');
assert.equal(f.clicks(),0,'Collector recovery never sends another user prompt');
assert.equal(f.sidebarClicks(),0,'Collector recovery preserves existing chat layout');
f=fixture({url:resumeUrl+'&q=unexpected',text:'Keep this draft',assistantCodes:[JSON.stringify({version:1,repository:'owner/repo',results:[]})]});
f.tick(2500);assert.equal(f.navigations.length,0,'Recovery rejects an injected replacement prompt');
const punctuated = {version:1, repository:'owner/repo', results:[{number:1, patch:"function f() { return ['x!']*2; }"}]};
f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text:'',
  resultLinks:[mergeCallback+'#result='+encodeURIComponent('{"version":1')],
  assistantCodes:['JSON Copy code\n'+JSON.stringify(punctuated)] });
f.tick(2500);
assert.equal(f.navigations.length,1,'A broken Markdown link recovers from a complete assistant code block with a toolbar');
assert(!/[!'()*]/.test(new URL(f.navigations[0]).hash),'Locally encoded handoffs contain no raw Markdown delimiters');
assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(new URLSearchParams(new URL(f.navigations[0]).hash.slice(1)).get('result_gz'),'base64url')).toString('utf8')),punctuated);
f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: '',
  resultLinks: [mergeReturn], streaming: true, backgroundStreaming: true });
f.tick(2500);
assert.equal(f.navigations.length, 0, 'A background GPT tab can still be streaming without visible rectangles');
f.setStreaming(false); f.tick(2500);
assert.deepEqual(f.navigations, [mergeReturn]);
for (const invalid of [mergeReturn.replace(':1234', ':4567'),
  mergeReturn + '&command=arbitrary', mergeReturn.replace('11111111', '99999999')]) {
  f = fixture({ url: mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: '', resultLinks: [invalid] });
  f.tick(3000);
  assert.equal(f.navigations.length, 0, 'Reject wrong local callback or unexpected fragment fields');
}
f = fixture({ url: fragmentUrl + '&return_to=' + encodeURIComponent(mergeCallback), text: '', resultLinks: [mergeReturn] });
f.tick(3000);
assert.equal(f.navigations.length, 0, 'A PR drafting launch cannot invoke Lindsey merge callback');

// Advance the empty merge composer and its Send button through both readiness
// windows, then simulate the matching user turn that acknowledges submission.
function sendMerge(f) {
  f.tick(750); f.tick(); f.tick(750);
  assert.equal(f.clicks(), 1, 'The prepared merge prompt was sent');
  f.acknowledgeSend();
}

// A nonce-bound merge answer missing its button receives one link-only follow-up,
// then and only then a last-resort JSON request; neither step repeats Git.
f=fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),
  text:'',assistantText:'I prepared the conflict resolution but omitted the link.'});
sendMerge(f);f.tick(500);
f.tick(500); // Allow the collector to observe the response after Send is confirmed.
f.tick(6500);
assert.match(f.composer.innerText,/did not contain a complete usable Apply/,'Missing link requests the encoded result');
f.tick(500);
assert.equal(f.clicks(),2,'The first follow-up is sent exactly once');
f.composer.innerText='';
f.setAssistantText('The link is still unavailable after retry.');
f.tick(250);f.tick(6500);
assert.match(f.composer.innerText,/As a last resort/,'Second failure requests fenced JSON');
f.tick(500);
assert.equal(f.clicks(),3,'At most one link retry and one JSON fallback request');
f.tick(30000);assert.equal(f.clicks(),3,'No unbounded follow-up loop');
f=fixture({url:mergeUrl+'&sweetiebot_sync_preview=1&return_to='+encodeURIComponent(mergeCallback),
  text:'',assistantText:'I am preparing the JSON proposal.'});
sendMerge(f);f.tick(500);f.tick(500);f.tick(6500);
assert.equal(f.composer.innerText,'','Sync previews leave no merge-link retry in the composer');
assert.equal(f.clicks(),1);
f=fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),text:'',
  assistantText:'Incomplete result without link',streaming:true});
sendMerge(f);f.tick(10000);
assert.equal(f.clicks(),1,'Never ask for a missing link while the assistant is streaming');
f=fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),text:'',
  assistantText:'Incomplete result without link'});
sendMerge(f);
f.listeners.get('input').forEach(fn=>fn({type:'input',isTrusted:true}));
f.tick(10000);
assert.equal(f.clicks(),1,'User intervention cancels automatic follow-up');
const callback = 'http://127.0.0.1:1234/kefania-draft/11111111-2222-4333-8444-555555555555/pony';
const returnUrl = callback+'#profile=Verified%20Bushel%20profile';
const collectLaunch = fragmentUrl+'&return_to='+encodeURIComponent(callback);
const ponyProfileLaunch = 'https://chatgpt.com/#'+new URLSearchParams({sweetiebot_pr:'1',q:'Research this pony',return_to:callback});
const ponyChat = 'https://chatgpt.com/g/g-p-example/c/pony-chat';
const recoverPony = (f, options = {}) => {
  f.tick(750); f.tick(750); f.tick(750);
  assert.equal(f.clicks(), 1, 'The original profile prompt is sent once');
  if (options.acknowledged !== false) f.acknowledgeSend();
  f.navigate(ponyChat);
  f.setPonyWarning(options.visible, options.assistant);
  f.tick(500);
};
const ponyResults = [];
f = fixture({url:ponyProfileLaunch,text:'Research this pony',resultLinks:ponyResults});
recoverPony(f);
f.setStreaming(true); f.tick(2500);
assert.equal(f.clicks(), 1, 'Wait for the blocked response to finish');
f.setStreaming(false); f.tick(500); f.tick(2500);
assert.match(f.composer.innerText, /^Continue with a family-friendly, text-only profile.*Omit all artwork/);
f.tick(500);
assert.equal(f.clicks(), 2, 'A visible warning sends one text-only follow-up');
f.acknowledgeSend(); f.tick(10000);
assert.equal(f.clicks(), 2, 'Repeated warnings do not start a retry loop');
ponyResults.push(returnUrl); f.tick(500); f.tick(2500);
assert.deepEqual(f.navigations, [returnUrl], 'The resumed profile returns through its original callback');
for (const options of [{acknowledged:false}, {visible:false}, {assistant:false}, {userEdit:true}, {draft:true}, {otherChat:true}]) {
  f = fixture({url:ponyProfileLaunch,text:'Research this pony'});
  recoverPony(f, options);
  if (options.userEdit) f.listeners.get('input').forEach(fn=>fn({type:'input',isTrusted:true}));
  if (options.draft) f.composer.innerText = 'My unsent message';
  if (options.otherChat) f.navigate('https://chatgpt.com/c/unrelated');
  f.tick(2500); f.tick(500);
  assert.equal(f.clicks(), 1, 'Leave unacknowledged, hidden, older, edited, or unrelated chats alone');
  if (options.draft) assert.equal(f.composer.innerText, 'My unsent message');
}
f = fixture({url:collectLaunch,text:'Restored unrelated draft'});
f.tick(750); f.tick(); f.tick(); f.tick(750);
assert.equal(f.clicks(),1,'Fresh isolated workflow replaces a draft restored before isolation');
assert.equal(f.persisted.get('oai/apps/conversationDrafts'),'Keep the unrelated user draft');
f = fixture({url:collectLaunch,text:'Draft PR',resultLinks:[returnUrl],streaming:true});
for (const storageKey of ['oai/apps/lightweight-web/composerDraft/v1', 'oai/apps/conversationDrafts']) {
assert.equal(f.window.localStorage.getItem(storageKey),null,'Workflow tab starts with an isolated blank draft');
f.window.localStorage.setItem(storageKey,'Workflow text');
assert.equal(f.window.localStorage.getItem(storageKey),'Workflow text');
assert.equal(f.persisted.get(storageKey),'Keep the unrelated user draft','Original shared draft is never overwritten');
f.window.localStorage.removeItem(storageKey);
assert.equal(f.persisted.get(storageKey),'Keep the unrelated user draft');
assert.equal(f.window.localStorage[storageKey],undefined,'Named property reads also start blank');
f.window.localStorage[storageKey]='Property workflow text';
assert.equal(f.window.localStorage.getItem(storageKey),'Property workflow text');
assert.equal(f.persisted.get(storageKey),'Keep the unrelated user draft');
delete f.window.localStorage[storageKey];
assert.equal(f.window.localStorage.getItem(storageKey),null);
}
settleExisting(f); assert.equal(f.clicks(),1);
f.acknowledgeSend(); f.tick(2500); assert.equal(f.navigations.length,0,'Never collect a streaming partial result');
f.setStreaming(false); f.tick(2500);
assert.equal(f.navigations.length,0,'A completed pony response must start a fresh stabilization period');
f.tick(1999); assert.equal(f.navigations.length,0,'Do not return before the validated profile stabilizes');
f.tick(1); assert.deepEqual(f.navigations,[returnUrl],'Return the validated text-only profile once stable');
const revisedUrl = callback+'#profile=Revised%20verified%20profile';
f = fixture({url:collectLaunch,text:'',resultLinks:[returnUrl,revisedUrl]});
f.tick(2500);
assert.deepEqual(f.navigations,[revisedUrl], 'Repeated return links stabilize on the final result');
const profileMarkdown = '# Cream Puff\n\n[![Sabrina-Tellijohn 🦄](https://cdn.example.com/cream.png?x=1&y=2)](https://twibooru.org/578922?name=a+b)';
const profileReturn = callback+'#profile='+encodeURIComponent(profileMarkdown).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
f=fixture({url:collectLaunch,text:'',resultLinks:[profileReturn]});
f.tick(2500);f.tick(2500);
assert.deepEqual(f.navigations,[profileReturn],'A complete nested image link is accepted and locally re-encoded');
assert.equal(new URLSearchParams(new URL(f.navigations[0]).hash.slice(1)).get('profile'),profileMarkdown,'The decoded Markdown survives callback serialization exactly');
f=fixture({url:collectLaunch,text:'',resultLinks:[profileReturn],streaming:true});
f.tick(61 * 60000);
assert.equal(f.navigations.length,0,'Long-running responses are not collected while streaming');
f.setStreaming(false);
f.tick(2500);f.tick(2500);
assert.deepEqual(f.navigations,[profileReturn],'An active collector still returns a nonce-bound result past one hour');
const malformedProfile = '# Cream Puff\n\n[!\\Cream Puff with the Cake family](https://twibooru.org/578922)';
const malformedReturn = callback+'#profile='+encodeURIComponent(malformedProfile);
f=fixture({url:collectLaunch,text:'',resultLinks:[malformedReturn]});
f.tick(2500);f.tick(2500);
assert.equal(f.navigations.length,0,'Malformed image syntax never reaches the local profile cache');
const profilePayload = JSON.stringify({type:'sweetiebot-pony-profile-v1',callback,profile:profileMarkdown});
f=fixture({url:collectLaunch,text:'',resultLinks:[malformedReturn],assistantCodes:[profilePayload]});
f.tick(2500);f.tick(2500);
assert.deepEqual(f.navigations,[profileReturn],'The structured profile recovers a malformed model-generated link');
assert.equal(new URLSearchParams(new URL(f.navigations[0]).hash.slice(1)).get('profile'),profileMarkdown);
const wrappedCallback = `[${callback}](${callback})`;
const otherCallback = callback.replace('11111111-', '99999999-');
for (const [reportedCallback, expected] of [
  [wrappedCallback, [profileReturn]],
  [`[${otherCallback}](${otherCallback})`, []],
  [`[${callback}](${otherCallback})`, []],
]) {
  const payload = JSON.stringify({type:'sweetiebot-pony-profile-v1',callback:reportedCallback,profile:profileMarkdown});
  f=fixture({url:collectLaunch,text:'',assistantCodes:[payload]});
  f.tick(2500);
  assert.deepEqual(f.navigations,expected,'Normalize only the Markdown self-link for this exact workflow');
}
const malformedPayload = JSON.stringify({type:'sweetiebot-pony-profile-v1',callback,profile:malformedProfile});
f=fixture({url:collectLaunch,text:'',assistantCodes:[malformedPayload]});
f.tick(2500);f.tick(2500);
assert.equal(f.navigations.length,0,'The structured fallback also rejects malformed image syntax');
const artworkLaunch = 'https://chatgpt.com/#'+new URLSearchParams({sweetiebot_pr:'1',q:'Return sweetiebot-pony-artwork-v1',return_to:callback});
const artwork = "[![Artist's 🦄 + art](https://example.com/new.png?x=1&y=2)](https://example.com/art?name=a+b&v=2)";
const artworkPayload = JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback,profile:artwork});
const artworkReturn = callback+'#profile='+encodeURIComponent(artwork).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
f=fixture({url:artworkLaunch,text:'',assistantCodes:[artworkPayload],streaming:true,backgroundStreaming:true});
f.tick(2500);assert.equal(f.navigations.length,0,'Artwork fallback waits for completed research');
f.setStreaming(false);f.tick();f.tick(2500);
assert.deepEqual(f.navigations,[artworkReturn],'Generate a valid artwork callback locally without any model link');
assert.equal(new URLSearchParams(new URL(f.navigations[0]).hash.slice(1)).get('profile'),artwork);
f=fixture({url:artworkLaunch,text:'',resultLinks:[callback+'#profile=broken'],modernAssistantCodes:[artworkPayload]});
f.tick(2500);assert.deepEqual(f.navigations,[artworkReturn],'Recover from an invalid model-generated artwork link');
f=fixture({url:artworkLaunch,text:'',assistantCodes:[JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback:wrappedCallback,profile:artwork})]});
f.tick(2500);assert.deepEqual(f.navigations,[artworkReturn],'Artwork returns through the same Markdown self-link recovery');
const noArt='No additional verified fan art found';
f=fixture({url:artworkLaunch,text:'',conversationCodes:[JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback,profile:noArt})]});
f.tick(2500);assert.deepEqual(f.navigations,[callback+'#profile='+encodeURIComponent(noArt)],'A zero-result search completes normally');
const emptyResult = callback+'#profile='+encodeURIComponent(noArt);
for (const result of [
  {assistantCodes:[JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback,profile:noArt+'.'})]},
  {resultLinks:[emptyResult+'.']}
]) {
  f=fixture({url:artworkLaunch,text:'',...result});
  f.tick(2500);
  assert.deepEqual(f.navigations,[emptyResult],'A trailing period in a zero-result response still returns automatically');
}
const secondArt = '[![Second artist](https://example.com/second.png)](https://example.com/other)';
f=fixture({url:artworkLaunch,text:'',assistantCodes:[
  JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback,profile:artwork+'\n\n'+secondArt})
]});
f.tick(2500);
assert.equal(new URLSearchParams(new URL(f.navigations[0]).hash.slice(1)).get('profile'),artwork+'\n'+secondArt);
for(const payload of [
  JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback:callback.replace(':1234',':4567'),profile:artwork}),
  JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback,profile:'[![incomplete](https://example.com/a.png)'}),
  JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback,profile:'[![Big](https://example.com/'+'a'.repeat(61000)+')](https://example.com/post)'}),
  JSON.stringify({type:'sweetiebot-pony-artwork-v1',callback,profile:'[![Big](https://example.com/'+'a'.repeat(81000)+')](https://example.com/post)'})
]){
  f=fixture({url:artworkLaunch,text:'',assistantCodes:[payload]});f.tick(3000);
  assert.equal(f.navigations.length,0,'Reject mismatched, malformed, and oversized artwork fallbacks');
}
f=fixture({url:collectLaunch,text:'',assistantCodes:[artworkPayload]});f.tick(3000);
assert.equal(f.navigations.length,0,'Artwork fallback cannot replace a normal pony biography');
const draftCallback=callback.replace('/pony','/draft');
const draftReturn=draftCallback+'#title=Fix%20italics&body=Verified%20description';
f=fixture({url:fragmentUrl+'&return_to='+encodeURIComponent(draftCallback),resultLinks:[draftReturn],hiddenStop:true});
f.tick(2500);
assert.deepEqual(f.navigations,[draftReturn], 'A hidden Stop button after completion must not block the PR return');
for(const bad of [returnUrl.replace(':1234',':4567'),returnUrl.replace('/pony','/draft'),returnUrl+'&publish=true']){
  f=fixture({url:collectLaunch,text:'',resultLinks:[bad]});f.tick(3000);
  assert.equal(f.navigations.length,0,'Collect only this workflow’s exact local callback');
}
console.log('Independent result collection checks passed.');

// A recognized stream error in this workflow retries the response, never Send.
const retryLaunch = mergeUrl + '&return_to=' + encodeURIComponent(mergeCallback);
f = fixture({ url: retryLaunch, text: '', streamError: true });
sendMerge(f); f.tick(2500);
assert.equal(f.retries(), 1);
assert.equal(f.clicks(), 1, 'Recovery never resubmits the original prompt');
f.tick(15000);
assert.equal(f.retries(), 1, 'An active recovered response cannot be retried again');
f = fixture({ url: retryLaunch, streamError: true, retryStartsStreaming: false });
f.tick(2500); f.tick(10000); f.tick(10000); f.tick(10000);
assert.equal(f.retries(), 2, 'Automatic response retries are bounded');
assert.match(f.retryNotices.at(-1).textContent, /stopped after two attempts/);
for (const options of [
  { hiddenRetry: true }, { streaming: true }, { resultLinks: [mergeReturn] }
]) {
  f = fixture({ url: retryLaunch, streamError: true, ...options });
  f.tick(2500);
  assert.equal(f.retries(), 0, 'Hidden controls, active generation and a ready handoff cannot trigger recovery');
}
f = fixture({ url: retryLaunch, streamError: true });
f.listeners.get('input').forEach(fn => fn({ type: 'input', isTrusted: true }));
f.tick(2500);
assert.equal(f.retries(), 0, 'A user editing the chat takes control of recovery');
f = fixture({ url: retryLaunch, streamError: true });
f.retryButton.parentElement.textContent = 'An unrelated operation failed Retry';
f.tick(2500);
assert.equal(f.retries(), 0, 'Only recognized response-stream errors are retried');
f = fixture({ url: mergeUrl, streamError: true });
f.tick(2500);
assert.equal(f.retries(), 0, 'No nonce-bound receiver means no automatic recovery');
console.log('Bounded workflow response-stream recovery checks passed.');
(async () => {
  // Staging is a last resort only: the 80 KB gzip URL budget must actually
  // be exceeded before any local POST occurs.
  const oversized = {version:1,repository:'owner/repo',results:[{
    number:41,headSha:'a'.repeat(40),baseSha:'b'.repeat(40),
    patch:crypto.randomBytes(100000).toString('base64'),explanation:'A complete text patch.'
  }]};
  const data = gzipSync(JSON.stringify(oversized), {level:9}).toString('base64url');
  assert(mergeCallback.length + '#result_gz='.length + data.length > 80000,
    'This fixture must exceed the inline URL limit');
  const id = crypto.createHash('sha256').update(Buffer.from(data,'base64url')).digest('hex');
  const shortLink = mergeCallback+'#result_id='+id;
  f = fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),text:'',
    resultLinks:[shortLink],assistantCodes:['SWEETIEBOT_HANDOFF_GZIP_V1:'+data]});
  sendMerge(f); // Initial Send is acknowledged before monitoring its answer.
  f.tick(2500);
  assert.equal(f.stagedRequests.length,1,'Oversized handoff is staged only once');
  assert.equal(f.stagedRequests[0].options.path,new URL(mergeCallback).pathname+'/stage',
    'Transport is restricted to the exact nonce-scoped local route');
  assert.equal(f.navigations.length,0,'Do not navigate before local staging acknowledgement');
  await new Promise(resolve => setImmediate(resolve));
  f.tick(2500);f.tick(2500);
  assert.deepEqual(f.navigations,[shortLink],'Compact Apply link activates after the local payload is stored');
  f.tick(30000);
  assert.equal(f.stagedRequests.length,1,'Never re-upload the staged payload');
  const small = gzipSync(JSON.stringify({version:1,repository:'owner/repo',results:[]})).toString('base64url');
  f = fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),text:'',
    assistantCodes:['SWEETIEBOT_HANDOFF_GZIP_V1:'+small]});
  f.tick();f.tick(2500);
  assert.equal(f.stagedRequests.length,0,'Normal-sized results never use local staging');
  console.log('One-time nonce-scoped large-payload handoff and compact-link checks passed.');
})().catch(error => { console.error(error); process.exitCode=1; });


(async () => {
  const completed = fixture({url:mergeUrl+'&return_to='+encodeURIComponent(mergeCallback),
    text:'',resultLinks:[compactUrl],hiddenStopAncestor:true});
  completed.tick(2500);
  assert.deepEqual(completed.navigations,[compactUrl],
    'A hidden Stop control must not block automatic Lindsey application');
  const restored = fixture({url:'https://chatgpt.com/g/g-p-test123/c/reloaded-merge',
    text:'Keep my unsent draft',recoveredCallback:mergeCallback,resultLinks:[compactUrl]});
  await new Promise(resolve=>setImmediate(resolve));
  restored.tick(2500);
  assert.deepEqual(restored.navigations,[compactUrl],
    'Reloaded merge chats automatically follow a complete handoff without an Apply click');
  assert.equal(restored.clicks(),0,'Recovery never clicks Send or resubmits the prompt');
  assert.equal(restored.composer.innerText,'Keep my unsent draft');
  const alreadyCollecting = fixture({url:resumeUrl,text:'Keep another draft',
    recoveredCallback:mergeCallback,resultLinks:[compactUrl]});
  await new Promise(resolve=>setImmediate(resolve));
  alreadyCollecting.tick(2500);
  assert.deepEqual(alreadyCollecting.navigations,[compactUrl],
    'A recovered collector must not duplicate an explicitly resumed collector');
  console.log('Automatic Apply after chat reload and hidden Stop control checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
