"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { AppServer, registerExperimentalCodex, sidebarHtml, checkAccount, permitsWorkspaceWrite } = require("../../../components/codex/sidebar");

const { webviewMain } = require("../../../components/codex/view");
const { registerConversationAdapter } = require("../../../components/codex/adapter");
const { normalizeModels, projectItem, projectPlan, workspaceFile, attachmentFor, parseFileReference } = require("../../../components/codex/features");

function testRenderer() {
  const posted = [];
  const elements = new Map();
  let receive;
  const document = { activeElement: null, createElement: tag => new Element(tag), getElementById: id => elements.get(id) };
  class Element {
    constructor(tag) {
      this.tag = tag;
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
  for (const id of ["tabs", "filter", "messages", "chat-title", "status", "composer", "draft", "send", "stop", "reconnect", "rename", "close", "new", "scm", "commit", "commitAttributed", "settings", "history", "model", "permissions", "attach", "attachSelection", "clearAttachments", "attachments", "attachmentItems", "saveDraft", "draftStatus", "promptPrevious", "promptNext", "diff", "fallback", "resumeId", "thread-id", "worktree", "elapsed", "usagePanel", "integrationsPanel", "accountInfo", "quotaInfo", "tokenInfo", "refreshUsage", "manageAccount", "olderMessages", "newerMessages", "messagePage", "queue-panel", "queue-title", "queue-items", "queue", "queuePause", "queueResume", "queue-editor", "queueEditText", "queueEditCancel", "queueEditSave", "refreshIntegrations", "reloadMcp", "integrationStatus", "mcpServers", "skillsList", "appsList", "pluginsList", "instructionSources", "integrationSelection", "clearSkill"]) {
    elements.set(id, new Element());
  }
  const el = id => elements.get(id);
  const receiveState = (tabs, available = true) => receive({ data: { type: "state", tabs, available } });
  const select = key => el("tabs").children.find(child => child.dataset.sessionKey === key).onclick();
  const draft = value => { el("draft").value = value; el("draft").oninput(); };
  webviewMain(document, { addEventListener(type, fn) { assert.equal(type, "message"); receive = fn; } }, { postMessage: message => posted.push(message) });
  assert.equal(posted[0].type, "ready");
  el("fallback").onclick();
  assert.deepEqual(posted.at(-1), { type: "fallback" });
  const a = { key: "a", threadId: "thread-a", label: "Alpha", canSend: true, messages: [{ role: "Codex", text: "<script>literal</script>" }, { role: "Codex", text: "**bold** [notes](src/notes.md#L12) [bad](command:git.push)" }] };
  const b = { key: "b", label: "Beta", canSend: true, messages: [] };
  receiveState([a]);
  assert.equal(el("messages").children[0].children[1].children[0].children[0].textContent, "<script>literal</script>");
  const inline = el("messages").children[1].children[1].children[0].children;
  assert.ok(inline.some(node => node.tag === "strong" && node.textContent === "bold"));
  const links = inline.filter(node => node.tag === "button");
  assert.equal(links.length, 1);
  links[0].onclick();
  assert.deepEqual(posted.at(-1), { type: "file", key: "a", ref: "src/notes.md#L12" });
  assert.equal(el("thread-id").textContent, "Thread: thread-a");
  receiveState([{ ...a, cwd: "/trusted/project", canQueue: true, queue: [{ id: "q-1", text: "Queued draft" }], queuePaused: true, canResumeQueue: true }]);
  assert.equal(el("worktree").textContent, "Worktree: /trusted/project");
  assert.equal(el("queue-title").textContent, "Queue (1) · paused");
  el("queue-items").children[0].children[1].onclick();
  assert.deepEqual(posted.at(-1), { type: "queueRemove", key: "a", id: "q-1" });
  el("queue-items").children[0].children.find(child => child.textContent === "Edit").onclick();
  el("queueEditText").value = "Edited queue\nSecond line";
  el("queueEditSave").onclick();
  assert.deepEqual(posted.at(-1), { type: "queueEdit", key: "a", id: "q-1", text: "Edited queue\nSecond line" });
  el("queueResume").onclick();
  assert.deepEqual(posted.at(-1), { type: "queueResume", key: "a" });
  receiveState([a]);
  el("resumeId").onclick();
  assert.deepEqual(posted.at(-1), { type: "resumeId" });
  draft("Draft A");
  el("saveDraft").onclick();
  assert.deepEqual(posted.at(-1), { type: "saveDraft", key: "a", text: "Draft A" });
  el("messages").scrollTop = 42;
  receiveState([a, b]);
  assert.equal(el("chat-title").textContent, "Beta");
  assert.equal(el("draft").value, "");
  draft("Draft B");
  receive({ data: { type: "select", key: "a" } });
  assert.equal(el("draft").value, "Draft A");
  assert.equal(el("messages").scrollTop, 42);
  const background = { key: "c", label: "Background", background: true, canSend: true, messages: [], completion: { turnId: "bg", status: "completed" } };
  receiveState([a, b, background]);
  assert.equal(el("chat-title").textContent, "Alpha");
  assert.equal(el("tabs").children.find(child => child.dataset.sessionKey === "c").children[1].textContent, "Finished");
  receiveState([a, b, { ...background, busy: true, approvalCount: 2 }]);
  assert.equal(el("chat-title").textContent, "Alpha");
  assert.equal(el("tabs").children.find(child => child.dataset.sessionKey === "c").children[1].textContent, "Request (2)");
  receiveState([a, b]);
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
  receiveState([a, { ...b, messages: [{ role: "You", text: "Earlier prompt" }], attachments: ["notes.txt"] }]);
  draft("New draft");
  el("promptPrevious").onclick();
  assert.equal(el("draft").value, "Earlier prompt");
  el("promptNext").onclick();
  assert.equal(el("draft").value, "New draft");
  receiveState([a, { ...b, provider: "claude", providerLabel: "Claude", messages: [{ role: "Assistant", text: "**Reply**", files: ["notes.txt"] }] }]);
  assert.equal(el("draft").placeholder, "Ask Claude…");
  assert.equal(el("usagePanel").hidden, true);
  assert.equal(el("integrationsPanel").hidden, true);
  assert.equal(el("permissions").disabled, true);
  assert.equal(el("attach").disabled, true);
  assert.equal(el("messages").children[0].children[0].textContent, "Claude");
  assert.equal(el("messages").children[0].children.length, 3);
  receiveState([a, { ...b, messages: [{ role: "You", text: "Earlier prompt" }], attachments: ["notes.txt"] }]);
  assert.equal(el("usagePanel").hidden, false);
  assert.equal(el("integrationsPanel").hidden, false);
  el("attachmentItems").children[0].onclick();
  assert.deepEqual(posted.at(-1), { type: "removeAttachment", key: "b", index: 0, name: "notes.txt" });
  el("attachSelection").onclick();
  assert.deepEqual(posted.at(-1), { type: "attachSelection", key: "b" });
  el("commit").onclick();
  assert.deepEqual(posted.at(-1), { type: "scm", action: "commit" });
  receiveState([a, { ...b, scmAttributed: true, scmPending: true }]);
  assert.equal(el("commitAttributed").disabled, true);
  receiveState([{ ...a, configuring: true }, { ...b, scmAttributed: true }]);
  assert.equal(el("commitAttributed").disabled, false);
  assert.equal(el("commitAttributed").hidden, false);
  el("commitAttributed").onclick();
  assert.deepEqual(posted.at(-1), { type: "scm", action: "commitAttributed", key: "b" });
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
  const history = Array.from({ length: 145 }, (_, i) => ({ role: "Codex", id: "m-" + i, text: "Message " + i }));
  receiveState([a, { ...b, messages: history }]);
  assert.equal(el("messages").children.length, 60);
  assert.equal(el("messagePage").textContent, "86–145 of 145");
  const stable = el("messages").children[0], last = el("messages").children.at(-1);
  const beforeUpdate = stable.replacements;
  receiveState([a, { ...b, messages: [...history.slice(0, -1), { ...history.at(-1), text: "Streaming final" }] }]);
  assert.equal(el("messages").children[0], stable);
  assert.equal(stable.replacements, beforeUpdate);
  assert.equal(el("messages").children.at(-1), last);
  el("olderMessages").onclick();
  assert.equal(el("messagePage").textContent, "26–85 of 145");
  el("olderMessages").onclick();
  assert.equal(el("messagePage").textContent, "1–25 of 145");
  el("newerMessages").onclick();
  assert.equal(el("messagePage").textContent, "26–85 of 145");
  el("newerMessages").onclick();
  assert.equal(el("messagePage").textContent, "86–145 of 145");
  const tool = { role: "Tool", id: "tool", turnId: "turn", kind: "commandExecution", status: "completed", text: "output" };
  receiveState([a, { ...b, messages: [tool], durationMs: 65000 }]);
  const details = el("messages").children[0].children[0];
  assert.equal(details.tag, "details");
  assert.equal(details.open, false);
  details.open = true;
  details.ontoggle();
  receiveState([a, { ...b, messages: [{ ...tool, text: "updated output" }], durationMs: 65000 }]);
  assert.equal(el("messages").children[0].children[0].open, true);
  assert.equal(el("elapsed").textContent, "Last turn · 1:05");
  receiveState([a, { ...b, messages: [{ ...tool, text: "updated output" }], account: { type: "chatgpt", plan: "plus", workspace: "Personal" }, canRefreshUsage: true, limits: { observedAt: Date.now(), ordinaryAllowed: false, buckets: [{ name: "Codex", primary: { usedPercent: 25, minutes: 300, resetsAt: 0 }, secondary: { usedPercent: 50, minutes: 10080, resetsAt: null } }] }, tokenUsage: { total: 400, last: 100, contextWindow: 1000 } }]);
  assert.equal(el("accountInfo").textContent, "ChatGPT · plus · Personal");
  assert.match(el("quotaInfo").textContent, /5-hour: 75% remaining.*Reset time reached; refresh to verify/);
  assert.match(el("quotaInfo").textContent, /Weekly: 50% remaining/);
  assert.match(el("quotaInfo").textContent, /Included usage blocked/);
  assert.match(el("tokenInfo").textContent, /Last reported tokens: 100/);
  el("refreshUsage").onclick();
  assert.deepEqual(posted.at(-1), { type: "refreshUsage", key: "b" });
  el("manageAccount").onclick();
  assert.deepEqual(posted.at(-1), { type: "fallback" });
  receiveState([a, {
    ...b, messages: [{ ...tool, text: "updated output" }], durationMs: 65000, canRefreshIntegrations: true, canReloadMcp: true, integrationsUpdatedAt: Date.now(), selectedSkillKey: "0", selectedSkillName: "Skill Creator",
    integrations: {
      mcp: [{ name: "github", authStatus: "notLoggedIn", requiresAuthentication: true, runtimeStatus: "failed", toolCount: 2, toolNames: ["search", "issues"] }],
      skills: [{ key: "0", name: "skill-creator", displayName: "Skill Creator", description: "Create Codex skills", enabled: true, hasPath: true }],
      apps: [{ id: "github", name: "GitHub", description: "Repository connector", accessible: true, enabled: true, callable: false, pluginDisplayNames: ["GitHub Tools"], tools: [{ name: "search", title: "Search", isEnabled: true, isReadOnly: true }] }],
      plugins: [{ id: "local/review", name: "review", displayName: "Review Plugin", description: "Review pull requests", marketplaceName: "Local", sourceType: "local", installed: true, enabled: true, availability: "AVAILABLE", keywords: ["review"] }],
      instructionSources: ["/workspace/AGENTS.md"]
    },
    mcpStartup: { github: { status: "failed", failureReason: "reauthenticationRequired" } }
  }]);
  assert.match(el("integrationStatus").textContent, /Updated/);
  assert.match(el("mcpServers").children[0].children.map(child => child.textContent).join(" "), /github/);
  assert.equal(el("mcpServers").children[0].children.some(child => child.textContent === "Sign in"), true);
  el("mcpServers").children[0].children.find(child => child.textContent === "Sign in").onclick();
  assert.equal(posted.at(-1).type, "authenticateMcp");
  el("skillsList").children[0].children.find(child => child.textContent === "Selected · clear").onclick();
  assert.deepEqual(posted.at(-1), { type: "clearSkill", key: "b" });
  receiveState([a, {
    ...b, messages: [{ ...tool, text: "updated output" }], durationMs: 65000, canRefreshIntegrations: true, canReloadMcp: true, selectedSkillKey: null, selectedSkillName: null,
    integrations: {
      mcp: [], skills: [
        { key: "0", name: "skill-creator", displayName: "Skill Creator", enabled: true, hasPath: true },
        { key: "1", name: "disabled-skill", displayName: "Disabled Skill", enabled: false, hasPath: true }
      ], apps: [{ id: "github", name: "GitHub", description: "Repository connector", accessible: true, enabled: true, callable: false, pluginDisplayNames: ["GitHub Tools"], tools: [{ name: "search", title: "Search", isEnabled: true, isReadOnly: true }] }], plugins: [{ id: "local/review", name: "review", displayName: "Review Plugin", description: "Review pull requests", marketplaceName: "Local", sourceType: "local", installed: true, enabled: true, availability: "AVAILABLE", keywords: ["review"] }], instructionSources: ["/workspace/AGENTS.md"]
    }
  }]);
  el("skillsList").children[0].children.find(child => child.textContent === "Use next message").onclick();
  assert.deepEqual(posted.at(-1), { type: "selectSkill", key: "b", skillKey: "0" });
  el("skillsList").children[1].children.find(child => child.textContent === "Enable").onclick();
  assert.deepEqual(posted.at(-1), { type: "enableSkill", key: "b", skillKey: "1" });
  const appText = el("appsList").children[0].children.map(child => child.textContent).join(" ");
  assert.match(appText, /Callable: No/);
  assert.match(appText, /GitHub Tools/);
  assert.match(el("pluginsList").children[0].children.map(child => child.textContent).join(" "), /Review Plugin/);
  assert.equal(el("instructionSources").children[0].textContent, "/workspace/AGENTS.md");
  el("refreshIntegrations").onclick();
  assert.deepEqual(posted.at(-1), { type: "refreshIntegrations", key: "b" });
  el("reloadMcp").onclick();
  assert.deepEqual(posted.at(-1), { type: "reloadMcp", key: "b" });
  const copy = el("messages").children[0].children[0].children.find(child => child.tag === "button");
  copy.onclick();
  assert.deepEqual(posted.at(-1), { type: "copyMessage", key: "b", text: "updated output" });
  const subagent = { role: "Tool", id: "agent-call", turnId: "turn", kind: "collabAgentToolCall", status: "completed", text: "spawnAgent · completed", agents: [{ threadId: "child-thread", status: "completed", result: "Verified child result" }] };
  receiveState([a, { ...b, messages: [subagent] }]);
  const agentDetails = el("messages").children[0].children[0];
  const agentRow = agentDetails.children.find(child => child.className === "subagent-result");
  assert.equal(agentRow.children[2].textContent, "Verified child result");
}

async function testRouteAdapter() {
  const handlers = new Map(), created = [], received = [];
  let consent = false, writable = false, cwd = "/trusted/project", promptDetail;
  const vscode = {
    workspace: { isTrusted: true }, env: {},
    commands: { registerCommand(name, handler) { handlers.set(name, handler); return { dispose() {} }; } },
    window: { async showWarningMessage(_text, options) { promptDetail = options.detail; return consent ? "Allow local route" : undefined; } }
  };
  const backend = {
    workspace: () => cwd,
    canRoute: id => id === "thread-a" && !writable,
    sessions: () => [{ threadId: "thread-a", activity: "ready" }],
    send: async (id, text) => { received.push({ id, text }); return { status: "admitted" }; }
  };
  const transport = {
    async createRoute(target, handlers) {
      const route = { handle: target, handlers, closed: false, close() { this.closed = true; } };
      created.push(route);
      return route;
    },
    async routeRequest(route, type, text) {
      const entry = created.find(item => item.handle === route);
      if (!entry || entry.closed || !entry.handlers.available()) return { status: "unavailable" };
      return type === "send" ? entry.handlers.send(text) : entry.handlers.status();
    }
  };
  const lifecycle = registerConversationAdapter(vscode, { subscriptions: [] }, backend, transport);
  const call = (name, options) => handlers.get("sweetiebot.celestai." + name)(options);
  const target = { cwd, threadId: "thread-a" };
  assert.equal((await call("createRoute", target)).status, "unavailable");
  assert.equal(created.length, 0);
  consent = true;
  assert.equal((await call("createRoute", { ...target, cwd: "/other" })).status, "unavailable");
  const result = await call("createRoute", target);
  assert.equal(result.status, "ok");
  assert.ok(promptDetail.includes("thread-a") && promptDetail.includes(cwd));
  assert.equal((await call("createRoute", target)).status, "already-enabled");
  assert.equal((await call("sendRoute", { route: result.route, text: "Direct" })).status, "admitted");
  assert.deepEqual(received, [{ id: "thread-a", text: "Direct" }]);
  assert.equal((await call("routeStatus", { route: result.route })).session.threadId, "thread-a");
  writable = true;
  assert.equal((await call("sendRoute", { route: result.route, text: "Do not send" })).status, "unavailable");
  lifecycle.revoke("thread-a");
  assert.equal(created[0].closed, true);
  writable = false;
  const next = await call("createRoute", target);
  assert.equal(next.status, "ok");
  cwd = null;
  assert.equal((await call("routeStatus", { route: next.route })).status, "unavailable");
  lifecycle.revokeAll();
  assert.equal(created[1].closed, true);
  assert.equal(received.length, 1);
}

async function testAppServerInteractiveRequests() {
  const events = [], writes = [];
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdin.on("data", chunk => writes.push(JSON.parse(String(chunk).trim())));
  proc.kill = () => {};
  const server = new AppServer("/workspace", message => events.push(message), () => {}, () => proc);
  const elicitation = { id: "mcp-request", method: "mcpServer/elicitation/request", params: { threadId: "parent", turnId: null, mode: "form" } };
  const userInput = { id: "input-request", method: "item/tool/requestUserInput", params: { threadId: "parent", turnId: "turn" } };
  const urlElicitation = { id: "url-request", method: "mcpServer/elicitation/request", params: { threadId: "parent", turnId: "turn", serverName: "github", environmentId: null, mode: "url", message: "Continue sign-in", url: "https://example.invalid/oauth", elicitationId: "elicitation-1" } };
  const permissions = { id: "permissions-request", method: "item/permissions/requestApproval", params: { threadId: "parent", turnId: "turn", itemId: "request_permissions", cwd: "/workspace", startedAtMs: 1, environmentId: null, reason: "Need a read-only source folder", permissions: { network: null, fileSystem: { read: ["/workspace/docs"], write: null } } } };
  proc.stdout.write(JSON.stringify(elicitation) + "\n");
  proc.stdout.write(JSON.stringify(userInput) + "\n");
  proc.stdout.write(JSON.stringify(urlElicitation) + "\n");
  proc.stdout.write(JSON.stringify(permissions) + "\n");
  proc.stdout.write(JSON.stringify({ id: "unsupported", method: "item/tool/call", params: {} }) + "\n");
  await Promise.resolve();
  assert.deepEqual(events, [elicitation, userInput, urlElicitation, permissions]);
  server.respondRequest("mcp-request", { action: "accept", content: { project: "docs" }, _meta: null });
  server.respondRequest("input-request", { answers: { project: { answers: ["docs"] } } });
  server.respondRequest("url-request", { action: "accept", content: null, _meta: null });
  server.respondRequest("permissions-request", { permissions: { fileSystem: { read: ["/workspace/docs"], write: null } }, scope: "turn" });
  server.respond("approval-request", "accept");
  const unsupported = writes.find(message => message.id === "unsupported");
  assert.deepEqual(unsupported.error, { code: -32601, message: "Unsupported server request" });
  assert.deepEqual(writes.filter(message => message.result), [
    { id: "mcp-request", result: { action: "accept", content: { project: "docs" }, _meta: null } },
    { id: "input-request", result: { answers: { project: { answers: ["docs"] } } } },
    { id: "url-request", result: { action: "accept", content: null, _meta: null } },
    { id: "permissions-request", result: { permissions: { fileSystem: { read: ["/workspace/docs"], write: null } }, scope: "turn" } },
    { id: "approval-request", result: { decision: "accept" } }
  ]);
  server.close("transport test complete");
}

async function testSharedHost() {
  const calls = [], processes = [], handlers = new Map(), outputs = [], state = new Map(), owners = new Set();
  let provider, receive, configChange, shared = true, counter = 0;
  const dispose = () => ({ dispose() {} });
  const cwd = "/shared/worktree";
  const root = { scheme: "file", fsPath: cwd };
  const repository = { rootUri: root, state: { HEAD: { name: "topic", commit: "a".repeat(40) }, indexChanges: [], workingTreeChanges: [], untrackedChanges: [], mergeChanges: [] }, async status() {} };
  const vscode = {
    extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => ({ repositories: [repository] }) }) }) },
    env: {},
    workspace: {
      isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: cwd } }],
      getConfiguration: () => ({ get: key => key === "experimentalCodexSidebar" || key === "experimentalCodexSharedServer" && shared }),
      onDidChangeConfiguration(fn) { configChange = fn; return dispose(); },
      onDidChangeWorkspaceFolders: dispose
    },
    commands: { registerCommand(name, fn) { handlers.set(name, fn); return dispose(); } },
    window: { registerWebviewViewProvider(_id, value) { provider = value; return dispose(); }, async showQuickPick(items) { return items[0]; }, async showWarningMessage(_message, _options, action) { return action === "Enable for this chat" ? action : undefined; } }
  };
  const context = { subscriptions: [], workspaceState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } };
  const factory = (directory, notify, exit) => {
    let end;
    const pending = new Map();
    const server = {
      closed: false, notify, pending,
      terminated: new Promise(resolve => { end = resolve; }),
      async initialize() { calls.push("initialize"); return { userAgent: "codex_cli_rs/0.177.3 (test)", platformFamily: "unix", platformOs: "linux" }; },
      async request(method, params) {
        calls.push(method);
        if (method === "account/read") return { requiresOpenaiAuth: true, account: { type: "chatgpt", planType: "plus", workspaceName: "Personal", email: "private@example.invalid" }, userId: "private-user-id" };
        if (method === "account/rateLimits/read") return { ordinaryUsageAllowed: true, accountId: "private-account-id", rateLimits: { limitId: "codex", primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 2000000000 } } };
        if (method === "config/read") return { config: { sandbox_mode: "workspace-write", approval_policy: "on-request", approvals_reviewer: "user" } };
        if (method === "configRequirements/read") return { requirements: null };
        if (method === "thread/start") return { thread: { id: "shared-" + (++counter), cwd: directory, status: { type: "idle" } } };
        if (method === "thread/read" || method === "thread/resume") return { model: "GPT-6.2", reasoningEffort: "high", thread: { id: params.threadId, cwd: directory, status: { type: "idle" }, turns: [] } };
        if (method === "thread/turns/list") return { data: [] };
        if (method === "turn/start") return new Promise(resolve => pending.set(params.threadId, resolve));
        if (method === "thread/unsubscribe") return { status: "notLoaded" };
        throw Error("Unexpected " + method);
      },
      close(reason) { if (!this.closed) { this.closed = true; exit(reason); end(); } }
    };
    processes.push(server);
    return server;
  };
  const claim = async id => {
    if (owners.has(id)) throw Error("Duplicate owner");
    owners.add(id);
    return async () => { owners.delete(id); };
  };
  registerExperimentalCodex(vscode, context, factory, claim);
  provider.resolveWebviewView({ webview: {
    postMessage(message) { outputs.push(message); return Promise.resolve(true); },
    onDidReceiveMessage(fn) { receive = fn; return dispose(); }
  }, onDidDispose: dispose });
  const latest = () => outputs.filter(x => x.type === "state").at(-1).tabs;
  const settle = async () => { for (let i = 0; i < 500; i++) await Promise.resolve(); };
  await receive({ type: "new" });
  await receive({ type: "new" });
  assert.equal(processes.length, 1);
  assert.equal(calls.filter(method => method === "initialize").length, 1);
  const [a, b] = latest();
  assert.ok(a.canSend && b.canSend);
  const server = processes[0];
  assert.deepEqual(a.account, { type: "chatgpt", plan: "plus", workspace: "Personal", requiresAuth: true });
  await receive({ type: "refreshUsage", key: a.key });
  assert.equal(latest()[0].limits.ordinaryAllowed, true);
  assert.equal(latest()[0].limits.buckets[0].primary.usedPercent, 20);
  assert.equal(latest()[1].limits, null);
  server.notify({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 80 } } } });
  assert.ok(latest().every(tab => tab.limits.ordinaryAllowed === null && tab.limits.buckets[0].primary.usedPercent === 80));
  assert.ok(!JSON.stringify(latest()).includes("private-"));
  const tracked = { cwd, threadId: a.threadId, requestId: "shared-task-1" };
  const first = handlers.get("sweetiebot.celestai.dispatch")({ ...tracked, text: "First shared" });
  const second = receive({ type: "send", key: b.key, text: "Second shared" });
  await settle();
  for (const [tab, id] of [[a, "turn-a"], [b, "turn-b"]]) {
    server.notify({ method: "item/agentMessage/delta", params: { threadId: tab.threadId, turnId: id, itemId: "answer", delta: id } });
    server.pending.get(tab.threadId)({ turn: { id } });
  }
  const [admitted] = await Promise.all([first, second]);
  assert.equal(admitted.status, "admitted");
  assert.equal(admitted.receipt.turnId, "turn-a");
  server.notify({ method: "thread/tokenUsage/updated", params: { threadId: a.threadId, turnId: "foreign", tokenUsage: { total: { totalTokens: 999 } } } });
  assert.equal(latest()[0].tokenUsage, null);
  server.notify({ method: "thread/tokenUsage/updated", params: { threadId: a.threadId, turnId: "turn-a", tokenUsage: { total: { totalTokens: 500 }, last: { totalTokens: 100 }, modelContextWindow: 1000 } } });
  assert.deepEqual(latest()[0].tokenUsage, { total: 500, last: 100, contextWindow: 1000 });
  assert.equal(latest()[1].tokenUsage, null);
  assert.deepEqual(latest().map(tab => tab.messages.map(m => m.text)), [["First shared", "turn-a"], ["Second shared", "turn-b"]]);
  server.notify({ method: "turn/completed", params: { threadId: a.threadId, turn: { id: "turn-a", status: "completed" } } });
  const receipt = await handlers.get("sweetiebot.celestai.dispatchStatus")(tracked);
  assert.equal(receipt.receipt.completion, "completed");
  await receive({ type: "close", key: a.key });
  await settle();
  assert.equal(server.closed, false);
  assert.equal(latest()[0].threadId, b.threadId);
  assert.equal(owners.has(a.threadId), false);
  const reopened = await handlers.get("sweetiebot.celestai.open")({ cwd, threadId: a.threadId });
  assert.equal(reopened.session.threadId, a.threadId);
  const duplicate = await handlers.get("sweetiebot.celestai.dispatch")({ ...tracked, text: "Never replay" });
  assert.equal(duplicate.status, "existing");
  assert.equal(duplicate.receipt.completion, "completed");
  assert.equal(processes.length, 1);
  server.notify({ method: "turn/plan/updated", params: { threadId: b.threadId, turnId: "turn-b", explanation: "Plan", plan: [{ step: "Check", status: "completed" }] } });
  server.notify({ method: "item/completed", params: { threadId: b.threadId, turnId: "turn-b", item: { id: "summary", type: "reasoning", summary: ["Public summary"], content: ["Private reasoning"] } } });
  assert.ok(latest().find(tab => tab.threadId === b.threadId).messages.some(m => m.kind === "turnPlan" && m.steps[0].step === "Check"));
  assert.ok(!JSON.stringify(latest()).includes("Private reasoning"));
  assert.ok(latest().find(tab => tab.threadId === b.threadId).messages.some(m => m.kind === "reasoningSummary" && m.text === "Public summary"));
  server.notify({ method: "turn/completed", params: { threadId: b.threadId, turn: { id: "turn-b", status: "completed" } } });
  const reopenedKey = latest().find(tab => tab.threadId === a.threadId).key;
  await receive({ type: "permissions", key: reopenedKey });
  assert.equal(latest().find(tab => tab.key === reopenedKey).writeMode, true);
  const editing = receive({ type: "send", key: reopenedKey, text: "Edit the tracked file" });
  await settle();
  server.pending.get(a.threadId)({ turn: { id: "edit-turn" } });
  await editing;
  repository.state.workingTreeChanges = [{ uri: { fsPath: cwd + "/tracked.txt" } }];
  server.notify({ method: "item/completed", params: { threadId: a.threadId, turnId: "edit-turn", item: { id: "file", type: "fileChange", status: "completed", changes: [{ path: "tracked.txt", diff: "+new" }] } } });
  server.notify({ method: "turn/completed", params: { threadId: a.threadId, turn: { id: "edit-turn", status: "completed" } } });
  assert.equal(latest().find(tab => tab.key === reopenedKey).scmAttributed, true);
  const auto = handlers.get("sweetiebot.celestai.claimAutoCommit");
  assert.equal((await auto(root, "wrong", repository.state.HEAD.commit)).mode, "blocked");
  const claimed = await auto(root, "topic", repository.state.HEAD.commit);
  assert.equal(claimed.mode, "standalone");
  assert.deepEqual(claimed.model, { name: "GPT-6.2", effort: "high" });
  assert.deepEqual(claimed.paths, ["tracked.txt"]);
  assert.equal((await auto(root, "topic", repository.state.HEAD.commit)).mode, "blocked");
  assert.equal((await receive({ type: "send", key: reopenedKey, text: "Wait for commit" })).status, "not-admitted");
  handlers.get("sweetiebot.celestai.releaseAutoCommit")(claimed.token);
  assert.equal(latest().find(tab => tab.key === reopenedKey).canSend, true);
  shared = false;
  configChange({ affectsConfiguration: key => key === "sweetiebot.experimentalCodexSharedServer" });
  await settle();
  assert.equal(server.closed, true);
  assert.ok(latest().every(tab => !tab.canSend));
  await receive({ type: "reconnect", key: latest().find(tab => tab.threadId === a.threadId).key });
  assert.equal(processes.length, 2);
  assert.ok(latest().find(tab => tab.threadId === a.threadId).canSend);
  for (const subscription of context.subscriptions) subscription.dispose();
}

