'use strict';
async function readPrompt(address) {
  const args = new URLSearchParams(new URL(address).hash.slice(1));
  assert.equal(args.has('q'), false, 'Prompt bodies must never appear in launch URLs');
  assert(address.length < 500, 'Launch metadata remains bounded independently of prompt size');
  return (await (await fetch(args.get('return_to') + '/prompt')).json()).prompt;
}

const assert = require('node:assert/strict');
const { createMergeBatch, recordBatchActivity } = require('../../extension/merge/batch');
const { readMergeChecks, waitForMergeChecks } = require('../../extension/merge/checks');
const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), d = 'd'.repeat(40), e = 'e'.repeat(40);
const selection = { repository: 'owner/repo', pullRequests: [1, 2].map(number => ({ number,
  title: 'Feature ' + number, url: 'https://github.com/owner/repo/pull/' + number,
  head: 'feature-' + number, headSha: number === 1 ? a : b, base: 'main' })) };

async function submit(url, results, deferred) {
  const target = new URL(url);
  const launch = new URLSearchParams(target.hash.slice(1));
  const callback = launch.get('return_to') || url;
  const response = await fetch(callback, { method: 'POST',
    headers: { Origin: new URL(callback).origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 1, repository: 'owner/repo', results, ...(deferred ? { deferred } : {}) }) });
  return { status: response.status, value: await response.json() };
}
const item = (number, baseSha, patch = null, headSha = number === 1 ? a : b) => ({ number,
  headSha, baseSha, patch, explanation: number === 1 ? 'Preserve the main calculation fix.' : 'Add the optional feature without undoing the calculation fix.' });

