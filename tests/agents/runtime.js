"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { inspectRuntime, runtimeDetail } = require("../../extension/agents/runtime");
const { createProviderRegistry } = require("../../extension/agents/registry");

async function main() {
  const root = path.resolve("fixture-global-storage");
  const directories = new Set(["", "claude", "claude/node_modules", "claude/node_modules/@anthropic-ai",
    "claude/node_modules/@anthropic-ai/claude-agent-sdk", "antigravity"]);
  const files = new Set(["claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json", "antigravity/agy", "antigravity/agy.exe"]);
  let probes = 0, link = null;
  const stat = candidate => {
    probes++;
    const relative = path.relative(path.join(root, "agent-runtimes"), candidate).split(path.sep).join("/");
    if (!directories.has(relative) && !files.has(relative)) throw Object.assign(Error("missing"), { code: "ENOENT" });
    return { isSymbolicLink: () => relative === link, isDirectory: () => directories.has(relative), isFile: () => files.has(relative) };
  };
  assert.equal(inspectRuntime("unknown", root, stat), "unsupported");
  assert.equal(inspectRuntime("claude", "relative", stat), "not-configured");
  assert.equal(probes, 0);
  assert.equal(inspectRuntime("claude", root, stat), "present-unverified");
  assert.equal(inspectRuntime("antigravity", root, stat, "linux"), "present-unverified");
  assert.equal(inspectRuntime("antigravity", root, stat, "win32"), "present-unverified");
  files.delete("antigravity/agy");
  assert.equal(inspectRuntime("antigravity", root, stat, "linux"), "missing");
  link = "claude/node_modules";
  assert.equal(inspectRuntime("claude", root, stat), "unverified");
  link = null;
  assert.equal(inspectRuntime("claude", root, () => { throw Error("denied"); }), "unverified");
  assert.match(runtimeDetail("claude", "present-unverified"), /unverified/);
  let launches = 0, inspections = 0, picks = 0;
  const registry = createProviderRegistry({
    workspace: () => root, runtimeRoot: root,
    inspect(provider, location) { inspections++; return inspectRuntime(provider, location, stat, "linux"); },
    pick: async entries => {
      picks++;
      assert.equal(entries.find(x => x.id === "claude").available, false);
      assert.match(entries.find(x => x.id === "claude").detail, /found/);
      assert.match(entries.find(x => x.id === "antigravity").detail, /no staged/);
      return { id: "claude", available: true };
    },
    notify() {}, openCodex() { launches++; }
  });
  assert.equal(inspections, 0);
  await registry.openNew();
  assert.equal(picks, 1);
  assert.equal(inspections, 2);
  assert.equal(launches, 0);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
