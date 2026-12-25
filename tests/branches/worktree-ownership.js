'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, fork } = require('node:child_process');
const { once } = require('node:events');
const { createWindowOwner, registerWindowOwnership, withWindowOpening, waitForWindowActivation, withCheckoutMaintenance } =
  require('../../extension/branches/workspace/ownership');
const { releaseClosedWorktree } = require('../../extension/branches/workspace/prune');
const { independentWorkspaceParent } = require('../../extension/branches/workspace/trust');

const conflict = { code: 'SWEETIEBOT_WORKTREE_OWNED' };
const children = new Set();

function host() {
  const child = fork(__filename, ['host'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return async (action, ...args) => {
    if (action === 'crash' || action === 'close') {
      const exited = once(child, 'exit');
      if (action === 'crash') child.kill('SIGKILL');
      else child.send({ action, args });
      const [code, signal] = await exited;
      assert.deepEqual([code, signal], action === 'crash' ? [null, 'SIGKILL'] : [0, null]);
      return;
    }
    const response = once(child, 'message', { signal: AbortSignal.timeout(20000) });
    child.send({ action, args });
    return (await response)[0];
  };
}

async function suite() {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-ownership-')));
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const originalHome = process.env[homeKey];
  process.env[homeKey] = temporary;
  const base = independentWorkspaceParent();
  const main = path.join(temporary, 'main');
  const group = path.join(base, 'repo', 'topic-amber');
  const topic = path.join(group, 'repo');
  const alias = path.join(temporary, 'alias');
  const supplemental = path.join(temporary, 'supplemental');
  const saved = path.join(temporary, 'owner.code-workspace');
  const alternate = path.join(temporary, 'another.code-workspace');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const init = root => {
    git('init', '-b', 'main', root);
    git('-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--allow-empty', '-m', 'initial');
  };
  try {
    init(main);
    init(supplemental);
    await fs.mkdir(group, { recursive: true });
    git('-C', main, 'worktree', 'add', '-b', 'topic', topic);
    git('-C', supplemental, 'switch', '-c', 'secondary');
    await fs.mkdir(path.join(topic, 'subdirectory'));
    await fs.symlink(topic, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await Promise.all([saved, alternate].map(file => fs.writeFile(file, '{}')));

    // An extension host can inherit incomplete Git command-line config.
    // Workspace discovery must ignore it without changing the host environment.
    const configKeys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS'];
    const originalConfig = Object.fromEntries(configKeys.map(key => [key, process.env[key]]));
    try {
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'core.bare';
      delete process.env.GIT_CONFIG_VALUE_0;
      delete process.env.GIT_CONFIG_PARAMETERS;
      assert.throws(() => git('-C', main, 'rev-parse', '--show-toplevel'), /missing config value GIT_CONFIG_VALUE_0/);
      const pollutedWindow = { workspace: { workspaceFolders: [{ uri: { scheme: 'file', fsPath: main } }] } };
      const stopPolluted = await registerWindowOwnership(pollutedWindow, { subscriptions: [] });
      try {
        assert.equal(process.env.GIT_CONFIG_COUNT, '1');
        assert.equal(process.env.GIT_CONFIG_VALUE_0, undefined);
      } finally {
        await stopPolluted();
      }
      delete process.env.GIT_CONFIG_COUNT;
      process.env.GIT_CONFIG_PARAMETERS = 'malformed';
      assert.throws(() => git('-C', main, 'rev-parse', '--show-toplevel'), /command-line config/);
      const legacyOwner = createWindowOwner();
      try {
        await legacyOwner.activate([main]);
      } finally {
        await legacyOwner.release();
      }
    } finally {
      for (const key of configKeys) {
        if (originalConfig[key] === undefined) delete process.env[key];
        else process.env[key] = originalConfig[key];
      }
    }

    const first = host(), second = host();
    assert.deepEqual(await Promise.all([first('ready'), second('ready')]), ['ready', 'ready']);
    const contenders = await Promise.all([
      first('activate', [topic, alias], saved),
      second('activate', [supplemental, alias + '/subdirectory/..'], alternate)
    ]);
    assert.deepEqual(contenders.toSorted(), ['acquired', 'owned'], 'exactly one simultaneous topic owner');
    const [winner, loser] = contenders[0] === 'acquired' ? [first, second] : [second, first];
    const winningWorkspace = contenders[0] === 'acquired' ? saved : alternate;
    if (winner === first) {
      const other = createWindowOwner();
      await other.activate([supplemental]);
      await other.release();
    }
    assert.equal(await loser('activate', [main]), 'acquired');
    assert.equal(await loser('activate', [main, alias], alternate), 'owned', 'a failed multi-root change preserves prior claims');
    assert.equal(await withCheckoutMaintenance(main, async () => assert.fail('shared main is still active')), false);
    const stale = new Date(Date.now() - 3600000);
    const marker = path.join(group, '.sweetiebot-activated');
    await fs.writeFile(marker, '');
    await fs.utimes(marker, stale, stale);
    const heartbeat = path.join(group, '.sweetiebot-session-1-stale.json');
    await fs.writeFile(heartbeat, JSON.stringify({ pid: 1, roots: [topic] }));
    await fs.utimes(heartbeat, stale, stale);
    assert.equal(await loser('activate', [alias], alternate), 'owned', 'an aged heartbeat cannot evict a live host');
    await fs.rm(heartbeat);
    await fs.writeFile(path.join(group, '.sweetiebot-workspace.json'),
      JSON.stringify({ version: 1, kind: 'topic-worktree', repositories: ['repo'] }));
    assert.equal(await releaseClosedWorktree(group, { idleMs: 0 }), false, 'pruning refuses despite no live heartbeat file');

    await winner('crash');
    const competingRestart = host();
    const reclaimed = await Promise.all([
      loser('activate', [topic], winningWorkspace),
      competingRestart('activate', [alias], alternate)
    ]);
    assert.deepEqual(reclaimed.toSorted(), ['acquired', 'owned'], 'atomic takeover of a crashed owner');
    const reloader = reclaimed[0] === 'acquired' ? loser : competingRestart;
    const reloaderWorkspace = reclaimed[0] === 'acquired' ? winningWorkspace : alternate;
    const retrying = reloader === loser ? competingRestart : loser;
    await reloader('restart');
    await reloader('close');
    const differentWorkspace = reloaderWorkspace === saved ? alternate : saved;
    assert.equal(await retrying('activate', [topic], differentWorkspace), 'owned', 'reload grace is scoped to the workspace');
    const restarted = host();
    assert.equal(await restarted('activate', [alias], reloaderWorkspace), 'acquired');
    assert.equal(await retrying('activate', [main]), 'acquired');
    assert.equal(await restarted('activate', [main], reloaderWorkspace), 'acquired', 'two independent hosts share main');
    assert.equal(await restarted('activate', [topic], reloaderWorkspace), 'acquired', 'switching away releases topic ownership');
    await restarted('close');
    await retrying('close');

    const contender = host();
    const fakeWindow = { workspace: { workspaceFolders: [] } };
    const stop = await registerWindowOwnership(fakeWindow, { subscriptions: [] });
    await assert.rejects(withWindowOpening(fakeWindow, [topic], saved, async () => {
      assert.equal(await contender('activate', [alias], alternate), 'owned', 'claim precedes any handoff mutation');
      assert.equal(await releaseClosedWorktree(group, { idleMs: 0 }), false, 'preparing handoff excludes pruning');
      throw new Error('Window refused');
    }), /Window refused/);
    await withWindowOpening(fakeWindow, [topic, supplemental], saved, dispatch => dispatch(async () => {
      assert.equal(await contender('activate', [topic], alternate), 'owned', 'dispatch holds admission until activation');
      assert.equal(await contender('activate', [topic], saved), 'owned', 'a partial workspace cannot redeem a multi-root handoff');
      assert.equal(await contender('activate', [alias, supplemental], saved), 'acquired',
        'the receiving host redeems the whole workspace atomically');
    }));
    assert.equal(await waitForWindowActivation(fakeWindow, topic, saved), true,
      'accepted handoff reports activation before source cleanup');
    await stop();
    await contender('close');

    // Hold the pruner after taking its exclusive claim but before Git removes
    // the checkout. A competing host must see the same claim as the opener.
    const afterPrune = host();
    const run = async (binary, args, cwd) => {
      assert.equal(binary, 'git');
      if (args[0] === 'worktree' && args[1] === 'remove') {
        assert.equal(await afterPrune('activate', [topic], saved), 'owned', 'pruning excludes an in-flight claimant');
      }
      try { return git('-C', cwd, ...args); } catch { return null; }
    };
    assert.equal(await releaseClosedWorktree(group, { idleMs: 0, run }), true);
    assert.equal(git('-C', main, 'branch', '--list', 'topic'), 'topic');
    git('-C', main, 'branch', '-d', 'topic');
    git('-C', main, 'worktree', 'add', '-b', 'topic', topic);
    assert.equal(await afterPrune('activate', [topic], saved), 'acquired', 'a recreated checkout can reopen');
    await afterPrune('close');

    assert.equal(await withCheckoutMaintenance(main, async () => 'exclusive'), 'exclusive');
    console.log('Passed worktree ownership regression suite');
  } finally {
    await Promise.all([...children].map(async child => {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }));
    if (originalHome === undefined) delete process.env[homeKey];
    else process.env[homeKey] = originalHome;
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[2] === 'host') {
  // Simulate VS Code inheriting an incomplete inline Git config from its
  // launcher. The ownership probe must sanitize it before invoking Git.
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
  delete process.env.GIT_CONFIG_VALUE_0;
  const owner = createWindowOwner();
  process.on('message', async ({ action, args }) => {
    try {
      if (action === 'close') { await owner.release(); process.disconnect(); return; }
      if (action === 'ready') { process.send('ready'); return; }
      if (action === 'restart') await owner.release({ restarting: true });
      else await owner.activate(...args);
      process.send('acquired');
    } catch (error) {
      if (error.code === conflict.code) process.send('owned');
      else { console.error(error); process.exitCode = 1; process.disconnect(); }
    }
  });
} else {
  const deadline = setTimeout(() => {
    console.error('Worktree ownership regression timed out');
    for (const child of children) child.kill('SIGKILL');
    process.exit(1);
  }, 90000);
  suite().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => clearTimeout(deadline));
}
