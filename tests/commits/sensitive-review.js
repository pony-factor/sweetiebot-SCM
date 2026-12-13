'use strict';

const assert = require('node:assert/strict');
const { groupRows, reportHtml, registerSensitiveReview } = require('../../extension/commits/sensitive-review');
const { guardRemotePublication } = require('../../extension/commits/push-protection');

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
  const record = { id: '4'.repeat(64), findings: [row], issues: [] };
  const actions = [];
  let receive, dispose, provider, choice;
  const panel = { reveal() {}, onDidDispose: listener => { dispose = listener; },
    webview: { onDidReceiveMessage: listener => { receive = listener; } } };
  const vscode = {
    Uri: { from: properties => properties },
    ViewColumn: { Active: 1 },
    Range: class {},
    EventEmitter: class {},
    FileSystemError: { FileNotFound() { return new Error('missing'); } },
    workspace: { registerFileSystemProvider: (scheme, fs) => { provider = fs; } },
    window: { createWebviewPanel: () => panel,
      showWarningMessage: async (_, options) => {
        assert.equal(options.modal, true);
        return choice;
      } },
    commands: { registerCommand() {},
      executeCommand: async (command, uri) => { actions.push([command, uri]); } }
  };
  const show = registerSensitiveReview(vscode, { subscriptions: [] }, {
    read: async () => record,
    authorize: async () => { actions.push(['authorized']); },
    rescan: async () => { actions.push(['rescanned']); return record; },
    navigate: async () => ({ ...row.target, path: 'synthetic-id.jpg' }),
    size: async () => 1,
    content: async () => { actions.push(['read']); return Buffer.from([1]); }
  });
  await show({ fsPath: '/disposable/fixture' });
  await receive({ action: 'authorize' });
  assert.deepEqual(actions, []);
  choice = 'Authorize exact push';
  await receive({ action: 'authorize' });
  assert.deepEqual(actions.pop(), ['authorized']);
  await receive({ action: 'rescan' });
  assert.deepEqual(actions.pop(), ['rescanned']);
  await receive({ action: 'open', index: 0 });
  const [command, uri] = actions.pop();
  assert.equal(command, 'vscode.open');
  assert.equal(uri.scheme, 'sweetiebot-review-content');
  assert.doesNotMatch(uri.path, /synthetic-id/);
  assert.deepEqual(actions, []);
  assert.deepEqual(await provider.readFile(uri), Buffer.from([1]));
  dispose();
  await assert.rejects(provider.readFile(uri), /missing/);
  let resume;
  await show({ fsPath: '/disposable/lindsey' }, record, (decision, id) => { resume = [decision, id]; });
  await receive({ action: 'authorize' });
  assert.deepEqual(resume, [true, record.id]);
  assert.match(panel.webview.html, /recheck the original operation/);
  dispose();
  assert.deepEqual(resume, [true, record.id]);
  console.log('Sensitive review actions, redaction, and publication safety checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
