"use strict";

const assert = require("node:assert/strict");
const { createAntigravityAdapter: createAdapter } = require("../../extension/antigravity/adapter");
const { createReceiptStore } = require("../../extension/agents/receipts");
const memory = () => { const values = new Map(); return { get: key => values.get(key), async update(key, value) { values.set(key, value); } }; };
const createAntigravityAdapter = (options = {}) => createAdapter({ receipts: createReceiptStore({ storage: memory(), authorized: () => true }), ...options });
const scope = { provider: "antigravity", accountScope: "opaque", cwd: "/work", sessionId: "host-session" };
const wire = "agent-session", id = "request";
const init = { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.5.2" } };
const update = (sessionId = wire) => ({ sessionId, update: {
  sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" }
} });

async function main() {
  let events = [], calls = [], disposals = 0, allowed = true, prepared = 0;
  const make = (run, initialization = init, runtimeScope = scope.accountScope, receipts = createReceiptStore({ storage: memory(), authorized: () => true })) => createAntigravityAdapter({
    receipts,
    authorized: () => allowed, onEvent: e => events.push(e),
    prepareRuntime: async (identity, handlers) => {
      prepared++;
      return { cwd: "/isolated", accountScope: runtimeScope, agentVersion: "1.5.2",
        async request(method, params) {
          calls.push([method, params]);
          if (method === "initialize") return initialization;
          if (method === "session/new") return { sessionId: wire };
          if (method === "session/prompt") return run(handlers);
          throw Error("Unexpected method");
        },
        notify(method, params) { calls.push([method, params]); },
        async dispose() { disposals++; }
      };
    }
  });
  assert.equal((await createAntigravityAdapter().submit(scope, id, "prompt")).status, "not-admitted");
  const option = currentValue => ({ configOptions: [{ id: "model", category: "model", type: "select",
    currentValue, options: [{ value: "default" }, { value: "selected" }] }] });
  const select = (response, authRequired = false) => {
    const methods = [];
    const adapter = createAntigravityAdapter({ authorized: () => true, onEvent() {},
      prepareRuntime: async () => ({ cwd: "/isolated", accountScope: scope.accountScope, agentVersion: "1.5.2",
        async request(method, params) {
          methods.push(method);
          if (method === "initialize") return init;
          if (method === "session/new") {
            if (authRequired) throw Object.assign(Error("authentication required"), { code: -32000 });
            return { sessionId: wire, ...option("default") };
          }
          if (method === "session/set_config_option") {
            assert.deepEqual(params, { sessionId: wire, configId: "model", value: "selected" });
            return response;
          }
          if (method === "session/prompt") return { stopReason: "end_turn" };
          throw Error("Unexpected method");
        }, notify() {}, async dispose() {}
      })
    });
    return { adapter, methods };
  };
  const selected = select(option("selected"));
  assert.equal((await selected.adapter.submit(scope, id, "prompt", "selected")).status, "completed");
  assert.deepEqual(selected.methods, ["initialize", "session/new", "session/set_config_option", "session/prompt"]);
  const unconfirmed = select(option("default"));
  assert.equal((await unconfirmed.adapter.submit(scope, id, "prompt", "selected")).status, "not-admitted");
  assert.equal(unconfirmed.methods.includes("session/prompt"), false);
  const missing = select(option("selected"));
  assert.equal((await missing.adapter.submit(scope, id, "prompt", "unknown")).status, "not-admitted");
  assert.deepEqual(missing.methods, ["initialize", "session/new"]);
  const unauthenticated = select(null, true);
  assert.equal((await unauthenticated.adapter.submit(scope, id, "prompt")).status, "authentication-required");
  assert.deepEqual(unauthenticated.methods, ["initialize", "session/new"]);
  const good = make(h => { h.notification("session/update", update()); return { stopReason: "end_turn" }; });
  assert.equal(good.discover().available, false);
  assert.equal(prepared, 0);
  allowed = false;
  assert.equal((await good.submit(scope, id, "prompt")).status, "not-admitted");
  assert.equal(prepared, 0);
  allowed = true;
  assert.equal((await good.submit(scope, id, "prompt")).status, "completed");
  assert.equal(disposals, 1);
  assert.deepEqual(calls.map(c => c[0]), ["initialize", "session/new", "session/prompt"]);
  assert.deepEqual(calls[0][1].clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.deepEqual(calls[1][1], { cwd: "/isolated", mcpServers: [] });
  assert.deepEqual(calls[2][1], { sessionId: wire, prompt: [{ type: "text", text: "prompt" }] });
  assert.deepEqual(events.map(e => [e.type, e.text || e.status]), [["text", "Hello"], ["terminal", "completed"]]);
  assert.equal(events[0].identity.sessionId, scope.sessionId);
  assert.equal((await good.submit(scope, id, "again")).status, "not-admitted");
  for (const version of [2, 0]) {
    calls = [];
    assert.equal((await make(() => {}, { ...init, protocolVersion: version }).submit(scope, id, "prompt")).status, "not-admitted");
    assert.deepEqual(calls.map(c => c[0]), ["initialize"]);
  }
  calls = [];
  assert.equal((await make(() => {}, init, "different").submit(scope, id, "prompt")).status, "not-admitted");
  assert.equal(calls.length, 0);
  for (const run of [
    h => { h.notification("session/update", update("wrong")); return { stopReason: "end_turn" }; },
    h => { assert.deepEqual(h.request("session/request_permission", { sessionId: wire }), { outcome: { outcome: "cancelled" } }); return { stopReason: "end_turn" }; },
    h => { h.notification("session/update", { sessionId: wire, update: { sessionUpdate: "tool_call" } }); return { stopReason: "end_turn" }; },
    () => ({ stopReason: "max_tokens" }),
    () => { throw Error("deadline"); }
  ]) {
    events = [];
    const bad = make(run);
    assert.equal((await bad.submit(scope, id, "prompt")).status, "uncertain");
    assert.equal(events.some(e => e.type === "terminal"), false);
    assert.equal((await bad.submit(scope, id, "retry")).status, "not-admitted");
  }
  const shared = createReceiptStore({ storage: memory(), authorized: () => true });
  assert.equal((await make(() => { throw Error("lost"); }, init, scope.accountScope, shared).submit(scope, id, "prompt")).status, "uncertain");
  assert.equal(shared.read(scope).status, "uncertain");
  const beforeReplay = prepared;
  assert.equal((await make(() => {}, init, scope.accountScope, shared).submit(scope, id, "replay")).status, "not-admitted");
  assert.equal(prepared, beforeReplay);
  let ready, finish;
  const started = new Promise(resolve => { ready = resolve; });
  const hold = new Promise(resolve => { finish = resolve; });
  events = []; calls = [];
  const cancelable = make(async () => { ready(); return hold; });
  const pending = cancelable.submit(scope, id, "prompt");
  await started;
  assert.equal(cancelable.cancel({ ...scope, accountScope: "other" }, id).status, "not-admitted");
  assert.equal(cancelable.cancel(scope, "other").status, "not-admitted");
  assert.equal(cancelable.cancel(scope, id).status, "requested");
  assert.deepEqual(calls.at(-1), ["session/cancel", { sessionId: wire }]);
  assert.equal(events.length, 0);
  assert.equal(cancelable.cancel(scope, id).status, "not-admitted");
  finish({ stopReason: "cancelled" });
  assert.equal((await pending).status, "interrupted");
  assert.equal(events.at(-1).status, "interrupted");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
