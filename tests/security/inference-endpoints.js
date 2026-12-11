'use strict';

const assert = require('node:assert/strict');
const { normalizeBaseUrl, requestJson, getJson } = require('../../extension/search/ollama');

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

console.log('Local Ollama endpoint authorization checks passed.');
