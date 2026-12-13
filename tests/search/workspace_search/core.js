'use strict';

const assert = require('assert');
const { keywordScore, bestMatchingLine, chunkText, normalizeVector, cosine } = require('../../../extension/search/core');
const { normalizeBaseUrl, resolveChatModel, embedTexts } = require('../../../extension/search/ollama');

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
const { withOllamaLease, inferencePayload, reservationMiB, warmContext, residencyMetadata } = require('../../../extension/search/ollama-scheduler');

assert.deepStrictEqual(residencyMetadata('/api/generate', {
  model: 'shared', prompt: 'private prompt', options: { num_ctx: 4096, stop: ['private stop'] }
}), { model: 'shared', input: '', options: { num_ctx: 4096, stop: null } });
assert.strictEqual(residencyMetadata('/api/show', { model: 'shared', prompt: 'private' }), null);
assert.strictEqual(residencyMetadata('/api/generate', { model: 'shared' }), null);

async function verifyModelReuse() {
  const payload = { model: 'shared:latest', options: { num_predict: 32, temperature: .2 } };
  for (const endpoint of ['/api/generate', '/api/chat', '/api/embed', '/api/embeddings']) {
    assert.deepStrictEqual(inferencePayload(endpoint, payload), { ...payload, keep_alive: '30m' });
    for (const lifetime of [0, -1, '2m']) {
      assert.strictEqual(inferencePayload(endpoint, { ...payload, keep_alive: lifetime }).keep_alive, lifetime);
    }
  }
  assert.strictEqual(inferencePayload('/api/show', payload), payload);
  assert.strictEqual(payload.keep_alive, undefined);
  const checked = [];
  const dependencies = {
    config: async () => 'commit:7b',
    get: async () => ({ models: [
      { name: 'commit:7b', expires_at: '2026-12-08T00:10:00Z' },
      { name: 'different:cloud' },
      { name: 'remote:7b', remote_host: 'https://example.invalid' },
      { name: 'vectors:latest', expires_at: '2026-12-08T00:20:00Z' },
      { name: 'contains-embed:latest', expires_at: '2026-12-08T00:15:00Z' }
    ] }),
    show: async (_url, endpoint, request) => {
      assert.strictEqual(endpoint, '/api/show');
      checked.push(request.model);
      if (request.model === 'commit:7b') return { remote_model: 'cloud', capabilities: ['completion'], model_info: { mock: true } };
      return { model_info: { mock: true }, capabilities: request.model === 'vectors:latest' ? ['embedding'] : ['completion'] };
    }
  };
  assert.strictEqual(await resolveChatModel({ chatModel: 'pinned:3b' }, dependencies), 'pinned:3b');
  assert.deepStrictEqual(checked, []);
  assert.strictEqual(await resolveChatModel({ chatModel: '' }, dependencies), 'contains-embed:latest');
  assert.deepStrictEqual(checked, ['commit:7b', 'vectors:latest', 'contains-embed:latest']);
  assert.strictEqual(await resolveChatModel({}, {
    config: async () => 'commit:7b', get: async () => ({ models: [] }),
    show: async () => ({ model_info: { mock: true }, capabilities: ['completion'] })
  }), 'commit:7b');
  await assert.rejects(resolveChatModel({}, {
    config: async () => 'commit:7b', get: async () => ({ models: [] }),
    show: async () => ({ capabilities: ['embedding'], model_info: { mock: true } })
  }), /No compatible local chat model/);
}

async function verifyEmbeddingPriority() {
  const priorities = [];
  const request = async (_base, endpoint, payload, _timeout, priority) => {
    assert.strictEqual(endpoint, '/api/embed');
    assert.strictEqual(payload.model, 'shared:embed');
    priorities.push(priority);
    return { embeddings: payload.input.map(() => [3, 4]) };
  };
  const settings = { embeddingModel: 'shared:embed' };
  await embedTexts(settings, ['index passage'], undefined, request);
  await embedTexts(settings, ['user query'], 'interactive', request);
  await embedTexts(settings, ['ordinary request'], 'normal', request);
  assert.deepStrictEqual(priorities, ['background', 'interactive', 'normal']);
}

function verifyAdaptiveContext() {
  const small = { model: 'shared', prompt: 'short', options: { num_predict: 128 } };
  const large = { ...small, prompt: 'é'.repeat(5000) };
  const a = inferencePayload('/api/generate', small);
  const b = inferencePayload('/api/generate', large);
  assert.strictEqual(a.options.num_ctx, 4096);
  assert.strictEqual(b.options.num_ctx, 16384);
  for (const [required, expected] of [[1, 4096], [4096, 4096], [4097, 8192], [6000, 8192], [8192, 8192], [8193, 16384]]) {
    assert.strictEqual(warmContext(required), expected);
  }
  assert.strictEqual(b.options.num_predict, 128);
  assert.strictEqual(small.options.num_ctx, undefined);
  const explicit = { ...large, options: { num_ctx: 16384, num_predict: 200 } };
  assert.deepStrictEqual(inferencePayload('/api/generate', explicit).options, explicit.options);
  assert(reservationMiB('/api/generate', b) > reservationMiB('/api/generate', a));
  assert.strictEqual(inferencePayload('/api/embed', { model: 'vectors', input: ['one'] }).options, undefined);
  assert.strictEqual(reservationMiB('/api/pull', explicit), 0);
}

async function verifyCancellation() {
  const before = new AbortController();
  before.abort();
  await assert.rejects(withOllamaLease('interactive', () => {
    assert.fail('Pre-cancelled work ran');
  }, 0, 'search', 'unknown', '', null, before.signal), { name: 'AbortError' });

  const controller = new AbortController();
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let release;
  const cleanup = new Promise(resolve => { release = resolve; });
  let aborted;
  const abortSeen = new Promise(resolve => { aborted = resolve; });
  const active = withOllamaLease('interactive', async signal => {
    signal.addEventListener('abort', aborted, { once: true });
    started();
    await cleanup;
    return 'late success';
  }, 0, 'search', 'unknown', '', null, controller.signal);
  const rejected = assert.rejects(active, { name: 'AbortError' });
  await ready;
  let unrelatedStarted = false;
  const unrelated = withOllamaLease('interactive', signal => {
    unrelatedStarted = true;
    assert.strictEqual(signal.aborted, false);
    return 'unrelated';
  });
  const queued = new AbortController();
  const queuedRequest = withOllamaLease('interactive', () => {
    assert.fail('Cancelled queued work ran');
  }, 0, 'search', 'unknown', '', null, queued.signal);
  const queuedRejected = assert.rejects(queuedRequest, { name: 'AbortError' });
  queued.abort();
  await queuedRejected;
  controller.abort();
  await abortSeen;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.strictEqual(unrelatedStarted, false, 'Cancelled active work must retain its lease during cleanup');
  release();
  await rejected;
  assert.strictEqual(await unrelated, 'unrelated');
  assert.strictEqual(await withOllamaLease('interactive', () => 'next'), 'next');
}

async function verifySharedLease() {
  verifyAdaptiveContext();
  await verifyModelReuse();
  await verifyEmbeddingPriority();
  await verifyCancellation();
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
