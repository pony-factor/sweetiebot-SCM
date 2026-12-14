"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Only inspect a fixed, extension-owned staging layout, never the workspace,
// PATH, user shell, provider credential stores, or a package's executable code.
// Presence is not provenance, version verification, or permission verification.
const runtimeCandidates = Object.freeze({
  claude: Object.freeze(["claude", "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"]),
  antigravity: Object.freeze(["antigravity", "agy"])
});

function inspectRuntime(provider, root, stat = fs.lstatSync, platform = process.platform) {
  if (!Object.hasOwn(runtimeCandidates, provider)) return "unsupported";
  if (typeof root !== "string" || !path.isAbsolute(root)) return "not-configured";
  const parts = [...runtimeCandidates[provider]];
  if (provider === "antigravity" && platform === "win32") parts[parts.length - 1] = "agy.exe";
  try {
    let candidate = path.join(root, "agent-runtimes");
    const base = stat(candidate);
    if (base.isSymbolicLink() || !base.isDirectory()) return "unverified";
    for (let index = 0; index < parts.length; index++) {
      candidate = path.join(candidate, parts[index]);
      const info = stat(candidate);
      if (info.isSymbolicLink()) return "unverified";
      if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return "unverified";
    }
    return "present-unverified";
  } catch (error) {
    return error?.code === "ENOENT" ? "missing" : "unverified";
  }
}

function runtimeDetail(provider, state) {
  const name = provider === "claude" ? "Claude SDK" : "Antigravity CLI";
  if (state === "present-unverified") return "Unavailable: staged " + name + " found; version, isolation, and policy are unverified.";
  if (state === "missing") return "Unavailable: no staged " + name + "; reviewed runtime setup is pending.";
  return "Unavailable: " + name + " runtime and policy validation are pending.";
}

module.exports = { inspectRuntime, runtimeDetail };
