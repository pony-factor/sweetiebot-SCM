"use strict";

const assert = require("node:assert/strict");
const { registerExperimentalCodex, sidebarHtml } = require("../../extension/codex/experimental-sidebar");

const { webviewMain } = require("../../extension/codex/experimental-sidebar-view");

function testRenderer() {
  const posted = [];
  const elements = new Map();
  let receive;
  const document = { activeElement: null, createElement: () => new Element(), getElementById: id => elements.get(id) };
  class Element {
    constructor() {
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.value = "";
      this.textContent = "";
      this.scrollTop = 0;
      this.scrollHeight = 300;
      this.clientHeight = 100;
      this.replacements = 0;
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; this.replacements++; }
    setAttribute(key, value) { this.attributes[key] = value; }
    focus() { document.activeElement = this; }
    requestSubmit() { this.onsubmit({ preventDefault() {} }); }
  }
  for (const id of ["tabs", "filter", "messages", "chat-title", "status", "composer", "draft", "send", "stop", "reconnect", "rename", "close", "new", "scm", "commit", "settings"]) {
    elements.set(id, new Element());
  }
  const el = id => elements.get(id);
  const receiveState = (tabs, available = true) => receive({ data: { type: "state", tabs, available } });
  const select = key => el("tabs").children.find(child => child.dataset.sessionKey === key).onclick();
  const draft = value => { el("draft").value = value; el("draft").oninput(); };
  webviewMain(document, { addEventListener(type, fn) { assert.equal(type, "message"); receive = fn; } }, { postMessage: message => posted.push(message) });
  assert.equal(posted[0].type, "ready");
  const a = { key: "a", label: "Alpha", canSend: true, messages: [{ role: "Codex", text: "<script>literal</script>" }] };
  const b = { key: "b", label: "Beta", canSend: true, messages: [] };
  receiveState([a]);
  assert.equal(el("messages").children[0].children[1].textContent, "<script>literal</script>");
  draft("Draft A");
  el("messages").scrollTop = 42;
  receiveState([a, b]);
  assert.equal(el("chat-title").textContent, "Beta");
  assert.equal(el("draft").value, "");
  draft("Draft B");
  select("a");
  assert.equal(el("draft").value, "Draft A");
  assert.equal(el("messages").scrollTop, 42);
  const before = el("messages").replacements;
  receiveState([a, { ...b, messages: [{ role: "Codex", text: "Background" }] }]);
  assert.equal(el("messages").replacements, before);
  assert.equal(el("draft").value, "Draft A");
  el("filter").value = "bet";
  el("filter").oninput();
  assert.deepEqual(el("tabs").children.map(child => child.dataset.sessionKey), ["b"]);
  select("b");
  assert.equal(el("draft").value, "Draft B");
  let prevented = false;
  const key = { key: "Enter", metaKey: true, preventDefault() { prevented = true; } };
  el("draft").onkeydown({ ...key, isComposing: true });
  assert.equal(prevented, false);
  el("draft").onkeydown(key);
  assert.equal(prevented, true);
  assert.deepEqual(posted.at(-1), { type: "send", key: "b", text: "Draft B" });
  draft("Edited B");
  receive({ data: { type: "accepted", key: "b", text: "Draft B" } });
  assert.equal(el("draft").value, "Edited B");
  receive({ data: { type: "accepted", key: "b", text: "Edited B" } });
  assert.equal(el("draft").value, "");
  el("commit").onclick();
  assert.deepEqual(posted.at(-1), { type: "scm", action: "commit" });
  receiveState([a, { ...b, busy: true, canSend: false, cancellable: true }]);
  assert.equal(el("close").disabled, true);
  el("draft").onkeydown({ key: "Escape", preventDefault() {} });
  assert.deepEqual(posted.at(-1), { type: "stop", key: "b" });
  receiveState([a, b], false);
  assert.equal(el("send").disabled, true);
  assert.equal(el("rename").disabled, true);
  assert.equal(el("commit").disabled, true);
  const sent = posted.length;
  draft("Do not send");
  el("composer").requestSubmit();
  assert.equal(posted.length, sent);
}

