'use strict';

const assert = require('node:assert/strict');
const { groupRows, reportHtml, registerSensitiveReview } = require('../../extension/commits/sensitive-review');
const { guardRemotePublication, inspectGitPublicationPlan, withInspectablePublicationPlan } = require('../../extension/commits/push-protection');

const commit = '1'.repeat(40);
const row = {
  rule: 'drivers-license', category: 'pii', confidence: 'medium', origin: 'contextual',
  location: { source: 2, line: 5, page: 3, encoding: 'embedded-vision' },
  target: { commit, oid: '2'.repeat(40), pathId: '3'.repeat(64), kind: 'blob',
    path: 'untrusted-fixture-photo.jpg', value: 'redacted-fixture-value' }
};

const groups = groupRows([row]);
assert.equal(groups.get(commit).get('File 2').get('Personal information').get('Local vision model')[0].index, 0);
const secondSignal = { ...row, origin: 'gitleaks', location: { ...row.location, source: 3 } };
assert.equal(groupRows([row, secondSignal]).get(commit).size, 1);
const html = reportHtml({ findings: [row], issues: [] });
assert.match(html, /Commit 111111111111/);
assert.match(html, /1 commit · 1 affected object · 1 finding/);
assert.match(html, /<details class="commit" open>/);
assert.match(html, /<details class="file" open>/);
assert.match(html, /<span class="metadata">Local vision model · Page or image 3 · Line 5/);
assert.doesNotMatch(html, /<h4>|max-width: 860px/);
const multiple = reportHtml({ findings: [row, secondSignal], issues: [] });
assert.match(multiple, /1 commit · 1 affected object · 2 findings/);
assert.match(multiple, /data-action="open" data-index="1"/);
assert.doesNotMatch(multiple, /untrusted-fixture-photo|redacted-fixture-value/);
assert.match(html, /Page or image 3 · Line 5/);
assert.match(html, /Authorize this push once/);
assert.match(html, /Open working file/);
assert.doesNotMatch(html, /untrusted-fixture-photo|redacted-fixture-value|<img/i);
assert.doesNotMatch(reportHtml({ findings: [row], issues: ['unsupported-binary'] }), /Authorize this push once/);
const filePolicy = reportHtml({ enforcement: 'block', issues: [], findings: [{
  ...row, rule: 'maximum-file-path-length', category: 'file-policy', origin: 'file-policy',
  actualBytes: 278, limitBytes: 260
}] });
assert.match(filePolicy, /File restrictions/);
assert.match(filePolicy, /Path exceeds length limit/);
assert.match(filePolicy, /278 bytes · Limit 260/);
assert.doesNotMatch(filePolicy, /Authorize this push once|untrusted-fixture-photo/);
assert.throws(() => guardRemotePublication('repos/owner/repo/pulls/1/merge-async', 'PUT'),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
assert.throws(() => guardRemotePublication('graphql', 'POST', { query: 'mutation { mergePullRequest }' }),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
assert.doesNotThrow(() => guardRemotePublication('repos/owner/repo/issues/1/comments', 'POST'));
assert.doesNotThrow(() => guardRemotePublication('repos/owner/repo/git/refs/heads/foo', 'DELETE'));
assert.throws(() => guardRemotePublication('repos/owner/repo/contents/fixture.txt', 'DELETE'),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });

(async () => {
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
  assert.equal(inspected[0].args.at(-2), options.localRef);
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

  const record = { id: '4'.repeat(64), findings: [row], issues: [] };
  const actions = [];
  let receive, dispose, provider;
  const panel = { reveal() {}, onDidDispose: listener => { dispose = listener; },
    webview: { onDidReceiveMessage: listener => { receive = listener; } } };
  const vscode = {
    Uri: { from: properties => properties },
    ViewColumn: { Active: 1 },
    Range: class {},
    EventEmitter: class {},
    FileSystemError: { FileNotFound() { return new Error('missing'); } },
    workspace: { registerFileSystemProvider: (scheme, fs) => { provider = fs; } },
    window: { createWebviewPanel: () => panel },
    commands: { registerCommand() {},
      executeCommand: async (command, uri) => { actions.push([command, uri]); } }
  };
  const show = registerSensitiveReview(vscode, { subscriptions: [] }, {
    read: async () => record,
    authorize: async (root, id) => { actions.push(['authorized', root, id]); },
    rescan: async () => { actions.push(['rescanned']); return record; },
    navigate: async () => ({ ...row.target, path: 'synthetic-id.jpg' }),
    size: async () => 1,
    content: async () => { actions.push(['read']); return Buffer.from([1]); }
  });
  await show({ fsPath: '/disposable/fixture' });
  await receive({ action: 'authorize' });
  assert.deepEqual(actions.pop(), ['authorized', '/disposable/fixture', record.id]);
  assert.match(panel.webview.html, /Retry the original push to use it/);
  await receive({ action: 'rescan' });
  assert.deepEqual(actions.pop(), ['rescanned']);
  await receive({ action: 'open', index: 0 });
  const [command, uri] = actions.pop();
  assert.equal(command, 'vscode.open');
  assert.equal(uri.scheme, 'sweetiebot-review-content');
  assert.doesNotMatch(uri.path, /synthetic-id/);
  assert.deepEqual(actions, []);
  assert.deepEqual(await provider.readFile(uri), Buffer.from([1]));
  assert.deepEqual(actions.pop(), ['read']);
  dispose();
  await assert.rejects(provider.readFile(uri), /missing/);
  let resume;
  await show({ fsPath: '/disposable/lindsey' }, record, (decision, id) => {
    assert.deepEqual(actions.pop(), ['authorized', '/disposable/lindsey', record.id]);
    resume = [decision, id];
  });
  await receive({ action: 'authorize' });
  assert.deepEqual(resume, [true, record.id]);
  assert.match(panel.webview.html, /recheck the original operation/);
  dispose();
  assert.deepEqual(resume, [true, record.id]);
  await show({ fsPath: '/disposable/blocked' }, { ...record, enforcement: 'block' });
  await receive({ action: 'authorize' });
  assert.deepEqual(actions, []);
  console.log('Sensitive review actions, redaction, and publication safety checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
