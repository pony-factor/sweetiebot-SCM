"use strict";

const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { randomBytes } = require("node:crypto");

const VIEW = "sweetiebot.experimentalCodex";
const SETTING = "experimentalCodexSidebar";
const SAVED_TABS = "experimentalCodex.tabs";

// The experimental UI is deliberately read-only until approval handling is implemented.
const policy = { approvalPolicy: "never", sandbox: "read-only" };
const turnPolicy = { approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } };

class AppServer {
  constructor(cwd, onEvent, onExit, launch = spawn) {
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.proc = launch("codex", ["app-server"], {
      cwd, shell: false, stdio: ["pipe", "pipe", "ignore"]
    });
    this.lines = createInterface({ input: this.proc.stdout });
    this.lines.on("line", line => {
      try {
        const message = JSON.parse(line);
        if (message.method && message.id !== undefined) {
          // Never grant server-initiated approvals or execute dynamic tools.
          this.write({ id: message.id, error: { code: -32601, message: "Unsupported request in read-only prototype" } });
        } else if (message.id !== undefined) {
          const entry = this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id);
          clearTimeout(entry.timer);
          if (message.error) entry.reject(new Error("Codex rejected " + entry.method));
          else entry.resolve(message.result);
        } else if (message.method) {
          onEvent(message);
        }
      } catch {
        this.close("Invalid App Server response");
      }
    });
    this.proc.once("error", () => this.close("Could not launch Codex CLI. Install it and make it available on PATH."));
    this.proc.once("exit", () => this.close("Codex App Server disconnected"));
    this.proc.stdin.on("error", () => this.close("Codex App Server connection failed"));
    this.onExit = onExit;
  }

  write(message) {
    if (this.closed) throw new Error("App Server is disconnected");
    this.proc.stdin.write(JSON.stringify(message) + "\n");
  }

  request(method, params) {
    if (this.closed) return Promise.reject(new Error("App Server is disconnected"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => this.close("App Server request timed out; reconnect before retrying"), 30000);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.write({ id, method, params }); }
      catch { this.close("App Server connection failed"); }
    });
  }

  async initialize() {
    await this.request("initialize", { clientInfo: { name: "sweetiebot", title: "Sweetiebot", version: "0.1.0" } });
    this.write({ method: "initialized", params: {} });
  }

  close(reason = "Disconnected") {
    if (this.closed) return;
    this.closed = true;
    this.lines.close();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    this.proc.stdin.destroy();
    this.proc.kill();
    this.onExit(reason);
  }
}

