"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const load = (name, context) => vm.runInContext(fs.readFileSync(path.join(__dirname,'../../assets/codex',name),'utf8'),context);
(async () => {
  let receive, clicked=0;
  const posted=[];
  const button={getClientRects:()=>[1],getAttribute:()=>null,click(){clicked++;},dispatchEvent(){throw Error('The already-open menu must not be toggled again');}};
  const context=vm.createContext({window:{addEventListener(_type,fn){receive=fn;}},requestAnimationFrame:fn=>fn(),document:{
    querySelectorAll:()=>[button],querySelector:selector=>selector.startsWith('button')?button:{}
  }});
  load('permissions-webview.js',context);
  const composerRuntime = fs.readFileSync(path.join(__dirname,'../../assets/codex/composer/layout.js'),'utf8');
  assert(!composerRuntime.includes('scm-toolkit-composer-more'));
  context.scmToolkitRegisterCodexPermissionsMenu({postMessage:message=>posted.push(message)});
  receive({data:{type:'sweetiebot-open-permissions'}}); assert.equal(clicked,1);
  assert.equal(posted.at(-1).type,'sweetiebot-permissions-opened');
  assert.equal(posted.at(-1).opened,true);
  assert.equal(posted.length,1,'Opening the native chooser only acknowledges UI; it never writes an access policy');
  const commands=new Map(),messages=[];
  const view={postMessage:async message=>{messages.push(message);if(message.type==='sweetiebot-open-permissions') provider.handleMessage(view,{type:'sweetiebot-permissions-opened',id:message.id,opened:true});return true;}};
  const provider={initializeWebview(){},handleMessage(){},sidebarView:{webview:view}};
  const editor={commands:{registerCommand:(id,fn)=>{commands.set(id,fn);return {dispose(){}};},executeCommand:async id=>assert.equal(id,'chatgpt.openSidebar')}};
  const host=vm.createContext({require,setTimeout,clearTimeout});load('permissions-host.js',host);
  const registration=host.scmToolkitRegisterCodexPermissions(provider,editor);
  provider.initializeWebview(view,'sidebar',()=>{});
  await commands.get('sweetiebot.codex.openPermissions')();assert.equal(messages.at(-1).type,'sweetiebot-open-permissions');
  registration.dispose();
  load('context-host.js', host);
  load('drafts-host.js', host);
  const disposals = [];
  let listenerDisposed = false;
  const webview = {
    async postMessage() { return true; },
    onDidReceiveMessage() { return { dispose() { listenerDisposed = true; } }; }
  };
  const panel = { webview, onDidDispose(callback) { disposals.push(callback); } };
  const sentinel = {};
  const modernProvider = {
    sidebarViews: new Set(),
    editorPanels: new Map(),
    handleMessage() {},
    initializeWebview(...args) {
      assert.equal(this, modernProvider);
      assert.deepEqual(args, [panel]);
      return sentinel;
    }
  };
  host.scmToolkitRegisterCodexSnapshotProvider(modernProvider, editor);
  host.scmToolkitRegisterCodexPermissions(modernProvider, editor);
  host.scmToolkitProtectCodexDrafts(modernProvider, editor);
  assert.equal(modernProvider.initializeWebview(panel), sentinel);
  assert.equal(disposals.length, 3, 'Each host wrapper listens for disposal on the native view');
  for (const dispose of disposals) dispose();
  assert(listenerDisposed, 'Disposal removes the context message listener');
  console.log('Magic permissions chooser opens the native menu.');
})().catch(error=>{console.error(error);process.exitCode=1;});
