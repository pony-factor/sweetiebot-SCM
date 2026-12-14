"use strict";

const { randomUUID } = require("node:crypto");
const { PROVIDER_IDS, sessionIdentity, sessionKey } = require("./contract");
const { createClaudeAdapter } = require("../claude/adapter");
const { createAntigravityAdapter } = require("../antigravity/adapter");
const { inspectRuntime, runtimeDetail } = require("./runtime");

// Extension-host provider selection. No provider is launched by registration,
// rendering, an unavailable selection, or cancellation of the native picker.
const PROVIDERS = Object.freeze([
  Object.freeze({ id: "codex", label: "Codex", description: "OpenAI App Server" }),
  Object.freeze({ id: "claude", label: "Claude", description: "Anthropic Agent SDK" }),
  Object.freeze({ id: "antigravity", label: "Antigravity", description: "Google ACP" })
]);

function createProviderRegistry({ workspace, pick, notify, openCodex, runtimeRoot, inspect = inspectRuntime, reviewRuntime, external }) {
  let selecting = false;
  const entries = () => PROVIDERS.map(provider => Object.freeze({
    ...provider,
    available: provider.id === "codex" || external?.available(provider.id) === true,
    detail: provider.id === "codex" ? "Existing Codex conversation" :
      external?.available(provider.id) === true ? "Verified text-only conversation" :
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
      if (entry.id === "codex") return await openCodex();
      if (external?.available(entry.id) === true) return await external.open(entry.id, cwd);
    } finally {
      selecting = false;
    }
  }

  return Object.freeze({ openNew });
}

// Only an independently reviewed native host can supply a provider lease.
// No default host, credentials, subprocess, network, or discovery at startup.
// Each lease owns an exact account/worktree/session, durable receipts, and
// independently verified text-only runtime isolation.
const factories = Object.freeze({ claude: createClaudeAdapter, antigravity: createAntigravityAdapter });
function createExternalConversations({ host, workspace, confirm, render, accepted, copy, pickModel, capacity = () => true }) {
  const tabs = new Map();
  let generation = 0, opening = false;
  const available = id => {
    try { return Object.hasOwn(factories, id) && host?.available(id) === true; }
    catch { return false; }
  };
  const current = tab => tabs.get(tab.key) === tab && workspace() === tab.cwd;
  const authorized = tab => {
    try { return current(tab) && available(tab.provider) && tab.lease.authorized(tab.identity) === true; }
    catch { return false; }
  };
  const release = tab => {
    if (tab.released) return;
    tab.released = true;
    tab.adapter?.close();
    try { void Promise.resolve(tab.lease.release()).catch(() => {}); } catch {}
  };
  async function open(id, cwd) {
    if (opening || !available(id) || !cwd || workspace() !== cwd || !capacity()) return;
    opening = true;
    const epoch = generation;
    let lease, tab;
    try {
      const label = PROVIDERS.find(p => p.id === id).label;
      if (await confirm(label, cwd) !== true || generation !== epoch || workspace() !== cwd ||
          !available(id) || !capacity()) return;
      const sessionId = randomUUID();
      lease = await host.open(id, cwd, sessionId);
      const identity = sessionIdentity({ provider: id, cwd, sessionId, accountScope: lease?.accountScope });
      if (!identity || generation !== epoch || workspace() !== cwd || !available(id) || !capacity() ||
          typeof lease.prepareRuntime !== "function" || typeof lease.authorized !== "function" ||
          typeof lease.release !== "function" || lease.authorized(identity) !== true ||
          !lease.receipts || typeof lease.receipts.read !== "function" ||
          typeof lease.receipts.reserve !== "function" || typeof lease.receipts.complete !== "function") return;
      tab = { key: "external:" + sessionId, provider: id, providerLabel: label, label: "Chat",
        cwd, identity, lease, busy: false, used: false, status: "Ready · text only", messages: [] };
      tab.adapter = factories[id]({
        prepareRuntime: (...args) => tab.lease.prepareRuntime(...args),
        authorized: scope => sessionKey(scope) === sessionKey(identity) && authorized(tab),
        receipts: lease.receipts,
        onEvent(event) {
          if (!authorized(tab) || event.requestId !== tab.requestId ||
              sessionKey(event.identity) !== sessionKey(identity)) return;
          if (event.type === "text") {
            const last = tab.messages.at(-1);
            if (last?.role === "Assistant") last.text += event.text;
            else tab.messages.push({ role: "Assistant", text: event.text });
          }
          render();
        }
      });
      tabs.set(tab.key, tab);
      lease = null;
      render();
      return tab.key;
    } catch { return undefined; }
    finally {
      if (lease) try { await lease.release?.(); } catch {}
      opening = false;
    }
  }
  const canSelectModel = tab => !tab.used && !tab.busy && !tab.configuring &&
    authorized(tab) && typeof pickModel === "function" && typeof tab.lease.listModels === "function";
  async function selectModel(tab) {
    if (!canSelectModel(tab)) return;
    tab.configuring = true;
    render();
    try {
      // The lease supplies an account-scoped capability snapshot. Never
      // accept a model string or a capability assertion from the webview.
      const models = await tab.lease.listModels(tab.identity);
      if (!authorized(tab) || !Array.isArray(models) || models.length > 256) return;
      const values = [...new Set(models.filter(value => typeof value === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,255}$/.test(value)))];
      if (!values.length) return;
      const choices = [{ label: "Provider default", value: null },
        ...values.map(value => ({ label: value, value }))];
      const choice = await pickModel(tab.providerLabel, choices);
      if (!authorized(tab) || !choice || !choices.some(item => item.value === choice.value)) return;
      tab.model = choice.value ?? undefined;
    } catch { /* Preserve the prior selection on discovery failure. */ }
    finally {
      if (current(tab)) { tab.configuring = false; render(); }
    }
  }
  async function submit(tab, text) {
    if (!authorized(tab) || tab.busy || tab.used || tab.configuring || typeof text !== "string" ||
        !text.trim() || text.length > 100000) return;
    tab.busy = true;
    tab.used = true;
    tab.requestId = randomUUID();
    tab.status = "Working";
    tab.startedAt = Date.now();
    tab.messages.push({ role: "You", text });
    render();
    let result;
    try { result = await tab.adapter.submit(tab.identity, tab.requestId, text, tab.model); }
    catch { result = { status: "uncertain" }; }
    if (!current(tab)) return;
    tab.busy = false;
    const status = result?.status;
    if (status === "completed" || status === "interrupted") {
      tab.completion = { status };
      tab.status = status === "completed" ? "Finished · start a new chat to continue" : "Stopped";
      accepted(tab.key, text);
    } else {
      tab.status = status === "authentication-required" ? "Sign-in required" :
        status === "not-admitted" ? "Not admitted · start a new chat to retry" :
        "Delivery uncertain · do not replay";
      // Keep the draft and never reuse an uncertain or single-use session.
    }
    release(tab);
    render();
  }
  async function handle(message) {
    const tab = tabs.get(message.key);
    if (!tab || !current(tab)) return;
    switch (message.type) {
      case "send": return submit(tab, message.text);
      case "model": return selectModel(tab);
      case "copyMessage":
        if (typeof copy === "function" && typeof message.text === "string" && message.text &&
            message.text.length <= 100000 && tab.messages.some(item => item.text.replace(/\r\n?/g, "\n").includes(message.text.replace(/\r\n?/g, "\n"))))
          try { await copy(message.text); } catch {}
        return;
      case "stop":
        if (tab.busy && authorized(tab) && tab.adapter.cancel(tab.identity, tab.requestId).status === "requested") {
          tab.status = "Stopping…"; tab.stopping = true; render();
        }
        return;
      case "close":
        if (!tab.busy && !tab.configuring) { tabs.delete(tab.key); release(tab); render(); }
        return;
      // No Codex commands, automatic queues, file actions, or SCM attribution.
    }
  }
  return Object.freeze({
    available, open, handle,
    has: key => tabs.has(key),
    size: () => tabs.size,
    busy: () => [...tabs.values()].some(tab => tab.busy),
    state: () => [...tabs.values()].map(tab => ({
      key: tab.key, provider: tab.provider, providerLabel: tab.providerLabel, label: tab.label,
      cwd: tab.cwd, status: tab.status, busy: tab.busy, completion: tab.completion || null,
      startedAt: tab.busy ? tab.startedAt : null,
      model: tab.model || "Provider default model", configuring: Boolean(tab.configuring), canSelectModel: canSelectModel(tab),
      canSend: !tab.used && !tab.busy && !tab.configuring && authorized(tab), cancellable: tab.busy && !tab.stopping && authorized(tab),
      messages: tab.messages.map(message => ({ ...message })), queue: [], attachments: []
    })),
    stopAll() {
      generation++;
      const old = [...tabs.values()];
      tabs.clear();
      for (const tab of old) release(tab);
    }
  });
}

module.exports = { createProviderRegistry, createExternalConversations };
