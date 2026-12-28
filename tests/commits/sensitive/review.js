'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { groupRows, reportHtml, registerSensitiveReview } = require('../../../extension/commits/sensitive-review');
const { createReviewAccess, guardRemotePublication, inspectGitPublicationPlan, protectedGitPush, registerNativePushProtection, withInspectablePublicationPlan } = require('../../../extension/commits/push-protection');

const commit = '1'.repeat(40);
const row = {
  rule: 'drivers-license', category: 'pii', confidence: 'medium', origin: 'contextual',
  location: { source: 2, line: 5, page: 3, encoding: 'embedded-vision' },
  target: { commit, oid: '2'.repeat(40), pathId: '3'.repeat(64), kind: 'blob',
    path: 'untrusted-fixture-photo.jpg', value: 'redacted-fixture-value' }
};

const groups = groupRows([row]);
assert.equal(groups.get(commit).get(row.target.pathId).categories.get('Personal information').get('Local vision model')[0].index, 0);
const secondSignal = { ...row, origin: 'gitleaks', location: { ...row.location, source: 3 } };
assert.equal(groupRows([row, secondSignal]).get(commit).size, 1);
const html = reportHtml({ findings: [row], issues: [], enforcement: 'review' }, '', true);
assert.match(html, /Commit 111111111111/);
assert.match(html, /1 commit · 1 affected object · 1 finding/);
assert.match(html, /<details class="commit" open>/);
assert.match(html, /<details class="file" open>/);
assert.match(html, /<span class="metadata">Local vision model · Page or image 3/);
assert.doesNotMatch(html, /class="finding-source"/);
assert.doesNotMatch(html, /<h4>|max-width: 860px/);
const textFinding = { ...secondSignal, rule: 'credential-assignment', category: 'secret', origin: 'deterministic',
  location: { source: 3, line: 12, column: 8, encoding: 'plain', text: 'synthetic-sensitive-source-text' } };
const prefix = '\t label: ';
const value = '</script><img src=x onerror="test()"> & \'fixture\'';
const suffix = '  '.repeat(2000) + 'complete line ending';
const previews = {
  findings: [
    { path: 'fixture/<photo>.jpg', reason: 'media' },
    { path: 'fixture/<photo>.jpg', line: 12, lineId: 0, span: [prefix.length, prefix.length + value.length] }
  ],
  lines: [prefix + value + suffix]
};
const multiple = reportHtml({ findings: [row, textFinding], issues: [] }, '', false, previews);
assert.match(multiple, /1 commit · 1 affected object · 2 findings/);
assert.equal([...multiple.matchAll(/<li class="finding-card">/g)].length, 2);
assert.match(multiple, /<span class="metadata">Deterministic rules · Line 12 · Column 8 · medium confidence<\/span>/);
assert.match(multiple, /<summary>fixture\/&lt;photo&gt;\.jpg<\/summary>/);
assert.match(multiple, /This finding comes from extracted media/);
assert.equal(/<pre class="finding-source"[^>]*><code>(.*?)<\/code><\/pre>/s.exec(multiple)[1],
  prefix + '<mark>&lt;/script&gt;&lt;img src=x onerror=&quot;test()&quot;&gt; &amp; &#39;fixture&#39;</mark>' + suffix);
