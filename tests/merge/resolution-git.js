'use strict';

// Real Git integration, entirely within disposable repositories. GitHub is mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { humanSquashMerge } = require('../../extension/merge/local-human-squash');
const { collectChangeInventory } = require('../../extension/merge/sync-audit');
const { inspectGitPublicationPlan, guardRemotePublication } = require('../../extension/commits/push-protection');
const run = promisify(execFile);

(async () => {
 for (const resolving of [true, false]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lindsey-resolution-test-'));
  const working = path.join(root, 'working'), remote = path.join(root, 'remote.git');
  const git = async (...args) => (await run('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=John Wooten',
    '-c', 'user.email=human@example.test', ...args])).stdout.trim();
  try {
    await git('init', '--quiet', '--bare', '--initial-branch=main', remote);
    await git('init', '--quiet', '--initial-branch=main', working);
    const repo = (...args) => git('-C', working, ...args);
    await fs.writeFile(path.join(working, 'file.txt'), 'original\n');
    await fs.writeFile(path.join(working, 'clean.txt'), 'original clean\n');
    await fs.writeFile(path.join(working, 'remove.txt'), 'obsolete\n');
    await fs.writeFile(path.join(working, 'support-config.json'), '{"enabled":false}\n');
    await fs.writeFile(path.join(working, 'asset-old.webp'), Buffer.from([0, 255, 42]));
    await repo('add', 'support-config.json', 'asset-old.webp');
    await repo('add', 'file.txt', 'clean.txt', 'remove.txt'); await repo('commit', '--quiet', '-m', 'Initial fixture');
    await repo('remote', 'add', 'origin', remote);
    await repo('checkout', '--quiet', '-b', 'feature');
    await fs.writeFile(path.join(working, 'file.txt'), 'feature\n');
    await fs.writeFile(path.join(working, 'feature-only.txt'), 'retain this new feature\n');
    await fs.writeFile(path.join(working, 'clean.txt'), 'updated clean\n');
    await fs.unlink(path.join(working, 'remove.txt'));
    await fs.writeFile(path.join(working, 'feature-art.png'), Buffer.from([137,80,78,71,13,10,26,10,0,255,1]));
    await repo('add', 'feature-art.png');
    await repo('add', 'feature-only.txt');
    await repo('commit', '--quiet', '-am', '🐛 Preserve feature\n\nCo-authored-by: Codex <noreply@openai.com>');
    const firstSha = await repo('rev-parse', 'HEAD');
    const firstMessage = await repo('show', '-s', '--format=%B', 'HEAD');
    await fs.writeFile(path.join(working, 'file.txt'), 'feature continued\n');
    await repo('commit', '--quiet', '-am', '🔧 Complete the feature',
      '--author=codex-pony[bot] <326443430+codex-pony[bot]@users.noreply.github.com>');
    const headSha = await repo('rev-parse', 'HEAD');
    const originalMessage = await repo('show', '-s', '--format=%B', 'HEAD');
    await repo('checkout', '--quiet', 'main');
    await fs.writeFile(path.join(working, resolving ? 'file.txt' : 'base.txt'), 'base update\n');
    await repo('add', resolving ? 'file.txt' : 'base.txt');
    await repo('commit', '--quiet', '-m', 'Update base fixture');
    const baseSha = await repo('rev-parse', 'HEAD');
    await repo('push', '--quiet', 'origin', 'main', 'feature');
    let merged = false, closed = false, pushed = false;
    let stalePushReads = 0;
    const pushes = [];
    let lastPlan;
    const inspectPublicationPlan = (runner, options) => {
      lastPlan = options;
      return inspectGitPublicationPlan(async () => ({ stdout: '', stderr: '' }), options);
    };
    const branch = name => git('--git-dir=' + remote, 'rev-parse', 'refs/heads/' + name);
    const author = { name: 'John Wooten', email: 'human@example.test' };
    const botLogin = 'codex-pony[bot]';
    const api = async (endpoint, method, fields = []) => {
      if (endpoint === 'repos/owner/repo') return { allow_rebase_merge: true, default_branch: 'main' };
      if (endpoint.includes('/check-runs?')) return { check_runs: [] };
      if (endpoint.includes('/check-suites?')) return { check_suites: [
        { app: { name: 'Netlify' }, status: 'queued', latest_check_runs_count: 0 },
        { app: { name: 'AWS Amplify' }, status: 'queued', latest_check_runs_count: 0 }
      ] };
      if (endpoint.includes('/status?')) return { statuses: [] };
      if (endpoint.includes('/rules/branches/')) return [];
      if (endpoint.includes('/branches/')) return { protected: false, commit: { sha: await branch(endpoint.split('/').at(-1)) } };
      if (endpoint.includes('/pulls?')) return [];
      if (endpoint.includes('/commits?') && pushed) {
        const shas = (await git('--git-dir=' + remote, 'rev-list', '--reverse', 'main..feature')).split('\n');
        return Promise.all(shas.map(async sha => ({ sha,
          author: { type: sha === headSha ? 'Bot' : 'User', login: sha === headSha ? 'codex-pony[bot]' : 'human' },
          commit: { author: sha === headSha ? { name: 'codex-pony[bot]', email: '326443430+codex-pony[bot]@users.noreply.github.com' } : author,
            message: await git('--git-dir=' + remote, 'show', '-s', '--format=%B', sha) } })));
      }
      if (endpoint.includes('/commits?')) return [
        { sha: firstSha, author: { type: 'User', login: 'human' }, commit: { author, message: firstMessage } },
        { sha: headSha, author: { type: 'Bot', login: 'codex-pony[bot]' }, commit: {
          author: { name: 'codex-pony[bot]', email: '326443430+codex-pony[bot]@users.noreply.github.com' }, message: originalMessage } }
      ];
      if (endpoint.endsWith('/pulls/12/merge') && method === 'PUT') {
        const values = Object.fromEntries(fields.filter((_,i)=>i%2).map(value=>{
          const index=value.indexOf('='); return [value.slice(0,index),value.slice(index+1)];
        }));
        guardRemotePublication(endpoint,method,values);
        assert(lastPlan,'The REST merge must consume a locally inspected plan');
        assert.equal(values.sha,lastPlan.headSha);
        assert.equal(values.merge_method,'squash');
        await git('--git-dir='+remote,'fetch','--quiet',lastPlan.root,lastPlan.localSha);
        const sha = await git('--git-dir=' + remote, '-c', 'user.name=' + botLogin,
          '-c', 'user.email=bot@example.test', 'commit-tree', lastPlan.localSha + '^{tree}', '-p', baseSha,
          '-m', values.commit_title + '\n\n' + values.commit_message);
        await git('--git-dir=' + remote, 'update-ref', 'refs/heads/main', sha, baseSha);
        merged = true;
        return { merged: true, sha };
      }
      if (endpoint.includes('/commits/')) {
        const sha = endpoint.split('/').at(-1);
        const [name,email,cn,ce,...body] = (await git('--git-dir='+remote,'show','-s','--format=%an%x00%ae%x00%cn%x00%ce%x00%B',sha)).split('\0');
        return {author:{login:name===botLogin?botLogin:'human'},commit:{author:{name,email},committer:{name:cn,email},message:body.join('\0'),
          tree:{sha:await git('--git-dir='+remote,'rev-parse',sha+'^{tree}')}},
          parents:(await git('--git-dir='+remote,'show','-s','--format=%P',sha)).split(' ').map(sha=>({sha}))};
      }
      if (endpoint.endsWith('/pulls/12') && method === 'PATCH') { closed=true; return {}; }

      if (endpoint.endsWith('/pulls/12')) return {
        state: merged || closed ? 'closed' : 'open', merged, merged_at: merged ? '2026-10-21' : null,
        title: '🐛 Resolve feature', mergeable: !resolving || pushed, user: { type: 'Bot', login: botLogin },
        head: { ref: 'feature', sha: pushed && stalePushReads > 0 && --stalePushReads >= 0
          ? headSha : await branch('feature'), repo: { full_name: 'owner/repo' } },
        base: { ref: 'main', sha: merged ? baseSha : await branch('main'), repo: { full_name: 'owner/repo' } },
        merge_commit_sha: merged ? await branch('main') : null
      };
      throw Error('Unexpected endpoint ' + endpoint);
    };
    const localGit = async (...args) => {
      if (args[0] === 'clone') args[3] = remote;
      if (args.includes('push')) pushes.push(args);
      const output = await git(...args);
      if (args.includes('push')) pushed = true;
      return output;
    };
    const completePatch = 'diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-base update\n+feature and base update\n';
    const additionalPatch = 'diff --git a/tests/supporting.test.mjs b/tests/supporting.test.mjs\nnew file mode 100644\n--- /dev/null\n+++ b/tests/supporting.test.mjs\n@@ -0,0 +1 @@\n+// Supporting regression coverage\n';
    const resolutionPatch = resolving ? completePatch : null;
    const decisions = resolving ? [{ path: 'file.txt', title: '🛠️ Preserve the feature and base update',
      description: 'Keep the updated base behavior and the feature continuation together rather than discarding either side.' }] : [];
    const expected = { headSha, baseSha, base: 'main', head: 'feature', title: '🐛 Resolve feature' };
    const fixtureInventory = resolving ? await collectChangeInventory(working, { head: headSha, incoming: baseSha, paths: ['file.txt'] }) : { files: [] };
    const changeAudit = fixtureInventory.files.flatMap(file => file.changes.map(change => ({
      id: change.id, disposition: 'adapted',
      reason: 'The fixture combines both replacement strings in the one resolved line.',
      evidence: 'feature and base update'
    })));
    const webModelNumber = '7.2';
    const attempt = (overrides = {}) => humanSquashMerge('owner/repo', 12, {
      api, git: localGit, getAppActor: async () => null, inspectPublicationPlan, expected, operation: 'sync', resolutionPatch, decisions, changeAudit, assistantModelNumber: webModelNumber,
      publicationDirectory:path.join(root,'receipts'),
      temporaryDirectory: () => fs.mkdtemp(path.join(root, 'executor-')), ...overrides
    });
    if (!resolving) {
      const cleanSync = await attempt({ operation: 'sync' });
      assert.equal(cleanSync.status, 'synced');
      assert.equal(cleanSync.unchanged, true, 'Conflict-free branch-only handoffs are no-ops');
      assert.equal(cleanSync.sha, headSha);
      assert.equal(await branch('feature'), headSha);
      assert.equal(pushes.length, 0, 'Clean preparation must not push base-only commits');
      const explicit = await attempt({ operation: 'sync', explicitSync: true });
      assert.equal(explicit.status, 'synced');
      assert.notEqual(explicit.sha, headSha);
      assert.equal(await branch('feature'), explicit.sha);
      assert.equal(await branch('main'), baseSha);
      assert.equal(merged || closed, false);
      await git('--git-dir=' + remote, 'merge-base', '--is-ancestor', baseSha, explicit.sha);
      await git('--git-dir=' + remote, 'merge-base', '--is-ancestor', headSha, explicit.sha);
      assert.equal(await git('--git-dir=' + remote, 'show', explicit.sha + ':base.txt'), 'base update');
      assert.equal(await git('--git-dir=' + remote, 'show', explicit.sha + ':feature-only.txt'), 'retain this new feature');
      const current = await attempt({ operation: 'sync', explicitSync: true, expected: { ...expected, headSha: explicit.sha } });
      assert.equal(current.unchanged, true);
      assert.equal(pushes.length, 1);
      // Reset only the isolated test fixture for the existing subsequent cases.
      await git('--git-dir=' + remote, 'update-ref', 'refs/heads/feature', headSha, explicit.sha);
      pushed = false;
      pushes.length = 0;
    }
    await assert.rejects(attempt({ expected: { ...expected, headSha: 'a'.repeat(40) } }), /changed/);
    if (resolving) await assert.rejects(attempt({ expected: { ...expected, baseSha: 'b'.repeat(40) } }), /changed|Base changed/);
    await assert.rejects(attempt({ api: async (endpoint, ...rest) => {
      if (endpoint === 'repos/owner/repo') return { allow_rebase_merge: true, default_branch: 'feature' };
      return api(endpoint, ...rest);
    } }), /default branch/);
    await assert.rejects(attempt({ api: async (endpoint, ...rest) => {
      if (endpoint.endsWith('/branches/feature')) return { protected: true };
      return api(endpoint, ...rest);
    } }), /protected/);
    const dependentApi = async (endpoint, ...rest) => {
      if (endpoint.includes('/pulls?')) return [{ number: 13, base: { ref: 'feature' },
        head: { ref: 'child', repo: { full_name: 'owner/repo' } } }];
      return api(endpoint, ...rest);
    };
    await assert.rejects(attempt({ api: async (endpoint, ...rest) => {
      if (endpoint.includes('/commits?')) return [{ author: { type: 'Bot', login: 'codex-pony[bot]' },
        commit: { author, message: originalMessage } }];
      return api(endpoint, ...rest);
    } }), /No verified original human/);
    if (resolving) {
      const invalidPatch = await attempt({ resolutionPatch: completePatch.replace('@@ -1 +1 @@', '@@ -1,9 +1,9 @@'),
        git: async (...args) => {
          try { return await localGit(...args); }
          catch (error) { throw require('../../extension/commits/git-failure').gitFailure(error, args); }
        } });
      assert.equal(invalidPatch.status, 'needs_resolution', 'Malformed model output gets a bounded regeneration round');
      assert.deepEqual(invalidPatch.conflictPaths, ['file.txt']);
      assert(invalidPatch.reason.includes('correct hunk lengths'));
      assert.equal(pushes.length, 0, 'Reject invalid patch syntax before any branch write');
    }
    if (resolving) {
      const compact = [{path:'file.txt',hunks:[{index:0,choice:'custom',
        resolved:'feature and base update\n'}]}];
      await assert.rejects(attempt({resolutionPatch:null,resolutionHunks:[{path:'wrong-file.txt',hunks:compact[0].hunks}],
        operation:'sync'}), /exactly the actual conflicting files/,'Wrong compact path cannot enter the index');
      const compressedResolution=await attempt({resolutionPatch:null,resolutionHunks:compact,operation:'sync'});
      assert.equal(compressedResolution.status,'synced','Compact conflict choices integrate through the real local Git executor');
      assert.equal(await git('--git-dir='+remote,'show',compressedResolution.sha+':file.txt'),
        'feature and base update','Local Git assembles the complete resolved file from the small hunk');
      assert.equal(await git('--git-dir='+remote,'show',compressedResolution.sha+':clean.txt'),'updated clean');
      assert.equal(await branch('main'),baseSha,'Compact resolution never updates main');
      await git('--git-dir='+remote,'update-ref','refs/heads/feature',headSha,compressedResolution.sha);
      pushed=false;pushes.length=0;
    }
    assert.equal(await branch('feature'), headSha, 'Every blocked preflight leaves the selected branch unchanged');
    assert.equal(await branch('main'), baseSha, 'Every blocked preflight leaves main unchanged');
    if (resolving) {
    // An ordinary fast-forward push must preserve a competing branch update.
    const competing = await git('--git-dir=' + remote, 'commit-tree', headSha + '^{tree}', '-p', headSha, '-m', 'Competing fixture update');
    await assert.rejects(attempt({ git: async (...args) => {
      if (args.includes('push')) await git('--git-dir=' + remote, 'update-ref', 'refs/heads/feature', competing, headSha);
      return localGit(...args);
    } }), /stale info|rejected/);
    assert.equal(await branch('feature'), competing, 'A normal push preserves the competing head');
    await git('--git-dir=' + remote, 'update-ref', 'refs/heads/feature', headSha, competing);
    pushed = false;
    }
    // A child PR built from the parent must remain untouched while the parent
    // accepts a normal append-only synchronization commit.
    const childSha = await git('--git-dir=' + remote, 'commit-tree', headSha + '^{tree}',
      '-p', headSha, '-m', 'Dependent child fixture');
    await git('--git-dir=' + remote, 'update-ref', 'refs/heads/child', childSha);
    stalePushReads = resolving ? 2 : 0;
    const extraProgress = [];
    const configPatch = 'diff --git a/support-config.json b/support-config.json\n--- a/support-config.json\n+++ b/support-config.json\n@@ -1 +1 @@\n-{"enabled":false}\n+{"enabled":true}\n';
    if (resolving) {
      const incomplete = await attempt({ resolutionPatch: additionalPatch });
      assert.equal(incomplete.status, 'needs_resolution');
      assert.deepEqual(incomplete.conflictPaths, ['file.txt']);
      assert.match(incomplete.reason, /Resolve every conflicted file/);
      assert.equal(pushed, false, 'An incomplete proposal cannot update the PR branch');
      const keep = await attempt({ resolutionPatch: null, changeAudit: changeAudit.map(({ id }) => ({
        id, disposition: 'superseded', reason: 'The incoming fixture is the explicitly selected replacement.'
      })), decisions: [{
        path: 'file.txt', title: '🛠️ Keep the complete incoming behavior',
        description: 'The incoming implementation already includes this PR behavior.', keepBase: true
      }] });
      assert.equal(keep.status, 'synced');
      assert.equal(await git('--git-dir=' + remote, 'show', keep.sha + ':file.txt'), 'base update');
      assert.equal(await git('--git-dir=' + remote, 'show', keep.sha + ':feature-only.txt'), 'retain this new feature');
      await git('--git-dir=' + remote, 'update-ref', 'refs/heads/feature', headSha, keep.sha);
      pushed = false;
      stalePushReads = 2;
    }
    const renamePatch = 'diff --git a/asset-old.webp b/asset-new.webp\n' +
      'similarity index 100%\nrename from asset-old.webp\nrename to asset-new.webp\n';
    const incremental = await attempt({ api: dependentApi,
      ...(resolving ? { resolutionPatch: completePatch + additionalPatch + configPatch + renamePatch,
        decisions: [...decisions, { path: 'tests/supporting.test.mjs', title: '🧪 Cover the repaired integration',
          description: 'Add regression coverage for the combined behavior.' }] } : {}),
      onProgress: event => extraProgress.push(event) });
    assert.equal(stalePushReads, 0, 'Wait for stale post-push metadata before accepting synchronization');
    if (resolving) {
      assert.deepEqual(incremental.additionalFiles, ['asset-new.webp', 'asset-old.webp', 'support-config.json', 'tests/supporting.test.mjs']);
      assert.equal(await git('--git-dir=' + remote, 'rev-parse', incremental.sha + ':asset-new.webp'),
        await git('--git-dir=' + remote, 'rev-parse', baseSha + ':asset-old.webp'),
        'A metadata-only rename retains the exact existing image blob');
      await assert.rejects(git('--git-dir=' + remote, 'cat-file', '-e', incremental.sha + ':asset-old.webp'));
      assert.deepEqual(extraProgress.find(event => event.stage === 'additional-files').additionalFiles, incremental.additionalFiles);
      assert.equal(await git('--git-dir=' + remote, 'show', incremental.sha + ':tests/supporting.test.mjs'), '// Supporting regression coverage');
      const supportingCommit = incremental.resolutionCommits.find(item => item.path === 'tests/supporting.test.mjs');
      assert.equal(await git('--git-dir=' + remote, 'show', '-s', '--format=%s', supportingCommit.sha),
        '🧪 Cover the repaired integration');
      assert.equal(await git('--git-dir=' + remote, 'show', incremental.sha + ':support-config.json'), '{"enabled":true}');
      assert.equal(await git('--git-dir=' + remote, 'show', incremental.sha + ':feature-only.txt'), 'retain this new feature');
      assert.equal(await git('--git-dir=' + remote, 'rev-parse', incremental.sha + ':feature-art.png'), await git('--git-dir=' + remote, 'rev-parse', headSha + ':feature-art.png'), 'Text conflict resolution retains the exact clean binary blob');
      assert.equal(await git('--git-dir=' + remote, 'show', incremental.sha + ':clean.txt'), 'updated clean');
      await assert.rejects(git('--git-dir=' + remote, 'show', incremental.sha + ':remove.txt'));
    }
    assert.equal(incremental.status, 'synced', 'Default integration appends commits');
    assert(pushes.every(args=>!args.some(arg => arg.startsWith('--force'))), 'Incremental updates use an ordinary push');
    assert.equal(await branch('child'), childSha, 'Append-only parent sync does not change its child branch');
    await git('--git-dir=' + remote, 'merge-base', '--is-ancestor', headSha, incremental.sha);
    for (const commit of (await git('--git-dir=' + remote, 'rev-list', '--first-parent', headSha + '..' + incremental.sha)).split('\n').filter(Boolean)) {
      assert.notEqual(await git('--git-dir=' + remote, 'rev-parse', commit + '^{tree}'),
        await git('--git-dir=' + remote, 'rev-parse', commit + '^1^{tree}'), 'Every runner-created commit must change its first-parent tree');
    }
    assert.equal(await branch('main'), baseSha);
    const progress = [];
    const result = await humanSquashMerge('owner/repo', 12, { api: dependentApi, git: localGit, getAppActor: async () => null, inspectPublicationPlan, inspectPublicationPlan,
      onProgress: event => progress.push(event), localGitMerge:true,
      expected: { ...expected, headSha: incremental.sha },
      publicationDirectory:path.join(root,'receipts'),
      temporaryDirectory: () => fs.mkdtemp(path.join(root, 'executor-')) });
    assert.equal(await branch('feature'),incremental.sha,'Squash publication preserves the parent PR history');
    assert.equal(await branch('child'),childSha,'Squash publication preserves dependent branches');
    assert(!pushes.some(args=>args.some(arg=>arg.startsWith('--force'))),'No action force-pushes any branch');
    assert.equal(result.merged,true,'GitHub confirms the bot-opened PR as merged');
    assert.equal(await branch('main'),result.sha);
    assert.equal(await git('--git-dir=' + remote, 'show', '-s', '--format=%P', result.sha),baseSha);
    const message = await git('--git-dir=' + remote, 'show', '-s', '--format=%B', result.sha);
    assert.equal(message.split('\n').filter(line=>line===`Co-authored-by: ${author.name} <${author.email}>`).length,1);
    assert.equal(closed,false,'A closed PR is not a substitute for a genuine merge');
    console.log('Append-only resolution and native squash preserve parent and child history and retain human credit.');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
 }
 for (const checkState of ['success', 'pending', 'failure']) await successiveMerges(checkState);
 await successiveMerges('success', true);
 for (const mode of ['patch', 'null']) await successiveMerges('success', true, mode);
})().catch(error => { console.error(error); process.exitCode = 1; });

