'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const { windowsDataDirectory } = require('../ui/platform-paths');
const { spawn, execFile } = require('node:child_process');
const { resolvePythonExecutable, pythonLaunchError } = require('../ui/python-runtime');

const keepAlivePath = path.join(path.dirname(helperPath()), 'model-keep-alive.json');
const MODEL_KEEP_ALIVE = JSON.parse(fs.readFileSync(fs.existsSync(keepAlivePath) ? keepAlivePath : path.join(__dirname, '../../scripts/models/keep-alive.json'), 'utf8')).default;
const INFERENCE_ENDPOINTS = new Set(['/api/generate', '/api/chat', '/api/embed', '/api/embeddings']);

// Same residency policy as the Python transport, without altering explicit
// lifetimes, model identity, or independent request options.
function warmContext(required) {
  return 2 ** Math.ceil(Math.log2(Math.max(4096, required)));
}

function normalizedModel(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(name) ||
      /[\r\n]/.test(name)) return '';
  const lower = name.toLowerCase();
  return lower.split('/').pop().includes(':') ? lower : lower + ':latest';
}

function residencyPreference(model, directory) {
  let fd;
  try {
    const account = os.userInfo();
    const windows = process.platform === 'win32';
    directory ??= windows
      ? path.win32.join(windowsDataDirectory(account.homedir), 'ollama-scheduler')
      : path.join(account.homedir, 'Library/Application Support/Sweetiebot/ollama-scheduler');
    const owner = fs.lstatSync(directory);
    if (!owner.isDirectory() || (!windows && (owner.uid !== account.uid || owner.mode & 0o077))) return MODEL_KEEP_ALIVE;
    const policyPath = path.join(directory, 'model-residency-preferences.json');
    if (windows && fs.lstatSync(policyPath).isSymbolicLink()) return MODEL_KEEP_ALIVE;
    fd = fs.openSync(policyPath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    const info = fs.fstatSync(fd);
    const limit = 65536;
    if (!info.isFile() || (!windows && (info.uid !== account.uid || info.mode & 0o077)) || info.size > limit) return MODEL_KEEP_ALIVE;
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) return MODEL_KEEP_ALIVE;
    const policy = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length)));
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
        Object.keys(policy).some(key => !['default', 'models'].includes(key))) return MODEL_KEEP_ALIVE;
    const duration = value => {
      if (!Number.isInteger(value) || value < -1 || value > 86400) throw new Error('Invalid residency preference');
      return value === 1800 ? MODEL_KEEP_ALIVE : value;
    };
    const fallback = Object.hasOwn(policy, 'default') ? duration(policy.default) : MODEL_KEEP_ALIVE;
    const models = Object.hasOwn(policy, 'models') ? policy.models : {};
    if (!models || typeof models !== 'object' || Array.isArray(models)) return MODEL_KEEP_ALIVE;
    const preferences = new Map();
    for (const [name, value] of Object.entries(models)) {
      const key = normalizedModel(name);
      if (!key || preferences.has(key)) return MODEL_KEEP_ALIVE;
      preferences.set(key, duration(value));
    }
    return preferences.get(normalizedModel(model)) ?? fallback;
  } catch {
    return MODEL_KEEP_ALIVE;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function inferencePayload(endpoint, payload, directory) {
  if (!INFERENCE_ENDPOINTS.has(endpoint) || !payload?.model) return payload;
  const prepared = { ...payload };
  if (!Object.hasOwn(prepared, 'keep_alive')) prepared.keep_alive = residencyPreference(payload.model, directory);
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

const RUNNER_OPTIONS = new Set(['num_ctx', 'num_batch', 'num_gpu', 'main_gpu',
  'num_thread', 'use_mmap', 'use_mlock']);
const REQUEST_OPTIONS = new Set(['num_predict', 'temperature', 'top_k', 'top_p', 'min_p',
  'seed', 'stop', 'repeat_penalty', 'repeat_last_n', 'presence_penalty',
  'frequency_penalty', 'typical_p', 'mirostat', 'mirostat_eta', 'mirostat_tau']);

function modelGroupKey(endpoint, payload) {
  if (!INFERENCE_ENDPOINTS.has(endpoint) || !payload || typeof payload !== 'object' ||
      typeof payload.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(payload.model) ||
      payload.model.includes('\n') || payload.model.includes('\r') ||
      (Object.hasOwn(payload, 'keep_alive') ? payload.keep_alive : MODEL_KEEP_ALIVE) !== MODEL_KEEP_ALIVE ||
      !['prompt', 'messages', 'input'].some(key => Object.hasOwn(payload, key))) return '';
  const options = Object.hasOwn(payload, 'options') ? payload.options : {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) return '';
  const runner = [];
  for (const key of Object.keys(options).sort()) {
    if (!RUNNER_OPTIONS.has(key)) {
      if (!REQUEST_OPTIONS.has(key)) return '';
      continue;
    }
    const value = options[key];
    if (typeof value !== 'boolean' && !Number.isSafeInteger(value)) return '';
    runner.push([key, value]);
  }
  const family = ['/api/embed', '/api/embeddings'].includes(endpoint) ? 'embedding' : 'generation';
  return createHash('sha256').update(JSON.stringify([family, payload.model, runner]), 'ascii').digest('hex');
}

function modelIdentity(endpoint, payload) {
  const model = payload?.model;
  if (!INFERENCE_ENDPOINTS.has(endpoint) || typeof model !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(model) || /[\r\n]/.test(model)) return '';
  const name = model.toLowerCase();
  const canonical = name.split('/').pop().includes(':') ? name : name + ':latest';
  return createHash('sha256').update(canonical, 'ascii').digest('hex');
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

function contextTokens(endpoint, payload) {
  if (!INFERENCE_ENDPOINTS.has(endpoint) || !payload?.model) return 0;
  const context = payload.options?.num_ctx ?? 4096;
  return Number.isSafeInteger(context) && context > 0 && context <= 2147483647 ? context : 0;
}

function helperPath() {
  const installed = path.join(__dirname, '..', 'ollama-scheduler.py');
  return fs.existsSync(installed) ? installed : path.join(__dirname, '..', '..', 'scripts', 'ollama', 'scheduler.py');
}

// Send only selection metadata to the lease helper, not inference inputs or
// option values other than the requested context length.
function residencyMetadata(operation, payload) {
  if (!INFERENCE_ENDPOINTS.has(operation) || typeof payload?.model !== 'string' ||
      !['prompt', 'messages', 'input'].some(key => Object.hasOwn(payload, key))) return null;
  if (!modelGroupKey(operation, payload)) return null;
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
// control pipe carries only a status and optional numeric model-load timing.
function withOllamaLease(priority, task, reserveMiB = 0, source = 'unknown', operation = 'unknown', groupKey = '', payload = null, callerSignal = undefined) {
  const cancellation = () => new DOMException('Ollama request was cancelled.', 'AbortError');
  if (callerSignal?.aborted) return Promise.reject(cancellation());
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonExecutable(), [helperPath(), '--lease', priority, '--reserve-mib', String(reserveMiB), '--context-tokens', String(contextTokens(operation, payload)), '--source', source, '--operation', operation, ...(groupKey ? ['--group-key', groupKey] : []), '--model-key', modelIdentity(operation, payload)],
      { stdio: ['pipe', 'pipe', 'pipe'], env: {
        ...process.env,
        SWEETIEBOT_OLLAMA_RESIDENCY: JSON.stringify(residencyMetadata(operation, payload))
      } });
    const controller = new AbortController();
    let granted = false;
    let finished = false;
    let output = '';
    let cancelled = null;
    const queueTimer = setTimeout(() => fail(new Error('Timed out waiting for the shared Ollama request scheduler.')), 310000);
    function finish(error, result, status) {
      if (finished) return;
      finished = true;
      clearTimeout(queueTimer);
      callerSignal?.removeEventListener('abort', onAbort);
      if (status && !child.stdin.destroyed) {
        child.stdin.end(status);
      } else if (!granted) {
        child.stdin.destroy();
        child.kill();
      }
      if (error) reject(error);
      else resolve(result);
    }
    function fail(error) {
      if (finished) return;
      controller.abort();
      finish(cancelled || error, undefined, granted ? (cancelled ? '2' : '0') : null);
    }
    function onAbort() {
      if (finished || cancelled) return;
      cancelled = cancellation();
      controller.abort(cancelled);
      // An admitted task retains its lease until its own transport settles.
      // Queued cancellation needs no task cleanup and closes only this pipe.
      if (!granted) finish(cancelled, undefined, '2');
    }
    child.on('error', error => fail(pythonLaunchError(error)));
    child.stdin.on('error', fail);
    child.stderr.resume();
    child.on('close', code => {
      if (!granted && code === 76) return finish(cancellation(), undefined, null);
      if (!granted && code === 75) {
        const error = new Error('The shared Ollama request queue is full. Retry later.');
        error.code = 'OLLAMA_QUEUE_FULL';
        return fail(error);
      }
      fail(new Error('The shared Ollama scheduler lease ended unexpectedly.'));
    });
    child.stdout.on('data', chunk => {
      if (finished) return;
      output += chunk.toString();
      while (output.includes('\n') && !finished) {
        const end = output.indexOf('\n');
        const message = output.slice(0, end);
        output = output.slice(end + 1);
        if (granted && message === 'cancel') {
          onAbort();
          continue;
        }
        if (granted || message !== 'ready') return fail(new Error('Invalid Ollama scheduler lease response.'));
        granted = true;
        clearTimeout(queueTimer);
        Promise.resolve().then(() => {
          if (cancelled) throw cancelled;
          return task(controller.signal);
        }).then(result => {
          const load = result?.load_duration;
          const timing = INFERENCE_ENDPOINTS.has(operation) && Number.isSafeInteger(load) && load >= 0
            ? ':' + String(load) : '';
          finish(cancelled, result, cancelled ? '2' : '1' + timing);
        }, fail);
      }
      if (output.length > 32) fail(new Error('Invalid Ollama scheduler lease response.'));
    });
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    if (callerSignal?.aborted) onAbort();
  });
}

// Only the explicit application-level preference can initiate model loading.
function startModelPrewarm(vscode) {
  if (!vscode.workspace.isTrusted) return;
  const configured = vscode.workspace.getConfiguration('sweetiebot').inspect('prewarmModels')?.globalValue;
  if (!Array.isArray(configured)) return;
  const models = [...new Set(configured.filter(name => typeof name === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) &&
    !name.includes('\n') && !name.includes('\r') && name.length <= 256))].slice(0, 3);
  if (!models.length) return;
  try {
    const child = spawn(resolvePythonExecutable(), [helperPath(), '--prewarm', ...models],
      { stdio: 'ignore' });
    child.on('error', () => {}); // Optional startup work must not fail activation.
    child.unref();
  } catch {
    // Missing helper/runtime leaves normal on-demand inference unchanged.
  }
}


