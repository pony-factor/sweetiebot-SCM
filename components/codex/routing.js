"use strict";

const net = require("node:net");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { randomBytes, timingSafeEqual } = require("node:crypto");

const PREFIX = "celestai-route-";
const WINDOWS_PIPE = "\\\\.\\pipe\\celestai-route-";
const MAX_BYTES = 700000;
const TTL = 60 * 60 * 1000;
const TIMEOUT = 35000;
const tokenValid = token => typeof token === "string" && /^[0-9a-f]{64}$/.test(token);
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);
const validText = text => typeof text === "string" && Boolean(text.trim()) && text.length <= 100000;
const targetValid = route => route && typeof route.cwd === "string" && validId(route.threadId);

function matchesToken(expected, received) {
  return tokenValid(received) && timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(received, "hex"));
}

async function createRoute(target, backend) {
  const windows = process.platform === "win32";
  if (!targetValid(target) || (!windows && typeof process.getuid !== "function")) throw Error("Local route unavailable");
  const directory = windows ? null : await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), PREFIX));
  const socketPath = windows ? WINDOWS_PIPE + randomBytes(32).toString("hex") : path.join(directory, "chat.sock");
  const token = randomBytes(32).toString("hex");
  const sockets = new Set();
  let closed = false, timer, server;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    const cleanup = () => {
      if (directory) void fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    };
    if (server?.listening) server.close(cleanup);
    else cleanup();
  };
  try {
    if (directory) await fs.chmod(directory, 0o700);
    if (Buffer.byteLength(socketPath) > 100) throw Error("Local socket path is too long");
    server = net.createServer(socket => {
      if (closed || sockets.size >= 4) { socket.destroy(); return; }
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      socket.setTimeout(TIMEOUT, () => socket.destroy());
      let bytes = 0, chunks = [], handled = false;
      socket.on("data", chunk => {
        if (handled) { socket.destroy(); return; }
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { socket.destroy(); return; }
        chunks.push(chunk);
        if (!chunk.includes(10)) return;
        handled = true;
        const body = Buffer.concat(chunks).toString("utf8");
        chunks = [];
        if (!body.endsWith("\n") || body.indexOf("\n") !== body.length - 1) { socket.destroy(); return; }
        void (async () => {
          let result = { status: "unavailable" };
          try {
            const request = JSON.parse(body);
            if (!closed && matchesToken(token, request.token) && request.cwd === target.cwd && request.threadId === target.threadId && backend.available()) {
              if (request.type === "status") result = backend.status();
              else if (request.type === "send" && validText(request.text)) result = await backend.send(request.text);
              else if (request.type === "dispatch" && validId(request.requestId) && validText(request.text) && typeof backend.dispatch === "function") result = await backend.dispatch(request.requestId, request.text);
              else if (request.type === "dispatchStatus" && validId(request.requestId) && typeof backend.dispatchStatus === "function") result = await backend.dispatchStatus(request.requestId);
            }
          } catch { result = { status: "uncertain" }; }
          if (!socket.destroyed) socket.end(JSON.stringify(result || { status: "unavailable" }) + "\n");
        })();
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => { server.removeListener("error", reject); resolve(); });
    });
    server.on("error", close);
    if (directory) await fs.chmod(socketPath, 0o600);
    timer = setTimeout(close, TTL);
    timer.unref();
    return { handle: { ...target, socketPath, token }, close, get closed() { return closed; } };
  } catch (error) { close(); throw error; }
}

async function routeRequest(route, type, text, requestId) {
  const sends = type === "send" || type === "dispatch";
  const tracked = type === "dispatch" || type === "dispatchStatus";
  if (!targetValid(route) || !tokenValid(route.token) || typeof route.socketPath !== "string" ||
      !["status", "send", "dispatch", "dispatchStatus"].includes(type) || (sends && !validText(text)) || (tracked && !validId(requestId))) return { status: "invalid" };
  try {
    if (process.platform === "win32") {
      if (!route.socketPath.startsWith(WINDOWS_PIPE) ||
          !tokenValid(route.socketPath.slice(WINDOWS_PIPE.length))) return { status: "invalid" };
    } else {
      const parent = await fs.realpath(os.tmpdir());
      const directory = path.dirname(route.socketPath);
      if (path.dirname(directory) !== parent || !/^celestai-route-[A-Za-z0-9]+$/.test(path.basename(directory)) ||
          path.basename(route.socketPath) !== "chat.sock") return { status: "invalid" };
      const [dir, socket] = await Promise.all([fs.lstat(directory), fs.lstat(route.socketPath)]);
      const uid = process.getuid();
      if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0 ||
          !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0) return { status: "unavailable" };
    }
    const payload = JSON.stringify({ token: route.token, cwd: route.cwd, threadId: route.threadId, type, ...(sends ? { text } : {}), ...(tracked ? { requestId } : {}) }) + "\n";
    if (Buffer.byteLength(payload) > MAX_BYTES) return { status: "invalid" };
    return await new Promise(resolve => {
      const connection = net.createConnection(route.socketPath);
      let sent = false, done = false, bytes = 0, chunks = [];
      const finish = result => { if (done) return; done = true; connection.destroy(); resolve(result); };
      const failure = () => finish({ status: sent && sends ? "uncertain" : "unavailable" });
      connection.setTimeout(TIMEOUT, failure);
      connection.once("connect", () => { sent = true; connection.write(payload); });
      connection.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) return failure();
        chunks.push(chunk);
        if (!chunk.includes(10)) return;
        try { finish(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { failure(); }
      });
      connection.once("error", failure);
      connection.once("close", failure);
      connection.once("end", failure);
    });
  } catch { return { status: "unavailable" }; }
}

module.exports = { createRoute, routeRequest };
