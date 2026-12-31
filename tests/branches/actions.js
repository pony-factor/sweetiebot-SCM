'use strict';

const assert = require('node:assert/strict');
const { resolveDefaultBranch, returnHome, createBranch, publishBranch, deleteBranch, syncBranch, registerBranchCommands, autoPullClean, beginRepositoryCommit, endRepositoryCommit, commitInProgress } = require('../../extension/branches/actions');

const options = { defaultBranch: 'main', remote: 'origin', names: ['used', 'remote-used', 'fresh'] };

function fixture(onMain = false) {
  const calls = [];
  const repository = {
    state: { HEAD: onMain ? { name: 'main', upstream: { remote: 'origin', name: 'main' }, ahead: 0 } : { name: 'topic' }, mergeChanges: [] },
    inputBox: { value: 'Existing draft' },
    async status() { calls.push(['status']); },
    async checkout(name) {
      calls.push(['checkout', name]);
      this.state.HEAD = { name, upstream: { remote: 'origin', name: 'main' }, ahead: 0 };
    },
    async pull() { calls.push(['pull']); },
    async push(...args) { calls.push(['push', ...args]); },
    async fetch(opts) { calls.push(['fetch', opts]); },
    async merge(ref) { calls.push(['merge', ref]); },
    async getBranch(name) { return { name, upstream: { remote: 'origin', name: 'main' } }; },
    async getRefs(opts) {
      calls.push(['refs', opts]);
      if (opts.pattern === 'refs/heads') return [{ name: 'main' }, { name: 'topic' }];
      return [{ name: 'used' }, { name: 'origin/remote-used' }, { name: 'origin/main' }];
    },
    async createBranch(...args) { calls.push(['create', ...args]); },
    async deleteBranch(...args) { calls.push(['delete', ...args]); }
  };
  return { repository, calls };
}

