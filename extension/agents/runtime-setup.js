"use strict";

const { inspectRuntime } = require("./runtime");
const { verifyRuntimeInventory } = require("./runtime-verification");

// Release candidates are informational, not approved dependency pins. A
// future reviewed change must ship a complete platform-specific inventory.
const candidates = Object.freeze({
  claude: Object.freeze({ label: "Claude Agent SDK", version: "0.3.346",
    source: "https://github.com/anthropics/claude-agent-sdk-typescript/releases",
    location: "claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json" }),
  antigravity: Object.freeze({ label: "Antigravity CLI", version: "1.5.30",
    source: "https://antigravity.google/docs/changelog/",
    location: "antigravity/agy (agy.exe on Windows)" })
});
const approvedInventories = Object.freeze([]);
const approvedPolicy = (provider, platform, arch) => approvedInventories.find(p =>
  p.provider === provider && p.platform === platform && p.arch === arch);

function createRuntimeSetup({ workspace, root, confirm, report, inspect = inspectRuntime,
  verify = verifyRuntimeInventory, policyFor = approvedPolicy,
  platform = process.platform, arch = process.arch }) {
  let reviewing = false;
  return async function review(provider) {
    if (!Object.hasOwn(candidates, provider) || reviewing) return { status: "unavailable" };
    const cwd = workspace();
    if (!cwd) return { status: "unavailable" };
    reviewing = true;
    try {
      const candidate = candidates[provider];
      const answer = await confirm(candidate.label + " is not available in this build. No provider was started.", {
        modal: true, detail: "Review optional runtime setup? This inspects local staged files only. " +
          "No download, installation, provider launch, or sign-in will occur."
      }, "Review runtime setup");
      if (answer !== "Review runtime setup" || workspace() !== cwd) return { status: "cancelled" };
      const presence = inspect(provider, root);
      const policy = policyFor(provider, platform, arch);
      const result = policy ? verify({ provider, root, platform, arch, policy }) : { status: "not-reviewed" };
      if (workspace() !== cwd) return { status: "cancelled" };
      await report(candidate.label + " runtime setup: " + result.status, {
        modal: true, detail: "Published release candidate: " + candidate.version +
          "\nOfficial release source: " + candidate.source +
          "\nStaging location (relative to extension global storage): agent-runtimes/" + candidate.location +
          "\nLocal candidate: " + presence +
          "\nInventory: " + result.status +
          "\nA verified inventory alone does not authorize execution. Runtime isolation, account identity, and native consent are still required. This provider remains disabled."
      });
      return { status: result.status };
    } catch { return { status: "unavailable" }; }
    finally { reviewing = false; }
  };
}
module.exports = { createRuntimeSetup };
