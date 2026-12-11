'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { TextDecoder } = require('node:util');

const VERSION = 1;
const MAX_FRAME = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT = 300000;
const INFERENCE_OPERATIONS = new Set([
  '/api/generate',
  '/api/chat',
  '/api/embed',
  '/api/embeddings',
  '/api/tags',
  '/api/ps',
  '/api/show',
  '/api/pull',
]);

function endpoint() {
  return `/tmp/sweetiebot-inference-${process.getuid()}/manager.sock`;
}

function checkSocket(socketPath) {
  const root = fs.statSync(path.dirname(path.dirname(socketPath)));
  const directory = fs.lstatSync(path.dirname(socketPath));
  const socket = fs.lstatSync(socketPath);
  const uid = process.getuid();
  if (root.uid !== 0 || !(root.mode & 0o1000) ||
      !directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o7777) !== 0o700 ||
      !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o7777) !== 0o600) {
    throw new Error('Unsafe inference IPC endpoint');
  }
}

// Keep provider results opaque so each feature retains its own parser and validator.
function request(operation, payload, timeout = DEFAULT_TIMEOUT, socketPath = endpoint()) {
  return new Promise((resolve, reject) => {
    if (typeof operation !== 'string' || !INFERENCE_OPERATIONS.has(operation)) {
      throw new Error('Unsupported inference IPC operation');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Invalid inference IPC request');
    }
    const frame = Buffer.from(JSON.stringify({ version: VERSION, operation, payload }) + '\n');
    if (frame.length > MAX_FRAME + 1) throw new Error('Inference IPC frame too large');
    checkSocket(socketPath);
    const socket = net.createConnection({ path: socketPath });
    let finished = false;
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => fail('Inference IPC deadline exceeded'), timeout);
    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error(error));
      else resolve(result);
    }
    function fail(message) { finish(message); }
    socket.on('error', () => fail('Inference IPC connection failed'));
    socket.on('end', () => fail('Incomplete inference IPC frame'));
    socket.on('connect', () => socket.write(frame));
    socket.on('data', chunk => {
      if (finished) return;
      size += chunk.length;
      if (size > MAX_FRAME + 1) return fail('Inference IPC frame too large');
      chunks.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline === -1) return;
      if (newline !== chunk.length - 1) return fail('Invalid inference IPC framing');
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size).subarray(0, -1));
        const response = JSON.parse(text);
        if (!response || response.version !== VERSION || response.ok !== true ||
            !Object.hasOwn(response, 'result') || Object.keys(response).length !== 3) {
          return fail('Inference IPC request failed');
        }
        finish(null, response.result);
      } catch {
        fail('Invalid inference IPC JSON');
      }
    });
  });
}

// Stream provider result items unchanged; feature-specific processing stays with callers.
async function* requestStream(operation, payload, timeout = DEFAULT_TIMEOUT, socketPath = endpoint()) {
  if (typeof operation !== 'string' || !INFERENCE_OPERATIONS.has(operation)) {
    throw new Error('Unsupported inference IPC operation');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid inference IPC request');
  }
  const frame = Buffer.from(JSON.stringify({ version: VERSION, operation, payload, stream: true }) + '\n');
  if (frame.length > MAX_FRAME + 1) throw new Error('Inference IPC frame too large');
  checkSocket(socketPath);
  const socket = net.createConnection({ path: socketPath });
  const timer = setTimeout(() => socket.destroy(new Error('Inference IPC deadline exceeded')), timeout);
  try {
    await new Promise((resolve, reject) => {
      const onError = error => reject(new Error(
        error.message === 'Inference IPC deadline exceeded'
          ? error.message : 'Inference IPC connection failed'
      ));
      socket.once('error', onError);
      socket.once('connect', () => {
        socket.off('error', onError);
        resolve();
      });
    });
    socket.write(frame);
    let buffer = Buffer.alloc(0);
    for await (const chunk of socket) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (true) {
        const newline = buffer.indexOf(10);
        if (newline === -1) break;
        if (newline > MAX_FRAME) throw new Error('Inference IPC frame too large');
        const line = buffer.subarray(0, newline);
        buffer = buffer.subarray(newline + 1);
        let response;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(line);
          response = JSON.parse(text);
        } catch {
          throw new Error('Invalid inference IPC JSON');
        }
        if (!response || typeof response !== 'object' || Array.isArray(response) ||
            response.version !== VERSION || response.stream !== true) {
          throw new Error('Invalid inference IPC stream response');
        }
        const keys = Object.keys(response).sort().join(',');
        if (response.ok === true && keys === 'ok,result,stream,version') {
          yield response.result;
        } else if (response.ok === true && keys === 'done,ok,stream,version' && response.done === true) {
          if (buffer.length) throw new Error('Invalid inference IPC framing');
          return;
        } else if (response.ok === false && keys === 'ok,stream,version') {
          throw new Error('Inference IPC request failed');
        } else {
          throw new Error('Invalid inference IPC stream response');
        }
      }
      if (buffer.length > MAX_FRAME) throw new Error('Inference IPC frame too large');
    }
    throw new Error(buffer.length ? 'Incomplete inference IPC frame' : 'Incomplete inference IPC stream');
  } catch (error) {
    if (error instanceof Error && [
      'Inference IPC deadline exceeded', 'Inference IPC request failed',
      'Invalid inference IPC JSON', 'Invalid inference IPC stream response',
      'Invalid inference IPC framing', 'Inference IPC frame too large',
      'Incomplete inference IPC frame', 'Incomplete inference IPC stream'
    ].includes(error.message)) throw error;
    throw new Error('Inference IPC connection failed');
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

module.exports = { request, requestStream };