async function main() {
  await testAppServerInteractiveRequests();
  await testSharedHost();
  testRenderer();
  await testRouteAdapter();
  const accountServer = account => ({ request(method, params) { assert.equal(method, "account/read"); assert.deepEqual(params, { refreshToken: false }); return Promise.resolve(account); } });
  await checkAccount(accountServer({ requiresOpenaiAuth: true, account: { type: "chatgpt", email: "example@example.invalid" } }));
  await checkAccount(accountServer({ requiresOpenaiAuth: false, account: null }));
  await assert.rejects(checkAccount(accountServer({ requiresOpenaiAuth: true, account: null })), /sign-in required/);
  await assert.rejects(checkAccount(accountServer({})), /sign-in required/);
  const standard = { sandbox_mode: "workspace-write", approval_policy: "on-request", approvals_reviewer: "user" };
  const policyServer = (config, requirements = null) => ({ request(method) { return Promise.resolve(method === "config/read" ? { config } : { requirements }); } });
  assert.equal(await permitsWorkspaceWrite(policyServer(standard), "/trusted/project"), true);
  for (const config of [{ ...standard, sandbox_mode: "read-only" }, { ...standard, approval_policy: "never" }, { ...standard, approvals_reviewer: "auto_review" }, { ...standard, permissions: {} }, {}]) assert.equal(await permitsWorkspaceWrite(policyServer(config), "/trusted/project"), false);
  assert.equal(await permitsWorkspaceWrite(policyServer(standard, { allowedSandboxModes: ["read-only"] }), "/trusted/project"), false);
  assert.equal(await permitsWorkspaceWrite(policyServer(standard, { allowedApprovalPolicies: ["never"] }), "/trusted/project"), false);
  assert.deepEqual(normalizeModels([{ model: "x", hidden: true }, { model: "y", inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "high" }] }]).map(m => [m.model, m.image, m.efforts]), [["y", false, ["high"]]]);
  assert.equal(projectItem({ type: "reasoning", id: "hidden", content: ["private"] }, "turn"), null);
  assert.deepEqual(projectItem({ type: "reasoning", id: "summary", content: ["private"], summary: ["Public summary"] }, "turn"), { role: "Tool", kind: "reasoningSummary", id: "summary", turnId: "turn", status: "completed", text: "Public summary" });
  assert.deepEqual(projectPlan({ plan: [{ step: "Test", status: "completed" }, { step: "Invalid", status: "bad" }] }, "turn").steps, [{ step: "Test", status: "completed" }]);
  const io = { realpath: async p => p.endsWith("/escape") ? "/outside/file" : p, stat: async () => ({ isFile: () => true, size: 4 }), readFile: async () => Buffer.from("text") };
  assert.equal((await attachmentFor("/trusted/project", "notes.txt", io)).input.text, "User-attached file notes.txt:\ntext");
  await assert.rejects(workspaceFile("/trusted/project", "../outside", io), /outside/);
  await assert.rejects(workspaceFile("/trusted/project", "escape", io), /outside/);
  assert.deepEqual(parseFileReference("src/notes.md#L12-L14"), { path: "src/notes.md", line: 12 });
  for (const bad of ["command:git.push", "https://example.com", "//example.com/file", "%63ommand%3Agit.push"]) assert.equal(parseFileReference(bad), null);
  const state = new Map();
  const servers = [];
  const outputs = [];
  const commands = [];
  const adapterCommands = new Map();
  let confirmCommit = false;
  let approvalAnswer;
  let deferredApproval;
  let deferredPermissionReview;
  let urlAnswer = "Open URL";
  let permissionReviewAnswer = "Review permissions";
  let permissionChoice = "strict";
  let externalOpenResult = true;
  const approvalDetails = [];
  const urlDetails = [];
  const permissionDetails = [];
  let enableWrite = false;
  let resumeRecovery = false;
  let failSave = false;
  let allowWritePolicy = false;
  let signedIn = true;
  let selectedProvider = "codex";
  let fallbackShown = false;
  const responses = [];
  const promptInputs = [];
  const secretPrompts = [];
  const opened = [];
  const externalUrls = [];
  let name = "  Research   session  ";
  let provider, receive, configChange, workspaceChange;
  const settle = async () => { for (let i = 0; i < 500; i++) await Promise.resolve(); };
  let enabled = true;
  const disposable = () => ({ dispose() {} });
  const vscode = {
    env: { openExternal: async uri => { externalUrls.push(uri.value); return externalOpenResult; } },
    Uri: { parse: value => ({ value }) },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: "file", fsPath: "/trusted/project" } }],
      getConfiguration: () => ({ get: key => key === "experimentalCodexSidebar" ? enabled : false }),
      onDidChangeConfiguration(fn) { configChange = fn; return disposable(); },
      onDidChangeWorkspaceFolders(fn) { workspaceChange = fn; return disposable(); },
      async openTextDocument(options) { return options; }
    },
    commands: {
      async executeCommand(...args) { commands.push(args); },
      registerCommand(name, handler) { adapterCommands.set(name, handler); return disposable(); }
    },
    window: {
      registerWebviewViewProvider(id, value) {
        assert.equal(id, "sweetiebot.experimentalCodex");
        provider = value;
        return disposable();
      },
      async showWarningMessage(_text, options, action) {
        if (action === "Enable for this chat") return enableWrite ? action : undefined;
        if (action === "Open URL") { urlDetails.push(options.detail); return urlAnswer; }
        if (action === "Review permissions") { permissionDetails.push(options.detail); return permissionReviewAnswer; }
        if (action === "Approve once") { approvalDetails.push(options.detail); return approvalAnswer; }
        if (action === "Provide answers") return "Provide answers";
        if (action === "Decline") return "Decline";
        if (action === "Resume without replay") return resumeRecovery ? action : undefined;
        return options?.modal && confirmCommit ? "Continue" : undefined;
      },
      async showQuickPick(items, options = {}) {
        if (options.title === "Choose a coding provider") return items.find(item => item.id === selectedProvider);
        if (options.title === "Review Codex permission request") return items.find(item => item.value === permissionChoice);
        return items[0];
      },
      async showInformationMessage() { fallbackShown = true; return "Open experimental pane setting"; },
      async showTextDocument(doc) { opened.push(doc); },
      async showInputBox(options = {}) { if (options.password) secretPrompts.push(options); return promptInputs.length ? promptInputs.shift() : name; }
    }
  };
  const context = {
    subscriptions: [],
    workspaceState: { get: key => state.get(key), update: async (key, value) => {
      if (failSave) { failSave = false; throw Error("Injected storage failure"); }
      state.set(key, value);
    } }
  };
  function backend(cwd, notify, exit) {
    const threadId = "thread-" + (servers.length + 1);
    const server = {
      cwd, closed: false, calls: [], notify,
      async initialize() {},
      request(method, params) {
        this.calls.push({ method, params });
        if (method === "account/read") return Promise.resolve({ requiresOpenaiAuth: true, account: signedIn ? { type: "chatgpt", email: "private@example.invalid" } : null });
        if (method === "config/read") return Promise.resolve({ config: { sandbox_mode: allowWritePolicy ? "workspace-write" : "read-only", approval_policy: "on-request", approvals_reviewer: "user" } });
        if (method === "configRequirements/read") return Promise.resolve({ requirements: null });
        if (method === "thread/start") return Promise.resolve({ thread: { id: threadId } });
        if (method === "thread/read") {
          if (params.threadId === "agent-child") return Promise.resolve({ thread: {
            id: "agent-child", parentThreadId: threadId, cwd, historyMode: "paginated", turns: []
          } });
          if (params.threadId === "unknown") return Promise.reject(Error("Unknown thread"));
          return Promise.resolve({ thread: { id: params.threadId, cwd: params.threadId === "foreign" ? "/outside" : cwd, status: { type: params.threadId === "active" ? "active" : "notLoaded" }, ...(params.threadId === "direct-existing" ? { name: "Direct existing" } : {}) } });
        }
        if (method === "thread/resume") return Promise.resolve({ thread: { id: params.threadId, cwd, status: { type: "idle" }, turns: [] } });
        if (method === "turn/start") return new Promise(resolve => { this.finishStart = resolve; });
        if (method === "turn/interrupt") return Promise.resolve({});
        if (method === "model/list") return Promise.resolve({ data: [{ model: "test-model", displayName: "Test", supportedReasoningEfforts: [{ reasoningEffort: "high" }], defaultReasoningEffort: "high" }] });
        if (method === "thread/turns/list" && params.threadId === "agent-child") return Promise.resolve({ data: [{
          id: "agent-turn", status: "completed", items: [
            { type: "agentMessage", id: "agent-commentary", phase: "commentary", text: "Working…" },
            { type: "agentMessage", id: "agent-final", phase: "final_answer", text: "Verified subagent result" }
          ]
        }], nextCursor: null, backwardsCursor: null });
        if (method === "thread/turns/list") return Promise.resolve({ data: [], nextCursor: null, backwardsCursor: null });
        if (method === "thread/list") return Promise.resolve({ data: [{ id: "foreign", cwd: "/outside" }, { id: "active", cwd, status: { type: "active" } }, { id: "previous", cwd, name: "Previous chat" }] });
        throw Error("Unexpected method " + method);
      },
      respond(id, decision) { responses.push({ threadId, id, decision }); },
      respondRequest(id, result) { responses.push({ threadId, id, result }); },
      close(reason) { if (!this.closed) { this.closed = true; exit(reason || "Disconnected"); } }
    };
    servers.push(server);
    return server;
  }
  const owners = new Set();
  const claim = async id => {
    if (owners.has(id)) throw Error("Thread already owned");
    owners.add(id);
    return async () => { owners.delete(id); };
  };
  const mount = () => {
    registerExperimentalCodex(vscode, context, backend, claim);
    provider.resolveWebviewView({
      webview: {
        postMessage(message) { outputs.push(message); return Promise.resolve(true); },
        onDidReceiveMessage(fn) { receive = fn; return disposable(); }
      },
      onDidDispose: disposable
    });
  };
  const latest = () => outputs.filter(x => x.type === "state").at(-1).tabs;
  const adapter = (name, options = {}) => adapterCommands.get("sweetiebot.celestai." + name)({ cwd: "/trusted/project", ...options });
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
  await receive({ type: "fallback" });
  assert.equal(fallbackShown, true);
  assert.deepEqual(commands.pop(), ["workbench.action.openSettings", "sweetiebot.experimentalCodexSidebar"]);
  for (const unavailable of ["claude", "antigravity", "cancelled"]) {
    selectedProvider = unavailable;
    await receive({ type: "new" });
    assert.equal(servers.length, 0);
  }
  selectedProvider = "codex";
  await receive({ type: "new" });
  await receive({ type: "new" });
  assert.equal(servers.length, 2);
  assert.equal(latest().length, 2);
  assert.ok(latest().every(tab => tab.provider === "codex" && tab.providerLabel === "Codex"));
  for (const s of servers) {
    assert.deepEqual(s.calls[0], { method: "account/read", params: { refreshToken: false } });
    assert.equal(s.calls[1].params.sandbox, "read-only");
    assert.equal(s.calls[1].params.approvalPolicy, "never");
  }
  const [a, b] = latest().map(t => t.key);
  await receive({ type: "rename", key: a });
  assert.equal(latest()[0].label, "Research session");
  name = "   ";
  await receive({ type: "rename", key: a });
  assert.equal(latest()[0].label, "Research session");
  await receive({ type: "model", key: a });
  assert.equal(latest()[0].model, "Test");
  assert.equal(latest()[0].effort, "high");
  enableWrite = true;
  await receive({ type: "permissions", key: b });
  assert.equal(latest()[1].writeMode, false);
  allowWritePolicy = true;
  await receive({ type: "permissions", key: b });
  assert.equal(latest()[1].writeMode, true);
  assert.equal((await adapter("send", { threadId: "thread-2", text: "No automated writes" })).status, "not-admitted");
  const first = receive({ type: "send", key: a, text: "First" });
  const second = receive({ type: "send", key: b, text: "Second" });
  await settle();
  assert.equal(typeof servers[1].finishStart, "function");
  assert.equal(servers[0].calls.at(-1).params.sandboxPolicy.type, "readOnly");
  assert.equal(servers[0].calls.at(-1).params.model, "test-model");
  assert.equal(servers[0].calls.at(-1).params.effort, "high");
  assert.equal(servers[1].calls.at(-1).params.sandboxPolicy.type, "workspaceWrite");
  assert.equal(servers[1].calls.at(-1).params.sandboxPolicy.networkAccess, false);
  await receive({ type: "queue", key: a, text: "Queued A first" });
  await receive({ type: "queue", key: a, text: "Queued A second" });
  await receive({ type: "queue", key: b, text: "Do not queue writes" });
  assert.deepEqual(latest()[0].queue.map(q => q.text), ["Queued A first", "Queued A second"]);
  assert.equal(latest()[1].queue.length, 0);
  await receive({ type: "queuePause", key: a });
  const queueIds = latest()[0].queue.map(q => q.id);
  await receive({ type: "queueEdit", key: a, id: queueIds[0], text: "Edited first\nMultiline" });
  await receive({ type: "queueMove", key: a, id: queueIds[0], direction: 1 });
  assert.deepEqual(latest()[0].queue.map(q => q.text), ["Queued A second", "Edited first\nMultiline"]);
  await receive({ type: "queueMove", key: a, id: queueIds[0], direction: -1 });
  await receive({ type: "queueEdit", key: a, id: queueIds[0], text: "Queued A first" });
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
  assert.deepEqual(latest().map(t => t.messages.map(m => m.text)), [["First"], ["Second"]]);
  event(servers[0], "turn/started", { threadId: "thread-1", turn: { id: "stale-turn" } });
  event(servers[0], "item/agentMessage/delta", { threadId: "thread-1", turnId: "stale-turn", itemId: "stale", delta: "must not render" });
  servers[1].finishStart({ turn: { id: "turn-b" } });
  await second;
  assert.deepEqual(latest().map(t => t.messages.map(m => m.text)), [["First"], ["Second", "Final B"]]);
  promptInputs.push("release-notes", "4");
  servers[1].notify({ id: "elicitation-form", method: "mcpServer/elicitation/request", params: {
    threadId: "thread-2", turnId: null, serverName: "github", mode: "form", message: "Choose a project and priority",
    requestedSchema: { type: "object", required: ["project", "priority"], properties: {
      project: { type: "string", title: "Project", minLength: 1, maxLength: 40 },
      priority: { type: "integer", title: "Priority", minimum: 1, maximum: 5, default: 3 }
    } }
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "elicitation-form", result: {
    action: "accept", content: { project: "release-notes", priority: 4 }, _meta: null
  } });
  servers[1].notify({ id: "elicitation-url", method: "mcpServer/elicitation/request", params: {
    threadId: "thread-2", turnId: null, serverName: "github", environmentId: null, mode: "url", message: "Sign in", url: "https://example.invalid", elicitationId: "login"
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "elicitation-url", result: { action: "accept", content: null, _meta: null } });
  assert.equal(externalUrls.at(-1), "https://example.invalid");
  promptInputs.push("secret-value");
  servers[1].notify({ id: "user-input", method: "item/tool/requestUserInput", params: {
    threadId: "thread-2", turnId: "turn-b", itemId: "question",
    questions: [
      { id: "scope", header: "Scope", question: "Choose a scope", isOther: false, isSecret: false, options: [{ label: "Read-only", description: "No writes" }] },
      { id: "token", header: "Token", question: "Enter a token", isOther: false, isSecret: true, options: null }
    ], isBlocking: true, autoResolutionMs: null
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "user-input", result: {
    answers: { scope: { answers: ["Read-only"] }, token: { answers: ["secret-value"] } }
  } });
  assert.equal(secretPrompts.at(-1).password, true);
  assert.equal(JSON.stringify(outputs).includes("secret-value"), false);
  event(servers[1], "item/completed", { threadId: "thread-2", turnId: "turn-b", item: {
    id: "agent-call", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
    senderThreadId: "thread-2", receiverThreadIds: ["agent-child"], prompt: "private subagent prompt",
    model: null, reasoningEffort: null, agentsStates: { "agent-child": { status: "completed", message: null } }
  } });
  await settle();
  const agentCall = latest()[1].messages.find(message => message.id === "agent-call");
  assert.equal(agentCall.agents[0].result, "Verified subagent result");
  assert.equal(JSON.stringify(latest()).includes("private subagent prompt"), false);
  event(servers[1], "item/started", { threadId: "thread-2", turnId: "turn-b", item: { id: "cmd", type: "commandExecution", command: "git status", status: "inProgress" } });
  event(servers[1], "item/commandExecution/outputDelta", { threadId: "thread-2", turnId: "turn-b", itemId: "cmd", delta: "\nclean" });
  assert.equal(latest()[1].messages.at(-1).text, "git status\nclean");
  approvalAnswer = "Approve once";
  servers[0].notify({ id: "denied", method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-a", command: "git status" } });
  servers[1].notify({ id: "approved", method: "item/commandExecution/requestApproval", params: { threadId: "thread-2", turnId: "turn-b", itemId: "cmd", command: "git status" } });
  await Promise.resolve();
  assert.deepEqual(responses.filter(response => response.decision), [{ threadId: "thread-1", id: "denied", decision: "decline" }, { threadId: "thread-2", id: "approved", decision: "accept" }]);
  servers[1].notify({ id: "network", method: "item/commandExecution/requestApproval", params: { threadId: "thread-2", turnId: "turn-b", networkApprovalContext: { host: "example.com" }, command: "git status" } });
  assert.equal(responses.at(-1).decision, "decline");
  assert.ok(approvalDetails[0].includes("Thread: thread-2") && approvalDetails[0].includes("Turn: turn-b") && approvalDetails[0].includes("Request: approved"));
  const beforeDuplicate = responses.length;
  servers[1].notify({ id: "approved", method: "item/commandExecution/requestApproval", params: { threadId: "thread-2", turnId: "turn-b", itemId: "cmd", command: "git status" } });
  await settle();
  assert.equal(responses.length, beforeDuplicate);
  servers[1].notify({ id: "foreign-request", method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-a", itemId: "cmd", command: "git status" } });
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "foreign-request", decision: "decline" });
  approvalAnswer = new Promise(resolve => { deferredApproval = resolve; });
  servers[1].notify({ id: "resolved-elsewhere", method: "item/commandExecution/requestApproval", params: { threadId: "thread-2", turnId: "turn-b", itemId: "cmd", command: "git status" } });
  assert.equal(latest()[1].approvalCount, 1);
  event(servers[1], "serverRequest/resolved", { threadId: "thread-1", requestId: "resolved-elsewhere" });
  assert.equal(latest()[1].approvalCount, 1);
  event(servers[1], "serverRequest/resolved", { threadId: "thread-2", requestId: "resolved-elsewhere" });
  assert.equal(latest()[1].approvalCount, 0);
  const beforeResolved = responses.length;
  deferredApproval("Approve once");
  await settle();
  assert.equal(responses.length, beforeResolved);
  event(servers[1], "turn/diff/updated", { threadId: "thread-2", turnId: "turn-b", diff: "--- a/file\n+++ b/file" });
  assert.equal(latest()[1].hasDiff, true);
  await receive({ type: "diff", key: b });

  assert.deepEqual(opened.at(-1), { language: "diff", content: "--- a/file\n+++ b/file" });

  urlAnswer = "Open URL";
  servers[1].notify({ id: "mcp-url-open", method: "mcpServer/elicitation/request", params: {
    threadId: "thread-2", turnId: "turn-b", serverName: "github", environmentId: "oauth",
    mode: "url", message: "Complete the GitHub authorization step",
    url: "https://github.com/login/oauth/authorize?client_id=example", elicitationId: "github-oauth"
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "mcp-url-open", result: { action: "accept", content: null, _meta: null } });
  assert.equal(externalUrls.at(-1), "https://github.com/login/oauth/authorize?client_id=example");
  assert.ok(urlDetails.at(-1).includes("Complete the GitHub authorization step"));

  const beforeUnsafeUrl = externalUrls.length;
  servers[1].notify({ id: "mcp-url-unsafe", method: "mcpServer/elicitation/request", params: {
    threadId: "thread-2", turnId: "turn-b", serverName: "untrusted", environmentId: null,
    mode: "url", message: "Open this link", url: "javascript:alert(1)", elicitationId: "unsafe"
  } });
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "mcp-url-unsafe", result: { action: "decline", content: null, _meta: null } });
  assert.equal(externalUrls.length, beforeUnsafeUrl);

  urlAnswer = "Decline";
  servers[1].notify({ id: "mcp-url-decline", method: "mcpServer/elicitation/request", params: {
    threadId: "thread-2", turnId: "turn-b", serverName: "github", environmentId: null,
    mode: "url", message: "Continue sign-in", url: "https://github.com/login", elicitationId: "declined"
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "mcp-url-decline", result: { action: "decline", content: null, _meta: null } });
  assert.equal(externalUrls.length, beforeUnsafeUrl);

  urlAnswer = "Open URL";
  externalOpenResult = false;
  servers[1].notify({ id: "mcp-url-open-failed", method: "mcpServer/elicitation/request", params: {
    threadId: "thread-2", turnId: "turn-b", serverName: "github", environmentId: null,
    mode: "url", message: "Continue sign-in", url: "https://github.com/login", elicitationId: "failed"
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "mcp-url-open-failed", result: { action: "cancel", content: null, _meta: null } });
  externalOpenResult = true;

  permissionReviewAnswer = "Review permissions";
  permissionChoice = "strict";
  servers[1].notify({ id: "permissions-strict", method: "item/permissions/requestApproval", params: {
    threadId: "thread-2", turnId: "turn-b", itemId: "permission-item", cwd: "/trusted/project",
    startedAtMs: 123, environmentId: null, reason: "Read project documentation and use the network",
    permissions: { network: { enabled: true }, fileSystem: { read: ["/trusted/project/docs"], write: null } }
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "permissions-strict", result: {
    permissions: { network: { enabled: true }, fileSystem: { read: ["/trusted/project/docs"], write: null } },
    scope: "turn", strictAutoReview: true
  } });
  assert.ok(permissionDetails.at(-1).includes("Network access: enabled") && permissionDetails.at(-1).includes("/trusted/project/docs"));

  permissionChoice = "session";
  servers[1].notify({ id: "permissions-session", method: "item/permissions/requestApproval", params: {
    threadId: "thread-2", turnId: "turn-b", itemId: "permission-item-session", cwd: "/trusted/project",
    startedAtMs: 124, environmentId: null, reason: "Read another source folder",
    permissions: { network: null, fileSystem: { read: ["/trusted/project/source"], write: null } }
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "permissions-session", result: {
    permissions: { fileSystem: { read: ["/trusted/project/source"], write: null } }, scope: "session"
  } });

  permissionReviewAnswer = "Decline";
  servers[1].notify({ id: "permissions-decline", method: "item/permissions/requestApproval", params: {
    threadId: "thread-2", turnId: "turn-b", itemId: "permission-item-decline", cwd: "/trusted/project",
    startedAtMs: 125, environmentId: null, reason: "Write outside the workspace",
    permissions: { network: null, fileSystem: { read: [], write: ["/outside"] } }
  } });
  await settle();
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "permissions-decline", result: { permissions: {}, scope: "turn" } });

  permissionReviewAnswer = "Review permissions";
  servers[1].notify({ id: "permissions-foreign-cwd", method: "item/permissions/requestApproval", params: {
    threadId: "thread-2", turnId: "turn-b", itemId: "permission-item-foreign", cwd: "/outside",
    startedAtMs: 126, environmentId: null, reason: null,
    permissions: { network: { enabled: true }, fileSystem: null }
  } });
  assert.deepEqual(responses.at(-1), { threadId: "thread-2", id: "permissions-foreign-cwd", result: { permissions: {}, scope: "turn" } });

  event(servers[0], "turn/completed", { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } });
  assert.equal(latest()[0].canSend, false);
  await receive({ type: "send", key: a, text: "Too soon" });
  assert.equal(servers[0].calls.filter(c => c.method === "turn/start").length, 1);
  servers[0].finishStart({ turn: { id: "turn-a" } });
  await first;
  await receive({ type: "saveDraft", key: a, text: "Persistent draft A" });
  assert.equal(latest()[0].savedDraft, "Persistent draft A");
  assert.deepEqual(latest()[0].messages.map(m => m.text), ["First", "Final A"]);
  assert.equal(latest()[0].completion.turnId, "turn-a");
  assert.equal(latest()[0].canSend, false);
  assert.equal(latest()[0].queuePaused, true);
  assert.equal(servers[0].calls.filter(c => c.method === "turn/start").length, 1);

  approvalAnswer = new Promise(resolve => { deferredApproval = resolve; });
  permissionReviewAnswer = new Promise(resolve => { deferredPermissionReview = resolve; });
  servers[1].notify({ id: "cancel-pending", method: "item/commandExecution/requestApproval", params: { threadId: "thread-2", turnId: "turn-b", itemId: "cmd", command: "git status" } });
  servers[1].notify({ id: "cancel-permission", method: "item/permissions/requestApproval", params: {
    threadId: "thread-2", turnId: "turn-b", itemId: "permission-item-cancel", cwd: "/trusted/project",
    startedAtMs: 127, environmentId: null, reason: "Read a source directory",
    permissions: { network: null, fileSystem: { read: ["/trusted/project/source"], write: null } }
  } });
  await settle();
  assert.equal(latest()[1].approvalCount, 2);
  await receive({ type: "stop", key: b });
  assert.deepEqual(responses.find(response => response.id === "cancel-pending"), { threadId: "thread-2", id: "cancel-pending", decision: "cancel" });
  assert.deepEqual(responses.find(response => response.id === "cancel-permission"), { threadId: "thread-2", id: "cancel-permission", result: { permissions: {}, scope: "turn" } });
  const beforeCancelled = responses.length;
  deferredApproval("Approve once");
  deferredPermissionReview("Review permissions");
  await settle();
  assert.equal(responses.length, beforeCancelled);
  await receive({ type: "stop", key: b });
  assert.equal(servers[1].calls.filter(c => c.method === "turn/interrupt").length, 1);
  assert.equal(servers[1].calls.at(-1).params.turnId, "turn-b");
  event(servers[1], "turn/completed", { threadId: "thread-2", turn: { id: "turn-b", status: "interrupted" } });

  allowWritePolicy = false;
  await receive({ type: "send", key: b, text: "Do not widen policy" });
  assert.equal(latest()[1].writeMode, false);
  assert.equal(servers[1].calls.filter(c => c.method === "turn/start").length, 1);
  enabled = false;
  configChange({ affectsConfiguration: () => true });
  assert.equal(latest().length, 0);
  assert.ok(servers.every(s => s.closed));
  await receive({ type: "new" });
  assert.equal(servers.length, 2);
  assert.equal((await adapter("sessions")).status, "unavailable");
  await receive({ type: "scm", action: "commit" });
  assert.equal(commands.length, 3);
  await settle();
  enabled = true;
  mount();
  await receive({ type: "ready" });
  assert.equal(latest().length, 2);
  assert.ok(latest().every(t => t.reconnectable));
  assert.equal(latest()[0].label, "Research session");
  await receive({ type: "reconnect", key: latest()[0].key });
  assert.deepEqual(servers[2].calls[1], { method: "thread/read", params: { threadId: "thread-1", includeTurns: false } });
  assert.equal(servers[2].calls[2].method, "thread/resume");
  assert.equal(servers[2].calls[2].params.threadId, "thread-1");
  assert.equal(latest()[0].queuePaused, true);
  assert.equal(latest()[0].savedDraft, "Persistent draft A");
  assert.deepEqual(latest()[0].queue.map(q => q.text), ["Queued A first", "Queued A second"]);
  assert.equal(servers[2].calls.filter(c => c.method === "turn/start").length, 0);
  const restoredKey = latest()[0].key;
  await receive({ type: "queueResume", key: restoredKey });
  await settle();
  const recoveredServer = servers[2];
  assert.equal(recoveredServer.calls.at(-1).params.input[0].text, "Queued A first");
  event(recoveredServer, "turn/started", { threadId: "thread-1", turn: { id: "queued-first" } });
  recoveredServer.finishStart({ turn: { id: "queued-first" } });
  await settle();
  event(recoveredServer, "turn/completed", { threadId: "thread-1", turn: { id: "queued-first", status: "completed" } });
  await settle();
  assert.equal(recoveredServer.calls.at(-1).params.input[0].text, "Queued A second");
  event(recoveredServer, "turn/started", { threadId: "thread-1", turn: { id: "queued-second" } });
  recoveredServer.finishStart({ turn: { id: "queued-second" } });
  await settle();
  event(recoveredServer, "turn/completed", { threadId: "thread-1", turn: { id: "queued-second", status: "completed" } });
  await settle();
  assert.equal(latest()[0].queue.length, 0);
  assert.equal(latest()[0].completion.turnId, "queued-second");
  await receive({ type: "history" });
  assert.equal(latest().length, 3);
  assert.equal(latest().at(-1).label, "Previous chat");
  assert.equal(servers.at(-1).calls[2].method, "thread/resume");
  assert.equal(servers.at(-1).calls[2].params.threadId, "previous");
  assert.ok(servers[3].closed);
  await receive({ type: "history" });
  assert.equal(latest().length, 3);
  assert.equal((await adapter("sessions", { cwd: "/other/worktree" })).status, "unavailable");
  for (const id of ["unknown", "foreign", "active"]) {
    assert.equal((await adapter("open", { threadId: id })).status, "unavailable");
    assert.deepEqual(servers.at(-1).calls.map(c => c.method), ["account/read", "thread/read"]);
    assert.ok(servers.at(-1).closed);
    assert.equal(latest().length, 3);
  }
  assert.equal((await adapter("open", { threadId: "../foreign" })).status, "invalid");
  owners.add("other-window");
  assert.equal((await adapter("open", { threadId: "other-window" })).status, "unavailable");
  assert.deepEqual(servers.at(-1).calls.map(c => c.method), ["account/read"]);
  assert.equal(owners.has("other-window"), true);
  owners.delete("other-window");
  const initialCount = servers.length;
  const opening = adapter("open", { threadId: "direct-existing" });
  const duplicate = await adapter("open", { threadId: "direct-existing" });
  assert.equal(duplicate.status, "connecting");
  assert.equal((await opening).session.threadId, "direct-existing");
  assert.equal(servers.length, initialCount + 1);
  assert.deepEqual(servers.at(-1).calls.map(c => c.method), ["account/read", "thread/read", "thread/resume", "thread/turns/list"]);
  assert.equal(latest().at(-1).label, "Direct existing");
  name = "direct-existing";
  await receive({ type: "resumeId" });
  assert.equal(servers.length, initialCount + 1);
  assert.deepEqual(outputs.at(-1), { type: "select", key: latest().at(-1).key });
  const directKey = latest().at(-1).key;
  await receive({ type: "close", key: directKey });
  await settle();
  assert.equal(owners.has("direct-existing"), false);
  await receive({ type: "resumeId" });
  assert.equal(servers.length, initialCount + 2);
  assert.equal(latest().at(-1).threadId, "direct-existing");
  assert.deepEqual(outputs.at(-1), { type: "select", key: latest().at(-1).key });
  assert.ok(commands.every(args => !args[0].startsWith("chatgpt.")));

  assert.equal((await adapter("send", { threadId: "unknown", text: "Wrong thread" })).status, "not-found");
  const known = await adapter("open", { threadId: "thread-1" });
  assert.equal(known.status, "ok");
  assert.equal(known.session.threadId, "thread-1");
  const newSession = await adapter("open");
  assert.equal(newSession.status, "ok");
  const target = servers.at(-1);
  const targetId = newSession.session.threadId;
  assert.equal(latest().at(-1).background, true);
  const acceptedBefore = outputs.filter(x => x.type === "accepted").length;
  const sending = adapter("send", { threadId: targetId, text: "Direct prompt" });
  assert.equal((await adapter("send", { threadId: targetId, text: "Overlap" })).status, "not-admitted");
  await settle();
  assert.equal(target.calls.at(-1).params.sandboxPolicy.type, "readOnly");
  event(target, "turn/started", { threadId: targetId, turn: { id: "direct-turn" } });
  target.finishStart({ turn: { id: "direct-turn" } });
  assert.deepEqual(await sending, { status: "admitted", threadId: targetId, turnId: "direct-turn" });
  assert.equal(outputs.filter(x => x.type === "accepted").length, acceptedBefore);
  await receive({ type: "queue", key: latest().find(t => t.threadId === targetId).key, text: "After cancel" });
  assert.equal((await adapter("cancel", { threadId: targetId, turnId: "stale-turn" })).status, "not-admitted");
  assert.equal((await adapter("cancel", { threadId: targetId, turnId: "direct-turn" })).status, "requested");
  event(target, "turn/completed", { threadId: targetId, turn: { id: "direct-turn", status: "interrupted" } });
  const adapterState = await adapter("sessions");
  const completed = adapterState.sessions.find(t => t.threadId === targetId);
  assert.equal(completed.completedTurnId, "direct-turn");
  assert.equal(completed.lastCompletion.status, "interrupted");
  assert.equal(completed.queuedCount, 1);
  assert.equal(completed.queuePaused, true);
  assert.equal(completed.cwd, "/trusted/project");
  assert.ok(!JSON.stringify(adapterState).includes("After cancel"));
  assert.equal(latest().find(t => t.threadId === targetId).completion.turnId, "direct-turn");
  assert.ok(!JSON.stringify(adapterState).includes("Direct prompt"));
  assert.ok(!JSON.stringify(outputs).includes("private@example.invalid"));
  await settle();
  const threadOne = latest().find(t => t.threadId === "thread-1");
  const priorStarts = recoveredServer.calls.filter(c => c.method === "turn/start").length;
  failSave = true;
  assert.equal((await adapter("send", { threadId: "thread-1", text: "Must not send without receipt" })).status, "not-admitted");
  await settle();
  assert.equal(recoveredServer.calls.filter(c => c.method === "turn/start").length, priorStarts);
  failSave = true;
  await receive({ type: "queue", key: threadOne.key, text: "Must not survive failed queue save" });
  await settle();
  assert.equal(latest().find(t => t.threadId === "thread-1").queue.length, 0);
  const interruptedSend = adapter("send", { threadId: "thread-1", text: "Already attempted" });
  await settle();
  event(recoveredServer, "turn/started", { threadId: "thread-1", turn: { id: "uncertain-turn" } });
  recoveredServer.finishStart({ turn: { id: "uncertain-turn" } });
  assert.equal((await interruptedSend).status, "admitted");
  await receive({ type: "queue", key: threadOne.key, text: "Unsent follow-up" });
  recoveredServer.close("Lost connection");
  await settle();
  assert.equal(latest().find(t => t.threadId === "thread-1").recovery, true);
  assert.equal(latest().find(t => t.threadId === "thread-1").queuePaused, true);

  vscode.workspace.workspaceFolders[0].uri.fsPath = "/other/worktree";
  workspaceChange();
  await settle();
  assert.equal(latest().length, 0);
  assert.equal((await adapter("sessions")).status, "unavailable");
  vscode.workspace.workspaceFolders[0].uri.fsPath = "/trusted/project";
  workspaceChange();
  await settle();
  const restored = latest().find(t => t.threadId === "thread-1");
  assert.ok(restored);
  assert.equal(restored.recovery, true);
  assert.deepEqual(restored.queue.map(q => q.text), ["Unsent follow-up"]);
  const reopened = await adapter("open", { threadId: "thread-1" });
  assert.equal(reopened.status, "ok");
  const reopenedServer = servers.at(-1);
  assert.equal(reopenedServer.calls.find(c => c.method === "thread/resume").params.threadId, "thread-1");
  assert.equal(reopenedServer.calls.filter(c => c.method === "thread/start").length, 0);
  assert.equal((await adapter("send", { threadId: "thread-1", text: "Blocked until review" })).status, "not-admitted");
  await receive({ type: "queueResume", key: restored.key });
  assert.equal(latest().find(t => t.threadId === "thread-1").recovery, true);
  resumeRecovery = true;
  await receive({ type: "queueResume", key: restored.key });
  await settle();
  assert.equal(reopenedServer.calls.at(-1).params.input[0].text, "Unsent follow-up");
  assert.equal(reopenedServer.calls.filter(c => c.method === "turn/start").length, 1);
  event(reopenedServer, "turn/started", { threadId: "thread-1", turn: { id: "follow-up-turn" } });
  reopenedServer.finishStart({ turn: { id: "follow-up-turn" } });
  await settle();
  event(reopenedServer, "turn/completed", { threadId: "thread-1", turn: { id: "follow-up-turn", status: "completed" } });
  await settle();
  event(recoveredServer, "account/updated", { authMode: "chatgpt" });
  assert.equal(latest().find(t => t.threadId === "thread-1").canSend, true);
  event(reopenedServer, "account/updated", { authMode: "chatgpt" });
  assert.ok(latest().every(t => !t.savedDraft));
  assert.ok(outputs.some(x => x.type === "resetDrafts"));
  await settle();
  assert.ok(latest().every(t => t.queue.length === 0));
  assert.ok(latest().every(t => !t.canSend && !t.writeMode && t.messages.length === 0));
  signedIn = false;
  await receive({ type: "reconnect", key: latest()[0].key });
  assert.ok(servers.at(-1).closed);
  assert.deepEqual(servers.at(-1).calls.map(c => c.method), ["account/read"]);
  assert.match(latest()[0].status, /sign-in required/);
  console.log("Experimental Codex sidebar regression checks passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