(async () => {
  // A GPT wait starts one step clock. Duplicate snapshots are not progress;
  // changed messages in the same phase are updates, not new steps.
  const activities = {}, started = '2026-10-27T15:00:00Z';
  const updated = '2026-10-27T15:01:00Z', nextRound = '2026-10-27T15:02:00Z';
  recordBatchActivity(activities, 1, 'reviewing', 'Waiting for GPT', 2, started);
  assert.deepEqual(activities[1], {
    phase: 'reviewing', message: 'Waiting for GPT', round: 2, at: started
  }, 'A fresh review has no artificial last-update timestamp');
  recordBatchActivity(activities, 1, 'reviewing', 'Waiting for GPT', 2, updated);
  assert.equal(activities[1].at, started, 'An unchanged activity snapshot cannot restart the step');
  assert.equal(Object.hasOwn(activities[1], 'updatedAt'), false,
    'An unchanged snapshot is not a progress heartbeat');
  recordBatchActivity(activities, 1, 'reviewing', 'GPT received the revised diff', 2, updated);
  assert.equal(activities[1].at, started);
  assert.equal(activities[1].updatedAt, updated,
    'A meaningful same-step change records an independent update time');
  recordBatchActivity(activities, 1, 'reviewing', 'Waiting for GPT', 3, nextRound);
  assert.equal(activities[1].at, nextRound, 'A different review round starts a fresh step');
  assert.equal(Object.hasOwn(activities[1], 'updatedAt'), false);
  recordBatchActivity(activities, 1, 'applying', 'Handoff returned', 3, updated);
  assert.equal(activities[1].at, updated, 'A phase transition starts a fresh step');
  assert.equal(Object.hasOwn(activities[1], 'updatedAt'), false);

  // This starts the real coordinator and handoff without GitHub mutations.
  // The PR's base.sha intentionally lags the live exact Git ref.
  const stackedBase = 'release/v2';
  const stacked = { ...selection, pullRequests: [{ ...selection.pullRequests[0], base: stackedBase }] };
  const exactRef = 'refs/heads/' + stackedBase;
  const prSnapshot = { number: 1, state: 'open', title: stacked.pullRequests[0].title,
    head: { ref: stacked.pullRequests[0].head, sha: a, repo: { full_name: selection.repository } },
    base: { ref: stackedBase, sha: c, repo: { full_name: selection.repository } } };
  const baseOptions = (refResponse, { branch, fresh = prSnapshot, requests = [] } = {}) => ({
    destination: 'https://chatgpt.com/',
    execute: async () => assert.fail('Verification alone must never apply a merge'),
    api: async endpoint => {
      requests.push(endpoint);
      if (endpoint === 'repos/owner/repo/pulls/1') return fresh;
      if (endpoint === 'repos/owner/repo/branches/release%2Fv2') return branch ?? { name: stackedBase, commit: {} };
      assert.equal(endpoint, 'repos/owner/repo/git/ref/heads/release/v2');
      return refResponse;
    }
  });
  const ref = { ref: exactRef, object: { type: 'commit', sha: d } };
  const verified = await createMergeBatch(stacked, baseOptions(ref));
  try { assert.equal(verified.state().pullRequests[0].baseSha, d); }
  finally { verified.dispose(); }
  for (const bad of [
    { ...ref, ref: exactRef + '-other' },
    { ...ref, object: { type: 'tag', sha: d } },
    { ...ref, object: { type: 'commit', sha: 'abc' } },
    [ref]
  ]) await assert.rejects(createMergeBatch(stacked, baseOptions(bad)), /Cannot verify the remaining PR base for #1/);
  const wrongBase = { ...prSnapshot, base: { ...prSnapshot.base, repo: { full_name: 'other/repo' } } };
  const requests = [];
  const refused = await createMergeBatch(stacked, baseOptions(ref, { fresh: wrongBase, requests }));
  try {
    assert.equal(refused.state().deferred[0].kind, 'snapshot_changed');
    assert.deepEqual(requests, ['repos/owner/repo/pulls/1']);
  } finally { refused.dispose(); }

  let base = c, calls = 0, secondAttempt = 0;
  const prs = new Map(selection.pullRequests.map(pr => [pr.number, { ...pr }]));
  const api = async endpoint => {
    if (endpoint.includes('/branches/')) return { commit: { sha: base } };
    const number = Number(endpoint.split('/').at(-1)), pr = prs.get(number);
    assert(pr);
    return { number, state: 'open', draft: false, title: pr.title,
      mergeable: number !== 2 || base === c, head: { ref: pr.head, sha: pr.headSha, repo: { full_name: 'owner/repo' } },
      base: { ref: pr.base } };
  };
  const batch = await createMergeBatch(selection, { api, destination: 'https://chatgpt.com/', execute: async input => {
    calls++;
    const selected = input.results[0];
    if (!selected) return { repository: 'owner/repo', results: [] };
    if (selected.number === 1) { base = d; return { repository: 'owner/repo', results: [{ number: 1,
      status: 'merged', merged: true, githubMerged: true, sha: d, headSha: a, previousHeadSha: a }] }; }
    secondAttempt++;
    assert.equal(selected.baseSha, d, 'Later work uses the base that actually merged');
    return { repository: 'owner/repo', results: [{ number: 2, merged: secondAttempt > 1, githubMerged: secondAttempt > 1,
      status: secondAttempt === 1 ? 'needs_resolution' : 'merged', sha: e,
      conflictPaths: secondAttempt === 1 ? ['price.js'] : [], baseSha: d }] };
  } });
  try {
    assert(batch.instructions.includes('INTELLIGENT MERGE ORDER'));
    assert.equal(batch.state().activities[1].phase, 'reviewing');
    assert.match(batch.state().activities[1].message, /waiting for GPT/);
    const unwantedSync = await submit(batch.url, [{ ...item(1, c), operation: 'sync' }]);
    assert.equal(unwantedSync.status, 400, 'Automatic merge rounds must reject PR synchronization');
    const tooMany = await submit(batch.url, [item(1, c), item(2, c)]);
    assert.equal(tooMany.status, 400);
    assert.equal(calls, 0, 'Do not prepare stale multi-PR patches in one round');
    const first = await submit(batch.url, [item(1, c)]);
    assert.equal(first.value.batch.merged.length, 1);
    assert.equal(first.value.batch.activities[1].phase, 'merged');
    assert.equal(first.value.batch.activities[2].phase, 'reviewing');
    let prompt = await readPrompt(first.value.continueUrl);
    assert(prompt.includes('Preserve the main calculation fix.'));
    assert(prompt.includes('GITHUB REVIEW PUBLICATION POLICY'));
    assert(prompt.includes('publish zero inline comments'));
    assert(prompt.includes('decision commit titles/bodies'));
    assert(prompt.includes('sweetiebot-merge-options'), 'Automatic rounds reuse the existing selectable recommendation format');
    assert(prompt.includes('Automatic reviews belong to the Lindsey GitHub App'));
    assert(prompt.includes('no personal-account fallback'));
    assert(prompt.includes('Only defer genuinely different behavioral outcomes'));
    assert(prompt.includes('"baseAdvancedByEarlierWork":true'));
    assert(prompt.includes('"initiallyMergeable":true'));
    const conflict = await submit(first.value.continueUrl, [item(2, d)]);
    prompt = await readPrompt(conflict.value.continueUrl);
    assert(prompt.includes('price.js'));
    assert(prompt.includes('needs_resolution'));
    assert.equal(conflict.value.batch.deferred.length, 0, 'A routine overlap does not request human input');
    const resolved = await submit(conflict.value.continueUrl, [item(2, d, 'complete current-base patch\n')]);
    assert.equal(resolved.value.batch.merged.length, 2);
    assert.equal(resolved.value.continueUrl, undefined);
    await submit(batch.url, [item(1, c)]);
    assert.equal(calls, 3, 'Replaying an earlier round cannot execute it twice');
  } finally { batch.dispose(); }

  let repairAttempts=0;
  const repairSelection={...selection,pullRequests:[selection.pullRequests[0]]};
  const repair=await createMergeBatch(repairSelection,{api,destination:'https://chatgpt.com/',branchOnly:true,
    execute:async body=>{
      assert.equal(body.results[0].operation,'sync');repairAttempts++;
      return {repository:selection.repository,results:[{number:1,status:repairAttempts===1?'needs_resolution':'synced',
        merged:false,sha:a,previousHeadSha:a,additionalFiles:repairAttempts===1?[]:['tests/supporting.test.mjs'],conflictPaths:repairAttempts===1?['options.html']:[]}]};
    }});
  try {
    const forbidden=await submit(repair.url,[{...item(1,c),operation:'merge'}]);
    assert.equal(forbidden.status,400);assert.equal(repairAttempts,0);
    const first=await submit(repair.url,[{...item(1,c),operation:'sync'}]);
    assert(first.value.continueUrl,'Manual PR repair automatically continues after discovering conflicts');
    const prompt=await readPrompt(first.value.continueUrl);
    assert(prompt.includes('BRANCH-ONLY EXECUTION'));
    assert(prompt.includes('options.html'));
    const second=await submit(first.value.continueUrl,[{...item(1,c,'complete patch\n'),operation:'sync'}]);
    assert.equal(second.value.batch.prepared.length,1);
    assert.deepEqual(second.value.batch.prepared[0].additionalFiles, ['tests/supporting.test.mjs'],
      'Restored batch history retains the additional repair file highlights');
    assert.equal(second.value.batch.merged.length,0,'A branch fix never claims a merge');
    assert.equal(second.value.continueUrl,undefined,'Successful synchronization finishes the repair loop');
  } finally {repair.dispose();}

  let fullRepairExecutions = 0;
  const fullRepair = await createMergeBatch(repairSelection, { api, destination: 'https://chatgpt.com/',
    branchOnly: true, fullSyncRepair: true,
    collectSyncEvidence: async pr => ({ headSha: pr.headSha, baseSha: pr.baseSha,
      mergeBaseSha: 'f'.repeat(40), status: 'conflicts', conflictPaths: ['first-attempt.js'],
      ancestorToHead: { text: '+topic evidence' }, ancestorToIncoming: { text: '+incoming evidence' },
      changeInventory: { files: [{ changes: [{ id: 'incoming:fixture:0' }] }] } }),
    execute: async () => {
      fullRepairExecutions++;
      return { repository: selection.repository,
        results: [{ number: 1, status: 'needs_resolution', conflictPaths: ['options.html'],
          reason: 'Resolve every conflicted file in the patch or explicitly keep the incoming file unchanged.' }] };
    } });
  try {
    const prompt = await readPrompt(fullRepair.url);
    assert.match(prompt, /Choose the design yourself/);
    assert.match(prompt, /one commit per related repair category/);
    assert.match(prompt, /groupTitle/);
    assert.match(prompt, /skipping unchanged decision groups/);
    assert.match(prompt, /first-attempt\.js/);
    assert.match(prompt, /"mergeBaseSha":"f{40}"/);
    assert.match(prompt, /\+topic evidence/);
    assert.match(prompt, /\+incoming evidence/);
    assert.match(prompt, /supporting source or test files/);
    assert.match(prompt, /title and body you would use/);
    assert(!prompt.includes('resolutionHunks') && !prompt.includes('AUTOMATIC SEQUENTIAL BULK MERGE'));
    const flags = new URLSearchParams(new URL(fullRepair.url).hash.slice(1));
    assert(prompt.includes('[Apply with Lindsey](<' + flags.get('return_to') + '#result_gz='));
    assert.match(prompt, /Never return a raw diff by itself/);
    assert.equal(flags.has('sweetiebot_sync_preview'), false, 'Full PR repair can recover an incomplete result');
    const proposed = { ...item(1, base, 'partial patch'), operation: 'sync' };
    const first = await submit(fullRepair.url, [proposed]);
    assert.equal(first.status, 200);
    assert.equal(fullRepairExecutions, 0, 'First proposal may not execute Git');
    assert(first.value.continueUrl);
    const secondPrompt = await readPrompt(first.value.continueUrl);
    assert.match(secondPrompt, /INDEPENDENT SECOND PASS/);
    const review = JSON.parse(secondPrompt.slice(secondPrompt.lastIndexOf('\n\n') + 2));
    assert.deepEqual(review.firstProposal, proposed);
    assert.equal((await submit(first.value.continueUrl, [proposed])).status, 400);
    assert.equal((await submit(first.value.continueUrl, [{ ...proposed, reviewOf: review.reviewOf, reviewedChangeIds: [] }])).status, 400);
    const incomplete = await submit(first.value.continueUrl, [{ ...proposed,
      reviewOf: review.reviewOf, reviewedChangeIds: review.reviewedChangeIds }]);
    assert.equal(incomplete.status, 200);
    assert.equal(fullRepairExecutions, 1);
    assert.equal(incomplete.value.batch.deferred.length, 0);
    const retryPrompt = await readPrompt(incomplete.value.continueUrl);
    assert.match(retryPrompt, /options\.html/);
    assert.match(retryPrompt, /Resolve every conflicted file/);
  } finally { fullRepair.dispose(); }

  // Choices travel through the local handoff rather than a personal connector.
  {
    const decision = { number: 1, headSha: a, kind: 'human_review', reason: 'Two incompatible storage scopes.',
      paths: ['settings.js'], decisions: [{ path: 'settings.js', title: '❓ Choose the storage scope',
        description: 'Shared and isolated storage have different behavior.' }] };
    const review = await createMergeBatch({ ...selection, pullRequests: [selection.pullRequests[0]] }, {
      api, destination: 'https://chatgpt.com/', execute: async () => ({ results: [] })
    });
    try {
      const invalid = await submit(review.url, [], [{ ...decision, paths: ['../outside.js'] }]);
      assert.equal(invalid.status, 400, 'Unsafe decision paths cannot reach publication');
      const returned = await submit(review.url, [], [decision]);
      assert.equal(returned.status, 200);
      assert.deepEqual(returned.value.batch.deferred[0].decisions, decision.decisions);
      assert.deepEqual(returned.value.batch.deferred[0].paths, ['settings.js']);
    } finally { review.dispose(); }
  }

  // GitHub retargets children to the merged parent's destination when its
  // branch is deleted. Unrelated base changes still require a fresh selection.
  for (const [retarget, headChanged] of [['main', false], ['unrelated', false], ['main', true]]) {
    let parentMerged = false;
    const stack = { ...selection, pullRequests: selection.pullRequests.map(pr =>
      pr.number === 2 ? { ...pr, base: 'feature-1' } : pr) };
    const stacked = await createMergeBatch(stack, {
      destination: 'https://chatgpt.com/',
      api: async endpoint => {
        if (endpoint.includes('/branches/')) return { commit: { sha: parentMerged ? d : c } };
        if (endpoint.includes('/compare/')) return { status: 'ahead', ahead_by: 1, merge_base_commit: { sha: b } };
        const pr = stack.pullRequests.find(pr => endpoint.endsWith('/' + pr.number));
        return { state: 'open', draft: false, title: pr.title,
          head: { ref: pr.head, sha: pr.number === 2 && parentMerged && headChanged ? e : pr.headSha,
            repo: { full_name: stack.repository } },
          base: { ref: pr.number === 2 && parentMerged ? retarget : pr.base } };
      },
      execute: async (input, snapshot) => {
        const number = input.results[0].number;
        if (number === 2) assert.equal(snapshot.pullRequests[0].base, 'main');
        parentMerged = true;
        return { repository: stack.repository, results: [{ number, status: 'merged', merged: true, githubMerged: true, sha: d }] };
      }
    });
    try {
      const premature = await submit(stacked.url, [item(2, c)]);
      assert.equal(premature.status, 400, 'A selected child cannot merge before its ancestor');
      assert.equal(parentMerged, false, 'Dependency rejection performs no local execution');
      const first = await submit(stacked.url, [item(1, c)]);
      if (retarget === 'main') {
        assert.equal(first.value.batch.pullRequests.find(pr => pr.number === 2).base, 'main');
        assert.deepEqual(first.value.batch.deferred, []);
        assert.equal(first.value.batch.pullRequests.find(pr => pr.number === 2).headSha,
          headChanged ? e : b, 'A linear fix to the child branch is adopted after the parent merge');
        const second = await submit(first.value.continueUrl, [item(2, d, null, headChanged ? e : b)]);
        assert.equal(second.value.batch.merged.length, 2);
      } else {
        assert.equal(first.value.continueUrl, undefined);
        assert.equal(first.value.batch.deferred[0].number, 2);
        assert.equal(first.value.batch.deferred[0].kind, 'snapshot_changed');
      }
    } finally { stacked.dispose(); }
  }

  let repairedHead=a;
  const parallelConflict=await createMergeBatch(selection,{parallelConflicts:true,destination:'https://chatgpt.com/',
    api:async endpoint=>{
      if(endpoint.includes('/branches/'))return {commit:{sha:c}};
      if(endpoint.includes('/compare/'))return {status:'ahead',ahead_by:1,merge_base_commit:{sha:a}};
      const number=Number(endpoint.split('/').at(-1)),pr=selection.pullRequests.find(pr=>pr.number===number);
      return {state:'open',draft:false,title:pr.title,head:{ref:pr.head,sha:number===1?repairedHead:b,
        repo:{full_name:'owner/repo'}},base:{ref:pr.base}};
    },onResult:async()=>assert.equal(await parallelConflict.reconcile([1]),null,
      'A dashboard refresh inside the result callback must not wait for that callback'),
    execute:async()=>({repository:'owner/repo',results:[{number:1,merged:false,status:'needs_resolution',conflictPaths:['feature.js']}]})});
  try {
    const next=await submit(parallelConflict.url,[item(1,c)]);
    assert(!next.value.batch.deferred.some(pr=>pr.number===1),
      'A textual conflict stays owned by its merge lane until resolved or its retry budget is exhausted');
    assert(next.value.continueUrl,'Reviewing continues for other PRs while conflict repair runs');
    repairedHead=e;
    const refreshed=await parallelConflict.reconcile([1]);
    assert(refreshed.url,'A verified append-only repair rejoins the merge queue');
    assert(!parallelConflict.state().deferred.some(pr=>pr.number===1));
  } finally {parallelConflict.dispose();}

  // A prepared head is accepted only as a result of our own local executor.
  const one = { ...selection, pullRequests: [selection.pullRequests[0]] };
  let currentHead = a, attempts = 0;
  const ownApi = async endpoint => endpoint.includes('/branches/') ? { commit: { sha: c } } : {
    state: 'open', draft: false, title: 'Feature 1', head: { ref: 'feature-1', sha: currentHead,
      repo: { full_name: 'owner/repo' } }, base: { ref: 'main' } };
  currentHead = e;
  const staleRepair = await createMergeBatch(one, { api: ownApi, branchOnly: true, allowHeadAdvance: false });
  try {
    assert.equal(staleRepair.url, undefined, 'A queued automatic repair stays bound to the validated head');
    assert.equal(staleRepair.state().deferred[0].kind, 'snapshot_changed');
  } finally { staleRepair.dispose(); }
  currentHead = a;
  const own = await createMergeBatch(one, { api: ownApi, destination: 'https://chatgpt.com/', execute: async () => {
    attempts++; currentHead = e;
    return { repository: 'owner/repo', results: [{ number: 1, status: attempts === 1 ? 'waiting' : 'merged',
      merged: attempts > 1, githubMerged: attempts > 1, sha: e, previousHeadSha: attempts === 1 ? a : e }] };
  } });
  try {
    const prepared = await submit(own.url, [item(1, c)]);
    assert(prepared.value.continueUrl);
    const finished = await submit(prepared.value.continueUrl, [item(1, c, null, e)]);
    assert.equal(finished.value.batch.merged.length, 1);
  } finally { own.dispose(); }

  // A fix pushed while GPT is reviewing must replace the stale handoff
  // instead of waiting for a completed, failed, or explicitly deferred round.
  {
    let liveHead = a, executions = 0;
    const resumed = await createMergeBatch(one, {
      destination: 'https://chatgpt.com/',
      api: async endpoint => {
        if (endpoint.includes('/branches/')) return { commit: { sha: c } };
        if (endpoint.includes('/compare/')) return {
          status: 'ahead', ahead_by: 1, merge_base_commit: { sha: a }
        };
        return { state: 'open', draft: false, title: 'Feature 1', mergeable: null,
          head: { ref: 'feature-1', sha: liveHead, repo: { full_name: one.repository } },
          base: { ref: 'main' } };
      },
      execute: async input => {
        executions++;
        assert.equal(input.results[0].headSha, e);
        return { repository: one.repository, results: [{
          number: 1, status: 'merged', merged: true, githubMerged: true, sha: d
        }] };
      }
    });
    try {
      const stale = resumed.url;
      liveHead = e;
      const next = await resumed.reconcile([1]);
      assert(next?.url, 'An external fast-forward starts a fresh GPT handoff');
      assert.equal(resumed.state().pullRequests[0].headSha, e);
      assert.equal(resumed.state().deferred.length, 0);
      assert.equal(await resumed.reconcile([1]), null, 'The same head cannot restart the batch twice');
      await assert.rejects(() => submit(stale, [item(1, c)]),
        'The previous handoff is invalidated before its patch can execute');
      const prompt = await readPrompt(next.url);
      assert(prompt.includes('"headSha":"' + e + '"'), 'The new review receives the current PR head');
      const finished = await submit(next.url, [item(1, c, null, e)]);
      assert.equal(finished.value.batch.merged.length, 1);
      assert.equal(executions, 1);
    } finally { resumed.dispose(); }
  }

  // Unchanged branch-only results must stop rather than repeatedly retrying.
  // Dashboard polling can recover a repaired head without executing an old
  // patch, accepting rewritten history, or retrying a human decision.
  for (const mode of ['repaired', 'rewritten', 'retitled', 'human', 'running']) {
    let liveHead = a, applied = 0, title = 'Feature 1', release;
    const gate = new Promise(resolve => { release = resolve; });
    const recovery = await createMergeBatch(one, {
      destination: 'https://chatgpt.com/',
      api: async endpoint => {
        if (endpoint.includes('/compare/')) return { status: mode === 'rewritten' ? 'diverged' : 'ahead', merge_base_commit: { sha: a } };
        if (endpoint.includes('/branches/')) return { commit: { sha: c } };
        return { state: 'open', draft: false, title, mergeable: true,
          head: { ref: 'feature-1', sha: liveHead, repo: { full_name: one.repository } }, base: { ref: 'main' } };
      },
      execute: async () => {
        applied++;
        if (mode === 'running') await gate;
        return { repository: one.repository, results: [{ number: 1, status: applied === 1 ? 'blocked' : 'merged',
          merged: applied > 1, githubMerged: applied > 1, sha: e, reason: 'Selected PR head, base or title changed; prepare a fresh handoff.' }] };
      }
    });
    try {
      let pending;
      if (mode === 'human') await submit(recovery.url, [], [{ number: 1, headSha: a, kind: 'human_review', reason: 'Choose incompatible API behavior.' }]);
      else if (mode === 'running') {
        pending = submit(recovery.url, [item(1, c)]);
        while (!applied) await new Promise(resolve => setImmediate(resolve));
      } else await submit(recovery.url, [item(1, c)]);
      liveHead = e;
      if (mode === 'retitled') title = 'Different scope';
      let refreshed = false;
      const refresh = recovery.reconcile([1],{waitForIdle:true}).then(value => { refreshed = true; return value; });
      if (mode === 'running') {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(refreshed, false, 'A parallel repair waits for the active handoff');
        release(); await pending;
      }
      const next = await refresh;
      if (mode === 'running') { assert(next.url, 'The completed repair is requeued after the active handoff'); }
      else if (mode !== 'repaired') {
        assert.equal(next, null);
        assert.equal(recovery.state().pullRequests[0].headSha, a);
      } else {
        assert(next.url, 'A repaired deferred PR receives a fresh review');
        assert.equal(recovery.state().deferred.length, 0);
        assert.equal(recovery.state().pullRequests[0].headSha, e);
        assert.equal(await recovery.reconcile([1]), null, 'Polling the same repaired head cannot launch duplicate work');
        const old = await fetch(new URLSearchParams(new URL(recovery.url).hash.slice(1)).get('return_to')).catch(() => null);
        assert.equal(old, null, 'The stale patch endpoint is retired');
        const done = await submit(next.url, [item(1, c, null, e)]);
        assert.equal(done.value.batch.merged.length, 1);
        assert.equal(applied, 2, 'Only the fresh reviewed handoff reaches execution');
      }
    } finally { release(); recovery.dispose(); }
  }

  currentHead = a;
  for (const githubMerged of [false, undefined]) {
    let observed;
    const staleWorker=await createMergeBatch(one,{api:ownApi,destination:'https://chatgpt.com/',
      onResult:async result=>{observed=result;},execute:async()=>({repository:one.repository,
        results:[{number:1,status:'merged',merged:true,githubMerged,prClosed:true,sha:d}]})});
    try {
      const stopped=await submit(staleWorker.url,[item(1,c)]);
      assert.equal(stopped.value.batch.merged.length,0,'Legacy closure reports cannot count as merged');
      assert.equal(stopped.value.batch.deferred.length,1,'Do not rerun the affected PR');
      assert.equal(observed.results[0].merged,false,'Reject the report before downstream publication');
      assert.match(observed.results[0].reason,/closed PR/);
    } finally {staleWorker.dispose();}
  }
  const noOp = await createMergeBatch(one, { api: ownApi, destination: 'https://chatgpt.com/',
    execute: async () => ({ repository: 'owner/repo', results: [{
      number: 1, status: 'synced', merged: false, unchanged: true, sha: a, previousHeadSha: a,
      reason: 'No merge conflicts; branch left unchanged.'
    }] }) });
  try {
    const unchanged = await submit(noOp.url, [item(1, c)]);
    assert.equal(unchanged.value.batch.merged.length, 0);
    assert.equal(unchanged.value.batch.deferred.length, 1);
    assert.equal(unchanged.value.continueUrl, undefined, 'No-op sync must not trigger another round');
  } finally { noOp.dispose(); }

  // A fresh failing head gets one bounded AI repair round, never a merge bypass.
  currentHead = a; attempts = 0;
  const failing = await createMergeBatch(one, { api: ownApi, destination: 'https://chatgpt.com/', execute: async () => {
    attempts++; currentHead = e;
    return { repository: 'owner/repo', results: [{ number: 1, status: 'checks_failed',
      merged: false, sha: e, previousHeadSha: attempts === 1 ? a : e,
      reason: 'GitHub pull requests: missing warning preference in test harness' }] };
  } });
  try {
    const failed = await submit(failing.url, [item(1, c)]);
    assert.equal(failed.value.batch.deferred.length, 1, 'CI failure stops the merge round');
    assert.equal(failed.value.batch.deferred[0].kind, 'failed_checks');
    assert.match(failed.value.batch.deferred[0].reason, /missing warning preference/);
    assert.equal(failed.value.batch.merged.length, 0);
    assert.equal(failed.value.continueUrl, undefined, 'Dedicated CI repair must precede another merge');
    assert.equal(attempts, 1, 'Do not resubmit unchanged failing trees');
    assert.equal(await failing.reconcile([], {recoveredCi: new Map([[1, a]])}), null,
      'Passing checks on an old head cannot clear the deferral');
    const recovered = await failing.reconcile([], {recoveredCi: new Map([[1, e]])});
    assert(recovered?.url, 'Passing rerun on the exact same head starts a fresh merge review');
    assert.equal(failing.state().deferred.length, 0);
    assert.equal(attempts, 1, 'A passing rerun requests review without automatically publishing a commit');
  } finally { failing.dispose(); }

  // Main may advance during preparation. Retry and adopt only our verified
  // prepared head, including when its first result is a base-refresh request.
  currentHead = a; attempts = 0;
  const raced = await createMergeBatch(one, { api: ownApi, destination: 'https://chatgpt.com/',
    onResult: async () => { throw Error('Dashboard closed'); }, execute: async () => {
      attempts++; currentHead = e;
      return { repository: 'owner/repo', results: [{ number: 1, status: attempts < 3 ? 'needs_refresh' : 'merged',
        merged: attempts === 3, githubMerged: attempts === 3, sha: e, previousHeadSha: attempts === 1 ? a : e }] };
    } });
  try {
    const first = await submit(raced.url, [item(1, c)]);
    const second = await submit(first.value.continueUrl, [item(1, c, null, e)]);
    const third = await submit(second.value.continueUrl, [item(1, c, null, e)]);
    assert.equal(third.value.batch.merged.length, 1);
    assert.deepEqual(third.value.batch.deferred, [], 'A successful last retry is not also a blocker');
  } finally { raced.dispose(); }

  const page = require('node:fs').readFileSync(require.resolve('../../extension/merge/handoff.html'), 'utf8');
  const pageScript = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const next = 'https://chatgpt.com/#sweetiebot_merge=1&q=Refreshed%20round';
  for (const destination of [next, 'https://example.com/#sweetiebot_merge=1']) {
    const node = () => ({ children: [], textContent: '',
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; }, after() {} });
    const elements = { status: node(), results: node(), summary: node() }, navigations = [];
    await require('node:vm').runInNewContext(pageScript, { URL, URLSearchParams,
      location: { hash: '#result=' + encodeURIComponent('{}'), pathname: '/lindsey-merge/fixture', assign: url => navigations.push(url) },
      history: { replaceState() {} }, document: { getElementById: id => elements[id], createElement: node },
      setInterval: () => 1, clearInterval() {}, fetch: async () => ({ ok: true, json: async () => ({
        results: [], batch: { merged: [1], deferred: [] }, continueUrl: destination }) }) });
    assert.deepEqual(navigations, destination === next ? [next] : [], 'Only a verified ChatGPT merge continuation is followed');
  }

  let checks = { check_runs: [{ id: 1, name: 'test', status: 'completed', conclusion: 'failure' }],
    check_suites: [], statuses: [] };
  const checkApi = async endpoint => endpoint.includes('/check-runs?') ? { check_runs: checks.check_runs }
    : endpoint.includes('/check-suites?') ? { check_suites: checks.check_suites } : { statuses: checks.statuses };
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'failed');
  checks.check_runs.push({ id: 2, name: 'test', status: 'completed', conclusion: 'success' });
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'passed', 'A successful rerun supersedes an old failure');
  const cancelled = { id: 10, name: 'Smoke', status: 'completed', conclusion: 'cancelled',
    check_suite: { id: 20 }, updated_at: '2026-12-07T19:38:00Z' };
  const rerun = { ...cancelled, id: 11, conclusion: 'success', updated_at: '2026-12-07T19:37:00Z' };
  const interrupted = { ...cancelled, id: 12, name: 'Resources', check_suite: { id: 21 } };
  const interruptedChecks = await readMergeChecks(async endpoint => {
    if (endpoint.includes('/check-runs?')) {
      assert.match(endpoint, /[?&]filter=all(?:&|$)/);
      return { check_runs: [rerun, interrupted, cancelled] };
    }
    if (endpoint.includes('/check-suites?')) return { check_suites: [20, 21].map(id => ({
      id, status: 'completed', conclusion: 'startup_failure', app: { name: 'GitHub Actions' }
    })) };
    return { statuses: [] };
  }, 'owner/repo', a, { collectEvidence: true, collectFailedRuns: true });
  assert.equal(interruptedChecks.state, 'failed');
  assert.deepEqual(interruptedChecks.names, ['Resources']);
  assert.deepEqual(interruptedChecks.failedRuns, [interrupted]);
  assert.deepEqual(interruptedChecks.evidence, [
    { name: 'Smoke', result: 'success' }, { name: 'Resources', result: 'cancelled' }
  ]);
  checks.check_runs = [];
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a, { expectChecks: true })).state, 'pending');
  assert.equal((await waitForMergeChecks(checkApi, 'owner/repo', a, { expectChecks: true, timeoutMs: 0 })).state, 'pending');
  checks.check_suites = ['Netlify', 'AWS Amplify'].map(name => ({
    app: { name }, status: 'queued', latest_check_runs_count: 0
  }));
  assert.deepEqual(await readMergeChecks(checkApi, 'owner/repo', a),
    { state: 'passed', names: [], hasChecks: false },
    'Empty app suites must not delay ready PRs or create a check expectation after squash');
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a, { expectChecks: true })).state,
    'pending', 'Empty suites do not satisfy checks expected from the original head');
  await waitForMergeChecks(checkApi, 'owner/repo', a, {
    sleep: async () => assert.fail('Empty queued suites must not start a polling wait')
  });
  checks.check_runs = [{ name: 'test', status: 'queued' }];
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'pending');
  checks.check_runs = [];
  checks.check_suites = [{ status: 'queued', latest_check_runs_count: 1 }];
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'pending',
    'A queued suite with jobs still blocks');
  checks.check_suites = [{ status: 'queued' }];
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'pending',
    'An unknown job count is not evidence of an empty suite');
  checks.statuses = [{ context: 'required', state: 'pending' }];
  checks.check_suites = [{ status: 'queued', latest_check_runs_count: 0 }];
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'pending',
    'Actual pending statuses still block alongside empty suites');
  checks.statuses = [];
  checks.check_runs = [{ name: 'test', status: 'queued' }];
  checks.check_runs[0] = { name: 'test', status: 'completed', conclusion: 'success' };
  checks.check_suites = [{ status: 'in_progress' }];
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'pending', 'Wait for the full suite, not only its first finished job');
  checks.check_suites = [{ status: 'completed', conclusion: 'startup_failure' }];
  const failedSuite = await readMergeChecks(checkApi, 'owner/repo', a, { collectEvidence: true });
  assert.equal(failedSuite.state, 'failed', 'A failed suite cannot pass just because its jobs are absent');
  assert.deepEqual(failedSuite.evidence.at(-1), { name: 'GitHub check suite', result: 'startup_failure' });
  checks.check_runs = [{ id: 1, name: 'test', check_suite: { id: 10 }, status: 'completed', conclusion: 'failure' },
    { id: 2, name: 'test', check_suite: { id: 11 }, status: 'completed', conclusion: 'success' }];
  checks.check_suites = [{ id: 10, status: 'completed', conclusion: 'failure' },
    { id: 11, status: 'completed', conclusion: 'success' }];
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'passed', 'An old suite failure does not override a successful job rerun');
  checks.check_runs = [{ id: 3, name: 'native host', head_sha: a, check_suite: { id: 12 },
    status: 'in_progress', conclusion: 'success', completed_at: '2026-11-13T18:29:34Z' }];
  checks.check_suites = [{ id: 12, head_sha: a, status: 'completed', conclusion: 'success' }];
  const settledCheck = await readMergeChecks(checkApi, 'owner/repo', a, { collectEvidence: true });
  assert.equal(settledCheck.state, 'passed', 'A terminal job corroborated by its exact-head suite must not stall the batch');
  assert.equal(settledCheck.evidence[0].result, 'success');
  for (const change of [{ status: 'in_progress' }, { head_sha: b }, { conclusion: 'failure' }]) {
    const suite = checks.check_suites[0];
    checks.check_suites[0] = { ...suite, ...change };
    assert.notEqual((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'passed',
      'Incomplete, different-head or contradictory suite evidence cannot clear a running job');
    checks.check_suites[0] = suite;
  }
  checks.check_runs[0].completed_at = null;
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'pending');
  checks.check_runs[0].completed_at = '2026-11-13T18:29:34Z';
  checks.check_runs[0].conclusion = 'failure';
  checks.check_suites[0].conclusion = 'failure';
  assert.equal((await readMergeChecks(checkApi, 'owner/repo', a)).state, 'failed',
    'A terminal failure must remain blocking even with a stale running status');
  {
    // Concurrent check requests avoid three serial GitHub round trips per poll.
    const checkEndpointsStarted = [];
    let releaseCheckEndpoints;
    const blockedChecks = new Promise(resolve => { releaseCheckEndpoints = resolve; });
    const concurrentChecksRead = readMergeChecks(async endpoint => {
      checkEndpointsStarted.push(endpoint);
      await blockedChecks;
      if (endpoint.includes('/check-runs?')) return { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] };
      return endpoint.includes('/check-suites?') ? { check_suites: [] } : { statuses: [] };
    }, 'owner/repo', a);
    await Promise.resolve();
    assert.equal(checkEndpointsStarted.length, 3, 'All check endpoints start before any one finishes');
    releaseCheckEndpoints();
    assert.equal((await concurrentChecksRead).state, 'passed');

    // Fast early checks, then conservative polling without relaxing the gate.
    let checkClock = 0;
    const pollDelays = [], progressSamples = [];
    const checkedResult = await waitForMergeChecks(async endpoint => {
      if (endpoint.includes('/check-runs?')) return { check_runs: [{
        name: 'test', status: checkClock < 45000 ? 'in_progress' : 'completed',
        conclusion: checkClock < 45000 ? null : 'success'
      }] };
      return endpoint.includes('/check-suites?') ? { check_suites: [] } : { statuses: [] };
    }, 'owner/repo', a, {
      timeoutMs: 60000, now: () => checkClock,
      sleep: async ms => { pollDelays.push(ms); checkClock += ms; },
      onPoll: poll => progressSamples.push(poll)
    });
    assert.equal(checkedResult.state, 'passed');
    assert.deepEqual(pollDelays, [5000, 5000, 5000, 5000, 5000, 5000, 15000],
      'Poll rapidly at first, then use the existing 15-second interval');
    assert.equal(progressSamples[0].nextPollAt, 5000, 'Progress time matches the next poll');
    assert.equal(progressSamples.at(-1).nextPollAt, 0, 'Completed checks have no scheduled retry');
  }
  console.log('Sequential merge continuation, intent ledger, current-base resolution, replay and integrated-head check gates passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
