'use strict';

const assert = require('node:assert/strict');
const { normalizeBaseUrl, requestJson, getJson, postLocalInference } = require('../../extension/search/ollama');

const BASE = 'http://127.0.0.1:11434';
const MODEL = { model: 'fixture:latest' };

for (const address of [
  'https://example.invalid',
  'http://example.invalid:11434',
  'http://localhost.example:11434',
  'http://127.0.0.2:11434',
  'http://[2001:db8::1]:11434',
  'https://localhost:11434',
  'http://user@127.0.0.1:11434',
  'http://127.0.0.1:11434/path'
]) {
  assert.throws(() => normalizeBaseUrl(address), /local Ollama|local HTTP/);
  assert.throws(() => requestJson(address, '/api/generate', MODEL), /local Ollama|local HTTP/);
  assert.throws(() => getJson(address, '/api/ps'), /local Ollama|local HTTP/);
}

for (const endpoint of [
  '/api/delete',
  '/api/pull',
  '/api/create',
  '/api/copy',
  '/api/stop',
  '/api/ps',
  '/api/generate?next=http://example.invalid',
  '/api/generate#fragment',
  '../api/delete',
  '//example.invalid/api/generate',
  'http://127.0.0.1:11434/api/generate'
]) {
  assert.throws(() => requestJson(BASE, endpoint, MODEL), /Unsupported Ollama POST endpoint/);
}

for (const endpoint of [
  '/api/delete',
  '/api/pull',
  '/api/create',
  '/api/generate',
  '/api/ps?next=http://example.invalid',
  '/api/ps#fragment',
  '../api/ps',
  '//example.invalid/api/ps',
  'http://127.0.0.1:11434/api/ps'
]) {
  assert.throws(() => getJson(BASE, endpoint), /Unsupported Ollama GET endpoint/);
}

async function checkModelAuthorization() {
  const url = new URL('/api/generate', BASE);
  const input = { model: 'fixture:latest', prompt: 'fixture input' };
  for (const model of ['fixture:cloud', 'fixture:large-cloud']) {
    assert.throws(() => requestJson(BASE, '/api/generate', { ...input, model }), /local Ollama model/);
  }
  const local = { model_info: { 'general.architecture': 'fixture' } };
  for (const metadata of [
    { ...local, remote_host: 'example.invalid' },
    { ...local, remote_model: 'external' },
    {},
    { model_info: [] }
  ]) {
    const calls = [];
    const post = async (url, payload) => {
      calls.push([url.pathname, payload]);
      return metadata;
    };
    await assert.rejects(postLocalInference(url, input, 5000, undefined, post), /verified local/);
    assert.deepEqual(calls, [['/api/show', { model: input.model }]]);
  }
  const calls = [];
  const result = await postLocalInference(url, input, 5000, undefined, async (url, payload) => {
    calls.push([url.pathname, payload]);
    return url.pathname === '/api/show' ? local : { response: 'fixture' };
  });
  assert.deepEqual(calls, [['/api/show', { model: input.model }], ['/api/generate', input]]);
  assert.deepEqual(result, { response: 'fixture' });
}

checkModelAuthorization().then(() => {
  console.log('Local Ollama endpoint authorization checks passed.');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
