'use strict';

const http = require('http');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { performance } = require('node:perf_hooks');
const { normalizeVector } = require('./core');
const { withOllamaLease, inferencePayload, reservationMiB, modelGroupKey } = require('./ollama-scheduler');

const execFileAsync = promisify(execFile);

const POST_ENDPOINTS = new Set([
  '/api/generate', '/api/chat', '/api/embed', '/api/embeddings', '/api/show'
]);
const GET_ENDPOINTS = new Set(['/api/ps', '/api/tags', '/api/version']);

function normalizeBaseUrl(raw) {
  const url = new URL(String(raw || 'http://127.0.0.1:11434'));
  const host = url.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error('Workspace Search only connects to a local Ollama server.');
  }
  if (url.protocol !== 'http:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Ollama URL must be a local HTTP origin without credentials, path, or query.');
  }
  return new URL('http://127.0.0.1:11434');
}

function requestJson(baseUrl, endpoint, payload, timeoutMs = 120000, priority = 'interactive', signal = undefined, source = 'search') {
  const base = normalizeBaseUrl(baseUrl);
  if (!POST_ENDPOINTS.has(endpoint)) throw new Error('Unsupported Ollama POST endpoint.');
  const url = new URL(endpoint, base);
  if (url.origin !== base.origin) throw new Error('Ollama requests must use the shared local origin.');
  const inference = endpoint !== '/api/show';
  if (inference && !localModelName(payload?.model)) {
    throw new Error('Managed inference requires a local Ollama model.');
  }
  const prepared = inferencePayload(url.pathname, payload);
  return withOllamaLease(priority, signal => inference
    ? postLocalInference(url, prepared, timeoutMs, signal)
    : postJson(url, prepared, timeoutMs, signal),
  reservationMiB(url.pathname, prepared), source, url.pathname, modelGroupKey(url.pathname, prepared), prepared, signal);
}

async function postLocalInference(url, payload, timeoutMs, signal, post = postJson) {
  if (!localModelName(payload?.model)) {
    throw new Error('Managed inference requires a local Ollama model.');
  }
  const deadline = performance.now() + timeoutMs;
  const metadata = await post(new URL('/api/show', url), { model: payload.model }, timeoutMs, signal);
  if (!metadata || metadata.remote_host || metadata.remote_model ||
      !metadata.model_info || typeof metadata.model_info !== 'object' ||
      Array.isArray(metadata.model_info) || !Object.keys(metadata.model_info).length) {
    throw new Error('Managed inference requires verified local Ollama metadata.');
  }
  await requireCloudDisabled(url, deadline, signal, post);
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new Error('Local model verification exhausted the inference deadline.');
  return post(url, payload, remaining, signal);
}

async function requireCloudDisabled(url, deadline, signal, request = postJson) {
  for (const path of ['/api/status', '/api/v1/cloud']) {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || signal?.aborted) break;
    let result;
    try {
      result = await request(new URL(path, url), undefined, remaining, signal);
    } catch { continue; }
    const status = path === '/api/status' ? result?.cloud : result;
    if (typeof status?.disabled === 'boolean') {
      if (status.disabled) return;
      break;
    }
  }
  throw new Error('Ollama cloud features must be disabled (OLLAMA_NO_CLOUD=1); restart Ollama.');
}

function postJson(url, payload, timeoutMs, signal) {
  const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const request = http.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: body === undefined ? 'GET' : 'POST',
      agent: false,
      headers: body === undefined ? {} : { 'content-type': 'application/json', 'content-length': body.length },
      timeout: timeoutMs, signal
    }, response => {
      const chunks = [];
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('Ollama response was interrupted.')));
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`Ollama returned ${response.statusCode}: ${text.slice(0, 400)}`));
          return;
        }
        try { resolve(JSON.parse(text)); } catch (error) { reject(new Error(`Ollama returned invalid JSON: ${error.message}`)); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Ollama request timed out.')));
    request.on('error', reject);
    request.end(body);
  });
}

