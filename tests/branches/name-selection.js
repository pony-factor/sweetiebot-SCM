'use strict';

const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { chooseBranchName, reserveBranchName } = require('../../extension/branches/name-selection');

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
  const file = path.join(storage, 'sweetiebot-branch-name-history.json');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const repository = fsPath => ({ rootUri: { fsPath } });
  const draw = (repo, names = pool) => reserveBranchName(repository(repo), names, () => 0, storage);
  try {
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    git(root, 'init', '-b', 'main', a);
    git(root, 'init', '-b', 'main', b);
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

    fs.writeFileSync(file, 'not JSON');
    await assert.rejects(draw(a), /Invalid pony branch history/);
    assert(!fs.existsSync(file + '.lock'), 'Release the lock on failure');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('Global pony branch name selection checks passed.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
