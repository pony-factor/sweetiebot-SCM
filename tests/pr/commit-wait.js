'use strict';
const assert = require('node:assert/strict');
const { pendingPRCommits } = require('../../extension/github/pr-commit-wait');

(async () => {
  const progress = [];
  const vscode = {
    Uri: { joinPath: () => ({ fsPath: '/extension/background-commit.py' }) },
    ProgressLocation: { Notification: 1, Window: 2 },
    window: { withProgress(options, task) { progress.push(options); return task(); } },
  };
  const root = { fsPath: '/repo' };
  const context = {};
  let current = {};
  let pauses = 0;
  const dependencies = { status: async () => current, pause: async () => {
    pauses++;
    current = pauses === 1 ? { id: 'job', phase: 'pushing', titleJobs: [] } : {};
  } };
  const pending = () => pendingPRCommits(vscode, context, root, 'topic', dependencies);
  assert.equal(await pending(), undefined);
  assert.equal(progress.length, 0);
  current = { id: 'job', phase: 'generating', titleJobs: ['job'] };
  const wait = await pending();
  assert.equal(pauses, 0, 'Discover pending work without delaying window creation');
  await wait();
  assert.equal(pauses, 2, 'Wait for publication as well as finalized local titles');
  assert.equal(progress[0].location, vscode.ProgressLocation.Window,
    'Background commit wait stays in the status bar and does not pause the integrated browser');
  current = { id: 'job', phase: 'pushing' };
  let reads = 0;
  dependencies.status = async () => {
    reads++;
    if (reads === 1) return current;
    if (reads === 2) return null;
    return {};
  };
  dependencies.pause = async () => {};
  dependencies.statusRetryPause = async () => {};
  const recoveredWait = await pending();
  await recoveredWait();
  assert.equal(reads, 3, 'A transient status failure does not stop an active PR wait');
  dependencies.status = async () => current;
  const awaitingReview = { id: 'job', phase: 'blocked', sensitivePushReviewJob: 'job' };
  current = awaitingReview;
  const afterReview = [awaitingReview, { id: 'job', phase: 'pushing' }, {}];
  dependencies.pause = async () => { current = afterReview.shift(); };
  await (await pending())();
  assert.equal(afterReview.length, 0, 'Wait through review and the authorized push');
  current = { ...awaitingReview, sensitivePushReviewJob: 'another-job', error: 'Push failed' };
  await assert.rejects((await pending())(), /Push failed/);
  current = { id: 'job', phase: 'blocked', error: 'Push failed' };
  await assert.rejects((await pending())(), /Push failed/);
  current = null;
  await assert.rejects(pending(), /Could not check/);
  current = { id: 'job', phase: 'generating' };
  dependencies.pause = async () => { current = null; };
  await assert.rejects((await pending())(), /Could not check/);
  console.log('PR commit naming, push, and failure wait checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
