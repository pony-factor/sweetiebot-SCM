'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {gzipSync} = require('node:zlib');
const script = fs.readFileSync(require.resolve('../../extension/merge/handoff.html'),'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
async function page({raw, compressedRaw, stagedId, state, result, syncPreview = false, statusFailsDuringPost = false}) {
  const element = tag => ({ tag, children: [], textContent: '', className: '',
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    after(...nodes) { this.afterNodes = nodes; } });
  const status = element('p'), results = element('div'), summary = element('div');
  const navigations = [], posts = [];
  let poll;
  const sandbox = {URL,URLSearchParams,JSON,Error,Blob,DecompressionStream,TextDecoder,Uint8Array,atob,
    document:{title:'',getElementById:id=>({status,results,summary,'report-title':element('h2')})[id],
      querySelector:()=>element('span'),createElement:element},
    location:{hash:stagedId!==undefined?'#result_id='+stagedId:compressedRaw!==undefined?'#result_gz='+compressedRaw:raw===undefined?'':'#result='+encodeURIComponent(raw),pathname:'/lindsey-merge/nonce',assign:url=>navigations.push(url)},
    history:{replaceState(){}},setInterval:callback=>{poll=callback;return 1;},clearInterval(){},
    fetch:async (path,options)=> {
      if(options?.method==='POST') {
        posts.push(options.body);
        if (statusFailsDuringPost) {poll();await new Promise(resolve=>setImmediate(resolve));}
        return {ok:true,status:200,json:async()=>result};
      }
      assert.equal(path,'/lindsey-merge/nonce/status');
      if(statusFailsDuringPost) return {ok:false,status:404};
      return {ok:true,json:async()=>state};
    }
  };
  await vm.runInNewContext(syncPreview ? script.replace('__SYNC_PREVIEW__','true') : script,sandbox);
  return {status:status.textContent,summary:summary.textContent,cards:results.children,navigations,posts};
}
(async()=>{
  const result={results:[{number:1,status:'merged'}],continueUrl:'https://chatgpt.com/#sweetiebot_merge=1&q=next'};
  const fresh=await page({raw:JSON.stringify({version:1}),result});
  assert.equal(fresh.posts.length,1);
  assert.equal(fresh.summary,'1 PR processed');
  assert.equal(fresh.cards[0].children[0].children[0].textContent,'#1');
  assert.equal(fresh.cards[0].children[0].children[1].className,'flag merged');
  const pendingSync = await page({syncPreview:true,state:{phase:'finished',result:{syncPreview:true}}});
  assert.equal(pendingSync.summary,'Proposal received');
  assert.match(pendingSync.status,/Confirm branch sync in VS Code/);
  assert.deepEqual(pendingSync.cards,[],'The browser receipt exposes no second approval button');
  assert.deepEqual(pendingSync.posts,[]);
  const secondUrl = 'https://chatgpt.com/?sweetiebot_launch=second#sweetiebot_merge=1&sweetiebot_sync_preview=1';
  const firstReview = await page({syncPreview:true,state:{phase:'finished',result:{syncReviewPending:true,continueUrl:secondUrl}}});
  assert.equal(firstReview.summary,'Independent second review');
  assert.deepEqual(firstReview.navigations,[secondUrl]);
  assert.deepEqual(firstReview.posts,[]);
  const blocked = await page({state:{phase:'finished',result:{results:[{number:544,status:'blocked',
    reason:'Selected PR changed',url:'javascript:alert(1)'}],batch:{merged:[],deferred:[544]}}}});
  assert.equal(blocked.summary,'0 merged · 1 need attention');
  assert.equal(blocked.cards[0].children[1].textContent,'Selected PR changed');
  assert.equal(blocked.cards[0].children.length,2,'Unsafe URLs never become links');
  assert.equal(blocked.cards[1].className,'batch-summary');
  const linked = await page({state:{phase:'finished',result:{results:[{number:3,status:'merged',
    url:'https://github.com/pony-factor/sweetiebot-SCM/pull/3'}]}}});
  assert.equal(linked.cards[0].children[1].href,'https://github.com/pony-factor/sweetiebot-SCM/pull/3');
  assert.equal(linked.cards[0].children[1].rel,'noopener noreferrer');
  const firstFix = 'a'.repeat(40), secondFix = 'b'.repeat(40), syncCommit = 'c'.repeat(40);
  const syncResult = {number:298,status:'synced',base:'main',sha:syncCommit,resolutionCommits:[
    {sha:firstFix,path:'options.html',title:'Preserve feature controls'},
    {sha:secondFix,path:'tests/options.js',title:'Keep both test cases'},
    {sha:'../pull/298',title:'Do not link malformed SHAs'}
  ]};
  const receipt = await page({state:{phase:'finished',result:{
    repository:'pony-factor/flawless-GPT',results:[syncResult]}}});
  const links = receipt.cards[0].children[1].children.map(entry => entry.children[0]);
  assert.deepEqual(links.map(link => link.href), [firstFix, secondFix, syncCommit]
    .map(sha => 'https://github.com/pony-factor/flawless-GPT/commit/' + sha));
  assert.deepEqual(links.map(link => link.textContent), [
    'Preserve feature controls · options.html', 'Keep both test cases · tests/options.js', 'Sync branch to main'
  ]);
  for (const [repository, item] of [
    ['pony-factor/flawless-GPT', {...syncResult,status:'blocked'}],
    ['pony-factor/flawless-GPT', {...syncResult,unchanged:true}],
    ['https://example.invalid/repo', syncResult]
  ]) {
    const outcome = await page({state:{phase:'finished',result:{repository,results:[item]}}});
    assert.equal(outcome.cards[0].children.length,1,'Only published commits in a valid GitHub repository are linked');
  }
  const stylesheet = fs.readFileSync(require.resolve('../../extension/merge/header.css'),'utf8');
  const pageMarkup = fs.readFileSync(require.resolve('../../extension/merge/handoff.html'),'utf8');
  assert(pageMarkup.includes('__MERGE_HEADER_CSS__'));
  assert(pageMarkup.includes('class="merge-header"'));
  assert(stylesheet.includes('.merge-header .dashboard-brand'));
  assert.deepEqual(fresh.navigations,[result.continueUrl],'Continue immediately without a background-tab timer');
  const prepared={version:1,repository:'owner/repo',results:[{number:1,patch:'diff --git a/file b/file\\n'+'+one line\\n'.repeat(200)}]};
  const gz=gzipSync(Buffer.from(JSON.stringify(prepared)),{level:9}).toString('base64url');
  const compact=await page({compressedRaw:gz,result});
  assert.equal(compact.posts.length,1,'Gzip handoff is decoded and submitted once');
  assert.deepEqual(JSON.parse(compact.posts[0]),prepared,'Large repeated patch data is preserved byte-for-byte');
  const badGzip=await page({compressedRaw:gz.slice(0,-9)+'AAAAAAAAA'});
  assert.equal(badGzip.posts.length,0,'Damaged gzip never reaches the local executor');
  assert.match(badGzip.status,/incomplete|malformed/);
  const id='a'.repeat(64);
  const staged=await page({stagedId:id,result});
  assert.deepEqual(JSON.parse(staged.posts[0]), {handoffId:id},
    'The short link sends only its verified token; no unzip or patch copy on the Apply page');
  const untrusted=await page({stagedId:'../../bad',result});
  assert.equal(untrusted.posts.length,0,'Malformed staged link must not submit');
  const legacy=await page({raw:'{}',result,statusFailsDuringPost:true});
  assert.deepEqual(legacy.navigations,[result.continueUrl],'A missing status endpoint cannot discard a successful original apply response');
  assert.equal(legacy.posts.length,1,'Failed status polling never retries Git execution');
  const reload=await page({state:{phase:'finished',result}});
  assert.equal(reload.posts.length,0,'Reload never repeats local Git execution');
  assert.deepEqual(reload.navigations,[result.continueUrl],'Reload recovers a completed continuation');
  const running=await page({state:{phase:'running'}});
  assert(running.status.includes('still running'));
  assert.equal(running.posts.length,0);
  const malformed=await page({raw:'{"version":1,"patch":"unfinished'});
  assert(malformed.status.includes('No Git operation was started'));
  assert.equal(malformed.posts.length,0);
  const unsafe=await page({state:{phase:'finished',result:{...result,continueUrl:'https://evil.invalid/#sweetiebot_merge=1'}}});
  assert.equal(unsafe.navigations.length,0);
  assert(unsafe.status.includes('Invalid batch continuation'));
  console.log('Handoff page reload recovery, no duplicate execution, malformed input and continuation checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
