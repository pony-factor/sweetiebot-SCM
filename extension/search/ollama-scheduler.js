'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolvePythonExecutable, pythonLaunchError } = require('../ui/python-runtime');

const MODEL_KEEP_ALIVE = '30m';
const INFERENCE_ENDPOINTS = new Set(['/api/generate', '/api/chat', '/api/embed', '/api/embeddings']);

// Same residency policy as the Python transport, without altering explicit
// lifetimes, model identity, or independent request options.
function warmContext(required) {
  return 2 ** Math.ceil(Math.log2(Math.max(4096, required)));
}

function inferencePayload(endpoint, payload) {
  if (!INFERENCE_ENDPOINTS.has(endpoint) || !payload?.model) return payload;
  const prepared = { keep_alive: MODEL_KEEP_ALIVE, ...payload };
  if (['/api/generate', '/api/chat'].includes(endpoint) && ('prompt' in payload || 'messages' in payload)) {
    const options = { ...payload.options };
    if (!Object.hasOwn(options, 'num_ctx')) {
      const output = Number.isInteger(options.num_predict) && options.num_predict > 0 ? options.num_predict : 1024;
      options.num_ctx = warmContext(inputBytes(payload) + output + 512);
      prepared.options = options;
    }
  }
  return prepared;
}

function inputBytes(payload) {
  function size(value) {
    if (typeof value === 'string') return Buffer.byteLength(value);
    if (Array.isArray(value)) return value.reduce((sum, item) => sum + size(item), 0);
    if (value && typeof value === 'object') return Object.entries(value)
      .reduce((sum, [key, item]) => sum + (key === 'images' ? 0 : size(item)), 0);
    return 0;
  }
  return ['prompt', 'messages', 'input', 'system'].reduce((sum, key) => sum + size(payload[key]), 0);
}

function reservationMiB(endpoint, payload) {
  if (!INFERENCE_ENDPOINTS.has(endpoint) || !payload?.model) return 0;
  const context = payload.options?.num_ctx ?? 4096;
  if (!Number.isInteger(context) || context <= 0) return 0;
  return Math.min(2147483647, 8192 + Math.max(context, inputBytes(payload)));
}

function helperPath() {
  const installed = path.join(__dirname, '..', 'ollama-scheduler.py');
  return fs.existsSync(installed) ? installed : path.join(__dirname, '..', '..', 'scripts', 'ollama-scheduler.py');
}

// Send only selection metadata to the lease helper, not inference inputs or
// option values other than the requested context length.
function residencyMetadata(operation, payload) {
  if (!INFERENCE_ENDPOINTS.has(operation) || typeof payload?.model !== 'string' ||
      !['prompt', 'messages', 'input'].some(key => Object.hasOwn(payload, key))) return null;
  const options = payload.options ?? {};
  if (typeof options !== 'object' || Array.isArray(options)) return null;
  return {
    model: payload.model,
    input: '',
    options: Object.fromEntries(Object.keys(options).map(key =>
      [key, key === 'num_ctx' ? options[key] : null]))
  };
}

// The helper holds the same kernel lease used by Python callers. The
// control pipe carries no model inputs or outputs.
function withOllamaLease(priority, task, reserveMiB = 0, source = 'unknown', operation = 'unknown', payload = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonExecutable(), [helperPath(), '--lease', priority, '--reserve-mib', String(reserveMiB), '--source', source, '--operation', operation],
      { stdio: ['pipe', 'pipe', 'pipe'], env: {
        ...process.env,
        SWEETIEBOT_OLLAMA_RESIDENCY: JSON.stringify(residencyMetadata(operation, payload))
      } });
    const controller = new AbortController();
    let granted = false;
    let finished = false;
    let output = '';
    const queueTimer = setTimeout(() => fail(new Error('Timed out waiting for the shared Ollama request scheduler.')), 310000);
    function fail(error) {
      if (finished) return;
      finished = true;
      clearTimeout(queueTimer);
      controller.abort();
      if (granted && !child.stdin.destroyed) {
        child.stdin.end('0');
      } else {
        child.stdin.destroy();
        child.kill();
      }
      reject(error);
    }
    child.on('error', error => fail(pythonLaunchError(error)));
    child.stdin.on('error', fail);
    child.stderr.resume();
    child.on('close', () => fail(new Error('The shared Ollama scheduler lease ended unexpectedly.')));
    child.stdout.on('data', chunk => {
      if (finished || granted) return;
      output += chunk.toString();
      if (!output.includes('\n')) return;
      if (output !== 'ready\n') return fail(new Error('Invalid Ollama scheduler lease response.'));
      granted = true;
      clearTimeout(queueTimer);
      Promise.resolve().then(() => task(controller.signal)).then(result => {
        if (finished) return;
        finished = true;
        child.stdin.end('1');
        resolve(result);
      }, fail);
    });
  });
}

module.exports = { withOllamaLease, inferencePayload, reservationMiB, warmContext, MODEL_KEEP_ALIVE, residencyMetadata };
