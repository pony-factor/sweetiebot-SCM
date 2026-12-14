"use strict";

const assert = require("node:assert/strict");
const { createProviderRegistry, createExternalConversations } = require("../../extension/agents/registry");
const { createReceiptStore } = require("../../extension/agents/receipts");

async function main() {
  let cwd = "/trusted/worktree", selection, launches = 0, notices = [], picks = 0;
  const registry = createProviderRegistry({
    workspace: () => cwd,
    pick: async entries => {
      picks++;
      assert.deepEqual(entries.map(entry => [entry.id, entry.available]), [
        ["codex", true], ["claude", false], ["antigravity", false]
      ]);
      return typeof selection === "function" ? selection(entries) : entries.find(entry => entry.id === selection);
    },
    notify: message => notices.push(message),
    openCodex: async () => ++launches
  });
  assert.equal(launches, 0);
  assert.equal(picks, 0);
  await registry.openNew();
  assert.equal(launches, 0);
  for (const provider of ["claude", "antigravity"]) {
    selection = provider;
    await registry.openNew();
    assert.equal(launches, 0);
  }
  assert.equal(notices.length, 2);
  selection = () => ({ id: "unknown", available: true });
  await registry.openNew();
  selection = () => ({ id: "claude", available: true });
  await registry.openNew();
  assert.equal(launches, 0);
  selection = "codex";
  cwd = null;
  const before = picks;
  await registry.openNew();
  assert.equal(picks, before);
  cwd = "/trusted/worktree";
  let finish;
  selection = () => new Promise(resolve => { finish = resolve; });
  const pending = registry.openNew();
  await registry.openNew();
  cwd = "/different/worktree";
  finish({ id: "codex" });
  await pending;
  assert.equal(launches, 0);
  selection = "codex";
  assert.equal(await registry.openNew(), 1);
  assert.equal(launches, 1);
  let allow = false, calls = 0, releases = 0, accepted = [];
  const storage = new Map();
  const host = {
    available: id => ["claude", "antigravity"].includes(id),
    async open(provider, cwd, sessionId) {
      calls++;
      const authorized = scope => scope.provider === provider && scope.cwd === cwd && scope.sessionId === sessionId && scope.accountScope === "fixture";
      return {
        accountScope: "fixture", authorized,
        async listModels() { return ["fixture", "other"]; },
        receipts: createReceiptStore({ authorized, storage: { get: key => storage.get(key), async update(key, value) { storage.set(key, value); } } }),
        async prepareRuntime(_identity, handlers) {
          if (provider === "claude") return { cwd: "/isolated", cliVersion: "fixture", accountScope: "fixture", env: { ANTHROPIC_API_KEY: "fixture-only" },
            async supportedModels() { return [{ value: "fixture" }]; },
            async *query({ options }) {
              assert.equal(options.model, "fixture");
              yield { type: "system", subtype: "init", session_id: sessionId, cwd: "/isolated", apiKeySource: "ANTHROPIC_API_KEY",
                permissionMode: "dontAsk", claude_code_version: "fixture", model: "fixture", tools: [], mcp_servers: [], plugins: [], skills: [] };
              yield { type: "result", session_id: sessionId, subtype: "success", is_error: false, permission_denials: [], result: "Claude reply" };
            }, async dispose() {} };
          return { cwd: "/isolated", agentVersion: "fixture", accountScope: "fixture",
            async request(method) {
              if (method === "initialize") return { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "fixture" } };
              if (method === "session/new") return { sessionId: "wire", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "fixture", options: [{ value: "fixture" }] }] };
              if (method === "session/prompt") {
                handlers.notification("session/update", { sessionId: "wire", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Antigravity reply" } } });
                return { stopReason: "end_turn" };
              }
              throw Error("unexpected");
            }, notify() {}, async dispose() {} };
        },
        release() { releases++; }
      };
    }
  };
  const external = createExternalConversations({ host, workspace: () => cwd, confirm: async () => allow,
    render() {}, pickModel: async (_label, choices) => choices.find(item => item.value === "fixture"),
    accepted: (key, text) => accepted.push([key, text]) });
  const disabled = createExternalConversations({ workspace: () => cwd, confirm: async () => true, render() {}, accepted() {} });
  assert.equal(disabled.available("claude"), false);
  assert.equal(await disabled.open("claude", cwd), undefined);
  assert.equal(await external.open("claude", cwd), undefined);
  assert.equal(calls, 0);
  allow = true;
  const picker = createProviderRegistry({ workspace: () => cwd, external, pick: async entries => entries.find(e => e.id === selection),
    notify() {}, openCodex: () => { throw Error("wrong provider"); } });
  selection = "claude";
  const cl = await picker.openNew();
  selection = "antigravity";
  const ag = await picker.openNew();
  assert.equal(calls, 2);
  assert.deepEqual(external.state().map(t => [t.provider, t.canSend]), [["claude", true], ["antigravity", true]]);
  assert.equal(external.state().every(t => t.canSelectModel), true);
  await external.handle({ type: "model", key: cl, value: "untrusted" });
  await external.handle({ type: "model", key: ag });
  assert.deepEqual(external.state().map(t => t.model), ["fixture", "fixture"]);
  await Promise.all([external.handle({ type: "send", key: cl, text: "one" }), external.handle({ type: "send", key: ag, text: "two" })]);
  assert.deepEqual(external.state().map(t => [t.provider, t.messages.map(m => m.text), t.canSend]), [
    ["claude", ["one", "Claude reply"], false], ["antigravity", ["two", "Antigravity reply"], false]]);
  assert.equal(accepted.length, 2);
  assert.equal(releases, 2);
  await external.handle({ type: "send", key: cl, text: "replay" });
  assert.equal(external.state()[0].messages.length, 2);
  external.stopAll();
  assert.equal(external.size(), 0);
  assert.equal(releases, 2);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
