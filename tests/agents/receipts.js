"use strict";
const assert = require("node:assert/strict");
const { createReceiptStore } = require("../../extension/agents/receipts");
const scope = { provider: "claude", accountScope: "account", cwd: "/work", sessionId: "same" };
function memory() {
  const records = new Map();
  return { records, get: key => records.get(key), async update(key, value) { records.set(key, JSON.parse(JSON.stringify(value))); } };
}
async function main() {
  const storage = memory();
  let allowed = true;
  const options = { storage, authorized: () => allowed };
  const a = createReceiptStore(options), b = createReceiptStore(options);
  assert.equal(a.read(scope).status, "empty");
  const first = a.reserve({ ...scope, credential: "never-store" }, "request");
  assert.equal(await b.reserve(scope, "other"), false);
  assert.equal(await first, true);
  assert.deepEqual(b.read(scope), { requestId: "request", status: "uncertain" });
  assert.equal(await b.reserve(scope, "request"), false);
  assert.equal(await b.reserve(scope, "different"), false);
  assert.equal(await b.complete(scope, "different", "completed"), false);
  for (const other of [{ ...scope, provider: "codex" }, { ...scope, provider: "antigravity" },
    { ...scope, accountScope: "other" }, { ...scope, cwd: "/other" }, { ...scope, sessionId: "other" }]) {
    assert.equal(b.read(other).status, "empty");
    assert.equal(await b.reserve(other, "request"), true);
  }
  allowed = false;
  assert.equal(a.read(scope).status, "unavailable");
  assert.equal(await a.complete(scope, "request", "completed"), false);
  allowed = true;
  assert.equal(await a.complete(scope, "request", "completed"), true);
  assert.deepEqual(createReceiptStore(options).read(scope), { requestId: "request", status: "completed" });
  assert.equal(await b.reserve(scope, "new"), false);
  assert.equal(await b.complete(scope, "request", "failed"), false);
  assert.equal(JSON.stringify([...storage.records]).includes("never-store"), false);
  const corrupt = memory(), c = createReceiptStore({ storage: corrupt, authorized: () => true });
  assert.equal(await c.reserve(scope, "request"), true);
  corrupt.records.set([...corrupt.records.keys()][0], { version: 2 });
  assert.equal(c.read(scope).status, "uncertain");
  assert.equal(await c.reserve(scope, "new"), false);
  const failing = createReceiptStore({ storage: { get() {}, async update() { throw Error("disk"); } }, authorized: () => true });
  assert.equal(await failing.reserve(scope, "request"), false);
  assert.equal(failing.read(scope).status, "uncertain");
  assert.equal(await failing.reserve(scope, "new"), false);
  const ignored = createReceiptStore({ storage: { get() {}, async update() {} }, authorized: () => true });
  assert.equal(await ignored.reserve(scope, "request"), false);
  assert.equal(ignored.read(scope).status, "uncertain");
  const interrupted = memory();
  const revoking = createReceiptStore({ storage: { get: interrupted.get, async update(k,v) { await interrupted.update(k,v); allowed = false; } }, authorized: () => allowed });
  assert.equal(await revoking.reserve(scope, "request"), false);
  allowed = true;
  assert.equal(revoking.read(scope).status, "uncertain");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
