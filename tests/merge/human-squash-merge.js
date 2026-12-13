'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { humanAuthor, verifiedHumanAuthor, verifyCommit, humanSquashMerge } = require('../../extension/merge/human-squash-merge');

const oldSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const mergedSha = 'c'.repeat(40);
const originalAuthor = { name: 'John Wooten', email: 'noreply@wooten.link' };
const originalMessage = '🐛 Fix placement (#12)\n\n- 🐛 Fix placement\n\n__________\n\nCo-authored-by: Codex Web <noreply@openai.com>';
const oneHuman = {
  sha: oldSha, author: { login: 'JFWooten4', type: 'User' },
  commit: { author: originalAuthor, message: originalMessage }
};
const secondHuman = { ...oneHuman, sha: 'd'.repeat(40) };
const basePR = () => ({
  state: 'open', draft: false, merged_at: null, merged: false, mergeable: true,
  title: '🐛 Fix placement', number: 12, stack: null,
  base: { ref: 'main', sha: baseSha, repo: { full_name: 'owner/repo' } },
  head: { ref: 'bot-topic', sha: oldSha, repo: { full_name: 'owner/repo' } }
});

function fixture({ commits = [oneHuman], pr = basePR(), rebase = true,
  changedBeforeMerge = false, changedTitleBeforeMerge = false, incorrectResultAuthor = false,
  liveBaseSha = baseSha, changedBaseBeforeMerge = false, refreshedBaseSha,
  mergedMessage = originalMessage } = {}) {
  const calls = [];
  let merged = false;
  const api = async (endpoint, method = 'GET', fields = []) => {
    calls.push({ endpoint, method, fields });
    if (endpoint === 'repos/owner/repo/pulls/12') {
      if (merged) return { ...pr, state: 'closed', merged: true,
        merged_at: '2026-10-22T00:00:00Z', merge_commit_sha: mergedSha };
      if (changedBeforeMerge && calls.filter(x => x.endpoint === endpoint).length > 1)
        return { ...pr, head: { ...pr.head, sha: 'e'.repeat(40) } };
      if (changedTitleBeforeMerge && calls.filter(x => x.endpoint === endpoint).length > 1)
        return { ...pr, title: '🐛 Renamed placement fix' };
      return refreshedBaseSha && calls.filter(x => x.endpoint === endpoint).length > 1
        ? { ...pr, base: { ...pr.base, sha: refreshedBaseSha } } : pr;
    }
    if (endpoint === 'repos/owner/repo/branches/main') {
      const reads = calls.filter(x => x.endpoint === endpoint).length;
      return { commit: { sha: changedBaseBeforeMerge && reads > 1 ? 'f'.repeat(40) : liveBaseSha } };
    }
    if (endpoint.includes('/commits?per_page=')) return commits;
    if (endpoint === 'repos/owner/repo') return { allow_rebase_merge: rebase };
    if (endpoint === 'repos/owner/repo/pulls/12/merge' && method === 'PUT') {
      assert.deepEqual(fields, ['-f', 'sha=' + oldSha, '-f', 'merge_method=rebase']);
      merged = true;
      return { merged: true, sha: mergedSha };
    }
    if (endpoint === 'repos/owner/repo/commits/' + mergedSha) return {
      commit: { author: incorrectResultAuthor ? { name: 'codex-pony[bot]', email: 'bot@example.org' }
        : originalAuthor, message: mergedMessage }
    };
    throw Error('Unexpected API call: ' + endpoint);
  };
  return { api, calls, get merged() { return merged; } };
}

