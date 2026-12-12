"use strict";

const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { sidebarHtml } = require("./experimental-sidebar-view");

const VIEW = "sweetiebot.experimentalCodex";
const SETTING = "experimentalCodexSidebar";
const SAVED_TABS = "experimentalCodex.tabs";
const SCM_COMMANDS = new Map([["scm", "workbench.view.scm"], ["commit", "sweetiebot.commit"], ["settings", "sweetiebot.openSettings"]]);
const normalizeLabel = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 80) : "";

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
    const sessions = [...tabs.values()].filter(t => t.cwd === cwd && t.threadId).map(t => ({ id: t.threadId, label: t.label }));
    const ids = sessions.map(t => t.id);
    saving = saving.then(() => context.workspaceState.update(SAVED_TABS, { cwd, ids, sessions })).catch(() => {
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
      const label = Array.isArray(saved.sessions) ? normalizeLabel(saved.sessions.find(s => s?.id === threadId)?.label) : "";
      tabs.set(key, { key, label: label || "Chat " + count, cwd, threadId, busy: false, status: "Reconnect to resume", messages: [] });
    }
  };

  const render = () => {
    if (!view) return;
    void view.webview.postMessage({ type: "state", available: Boolean(workspaceCwd()), tabs: [...tabs.values()].map(t => ({
      key: t.key, label: t.label, status: t.status, busy: t.busy, starting: Boolean(t.starting),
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

  let scmPending = false;
  async function scmAction(action) {
    const command = SCM_COMMANDS.get(action);
    const cwd = workspaceCwd();
    if (!command || !cwd || scmPending) return;
    scmPending = true;
    try {
      const uri = vscode.workspace.workspaceFolders[0].uri;
      if (action === "commit") {
        const accepted = await vscode.window.showWarningMessage("Run the existing Sweetiebot commit workflow for this workspace? Your normal commit and push preferences apply.", { modal: true }, "Continue");
        if (accepted !== "Continue" || workspaceCwd() !== cwd) return;
        await vscode.commands.executeCommand(command, uri);
      } else {
        await vscode.commands.executeCommand(command);
      }
    } catch {
      void vscode.window.showWarningMessage("Could not open the requested Sweetiebot SCM action.");
    } finally {
      scmPending = false;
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
        if (message.type === "scm") return scmAction(message.action);
        const tab = tabs.get(message.key);
        if (!tab) return;
        if (message.type === "send") return submit(tab, message.text);
        if (message.type === "rename") {
          const label = normalizeLabel(await vscode.window.showInputBox({ title: "Rename Codex session", value: tab.label, prompt: "Stored only in this workspace", validateInput: value => normalizeLabel(value) ? undefined : "Enter a session name" }));
          if (!label || view !== nextView || workspaceCwd() !== tab.cwd || tabs.get(tab.key) !== tab) return;
          tab.label = label;
          persist();
          return render();
        }
        if (message.type === "reconnect" && !tab.busy && tab.threadId && (!tab.server || tab.server.closed)) return connect(tab);
        if (message.type === "close" && !tab.busy && !tab.starting) {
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

module.exports = { AppServer, registerExperimentalCodex, sidebarHtml };
