'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFile, execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { promisify } = require('node:util');
const { join } = require('node:path');
const { inspectIntegrationTree } = require('../../extension/merge/integration-preflight');

function fixture(t, format = 'sha1') {
  const cwd = mkdtempSync(join(tmpdir(), 'integration-tree-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const read = async (...args) => (await promisify(execFile)('git', args, { cwd, encoding: 'buffer' })).stdout;
  git('init', '-q', '--initial-branch=main', '--object-format=' + format);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  const path = 'first\tpart\nsecond.txt';
  function write(file, value) { writeFileSync(join(cwd, file), value); }
  function commit(message) {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }
  write(path, 'base\n');
  const base = commit('base');
  git('checkout', '-qb', 'topic');
  write(path, 'topic\n');
  const topic = commit('topic');
  git('checkout', '-q', 'main');
  write('separate.txt', 'incoming\n');
  const clean = commit('clean incoming');
  write(path, 'conflict\n');
  const conflict = commit('conflicting incoming');
  return { read, git, base, topic, clean, conflict, path };
}

for (const format of ['sha1', 'sha256']) {
  test('clean and conflicting adapters agree without modifying the checkout (' + format + ')', async t => {
    const f = fixture(t, format);
    const before = [f.git('rev-parse', 'HEAD'), f.git('write-tree'), f.git('show-ref')];
    const single = await inspectIntegrationTree(f.read, f.topic, f.clean);
    const pr = await inspectIntegrationTree(f.read, f.clean, f.topic, { namesOnly: true });
    assert.equal(single.conflicted, false);
    assert.deepEqual(single, pr);
    const localConflict = await inspectIntegrationTree(f.read, f.topic, f.conflict);
    const prConflict = await inspectIntegrationTree(f.read, f.conflict, f.topic, { namesOnly: true });
    assert.equal(localConflict.conflicted, true);
    assert.equal(prConflict.conflicted, true);
    assert.deepEqual(localConflict.paths, [f.path]);
    assert.deepEqual(prConflict.paths, [f.path]);
    assert.deepEqual(localConflict.stages.map(item => item.stage), [1, 2, 3]);
    assert.deepEqual(prConflict.stages, []);
    assert.deepEqual([f.git('rev-parse', 'HEAD'), f.git('write-tree'), f.git('show-ref')], before);
    assert.equal(f.git('status', '--porcelain'), '');
  });
}

test('distinguishes Git errors and malformed data from clean integration', async () => {
  const failure = Object.assign(new Error('unknown revision'), { code: 128 });
  await assert.rejects(inspectIntegrationTree(() => { throw failure; }, 'a', 'b'), error => error === failure);
  await assert.rejects(inspectIntegrationTree(() => Buffer.from([0xff]), 'a', 'b'), /Invalid Git/);
  await assert.rejects(inspectIntegrationTree(() => {
    throw Object.assign(new Error('conflict'), { code: 1, stdout: 'a'.repeat(40) + '\0partial' });
  }, 'a', 'b'), /Invalid Git/);
});
