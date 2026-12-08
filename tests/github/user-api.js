"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const {githubUserAPI, legacyAPI} = require('../../extension/github/user-api');

test('repository metadata and review writes preserve the user transport while server-side merges are blocked', async () => {
  const calls = [];
  const api = legacyAPI(githubUserAPI('fixture-token', async (url, options) => {
    calls.push({url, ...options});
    return {ok: true, status: 200, json: async () => ({allow_squash_merge: true})};
  }));
  assert.equal((await api('repos/owner/repo')).allow_squash_merge, true);
  await assert.rejects(api('repos/owner/repo/pulls/12/merge', 'PUT', ['-f', 'merge_method=squash']),
    {code: 'SWEETIEBOT_SENSITIVE_CONTENT'});
  assert.equal(calls.length, 1);
  await api('repos/owner/repo/issues/12/comments', 'POST', ['-f', 'body=Fictional review']);
  assert.equal(calls[0].url, 'https://api.github.com/repos/owner/repo');
  assert.equal(calls[0].headers.Authorization, 'Bearer fixture-token');
  assert.equal(calls[1].method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].body), {body: 'Fictional review'});
  for (const endpoint of ['https://evil.test/repos/owner/repo', 'repos/owner', 'repos/owner/repo?bad', 'users/owner']) {
    await assert.rejects(api(endpoint), /Invalid GitHub user API endpoint/);
  }
  assert.equal(calls.length, 2);
});

test('GitHub cooldown handling remains intact', async () => {
  const api = githubUserAPI('fixture-token', async () => ({ok:false,status:429,headers:{get:name=>name==='retry-after'?'60':null},json:async()=>({message:'API rate limit exceeded'})}));
  await assert.rejects(api('repos/owner/repo'), error => error.rateLimited === true && error.retryAt > Date.now());
});

test('GraphQL blocks publication and reports errors from permitted operations without replay', async () => {
  const calls=[];
  const api=legacyAPI(githubUserAPI('fixture-token',async(url,options)=>{
    calls.push({url,...options});
    return {ok:true,status:200,json:async()=>({errors:[{message:'Review rejected'}]})};
  }));
  await assert.rejects(api('graphql','POST',['-f','query=mutation { mergePullRequest(input:{}) { clientMutationId } }']),
    {code: 'SWEETIEBOT_SENSITIVE_CONTENT'});
  assert.equal(calls.length, 0);
  await assert.rejects(api('graphql','POST',['-f','query=mutation { addComment(input:{}) { clientMutationId } }']), /Review rejected/);
  assert.equal(calls.length,1,'A permitted review mutation must never be retried automatically');
  assert.equal(calls[0].url,'https://api.github.com/graphql');
  assert.equal(calls[0].headers.Authorization,'Bearer fixture-token');
  await assert.rejects(api('graphql'),/Invalid GitHub user API endpoint/);
});


test('transient reads retry with a bound, while writes and long server pauses never replay', async () => {
  for (const [method, retryAfter, expectedCalls, expectedDelay] of [['GET',null,2,500],['GET','2',2,2000],['GET','3600',1,null],['PUT',null,1,null]]) {
    let calls=0;const delays=[];
    const api=githubUserAPI('fixture-token',async()=>++calls===1?{ok:false,status:503,headers:{get:()=>retryAfter},json:async()=>({})}:{ok:true,status:200,json:async()=>({ok:true})}, {sleep:async ms=>delays.push(ms)});
    if(expectedCalls===1)await assert.rejects(api('repos/owner/repo',{method}),/HTTP 503/);
    else assert.equal((await api('repos/owner/repo',{method})).ok,true);
    assert.equal(calls,expectedCalls);assert.deepEqual(delays,expectedDelay===null?[]:[expectedDelay]);
  }
  let calls=0;
  const unavailable=githubUserAPI('fixture-token',async()=>{calls++;return {ok:false,status:502,json:async()=>({})};},{sleep:async()=>{}});
  await assert.rejects(unavailable('repos/owner/repo'),/HTTP 502/);assert.equal(calls,3);
});