function registerExperimentalCodex(vscode, context, makeServer = (...args) => new AppServer(...args)) {
  const enabled = () => vscode.workspace.isTrusted &&
    vscode.workspace.getConfiguration("sweetiebot").get(SETTING, false);
  const tabs = new Map();
  let view;
  let count = 0;
  const workspaceCwd = () => {
    const folders = vscode.workspace.workspaceFolders || [];
    return enabled() && folders.length === 1 && folders[0].uri.scheme === "file" && !vscode.env.remoteName ? folders[0].uri.fsPath : null;
  };
  let saving = Promise.resolve();
  const persist = () => {
    const cwd = workspaceCwd();
    if (!cwd) return;
    const ids = [...tabs.values()].filter(t => t.cwd === cwd && t.threadId).map(t => t.threadId);
    saving = saving.then(() => context.workspaceState.update(SAVED_TABS, { cwd, ids })).catch(() => {
      void vscode.window.showWarningMessage("Could not save experimental Codex tabs.");
    });
  };
  const restore = () => {
    const cwd = workspaceCwd();
    if (!cwd || tabs.size) return;
    const saved = context.workspaceState.get(SAVED_TABS);
    if (saved?.cwd !== cwd || !Array.isArray(saved.ids)) return;
    for (const threadId of [...new Set(saved.ids)].slice(0, 8)) {
      if (typeof threadId !== "string" || !threadId || threadId.length > 256) continue;
      const key = String(++count);
      tabs.set(key, { key, label: "Chat " + count, cwd, threadId, busy: false, status: "Reconnect to resume", messages: [] });
    }
  };

  const render = () => {
    if (!view) return;
    void view.webview.postMessage({ type: "state", tabs: [...tabs.values()].map(t => ({
      key: t.key, label: t.label, status: t.status, busy: t.busy,
      cancellable: Boolean(t.turnId && t.busy && !t.interrupting), canSend: Boolean(t.threadId && !t.busy && !t.starting && t.server && !t.server.closed), reconnectable: Boolean(t.threadId && !t.busy && (!t.server || t.server.closed)), messages: t.messages
    })) });
  };

  const stopAll = () => {
    for (const tab of tabs.values()) tab.server?.close();
    tabs.clear();
    render();
  };

  function notify(tab, { method, params = {} }) {
    if (!tabs.has(tab.key) || params.threadId !== tab.threadId || !tab.busy) return;
    if (method === "turn/started") {
      const id = params.turn?.id;
      if (typeof id !== "string" || !id || (tab.turnId && tab.turnId !== id)) return;
      tab.turnId = id;
    } else if (method === "item/agentMessage/delta" || method === "item/completed") {
      if (!tab.turnId || params.turnId !== tab.turnId) return;
      const final = method === "item/completed";
      if (final && params.item?.type !== "agentMessage") return;
      const id = final ? params.item.id : params.itemId;
      const text = final ? params.item.text : params.delta;
      if (typeof id !== "string" || typeof text !== "string") return;
      let item = tab.messages.find(m => m.role === "Codex" && m.id === id && m.turnId === tab.turnId);
      if (!item) {
        item = { role: "Codex", id, turnId: tab.turnId, text: "" };
        tab.messages.push(item);
      }
      item.text = final ? text : item.text + text;
    } else if (method === "turn/completed" && tab.turnId && params.turn?.id === tab.turnId) {
      tab.busy = false;
      tab.completedTurnId = tab.turnId;
      tab.turnId = null;
      tab.interrupting = false;
      tab.status = params.turn.status || "Finished";
    }
    render();
  }

  async function connect(tab) {
    if (!workspaceCwd() || workspaceCwd() !== tab.cwd || !tabs.has(tab.key)) return;
    tab.busy = true;
    tab.status = "Connecting…";
    render();
    try {
      tab.server = makeServer(tab.cwd, event => notify(tab, event), reason => {
        tab.status = reason;
        tab.busy = false;
        tab.turnId = null;
        tab.interrupting = false;
        render();
      });
      await tab.server.initialize();
      const resuming = Boolean(tab.threadId);
      const result = await tab.server.request(resuming ? "thread/resume" : "thread/start",
        { cwd: tab.cwd, ...policy, ...(resuming ? { threadId: tab.threadId, excludeTurns: false } : {}) });
      const thread = result?.thread;
      if (typeof thread?.id !== "string" || (resuming && thread.id !== tab.threadId)) throw new Error("Unexpected Codex thread ID");
      if (!tabs.has(tab.key) || !enabled()) {
        tab.server.close();
        return;
      }
      tab.threadId = thread.id;
      persist();
      if (resuming && Array.isArray(thread.turns)) {
        tab.messages = thread.turns.flatMap(turn => (turn.items || []).flatMap(item => {
          if (item.type === "agentMessage" && typeof item.text === "string") return [{ role: "Codex", id: item.id, text: item.text }];
          if (item.type === "userMessage" && Array.isArray(item.content)) return [{ role: "You", text: item.content.filter(part => part.type === "text").map(part => part.text).join("\n") }];
          return [];
        }));
      }
      if (thread.status?.type === "active" || thread.turns?.some(turn => turn.status === "inProgress")) {
        tab.server.close("Thread still active; reconnect when its existing turn finishes");
        return;
      }
      tab.status = "Read-only · ready";
    } catch (error) {
      tab.server?.close();
      tab.status = error.message;
    } finally {
      tab.busy = false;
      render();
    }
  }

  async function createTab() {
    const cwd = workspaceCwd();
    if (!cwd) {
      void vscode.window.showWarningMessage("Experimental Codex requires one trusted local workspace folder.");
      return;
    }
    if (tabs.size >= 8) return;
    const tab = { key: String(++count), label: "Chat " + count, cwd, busy: false, status: "Connecting…", messages: [] };
    tabs.set(tab.key, tab);
    await connect(tab);
  }

  async function submit(tab, text) {
    if (!enabled() || !tab.threadId || tab.busy || tab.starting || !tab.server || tab.server.closed ||
        typeof text !== "string" || !text.trim() || text.length > 100000) return;
    const folders = vscode.workspace.workspaceFolders || [];
    if (folders.length !== 1 || folders[0].uri.fsPath !== tab.cwd) {
      tab.status = "Workspace changed; open a new chat";
      render();
      return;
    }
    tab.busy = true;
    tab.starting = true;
    tab.completedTurnId = null;
    tab.status = "Working…";
    tab.messages.push({ role: "You", text });
    if (view) void view.webview.postMessage({ type: "accepted", key: tab.key, text });
    render();
    try {
      const result = await tab.server.request("turn/start", { threadId: tab.threadId, input: [{ type: "text", text }], cwd: tab.cwd, ...turnPolicy });
      const id = result?.turn?.id;
      if (typeof id !== "string" || !id || (tab.turnId && tab.turnId !== id) || (tab.completedTurnId && tab.completedTurnId !== id)) throw new Error("Unexpected turn ID; reconnect before retrying");
      if (tab.busy) tab.turnId = id;
    } catch (error) {
      tab.server.close();
      tab.status = error.message;
    } finally {
      tab.starting = false;
      render();
    }
  }

  const provider = {
    resolveWebviewView(nextView) {
      view = nextView;
      view.webview.options = { enableScripts: true, localResourceRoots: [] };
      view.webview.html = sidebarHtml();
      const sub = view.webview.onDidReceiveMessage(async message => {
        if (view !== nextView || !enabled() || !message || typeof message !== "object") return;
        if (message.type === "ready") return render();
        if (message.type === "new") return createTab();
        const tab = tabs.get(message.key);
        if (!tab) return;
        if (message.type === "send") return submit(tab, message.text);
        if (message.type === "reconnect" && !tab.busy && tab.threadId && (!tab.server || tab.server.closed)) return connect(tab);
        if (message.type === "close") {
          tab.server?.close();
          tabs.delete(tab.key);
          persist();
          return render();
        }
        if (message.type === "stop" && tab.busy && tab.turnId && !tab.interrupting && !tab.server.closed) {
          tab.interrupting = true;
          render();
          try { await tab.server.request("turn/interrupt", { threadId: tab.threadId, turnId: tab.turnId }); }
          catch (error) { tab.server.close(); tab.status = error.message; render(); }
        }
      });
      nextView.onDidDispose(() => { sub.dispose(); if (view === nextView) view = undefined; });
    }
  };
  restore();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("sweetiebot." + SETTING)) {
        if (!enabled()) stopAll();
        else void saving.then(() => { if (enabled()) { restore(); render(); } });
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(stopAll),
    { dispose: stopAll }
  );
}