async function successiveMerges(checkState, appMode = false, keepBaseMode) {
 const { createMergeBatch } = require('../../extension/merge/batch');
 const { executeResolution } = require('../../extension/merge/resolution');
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lindsey-successive-test-'));
 const working = path.join(root, 'working'), remote = path.join(root, 'remote.git');
 const git = async (...args) => (await run('git', ['-c', 'core.hooksPath=/dev/null',
   '-c', 'commit.gpgsign=false', '-c', 'user.name=John Wooten',
   '-c', 'user.email=human@example.test', ...args])).stdout.trim();
 let batch;
 try {
   await git('init', '--quiet', '--bare', '--initial-branch=main', remote);
   await git('init', '--quiet', '--initial-branch=main', working);
   const repo = (...args) => git('-C', working, ...args);
   const file = path.join(working, 'price.js');
   await fs.writeFile(file, 'function price(n) { return n * 2; }\n');
   await fs.writeFile(path.join(working, 'label.txt'), 'Original\n');
   await repo('add', 'price.js', 'label.txt'); await repo('commit', '--quiet', '-m', 'Initial fixture');
   const initial = await repo('rev-parse', 'HEAD');
   const heads = {};
   const firstPrice = keepBaseMode === 'null' ? 'function price(n, tax = 0) { return n * 3 + tax; }\n'
     : 'function price(n) { return n * 3; }\n';
   for (const [number, code] of [[1, firstPrice],
     [2, 'function price(n, tax = 0) { return n * 2 + tax; }\n'], [3, null]]) {
     await repo('checkout', '--quiet', '-B', 'feature-' + number, initial);
     if (number === 3) {
       await fs.writeFile(path.join(working, 'extra.txt'), 'Independent third feature\n');
       await repo('add', 'extra.txt');
     } else await fs.writeFile(file, code);
     if (keepBaseMode === 'patch' && number <= 2) {
       await fs.writeFile(path.join(working, 'label.txt'), number === 1 ? 'Incoming label\n' : 'PR label\n');
     }
     if (keepBaseMode && number === 2) {
       await fs.writeFile(path.join(working, 'retained.txt'), 'Independent PR change\n');
       await repo('add', 'retained.txt');
     }
     if (number === 1) await fs.writeFile(path.join(working, 'main-only.txt'), 'Independent incoming main work\n');
     if (number === 1) await repo('add', 'main-only.txt');
     await repo('commit', '--quiet', '-am', 'Feature fixture\n\nCo-authored-by: Codex <noreply@openai.com>');
     heads[number] = await repo('rev-parse', 'HEAD');
   }
   await repo('checkout', '--quiet', 'main');
   await repo('remote', 'add', 'origin', remote);
   await repo('push', '--quiet', 'origin', 'main', 'feature-1', 'feature-2', 'feature-3');
   const branch = name => git('--git-dir=' + remote, 'rev-parse', 'refs/heads/' + name);
   const author = { name: 'John Wooten', email: 'human@example.test' };
   const bot = { name: 'lindsey-fixture[bot]', email: '123+lindsey-fixture[bot]@users.noreply.github.com' };
   const merged = new Set(), closed = new Set();
    let lastPlan;
    const inspectPublicationPlan = (runner, options) => {
      lastPlan = options;
      return inspectGitPublicationPlan(async () => ({ stdout: '', stderr: '' }), options);
    };
   let mergeGuardedByGraphQL = false;
   const thirdCheckHead = heads[3];
   const title = number => number === 1 ? '🐛 Correct the multiplier' : number === 2 ? '✨ Add optional tax' : '✨ Add independent feature';
   const snapshot = async number => {
    const baseTip = await branch('main');
    // A locally prepared squash replaces the isolated PR head before it
    // fast-forwards main. Check the live head, not its pre-squash SHA.
    const currentHead = await branch('feature-' + number);
    const landed = merged.has(number) || await git('--git-dir=' + remote,
      'merge-base', '--is-ancestor', currentHead, baseTip).then(() => true).catch(() => false);
    if (landed) merged.add(number);
    return { node_id:'PR_fixture_'+number, number, title: title(number), state: landed || closed.has(number) ? 'closed' : 'open',
      merged: landed, merged_at: landed ? '2026-11-05' : null,
      merge_commit_sha: landed ? baseTip : null,
      user: { type: 'User', login: 'human' },
      mergeable: number === 1 || !merged.has(1),
      mergeable_state: number === 1 || !merged.has(1) ? 'clean' : 'dirty',
      head: { ref: 'feature-' + number, sha: currentHead, repo: { full_name: 'owner/repo' } },
      base: { ref: 'main', sha: baseTip, repo: { full_name: 'owner/repo' } } };
    };
    const commit = async sha => {
      const [name,email,committerName,committerEmail,...body] = (await git('--git-dir=' + remote,
        'show','-s','--format=%an%x00%ae%x00%cn%x00%ce%x00%B',sha)).split('\0');
      return { sha, author: name === bot.name ? {type:'Bot',login:bot.name} : {type:'User',login:'human'},
        commit: { author:{name,email}, committer:{name:committerName,email:committerEmail}, message:body.join('\0'),
          tree:{sha:await git('--git-dir=' + remote,'rev-parse',sha+'^{tree}')} },
        parents:(await git('--git-dir=' + remote, 'show', '-s', '--format=%P', sha)).split(' ').filter(Boolean).map(sha=>({sha})) };
    };
   const api = async (endpoint, method, fields) => {
     if(endpoint==='graphql') {
       assert.equal(method,'POST');
       const query=fields[1].slice('query='.length);
       guardRemotePublication(endpoint,method,{query});
       mergeGuardedByGraphQL = true;
       const value=key=>JSON.parse(query.match(new RegExp(key+':("(?:[^"\\\\]|\\\\.)*")'))[1]);
       const number=Number(value('pullRequestId').replace('PR_fixture_',''));
       assert.equal(value('authorEmail'),author.email);
       assert.equal(value('expectedHeadOid'),await branch('feature-'+number));
       const outcome=await api('repos/owner/repo/pulls/'+number+'/merge','PUT',[
         '-f','sha='+value('expectedHeadOid'),'-f','merge_method=squash',
         '-f','commit_title='+value('commitHeadline'),'-f','commit_message='+value('commitBody')]);
       return {data:{mergePullRequest:{pullRequest:{merged:outcome.merged,mergeCommit:{oid:outcome.sha}}}}};
     }
     if (endpoint === 'repos/owner/repo') return { allow_rebase_merge: true, allow_squash_merge: true, default_branch: 'main' };
     if (endpoint.includes('/rules/branches/')) return [];
      if (endpoint.includes('/branches/')) return { protected: false, commit: { sha: await branch(endpoint.split('/').at(-1)) } };
     if (endpoint.includes('/check-runs?')) {
        if (endpoint.includes(thirdCheckHead) && checkState !== 'success')
          return { check_runs: [{ id: 2, name: 'third feature tests',
            status: checkState === 'pending' ? 'in_progress' : 'completed',
            conclusion: checkState === 'pending' ? null : 'failure' }] };
        return { check_runs: [{ id: 1, name: 'price tests', status: 'completed', conclusion: 'success' }] };
      }
      if (endpoint.includes('/check-suites?')) return { check_suites: [] };
     if (endpoint.includes('/status?')) return { statuses: [] };
     // Native user merges can retain dependent heads. App squashes need an
     // isolated head; dependency rejection is covered by local-author-merge.
     if (endpoint.includes('/pulls?')) return appMode ? [] : [{ number: 3,
       base: { ref: 'feature-1' }, head: { ref: 'stack-child' } }];
     if (endpoint.includes('/commits?')) {
       const shas = (await git('--git-dir=' + remote, 'rev-list', '--reverse', 'main..feature-' + endpoint.split('/')[4])).split('\n');
       return Promise.all(shas.map(commit));
     }
     if (endpoint.includes('/commits/')) return commit(endpoint.split('/').at(-1));
     const number = Number(endpoint.split('/')[4]);
     if (endpoint.endsWith('/merge') && method === 'PUT') {
        const values = Object.fromEntries(fields.filter((_,i)=>i%2).map(value=>{
          const index=value.indexOf('='); return [value.slice(0,index),value.slice(index+1)];
        }));
        if (!mergeGuardedByGraphQL) guardRemotePublication(endpoint,method,values);
         mergeGuardedByGraphQL = false;
        assert(lastPlan,'The batch merge must consume a locally inspected plan');
        const head = await branch('feature-' + number), base = await branch('main');
        assert.equal(values.sha,head);
        assert.equal(values.sha,lastPlan.headSha);
        assert.equal(values.merge_method,'squash');
        assert.equal(lastPlan.baseSha,base);
        await git('--git-dir='+remote,'fetch','--quiet',lastPlan.root,lastPlan.localSha);
        const message = values.commit_title + '\n\n' + values.commit_message;
        assert.equal(message,lastPlan.message);
        // commit-tree takes separate Git identity configuration, not commit's --author option.
        const squash = await git('--git-dir=' + remote, '-c', 'committer.name=GitHub',
          '-c', 'committer.email=noreply@github.com', '-c', 'author.name='+author.name,
          '-c', 'author.email='+author.email, 'commit-tree', lastPlan.localSha+'^{tree}',
          '-p', lastPlan.baseSha, '-m', message);
        await git('--git-dir=' + remote, 'update-ref', 'refs/heads/main', squash, base);
        merged.add(number);
        return { merged: true, sha: squash };
      }
      if (number && method === 'PATCH') { closed.add(number); return snapshot(number); }
     if (number) return snapshot(number);
     throw Error('Unexpected endpoint ' + endpoint);
   };
   const localGit = async (...args) => { if (args[0] === 'clone') args[3] = remote; return git(...args); };
   const selection = { repository: 'owner/repo', pullRequests: [1, 2, 3].map(number => ({ number,
     title: title(number), url: 'https://github.com/owner/repo/pull/' + number,
     head: 'feature-' + number, headSha: heads[number], base: 'main' })) };
   batch = await createMergeBatch(selection, { api, destination: 'https://chatgpt.com/',
     execute: (input, selected) => executeResolution(input, selected, { merge: (repository, number, options) =>
       humanSquashMerge(repository, number, { ...options, inspectPublicationPlan, nativeAPI:appMode?()=>assert.fail('No human-token finalization in App mode'):undefined, api: appMode ? ()=>assert.fail('No user API in App bulk handoff') : api,
         getAppActor: async()=>appMode ? { api, gitToken:async()=> 'fixture-app-token', author:bot } : null,
         git: localGit, publicationDirectory:path.join(root,'receipts'), checkOptions: { timeoutMs: 0 },
         temporaryDirectory: () => fs.mkdtemp(path.join(root, 'executor-')) }) }) });
   const submit = async (url, number, patch = null, keepPath) => {
     const inventory = patch || keepPath ? await collectChangeInventory(remote, {
       head: heads[number], incoming: await branch('main'),
       paths: [...new Set([...(patch ? ['price.js'] : []), ...(keepPath ? [keepPath] : [])])]
     }) : { files: [] };
     const changeAudit = inventory.files.flatMap(file => file.changes.map(change => file.path === keepPath
       ? { id: change.id, disposition: 'superseded', reason: 'The incoming fixture is explicitly selected.' }
       : { id: change.id, disposition: 'adapted', reason: 'Combine the multiplier and tax edits.',
         evidence: 'function price(n, tax = 0) { return n * 3 + tax; }' }));
     const launch = new URLSearchParams(new URL(url).hash.slice(1));
     const callback = launch.get('return_to');
     const response = await fetch(callback, { method: 'POST', headers: {
       Origin: new URL(callback).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({
       version: 1, repository: 'owner/repo', results: [{ number, headSha: heads[number], baseSha: await branch('main'),
         assistantModelNumber: '6.1',
         patch, changeAudit, decisions: [
           ...(patch ? [{ path: 'price.js', title: '🛠️ Retain multiplier three while adding tax',
             description: 'Main corrected the multiplier. Preserve that correction while adding the PR’s optional tax argument.' }] : []),
           ...(keepPath ? [{ path: keepPath, keepBase: true, title: '🛠️ Keep the incoming behavior',
             description: 'The incoming file already implements the intended behavior.' }] : [])
         ],
         explanation: number === 1 ? 'Correct the multiplier to three.' : 'Keep multiplier three and add optional tax.' }] }) });
     assert.equal(response.status, 200);
     return response.json();
   };
   const first = await submit(batch.url, 1);
   assert.equal(first.results[0].status, 'merged', JSON.stringify(first));
   assert.equal(await branch('feature-1'), heads[1],
     'Squash publication leaves the original PR branch intact');
   const conflict = await submit(first.continueUrl, 2);
   assert.equal(conflict.results[0].status, 'needs_resolution');
   assert.deepEqual(conflict.results[0].conflictPaths.sort(), keepBaseMode === 'patch' ? ['label.txt', 'price.js'] : ['price.js']);
   assert.equal(await branch('feature-2'), heads[2], 'A detected conflict does not push a partial tree');
   const patch = 'diff --git a/price.js b/price.js\n--- a/price.js\n+++ b/price.js\n@@ -1 +1 @@\n-function price(n) { return n * 3; }\n+function price(n, tax = 0) { return n * 3 + tax; }\n';
   const final = await submit(conflict.continueUrl, 2, keepBaseMode === 'null' ? null : patch,
     keepBaseMode === 'patch' ? 'label.txt' : keepBaseMode === 'null' ? 'price.js' : undefined);
    assert.equal(final.results[0].status, 'merged', JSON.stringify(final));
    await git('--git-dir='+remote,'merge-base','--is-ancestor',heads[2],await branch('feature-2'));
    assert(merged.has(2),'GitHub confirms the PR as merged through its merge API');
    assert.equal(await git('--git-dir=' + remote, 'show', '-s', '--format=%P', final.results[0].sha),
      first.results[0].sha, 'The squash has exactly one parent: the previous main tip');
    await assert.rejects(git('--git-dir=' + remote, 'merge-base', '--is-ancestor',
      heads[2], final.results[0].sha), 'The old PR commits do not enter main ancestry');
    assert.equal(final.batch.merged.length, 2);
   assert.deepEqual(final.batch.deferred, []);
   const code = await git('--git-dir=' + remote, 'show', 'main:price.js');
   const price = require('node:vm').runInNewContext(code + '; price;');
   assert.equal(price(2), 6); assert.equal(price(2, 1), 7);
   if (keepBaseMode) {
     const keptPath = keepBaseMode === 'patch' ? 'label.txt' : 'price.js';
     assert.equal(await git('--git-dir=' + remote, 'rev-parse', 'main:' + keptPath),
       await git('--git-dir=' + remote, 'rev-parse', first.results[0].sha + ':' + keptPath),
       'The verified squash retains the exact incoming blob');
     assert.equal(await git('--git-dir=' + remote, 'show', 'main:retained.txt'), 'Independent PR change');
   }
   assert.equal(await git('--git-dir=' + remote, 'show', '-s', '--format=%an <%ae>', 'main'),
     'John Wooten <human@example.test>', 'The original human stays the squash author in App mode');
   if(appMode) {
     assert.equal(await git('--git-dir='+remote,'show','-s','--format=%cn <%ce>','main'),
       'GitHub <noreply@github.com>', 'GitHub creates the native squash; Lindsey performs the merge API write');
     assert.equal(await git('--git-dir='+remote,'show','-s','--format=%an <%ae>',heads[2]),'John Wooten <human@example.test>');
   }
   const message = await git('--git-dir=' + remote, 'show', '-s', '--format=%B', 'main');
   assert(message.startsWith(title(2) + ' (#2)\n'));
   const newCredit = 'Co-authored-by: ChatGPT 6.1 <noreply@openai.com>';
   assert(!message.includes(newCredit), 'Lindsey must not add an assistant credit for automatic conflict resolution');
   assert(!message.includes('Co-authored-by: Codex (Web) <noreply@openai.com>'),
     'New resolution commits must not introduce obsolete Web credit');
   const beforeThird = await branch('main');
   const third = await submit(final.continueUrl, 3);
   const unchangedThird = await branch('feature-3');
    assert.equal(unchangedThird, heads[3],
      'A local squash never replaces the clean PR head');
    if (checkState === 'success') {
     assert.equal(third.results[0].status, 'merged', 'A clean integration and squash complete in one local execution');
     assert.equal(third.batch.merged.length, 3);
     assert.equal(third.continueUrl, undefined, 'No redundant AI round is required');
     assert.equal(await git('--git-dir=' + remote, 'show', 'main:extra.txt'), 'Independent third feature');
     assert.equal(await git('--git-dir=' + remote, 'show', 'main:price.js'), code);
     assert.equal(await git('--git-dir=' + remote, 'show', '-s', '--format=%an <%ae>', 'main'), 'John Wooten <human@example.test>');
   } else {
     assert.equal(third.results[0].status, checkState === 'pending' ? 'waiting' : 'checks_failed');
     assert.equal(third.results[0].sha, heads[3], 'Failed checks cannot advance the source head');
      assert.equal(await branch('main'), beforeThird, 'Pending or failing checks cannot merge');
      if (checkState === 'failure') assert.equal(third.batch.deferred[0].kind, 'failed_checks');
      assert.equal(third.batch.merged.length, 2);
   }
   assert.equal(await repo('rev-parse', 'HEAD'), initial);
   assert.equal(await repo('status', '--porcelain'), '');
   assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith('executor-')), []);
   console.log('Successive real Git merges preserve the earlier fix and later feature, tolerate old failed checks, and retain human attribution.');
 } finally { batch?.dispose(); await fs.rm(root, { recursive: true, force: true }); }
}