function getJson(baseUrl, endpoint, timeoutMs = 5000, signal = undefined) {
  const base = normalizeBaseUrl(baseUrl);
  if (!GET_ENDPOINTS.has(endpoint)) throw new Error('Unsupported Ollama GET endpoint.');
  const url = new URL(endpoint, base);
  if (url.origin !== base.origin) throw new Error('Ollama requests must use the shared local origin.');
  return withOllamaLease('interactive', signal => new Promise((resolve, reject) => {
    const request = http.get(url, { timeout: timeoutMs, signal }, response => {
      const chunks = [];
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('Ollama response was interrupted.')));
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode < 200 || response.statusCode >= 300) return reject(new Error(`Ollama returned ${response.statusCode}`));
        try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Ollama request timed out.')));
    request.on('error', reject);
  }), 0, 'search', url.pathname, '', null, signal);
}

// Query embeddings are interactive even though they use the same endpoint as
// maintenance batches. Classify the caller's work, not the HTTP endpoint.
async function embedTexts(settings, texts, priority = 'background', request = requestJson, signal = undefined) {
  const response = await request(settings.ollamaUrl, '/api/embed', {
    model: settings.embeddingModel,
    input: texts,
    truncate: true
  }, undefined, priority, signal);
  if (!Array.isArray(response.embeddings) || response.embeddings.length !== texts.length) {
    throw new Error(`Ollama model ${settings.embeddingModel} did not return one embedding per input.`);
  }
  return response.embeddings.map(normalizeVector);
}

async function readGitConfig(key) {
  try {
    const { stdout } = await execFileAsync('git', ['config', '--global', '--get', key], { windowsHide: true, timeout: 3000, encoding: 'utf8' });
    return String(stdout || '').trim();
  } catch { return ''; }
}

function localModelName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(name)) return '';
  const tag = name.slice(name.lastIndexOf(':') + 1).toLowerCase();
  if (name.includes(':') && (tag === 'cloud' || tag === 'local' || tag.endsWith('-cloud'))) return '';
  return name.includes(':') ? name : name + ':latest';
}

// The running inventory is shared by all features and windows. Only automatic
// selection may change models; verify local completion capability, not names.
async function resolveChatModel(settings, {
  get = getJson, show = requestJson, config = readGitConfig
} = {}) {
  const explicit = String(settings.chatModel || '').trim();
  if (explicit) return explicit;
  const preferred = (await config('sweetiebot.ai-commit-model')) || 'qwen2.5-coder:7b';
  const preferredName = localModelName(preferred);
  const isCompletion = async name => {
    try {
      const metadata = await show(settings.ollamaUrl, '/api/show', { model: name }, 3000);
      return Boolean(metadata && !metadata.remote_host && !metadata.remote_model &&
        metadata.model_info && Object.keys(metadata.model_info).length &&
        Array.isArray(metadata.capabilities) && metadata.capabilities.includes('completion'));
    } catch { return false; }
  };
  let running;
  try { running = await get(settings.ollamaUrl, '/api/ps', 3000); } catch { running = {}; }
  const candidates = (Array.isArray(running?.models) ? running.models : [])
    .filter(item => item && !item.remote_host && !item.remote_model)
    .map(item => ({
      name: localModelName(item.name || item.model),
      expires: Date.parse(item.expires_at) || 0
    }))
    .filter(item => item.name);
  candidates.sort((a, b) =>
    Number(b.name === preferredName) - Number(a.name === preferredName) ||
    b.expires - a.expires || a.name.localeCompare(b.name));
  const checked = new Set();
  for (const { name } of candidates) {
    if (checked.has(name)) continue;
    checked.add(name);
    if (await isCompletion(name)) return name;
  }
  if (preferredName && !checked.has(preferredName) && await isCompletion(preferredName)) return preferred;
  throw new Error('No compatible local chat model is available. Load a completion model or choose an Ask Ollama chat model in Sweetiebot settings.');
}

async function ask(settings, model, query, results, signal = undefined) {
  const context = results.slice(0, 8).map((result, index) => (
    `[${index + 1}] ${result.relative}:${(result.line || 0) + 1}\n${result.text}`
  )).join('\n\n');
  const response = await requestJson(settings.ollamaUrl, '/api/chat', {
    model,
    stream: false,
    messages: [
      { role: 'system', content: 'Answer only from the supplied workspace search passages. Cite passages with [n]. If the passages do not answer the question, say so.' },
      { role: 'user', content: `Question: ${query}\n\nWorkspace passages:\n${context}` }
    ]
  }, undefined, 'interactive', signal);
  return String(response.message?.content || '').trim();
}

module.exports = { normalizeBaseUrl, requestJson, getJson, embedTexts, resolveChatModel, ask, readGitConfig, postLocalInference, requireCloudDisabled };