function sidebarHtml() {
  const nonce = randomBytes(24).toString("hex");
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;nonce-' + nonce + '&#39;; style-src &#39;nonce-' + nonce + '&#39;">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style nonce="' + nonce + '">body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:8px}button,textarea{font:inherit;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,transparent);padding:6px}button{cursor:pointer}button:disabled{opacity:.5;cursor:default}#tabs{display:flex;flex-wrap:wrap;gap:4px;margin:8px 0}button[aria-selected=true]{border-color:var(--vscode-focusBorder)}textarea{width:100%;box-sizing:border-box;resize:vertical}#messages{white-space:pre-wrap;overflow-wrap:anywhere}small{color:var(--vscode-descriptionForeground)}p{margin:8px 0}</style></head><body>' +
    '<button id="new">+ New chat</button><div id="tabs" role="tablist"></div><small id="status">Read-only experiment. Create a chat to start.</small><div id="messages"></div><form id="composer"><textarea id="draft" rows="4" placeholder="Ask Codex"></textarea><button id="send">Send</button> <button type="button" id="stop">Stop</button> <button type="button" id="reconnect">Reconnect</button> <button type="button" id="close">Close chat</button></form>' +
    '<script nonce="' + nonce + '">' +
    '(' + webviewMain.toString() + ')();</script></body></html>';
}

function webviewMain() {
  const vscode = acquireVsCodeApi();
  const byId = id => document.getElementById(id);
  const drafts = new Map();
  let tabs = [], selected;
  function render() {
    if (!tabs.some(t => t.key === selected)) selected = tabs.at(-1)?.key;
    const tab = tabs.find(t => t.key === selected);
    byId("tabs").replaceChildren(...tabs.map(t => {
      const button = document.createElement("button");
      button.textContent = t.label + (t.busy ? " •" : "");
      button.setAttribute("role", "tab");
      button.setAttribute("aria-selected", String(t.key === selected));
      button.onclick = () => { selected = t.key; byId("draft").value = drafts.get(selected) || ""; render(); };
      return button;
    }));
    byId("status").textContent = tab?.status || "Read-only experiment. Create a chat to start.";
    byId("messages").replaceChildren(...(tab?.messages || []).map(m => {
      const p = document.createElement("p");
      p.textContent = m.role + ": " + m.text;
      return p;
    }));
    byId("composer").hidden = !tab;
    byId("send").disabled = !tab?.canSend;
    byId("stop").disabled = !tab?.cancellable;
    byId("reconnect").hidden = !tab?.reconnectable;
    byId("new").disabled = tabs.length >= 8;
  }
  byId("draft").oninput = () => drafts.set(selected, byId("draft").value);
  byId("new").onclick = () => vscode.postMessage({ type: "new" });
  byId("stop").onclick = () => vscode.postMessage({ type: "stop", key: selected });
  byId("close").onclick = () => vscode.postMessage({ type: "close", key: selected });
  byId("reconnect").onclick = () => vscode.postMessage({ type: "reconnect", key: selected });
  byId("composer").onsubmit = event => {
    event.preventDefault();
    const text = byId("draft").value;
    if (!text.trim()) return;
    vscode.postMessage({ type: "send", key: selected, text });
    // Clear only after the host accepts this exact draft.
  };
  window.addEventListener("message", event => {
    if (event.data?.type === "accepted") {
      const { key, text } = event.data;
      if (drafts.get(key) === text) {
        drafts.delete(key);
        if (key === selected && byId("draft").value === text) byId("draft").value = "";
      }
      return;
    }
    if (event.data?.type !== "state") return;
    const old = selected;
    tabs = event.data.tabs;
    render();
    if (old !== selected) byId("draft").value = drafts.get(selected) || "";
  });
  render();
  vscode.postMessage({ type: "ready" });
}

module.exports = { AppServer, registerExperimentalCodex, sidebarHtml };
