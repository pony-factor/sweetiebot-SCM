"use strict";

const assert = require("node:assert/strict");
const { createCodexLifecycle } = require("../../extension/codex/experimental-sidebar-lifecycle");
const { createClaudeAdapter } = require("../../extension/claude/adapter");
const { createAntigravityAdapter } = require("../../extension/antigravity/adapter");
const { createReceiptStore } = require("../../extension/agents/receipts");
const { sessionKey } = require("../../extension/agents/contract");

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function main() {
  const id = "22222222-2222-4222-8222-222222222222";
  const cl = { provider: "claude", accountScope: "account", cwd: "/work/claude",
    sessionId: "11111111-1111-4111-8111-111111111111" };
  const ag = { ...cl, provider: "antigravity", cwd: "/work/antigravity" };
  const records = new Map(), allowed = new Set([sessionKey(cl), sessionKey(ag)]);
  const authorized = identity => allowed.has(sessionKey(identity));
  const storage = { get: key => records.get(key), async update(key, value) { records.set(key, value); } };
  const receipts = createReceiptStore({ storage, authorized });
  const clReady = gate(), clRelease = gate(), agReady = gate(), agRelease = gate();
  const events = [], cancellations = [];
  let opens = 0;
  const observe = event => {
    if (event.type === "terminal") assert.equal(receipts.read(event.identity).status, event.status);
    events.push(event);
  };
  const clOptions = { authorized, receipts, onEvent: observe, prepareRuntime: async () => {
    opens++;
    return { cwd: "/isolated/claude", accountScope: cl.accountScope, cliVersion: "fixture",
      env: { ANTHROPIC_API_KEY: "fixture-only" },
      async *query({ options }) {
        yield { type: "system", subtype: "init", session_id: cl.sessionId, cwd: "/isolated/claude",
          apiKeySource: "ANTHROPIC_API_KEY", permissionMode: "dontAsk", claude_code_version: "fixture",
          model: "fixture", tools: [], mcp_servers: [], plugins: [], skills: [] };
        yield { type: "stream_event", session_id: cl.sessionId, parent_tool_use_id: null,
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Claude" } } };
        clReady.resolve(options.abortController);
        await clRelease.promise;
        yield { type: "result", session_id: cl.sessionId, subtype: "success", is_error: false, permission_denials: [] };
      },
      async dispose() {}
    };
  } };
  const agOptions = { authorized, receipts, onEvent: observe, prepareRuntime: async (_identity, handlers) => {
    opens++;
    return { cwd: "/isolated/antigravity", accountScope: ag.accountScope, agentVersion: "fixture",
      async request(method) {
        if (method === "initialize") return { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "fixture" } };
        if (method === "session/new") return { sessionId: ag.sessionId };
        if (method !== "session/prompt") throw Error("Unexpected method");
        handlers.notification("session/update", { sessionId: ag.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Antigravity" } } });
        agReady.resolve();
        return agRelease.promise;
      },
      notify(method, params) { cancellations.push([method, params.sessionId]); },
      async dispose() {}
    };
  } };
  let sequence = 0;
  const codex = createCodexLifecycle("/work/codex", cl.sessionId, () => "codex-" + (++sequence));
  const claude = createClaudeAdapter(clOptions), antigravity = createAntigravityAdapter(agOptions);
  assert.equal(opens, 0);
  assert.equal(claude.discover().available, false);
  assert.equal(antigravity.discover().available, false);
  assert.equal(codex.reserve(), true);
  assert.equal(codex.admit(id), true);
  const cp = claude.submit(cl, id, "fixture Claude"), ap = antigravity.submit(ag, id, "fixture Antigravity");
  // Fail immediately if either adapter returns before its fixture reaches the gate.
  const controller = await Promise.race([clReady.promise, cp.then(() => { throw Error("Claude not ready"); })]);
  await Promise.race([agReady.promise, ap.then(() => { throw Error("Antigravity not ready"); })]);
  try {
    assert.equal(opens, 2);
    assert.equal(codex.state(), "running");
    assert.equal(receipts.read(cl).status, "uncertain");
    assert.equal(receipts.read(ag).status, "uncertain");
    assert.equal(claude.cancel(ag, id).status, "not-admitted");
    assert.equal(antigravity.cancel(cl, id).status, "not-admitted");
    assert.equal(codex.text("stale", "ignored"), false);
    assert.equal(codex.text(id, "Codex"), true);
    assert.equal(antigravity.cancel(ag, id).status, "requested");
    assert.deepEqual(cancellations, [["session/cancel", ag.sessionId]]);
    assert.equal(controller.signal.aborted, false);
    agRelease.resolve({ stopReason: "cancelled" });
    assert.equal((await ap).status, "interrupted");
    assert.equal(receipts.read(ag).status, "interrupted");
    assert.equal(receipts.read(cl).status, "uncertain");
    allowed.delete(sessionKey(cl));
    assert.equal(claude.cancel(cl, id).status, "not-admitted");
    assert.equal(controller.signal.aborted, false);
    assert.equal(receipts.read(cl).status, "unavailable");
    clRelease.resolve();
    assert.equal((await cp).status, "uncertain");
    assert.equal(controller.signal.aborted, true);
    assert.equal(codex.state(), "running");
    assert.equal(codex.complete(id, "completed"), true);
    assert.deepEqual(events.map(e => [e.identity.provider, e.type, e.text || e.status]).sort(), [
      ["claude", "text", "Claude"], ["antigravity", "text", "Antigravity"], ["antigravity", "terminal", "interrupted"]
    ].sort());
    allowed.add(sessionKey(cl));
    const restored = createReceiptStore({ storage, authorized });
    assert.equal(restored.read(cl).status, "uncertain");
    assert.equal(restored.read(ag).status, "interrupted");
    assert.equal(restored.read({ ...cl, cwd: "/other" }).status, "unavailable");
    assert.equal((await createClaudeAdapter({ ...clOptions, receipts: restored }).submit(cl, id, "replay")).status, "not-admitted");
    assert.equal((await createAntigravityAdapter({ ...agOptions, receipts: restored }).submit(ag, id, "replay")).status, "not-admitted");
    assert.equal(opens, 2);
    assert.equal(JSON.stringify([...records]).includes("fixture-only"), false);
    assert.equal(JSON.stringify([...records]).includes("fixture Claude"), false);
  } finally {
    clRelease.resolve();
    agRelease.resolve({ stopReason: "cancelled" });
    await Promise.allSettled([cp, ap]);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