function registerIdleModelUnload(vscode, context) {
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.unloadIdleModel', async () => {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage('Model unloading requires a trusted workspace.');
      return;
    }
    const name = await vscode.window.showInputBox({
      prompt: 'Exact local Ollama model tag to unload (only while Sweetiebot is idle)',
      placeHolder: 'qwen2.5-coder:7b',
      validateInput: value => /^[A-Za-z0-9][A-Za-z0-9._/-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value.length <= 256 && !/[\r\n]/.test(value)
        ? undefined : 'Enter an exact model tag.'
    });
    if (!name) return;
    const confirmed = await vscode.window.showWarningMessage(
      'Unload this model from the shared local Ollama service? Other applications may also use it.',
      { modal: true }, 'Unload');
    if (confirmed !== 'Unload' || !vscode.workspace.isTrusted) return;
    try {
      const result = await new Promise((resolve, reject) => {
        execFile(resolvePythonExecutable(), [helperPath(), '--unload-idle', name],
          { timeout: 45000, maxBuffer: 65536 }, (error, stdout) => {
            if (error) reject(error);
            else resolve(stdout);
          });
      });
      const status = JSON.parse(result).status;
      if (status === 'unloaded') vscode.window.showInformationMessage('Idle model unloaded.');
      else if (status === 'busy') vscode.window.showInformationMessage('Model not unloaded: Sweetiebot inference is active or queued.');
      else if (status === 'not-resident') vscode.window.showInformationMessage('Model is not currently resident.');
      else vscode.window.showWarningMessage('Model unloading could not be safely confirmed.');
    } catch {
      vscode.window.showWarningMessage('Model unloading could not be safely confirmed.');
    }
  }));
}

module.exports = { registerIdleModelUnload, startModelPrewarm, withOllamaLease, inferencePayload, reservationMiB, contextTokens, modelGroupKey, modelIdentity, warmContext, MODEL_KEEP_ALIVE, residencyMetadata };
