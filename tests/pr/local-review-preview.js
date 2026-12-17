'use strict';
const assert = require('node:assert/strict');
const { MODEL, localReviewEvidence, parsePreview, previewLocalReview } = require('../../extension/codex/local-review-preview');

(async () => {
  const sha = 'a'.repeat(40);
  const path = 'docs/operations.mdx';
  const text = 'One\nThe uploaded Wasm is referenced by hash.\nThree';
  const evidence = await localReviewEvidence(async (_, verb, arg) => {
    if (verb === 'rev-parse') { assert.equal(arg, 'HEAD'); return sha; }
    assert.equal(verb, 'show');
    assert.equal(arg, sha + ':' + path);
    return text;
  }, '/test', sha, path, 2);
  assert.deepEqual(evidence, { excerpt: text, firstLine: 1 });
  await assert.rejects(localReviewEvidence(async () => assert.fail(), '/test', sha, '../other', 1), /verified/);
  await assert.rejects(localReviewEvidence(async () => 'b'.repeat(40), '/test', sha, path, 1), /exact PR head/);
  const input = { ...evidence, comment: 'Is the Wasm uploaded?', resolved: true };
  const response = { status: 'covered', explanation: 'Yes, per the source.', evidence: 'uploaded Wasm' };
  const requests = [];
  const verdict = await previewLocalReview(input, async (...args) => {
    requests.push(args);
    return { done: true, message: { content: JSON.stringify(response) } };
  });
  assert.deepEqual(verdict, response);
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], 'http://127.0.0.1:11434');
  assert.equal(requests[0][1], '/api/chat');
  assert.equal(requests[0][2].model, MODEL);
  assert.match(requests[0][2].messages[0].content, /already resolved/);
  assert.throws(() => parsePreview(JSON.stringify({ ...response, evidence: 'unquoted' }), text), /unverified/);
  assert.throws(() => parsePreview(JSON.stringify({ ...response, evidence: '' }), text), /unverified/);
  let failures = 0;
  await assert.rejects(previewLocalReview(input, async () => { failures++; throw Error('HTTP 404'); }), /No fallback/);
  assert.equal(failures, 1);
  await assert.rejects(previewLocalReview(input, async () => ({ done: false })), /did not complete/);
  console.log('Local Gemma review-only safeguards OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
