'use strict';

const assert = require('assert');
const { keywordScore, bestMatchingLine, chunkText, normalizeVector, cosine } = require('../../../extension/search/core');
const { normalizeBaseUrl } = require('../../../extension/search/ollama');

assert(keywordScore('DTC federal reserve', 'DTC applied for Federal Reserve membership') > 0.7);
assert.strictEqual(keywordScore('fedaral resreve', 'Federal Reserve membership'), 0);
assert(keywordScore('fedaral resreve', 'Federal Reserve membership', { fuzzy: true }) > 0.5);
assert(keywordScore('tranfer agnet', 'registered transfer agent records', { fuzzy: true }) > 0.5);
assert.strictEqual(keywordScore('cat', 'cut', { fuzzy: true }), 0);
assert.strictEqual(
  bestMatchingLine('needle phrase', 'intro\nmore context\nneedle phrase lives here\nfooter', 20),
  22
);
assert.strictEqual(
  bestMatchingLine('tranfer agnet', 'intro\nregistered transfer agent records\nfooter', 7, { fuzzy: true }),
  8
);
assert.strictEqual(bestMatchingLine('missing', 'intro\ncontext', 12), 12);
assert(chunkText('alpha '.repeat(600)).length > 1);
const unit = normalizeVector([3, 4]);
assert(Math.abs(cosine(unit, unit) - 1) < 1e-9);
assert.strictEqual(normalizeBaseUrl('http://127.0.0.1:11434').hostname, '127.0.0.1');
for (const address of ['http://localhost:11435', 'http://127.0.0.1:35434', 'http://[::1]', 'http://localhost']) {
  assert.strictEqual(normalizeBaseUrl(address).origin, 'http://127.0.0.1:11434');
}
assert.throws(() => normalizeBaseUrl('https://example.com'), /local Ollama/);
for (const address of ['https://localhost:11434', 'http://user:pass@localhost:11434', 'http://localhost:11434/path']) {
  assert.throws(() => normalizeBaseUrl(address), /local HTTP/);
}
const { withOllamaLease } = require('../../../extension/search/ollama-scheduler');

async function verifySharedLease() {
  let active = 0;
  let completed = 0;
  const request = () => withOllamaLease('interactive', async signal => {
    assert.strictEqual(signal.aborted, false);
    assert.strictEqual(active++, 0, 'Independent extension lease processes must not overlap');
    await new Promise(resolve => setTimeout(resolve, 50));
    active--;
    completed++;
  });
  await Promise.all([request(), request()]);
  assert.strictEqual(completed, 2);
  await assert.rejects(withOllamaLease('interactive', async () => {
    throw new Error('simulated transport error');
  }), /simulated transport error/);
  await request();
  assert.strictEqual(completed, 3, 'A rejected request must release its lease');
  console.log('Workspace Search core and cross-process scheduler checks passed.');
}
verifySharedLease().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