async function run() {
  {
    const { pushCommittedBranch } = require('../../extension/branches/actions');
    const { repository, calls } = fixture();
    repository.state.HEAD = { name: 'topic', commit: 'verified', ahead: 2, behind: 0,
      upstream: { remote: 'origin', name: 'topic' } };
    const selected = { branch: 'topic', remote: 'origin', defaultBranch: 'main', expectedHead: 'verified',
      push: async (...args) => calls.push(['push', ...args]) };
    assert.equal(await pushCommittedBranch(repository, selected), true);
    assert.deepEqual(calls.filter(call => call[0] === 'push'), [['push', 'origin', 'verified:refs/heads/topic']]);
    calls.length = 0;
    for (const changes of [{ commit: 'changed' }, { behind: 1 }, { name: 'other' }, { ahead: 0 }]) {
      const before = repository.state.HEAD;
      repository.state.HEAD = { ...before, ...changes };
      assert.equal(await pushCommittedBranch(repository, selected), false);
      repository.state.HEAD = before;
    }
    repository.state.indexChanges = [{}];
    assert.equal(await pushCommittedBranch(repository, selected), false);
    repository.state.indexChanges = [];
    const active = beginRepositoryCommit(repository);
    assert.equal(await pushCommittedBranch(repository, selected), false);
    endRepositoryCommit(repository, active);
    assert.equal(await pushCommittedBranch(repository, { ...selected, canPush: () => false }), false);
    let refreshes = 0;
    const status = repository.status;
    repository.status = async () => {
      if (++refreshes === 2) repository.state.HEAD = { ...repository.state.HEAD, commit: 'new-head' };
    };
    assert.equal(await pushCommittedBranch(repository, selected), false, 'Recheck HEAD after waiting for pending commits');
    repository.status = status;
    assert(!calls.some(call => ['push', 'merge', 'fetch', 'create'].includes(call[0])));
  }
  {
    const { repository } = fixture(true);
    const main = beginRepositoryCommit(repository);
    assert.equal(commitInProgress(repository), true);
    repository.state.HEAD = { name: 'other' };
    assert.equal(commitInProgress(repository), false, 'A push on main does not pause other');
    const other = beginRepositoryCommit(repository);
    assert.equal(commitInProgress(repository), true);
    endRepositoryCommit(repository, main);
    assert.equal(commitInProgress(repository), true, 'Finishing main must not release the other commit');
    endRepositoryCommit(repository, other);
    assert.equal(commitInProgress(repository), false);
  }
  for (const state of [
    { ahead: 0, behind: 1 },
    { ahead: 1, behind: 1 },
    { ahead: 0, behind: 0 },
    { ahead: 0, behind: 1, dirty: 'indexChanges' },
    { ahead: 0, behind: 1, dirty: 'workingTreeChanges' },
    { ahead: 0, behind: 1, dirty: 'mergeChanges' }
  ]) {
    const { repository, calls } = fixture();
    repository.state.HEAD = { name: 'main', upstream: { remote: 'origin', name: 'main' },
      ahead: state.ahead, behind: state.behind };
    if (state.dirty) repository.state[state.dirty] = [{}];
    const expected = state.ahead === 0 && state.behind > 0 && state.dirty !== 'mergeChanges';
    assert.equal(await autoPullClean(repository), expected);
    assert.equal(calls.some(call => call[0] === 'merge'), expected);
  }
  {
    const { repository, calls } = fixture();
    repository.state.HEAD = { name: 'main', commit: 'local', upstream: { remote: 'origin', name: 'main' }, ahead: 0, behind: 0 };
    repository.fetch = async opts => { calls.push(['fetch', opts]); repository.state.HEAD.behind = 1; };
    assert.equal(await autoPullClean(repository, { fetch: true }), true);
    assert.deepEqual(calls.find(call => call[0] === 'fetch'), ['fetch', { remote: 'origin', ref: 'main', silent: true }]);
    assert.deepEqual(calls.find(call => call[0] === 'merge'), ['merge', 'origin/main']);
  }
  for (const mutation of ['name', 'commit', 'upstream', 'ahead']) {
    const { repository, calls } = fixture();
    repository.state.HEAD = { name: 'main', commit: 'local', upstream: { remote: 'origin', name: 'main' }, ahead: 0, behind: 1 };
    repository.fetch = async () => {
      if (mutation === 'upstream') repository.state.HEAD.upstream.name = 'other';
      else if (mutation === 'dirty') repository.state.indexChanges = [{}];
      else repository.state.HEAD[mutation] = mutation === 'ahead' ? 1 : 'changed';
    };
    assert.equal(await autoPullClean(repository, { fetch: true }), false);
    assert(!calls.some(call => call[0] === 'merge'));
  }
  for (const dirty of ['mergeChanges']) {
    const { repository, calls } = fixture();
    repository.state.HEAD = { name: 'main', upstream: { remote: 'origin', name: 'main' }, ahead: 0, behind: 1 };
    repository.state[dirty] = [{}];
    assert.equal(await autoPullClean(repository, { fetch: true }), false);
    assert(!calls.some(call => ['fetch', 'merge'].includes(call[0])));
  }
  {
    const { repository, calls } = fixture();
    assert.equal(await returnHome(repository, { defaultBranch: 'develop' }), 'develop');
    assert.deepEqual(calls, [['checkout', 'develop'], ['status']]);
  }
  {
    const { repository, calls } = fixture();
    assert.equal(await returnHome(repository), 'main');
    assert.deepEqual(calls, [['checkout', 'main'], ['status']]);
    assert.equal(repository.inputBox.value, 'Existing draft');
  }
  {
    const { repository, calls } = fixture();
    repository.checkout = async () => { throw new Error('Local changes would be overwritten'); };
    await assert.rejects(returnHome(repository), /Local changes would be overwritten/);
    assert.equal(repository.state.HEAD.name, 'topic');
    assert.deepEqual(calls, []);
  }
  {
    const { repository } = fixture();
    repository.checkout = async () => {};
    await assert.rejects(returnHome(repository), /Could not switch to main/);
  }
  {
    const { repository, calls } = fixture();
    assert.equal(await syncBranch(repository, { ...options, branch: 'topic', strategy: 'merge' }), 'topic');
    assert.deepEqual(calls, [['status'], ['fetch', { remote: 'origin', ref: 'main' }], ['status'], ['merge', 'origin/main'], ['status']]);
    assert.equal(repository.inputBox.value, 'Existing draft');
  }
  for (const ahead of [0, 2]) {
    const { repository, calls } = fixture(true);
    repository.state.HEAD = { name: 'main', upstream: { remote: 'upstream', name: 'trunk' }, ahead };
    assert.equal(await syncBranch(repository, { ...options, branch: 'main' }), 'main');
    assert.deepEqual(calls.filter(call => call[0] === 'fetch'), [['fetch', { remote: 'upstream', ref: 'trunk' }]]);
    assert.deepEqual(calls.filter(call => call[0] === 'merge'), [['merge', 'upstream/trunk']]);
    assert.deepEqual(calls.filter(call => call[0] === 'push'), ahead ? [['push', 'upstream', 'main:trunk']] : []);
    assert(!calls.some(call => call[0] === 'checkout'), 'Sync must stay on main');
    assert.equal(repository.inputBox.value, 'Existing draft');
  }
  {
    const { repository, calls } = fixture(true);
    delete repository.state.HEAD.upstream;
    await assert.rejects(syncBranch(repository, { ...options, branch: 'main' }), /must track an upstream/);
    assert(!calls.some(call => ['fetch', 'merge', 'push'].includes(call[0])));
  }
  {
    const { repository, calls } = fixture(true);
    repository.fetch = async () => { repository.state.HEAD.name = 'other'; };
    await assert.rejects(syncBranch(repository, { ...options, branch: 'main' }), /active branch changed/);
    assert(!calls.some(call => ['merge', 'push'].includes(call[0])));
  }
  for (const branch of ['main', 'different', undefined]) {
    const { repository, calls } = fixture();
    await assert.rejects(syncBranch(repository, { ...options, branch }), /Select a branch|active branch changed/);
    assert(!calls.some(call => call[0] === 'fetch' || call[0] === 'merge'));
  }
  {
    const { repository, calls } = fixture();
    repository.fetch = async () => { repository.state.HEAD.name = 'changed'; };
    await assert.rejects(syncBranch(repository, { ...options, branch: 'topic', strategy: 'merge' }), /active branch changed/);
    assert(!calls.some(call => call[0] === 'merge'));
  }
  for (const conflict of [false, true]) {
    const { repository } = fixture();
    repository.merge = async () => {
      if (conflict) repository.state.mergeChanges.push({});
      throw new Error('merge failed');
    };
    await assert.rejects(syncBranch(repository, { ...options, branch: 'topic', strategy: 'merge' }), /merge failed/);
    assert.equal(repository.inputBox.value, conflict ? '🔄 Sync brach to main' : 'Existing draft');
  }
  {
    const { repository } = fixture();
    repository.fetch = async () => { throw new Error('fetch failed'); };
    await assert.rejects(syncBranch(repository, { ...options, branch: 'topic', strategy: 'merge' }), /fetch failed/);
    assert.equal(repository.inputBox.value, 'Existing draft');
    repository.fetch = async () => {};
    repository.merge = async () => { repository.inputBox.value = 'Edited during sync'; };
    await syncBranch(repository, { ...options, branch: 'topic', strategy: 'merge' });
    assert.equal(repository.inputBox.value, 'Edited during sync');
  }
  {
    // A merged PR's follow-up keeps its old local history instead of fetching
    // or rebasing onto main, and never pushes the old remote branch.
    const { repository, calls } = fixture();
    repository.state.HEAD = { name: 'topic', commit: '1234567890abcdef' };
    const next = { ...options, continueFromBranch: 'topic' };
    assert.equal(await createBranch(repository, next, () => 0), 'fresh');
    assert(calls.some(call => call[0] === 'create'
      && call[1] === 'fresh' && call[2] === true && call[3] === '1234567890abcdef'));
    assert(!calls.some(call => ['fetch', 'merge', 'push', 'checkout'].includes(call[0])),
      'recovery must not touch main or publish');
    const switched = fixture();
    switched.repository.state.HEAD.name = 'another';
    await assert.rejects(createBranch(switched.repository, next, () => 0),
      /active branch changed/i);
    assert(!switched.calls.some(call => call[0] === 'create'));
    const moving = fixture();
    moving.repository.state.HEAD = { name: 'topic', commit: 'original' };
    let count = 0;
    moving.repository.status = async () => {
      if (++count === 2) moving.repository.state.HEAD.commit = 'advanced';
    };
    await assert.rejects(createBranch(moving.repository, next, () => 0),
      /advanced or changed/i);
    assert(!moving.calls.some(call => call[0] === 'create'));
  }
  {
    const { repository, calls } = fixture(true);
    assert.equal(await createBranch(repository, options, () => 0), 'fresh');
    assert.deepEqual(calls.at(-1), ['create', 'fresh', true, 'refs/heads/main']);
    assert(calls.findIndex(call => call[0] === 'merge') < calls.findIndex(call => call[0] === 'refs'));
    assert(!calls.some(call => call[0] === 'push'));
  }
  {
    // Create, delete, and recreate branches without repeats across calls and reloads.
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweetiebot-branch-rotation-'));
    const originalHome = os.homedir;
    const originalLocal = process.env.LOCALAPPDATA;
    if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(root, 'Local Data');
    os.homedir = () => root;
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: root });
      const { repository, calls } = fixture(true);
      repository.rootUri = { fsPath: root };
      const names = { ...options, names: ['alpha', 'beta', 'gamma'] };
      assert.equal(await createBranch(repository, names, () => 0), 'alpha');
      assert.equal(await createBranch(repository, names, () => 0), 'beta');
      assert.equal(await createBranch(repository, names, () => 0), 'gamma');
      assert.equal(await createBranch(repository, names, () => 0), 'alpha',
        'The history must start a fresh cycle after all names were selected');
      const { historyDirectory } = require('../../extension/branches/name-selection');
      const historyFile = path.join(historyDirectory(), 'branch-name-history.json');
      assert.deepEqual(JSON.parse(fs.readFileSync(historyFile, 'utf8')).selected, ['alpha']);
      assert.equal(fs.existsSync(path.join(root, 'branch-name-history.json')), false,
        'History belongs in user storage, not the project root');

      repository.createBranch = async () => { throw new Error('creation failed'); };
      await assert.rejects(createBranch(repository, names, () => 0), /creation failed/);
      assert.deepEqual(JSON.parse(fs.readFileSync(historyFile, 'utf8')).selected, ['alpha', 'beta'],
        'A failed branch creation keeps its already-persisted reservation');
      assert.equal(calls.filter(call => call[0] === 'create').length, 4);
    } finally {
      os.homedir = originalHome;
      if (originalLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = originalLocal;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  for (const method of ['fetch', 'merge', 'push']) {
    const { repository, calls } = fixture(true);
    if (method === 'push') repository.merge = async () => { repository.state.HEAD.ahead = 1; };
    repository[method] = async () => { throw new Error(`${method} failed`); };
    await assert.rejects(createBranch(repository, options), new RegExp(`${method} failed`));
    assert(!calls.some(call => call[0] === 'create'));
  }
  for (const dirty of ['indexChanges', 'workingTreeChanges']) {
    const { repository, calls } = fixture();
    const changes = [{}];
    repository.state[dirty] = changes;
    repository.merge = async () => { throw new Error('Local changes would be overwritten'); };
    assert.equal(await createBranch(repository, options, () => 0), 'fresh');
    assert.equal(repository.state[dirty], changes);
    assert.equal(repository.inputBox.value, 'Existing draft');
    assert.deepEqual(calls.at(-1), ['create', 'fresh', true, 'HEAD']);
    assert(!calls.some(call => ['fetch', 'merge', 'push'].includes(call[0])));
  }
  for (const dirty of ['indexChanges', 'workingTreeChanges']) {
    const { repository, calls } = fixture();
    repository.state[dirty] = [{}];
    repository.checkout = async () => { throw new Error('main is already used by worktree'); };
    let isolated;
    assert.equal(await createBranch(repository, {
      ...options, isolateBranch: async (...args) => { isolated = args; return true; }
    }, () => 0), 'fresh');
    assert.equal(isolated[0], 'fresh');
    assert.equal(isolated[1], 'refs/heads/main');
    assert.equal(isolated[2].expectedHead, 'refs/heads/topic');
    assert.equal(repository.state.HEAD.name, 'topic');
    assert(!calls.some(call => ['checkout', 'create', 'fetch', 'merge', 'push'].includes(call[0])));
  }
  {
    const { repository, calls } = fixture();
    repository.state.mergeChanges = [{}];
    await assert.rejects(createBranch(repository, options), /Resolve the merge conflicts/);
    assert.deepEqual(calls, [['status']]);
  }
  for (const cancelled of [false, true]) {
    const { repository, calls } = fixture();
    repository.state.indexChanges = [{}];
    repository.checkout = async () => {
      if (!cancelled) throw new Error('Local changes would be overwritten');
    };
    await assert.rejects(createBranch(repository, options), /Local changes would be overwritten|Could not switch/);
    assert(!calls.some(call => ['fetch', 'merge', 'push', 'create'].includes(call[0])));
  }
  {
    const { repository, calls } = fixture(true);
    await createBranch(repository, options);
    assert(!calls.some(call => call[0] === 'checkout'), 'Already on main: no redundant checkout');
  }
  {
    const { repository, calls } = fixture(true);
    repository.state.HEAD = { name: 'main' };
    await assert.rejects(createBranch(repository, options), /must track/);
    assert(!calls.some(call => call[0] === 'create' || call[0] === 'merge'));
  }
  {
    const { repository, calls } = fixture(true);
    const getRefs = repository.getRefs;
    repository.getRefs = async opts => {
      const refs = await getRefs.call(repository, opts);
      repository.state.HEAD = { name: 'changed' };
      return refs;
    };
    await assert.rejects(createBranch(repository, options), /active branch changed/);
    assert(!calls.some(call => call[0] === 'create'));
  }
  {
    const { repository } = fixture(true);
    await assert.rejects(createBranch(repository, { ...options, names: ['used', 'remote-used'] }), /already in use/);
  }
  {
    const { repository, calls } = fixture();
    assert.equal(await publishBranch(repository, { branch: 'topic', remote: 'origin' }), true);
    assert.deepEqual(calls.at(-1), ['push', 'origin', 'topic', true]);
  }
  {
    const { repository, calls } = fixture();
    repository.state.HEAD.name = 'pr/bobmahalo/12';
    assert.equal(await publishBranch(repository, {
      branch: 'pr/bobmahalo/12', remote: 'origin', automatic: true
    }), false, 'Fork PR review checkouts never auto-publish');
    assert(!calls.some(call => call[0] === 'push'));
    assert.equal(await publishBranch(repository, {
      branch: 'pr/bobmahalo/12', remote: 'origin'
    }), true, 'An explicit manual publish remains available');
    assert.deepEqual(calls.at(-1), ['push', 'origin', 'pr/bobmahalo/12', true]);
  }
  {
    const { repository, calls } = fixture();
    repository.state.HEAD.upstream = { remote: 'origin', name: 'main' };
    assert.equal(await publishBranch(repository, { branch: 'topic', remote: 'origin' }), true,
      'A manually created branch must replace an inherited upstream');
    calls.length = 0;
    repository.state.HEAD.upstream = { remote: 'origin', name: 'topic' };
    assert.equal(await publishBranch(repository, { branch: 'topic', remote: 'origin' }), false);
    assert(!calls.some(call => call[0] === 'push'));
  }
  {
    const { repository, calls } = fixture();
    await assert.rejects(
      publishBranch(repository, { branch: 'other', remote: 'origin' }),
      /active branch changed/
    );
    assert(!calls.some(call => call[0] === 'push'));
  }
  {
    const { repository } = fixture();
    await assert.rejects(deleteBranch(repository, {
      branch: 'master', defaultBranch: 'master', remote: 'origin'
    }), /Cannot delete master/);
  }
  {
    const { repository, calls } = fixture();
    await deleteBranch(repository, { ...options, branch: 'topic' });
    assert.deepEqual(calls[1], ['fetch', { remote: 'origin', prune: true }]);
    assert.deepEqual(calls.at(-1), ['delete', 'topic', false]);
    const advance = calls.findIndex(call => call[0] === 'fetch' && call[1].remote === '.');
    assert.deepEqual(calls[advance], ['fetch', { remote: '.', ref: 'refs/remotes/origin/main:refs/heads/main' }]);
    assert(advance < calls.findIndex(call => call[0] === 'checkout'));
    assert(!calls.some(call => ['merge', 'push'].includes(call[0])));
  }
  for (const refs of [[], [{ name: 'origin/topic' }]]) {
    const { repository, calls } = fixture();
    repository.getRefs = async () => refs;
    await assert.rejects(deleteBranch(repository, { ...options, branch: 'topic' }), /could not be verified|still exists/);
    assert(!calls.some(call => call[0] === 'checkout' || call[0] === 'delete'));
  }
  for (const branch of ['main', 'different']) {
    const { repository, calls } = fixture();
    await assert.rejects(deleteBranch(repository, { ...options, branch }), /Cannot delete|active branch changed/);
    assert(!calls.some(call => call[0] === 'fetch' || call[0] === 'delete'));
  }
  for (const method of ['fetch', 'deleteBranch']) {
    const { repository } = fixture();
    repository[method] = async () => { throw new Error(`${method} failed`); };
    await assert.rejects(deleteBranch(repository, { ...options, branch: 'topic' }), new RegExp(`${method} failed`));
  }
  {
    const { repository } = fixture();
    repository.deleteBranch = async () => { throw new Error('Failed to execute git'); };
    const getRefs = repository.getRefs;
    repository.getRefs = async opts => opts.pattern === 'refs/heads' ? [{ name: 'main' }] : getRefs(opts);
    assert.equal(await deleteBranch(repository, { ...options, branch: 'topic' }), 'topic');
    assert.equal(repository.state.HEAD.name, 'main');
  }
  for (const verified of [true, false]) {
    const { repository } = fixture();
    repository.deleteBranch = async () => {
      throw Object.assign(new Error('Failed to execute git'), { stderr: "error: The branch 'topic' is not fully merged." });
    };
    let cleaned = false;
    const getRefs = repository.getRefs;
    repository.getRefs = async opts => cleaned && verified && opts.pattern === 'refs/heads'
      ? [{ name: 'main' }] : getRefs(opts);
    const operation = deleteBranch(repository, { ...options, branch: 'topic' }, async (repo, branch) => {
      assert.equal(repo.state.HEAD.name, 'main');
      assert.equal(branch, 'topic');
      cleaned = true;
    });
    if (verified) assert.equal(await operation, 'topic');
    else await assert.rejects(operation, /could not be verified.*preserved/);
    assert(cleaned);
  }
  {
    const { repository, calls } = fixture(true);
    repository.merge = async () => { repository.state.HEAD.ahead = 2; };
    await createBranch(repository, options, () => 0);
    assert.deepEqual(calls.find(call => call[0] === 'push'), ['push', 'origin', 'main:main']);
  }
  {
    const { repository, calls } = fixture(true);
    // The old pull request stays rejected, but it must no longer be used.
    repository.pull = async () => { throw new Error('cached timeout'); };
    let attempts = 0;
    repository.fetch = async () => {
      calls.push(['fetch']);
      if (++attempts === 1) throw Object.assign(new Error('Failed to execute git'), {
        stderr: 'Recv failure: Operation timed out'
      });
    };
    assert.equal(await createBranch(repository, options, () => 0), 'fresh');
    assert.equal(attempts, 2);
    assert.equal(repository.inputBox.value, 'Existing draft');
  }
  {
    const { repository, calls } = fixture(true);
    let attempts = 0;
    repository.fetch = async opts => {
      calls.push(['fetch', opts]);
      if (++attempts === 1) throw Object.assign(new Error('Failed to execute git'), {
        stderr: "cannot lock ref 'refs/remotes/origin/night-shade': is at 15597c451d054e3e58d3439ede69b067e3f1eb15 but expected aedc7d949f2f1576de1cd1ea1a42572ad2c18612"
      });
    };
    assert.equal(await createBranch(repository, options, () => 0), 'fresh');
    assert.equal(attempts, 2);
    assert(calls.filter(call => call[0] === 'fetch').every(call => call[1].ref === 'main'));
    assert.equal(calls.filter(call => call[0] === 'create').length, 1);
  }
  for (const failure of ['timeout',
    'Post "https://api.github.com/graphql": net/http: TLS handshake timeout',
    'Authentication failed',
    "cannot lock ref 'refs/remotes/origin/main': Unable to create 'main.lock': File exists",
    "cannot lock ref 'refs/remotes/origin/main': is at abcdef but expected fedcba"]) {
    const { repository, calls } = fixture(true);
    let attempts = 0;
    const notices = [];
    repository.fetch = async () => { attempts++; throw new Error(failure); };
    const localFallback = /timeout/.test(failure);
    const work = createBranch(repository, { ...options, onOfflineMain: value => notices.push(value) }, () => 0);
    if (localFallback) {
      assert.equal(await work, 'fresh', 'A network outage must not prevent a local main branch');
      assert.deepEqual(calls.find(call => call[0] === 'create'), ['create', 'fresh', true, 'refs/heads/main']);
      assert.equal(notices.length, 1, 'Explain when the remote was not synchronized');
      assert.equal(notices[0].branch, 'fresh');
    } else {
      await assert.rejects(work, error => error.message === failure);
      assert(!calls.some(call => call[0] === 'create' || call[0] === 'merge' || call[0] === 'push'));
      assert.equal(notices.length, 0);
    }
    assert.equal(attempts, localFallback || failure.includes('but expected') ? 3 : 1);
  }
  {
    const { repository, calls } = fixture(true);
    repository.getBranch = async () => null;
    repository.fetch = async () => { throw new Error('TLS handshake timeout'); };
    await assert.rejects(createBranch(repository, options, () => 0), /local "main" is missing or invalid/);
    assert(!calls.some(call => call[0] === 'create'), 'Never invent an offline base commit');
  }
  {
    const { repository, calls } = fixture(true);
    repository.fetch = async () => { repository.state.HEAD.name = 'changed'; };
    await assert.rejects(createBranch(repository, options), /active branch changed/);
    assert(!calls.some(call => call[0] === 'merge' || call[0] === 'create'));
  }
  {
    const { repository, calls } = fixture(true);
    repository.merge = async () => {
      repository.state.mergeChanges.push({});
      throw new Error('CONFLICT (content): Merge conflict');
    };
    await assert.rejects(createBranch(repository, options), /CONFLICT/);
    assert(!calls.some(call => call[0] === 'push' || call[0] === 'create'));
  }
  for (const failure of ['non-fast-forward', 'Recv failure: Connection reset by peer']) {
    const { repository, calls } = fixture(true);
    repository.merge = async ref => {
      calls.push(['merge', ref]);
      repository.state.HEAD.ahead = 2;
    };
    let attempts = 0;
    repository.push = async (...args) => {
      calls.push(['push', ...args]);
      if (++attempts === 1) throw Object.assign(new Error('Failed to execute git'), { stderr: failure });
    };
    assert.equal(await createBranch(repository, options, () => 0), 'fresh');
    assert.equal(attempts, 2);
    assert.equal(calls.filter(call => call[0] === 'fetch').length, failure === 'non-fast-forward' ? 2 : 1);
    assert(calls.filter(call => call[0] === 'push').every(call => call.length === 3));
  }
  {
    const { repository, calls } = fixture(true);
    repository.merge = async () => { repository.state.HEAD.ahead = 1; };
    let attempts = 0;
    repository.push = async () => { attempts++; throw new Error('non-fast-forward'); };
    await assert.rejects(createBranch(repository, options), /non-fast-forward/);
    assert.equal(attempts, 3);
    assert(!calls.some(call => call[0] === 'create'));
  }
  {
    const { repository, calls } = fixture();
    const commands = new Map();
    const uri = { scheme: 'file', path: '/selected-repository' };
    const vscode = {
      Uri: { from(components) {
        assert.equal(components.scheme, uri.scheme);
        assert.equal(components.path, uri.path);
        return uri;
      } },
      commands: { registerCommand(id, callback) { commands.set(id, callback); return { dispose() {} }; } },
      extensions: { getExtension(id) {
        assert.equal(id, 'vscode.git');
        return { async activate() { return { getAPI(version) {
          assert.equal(version, 1);
          return { getRepository(selected) { assert.equal(selected, uri); return repository; } };
        } }; } };
      } }
    };
    const context = { subscriptions: [] };
    registerBranchCommands(vscode, context);
    assert(commands.has('sweetiebot.checkoutBranchStrip'));
    assert(commands.has('sweetiebot.listBranchStrip'));
    assert.equal(await commands.get('sweetiebot.returnHome')({ rootUri: uri }), 'main');
    assert.equal(await commands.get('sweetiebot.resolveDefaultBranch')({ rootUri: uri }), 'main');
    const firstCreation = commands.get('sweetiebot.createBranch')(uri, options);
    assert.equal(await commands.get('sweetiebot.createBranch')(uri, options), undefined,
      'An overlapping New Branch request must not create a second branch');
    assert.equal(await firstCreation, 'fresh');
    assert.equal(await commands.get('sweetiebot.createBranch')({ ...uri }, options), 'fresh');
    assert.equal(await commands.get('sweetiebot.createBranch')({ rootUri: uri }, options), 'fresh');
    repository.state.HEAD = { name: 'pr/bobmahalo/12' };
    const beforeReview = calls.length;
    assert.equal(await commands.get('sweetiebot.publishBranch')({ rootUri: uri }, {
      branch: 'pr/bobmahalo/12', remote: 'origin', automatic: true
    }), false, 'Automatic command cannot publish a fork PR checkout');
    assert.equal(calls.length, beforeReview, 'Rejected review publication performs no Git operation');
    repository.state.HEAD = { name: 'topic' };
    assert.equal(await commands.get('sweetiebot.publishBranch')({ rootUri: uri }, {
      branch: 'topic', remote: 'origin'
    }), true);
    const experimentPolicy = require('../../extension/branches/experiment/policy');
    const originalPolicy = experimentPolicy.deferExperimentPublish;
    experimentPolicy.deferExperimentPublish = async () => true;
    try {
      const beforePublish = calls.length;
      assert.equal(await commands.get('sweetiebot.publishBranch')(uri, {
        branch: 'topic', remote: 'origin', automatic: true
      }), false, 'Automatic picker publishing skips trial workspaces');
      assert.equal(calls.length, beforePublish, 'Trial publishing stops before any Git operation');
      assert.equal(await commands.get('sweetiebot.publishBranch')(uri, {
        branch: 'topic', remote: 'origin'
      }), true, 'Explicit manual publishing remains available in a trial workspace');
      experimentPolicy.deferExperimentPublish = async () => false;
      assert.equal(await commands.get('sweetiebot.publishBranch')(uri, {
        branch: 'topic', remote: 'origin', automatic: true
      }), true, 'A trial with a new commit can publish automatically');
    } finally { experimentPolicy.deferExperimentPublish = originalPolicy; }
    repository.state.HEAD = { name: 'topic' };
    assert.equal(await commands.get('sweetiebot.syncBranch')({ rootUri: uri }, {
      ...options, branch: 'topic', strategy: 'merge'
    }), 'topic');
    assert.equal(await commands.get('sweetiebot.deleteBranch')({ rootUri: uri }, {
      ...options, branch: 'topic'
    }), 'topic');

    // Background publication must not block checkout or emit an auto-publish
    // error just because the newly selected branch has no upstream yet.
    const fs = require('node:fs');
    const path = require('node:path');
    const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sweetiebot-checkout-'));
    const git = (...args) => require('node:child_process').execFileSync('/usr/bin/git', args, {
      cwd: root, stdio: 'pipe',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    });
    try {
      git('init', '-q', '-b', 'main');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Test base');
      repository.rootUri = { fsPath: root };
      fs.writeFileSync(path.join(root, '.git', 'sweetiebot-background-commit.json'), '{}');
      assert.equal(await commands.get('sweetiebot.publishBranch')(uri, {
        branch: 'topic', remote: 'origin'
      }), false, 'Defer automatic publishing quietly until background work finishes');
      assert.equal(await commands.get('sweetiebot.returnHome')(uri), 'main');
      assert.equal(await commands.get('sweetiebot.checkoutBranchStrip')(uri, { branch: 'main' }), 'main');
      const base = git('rev-parse', 'HEAD').toString().trim();
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Pending title');
      const jobDirectory = path.join(root, 'job');
      fs.mkdirSync(jobDirectory);
      fs.writeFileSync(path.join(jobDirectory, 'job.json'), JSON.stringify({
        sha: git('rev-parse', 'HEAD').toString().trim(), parent: base,
        provisional: true, phase: 'generating'
      }));
      fs.writeFileSync(path.join(root, '.git', 'sweetiebot-background-commit.json'), JSON.stringify({
        jobs: [{ id: 'pending', directory: jobDirectory }]
      }));
      const callCount = calls.length;
      assert.equal(await commands.get('sweetiebot.createBranch')(uri, options), 'fresh');
      assert.equal(git('branch', '--show-current').toString().trim(), 'fresh');
      assert.equal(git('rev-parse', 'fresh').toString().trim(), git('rev-parse', 'main').toString().trim());
      assert.notEqual(git('rev-parse', 'fresh').toString().trim(), base);
      const forks = JSON.parse(fs.readFileSync(path.join(root, '.git', 'sweetiebot-background-forks.json'), 'utf8'));
      assert.equal(forks['refs/heads/fresh'], git('rev-parse', 'main').toString().trim());
      assert(!calls.slice(callCount).some(call => ['merge', 'fetch', 'push'].includes(call[0])),
        'Do not sync or publish pending history while creating a branch');
      const busy = git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit-tree', git('rev-parse', `${base}^{tree}`).toString().trim(), '-p', base,
        '-m', 'placeholder_0123456789abcdef').toString().trim();
      git('update-ref', 'refs/heads/busy', busy);
      fs.writeFileSync(path.join(jobDirectory, 'job.json'), JSON.stringify({
        branch: 'refs/heads/busy', sha: busy, parent: base, provisional: true, phase: 'generating'
      }));
      repository.state.HEAD = { name: 'main' };
      assert.equal(await commands.get('sweetiebot.publishBranch')(uri, {
        branch: 'main', remote: 'origin'
      }), true, 'Publishing main is independent of the busy branch');
      assert.equal(await commands.get('sweetiebot.publishBranch')(uri, {
        branch: 'busy', remote: 'origin'
      }), false, 'The selected pending branch stays protected');
      repository.state.HEAD = { name: 'main', upstream: { remote: 'origin', name: 'main' }, ahead: 0 };
      // This assertion exercises the Git API fixture; its temporary checkout
      // above is still on fresh and has intentionally unfinished worker files.
      delete repository.rootUri;
      assert.equal(await commands.get('sweetiebot.syncBranch')(uri, {
        ...options, branch: 'main', strategy: 'merge'
      }), 'main', 'Syncing main is independent of the busy branch');
      repository.rootUri = { fsPath: root };
      fs.writeFileSync(path.join(root, '.git', 'sweetiebot-async-commit.json'), '{}');
      await assert.rejects(commands.get('sweetiebot.returnHome')(uri), /still being finalized/,
        'Keep the legacy worker guard until it supports inactive refs');
    } finally {
      delete repository.rootUri;
      fs.rmSync(root, { recursive: true, force: true });
    }

    // Polling sees main behind during cleanup, but its update must wait until
    // cleanup finishes and then recheck the now-current branch state.
    repository.state.HEAD = { name: 'topic' };
    let releaseMerge;
    let startedMerge;
    const started = new Promise(resolve => { startedMerge = resolve; });
    const gate = new Promise(resolve => { releaseMerge = resolve; });
    let merges = 0;
    repository.fetch = async ({ remote }) => {
      if (remote !== '.') return;
      merges++;
      repository.state.HEAD.behind = 1;
      startedMerge();
      await gate;
      repository.state.HEAD.behind = 0;
    };
    const deletion = commands.get('sweetiebot.deleteBranch')({ rootUri: uri }, {
      ...options, branch: 'topic'
    });
    await started;
    const background = commands.get('sweetiebot.autoPullClean')({ rootUri: uri });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(merges, 1, 'Background updates must not overlap branch cleanup');
    releaseMerge();
    assert.equal(await deletion, 'topic');
    assert.equal(await background, false, 'Recheck state after waiting for cleanup');
    assert.equal(merges, 1);

    repository.checkout = async () => { throw new Error('Checkout blocked'); };
    await assert.rejects(commands.get('sweetiebot.returnHome')(uri), /Checkout blocked/);
    assert.equal(await commands.get('sweetiebot.autoPullClean')(uri), false,
      'A failed operation must not block subsequent background work');
  }
  // Exercise the default merge path against a real disposable Git repository.
  // The mocked VS Code Git API cannot validate index behavior or commit ancestry.
  {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweetiebot-sync-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      git('init', '-b', 'main');
      git('config', 'user.name', 'Sweetiebot Test');
      git('config', 'user.email', 'sweetiebot-test@example.invalid');
      fs.writeFileSync(path.join(root, 'shared.txt'), 'base\\n');
      git('add', '.');
      git('commit', '-m', 'Initial');
      git('branch', 'topic');
      fs.writeFileSync(path.join(root, 'shared.txt'), 'upstream change\\n');
      git('add', '.');
      git('commit', '-m', 'Upstream change');
      git('checkout', 'topic');
      fs.writeFileSync(path.join(root, 'topic.txt'), 'topic change\\n');
      git('add', '.');
      git('commit', '-m', 'Topic change');
      git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'main'));

      const { repository } = fixture();
      repository.rootUri = { fsPath: root };
      const syncOptions = { ...options, branch: 'topic', createPublisher: async () => null };
      assert.equal(await syncBranch(repository, syncOptions), 'topic');
      const syncHead = git('rev-parse', 'HEAD');
      assert.equal(git('log', '-1', '--format=%s'), '🔄 Sync brach to main');
      assert.doesNotMatch(git('log', '-1', '--format=%B'), /Co-authored-by:/);
      assert.equal(git('rev-parse', 'HEAD^2'), git('rev-parse', 'origin/main'));
      assert.equal(git('diff', '--name-only', 'origin/main...HEAD'), 'topic.txt');
      assert.equal(fs.readFileSync(path.join(root, 'shared.txt'), 'utf8'), 'upstream change\\n');
      assert.equal(fs.readFileSync(path.join(root, 'topic.txt'), 'utf8'), 'topic change\\n');
      assert.equal(git('status', '--porcelain'), '');
      assert.equal(repository.inputBox.value, 'Existing draft');

      // Repeating a sync must not create another commit after main is an ancestor.
      assert.equal(await syncBranch(repository, syncOptions), 'topic');
      assert.equal(git('rev-parse', 'HEAD'), syncHead);
      // Even an incorporated target must not bypass divergent local main.
      git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD^1'));
      await assert.rejects(syncBranch(repository, syncOptions), /has diverged/);
      assert.equal(git('rev-parse', 'HEAD'), syncHead);

      // Never swallow or rewrite local edits to the workspace.
      fs.writeFileSync(path.join(root, 'untracked.txt'), 'keep this\\n');
      await assert.rejects(syncBranch(repository, syncOptions), /Commit or stash your changes/);
      assert.equal(fs.readFileSync(path.join(root, 'untracked.txt'), 'utf8'), 'keep this\\n');
      assert.equal(git('rev-parse', 'HEAD'), syncHead);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  console.log('Branch action regression checks passed.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
