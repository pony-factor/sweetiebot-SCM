"use strict";

const assert = require("node:assert/strict");
const { createClaudeAdapter: createAdapter } = require("../../extension/claude/adapter");
const { createReceiptStore } = require("../../extension/agents/receipts");
const memory = () => { const values = new Map(); return { get: key => values.get(key), async update(key, value) { values.set(key, value); } }; };
const createClaudeAdapter = (options = {}) => createAdapter({ receipts: createReceiptStore({ storage: memory(), authorized: () => true }), ...options });
const { textOnlyOptions } = require("../../extension/claude/transport");

const scope = { provider: "claude", accountScope: "opaque-account", cwd: "/work",
  sessionId: "11111111-1111-4111-8111-111111111111" };
const id = "22222222-2222-4222-8222-222222222222";
const init = { type: "system", subtype: "init", session_id: scope.sessionId, cwd: "/isolated",
  apiKeySource: "ANTHROPIC_API_KEY", permissionMode: "dontAsk", claude_code_version: "fixture",
  model: "fixture-model", tools: [], mcp_servers: [], plugins: [], skills: [] };
const delta = { type: "stream_event", session_id: scope.sessionId, parent_tool_use_id: null,
  event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } } };
const result = { type: "result", session_id: scope.sessionId, subtype: "success",
  is_error: false, permission_denials: [], result: "Hello" };

async function main() {
  assert.equal((await createClaudeAdapter().submit(scope, id, "prompt")).status, "not-admitted");
  let calls = 0, disposals = 0, allowed = true, events = [], seenOptions, seenPrompt;
  const runtime = (messages) => async () => ({
    cwd: "/isolated", cliVersion: "fixture", accountScope: scope.accountScope, env: { ANTHROPIC_API_KEY: "fixture-only" },
    async *query({ prompt, options }) {
      calls++; seenOptions = options;
      for await (const value of prompt) seenPrompt = value;
      for (const value of messages) yield value;
    },
    async dispose() { disposals++; }
  });
  const selectedRuntime = async () => ({ ...await runtime([init, delta, result])(),
    supportedModels: async () => [{ value: "fixture-model" }] });
  const selected = createClaudeAdapter({ prepareRuntime: selectedRuntime, authorized: () => true, onEvent() {} });
  assert.equal((await selected.submit(scope, id, "prompt", "fixture-model")).status, "completed");
  assert.equal(seenOptions.model, "fixture-model");
  const rejected = createClaudeAdapter({ prepareRuntime: selectedRuntime, authorized: () => true, onEvent() {} });
  const beforeRejected = calls;
  assert.equal((await rejected.submit(scope, id, "prompt", "unknown")).status, "not-admitted");
  assert.equal(calls, beforeRejected);
  calls = 0; disposals = 0;
  const adapter = createClaudeAdapter({ prepareRuntime: runtime([init, delta, result]), authorized: () => allowed, onEvent: event => events.push(event) });
  assert.equal(adapter.discover().available, false);
  assert.equal(calls, 0);
  allowed = false;
  assert.equal((await adapter.submit(scope, id, "prompt")).status, "not-admitted");
  assert.equal(calls, 0);
  allowed = true;
  assert.equal((await adapter.submit(scope, id, "prompt")).status, "completed");
  assert.equal(calls, 1);
  assert.equal(disposals, 1);
  assert.equal(seenPrompt.uuid, id);
  assert.equal(seenPrompt.client_composed, true);
  assert.deepEqual(seenOptions.tools, []);
  assert.deepEqual(seenOptions.disallowedTools, ["*"]);
  assert.deepEqual(seenOptions.settingSources, []);
  assert.equal(seenOptions.strictMcpConfig, true);
  assert.equal(seenOptions.persistSession, false);
  assert.equal((await seenOptions.canUseTool()).behavior, "deny");
  assert.equal((await seenOptions.hooks.PreToolUse[0].hooks[0]()).hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(events.map(e => [e.type, e.text || e.status]), [["text","Hello"],["terminal","completed"]]);
  assert.equal((await adapter.submit(scope, id, "repeat")).status, "not-admitted");
  for (const messages of [[{ ...init, tools: ["Read"] }], [{ ...init, apiKeySource: "none" }], [init, { ...delta, session_id: "wrong" }], [init, delta], [init, result, delta]]) {
    events = [];
    const bad = createClaudeAdapter({ prepareRuntime: runtime(messages), authorized: () => true, onEvent: e => events.push(e) });
    assert.equal((await bad.submit(scope, id, "prompt")).status, "uncertain");
    assert.equal(events.some(e => e.type === "terminal"), false);
    assert.equal((await bad.submit(scope, id, "retry")).status, "not-admitted");
  }
  const shared = createReceiptStore({ storage: memory(), authorized: () => true });
  const durableOptions = { receipts: shared, prepareRuntime: runtime([init, delta]), authorized: () => true, onEvent() {} };
  assert.equal((await createClaudeAdapter(durableOptions).submit(scope, id, "prompt")).status, "uncertain");
  assert.equal(shared.read(scope).status, "uncertain");
  const beforeReplay = calls;
  assert.equal((await createClaudeAdapter(durableOptions).submit(scope, id, "replay")).status, "not-admitted");
  assert.equal(calls, beforeReplay);
  const noWrite = createReceiptStore({ storage: { get() {}, async update() { throw Error("disk"); } }, authorized: () => true });
  assert.equal((await createClaudeAdapter({ ...durableOptions, receipts: noWrite }).submit(scope, id, "prompt")).status, "not-admitted");
  assert.equal(calls, beforeReplay);
  let unblock, ready;
  const started = new Promise(resolve => { ready = resolve; });
  const hold = new Promise(resolve => { unblock = resolve; });
  const cancelable = createClaudeAdapter({ authorized: () => true, onEvent() {},
    prepareRuntime: async () => ({ cwd: "/isolated", accountScope: scope.accountScope, cliVersion: "fixture",
      env: { ANTHROPIC_API_KEY: "fixture-only" }, async dispose() {},
      async *query({ options }) { yield init; ready(options.abortController); await hold; }
    })
  });
  const pending = cancelable.submit(scope, id, "prompt");
  const controller = await started;
  assert.equal(cancelable.cancel({ ...scope, accountScope: "other" }, id).status, "not-admitted");
  assert.equal(controller.signal.aborted, false);
  assert.equal(cancelable.cancel(scope, id).status, "requested");
  assert.equal(controller.signal.aborted, true);
  assert.equal(cancelable.cancel(scope, id).status, "not-admitted");
  unblock();
  assert.equal((await pending).status, "uncertain");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