async function main() {
  assert.deepEqual(humanAuthor([oneHuman]), originalAuthor);
  assert.deepEqual(verifiedHumanAuthor([oneHuman]), { ...originalAuthor, login: 'JFWooten4' });
  assert.throws(() => humanAuthor([{...oneHuman,author:{login:'codex-pony[bot]',type:'Bot'}}]),
    /No verified original human/);
  assert.throws(() => humanAuthor([{...oneHuman,author:null}]), /No verified original human/);
  verifyCommit({ commit: { author: originalAuthor, message: originalMessage } },
    originalMessage, originalAuthor);
  assert.throws(() => verifyCommit({commit: { author:{name:'codex-pony[bot]',email:'bot@example.org'},
    message:originalMessage }}, originalMessage, originalAuthor), /author/);

  const source = readFileSync(path.join(__dirname, '../../extension/merge/human-squash-merge.js'), 'utf8');
  assert(!source.includes('--force-with-lease'));
  assert(!source.includes('git(\'push\''));
  assert(!source.includes('inRepo(\'push\''));

  const approved = fixture();
  const git = async () => assert.fail('No local git write or push is allowed');
  const localSuccess = async (repository, number, options) => {
    assert.equal(repository, 'owner/repo');
    assert.equal(number, 12);
    assert.equal(options.localGitMerge, true);
    assert.equal(options.allowHistoryRewrite, false);
    return { merged: true, sha: mergedSha, author: originalAuthor,
      url: 'https://github.com/owner/repo/commit/' + mergedSha };
  };
  const result = await humanSquashMerge('owner/repo', 12, {api: approved.api, git, localMerge: localSuccess});
  assert(result.merged && result.sha === mergedSha);
  assert.deepEqual(result.author, originalAuthor);
  assert.equal(approved.calls.filter(c => c.method === 'PUT').length, 0);
  assert.equal(approved.merged, false, 'The wrapper never publishes without the inspected local executor');
  const app = fixture();
  assert((await humanSquashMerge('owner/repo', 12, {
    api: () => assert.fail('The App merge cannot use the personal API'),
    localMerge: async (repository,number,options) => {
      assert.equal(options.api,app.api);
      assert.equal(options.localGitMerge,true);
      assert.equal(options.allowHistoryRewrite,false);
      return {merged:true,sha:mergedSha,githubMerged:false,prClosed:true};
    },
    getAppActor: async () => ({ api: app.api, gitToken: async () => 'fixture-app-token',
      author: {name:'lindsey-fixture[bot]',email:'123+lindsey-fixture[bot]@users.noreply.github.com'} })
  })).merged);
  assert.equal(app.calls.filter(c => c.method === 'PUT').length, 0,'App merges use the human-attributed local squash executor');
  await assert.rejects(humanSquashMerge('owner/repo',12,{
    api: () => assert.fail('Never fall back after App failure'),
    getAppActor: async () => { throw Error('App unavailable'); }
  }), /App unavailable/);
  // A stale PR base, including a later metadata refresh, must not block a stable branch.
  const stale = fixture({ liveBaseSha: 'd'.repeat(40), refreshedBaseSha: 'd'.repeat(40) });
  assert((await humanSquashMerge('owner/repo', 12, {api: stale.api, localMerge: localSuccess})).merged);
  const many = fixture({ commits: [oneHuman, secondHuman] });
  await assert.rejects(humanSquashMerge('owner/repo', 12, {api:many.api, git}),
    /No-force-push policy: cannot squash multiple original PR commits/);
  assert(!many.merged);
  assert(!many.calls.some(c => c.method !== 'GET'));
  const guarded = fixture({ commits: [oneHuman, secondHuman] });
  let delegated = 0;
  const localMerge = async (repo, number, options) => {
    delegated++;
    assert.equal(repo, 'owner/repo');
    assert.equal(number, 12);
    assert.equal(options.api, guarded.api);
    assert.equal(options.allowHistoryRewrite, false);
    assert.equal(options.localGitMerge, true);
        assert.deepEqual(options.expected, { headSha: oldSha, baseSha, head: 'bot-topic',
      base: 'main', title: '🐛 Fix placement' });
    return { merged: true, sha: mergedSha };
  };
  assert((await humanSquashMerge('owner/repo', 12, {
    api: guarded.api, allowHistoryRewrite: true, localMerge
  })).merged);
  assert.equal(delegated, 1);
  assert(!guarded.calls.some(c => c.method !== 'GET'), 'Only the guarded local executor may write');
  const unprepared = fixture({ commits: [{ ...oneHuman, commit: { ...oneHuman.commit, message: 'Original title' } }] });
  assert.equal((await humanSquashMerge('owner/repo', 12, {
    api: unprepared.api, allowHistoryRewrite: true,
    localMerge: async () => ({ merged: false, status: 'waiting', reason: 'Waiting for required checks' })
  })).status, 'waiting');
  const prepared = fixture();
  let preparedDelegations = 0;
  assert((await humanSquashMerge('owner/repo', 12, {
    api: prepared.api, allowHistoryRewrite: true, requireSignedCommit: true,
    trailerSeparatorStyle: 'single-newline',
    localMerge: async (repository, number, options) => {
      preparedDelegations++;
      assert.equal(options.requireSignedCommit, true);
      assert.equal(options.trailerSeparatorStyle, 'single-newline');
      return localSuccess(repository, number, options);
    }
  })).merged);
  assert.equal(preparedDelegations, 1, 'Prepared one-commit PRs use the inspected local merge executor');
  assert.equal(prepared.merged, false);
  assert.equal(prepared.calls.filter(c => c.method === 'PUT').length, 0);
  for (const name of ['Codex (Web)', 'Codex (6.1 Med, Web)']) {
    const mergedMessage = originalMessage.replace('Codex Web', name);
    const updated = fixture({mergedMessage, commits:[{...oneHuman,commit:{...oneHuman.commit,
      message:mergedMessage}}]});
    assert((await humanSquashMerge('owner/repo', 12, {
      api:updated.api, allowHistoryRewrite:true, localMerge:localSuccess
    })).merged, name + ' must be accepted as valid Codex web credit');
  }

  const withoutCredit = '🐛 Fix placement (#12)';
  const noCredit = fixture({
    commits:[{...oneHuman,commit:{...oneHuman.commit,message:withoutCredit}}],
    mergedMessage:withoutCredit
  });
  assert((await humanSquashMerge('owner/repo',12,{api:noCredit.api,localMerge:localSuccess})).merged,
    'A human-authored commit without any coauthor must not require invented Codex Web credit');
  for (const [style,divider] of [['hyphens','---------'],['none','']]) {
    const differentMessage = originalMessage.replace('\n\n__________\n\n',
      divider ? '\n\n'+divider+'\n\n' : '\n\n');
    const selected = fixture({
      commits:[{...oneHuman,commit:{...oneHuman.commit,message:differentMessage}}],
      mergedMessage:differentMessage
    });
    assert((await humanSquashMerge('owner/repo',12,
      {api:selected.api,trailerSeparatorStyle:style,localMerge:localSuccess})).merged);
    const mismatch = fixture();
    await assert.rejects(humanSquashMerge('owner/repo',12,
      {api:mismatch.api,trailerSeparatorStyle:style}),/configured co-author separator/);
    assert(!mismatch.calls.some(c=>c.method!=='GET'));
  }
  for (const change of [
    [{ ...oneHuman, commit: { ...oneHuman.commit,
      message: originalMessage.replace('__________', '---------') } }, /configured co-author separator/],
    [{ ...oneHuman, commit: { ...oneHuman.commit, message: 'Different title' } }, /exact PR title/],
    [{ ...oneHuman, commit: { ...oneHuman.commit, message: originalMessage.replace('Codex Web <noreply@openai.com>', 'invalid trailer') } }, /configured co-author separator/],
    [{ ...oneHuman, author: { login: 'codex-pony[bot]', type:'Bot' } }, /No verified original human/],
    [{ ...oneHuman, sha: 'f'.repeat(40) }, /head does not match/]
  ]) {
    const blocked = fixture({ commits: [change[0]] });
    await assert.rejects(humanSquashMerge('owner/repo', 12, {api:blocked.api,git}), change[1]);
    assert(!blocked.calls.some(c => c.method !== 'GET'));
  }
  for (const [options, pattern] of [
    [{pr:{...basePR(),state:'closed'}}, /open, mergeable/],
    [{pr:{...basePR(),draft:true}}, /open, mergeable/],
    [{changedBeforeMerge:true}, /head or base changed/],
    [{changedBaseBeforeMerge:true}, /head or base changed/],
    [{liveBaseSha:'invalid'}, /Cannot verify/],
    [{changedTitleBeforeMerge:true}, /head or base changed/]
  ]) {
    const blocked = fixture(options);
    await assert.rejects(humanSquashMerge('owner/repo',12,{api:blocked.api,git}),pattern);
    assert(!blocked.calls.some(c => c.method !== 'GET'));
  }
  const local = fixture({commits:[secondHuman,oneHuman]});
  let localOptions;
  const localResult=await humanSquashMerge('owner/repo',12,{api:local.api,localGitMerge:true,
    localMerge:async(repo,number,options)=>{assert.equal(repo,'owner/repo');assert.equal(number,12);localOptions=options;return {merged:true,sha:mergedSha};}});
  assert(localResult.merged);
  assert.equal(localOptions.localGitMerge,true);
  assert.equal(localOptions.allowHistoryRewrite,false);
  assert.equal(localOptions.expected.headSha,oldSha);
  assert(!local.calls.some(call=>call.method!=='GET'),'Sidebar handoff never attempts a native bot-authored squash');
  await assert.rejects(humanSquashMerge('owner/repo',12,{api:local.api,localGitMerge:true,
    expected:{headSha:'f'.repeat(40),head:'bot-topic',base:'main',title:basePR().title},
    localMerge:async()=>{throw Error('Stale head reached Git');}}),/Selected PR head, base or title changed/);
  await assert.rejects(humanSquashMerge('bad',12,{api:approved.api}), /Invalid/);
  console.log('Non-rewriting human-authored merge checks passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
