'use strict';

const assert = require('node:assert/strict');
const { groupRows, reportHtml } = require('../../extension/commits/sensitive-review');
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
const html = reportHtml({ findings: [row], issues: [] });
assert.match(html, /Commit 111111111111/);
assert.match(html, /Page or image 3 · Line 5/);
assert.match(html, /Authorize this push once/);
assert.match(html, /Open working file/);
assert.doesNotMatch(html, /untrusted-fixture-photo|redacted-fixture-value|<img/i);
assert.doesNotMatch(reportHtml({ findings: [row], issues: ['unsupported-binary'] }), /Authorize this push once/);
assert.throws(() => guardRemotePublication('repos/owner/repo/pulls/1/merge-async', 'PUT'),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
assert.throws(() => guardRemotePublication('graphql', 'POST', { query: 'mutation { mergePullRequest }' }),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
assert.doesNotThrow(() => guardRemotePublication('repos/owner/repo/issues/1/comments', 'POST'));
assert.doesNotThrow(() => guardRemotePublication('repos/owner/repo/git/refs/heads/foo', 'DELETE'));
assert.throws(() => guardRemotePublication('repos/owner/repo/contents/fixture.txt', 'DELETE'),
  { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
console.log('Sensitive review grouping, redaction, and publication safety checks passed.');
