'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createMergeHandoff, promptBytes, MAX_PROMPT_BYTES } = require('../../extension/merge/handoff');
const root = path.join(__dirname, '../..');
const helpers = vm.createContext({ Date });
// The standalone helpers are tested without enabling automatic continuation.
vm.runInContext(fs.readFileSync(path.join(root, 'assets/codex/rate-limit-continuation.js'), 'utf8')
  .replace('__SCM_TOOLKIT_CONTINUE_AT_RESET_ENABLED__', 'false'), helpers);
vm.runInContext(fs.readFileSync(path.join(root, 'assets/codex/activity-cannon.js'), 'utf8'), helpers);
const now = new Date(2026, 9, 28, 20, 0).getTime();
assert.equal(helpers.scmToolkitRateLimitResetAt('Try again at 10:26 PM.', now), new Date(2026,9,28,22,26).getTime());
assert.equal(helpers.scmToolkitRateLimitResetAt('Try again in 2 minutes', now), now + 120000);
assert.equal(helpers.scmToolkitRateLimitResetAt('Try again later', now), null);
assert.equal(helpers.scmToolkitActivityMinutes('Working for 6m 20s'), 6);
assert.equal(helpers.scmToolkitActivityMinutes('Working for 59s'), 0);
assert.equal(helpers.scmToolkitActivityMinutes('Worked for 1h 2m'), 62);
assert.equal(helpers.scmToolkitActivityMinutes('Ordinary user text 6m'), null);
// Exercise a hydrated composer whose first synthetic Send click is ignored.
{
  const submit = fs.readFileSync(path.join(root, 'assets/browser/pull-request-submit.js'), 'utf8');
  const loop = submit.slice(submit.indexOf('  const normalize = text =>'),
    submit.indexOf('\n}\nscmToolkitStartPullRequestWorkflow();'));
  for (const [responseMode, effort, edited] of [
    ['thinking', 'high', false], ['thinking', 'high', true],
    ['instant', null, false], ['instant', null, true],
  ]) {
    let now = 100, clicks = 0, queued, modeReady = true;
    const messages = [];
    const composer = {value: 'Owned prompt', getClientRects: () => [1]};
    const button = {getClientRects: () => [1], getAttribute: () => null,
      click() { if (++clicks === 2) composer.value = ''; }};
    const window = {location: new URL('https://chatgpt.com/'), sessionStorage: {removeItem() {}}};
    const context = {window, URL, prompt: 'Owned prompt', responseMode, effort, fragmentLaunch: true,
      composerIsolated: false, inserting: false, launch: window.location, reportPrompt() {},
      initialSubmitted: false, Date: {now: () => now},
      setTimeout(fn) {queued = fn;}, clearTimeout() {},
      history: {replaceState() {}},
      document: {readyState: 'complete', addEventListener() {}, removeEventListener() {},
        querySelectorAll: () => messages, querySelector: selector => selector === '#prompt-textarea' ? composer : button}};
    context.sweetiebotEnsureMaximumThinking = (actualEffort, actualMode) => {
      assert.equal(actualEffort, effort);
      assert.equal(actualMode, responseMode);
      return modeReady;
    };
    vm.runInNewContext(loop, context);
    now += 750; queued();
    now += 750; queued();
    assert.equal(clicks, 1);
    assert.equal(context.initialSubmitted, false, 'A click is not submission confirmation');
    if (edited) composer.value = 'User changed this draft';
    modeReady = false;
    now += 2100; queued();
    assert.equal(clicks, 1, 'Retry must not send until the requested mode is reconfirmed');
    modeReady = true;
    queued();
    if (edited) assert.equal(clicks, 1, 'Never resend user-edited text');
    else {
      now += 750; queued();
      assert.equal(clicks, 2, 'Retry an ignored Send for the exact owned prompt');
      queued();
      assert.equal(context.initialSubmitted, false, 'Draft clearance alone does not confirm submission');
      messages.push({textContent: 'Owned prompt'});
      queued();
      assert.equal(context.initialSubmitted, true, 'Confirm only a matching user turn');
    }
  }
  const messages = [{textContent: 'Owned prompt'}], reports = [];
  let now = 100, clicks = 0, queued;
  const composer = {value: 'Owned prompt', getClientRects: () => [1]};
  let visibleComposer = composer, modelReady = false;
  const send = () => ({getClientRects: () => [1], getAttribute: () => null,
    click() { if (++clicks === 2) composer.value = ''; }});
  let button = send();
  const launch = new URL('https://chatgpt.com/');
  const document = {readyState: 'loading', addEventListener() {}, removeEventListener() {},
    querySelectorAll: () => messages, querySelector: selector => selector === '#prompt-textarea' ? visibleComposer
      : selector.startsWith('[contenteditable') ? undefined : button};
  vm.runInNewContext(loop, {URL, window: {location: launch}, launch,
    prompt: 'Owned prompt', responseMode: 'thinking', effort: 'high', fragmentLaunch: true, composerIsolated: false,
    initialSubmitted: false, reportPrompt: value => reports.push(value),
    Date: {now: () => now}, setTimeout(fn) { queued = fn; }, clearTimeout() {},
    history: {replaceState() {}}, sweetiebotEnsureMaximumThinking: () => modelReady, document});
  const tick = (ms = 250) => { now += ms; queued(); };
  tick(2000);
  assert.equal(clicks, 0, 'Wait for the document to load');
  document.readyState = 'interactive';
  tick(1000);
  assert.equal(clicks, 0, 'Wait for model confirmation');
  modelReady = true;
  tick();
  button = send();
  tick();
  assert.equal(clicks, 0, 'Wait for the replacement Send button to settle');
  tick(750);
  assert.equal(clicks, 1);
  visibleComposer = undefined;
  tick();
  visibleComposer = composer;
  tick();
  tick(2000);
  assert.equal(clicks, 1, 'Wait for the same draft and the Send button to settle before retrying');
  tick(750);
  assert.equal(clicks, 2, 'Retry the ignored click after the original draft reappears');
  messages.push({textContent: 'Unrelated draft'});
  tick(5000);
  assert.deepEqual(reports, [], 'A cleared editor and unrelated messages do not confirm Send');
  assert.equal(clicks, 2, 'Do not retry once the composer clears');
  messages.push({textContent: 'Owned prompt'});
  tick();
  assert.deepEqual(reports, [true], 'Confirm once a new matching user turn appears');
}
(async () => {
  const bridge = await createMergeHandoff({ repository: 'owner/repo', pullRequests: [{number:1,title:'Test',head:'topic',base:'main',headSha:'a'.repeat(40),url:'https://github.com/owner/repo/pull/1'}] }, {confirmPrompt:true});
  try {
    // Exercise the full serialized budget, including multibyte text and JSON escapes.
    const line = 'Complete selected review. 🪄\n';
    const overhead = promptBytes('');
    let prompt = line.repeat(Math.floor((MAX_PROMPT_BYTES - overhead) / (promptBytes(line) - overhead)));
    prompt += 'x'.repeat(MAX_PROMPT_BYTES - promptBytes(prompt));
    assert.equal(promptBytes(prompt), MAX_PROMPT_BYTES);
    bridge.setPrompt(prompt);
    const address = 'https://chatgpt.com/#' + new URLSearchParams({sweetiebot_merge:'1',return_to:bridge.url});
    assert(address.length < 250);
    assert.equal((await (await fetch(bridge.url + '/prompt')).json()).prompt, prompt);
    let promptHandler, transportHandler, collectorHandler, navigate;
    const frame={url:'https://chatgpt.com/'};
    const contents={mainFrame:frame, ipc:{handle(channel, handler){
      if (channel === 'sweetiebot:merge-prompt') promptHandler = handler;
      else if (channel === 'sweetiebot:merge-transport') transportHandler = handler;
      else if (channel === 'sweetiebot:merge-collector') collectorHandler = handler;
      else assert.fail('Unexpected native channel: ' + channel);
    }},
      getBackgroundThrottling:()=>true,setBackgroundThrottling(){},on(_event,listener){navigate=listener;}};
    vm.runInNewContext(fs.readFileSync(path.join(root,'assets/browser/pr-background.js'),'utf8'),
      {URL,URLSearchParams,fetch,AbortSignal,Uint8Array,TextDecoder,_view:{webContents:contents}});
    assert.equal(typeof transportHandler, 'function', 'Sandboxed gzip transport is registered alongside the prompt transport');
    await assert.rejects(transportHandler({senderFrame:frame},{action:'validate',data:'abc'}),/Invalid merge transport sender/);
    await assert.rejects(promptHandler({senderFrame:frame}),/Invalid merge prompt sender/);
    navigate({},address,false,true);
    assert.equal(JSON.parse(await promptHandler({senderFrame:frame})).prompt,prompt);
    const conversation = 'https://chatgpt.com/g/g-p-example/c/merge-chat';
    navigate({}, conversation, false, true);
    frame.url = conversation;
    await transportHandler({senderFrame:frame},{action:'prompt-result',submitted:true});
    assert.equal(await bridge.promptResult,true,'The correct workflow receives the browser confirmation');
    assert.equal(await collectorHandler({senderFrame:frame}), bridge.url,
      'A conversation reload recovers the original callback without a prompt');
    navigate({}, conversation, false, true);
    assert.equal(await collectorHandler({senderFrame:frame}), bridge.url);
    await assert.rejects(collectorHandler({senderFrame:{url:conversation}}), /Invalid merge collector sender/);
    navigate({}, 'https://chatgpt.com/c/unrelated-chat', false, true);
    frame.url = 'https://chatgpt.com/c/unrelated-chat';
    await assert.rejects(collectorHandler({senderFrame:frame}), /Invalid merge collector sender/,
      'Another chat cannot inherit merge authorization');
    frame.url = 'https://chatgpt.com/';
    navigate({},address,false,true);
    await assert.rejects(promptHandler({senderFrame:{url:frame.url}}),/Invalid merge prompt sender/);
    frame.url='https://evil.invalid/';
    await assert.rejects(promptHandler({senderFrame:frame}),/Invalid merge prompt sender/);
    frame.url='https://chatgpt.com/';
    navigate({},'https://evil.invalid/',false,true);
    await assert.rejects(promptHandler({senderFrame:frame}),/Invalid merge prompt sender/);

    assert.equal((await fetch(bridge.url + '/prompt',{headers:{Origin:'https://evil.invalid'}})).status,403);
    assert.equal((await (await fetch(bridge.url+'/status')).json()).phase,'ready','Reading a prompt never executes a merge');
    assert.throws(() => bridge.setPrompt(prompt + 'x'), /transport budget/);
    const loader = fs.readFileSync(path.join(root,'assets/browser/pull-request-submit.js'),'utf8').split('// Keep prompt bodies out of navigation URLs and browser-generated metadata.')[1];
    let received;
    const window = {location:new URL(address)};window.top=window;
    const errors=[];
    vm.runInNewContext(loader,{window,URL,URLSearchParams,TextEncoder,AbortSignal,
      document:{addEventListener(){},removeEventListener(){}},
      require(name){
        assert.equal(name,'electron','Sandbox uses only its supported Electron API');
        return {ipcRenderer:{async invoke(channel){
          assert.equal(channel,'sweetiebot:merge-prompt');
          return await (await fetch(bridge.url+'/prompt')).text();
        }}};
      },
      console:{error:(...args)=>errors.push(args)}, scmToolkitIsolateWorkflowDraft() {},
      history:{state:{},replaceState(_state,_title,url){window.location=new URL(url);}},
      scmToolkitStartPullRequestWorkflow(url){received=new URLSearchParams(new URL(url).hash.slice(1)).get('q');}});
    const deadline=Date.now()+5000;
    while(received===undefined && !errors.length && Date.now()<deadline) await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(errors,[]);
    assert.equal(received,prompt);
    assert.equal(window.location.href,'https://chatgpt.com/','The real page URL never receives the prompt');
    const recovery = fs.readFileSync(path.join(root,'assets/browser/pull-request-submit.js'),'utf8')
      .split('// Resume the existing collector after a reload or full conversation navigation.')[1]
      .split('// Keep prompt bodies out of navigation URLs and browser-generated metadata.')[0];
    const restoredWindow = {location:new URL(conversation)}; restoredWindow.top=restoredWindow;
    let resumed;
    vm.runInNewContext(recovery, {window:restoredWindow,URL,URLSearchParams,
      require(){return {ipcRenderer:{async invoke(channel){
        assert.equal(channel,'sweetiebot:merge-collector'); return bridge.url;
      }}};},
      scmToolkitStartPullRequestWorkflow(url){resumed=new URL(url);}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(resumed.pathname,new URL(conversation).pathname);
    const resumedArgs = new URLSearchParams(resumed.hash.slice(1));
    assert.equal(resumedArgs.get('sweetiebot_collect'),'1');
    assert.equal(resumedArgs.get('return_to'),bridge.url);
    assert.equal(resumedArgs.has('q'),false,'Recovery never resubmits the merge prompt');
    assert.equal(restoredWindow.location.href,conversation,'Recovery keeps transport out of the visible URL');
  } finally {bridge.dispose();}
  console.log('Large prompt transport, authorization boundaries, reset parsing and active cannon regressions passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
