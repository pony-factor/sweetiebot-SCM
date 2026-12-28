'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

async function run() {
  const commands = new Map(), preparations = [], jobs = [], events = [];
  let poll, configurationChanged;
  let pushEnabled = false, preferences = {};
  const globalState = new Map();
  const policyFiles = new Map();
  const policyFs = {
    mkdirSync() {},
    readFileSync(file) {
      if (!policyFiles.has(file)) throw Object.assign(new Error('Missing policy'), { code: 'ENOENT' });
      return policyFiles.get(file);
    },
    writeFileSync(file, value) { policyFiles.set(file, value); },
    renameSync(from, to) { policyFiles.set(to, policyFiles.get(from)); policyFiles.delete(from); },
    unlinkSync(file) { policyFiles.delete(file); }
  };
  const policyModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../../extension/commits/push-preference'), 'utf8'), {
    module: policyModule, require: name => name === 'node:fs' ? policyFs : require(name)
  });
  let status = {}, onRequestPush;
  let limitsAllowed = true, declineEnqueue = false;
  let staleEnqueueCount = 0, validatedTree = 'a'.repeat(40);
  const snapshotFor = tree => ({
    version: 1, tree, parent: '', files: [{ path: 'changed.txt', size: 12 }],
    diff: { totalBytes: 30, totalLines: 2, sections: [{ bytes: 30, lines: 2 }] },
    approvedWarnings: []
  });
  const notices = [], progress = [], completed = [], errors = [], warnings = [];
  const titleContexts = [];
  const errorActions = [], details = [];
  let nextChoice, nextWarningChoice;
  const mergedWarnings = [], dismissedJobs = [], pushReviews = [], reviewedRetries = [];
  const noticeTimers = [];
  let resumes = 0;
  const root = { scheme: 'file', fsPath: '/repo' };
  let statusCalls = 0;
  const repository = {
    rootUri: root,
    state: { HEAD: { name: 'topic' }, indexChanges: [], mergeChanges: [] },
    async status() { statusCalls++; },
  };
  const repositories = [repository];
  const gitEvents = new EventEmitter();
  const gitApi = { repositories, getRepository: () => repository,
    onDidOpenRepository(listener) { gitEvents.on('open', listener); return { dispose: () => gitEvents.off('open', listener) }; },
    onDidCloseRepository(listener) { gitEvents.on('close', listener); return { dispose: () => gitEvents.off('close', listener) }; }
  };
  const sandbox = vm.createContext({
    module: { exports: {} },
    setTimeout(callback, delay) {
      if (delay !== 1000) return setTimeout(callback, delay);
      const timer = { callback, cancelled: false };
      noticeTimers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (noticeTimers.includes(timer)) timer.cancelled = true;
      else clearTimeout(timer);
    },
    setInterval(callback) { poll = callback; return 1; }, clearInterval() {},
    require(name) {
      if (name === '../ui/python-runtime') return { resolvePythonExecutable: () => 'python', pythonLaunchError: e => e };
      if (name === '../branches/merged-branch') return {
        warnMergedBranch: async (_vscode, _repository, info) => {
          mergedWarnings.push(info);
          return 'follow-up';
        }
      };
      if (['node:path', 'node:crypto', 'node:os', 'node:util'].includes(name)) return require(name);
      if (name === 'node:fs') return policyFs;
      if (name === './push-preference') return policyModule.exports;      assert.equal(name, 'node:child_process');
      return { execFile(_exe, args, _options, callback) {
        if (args.includes('--retry-reviewed-push')) {
          reviewedRetries.push({ root: _options.cwd, jobId: args[2], reviewId: args[3] });
          callback(null, '');
        } else if (args.includes('--prepare-stage')) {
          events.push('normalize');
          callback(null, JSON.stringify({ stagedTree: validatedTree }));
        } else {
          if (args.includes('--pr-status')) {
            assert.equal(args.at(-1), repository.state.HEAD.name);
            if (status.branch && status.branch !== 'refs/heads/' + args.at(-1)) {
              callback(null, '{}');
              return;
            }
          } else {
            assert(args.includes('--status') || args.includes('--publication-review-status'));
          }
          callback(null, JSON.stringify(_options.cwd === root.fsPath ? status : {}));
        }
      }, spawn(_exe, args) {
        if (args.includes('--resume')) resumes++;
        if (args.includes('--dismiss-merged')) dismissedJobs.push(args.at(-1));
        const child = new EventEmitter();
        child.unref = () => {};
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new EventEmitter();
        child.stdin.end = input => {
          if (args.includes('--request-push')) {
            const request = JSON.parse(input);
            child.stdout.emit('data', JSON.stringify(onRequestPush?.(request) ?? { queued: !!status.id }));
            child.emit('close', 0);
            return;
          }
           assert(args.includes('--enqueue'));
          assert(repository.state.indexChanges.length, 'prepare before enqueueing');
          events.push('enqueue');
          if (staleEnqueueCount > 0) {
            staleEnqueueCount--;
            validatedTree = 'b'.repeat(40);
            child.stderr.emit('data',
              'Staged changes changed after the commit-size check. Review and retry.');
            child.emit('close', 1);
            return;
          }
          if (declineEnqueue) {
            const request = JSON.parse(input);
            child.stdout.emit('data', JSON.stringify({ queued: false,
              ...(request.deferDiffInspection ? { requireFullPreflight: true } : {}) }));
            child.emit('close', 0);
            return;
          }
          jobs.push(JSON.parse(input));
          child.stdout.emit('data', JSON.stringify({ queued: true, id: String(jobs.length) }));
          child.emit('close', 0);
        };
        return child;
      } };
    }
  });
  vm.runInContext(fs.readFileSync(require.resolve('../../../extension/commits/background'), 'utf8'), sandbox);
  const vscode = {
    Uri: { from: uri => uri, joinPath: (_uri, name) => ({ fsPath: '/extension/' + name }) },
    extensions: { getExtension: () => ({ async activate() { return { getAPI: () => gitApi }; } }) },
    workspace: {
      getConfiguration: () => ({
        get: (key, fallback) => key === 'repositoryPushPreferences' ? { '/repo': pushEnabled, ...preferences } : fallback,
        async update(key, value, target) {
          assert.equal(key, 'repositoryPushPreferences');
          assert.equal(target, true);
          preferences = value;
        }
      }),
      onDidChangeConfiguration(handler) { configurationChanged = handler; return { dispose() {} }; }
    },
    ProgressLocation: { Notification: 15 },
    window: {
      showInformationMessage(message) { notices.push(message); },
      async showWarningMessage(message) {
        warnings.push(message);
        const choice = nextWarningChoice; nextWarningChoice = undefined; return choice;
      },
      async showErrorMessage(message, ...actions) {
        errors.push(message); errorActions.push(actions);
        const choice = nextChoice; nextChoice = undefined; return choice;
      },
      createOutputChannel() {
        return { appendLine(text) { details.push(text); }, show() {}, dispose() {} };
      },
      async withProgress(options, task) {
        progress.push(options);
        await task();
        completed.push(options);
      }
    },
    commands: {
      registerCommand(id, handler) { commands.set(id, handler); return { dispose() {} }; },
      async executeCommand(id, uri, options) {
        if (id === 'setContext') {
          if (uri === 'sweetiebot.pushAfterCommit') return;
          assert.equal(uri, 'sweetiebot.pushPending');
          titleContexts.push(options);
          return;
        }
        assert.equal(uri, root);
        if (id === 'sweetiebot.prepareCodexCommit') {
          preparations.push(options); events.push('stage');
          repository.state.indexChanges = ['prepared'];
        } else {
          assert.equal(id, 'sweetiebot.checkCommitLimits');
          assert.equal(options.captureTree, true,
            'durable commits inspect and pin their exact final staged tree');
          events.push('limits');
          return {
            approved: limitsAllowed, stagedTree: validatedTree,
            validatedSnapshot: snapshotFor(validatedTree)
          };
        }
      }
    }
  };
  const context = {
    extensionUri: root, globalStorageUri: { fsPath: '/storage' },
    storageUri: { fsPath: '/workspace-storage/first' }, subscriptions: [],
    globalState: {
      get(key, fallback) { return globalState.has(key) ? globalState.get(key) : fallback; },
      async update(key, value) { globalState.set(key, value); }
    }
  };
  sandbox.module.exports.registerBackgroundCommit(vscode, context, async (uri, _record, retry, options) => {
    pushReviews.push({ uri, retry, reviewId: options?.expectedId, attempt: options?.attempt,
      automatic: options?.automatic, validate: options?.validate });
  });
  await new Promise(setImmediate);
  const freshRoot = { scheme: 'file', fsPath: '/fresh-checkout' };
  const preference = commands.get('sweetiebot.pushAfterCommit');
  assert.equal(await preference(freshRoot), false, 'a fresh installation starts with Push off');
  assert.equal(policyModule.exports.getDefaultPushAfterCommit(vscode), false,
    'the initial default is off before the first opt-in');
  assert.equal(await preference(root), false, 'an explicitly disabled checkout remains disabled');
  status = { ollamaWarning: 'Ollama is not installed. Install Ollama to generate commit titles.' };
  poll();
  await new Promise(setImmediate);
  poll();
  await new Promise(setImmediate);
  assert.deepEqual(warnings, [status.ollamaWarning], 'the same Ollama failure is shown once');
  const previousWarnings = warnings.slice();
  status = { ollamaWarning: 'The shared inference manager could not read the local model inventory. Repair Sweetiebot.' };
  poll();
  await new Promise(setImmediate);
  poll();
  await new Promise(setImmediate);
  assert.deepEqual(warnings, previousWarnings, 'model inventory failures do not display a popup');
  nextWarningChoice = 'View scan report';
  status = { sensitiveScans: [{
    id: 'scan-job', commit: '1'.repeat(40), filesScanned: 2,
    findings: [{ rule: 'github-token', confidence: 'high',
      location: { source: 1, line: 3, column: 12, encoding: 'base64' },
      value: 'synthetic-private-value' },
    { rule: 'identification-card', confidence: 'medium', origin: 'contextual',
      location: { source: 2, line: 1, column: 1, page: 2, encoding: 'embedded-vision' } }],
    issues: ['unsupported-binary']
  }] };
  poll();
  await new Promise(setImmediate);
  poll();
  await new Promise(setImmediate);
  assert.equal(warnings.filter(message => message.includes('sensitive-content finding')).length, 1);
  assert.match(details.join('\n'), /Changed file 1, line 3, column 12.*github-token/);
  assert.match(details.join('\n'), /Changed file 2, embedded image 2.*identification-card \(local model, medium confidence\)/);
  assert.match(details.join('\n'), /unsupported-binary/);
  assert.doesNotMatch(details.join('\n'), /synthetic-private-value/);
  details.length = 0;
  status = {};
  poll();
  await new Promise(setImmediate);
  const push = commands.get('sweetiebot.queuePush');
  assert.equal((await push(root)).queued, false);
  assert.deepEqual(notices, [], 'ordinary pushes do not create a waiting notice');
  status = { id: 'older', phase: 'generating' };
  assert.equal((await push(root)).queued, true);
  assert.equal(titleContexts.at(-1), true, 'title shows Pushing while a queued push waits for naming');
  assert.equal(notices.pop(), 'Commit message generation is in progress. Your changes will be pushed as soon as it completes.');
  status = {};
  const { blockedNotification } = sandbox.module.exports;
  const failedCommitNotice = blockedNotification('/repo', {
    hasLocalCommit: false, error: 'Commit signing failed.', branch: 'refs/heads/main'
  });
  assert.match(failedCommitNotice.message, /Commit paused/);
  assert.equal(failedCommitNotice.retryAction, 'Retry captured commit');
  assert.equal(failedCommitNotice.stopAction, 'Dismiss failed commit');
  assert.match(failedCommitNotice.detail, /original snapshot/);
  assert.match(failedCommitNotice.detail, /preserves your files and staging/);
  const commit = commands.get('sweetiebot.queueCommit');
  assert.equal((await push(root)).queued, false);
  assert.equal(mergedWarnings.length, 0, 'a direct push request does not consult GitHub on the UI thread');
  assert.deepEqual(events, [], 'no remote check happens before staging');
  const notQueued = await commit(root, { message: 'Manual', onlyIfPending: true });
  assert.equal(notQueued.queued, false);
  assert.deepEqual(events, [], 'checking an empty queue never stages or commits');
  status = { id: 'another-branch', branch: 'refs/heads/other', phase: 'generating' };
  assert.equal((await commit(root, { message: 'Direct', onlyIfPending: true })).queued, false);
  assert.deepEqual(events, [], 'another branch’s queue leaves the direct commit path available');
  status = {};

  // Once final staged content is known, rejection must stop *before* enqueue,
  // snapshotting or background Ollama title generation.
  limitsAllowed = false;
  repository.state.indexChanges = ['staged'];
  const denied = await commit(root, { message: 'Oversize' });
  assert.equal(denied.cancelled, true);
  assert.deepEqual(events, ['normalize', 'limits']);
  assert.equal(jobs.length, 0, 'a rejected size preflight cannot enter the worker');
  limitsAllowed = true;
  repository.state.indexChanges = [];

  const initialStatusCalls = statusCalls;
  await commit(root, { message: 'Test' });
  assert.deepEqual(events, ['normalize', 'limits', 'stage', 'normalize', 'limits', 'enqueue'],
    'normalize before measuring the staged tree');
  assert.equal(statusCalls - initialStatusCalls, 2,
    'queue refreshes once before preflight and once after the local commit');
  assert.equal(preparations[0].statusFresh, true,
    'preparation reuses the verified Git state');
  const policy = jobs[0].pushPolicy;
  assert.equal(JSON.parse(policyFiles.get(policy)).enabled, false);
  await preference(root, true);
  assert.equal(JSON.parse(policyFiles.get(policy)).enabled, true, 'enabling Push updates an already queued job');
  assert.equal(await preference(freshRoot), false, 'the first opt-in does not turn on an already initialized checkout');
  await preference(root, false);
  assert.equal(JSON.parse(policyFiles.get(policy)).enabled, false, 'disabling Push updates an already queued job');
  pushEnabled = true;
  configurationChanged({ affectsConfiguration: key => key === 'sweetiebot.repositoryPushPreferences' });
  assert.equal(JSON.parse(policyFiles.get(policy)).enabled, false, 'configuration changes do not override a window choice');
  pushEnabled = false;
  assert.equal(jobs[0].expectedTree, 'a'.repeat(40),
    'the approved staged tree must reach the Python commit worker');
  assert.deepEqual(jobs[0].validatedSnapshot, snapshotFor('a'.repeat(40)),
    'the durable worker must reuse inspected blob sizes, diff counts, and approved warnings');
  assert.equal(jobs[0].normalizedTree, 'a'.repeat(40),
    'the Python worker receives the normalized and inspected tree');
  await commit(root, { message: 'Staged selection' });
  assert.equal(preparations.length, 1, 'staged-only commits preserve unstaged changes');
  await commit(root, { message: 'Tracked selection', all: 'tracked' });
  assert.equal(preparations[1].all, 'tracked');

  const fastEvents = events.length;
  const fastStatus = statusCalls;
  await commit(root);
  assert.deepEqual(events.slice(fastEvents), ['enqueue'],
    'a placeholder does not normalize or render a diff in the extension host');
  assert.equal(jobs.at(-1).deferDiffInspection, true);
  assert.equal(jobs.at(-1).expectedTree, undefined);
  assert.equal(jobs.at(-1).validatedSnapshot, undefined);
  assert.equal(statusCalls - fastStatus, 2, 'one initial refresh and one detached repaint');

  declineEnqueue = true;
  const jobsBeforeDecline = jobs.length;
  const declined = await commit(root, { message: '' });
  assert.equal(declined.queued, false);
  assert.equal(declined.preflightApproved, true,
    'the queue can reuse an approved size check when the Python worker declines');
  assert.equal(declined.stagedTree, validatedTree,
    'the direct fallback must compare the approved tree before reusing its result');
  assert.equal(jobs.length, jobsBeforeDecline,
    'a declined background job leaves Git commitment to the direct path');
  declineEnqueue = false;
  assert.equal(notQueued.preflightApproved, undefined,
    'onlyIfPending exits before preflight and cannot claim approval');

  const beforeRetry = events.length;
  const beforeJobs = jobs.length;
  staleEnqueueCount = 1;
  await commit(root, { message: 'Retry after concurrent staging' });
  assert.deepEqual(events.slice(beforeRetry),
    ['normalize', 'limits', 'enqueue', 'normalize', 'limits', 'enqueue'],
    'reinspect the changed staged tree before queueing the final local commit');
  assert.equal(jobs.length, beforeJobs + 1,
    'a changed selection must create exactly one local background job');
  assert.equal(jobs.at(-1).expectedTree, 'b'.repeat(40),
    'the retried job must use the newly approved tree, not the stale hash');
  assert.equal(jobs.at(-1).validatedSnapshot.tree, 'b'.repeat(40),
    'a retried job must refresh its approved metadata along with the staged tree');
  assert.equal(jobs.at(-1).normalizedTree, 'b'.repeat(40),
    'retries normalize the new stage before inspecting it');

  status = { id: 'older', phase: 'generating', titleJobs: ['older'] };
  const manualMessage = '🧪 Manual subject\n\nCo-authored-by: Codex <noreply@openai.com>';
  await commit(root, { message: manualMessage, onlyIfPending: true });
  assert.equal(jobs.at(-1).message, manualMessage);
  assert.equal(jobs.at(-1).expectedBranch, 'topic');
  status = {};
  repository.state.mergeChanges = ['conflict'];
  const beforeConflict = jobs.length;
  await assert.rejects(commit(root), /Resolve conflicts/);
  assert.equal(jobs.length, beforeConflict, 'conflicts never stage or enqueue');
  repository.state.mergeChanges = [];
  await commit(root, { push: true });
  assert.equal(titleContexts.at(-1), true, 'Commit & Push sets the title before the next status poll');
  assert.equal(jobs.at(-1).pushPolicy, undefined, 'explicit pushes do not follow the checkbox');
  await commit(root);
  assert.equal(progress.length, 1, 'parallel title jobs share the original generation box');
  assert.equal(progress[0].title, 'Generating commit message asynchronously');
  assert.equal(completed.length, 0, 'enqueue acknowledgement does not close generation');
  assert.equal(noticeTimers.length, 1, 'parallel title jobs share one expiry timer');
  noticeTimers[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed.length, 1, 'notification closes after one second while generation continues');
  status = { id: '1', phase: 'pushing', titleJobs: ['5'], pushPending: true };
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed.length, 1, 'pending title jobs do not reopen the expired notification');
  assert.deepEqual(notices, [], 'entering the pushing phase is not a notification-worthy failure');
  assert.equal(progress.length, 1, 'polling must not show the same notification again');
  status = { id: '1', phase: 'pushing', titleJobs: [], pushPending: true };
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed.length, 1, 'title application closes progress without waiting for push');
  assert.equal(noticeTimers[0].cancelled, true, 'finished jobs clean up their expiry timer');
  assert.equal(titleContexts.at(-1), true, 'Pushing survives title generation finishing');
  status = {};
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(titleContexts.at(-1), false, 'empty queue clears Pushing');
  assert.deepEqual(notices, [],
    'ordinary background pushes, retries, and completion never show informational notifications');
  // A worker can keep retrying after VS Code exits. Reconnecting to its
  // already-running pushing phase must not reopen a misleading notification.
  status = { id: 'resumed-push', phase: 'pushing', titleJobs: [], pushPending: true };
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices, [], 'reattaching to a pending push stays silent');
  assert.equal(titleContexts.at(-1), true, 'pending push remains reflected in title context');
  status = {};
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(titleContexts.at(-1), false, 'title context clears when resumed push finishes');
  // A worker-reported merged PR prompts after the commit, once per job ID.
  status = { id: '0123456789abcdef', phase: 'blocked', branch: 'refs/heads/old',
    mergedBranch: { branch: 'old', number: 61, defaultBranch: 'main', remote: 'origin' },
    error: 'Branch "old" was merged in PR #61.', pushPending: false };
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mergedWarnings.length, 1);
  assert.deepEqual(dismissedJobs, ['0123456789abcdef']);
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mergedWarnings.length, 1, 'the same paused job prompts only once');
  status = {};
  poll();
  await new Promise(resolve => setImmediate(resolve));
  const beforeRecovery = resumes;
  status = { id: 'old', phase: 'blocked', recoverable: true, titleJobs: ['old'],
    error: 'The branch advanced; message finalization was paused.' };
  poll();
  await new Promise(resolve => setImmediate(resolve));
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resumes, beforeRecovery + 1, 'resume a verified queue once per recovery transition');
  assert.deepEqual(errors, [], 'expected queued descendants do not produce a paused error');
  status = { ...status, recoverable: false, titleJobs: [] };
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 1, 'a genuine branch mismatch remains visible');
  assert.equal(titleContexts.at(-1), false, 'blocked jobs do not leave Pushing behind');
  status = { id: 'rejected-push', phase: 'blocked', titleJobs: [], branch: 'refs/heads/hoofar',
    conflictPaths: ['Sources/RepoLauncher.swift', 'Repository Launcher.app/Contents/MacOS/RepositoryLauncher'],
    error: 'Push rejected: local and remote changes have merge conflicts.' };
  nextChoice = 'View conflicting files';
  poll();
  await new Promise(resolve => setImmediate(resolve));
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 2, 'a rejected push produces one actionable error');
  assert.equal(errors[1], 'Sweetiebot: Push blocked by merge conflicts in 2 files. Your local commit is preserved.');
  assert.deepEqual(errorActions[1], ['View conflicting files', 'Retry sync and push', 'Stop background push']);
  assert(details[0].includes('Repository: /repo\nBranch: hoofar'));
  assert(details[0].includes('  • Sources/RepoLauncher.swift'));
  assert(details[0].includes('  • Repository Launcher.app/Contents/MacOS/RepositoryLauncher'));
  const legacy = sandbox.module.exports.blockedNotification('/work/mobli', { error: status.error });
  assert.equal(legacy.message, 'Sweetiebot: Push blocked by merge conflicts. Your local commit is preserved.');
  assert.equal(progress.length, 2, 'a separate generation batch gets a new notification');
  assert.equal(completed.length, 2, 'jobs finishing early close their notification immediately');
  assert.equal(noticeTimers[1].cancelled, true, 'early completion cancels the one-second timer');

  status = { id: 'reviewed-job', phase: 'blocked', sensitivePushReview: 'b'.repeat(64),
    sensitivePushReviewJob: 'reviewed-job', hasLocalCommit: true, sensitivePushBlocked: true,
    sensitivePushReviewAttempt: 'a'.repeat(32), sensitivePushBlockedAttempt: 'a'.repeat(32) };
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pushReviews.length, 1);
  await commands.get('sweetiebot.reviewSensitivePush')(root);
  const review = pushReviews[1];
  assert.equal(review.uri, root);
  assert.equal(review.attempt, pushReviews[0].attempt);
  assert.equal(pushReviews[0].automatic, true);
  assert.equal(review.automatic, false);
  assert.equal(review.reviewId, status.sensitivePushReview);
  assert.equal(await review.validate(review.reviewId, review.attempt), true);
  await review.retry(false);
  assert.deepEqual(reviewedRetries, [], 'Closing the review does not start a push');
  await review.retry(true, review.reviewId);
  assert.deepEqual(reviewedRetries, [{ root: '/repo', jobId: 'reviewed-job', reviewId: review.reviewId }]);

  // Entering an active checkout can offer an exact persisted review once.
  const otherCommands = new Map();
  const otherVscode = { ...vscode, commands: { ...vscode.commands,
    registerCommand(id, handler) { otherCommands.set(id, handler); return { dispose() {} }; }
  } };
  const otherReviews = [];
  const invalidated = [];
  const otherShow = async (_uri, _record, retry, options) => otherReviews.push({ ...options, retry });
  otherShow.invalidate = root => invalidated.push(root);
  sandbox.module.exports.registerBackgroundCommit(otherVscode, {
    ...context, storageUri: { fsPath: '/workspace-storage/second' }, subscriptions: []
  }, otherShow);
  await new Promise(setImmediate);
  assert.equal(otherReviews.length, 1, 'entering a checkout restores its exact persisted review');
  assert.equal(otherReviews[0].revisit, true);
  await otherCommands.get('sweetiebot.reviewSensitivePush')({ rootUri: root });
  assert.equal(otherReviews[1].automatic, false);
  const secondPoll = poll;
  status = { ...status, sensitivePushReviewAttempt: 'c'.repeat(32), sensitivePushBlockedAttempt: 'c'.repeat(32) };
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(otherReviews[2].automatic, true, 'a genuinely new attempt is offered');
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(otherReviews.length, 3, 'polling does not repeat an attempt');
  assert.equal(await review.validate(review.reviewId, review.attempt), false, 'superseded attempts lose their callback');
  const temporarilyIrrelevant = { ...status, sensitivePushBlockedAttempt: 'd'.repeat(32) };
  status = { id: 'reviewed-job', phase: 'blocked', sensitivePushBlocked: true,
    sensitivePushBlockedAttempt: temporarilyIrrelevant.sensitivePushBlockedAttempt };
  secondPoll();
  await new Promise(setImmediate);
  status = { ...temporarilyIrrelevant, sensitivePushReviewAttempt: temporarilyIrrelevant.sensitivePushBlockedAttempt };
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(otherReviews.length, 3, 'an older blocked attempt becoming relevant cannot reopen itself');
  status = { ...status, branch: 'refs/heads/topic' };
  repository.state.HEAD.name = 'different-branch';
  secondPoll();
  await new Promise(setImmediate);
  assert.deepEqual(invalidated, ['/repo']);
  assert.equal(otherReviews.length, 3, 'a report belonging to a different branch never opens');
  repository.state.HEAD.name = 'topic';
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(otherReviews.length, 4, 'returning to the original branch offers the current review once');
  assert.equal(otherReviews[3].revisit, true);
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(otherReviews.length, 4, 'refreshes after branch entry never reopen a dismissed review');
  const peer = { rootUri: { scheme: 'file', fsPath: '/linked' }, state: { HEAD: { name: 'topic' } }, ui: { selected: true } };
  repositories.push(peer);
  gitEvents.emit('open', peer);
  await new Promise(setImmediate);
  repositories.splice(repositories.indexOf(repository), 1);
  gitEvents.emit('close', repository);
  assert.equal(invalidated.at(-1), '/repo', 'removing a repository invalidates its local panels');
  status = { sensitivePushReview: 'b'.repeat(64) }; // Legacy report without a current attempt.
  repositories.splice(0, 1, repository);
  gitEvents.emit('close', peer);
  gitEvents.emit('open', repository);
  await new Promise(setImmediate);
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(otherReviews.length, 4);

  status = { id: 'older-worker-job', phase: 'blocked', branch: 'refs/heads/topic',
    sensitivePushBlocked: true, sensitivePushBlockedAttempt: '9'.repeat(32),
    sensitivePushReview: 'b'.repeat(64), sensitivePushReviewAttempt: '8'.repeat(32),
    sensitivePushReviewBackground: false };
  repository.state.HEAD.name = 'native-review-branch';
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(otherReviews.length, 5, 'a current native report is not hidden by an unrelated blocked job');
  const nativeReview = otherReviews.at(-1);
  assert.equal(nativeReview.revisit, true);
  assert.equal(nativeReview.retry, undefined, 'native review does not retry the older queue job');
  assert.equal(nativeReview.cancel, undefined, 'native review does not cancel the older queue job');
  assert.equal(await nativeReview.validate(nativeReview.expectedId, nativeReview.attempt), true);
  repository.state.HEAD.name = 'topic';
  status = {};
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(await nativeReview.validate(nativeReview.expectedId, nativeReview.attempt), false);

  // A restarted window can receive a fresh block on its very first poll
  // when the user clicks Push before repository activation has finished.
  const restartCommands = new Map(), restartReviews = [];
  const restartVscode = { ...vscode, commands: { ...vscode.commands,
    registerCommand(id, handler) { restartCommands.set(id, handler); return { dispose() {} }; }
  } };
  const restartContext = { ...context, subscriptions: [] };
  const oldNoticeCount = notices.length;
  onRequestPush = ({ reviewRequest }) => {
    assert.match(reviewRequest, /^[0-9a-f]{32}$/);
    status = {
      id: 'reviewed-job', phase: 'blocked', sensitivePushBlocked: true,
      sensitivePushBlockedAttempt: 'e'.repeat(32), sensitivePushReviewAttempt: 'e'.repeat(32),
      sensitivePushReview: 'f'.repeat(64), sensitivePushReviewJob: 'reviewed-job',
      sensitivePushRequest: reviewRequest
    };
    return { queued: true, reviewRetry: true };
  };
  sandbox.module.exports.registerBackgroundCommit(restartVscode, restartContext,
    async (_uri, _record, _retry, options) => restartReviews.push(options));
  const restartPoll = poll;
  await restartCommands.get('sweetiebot.queuePush')(root);
  onRequestPush = undefined;
  await new Promise(setImmediate);
  assert.equal(restartReviews.length, 1, 'a new explicit Push is offered even on the first poll');
  assert.equal(restartReviews[0].attempt, status.sensitivePushBlockedAttempt);
  assert.equal(notices.length, oldNoticeCount, 'retrying a blocked publication does not claim to generate a title');
  restartPoll();
  secondPoll();
  await new Promise(setImmediate);
  assert.equal(restartReviews.length, 1, 'the new prompt is offered only once');
  assert.equal(otherReviews.length, 5, 'a peer window does not present another window’s explicit request');
  for (const subscription of restartContext.subscriptions) subscription.dispose();

  status = {};
  const firstPreference = commands.get('sweetiebot.pushAfterCommit');
  const secondPreference = otherCommands.get('sweetiebot.pushAfterCommit');
  await firstPreference(root, true);
  const otherRoot = { scheme: 'file', fsPath: '/other-repo' };
  assert.equal(await firstPreference(otherRoot), true, 'a new checkout inherits the sticky opt-in');
  await firstPreference(otherRoot, true);
  await secondPreference(root, false);
  assert.equal(await secondPreference({ scheme: 'file', fsPath: '/another-new-checkout' }), true,
    'disabling one window does not reset the default for new checkouts');
  const thirdVscode = { ...vscode };
  policyModule.exports.pushPolicyDirectory(thirdVscode, {
    ...context, storageUri: { fsPath: '/workspace-storage/third' },
    globalState: { get: () => false }
  });
  assert.equal(policyModule.exports.getPushAfterCommit(thirdVscode, root), true,
    'a new window of the same checkout defaults on despite a peer opting out and stale global state');
  assert.equal(await secondPreference(otherRoot), true, 'a new window inherits the remembered checkout choice');
  assert.equal(await firstPreference(otherRoot), true, 'changing another checkout does not change its choice');
  assert.equal(await firstPreference(root), true);
  assert.equal(await secondPreference(root), false);
  await commit(root, { message: 'In the first window' });
  const firstJob = jobs.at(-1);
  await otherCommands.get('sweetiebot.queueCommit')(root, { message: 'In the second window' });
  const secondJob = jobs.at(-1);
  assert.equal(firstJob.push, true);
  assert.equal(secondJob.push, false);
  assert.notEqual(firstJob.pushPolicy, secondJob.pushPolicy);
  assert.notEqual(firstJob.windowPushPolicy, secondJob.windowPushPolicy);
  await secondPreference(root, true);
  await firstPreference(root, false);
  assert.equal(JSON.parse(policyFiles.get(firstJob.windowPushPolicy)).enabled, false);
  assert.equal(JSON.parse(policyFiles.get(secondJob.windowPushPolicy)).enabled, true);
  sandbox.module.exports.registerBackgroundCommit(vscode, context);
  assert.equal(await commands.get('sweetiebot.pushAfterCommit')(root), false, 'window choice survives reload');
  assert.equal(await commands.get('sweetiebot.pushAfterCommit')(otherRoot), true, 'each checkout choice survives reload');
  assert.equal(preferences['/repo'], false);
  assert.equal(preferences['/other-repo'], true);
  assert.equal(globalState.get('sweetiebot.lastPushAfterCommit'), true, 'the first opt-in remains the default');
  const legacyVscode = { ...vscode, workspace: { getConfiguration: () => ({ get: () => ({ '/legacy': true }) }) } };
  const legacyContext = { ...context, globalStorageUri: { fsPath: '/legacy-storage' },
    globalState: { get: () => false } };
  policyModule.exports.pushPolicyDirectory(legacyVscode, legacyContext);
  legacyVscode.workspace.getConfiguration = () => ({ get: () => ({ '/legacy': false }) });
  assert.equal(policyModule.exports.getDefaultPushAfterCommit(legacyVscode), true,
    'legacy enabled preferences migrate to a permanent default even after the old setting becomes false');
  console.log('Background smart commit and notification lifecycle checks passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
