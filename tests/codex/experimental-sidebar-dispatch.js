"use strict";

const assert = require("node:assert/strict");
const { createDispatchLedger } = require("../../extension/codex/experimental-sidebar-dispatch");

async function main() {
  const data = new Map(), sent = [];
  let cwd = "/worktree", failSave = false, failAfterSend = false;
  let resolveSend;
  const state = {
    get: key => data.get(key),
    async update(key, value) {
      if (failSave) { failSave = false; throw Error("Storage failed"); }
      data.set(key, JSON.parse(JSON.stringify(value)));
    }
  };
  const a = { cwd, threadId: "thread-a", activity: "ready", writeMode: false, queuedCount: 0, recoveryRequired: false };
  const b = { ...a, threadId: "thread-b" };
  const backend = {
    workspace: () => cwd, sessions: () => [a, b],
    canRoute: id => [a, b].some(s => s.threadId === id && !s.writeMode),
    async send(id, text) {
      sent.push({ id, text });
      if (failAfterSend) failSave = true;
      return new Promise(resolve => { resolveSend = resolve; });
    }
  };
  const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const target = (requestId, threadId = a.threadId) => ({ cwd: "/worktree", threadId, requestId });
  let ledger = createDispatchLedger(state, backend);
  const request = target("task-001");
  failSave = true;
  assert.equal((await ledger.dispatch(request, "Do not send")).status, "storage-unavailable");
  assert.equal(sent.length, 0);
  a.queuedCount = 1;
  assert.equal((await ledger.dispatch(request, "Do not overtake")).status, "not-admitted");
  a.queuedCount = 0;
  const pending = ledger.dispatch(request, "User-authorized prompt");
  await settle();
  assert.equal(sent.length, 1);
  assert.equal((await ledger.status(request)).status, "reserved");
  assert.equal((await ledger.dispatch(request, "Duplicate")).status, "existing");
  assert.equal((await ledger.dispatch(target("task-002"), "Another")).status, "review-required");
  assert.ok(!JSON.stringify([...data]).includes("User-authorized prompt"));
  resolveSend({ status: "admitted", threadId: a.threadId, turnId: "turn-a" });
  assert.equal((await pending).receipt.turnId, "turn-a");
  await ledger.observe(cwd, b.threadId, { turnId: "turn-a", status: "completed" });
  await ledger.observe(cwd, a.threadId, { turnId: "old-turn", status: "completed" });
  assert.equal((await ledger.status(request)).status, "admitted");
  await ledger.observe(cwd, a.threadId, { turnId: "turn-a", status: "completed" });
  const completed = await ledger.status(request);
  assert.equal(completed.status, "terminal");
  assert.equal(completed.receipt.completion, "completed");
  assert.ok(!("merged" in completed.receipt));
  assert.equal((await ledger.dispatch(request, "Duplicate after completion")).status, "existing");

  // A lost post-admission write leaves the durable reservation behind.
  failAfterSend = true;
  const lost = target("task-003");
  const sending = ledger.dispatch(lost, "Uncertain request");
  await settle();
  resolveSend({ status: "admitted", threadId: a.threadId, turnId: "turn-lost" });
  assert.equal((await sending).status, "uncertain");
  failAfterSend = false;
  ledger = createDispatchLedger(state, backend);
  assert.equal((await ledger.status(lost)).status, "uncertain");
  assert.equal((await ledger.dispatch(lost, "Never replay")).status, "existing");
  assert.equal((await ledger.dispatch(target("task-004"), "Wait for review")).status, "review-required");
  a.recoveryRequired = true;
  assert.equal((await ledger.review(lost)).status, "not-admitted");
  a.recoveryRequired = false;
  assert.equal((await ledger.review(lost)).status, "reviewed");
  assert.equal((await ledger.dispatch(lost, "Still never replay")).status, "existing");

  const next = target("task-004");
  const inflight = ledger.dispatch(next, "Next task");
  await settle();
  assert.equal((await ledger.review(next)).status, "not-admitted");
  await ledger.invalidate(cwd, [a.threadId]);
  resolveSend({ status: "admitted", threadId: a.threadId, turnId: "after-account-change" });
  assert.equal((await inflight).status, "uncertain");
  await ledger.observe(cwd, a.threadId, { turnId: "after-account-change", status: "completed" });
  assert.equal((await ledger.status(next)).status, "uncertain");

  const independent = target("task-004", b.threadId);
  const mutable = { ...independent };
  const other = ledger.dispatch(mutable, "Independent");
  mutable.threadId = a.threadId;
  await settle();
  assert.equal(sent.at(-1).id, b.threadId);
  await ledger.observe(cwd, b.threadId, { turnId: "turn-b", status: "interrupted" });
  b.lastCompletion = { turnId: "later-turn", status: "completed" };
  resolveSend({ status: "admitted", threadId: b.threadId, turnId: "turn-b" });
  assert.equal((await other).receipt.completion, "interrupted");
  cwd = "/other";
  assert.equal((await ledger.status(independent)).status, "unavailable");
  assert.equal(sent.length, 4);
  console.log("CelestAI tracked dispatcher receipt regression checks passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