assert.match(multiple, /overflow-x: auto; white-space: pre; user-select: text/);
assert.match(multiple, /data-action="toggle-source">Redact source text/);
assert.doesNotMatch(multiple, /<img|\[Source text redacted\]/);
assert.equal([...multiple.matchAll(/<\/script>/g)].length, 1);
const lineOnly = reportHtml({ findings: [{ ...textFinding, origin: 'gitleaks' }], issues: [] }, '', false, {
  findings: [{ lineId: 0 }], lines: ['  entire legacy source line  ']
});
assert.match(lineOnly, /Exact match location unavailable/);
assert.match(lineOnly, /<code>  entire legacy source line  <\/code>/);
assert.match(multiple, /data-action="open" data-index="1"/);
assert.doesNotMatch(multiple, /untrusted-fixture-photo|redacted-fixture-value|synthetic-sensitive-source-text/);
const redacted = reportHtml({ findings: [row, textFinding], issues: [] }, '', false, previews, true);
assert.match(redacted, /data-action="toggle-source">Reveal source text/);
assert.doesNotMatch(redacted, /complete line ending|&lt;photo&gt;|<code>/);
for (const [reason, message] of [
  ['snapshot', 'Source text could not be read'],
  ['line', 'The reported line could not be found'],
  ['binary', 'This binary finding has no source line'],
  ['metadata', 'This finding comes from embedded metadata'],
  ['path', 'This finding applies to the file path or file size']
]) {
  const unavailable = reportHtml({ findings: [textFinding], issues: [] }, '', false, {
    findings: [{ reason }], lines: []
  });
  assert.ok(unavailable.includes(message));
  assert.doesNotMatch(unavailable, /<code>/);
}
assert.match(html, /<header class="review-header">[\s\S]*?<div class="toolbar">[\s\S]*?Authorize this push once[\s\S]*?<\/header>/);
assert.match(html, /Authorize this push once/);
assert.match(html, /Authorization applies to one push with the same destination, outgoing objects, and findings/);
assert.match(html, /Open working file/);
assert.doesNotMatch(html, /untrusted-fixture-photo|redacted-fixture-value|<img/i);
assert.doesNotMatch(reportHtml({ findings: [row], issues: ['unsupported-binary'], enforcement: 'review' }, '', true), /Authorize this push once/);
const filePolicy = reportHtml({ enforcement: 'block', issues: [], findings: [{
  ...row, rule: 'maximum-file-path-length', category: 'file-policy', origin: 'file-policy',
  actualBytes: 278, limitBytes: 260
}] }, '', true);
assert.match(filePolicy, /File restrictions/);
assert.match(filePolicy, /Path exceeds length limit/);
assert.match(filePolicy, /278 bytes · Limit 260/);
assert.doesNotMatch(filePolicy, /Authorize this push once|untrusted-fixture-photo|class="finding-source"/);
assert.throws(() => guardRemotePublication('repos/owner/repo/pulls/1/merge-async', 'PUT'),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
assert.throws(() => guardRemotePublication('graphql', 'POST', { query: 'mutation { mergePullRequest }' }),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
assert.doesNotThrow(() => guardRemotePublication('repos/owner/repo/issues/1/comments', 'POST'));
assert.doesNotThrow(() => guardRemotePublication('repos/owner/repo/git/refs/heads/foo', 'DELETE'));
assert.throws(() => guardRemotePublication('repos/owner/repo/contents/fixture.txt', 'DELETE'),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });

async function checkPanelLifecycle() {
  const repository = { fsPath: '/fixture/repo' };
  const linked = { fsPath: '/fixture/linked-worktree' };
  const record = attempt => ({ id: 'a'.repeat(64), presentation: { attempt }, findings: [row], issues: [], enforcement: 'review' });
  const original = record('1'.repeat(32));
  const live = new Map([[repository.fsPath, original], [linked.fsPath, original]]);
  const leases = new Set(), offered = new Set();
  let authorizations = 0;
  const access = {
    read: async root => live.get(root),
    hold: async (root, id, attempt, automatic) => {
      const key = JSON.stringify([root, attempt]);
      const current = live.get(root);
      if (current?.id !== id || current.presentation.attempt !== attempt ||
          leases.has(key) || (automatic && offered.has(key))) return null;
      leases.add(key);
      offered.add(key);
      return () => leases.delete(key);
    },
    previews: async () => null,
    authorize: async () => { authorizations++; }
  };
  const makeHost = () => {
    const panels = [];
    const context = { subscriptions: [] };
    const show = registerSensitiveReview({
      ViewColumn: { Active: 1 },
      EventEmitter: class {},
      workspace: { registerFileSystemProvider: () => undefined },
      window: {
        createWebviewPanel(_kind, _title, options) {
          const panel = { options, closed: false, reveals: 0, reveal() { this.reveals++; },
            onDidDispose(listener) { this.close = listener; },
            dispose() { if (!this.closed) { this.closed = true; this.close(); } },
            webview: { onDidReceiveMessage(listener) { panel.receive = listener; } } };
          panels.push(panel);
          return panel;
        }
      }
    }, context, access);
    return { show, panels, unload: () => context.subscriptions.forEach(item => item?.dispose?.()) };
  };
  const first = makeHost(), second = makeHost();
  const auto = { automatic: true };
  assert.deepEqual(await Promise.all([first.show(repository, original, undefined, auto),
    second.show(repository, original, undefined, auto)]), [true, false]);
  assert.equal(first.panels[0].options.preserveFocus, true);
  await first.show(repository, original, undefined, auto);
  assert.equal(first.panels[0].reveals, 0, 'automatic observation never focuses an open review');
  first.panels[0].dispose();
  assert.equal(await second.show(repository, original, undefined, auto), false);
  assert.equal(await second.show(repository), true, 'explicit opening bypasses the presentation marker');
  assert.equal(second.panels[0].options.preserveFocus, false);
  assert.equal(await second.show(linked, original, undefined, auto), true, 'linked worktrees own separate panels');
  for (const panel of second.panels) panel.dispose(); // VS Code delivers the same disposal events for Close All Editors.
  second.unload();
  const reloaded = makeHost();
  assert.equal(await reloaded.show(repository, original, undefined, auto), false);
  assert.equal(await reloaded.show(linked, original, undefined, auto), false);
  const revisit = { ...auto, revisit: true };
  assert.equal(await reloaded.show(repository, original, undefined, revisit), true,
    'entering a checkout can reacquire its persisted presentation lease');
  assert.equal(reloaded.panels.at(-1).options.preserveFocus, true);
  assert.equal(await first.show(repository, original, undefined, revisit), false,
    'a second host cannot open the same review while its lease is held');
  reloaded.panels.at(-1).dispose();
  assert.equal(await reloaded.show(repository, original, undefined, auto), false,
    'revisiting does not reset the durable one-time automatic marker');
  assert.equal(authorizations, 0, 'presentation does not authorize publication');

  const next = record('2'.repeat(32));
  live.set(repository.fsPath, next);
  const decisions = [];
  assert.equal(await reloaded.show(repository, next, decision => decisions.push(decision), auto), true);
  live.delete(repository.fsPath); // The branch or publication snapshot changed.
  reloaded.show.reconcile(repository.fsPath);
  await new Promise(setImmediate);
  assert.equal(reloaded.panels.at(-1).closed, true);
  await reloaded.panels.at(-1).receive({ action: 'authorize' });
  assert.deepEqual(decisions, [false]);
  assert.equal(authorizations, 0);
  assert.equal(await reloaded.show(repository, next, undefined, auto), false);

  live.set(repository.fsPath, next);
  const cancel = async () => { live.delete(repository.fsPath); };
  await reloaded.show(repository, next, undefined, { cancel });
  await reloaded.panels.at(-1).receive({ action: 'cancel' });
  assert.equal(reloaded.panels.at(-1).closed, true);
  assert.equal(await first.show(repository), false);
  await reloaded.show(linked);
  reloaded.show.invalidate(linked.fsPath); // Repository removed from the window.
  assert.equal(reloaded.panels.at(-1).closed, true);
  assert.equal(authorizations, 0);
  first.unload();
  reloaded.unload();
}

(async () => {
  await checkPanelLifecycle();
  const brokenAccess = createReviewAccess(async (_file, args) => {
    assert.equal(args[1], '--review-previews');
    throw Object.assign(new Error('child process failed'), { stdout: previews.lines[0] });
  });
  assert.equal(await brokenAccess.previews('/disposable/fixture', '4'.repeat(64)), null);
  const inspected = [];
  const headSha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const body = { sha: headSha, merge_method: 'squash',
    commit_title: '🐛 Inspected merge', commit_message: 'Synthetic fixture only' };
  const options = {
    root: '/tmp/sweetiebot-publication-plan-test',
    url: 'https://github.com/owner/repo.git',
    localSha: 'c'.repeat(40), remoteSha: baseSha, baseSha,
    treeSha: 'd'.repeat(40), headSha,
    localRef: 'refs/sweetiebot/merge-plan/pr-12/' + headSha,
    remoteRef: 'refs/heads/main',
    endpoint: 'repos/owner/repo/pulls/12/merge', method: 'PUT', body
  };
  const fakeRun = async (file, args, runOptions) => {
    inspected.push({ file, args, runOptions });
    return { stdout: '', stderr: '' };
  };
  const plan = await inspectGitPublicationPlan(fakeRun, options);
  assert.equal(inspected[0].args[1], '--inspect-plan');
  assert.equal(inspected[0].args.at(-3), options.localRef);
  await withInspectablePublicationPlan(plan, async () => {
    guardRemotePublication(options.endpoint, options.method, body);
  });
  assert.throws(() => guardRemotePublication(options.endpoint, options.method, body),
    { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });

  const mismatchedPlan = await inspectGitPublicationPlan(fakeRun, options);
  await assert.rejects(withInspectablePublicationPlan(mismatchedPlan, async () => {
    guardRemotePublication(options.endpoint, options.method, { ...body, commit_message: 'different body' });
  }), { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });

  const unusedPlan = await inspectGitPublicationPlan(fakeRun, options);
  await assert.rejects(withInspectablePublicationPlan(unusedPlan, async () => {}),
    /did not match the GitHub merge request/);

  const record = { id: '4'.repeat(64), findings: [row], issues: [], enforcement: 'review',
    presentation: { attempt: '6'.repeat(32) } };
  const actions = [];
  let receive, dispose, provider, choice, shown;
  const snapshotTabs = [];
  const closedTabs = [];
  let confirmationCount = 0;
  const panel = { reveal() {}, dispose() { dispose(); }, onDidDispose: listener => { dispose = listener; },
    webview: { onDidReceiveMessage: listener => { receive = listener; } } };
  const vscode = {
    Uri: { from: properties => properties, file: fsPath => ({ fsPath }) },
    ViewColumn: { Active: 1, Beside: -2 },
    Range: class { constructor(...positions) { this.positions = positions; } },
    EventEmitter: class {},
    FileSystemError: { FileNotFound() { return new Error('missing'); } },
    workspace: { registerFileSystemProvider: (scheme, fs) => { provider = fs; } },
    window: { createWebviewPanel: () => { shown?.(); return panel; },
      tabGroups: { all: [{ tabs: snapshotTabs }],
        close: async (tabs, preserveFocus) => { assert.equal(preserveFocus, true); closedTabs.push(...tabs); } },
      showWarningMessage: async (_, options, label) => {
        confirmationCount++;
        assert.equal(options.modal, true);
        assert.equal(label, 'Publish anyway');
        return choice;
      } },
    commands: { registerCommand() {},
      executeCommand: async (command, uri, options) => { actions.push([command, uri, options]); } }
  };
  const show = registerSensitiveReview(vscode, { subscriptions: [] }, {
    read: async () => record,
    hold: async () => () => {},
    previews: async () => ({ findings: [previews.findings[0]], lines: [] }),
    authorize: async (root, id) => { actions.push(['authorized', root, id]); },
    rescan: async () => { actions.push(['rescanned']); return record; },
    navigate: async () => ({ ...row.target, path: 'synthetic-id.jpg' }),
    size: async () => 1,
    content: async () => { actions.push(['read']); return Buffer.from([1]); }
  });
  const fixtureRoot = { fsPath: '/disposable/fixture' };
  await show(fixtureRoot);
  assert.match(panel.webview.html, /&lt;photo&gt;/);
  await receive({ action: 'toggle-source' });
  assert.doesNotMatch(panel.webview.html, /&lt;photo&gt;/);
  await receive({ action: 'authorize' });
  assert.deepEqual(actions, [], 'A standalone report cannot grant authorization without an operation to retry');
  assert.doesNotMatch(panel.webview.html, /Authorize this push once/);
  await receive({ action: 'rescan' });
  assert.deepEqual(actions.pop(), ['rescanned']);
  assert.match(panel.webview.html, /Reveal source text/);
  await receive({ action: 'toggle-source' });
  assert.match(panel.webview.html, /&lt;photo&gt;/);
  await receive({ action: 'open', index: 0 });
  const [command, uri, openOptions] = actions.pop();
  assert.equal(command, 'vscode.open');
  assert.deepEqual(openOptions, {
    viewColumn: vscode.ViewColumn.Beside, preview: false, preserveFocus: false,
    selection: new vscode.Range(4, 0, 4, 0)
  });
  assert.match(panel.webview.html, /Publication security review/);
  assert.equal(uri.scheme, 'sweetiebot-review-content');
  assert.doesNotMatch(uri.path, /synthetic-id/);
  assert.deepEqual(actions, []);
  assert.deepEqual(await provider.readFile(uri), Buffer.from([1]));
  assert.deepEqual(actions.pop(), ['read']);
  await receive({ action: 'open', index: 0 });
  const [, secondUri] = actions.pop();
  assert.notEqual(secondUri.path, uri.path);
  const workingTab = { input: { uri: { scheme: 'file', path: '/disposable/fixture/working.txt' } } };
  snapshotTabs.push({ input: { uri } }, { input: { uri: secondUri } }, workingTab);
  for (let cycle = 0; cycle < 2; cycle++) {
    show.reconcile(fixtureRoot.fsPath, record.id, record.presentation.attempt);
    assert.deepEqual(await provider.readFile(uri), Buffer.from([1]));
    assert.deepEqual(await provider.readFile(secondUri), Buffer.from([1]));
    assert.deepEqual(actions.splice(0), [['read'], ['read']]);
    assert.deepEqual(closedTabs, []);
  }
  const ended = [];
  show.invalidate(fixtureRoot.fsPath);
  await assert.rejects(provider.readFile(uri), /missing/);
  await assert.rejects(provider.readFile(secondUri), /missing/);
  assert.deepEqual(closedTabs, snapshotTabs.slice(0, 2));
  snapshotTabs.length = 0;
  await show(fixtureRoot, record, approved => ended.push(approved));
  const newRecord = { ...record, presentation: { attempt: '7'.repeat(32) } };
  await show(fixtureRoot, newRecord);
  assert.deepEqual(ended, [false], 'Replacing the review cancels the original pending operation');
  assert.doesNotMatch(panel.webview.html, /Authorize this push once/);
  dispose();
  let resume;
  const root = { fsPath: '/disposable/lindsey' };
  await show(root, record, (decision, id) => {
    assert.deepEqual(actions.pop(), ['authorized', root.fsPath, record.id]);
    resume = [decision, id];
  });
  await show(root, record, () => assert.fail('Reopening the same job must preserve its pending review'));
  await show(root);
  assert.match(panel.webview.html, /Authorize this push once/);
  await receive({ action: 'authorize' });
  assert.deepEqual(resume, [true, record.id]);
  assert.equal(confirmationCount, 0, 'The review button must authorize without another prompt');
  await receive({ action: 'authorize' });
  assert.deepEqual(actions, [], 'The review button can only authorize the pending push once');
  assert.deepEqual(resume, [true, record.id]);
  const blockedDecisions = [];
  await show({ fsPath: '/disposable/blocked' }, { ...record, enforcement: 'block' },
    decision => blockedDecisions.push(decision));
  await receive({ action: 'authorize' });
  assert.deepEqual(actions, []);
  assert.deepEqual(blockedDecisions, [], 'Blocking policy must never authorize a push');
  assert.doesNotMatch(panel.webview.html, /Authorize this push once/);
  dispose();
  assert.deepEqual(blockedDecisions, [false], 'Closing the review only cancels the pending operation');
  const size = { ...row, rule: 'maximum-file-size', category: 'file-policy', origin: 'file-policy',
    actualBytes: 12 * 1024 * 1024 + 1, limitBytes: 12 * 1024 * 1024 };
  const sizeRecord = { ...record, findings: [size] };
  for (const findings of [[size, row], [size, { ...size, rule: 'prohibited-directory' }]]) {
    assert.doesNotMatch(reportHtml({ ...sizeRecord, findings, enforcement: 'block' }, '', true), /Publish anyway/);
  }
  assert.doesNotMatch(reportHtml({ ...sizeRecord, issues: ['unsupported-binary'] }, '', true), /Publish anyway/);
  assert.doesNotMatch(reportHtml(sizeRecord), /Publish anyway/);
  const approvedSizes = [];
  const sizeRoot = { fsPath: '/disposable/size' };
  await show(sizeRoot, sizeRecord, (...decision) => approvedSizes.push(decision));
  assert.match(panel.webview.html, /File size policy review/);
  assert.match(panel.webview.html, /Publish anyway/);
  assert.doesNotMatch(panel.webview.html, /Authorize this push once|Open snapshot/);
  choice = undefined;
  await receive({ action: 'authorize' });
  assert.deepEqual(actions, []);
  assert.deepEqual(approvedSizes, []);
  dispose();
  assert.deepEqual(approvedSizes, [[false]]);
  await show(sizeRoot, sizeRecord, (...decision) => approvedSizes.push(decision));
  choice = 'Publish anyway';
  await receive({ action: 'authorize' });
  assert.deepEqual(actions.pop(), ['authorized', sizeRoot.fsPath, sizeRecord.id]);
  assert.deepEqual(approvedSizes, [[false], [true, sizeRecord.id]]);
  assert.equal(confirmationCount, 2);
  const pushArgs = ['push', 'origin', commit + ':refs/heads/topic'];
  const invocations = [];
  let matcherId = record.id;
  let authorized = false;
  let nativeAttempt;
  const nativeRecord = () => ({ ...record, presentation: { attempt: nativeAttempt } });
  const runPush = async (_file, args, options) => {
    if (args[1] === '--current-review') return { stdout: JSON.stringify(nativeRecord()) };
    if (args[1] === '--review-previews') return { stdout: JSON.stringify({ findings: [], lines: [] }) };
    if (args[1] === '--authorize-current') {
      assert.equal(args[3], record.id);
      assert.equal(args[4], nativeAttempt);
      authorized = true;
      return { stdout: JSON.stringify(nativeRecord()) };
    }
    assert.equal(args[1], '--push');
    assert.deepEqual(args.slice(3), pushArgs);
    const expected = options.env?.SWEETIEBOT_EXPECTED_PUSH_REVIEW;
    nativeAttempt = options.env.SWEETIEBOT_NATIVE_PUSH_ATTEMPT;
    invocations.push(expected);
    if (!expected) throw Object.assign(new Error('blocked'), {
      stderr: 'Sweetiebot sensitive content protection blocked publication: 1 finding.\nSweetiebot push review: ' + matcherId
    });
    assert.equal(expected, record.id);
    assert.equal(authorized, true);
    return { stdout: 'pushed' };
  };
  const launch = (_file, args) => {
    assert.equal(args[1], '--hold-review-panel');
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    queueMicrotask(() => child.stdout.write('claimed\r\n'));
    return child;
  };
  registerNativePushProtection(vscode, { subscriptions: [] }, runPush, launch);
  const opened = new Promise(resolve => { shown = resolve; });
  const pushing = protectedGitPush(runPush, pushArgs, { cwd: '/disposable/direct' });
  await opened;
  assert.deepEqual(invocations, [undefined]);
  choice = undefined;
  await receive({ action: 'authorize' });
  assert.equal(confirmationCount, 2, 'A protected push must retry without another prompt');
  assert.equal((await pushing).stdout, 'pushed');
  assert.deepEqual(invocations, [undefined, record.id]);

  matcherId = '5'.repeat(64);
  invocations.length = 0;
  await assert.rejects(protectedGitPush(runPush, pushArgs, { cwd: '/disposable/direct' }),
    { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
  assert.deepEqual(invocations, [undefined]);

  matcherId = record.id;
  invocations.length = 0;
  authorized = false;
  const controller = new AbortController();
  const waiting = new Promise(resolve => { shown = resolve; });
  const cancelled = protectedGitPush(runPush, pushArgs, { cwd: '/disposable/direct', signal: controller.signal });
  await waiting;
  controller.abort();
  await assert.rejects(cancelled, { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
  await receive({ action: 'authorize' });
  assert.equal(authorized, false);
  assert.deepEqual(invocations, [undefined]);

  console.log('Sensitive review source, actions, and publication safety checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