async function main() {
  testRenderer();
  const state = new Map();
  const servers = [];
  const outputs = [];
  const commands = [];
  let confirmCommit = false;
  let name = "  Research   session  ";
  let provider, receive, configChange;
  let enabled = true;
  const disposable = () => ({ dispose() {} });
  const vscode = {
    env: {},
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: "file", fsPath: "/trusted/project" } }],
      getConfiguration: () => ({ get: () => enabled }),
      onDidChangeConfiguration(fn) { configChange = fn; return disposable(); },
      onDidChangeWorkspaceFolders: disposable
    },
    commands: { async executeCommand(...args) { commands.push(args); } },
    window: {
      registerWebviewViewProvider(id, value) {
        assert.equal(id, "sweetiebot.experimentalCodex");
        provider = value;
        return disposable();
      },
      async showWarningMessage(_text, options) { return options?.modal && confirmCommit ? "Continue" : undefined; },
      async showInputBox() { return name; }
    }
  };
  const context = {
    subscriptions: [],
    workspaceState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) }
  };
  function backend(cwd, notify, exit) {
    const threadId = "thread-" + (servers.length + 1);
    const server = {
      cwd, closed: false, calls: [], notify,
      async initialize() {},
      request(method, params) {
        this.calls.push({ method, params });
        if (method === "thread/start") return Promise.resolve({ thread: { id: threadId } });
        if (method === "thread/resume") return Promise.resolve({ thread: { id: params.threadId, turns: [] } });
        if (method === "turn/start") return new Promise(resolve => { this.finishStart = resolve; });
        if (method === "turn/interrupt") return Promise.resolve({});
        throw Error("Unexpected method " + method);
      },
      close(reason) { if (!this.closed) { this.closed = true; exit(reason || "Disconnected"); } }
    };
    servers.push(server);
    return server;
  }
  const mount = () => {
    registerExperimentalCodex(vscode, context, backend);
    provider.resolveWebviewView({
      webview: {
        postMessage(message) { outputs.push(message); return Promise.resolve(true); },
        onDidReceiveMessage(fn) { receive = fn; return disposable(); }
      },
      onDidDispose: disposable
    });
  };
  const latest = () => outputs.filter(x => x.type === "state").at(-1).tabs;
  const event = (server, method, params) => server.notify({ method, params });

  mount();
  const html = sidebarHtml();
  assert.match(html, /Content-Security-Policy/);
  for (const id of ["filter", "tabs", "draft", "scm", "commit", "settings", "rename", "messages"]) assert.ok(html.includes(`id="${id}"`));
  assert.match(html, /--vscode-list-activeSelectionBackground/);
  await receive({ type: "scm", action: "scm" });
  await receive({ type: "scm", action: "settings" });
  await receive({ type: "scm", action: "git.push" });
  await receive({ type: "scm", action: "commit" });
  assert.deepEqual(commands.map(x => x[0]), ["workbench.view.scm", "sweetiebot.openSettings"]);
  confirmCommit = true;
  await receive({ type: "scm", action: "commit" });
  assert.deepEqual(commands.at(-1), ["sweetiebot.commit", vscode.workspace.workspaceFolders[0].uri]);
  await receive({ type: "new" });
  await receive({ type: "new" });
  assert.equal(servers.length, 2);
  assert.equal(latest().length, 2);
  for (const s of servers) {
    assert.equal(s.calls[0].params.sandbox, "read-only");
    assert.equal(s.calls[0].params.approvalPolicy, "never");
  }
  const [a, b] = latest().map(t => t.key);
  await receive({ type: "rename", key: a });
  assert.equal(latest()[0].label, "Research session");
  name = "   ";
  await receive({ type: "rename", key: a });
  assert.equal(latest()[0].label, "Research session");
  const first = receive({ type: "send", key: a, text: "First" });
  const second = receive({ type: "send", key: b, text: "Second" });
  assert.equal(servers[0].calls.at(-1).params.sandboxPolicy.type, "readOnly");
  await receive({ type: "close", key: a });
  assert.equal(latest().length, 2);
  assert.equal(servers[0].closed, false);
  event(servers[0], "turn/started", { threadId: "thread-1", turn: { id: "turn-a" } });
  event(servers[1], "turn/started", { threadId: "thread-2", turn: { id: "turn-b" } });
  event(servers[0], "item/agentMessage/delta", { threadId: "thread-2", turnId: "turn-a", itemId: "x", delta: "wrong" });
  event(servers[0], "item/agentMessage/delta", { threadId: "thread-1", turnId: "wrong", itemId: "x", delta: "wrong" });
  event(servers[0], "item/agentMessage/delta", { threadId: "thread-1", turnId: "turn-a", itemId: "x", delta: "partial" });
  event(servers[0], "item/completed", { threadId: "thread-1", turnId: "turn-a", item: { type: "agentMessage", id: "x", text: "Final A" } });
  event(servers[1], "item/completed", { threadId: "thread-2", turnId: "turn-b", item: { type: "agentMessage", id: "x", text: "Final B" } });
  assert.deepEqual(latest().map(t => t.messages.map(m => m.text)), [["First", "Final A"], ["Second", "Final B"]]);

  event(servers[0], "turn/completed", { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } });
  assert.equal(latest()[0].canSend, false);
  await receive({ type: "send", key: a, text: "Too soon" });
  assert.equal(servers[0].calls.filter(c => c.method === "turn/start").length, 1);
  servers[0].finishStart({ turn: { id: "turn-a" } });
  await first;
  assert.equal(latest()[0].canSend, true);

  servers[1].finishStart({ turn: { id: "turn-b" } });
  await second;
  await receive({ type: "stop", key: b });
  await receive({ type: "stop", key: b });
  assert.equal(servers[1].calls.filter(c => c.method === "turn/interrupt").length, 1);
  assert.equal(servers[1].calls.at(-1).params.turnId, "turn-b");
  event(servers[1], "turn/completed", { threadId: "thread-2", turn: { id: "turn-b", status: "interrupted" } });

  enabled = false;
  configChange({ affectsConfiguration: () => true });
  assert.equal(latest().length, 0);
  assert.ok(servers.every(s => s.closed));
  await receive({ type: "new" });
  assert.equal(servers.length, 2);
  await receive({ type: "scm", action: "commit" });
  assert.equal(commands.length, 3);
  await Promise.resolve();
  await Promise.resolve();
  enabled = true;
  mount();
  await receive({ type: "ready" });
  assert.equal(latest().length, 2);
  assert.ok(latest().every(t => t.reconnectable));
  assert.equal(latest()[0].label, "Research session");
  await receive({ type: "reconnect", key: latest()[0].key });
  assert.equal(servers[2].calls[0].method, "thread/resume");
  assert.equal(servers[2].calls[0].params.threadId, "thread-1");
  console.log("Experimental Codex sidebar regression checks passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
