'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolvePythonExecutable, pythonLaunchError } = require('../ui/python-runtime');

const MODEL_KEEP_ALIVE = '10m';
const INFERENCE_ENDPOINTS = new Set(['/api/generate', '/api/chat', '/api/embed', '/api/embeddings']);

// Same residency policy as the Python transport, without altering explicit
// lifetimes, model identity, or independent request options.
function inferencePayload(endpoint, payload) {
  if (!INFERENCE_ENDPOINTS.has(endpoint) || !payload?.model) return payload;
  return { keep_alive: MODEL_KEEP_ALIVE, ...payload };
}

function helperPath() {
  const installed = path.join(__dirname, '..', 'ollama-scheduler.py');
  return fs.existsSync(installed) ? installed : path.join(__dirname, '..', '..', 'scripts', 'ollama-scheduler.py');
}

// The helper holds the same kernel lease used by Python callers. The
// control pipe carries no model inputs or outputs.
function withOllamaLease(priority, task) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonExecutable(), [helperPath(), '--lease', priority],
      { stdio: ['pipe', 'pipe', 'pipe'] });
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
      child.stdin.destroy();
      child.kill();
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
        child.stdin.end();
        resolve(result);
      }, fail);
    });
  });
}

module.exports = { withOllamaLease, inferencePayload, MODEL_KEEP_ALIVE };
