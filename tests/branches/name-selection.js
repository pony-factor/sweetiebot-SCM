'use strict';

const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { chooseBranchName, reserveBranchName, withReservedBranchName, historyDirectory } = require('../../extension/branches/name-selection');

async function run() {
  const pool = ['alpha', 'beta', 'gamma'];
  let selected = [];
  for (const expected of pool) {
    const choice = chooseBranchName(pool, selected, () => 0);
    assert.equal(choice.branch, expected);
    selected = choice.selected;
  }
  assert.deepEqual(selected, pool);
  assert.deepEqual(chooseBranchName(pool, selected, () => 0), { branch: 'alpha', selected: ['alpha'] });
  assert.equal(chooseBranchName(['alpha', 'beta'], ['alpha'], n => n - 1).branch, 'beta');
  assert.deepEqual(chooseBranchName(['beta'], ['alpha', 'beta'], () => 0).selected, ['alpha', 'beta'],
    'A small pack must not reset unrelated names');
  assert.throws(() => chooseBranchName([], []), /No available/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweetiebot-name-history-'));
  const storage = path.join(root, 'global');
  const file = path.join(storage, 'branch-name-history.json');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const repository = fsPath => ({ rootUri: { fsPath } });
  const draw = (repo, names = pool) => reserveBranchName(repository(repo), names, () => 0, storage);
  try {
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    git(root, 'init', '-b', 'main', a);
    git(root, 'init', '-b', 'main', b);
    const home = path.join(root, 'home');
    assert.equal(historyDirectory('darwin', home),
      path.join(home, 'Library', 'Application Support', 'Sweetiebot'));
    for (const platform of ['linux', 'win32']) {
      assert.equal(historyDirectory(platform, home), path.join(home, '.config', 'sweetiebot'));
    }
    const originalHome = os.homedir;
    os.homedir = () => home;
    try {
      const oldDirectory = path.join(home, '.config', 'sweetiebot');
      fs.mkdirSync(oldDirectory, { recursive: true });
      const previous = path.join(oldDirectory, 'sweetiebot-branch-name-history.json');
      fs.writeFileSync(previous, JSON.stringify({ version: 2, selected: ['alpha'], migrated: ['old-key'] }));
      assert.equal(await reserveBranchName(repository(a), pool, () => 0), 'beta');
      const destination = path.join(historyDirectory(), 'branch-name-history.json');
      const migrated = JSON.parse(fs.readFileSync(destination, 'utf8'));
      assert.deepEqual(migrated.selected, ['alpha', 'beta']);
      assert(migrated.migrated.includes('old-key'));
      assert(fs.statSync(destination + '.lock').isFile());
      assert.equal(await reserveBranchName(repository(b), pool, () => 0), 'gamma');
      assert.equal(await reserveBranchName(repository(a), pool, () => 0), 'alpha');
      assert.deepEqual(JSON.parse(fs.readFileSync(destination, 'utf8')).selected, ['alpha']);
      assert.deepEqual(JSON.parse(fs.readFileSync(previous, 'utf8')).selected, ['alpha'],
        'Migration must leave the old history unchanged');
    } finally {
      os.homedir = originalHome;
    }
    const legacy = path.join(a, '.git', 'sweetiebot-branch-name-history.json');
    fs.writeFileSync(legacy, JSON.stringify({ version: 1, selected: ['alpha'] }));
    assert.equal(await draw(a), 'beta', 'Migrate existing local history');
    assert.equal(await draw(b), 'gamma', 'Independent repositories share the same cycle');
    assert.equal(await draw(a), 'alpha', 'Restart only after all available names are drawn');
    assert.equal(await draw(b), 'beta');
    assert.equal(await draw(a), 'gamma', 'Do not reimport the old history on subsequent draws');
    assert.deepEqual(JSON.parse(fs.readFileSync(legacy, 'utf8')).selected, ['alpha']);
    assert.equal(git(a, 'status', '--porcelain'), '', 'History is never tracked');

    fs.writeFileSync(path.join(a, 'base.txt'), 'base\n');
    git(a, 'add', '.');
    git(a, '-c', 'user.name=Sweetiebot Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initial');
    const linked = path.join(root, 'linked');
    git(a, 'worktree', 'add', '-b', 'linked', linked);
    assert.equal(await draw(linked), 'alpha', 'Linked worktrees use the same global allocator');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).migrated.length, 2,
      'A linked worktree must not import the original repository again');

    // Launch independent extension-host-like processes using the same history.
    const names = Array.from({ length: 12 }, (_, i) => 'pony-' + i);
    const modulePath = require.resolve('../../extension/branches/name-selection');
    const script = 'const [mod, repo, storage, names] = process.argv.slice(1); ' +
      'require(mod).reserveBranchName({rootUri:{fsPath:repo}}, JSON.parse(names), () => 0, storage)' +
      '.then(console.log).catch(error => { console.error(error); process.exitCode = 1; });';
    const execute = promisify(execFile);
    const draws = await Promise.all(names.map((_, i) => execute(process.execPath,
      ['-e', script, modulePath, i % 2 ? a : b, storage, JSON.stringify(names)])));
    assert.equal(new Set(draws.map(result => result.stdout.trim())).size, names.length,
      'Concurrent processes must receive distinct reservations');
    const history = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(names.every(name => history.selected.includes(name)), 'No concurrent updates may be lost');

    // At a cycle boundary, refs must be read after the first creation finishes.
    // Both windows would otherwise see an empty single-name pool and draw it.
    const singleton = 'cycle-race';
    const raceScript = [
      'const [mod, repo, storage, name] = process.argv.slice(1);',
      'const { execFileSync } = require("node:child_process");',
      'const git = (...args) => execFileSync("git", args, {cwd:repo, encoding:"utf8"}).trim();',
      'const { withReservedBranchName } = require(mod);',
      'withReservedBranchName({rootUri:{fsPath:repo}},',
      '  () => git("branch", "--list", name) ? [] : [name], () => 0,',
      '  async branch => {',
      '    await new Promise(resolve => setTimeout(resolve, 200));',
      '    git("branch", branch); return branch;',
      '  }, storage).then(console.log).catch(error => {',
      '    console.error(error.message); process.exitCode = 1;',
      '  });'
    ].join('\n');
    const contenders = await Promise.allSettled([0, 1].map(() => execute(process.execPath,
      ['-e', raceScript, modulePath, a, storage, singleton])));
    assert.equal(contenders.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(contenders.find(result => result.status === 'rejected').reason.stderr, /already in use/);
    assert.equal(git(a, 'branch', '--list', singleton).trim(), singleton);

    // A crashed extension host must release its OS lock without deleting any file.
    const crashScript = [
      'const [mod, repo, storage] = process.argv.slice(1);',
      'require(mod).withReservedBranchName({rootUri:{fsPath:repo}}, () => ["crash-name"],',
      '  () => 0, async () => { console.log("holding"); await new Promise(() => {}); }, storage);'
    ].join('\n');
    const host = spawn(process.execPath, ['-e', crashScript, modulePath, a, storage]);
    const exited = new Promise(resolve => host.once('close', resolve));
    try {
      await new Promise((resolve, reject) => {
        host.once('error', reject);
        host.once('close', () => reject(new Error('Lock holder exited prematurely')));
        host.stdout.once('data', chunk => {
          if (String(chunk).includes('holding')) resolve();
          else reject(new Error('Unexpected lock-holder output'));
        });
      });
      host.kill('SIGKILL');
      await exited;
      const next = await execute(process.execPath,
        ['-e', script, modulePath, b, storage, JSON.stringify(['after-crash'])], { timeout: 10000 });
      assert.equal(next.stdout.trim(), 'after-crash', 'A dead window must not strand the allocator');
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill();
      await exited;
    }

    fs.writeFileSync(file, 'not JSON');
    await assert.rejects(draw(a), /Invalid pony branch history/);
    fs.writeFileSync(file, JSON.stringify(history));
    await assert.rejects(withReservedBranchName(repository(a), () => ['failed-name'], () => 0,
      async () => { throw new Error('creation failed'); }, storage), /creation failed/);
    assert.equal(await draw(b, ['after-failure']), 'after-failure', 'Release the lock on any failure');
    assert(fs.statSync(file + '.lock').isFile(), 'The shared lock inode must not be removed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('Global pony branch name selection checks passed.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
