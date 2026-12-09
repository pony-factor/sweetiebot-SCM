'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { TextDecoder } = require('node:util');

const VERSION = 1;
const MAX_FRAME = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT = 300000;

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

function request(operation, payload, timeout = DEFAULT_TIMEOUT, socketPath = endpoint()) {
  return new Promise((resolve, reject) => {
    if (typeof operation !== 'string' || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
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

module.exports = { request };
