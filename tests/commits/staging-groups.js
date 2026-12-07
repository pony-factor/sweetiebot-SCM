'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { commitGroup, snapshot, firstNonemptyGroup } = require('../../extension/commits/staging-groups');

async function fixture(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-stage-test-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const write = (name, contents) => fs.writeFile(path.join(root, name), contents);
  try {
    git('init', '-q');
    git('config', 'user.name', 'Sweetiebot test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.autocrlf', 'false');
    await write('first.txt', 'base first\n');
    await write('second.txt', 'base second\n');
    await write('old.txt', 'renamed contents\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    await run({ root, git, write });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('three groups preserve other staged blobs and later unstaged edits', () => fixture(async ({root, git, write}) => {
  await write('first.txt', 'staged first\n');
  await write('second.txt', 'staged second\n');
  await write('binary.bin', Buffer.from([0, 1, 255]));
  git('add', '.');
  await write('first.txt', 'unstaged first\n');
  const index = path.join(root, '.git', 'index');
  const before = await fs.readFile(index);
  const initial = await snapshot(root);
  await commitGroup(root, initial, ['first.txt'], 'first group');
  assert.deepEqual(await fs.readFile(index), before);
  assert.equal(git('show', 'HEAD:first.txt'), 'staged first');
  assert.equal(await fs.readFile(path.join(root, 'first.txt'), 'utf8'), 'unstaged first\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'binary.bin\nsecond.txt');
  await commitGroup(root, await snapshot(root), ['binary.bin'], 'second group');
  await commitGroup(root, await snapshot(root), ['second.txt'], 'third group');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(git('diff', '--name-only'), 'first.txt');
}));

test('renames stay together and stale snapshots or a locked index are rejected', () => fixture(async ({root, git, write}) => {
  git('mv', 'old.txt', 'new.txt');
  const original = await snapshot(root);
  assert.deepEqual(original.entries[0].paths, ['old.txt', 'new.txt']);
  await assert.rejects(commitGroup(root, original, ['old.txt'], 'partial'), /both sides/);
  await write('first.txt', 'changed\n');
  git('add', 'first.txt');
  await assert.rejects(commitGroup(root, original, ['old.txt', 'new.txt'], 'stale'), /changed/);
  const current = await snapshot(root);
  const lock = path.join(root, '.git', 'index.lock');
  await fs.writeFile(lock, 'external lock');
  await assert.rejects(commitGroup(root, current, ['old.txt', 'new.txt'], 'locked'), /busy/);
  assert.equal(await fs.readFile(lock, 'utf8'), 'external lock');
  await fs.unlink(lock);
  await commitGroup(root, current, ['old.txt', 'new.txt'], 'rename');
  assert.equal(git('diff', '--cached', '--name-only'), 'first.txt');
  assert.equal(git('show', 'HEAD:new.txt'), 'renamed contents');
}));

test('an in-progress merge cannot be committed as an ordinary group', () => fixture(async ({root, git, write}) => {
  await write('first.txt', 'changed\n');
  git('add', 'first.txt');
  await fs.writeFile(path.join(root, '.git', 'MERGE_HEAD'), git('rev-parse', 'HEAD') + '\n');
  await assert.rejects(commitGroup(root, await snapshot(root), ['first.txt'], 'merge'), /current Git operation/);
  assert.equal(git('diff', '--cached', '--name-only'), 'first.txt');
}));

test('shortcut chooses the first nonempty group in display order', () => {
  const entries = [{ key: 'third' }, { key: 'second' }, { key: 'first' }];
  const assignments = new Map([['third', 3], ['second', 2]]);
  assert.equal(firstNonemptyGroup(entries, assignments), 1);
  assert.equal(firstNonemptyGroup(entries.slice(0, 2), assignments), 2);
  assert.equal(firstNonemptyGroup(entries.slice(0, 1), assignments), 3);
  assert.equal(firstNonemptyGroup([], assignments), undefined);
});
