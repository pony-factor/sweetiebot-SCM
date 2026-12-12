"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const { createRoute, routeRequest } = require("../../extension/codex/experimental-sidebar-routing");

async function sendFromOtherProcess(route, text) {
  const program = 'let input = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", async () => { const { route, text } = JSON.parse(input); console.log(JSON.stringify(await require(process.argv[1]).routeRequest(route, "send", text))); });';
  const child = spawn(process.execPath, ["-e", program, require.resolve("../../extension/codex/experimental-sidebar-routing")], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => output += chunk);
  child.stderr.on("data", chunk => errors += chunk);
  child.stdin.end(JSON.stringify({ route, text }));
  const [code] = await once(child, "close");
  assert.equal(code, 0, errors);
  return JSON.parse(output);
}

async function main() {
  if (process.platform === "win32") return;
  let available = true;
  const received = [];
  const route = await createRoute({ cwd: "/trusted/workspace", threadId: "thread-a" }, {
    available: () => available,
    status: () => ({ status: "ok", session: { threadId: "thread-a", activity: "ready" } }),
    send: async text => { received.push(text); return { status: "admitted", threadId: "thread-a", turnId: "turn-a" }; }
  });
  try {
    const stat = await fs.lstat(route.handle.socketPath);
    assert.ok(stat.isSocket());
    assert.equal(stat.mode & 0o077, 0);
    assert.deepEqual(await sendFromOtherProcess(route.handle, "A separate process"), { status: "admitted", threadId: "thread-a", turnId: "turn-a" });
    assert.deepEqual(received, ["A separate process"]);
    assert.equal((await routeRequest(route.handle, "status")).session.threadId, "thread-a");
    for (const bad of [
      { ...route.handle, token: "0".repeat(64) },
      { ...route.handle, cwd: "/other/workspace" },
      { ...route.handle, threadId: "thread-b" }
    ]) assert.equal((await routeRequest(bad, "send", "Do not submit")).status, "unavailable");
    assert.equal((await routeRequest(route.handle, "cancel")).status, "invalid");
    available = false;
    assert.equal((await routeRequest(route.handle, "send", "Do not submit")).status, "unavailable");
    assert.equal(received.length, 1);
  } finally { route.close(); }
  assert.equal((await routeRequest(route.handle, "send", "Expired")).status, "unavailable");
  console.log("Local CelestAI route regression checks passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
