"use strict";

const assert = require("node:assert/strict");
const { createProviderRegistry } = require("../../extension/agents/registry");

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
}

main().catch(error => { console.error(error); process.exitCode = 1; });
