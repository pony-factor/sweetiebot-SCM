'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { commitGroup, snapshot, firstNonemptyGroup, compactAssignments, orderedEntries, shiftStage } = require('../../extension/commits/staging-groups');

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

const stackEntries = (...keys) => keys.map(key => ({ key, paths: [key] }));
const stages = (entries, assignments) => entries.map(entry => assignments.get(entry.key) || 1);

test('promoting the top file inserts a stage boundary and advances the suffix', () => {
  const entries = stackEntries('a', 'b', 'c', 'd');
  const initial = new Map();
  const second = shiftStage(entries, initial, ['a']);
  assert.deepEqual(stages(entries, second), [1, 2, 2, 2]);
  assert.equal(initial.size, 0);
  const third = shiftStage(entries, second, ['b']);
  assert.deepEqual(stages(entries, third), [1, 3, 2, 2]);
  assert.throws(() => shiftStage(entries, third, ['a']), /three-stage limit/);
  assert.deepEqual(stages(entries, third), [1, 3, 2, 2]);
});

test('lower files advance individually and empty intermediate stages collapse', () => {
  const entries = stackEntries('a', 'b', 'c', 'd');
  const initial = new Map([['b', 2], ['c', 2], ['d', 3]]);
  const one = shiftStage(entries, initial, ['b']);
  assert.deepEqual(stages(entries, one), [1, 3, 2, 3]);
  const collapsed = shiftStage(entries, one, ['c']);
  assert.deepEqual(stages(entries, collapsed), [1, 2, 2, 2]);
  assert.deepEqual(stages(entries, shiftStage(entries, collapsed, ['b'], -1)), [1, 1, 2, 2]);
});

test('committing or unstaging the first stage compacts the remaining assignments', () => {
  const entries = stackEntries('b', 'c', 'd');
  const saved = new Map([['old', 2], ['b', 2], ['c', 3], ['d', 3]]);
  const compacted = compactAssignments(entries, saved);
  assert.deepEqual(stages(entries, compacted), [1, 2, 2]);
  assert.equal(compacted.has('old'), false);
  assert.deepEqual([...compactAssignments([], saved)], []);
  assert.deepEqual(orderedEntries(entries, compacted).map(entry => entry.key), ['b', 'c', 'd']);
  assert.equal(firstNonemptyGroup(entries, compacted), 1);
});

test('multi-selection advances just the selected files and never partly crosses the ceiling', () => {
  const entries = stackEntries('a', 'b', 'c', 'd');
  const initial = new Map([['c', 2], ['d', 3]]);
  assert.throws(() => shiftStage(entries, initial, ['b', 'd']), /three-stage limit/);
  assert.deepEqual(stages(entries, initial), [1, 1, 2, 3]);
  const moved = shiftStage(entries, initial, ['b', 'c']);
  assert.deepEqual(stages(entries, moved), [1, 2, 3, 3]);
  assert.throws(() => shiftStage(entries, moved, ['a'], -1), /first stage/);
});

test('nested stage groups use folder-first numeric tree order for the stack anchor', () => {
  const entries = stackEntries('a.txt', 'z/file10.js', 'z/file2.js',
    'z/nested/a.js', 'a/file.js', 'z/a.txt');
  const expected = ['a/file.js', 'z/nested/a.js', 'z/a.txt',
    'z/file2.js', 'z/file10.js', 'a.txt'];
  assert.deepEqual(orderedEntries(entries, new Map()).map(entry => entry.key), expected);
  const next = shiftStage(entries, new Map(), ['a/file.js']);
  assert.deepEqual(orderedEntries(entries, next).map(entry => entry.key), expected);
  assert.equal(next.has('a/file.js'), false);
  assert.equal(next.size, entries.length - 1);
  assert.ok([...next.values()].every(stage => stage === 2));

  const rename = { key: 'old.txt\0z/nested/new.txt', paths: ['old.txt', 'z/nested/new.txt'] };
  const renamedEntries = [entries[0], rename];
  assert.equal(orderedEntries(renamedEntries, new Map())[0], rename);
});
