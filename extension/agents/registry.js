"use strict";

const { PROVIDER_IDS } = require("./contract");

// Extension-host provider selection. No provider is launched by registration,
// rendering, an unavailable selection, or cancellation of the native picker.
const PROVIDERS = Object.freeze([
  Object.freeze({ id: "codex", label: "Codex", description: "OpenAI App Server" }),
  Object.freeze({ id: "claude", label: "Claude", description: "Anthropic Agent SDK" }),
  Object.freeze({ id: "antigravity", label: "Antigravity", description: "Google ACP" })
]);

function createProviderRegistry({ workspace, pick, notify, openCodex }) {
  let selecting = false;
  const entries = PROVIDERS.map(provider => Object.freeze({
    ...provider,
    available: provider.id === "codex",
    detail: provider.id === "codex" ? "Existing Codex conversation" :
      provider.id === "claude" ? "Unavailable: SDK adapter exists; isolated runtime and live policy validation are pending." :
      "Unavailable: ACP adapter exists; isolated runtime and live policy validation are pending."
  }));

  async function openNew() {
    const cwd = workspace();
    if (!cwd || selecting) return;
    selecting = true;
    try {
      const choice = await pick(entries.map(entry => ({ ...entry })));
      if (workspace() !== cwd || !choice) return;
      if (!PROVIDER_IDS.includes(choice.id)) return;
      const entry = entries.find(candidate => candidate.id === choice.id);
      if (!entry) return;
      if (!entry.available) {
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
