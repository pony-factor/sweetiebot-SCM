"use strict";

const { PROVIDER_IDS } = require("./contract");
const { inspectRuntime, runtimeDetail } = require("./runtime");

// Extension-host provider selection. No provider is launched by registration,
// rendering, an unavailable selection, or cancellation of the native picker.
const PROVIDERS = Object.freeze([
  Object.freeze({ id: "codex", label: "Codex", description: "OpenAI App Server" }),
  Object.freeze({ id: "claude", label: "Claude", description: "Anthropic Agent SDK" }),
  Object.freeze({ id: "antigravity", label: "Antigravity", description: "Google ACP" })
]);

function createProviderRegistry({ workspace, pick, notify, openCodex, runtimeRoot, inspect = inspectRuntime, reviewRuntime }) {
  let selecting = false;
  const entries = () => PROVIDERS.map(provider => Object.freeze({
    ...provider,
    available: provider.id === "codex",
    detail: provider.id === "codex" ? "Existing Codex conversation" :
      runtimeDetail(provider.id, inspect(provider.id, runtimeRoot))
  }));

  async function openNew() {
    const cwd = workspace();
    if (!cwd || selecting) return;
    selecting = true;
    try {
      const candidates = entries();
      const choice = await pick(candidates.map(entry => ({ ...entry })));
      if (workspace() !== cwd || !choice) return;
      if (!PROVIDER_IDS.includes(choice.id)) return;
      const entry = candidates.find(candidate => candidate.id === choice.id);
      if (!entry) return;
      if (!entry.available) {
        if (typeof reviewRuntime === "function") return await reviewRuntime(entry.id);
        notify(entry.label + " is not available in this build. No provider was started.");
        return;
      }
      return await openCodex();
    } finally {
      selecting = false;
    }
  }

  return Object.freeze({ openNew });
}

module.exports = { createProviderRegistry };
