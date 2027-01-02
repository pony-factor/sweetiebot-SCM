"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const { companionRoot } = require("../companion");
const { createProviderRegistry, createExternalConversations } = require(path.join(companionRoot, "agents/registry"));
const { createRuntimeSetup } = require(path.join(companionRoot, "agents/runtime-setup"));
const { createCodexLifecycle } = require(path.join(companionRoot, "codex/experimental-sidebar-lifecycle"));
const { createInterface } = require("node:readline");
const { sidebarHtml } = require("./view");
const { readAppearance } = require("./appearance");
const { projectAccount, projectLimits, projectTokenUsage, createTurnKeepAwake } = require("./usage");
const { modelSnapshot, readRepository, sameCheckout, completedReceipt, eligibleAutomatic } = require("./scm");
const { createWorkspacePool } = require("./pool");
const { claimThread } = require("./ownership");
const { restoreQueue, restoreRecovery, restoreCompletion, canEnqueue, editQueue, moveQueue, restoreDraft, snapshot } = require("./queue");
const { registerConversationAdapter, validThreadId } = require("./adapter");
const { MAX_DIFF, MAX_ATTACHMENTS, bounded, normalizeModels, projectItem, projectPlan, upsertItem, workspaceFile, attachmentFor, parseFileReference } = require("./features");
const { normalizeIntegrations, publicIntegrations, normalizeInstructionSources, requiresMcpAuthentication, safeAuthorizationUrl, buildTurnInput } = require("./integrations");
const { normalizeUserInputQuestions, normalizeMcpElicitation, normalizeMcpElicitationUrl, normalizeRequestedPermissions, projectSubagentResult } = require("./interactions");

const VIEW = "sweetiebot.experimentalCodex";
const SETTING = "experimentalCodexSidebar";
const SHARED_SETTING = "experimentalCodexSharedServer";
const SAVED_TABS = "experimentalCodex.tabs";
const MAX_EARLY_EVENTS = 256;
const MAX_EARLY_CHARS = 1000000;
const MAX_APPROVAL_IDS = 4096;
const requestIdValid = id => typeof id === "string" && id.length > 0 && id.length <= 256 || Number.isSafeInteger(id);
const eventTurn = message => ["turn/started", "turn/completed"].includes(message.method) ? message.params?.turn?.id : message.params?.turnId;
const SCM_COMMANDS = new Map([["scm", "workbench.view.scm"], ["commit", "sweetiebot.commit"], ["settings", "sweetiebot.openSettings"]]);
const normalizeLabel = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 80) : "";

// The experimental pane starts read-only. Never widen Codex’s existing policy.
const policy = { approvalPolicy: "never", sandbox: "read-only" };
const turnPolicy = { approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } };

async function checkAccount(server) {
  // Codex owns credentials and token refresh. Inspect only whether auth is required.
  const result = await server.request("account/read", { refreshToken: false });
  if (typeof result?.requiresOpenaiAuth !== "boolean" ||
      (result.requiresOpenaiAuth && !result.account)) {
    throw Error("Codex sign-in required or unavailable. Sign in using the official Codex pane or CLI, then reconnect.");
  }
  return projectAccount(result);
}

async function permitsWorkspaceWrite(server, cwd) {
  // Unrecognized or restricted configurations must use the official client.
  const { config } = await server.request("config/read", { cwd, includeLayers: false }) || {};
  if (!config || config.sandbox_mode !== "workspace-write" || config.approval_policy !== "on-request" ||
      (config.approvals_reviewer != null && config.approvals_reviewer !== "user") ||
      config.permissions != null || config.default_permissions != null ||
      config.permission_profile != null) return false;
  const { requirements } = await server.request("configRequirements/read", {}) || {};
  if (requirements === null) return true;
  if (!requirements || typeof requirements !== "object") return false;
  const allows = (values, expected) => values == null || (Array.isArray(values) && values.includes(expected));
  return allows(requirements.allowedSandboxModes, "workspace-write") &&
    allows(requirements.allowedApprovalPolicies, "on-request") &&
    allows(requirements.allowedApprovalsReviewers, "user");
}

class AppServer {
  constructor(cwd, onEvent, onExit, launch = spawn) {
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.proc = launch("codex", ["app-server"], {
      cwd, shell: false, stdio: ["pipe", "pipe", "ignore"]
    });
    this.terminated = new Promise(resolve => this.proc.once("close", resolve));
    this.lines = createInterface({ input: this.proc.stdout });
    this.lines.on("line", line => {
      try {
        const message = JSON.parse(line);
        if (message.method && message.id !== undefined) {
          // The host owns the decision; no renderer-supplied RPC is accepted.
          if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request", "item/permissions/requestApproval"].includes(message.method)) onEvent(message);
          else this.write({ id: message.id, error: { code: -32601, message: "Unsupported server request" } });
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

  respond(id, decision) {
    this.write({ id, result: { decision } });
  }

  respondRequest(id, result) {
    this.write({ id, result });
  }

  async initialize() {
    const result = await this.request("initialize", { clientInfo: { name: "sweetiebot", title: "Sweetiebot", version: "0.1.0" } });
    this.write({ method: "initialized", params: {} });
    return result;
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

function registerExperimentalCodex(vscode, context, makeServer,
  claim = id => claimThread(context.globalStorageUri?.scheme === "file" ? context.globalStorageUri.fsPath : null, id), externalHost) {
  const enabled = () => vscode.workspace.isTrusted &&
    vscode.workspace.getConfiguration("sweetiebot").get(SETTING, false);
  const launch = makeServer || ((...args) => new AppServer(...args));
  const pool = createWorkspacePool(launch);
  const makeConnection = (...args) => vscode.workspace.getConfiguration("sweetiebot").get(SHARED_SETTING, false) ? pool.acquire(...args) : launch(...args);
  const tabs = new Map();
  const keepAwake = makeServer ? null : createTurnKeepAwake();
  const updateWake = () => keepAwake?.update(Boolean(workspaceCwd() && vscode.workspace.getConfiguration("sweetiebot").get("codexKeepAwake", true) && [...tabs.values()].some(tab => tab.submitted && tab.busy && !tab.interrupting && !tab.approvals?.size && tab.server && !tab.server.closed)));
  let view, adapterLifecycle;
  let count = 0, queueSequence = 0;
  const workspaceCwd = () => {
    const folders = vscode.workspace.workspaceFolders || [];
    return enabled() && folders.length === 1 && folders[0].uri.scheme === "file" && !vscode.env.remoteName ? folders[0].uri.fsPath : null;
  };
  const runtimeRoot = context.globalStorageUri?.scheme === "file" ? context.globalStorageUri.fsPath : undefined;
  const reviewRuntime = createRuntimeSetup({ workspace: workspaceCwd, root: runtimeRoot,
    confirm: (...args) => vscode.window.showWarningMessage(...args),
    report: (...args) => vscode.window.showInformationMessage(...args) });
  const external = createExternalConversations({
    host: externalHost, workspace: workspaceCwd,
    capacity: () => tabs.size + external.size() < 8,
    confirm: async (label, cwd) => await vscode.window.showWarningMessage(
      "Start a text-only " + label + " conversation?",
      { modal: true, detail: "Prompts go to " + label + ". No tools or workspace attachments are enabled. Workspace: " + cwd },
      "Continue") === "Continue",
    render: () => render(),
    copy: text => vscode.env.clipboard.writeText(text),
    pickModel: (label, choices) => vscode.window.showQuickPick(choices, { title: "Choose " + label + " model", ignoreFocusOut: true }),
    accepted: (key, text) => { void view?.webview.postMessage({ type: "accepted", key, text }); }
  });
  const providers = createProviderRegistry({
    workspace: workspaceCwd,
    runtimeRoot,
    reviewRuntime,
    external,
    pick: entries => vscode.window.showQuickPick(entries, { title: "Choose a coding provider", placeHolder: "Start a new conversation", ignoreFocusOut: true }),
    notify: message => void vscode.window.showWarningMessage(message),
    openCodex: () => createTab()
  });
  const stateKey = cwd => SAVED_TABS + ":" + cwd;
  let saving = Promise.resolve();
  const persist = () => {
    const cwd = workspaceCwd();
    if (!cwd) return Promise.resolve(false);
    const sessions = [...tabs.values()].filter(t => t.cwd === cwd && t.threadId && t.verified).map(snapshot);
    const ids = sessions.map(t => t.id);
    saving = saving.then(async () => {
      try { await context.workspaceState.update(stateKey(cwd), { cwd, ids, sessions }); return true; }
      catch { void vscode.window.showWarningMessage("Could not save experimental Codex tabs."); return false; }
    });
    return saving;
  };
  const restore = () => {
    const cwd = workspaceCwd();
    if (!cwd || tabs.size) return;
    const saved = context.workspaceState.get(stateKey(cwd)) || context.workspaceState.get(SAVED_TABS);
    if (saved?.cwd !== cwd || !Array.isArray(saved.ids)) return;
    for (const threadId of [...new Set(saved.ids)].slice(0, 8)) {
      if (!validThreadId(threadId)) continue;
      const key = String(++count);
      const entry = Array.isArray(saved.sessions) ? saved.sessions.find(s => s?.id === threadId) : null;
      const label = normalizeLabel(entry?.label);
      const completion = restoreCompletion(entry?.completion);
      const queue = restoreQueue(entry?.queue), recovery = restoreRecovery(entry?.recovery);
      tabs.set(key, { key, label: label || "Chat " + count, cwd, threadId, verified: true, busy: false, status: "Reconnect to resume", messages: [], savedDraft: restoreDraft(entry?.draft), queue, queuePaused: Boolean(queue.length || recovery), recovery, lastCompletion: completion, completedTurnId: completion?.turnId });
    }
  };

  const render = () => {
    updateWake();
    if (!view) return;
    void view.webview.postMessage({ type: "state", available: Boolean(workspaceCwd()), tabs: [...[...tabs.values()].map(t => ({
      key: t.key, provider: "codex", providerLabel: "Codex", threadId: t.verified ? t.threadId : null, label: t.label, status: t.status, background: Boolean(t.background), completion: t.lastCompletion || null, busy: t.busy, starting: Boolean(t.starting),
      approvalCount: t.approvals?.size || 0,
      account: t.account || null, limits: t.limits || null, tokenUsage: t.tokenUsage || null, usageLoading: Boolean(t.usageLoading), usageError: t.usageError || "",
      canRefreshUsage: Boolean(t.verified && !t.connecting && t.server && !t.server.closed && !t.usageLoading),
      integrations: t.integrations ? publicIntegrations(t.integrations) : null, integrationsLoading: Boolean(t.integrationsLoading), integrationsError: t.integrationsError || "", integrationsStale: Boolean(t.integrationsStale), integrationsUpdatedAt: t.integrationsUpdatedAt || null,
      canRefreshIntegrations: Boolean(t.verified && !t.connecting && t.server && !t.server.closed && !t.integrationsLoading), canReloadMcp: Boolean(t.verified && !t.connecting && !t.busy && !t.starting && !t.configuring && t.server && !t.server.closed),
      oauthStatus: t.oauthStatus || "", mcpStartup: t.mcpStartup || {}, selectedSkillKey: t.selectedSkillKey || null,
      selectedSkillName: t.integrations?.skills.find(skill => skill.key === t.selectedSkillKey)?.displayName || null,
      startedAt: t.busy ? t.turnStartedAt || null : null, durationMs: t.turnDurationMs ?? null,
      cancellable: Boolean(t.turnId && t.busy && !t.interrupting), canSend: Boolean(!scmPending && t.threadId && !t.busy && !t.starting && !t.configuring && !t.queueSaving && !t.recovery && !t.queue?.length && t.server && !t.server.closed),
      cwd: t.cwd, savedDraft: t.savedDraft || "", queue: (t.queue || []).map(q => ({ id: q.id, text: q.text })), queuePaused: Boolean(t.queuePaused), queueSaving: Boolean(t.queueSaving), recovery: Boolean(t.recovery?.uncertain),
      canQueue: Boolean(t.verified && !t.connecting && !t.configuring && !t.queueSaving && !t.writeMode && !t.attachments?.length && !t.selectedSkillKey && t.server && !t.server.closed && !t.recovery?.uncertain && canEnqueue(t.queue || [], "x")),
      canResumeQueue: Boolean(!t.busy && !t.starting && !t.configuring && !t.queueSaving && t.server && !t.server.closed && !t.writeMode && !t.attachments?.length && (t.queuePaused && t.queue?.length || t.recovery?.uncertain)), reconnectable: Boolean(t.threadId && !t.busy && (!t.server || t.server.closed)), messages: t.messages.map(({ files, approvalCommand, ...m }) => ({ ...m, files: files?.map(f => f.path) })),
      scmPending,
      scmAttributed: Boolean(t.scmReceipt && !t.scmReceipt.consumed),
      model: t.model?.label || "Current model", effort: t.effort || "Current effort", writeMode: Boolean(t.writeMode),
      attachments: (t.attachments || []).map(a => a.name), hasDiff: Boolean(t.diff), configuring: Boolean(t.configuring)
    })), ...external.state()] });
  };

  const stopAll = () => {
    adapterLifecycle?.dispatcher.suspend();
    adapterLifecycle?.revokeAll();
    if (autoClaim) { autoClaim = null; scmPending = false; }
    pool.closeAll();
    external.stopAll();
    for (const tab of tabs.values()) tab.server?.close();
    tabs.clear();
    render();
  };

  const live = tab => tabs.get(tab.key) === tab && workspaceCwd() === tab.cwd;
  const idle = tab => live(tab) && !tab.busy && !tab.starting && !tab.configuring && tab.server && !tab.server.closed;

  function claimServerRequestId(tab, server, id) {
    if (!requestIdValid(id)) { server.close("Invalid server request identity"); return false; }
    const seen = tab.approvalIds ||= new Set();
    if (seen.has(id)) return false;
    if (seen.size >= MAX_APPROVAL_IDS) { server.close("Server request limit reached; reconnect"); return false; }
    seen.add(id);
    return true;
  }

  function rejectServerRequest(server, message) {
    if (!server || server.closed) return;
    if (message.method === "mcpServer/elicitation/request") server.respondRequest(message.id, { action: "decline", content: null, _meta: null });
    else if (message.method === "item/tool/requestUserInput") server.respondRequest(message.id, { answers: {} });
    else if (message.method === "item/permissions/requestApproval") server.respondRequest(message.id, { permissions: {}, scope: "turn" });
    else server.respond(message.id, "decline");
  }

  function requestTokenCurrent(tab, server, id, token) {
    return !server.closed && tab.server === server && tab.connection === token.connection &&
      tab.approvals?.get(id) === token && live(tab) && tab.threadId === token.threadId &&
      (token.turnId === null || tab.turnId === token.turnId);
  }

  function finishServerRequest(tab, id, token) {
    if (tab.approvals?.get(id) === token) tab.approvals.delete(id);
    render();
  }

  function cancelPendingRequests(tab, turnId = null) {
    const server = tab.server;
    if (!server || server.closed) { tab.approvals?.clear(); return; }
    for (const [id, token] of tab.approvals || []) {
      if (turnId !== null && token.turnId !== turnId) continue;
      if (token.method === "mcpServer/elicitation/request") server.respondRequest(id, { action: "cancel", content: null, _meta: null });
      else if (token.method === "item/tool/requestUserInput") server.respondRequest(id, { answers: {} });
      else if (token.method === "item/permissions/requestApproval") server.respondRequest(id, { permissions: {}, scope: "turn" });
      else server.respond(id, "cancel");
      tab.approvals.delete(id);
    }
    render();
  }

  const OMIT_ANSWER = Symbol("omit-answer");

  async function promptUserInputQuestion(tab, question, index, total) {
    const title = [tab.label, question.header || "Codex question", (index + 1) + "/" + total].join(" · ");
    if (question.isSecret || !question.options.length) {
      return vscode.window.showInputBox({
        title, prompt: question.question, password: question.isSecret, ignoreFocusOut: true
      });
    }
    const options = question.options.map(option => ({ label: option.label, description: option.description, value: option.label }));
    if (question.isOther) options.push({ label: "Other…", description: "Enter a different answer", other: true });
    const choice = await vscode.window.showQuickPick(options, { title, placeHolder: question.question, ignoreFocusOut: true });
    if (!choice) return undefined;
    if (choice.other) return vscode.window.showInputBox({ title, prompt: question.question, ignoreFocusOut: true });
    return choice.value;
  }

  function validMcpFormat(value, format) {
    if (!value) return true;
    if (format === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    if (format === "uri") { try { const url = new URL(value); return Boolean(url.protocol && url.hostname); } catch { return false; } }
    if (format === "date") return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
    if (format === "date-time") return !Number.isNaN(Date.parse(value));
    return true;
  }

  async function promptMcpField(tab, field, index, total) {
    const title = [tab.label, field.title, (index + 1) + "/" + total].join(" · ");
    const placeHolder = field.description || field.name;
    if (field.type === "boolean" || field.type === "enum" || field.type === "multiEnum") {
      let options;
      if (field.type === "boolean") {
        options = [{ label: "Yes", value: true }, { label: "No", value: false }];
        if (field.defaultValue !== null) options.find(option => option.value === field.defaultValue).description = "Default";
      } else {
        options = field.choices.map(choice => ({
          label: choice.label, description: choice.value === field.defaultValue ? "Default" : "",
          value: choice.value, picked: field.type === "multiEnum" && field.defaultValue.includes(choice.value)
        }));
      }
      if (!field.required && field.type !== "multiEnum") options.push({ label: "Skip this field", skip: true });
      const selected = await vscode.window.showQuickPick(options, {
        title, placeHolder, ignoreFocusOut: true, canPickMany: field.type === "multiEnum"
      });
      if (selected === undefined) return undefined;
      if (field.type === "multiEnum") {
        if (!Array.isArray(selected) || selected.length < field.minItems || selected.length > field.maxItems) return undefined;
        return selected.map(option => option.value);
      }
      if (!selected) return undefined;
      return selected.skip ? OMIT_ANSWER : selected.value;
    }

    const validateInput = value => {
      if (!value && !field.required) return undefined;
      if (!value && field.required) return "An answer is required.";
      if (field.type === "string") {
        if (value.length < field.minLength) return "Enter at least " + field.minLength + " characters.";
        if (value.length > field.maxLength) return "Enter no more than " + field.maxLength + " characters.";
        if (!validMcpFormat(value, field.format)) return "Enter a valid " + field.format + ".";
        return undefined;
      }
      const number = Number(value);
      if (!Number.isFinite(number)) return "Enter a valid number.";
      if (field.type === "integer" && !Number.isInteger(number)) return "Enter a whole number.";
      if (field.minimum !== null && number < field.minimum) return "Enter a value of at least " + field.minimum + ".";
      if (field.maximum !== null && number > field.maximum) return "Enter a value no greater than " + field.maximum + ".";
      return undefined;
    };
    const value = await vscode.window.showInputBox({
      title, prompt: placeHolder, ignoreFocusOut: true,
      value: field.defaultValue === null ? "" : String(field.defaultValue),
      validateInput
    });
    if (value === undefined) return undefined;
    if (value === "" && !field.required) return OMIT_ANSWER;
    if (field.type === "string") return value;
    const number = Number(value);
    return field.type === "integer" ? Math.trunc(number) : number;
  }

  async function answerUserInput(tab, message) {
    const { id, params = {} } = message, server = tab.server;
    if (!server || server.closed || !claimServerRequestId(tab, server, id)) return;
    const questions = normalizeUserInputQuestions(params);
    if (!live(tab) || params.threadId !== tab.threadId || !tab.busy || !tab.submitted ||
        !tab.turnId || params.turnId !== tab.turnId || tab.connecting || !questions) {
      rejectServerRequest(server, message);
      return;
    }
    const pending = tab.approvals ||= new Map();
    if (pending.has(id)) return;
    const token = { threadId: tab.threadId, turnId: tab.turnId, connection: tab.connection, method: message.method };
    pending.set(id, token);
    render();
    try {
      const answers = {};
      let cancelled = false;
      for (let index = 0; index < questions.length; index++) {
        const question = questions[index];
        const answer = await promptUserInputQuestion(tab, question, index, questions.length);
        if (answer === undefined) { cancelled = true; break; }
        answers[question.id] = { answers: [answer] };
      }
      if (requestTokenCurrent(tab, server, id, token)) server.respondRequest(id, { answers: cancelled ? {} : answers });
    } catch {
      if (requestTokenCurrent(tab, server, id, token)) server.respondRequest(id, { answers: {} });
    } finally { finishServerRequest(tab, id, token); }
  }

  async function answerMcpElicitation(tab, message) {
    const { id, params = {} } = message, server = tab.server;
    if (!server || server.closed || !claimServerRequestId(tab, server, id)) return;
    const form = normalizeMcpElicitation(params);
    const urlRequest = normalizeMcpElicitationUrl(params);
    const authorizationUrl = urlRequest ? safeAuthorizationUrl(urlRequest.url) : null;
    const correlatedTurn = params.turnId === null ? null : typeof params.turnId === "string" ? params.turnId : undefined;
    if (!live(tab) || params.threadId !== tab.threadId || tab.connecting || correlatedTurn === undefined ||
        (correlatedTurn !== null && (!tab.busy || !tab.submitted || tab.turnId !== correlatedTurn)) ||
        (!form && !(urlRequest && authorizationUrl))) {
      if (!form && !(urlRequest && authorizationUrl)) {
        tab.status = "MCP server requested an unsupported interaction; use the official Codex pane.";
        render();
      }
      rejectServerRequest(server, message);
      return;
    }
    const pending = tab.approvals ||= new Map();
    if (pending.has(id)) return;
    const token = { threadId: tab.threadId, turnId: correlatedTurn, connection: tab.connection, method: message.method };
    pending.set(id, token);
    render();
    try {
      if (urlRequest) {
        const choice = await vscode.window.showWarningMessage(
          "MCP server " + urlRequest.serverName + " requests an external step.",
          { modal: true, detail: "Workspace: " + tab.cwd + "\nThread: " + token.threadId + "\n" +
            (urlRequest.environmentId ? "Environment: " + urlRequest.environmentId + "\n" : "") +
            urlRequest.message + "\n\nURL: " + authorizationUrl +
            "\n\nOnly open this page if you trust the MCP server and intend to continue." },
          "Open URL", "Decline"
        );
        let action = choice === "Decline" ? "decline" : "cancel";
        if (choice === "Open URL" && requestTokenCurrent(tab, server, id, token)) {
          try {
            const opened = await vscode.env.openExternal(vscode.Uri.parse(authorizationUrl));
            action = opened === false ? "cancel" : "accept";
          } catch { action = "cancel"; }
        }
        if (requestTokenCurrent(tab, server, id, token)) {
          server.respondRequest(id, { action, content: null, _meta: null });
        }
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        "MCP server " + form.serverName + " requests information.",
        { modal: true, detail: "Workspace: " + tab.cwd + "\nThread: " + token.threadId + "\n" + form.message + "\n\nOnly provide information you intend to share with this MCP server." },
        "Provide answers", "Decline"
      );
      let action = choice === "Decline" ? "decline" : "cancel";
      let content = null;
      if (choice === "Provide answers") {
        const answers = {};
        action = "accept";
        for (let index = 0; index < form.fields.length; index++) {
          const field = form.fields[index];
          const answer = await promptMcpField(tab, field, index, form.fields.length);
          if (answer === undefined) { action = "cancel"; break; }
          if (answer !== OMIT_ANSWER) answers[field.name] = answer;
        }
        if (action === "accept") content = answers;
      }
      if (requestTokenCurrent(tab, server, id, token)) server.respondRequest(id, { action, content, _meta: null });
    } catch {
      if (requestTokenCurrent(tab, server, id, token)) server.respondRequest(id, { action: "decline", content: null, _meta: null });
    } finally { finishServerRequest(tab, id, token); }
  }

  async function answerPermissionsApproval(tab, message) {
    const { id, params = {} } = message, server = tab.server;
    if (!server || server.closed || !claimServerRequestId(tab, server, id)) return;
    const requested = normalizeRequestedPermissions(params.permissions);
    if (!live(tab) || params.threadId !== tab.threadId || !tab.busy || !tab.submitted ||
        typeof params.turnId !== "string" || params.turnId !== tab.turnId || tab.interrupting || tab.connecting ||
        typeof params.itemId !== "string" || !params.itemId || params.itemId.length > 256 ||
        params.cwd !== tab.cwd || !Number.isFinite(params.startedAtMs) || params.startedAtMs < 0 || params.startedAtMs > Number.MAX_SAFE_INTEGER ||
        (params.environmentId !== null && (typeof params.environmentId !== "string" || params.environmentId.length > 256)) ||
        (params.reason !== null && typeof params.reason !== "string") || !requested) {
      if (!requested) { tab.status = "Codex requested an unsupported permission profile; no access was granted."; render(); }
      rejectServerRequest(server, message);
      return;
    }
    const pending = tab.approvals ||= new Map();
    if (pending.has(id)) return;
    const token = { threadId: tab.threadId, turnId: tab.turnId, connection: tab.connection, method: message.method };
    pending.set(id, token);
    render();
    const denied = { permissions: {}, scope: "turn" };
    try {
      const choice = await vscode.window.showWarningMessage(
        "Codex requests additional permissions in " + tab.label + ".",
        { modal: true, detail: "Workspace: " + tab.cwd + "\nThread: " + token.threadId + "\nTurn: " + token.turnId +
          "\nRequest: " + id + "\nWorking directory: " + params.cwd +
          (params.environmentId ? "\nEnvironment: " + bounded(params.environmentId, 256).replace(/[\u0000-\u001f\u007f]/g, " ") : "") +
          (params.reason ? "\nReason: " + bounded(params.reason, 2000).replace(/[\u0000-\u001f\u007f]/g, " ") : "") +
          "\n\nRequested access:\n" + requested.summary.join("\n") +
          "\n\nOnly grant the exact access needed. Session grants remain active for this Codex session." },
        "Review permissions", "Decline"
      );
      let decision = "deny";
      if (choice === "Review permissions" && requestTokenCurrent(tab, server, id, token)) {
        const selected = await vscode.window.showQuickPick([
          { label: "Grant for this turn", description: "Grant only the requested access until this turn ends.", value: "turn" },
          { label: "Grant for this turn with strict auto review", description: "Review every subsequent command in this turn.", value: "strict" },
          { label: "Grant for this session", description: "Grant only the requested access for this session.", value: "session" },
          { label: "Decline", description: "Continue without granting additional permissions.", value: "deny" }
        ], { title: "Review Codex permission request", placeHolder: "Choose how to handle the requested access", ignoreFocusOut: true });
        decision = selected?.value || "deny";
      }
      let result = denied;
      if (decision === "turn" || decision === "strict" || decision === "session") {
        result = {
          permissions: requested.permissions,
          scope: decision === "session" ? "session" : "turn",
          ...(decision === "strict" ? { strictAutoReview: true } : {})
        };
      }
      if (requestTokenCurrent(tab, server, id, token)) server.respondRequest(id, result);
    } catch {
      if (requestTokenCurrent(tab, server, id, token)) server.respondRequest(id, denied);
    } finally { finishServerRequest(tab, id, token); }
  }

  function bufferEarlyRequest(tab, message) {
    const early = tab.earlyEvents;
    if (!early) return false;
    const size = JSON.stringify(message).length;
    if (early.events.length >= MAX_EARLY_EVENTS || early.chars + size > MAX_EARLY_CHARS) {
      tab.server?.close("Too many requests before turn confirmation; reconnect before retrying");
      return true;
    }
    early.events.push(message);
    early.chars += size;
    return true;
  }

  function loadSubagentResults(tab, item) {
    if (item?.kind !== "collabAgentToolCall" || !Array.isArray(item.agents)) return;
    const server = tab.server, connection = tab.connection, parentThreadId = tab.threadId, cwd = tab.cwd;
    if (!server || server.closed || !parentThreadId) return;
    tab.subagentLoads ||= new Set();
    for (const agent of item.agents) {
      if (agent.status !== "completed" && item.status !== "completed") continue;
      if (!validThreadId(agent.threadId) || agent.result || agent.loading || tab.subagentLoads.has(agent.threadId)) continue;
      try { server.registerAgentThread?.(agent.threadId); }
      catch { agent.error = "Subagent ownership could not be verified"; continue; }
      tab.subagentLoads.add(agent.threadId);
      agent.loading = true;
      render();
      void server.request("thread/read", { threadId: agent.threadId }).then(async result => {
        const child = result?.thread;
        if (child?.id !== agent.threadId || child.parentThreadId !== parentThreadId || child.cwd !== cwd) {
          throw Error("Subagent thread ownership could not be verified");
        }
        const page = await server.request("thread/turns/list", {
          threadId: agent.threadId, limit: 50, sortDirection: "desc", itemsView: "full"
        });
        const turns = Array.isArray(page?.data) ? [...page.data].reverse() : [];
        const currentItem = tab.messages.find(message => message.id === item.id && message.turnId === item.turnId);
        const currentAgent = currentItem?.agents?.find(value => value.threadId === agent.threadId);
        if (!live(tab) || tab.server !== server || tab.connection !== connection || !currentAgent) return;
        currentAgent.loading = false;
        currentAgent.result = projectSubagentResult({ ...child, turns }, parentThreadId, agent.threadId, cwd) || "No final response was recorded.";
        render();
      }).catch(() => {
        const currentItem = tab.messages.find(message => message.id === item.id && message.turnId === item.turnId);
        const currentAgent = currentItem?.agents?.find(value => value.threadId === agent.threadId);
        if (!live(tab) || tab.server !== server || tab.connection !== connection || !currentAgent) return;
        currentAgent.loading = false;
        currentAgent.error = "Subagent result unavailable";
        render();
      }).finally(() => tab.subagentLoads.delete(agent.threadId));
    }
  }

  async function approve(tab, message) {
    const { id, method, params = {} } = message;
    const server = tab.server;
    if (!server || server.closed || !claimServerRequestId(tab, server, id)) return;
    const decline = () => { if (!server.closed) server.respond(id, "decline"); };
    if (!live(tab) || !tab.writeMode || !tab.busy || !tab.submitted || !tab.turnId || params.threadId !== tab.threadId || params.turnId !== tab.turnId || typeof params.itemId !== "string" || !params.itemId || tab.interrupting || params.networkApprovalContext || params.additionalPermissions || params.grantRoot) return decline();
    const available = params.availableDecisions;
    if (Array.isArray(available) && !available.includes("accept")) return decline();
    const item = tab.messages.find(m => m.id === params.itemId && m.turnId === tab.turnId);
    if (item && (method === "item/commandExecution/requestApproval" ? item.kind !== "commandExecution" : item.kind !== "fileChange")) return decline();
    if (!["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(method)) return decline();
    const preview = method === "item/commandExecution/requestApproval" ? (typeof params.command === "string" ? params.command : item?.approvalCommand) : item?.files?.length && item.files.every(f => f.diff) ? item.files.map(f => f.path + "\n" + f.diff).join("\n\n") : null;
    if (typeof preview !== "string" || !preview || preview.length > 10000) return decline();
    const pending = tab.approvals ||= new Map();
    if (pending.has(id)) return;
    const token = { threadId: tab.threadId, turnId: tab.turnId, connection: tab.connection, method };
    pending.set(id, token);
    render();
    try {
      const answer = await vscode.window.showWarningMessage("Codex requests one-time approval in " + tab.label + ".", { modal: true, detail: "Workspace: " + tab.cwd + "\nThread: " + token.threadId + "\nTurn: " + token.turnId + "\nRequest: " + id + "\n" + (params.cwd ? "Command directory: " + bounded(params.cwd, 4096) + "\n" : "") + preview + "\n\n" + bounded(params.reason, 2000) + "\nThis may execute outside the sandbox. Only approve if you understand the operation." }, "Approve once");
      if (!server.closed && tab.server === server && tab.connection === token.connection && pending.get(id) === token && live(tab) && tab.writeMode && tab.busy && tab.submitted && tab.threadId === token.threadId && tab.turnId === token.turnId && !tab.interrupting) server.respond(id, answer === "Approve once" ? "accept" : "decline");
    } catch { if (!server.closed && pending.get(id) === token) decline(); }
    finally { if (pending.get(id) === token) pending.delete(id); render(); }
  }

  function notify(tab, message) {
    const { method, params = {} } = message;
    const server = tab.server;
    const approval = message.id !== undefined;
    const dispatchApproval = () => { void approve(tab, message).catch(() => server?.close("Approval response failed")); };
    const dispatchUserInput = () => { void answerUserInput(tab, message).catch(() => server?.close("User-input response failed")); };
    const dispatchElicitation = () => { void answerMcpElicitation(tab, message).catch(() => server?.close("MCP elicitation response failed")); };
    const dispatchPermissions = () => { void answerPermissionsApproval(tab, message).catch(() => server?.close("Permission approval response failed")); };
    if (approval && method === "mcpServer/elicitation/request") {
      if (!live(tab) || params.threadId !== tab.threadId || tab.connecting) { rejectServerRequest(server, message); return; }
      if (params.turnId && tab.starting && !tab.turnId && bufferEarlyRequest(tab, message)) return;
      dispatchElicitation();
      return;
    }
    if (approval && method === "item/permissions/requestApproval") {
      if (!live(tab) || params.threadId !== tab.threadId || tab.connecting) { rejectServerRequest(server, message); return; }
      if (tab.starting && !tab.turnId && bufferEarlyRequest(tab, message)) return;
      dispatchPermissions();
      return;
    }
    if (approval && method === "item/tool/requestUserInput") {
      if (!live(tab) || params.threadId !== tab.threadId || tab.connecting) { rejectServerRequest(server, message); return; }
      if (tab.starting && !tab.turnId && bufferEarlyRequest(tab, message)) return;
      dispatchUserInput();
      return;
    }
    if (!approval && method === "serverRequest/resolved") {
      const token = tab.approvals?.get(params.requestId);
      if (token?.connection === tab.connection && token.threadId === tab.threadId &&
          (!params.threadId || params.threadId === token.threadId)) finishServerRequest(tab, params.requestId, token);
      return;
    }
    if (approval && (!live(tab) || params.threadId !== tab.threadId || !tab.busy || !tab.submitted || !tab.writeMode || tab.connecting)) { dispatchApproval(); return; }
    if (!approval && method === "account/rateLimits/updated") {
      if (live(tab) && !server.closed) {
        tab.usageRevision = (tab.usageRevision || 0) + 1;
        tab.limits = projectLimits(params);
        tab.usageError = "";
        render();
      }
      return;
    }
    if (!approval && method === "account/updated") {
      if (params.reason === "workspaceRoutingReady") return;
      void adapterLifecycle?.dispatcher.invalidate(tab.cwd, [...tabs.values()].filter(session => session.cwd === tab.cwd).map(session => session.threadId));
      adapterLifecycle?.revokeAll();
      // No account identifier or credential crosses the webview or gets persisted.
      for (const session of tabs.values()) {
        session.writeMode = false;
        session.attachments = [];
        session.account = null;
        session.limits = null;
        session.tokenUsage = null;
        session.usageError = "";
        session.savedDraft = "";
        session.draftEpoch = (session.draftEpoch || 0) + 1;
        session.messages = [];
        session.diff = "";
        session.lastCompletion = null;
        session.scmReceipt = null;
        session.turnStartedAt = null;
        session.turnDurationMs = null;
        session.scmAttempt = null;
        session.completedTurnId = null;
        session.queue = [];
        session.queuePaused = true;
        session.integrations = null;
        session.integrationsError = "";
        session.integrationsErrors = {};
        session.integrationsLoading = false;
        session.integrationsStale = false;
        session.oauthLogin = null;
        session.oauthStatus = "";
        session.mcpStartup = {};
        session.selectedSkillKey = null;
        session.instructionSources = [];
        session.recovery = null;
        session.server?.close("Codex account changed. Reconnect using the current CLI account.");
      }
      if (view) void view.webview.postMessage({ type: "resetDrafts" });
      void persist();
      render();
      return;
    }
    if (!approval && method === "mcpServer/oauthLogin/completed") {
      const pending = tab.oauthLogin;
      if (pending && params.threadId === tab.threadId && params.name === pending.name &&
          (!params.loginId || !pending.loginId || params.loginId === pending.loginId)) {
        tab.oauthLogin = null;
        tab.oauthStatus = params.success === true ? "MCP sign-in completed; refreshing status…" : "MCP sign-in failed. Check the server status and authentication configuration."; 
        render();
        if (params.success === true) void refreshIntegrations(tab, true);
      }
      return;
    }
    if (!approval && method === "mcpServer/startupStatus/updated") {
      if ((!params.threadId || params.threadId === tab.threadId) && typeof params.name === "string") {
        tab.mcpStartup ||= {};
        tab.mcpStartup[params.name] = {
          status: bounded(params.status, 40),
          failureReason: bounded(params.failureReason, 80),
        };
        if (params.failureReason === "reauthenticationRequired" && tab.integrations) {
          const serverInfo = tab.integrations.mcp.find(server => server.name === params.name);
          if (serverInfo) serverInfo.requiresAuthentication = true;
        }
        render();
      }
      return;
    }
    if (!approval && method === "skills/changed") {
      if (!params.cwd || params.cwd === tab.cwd) { tab.integrationsStale = true; render(); }
      return;
    }
    if (!approval && method === "app/list/updated") {
      tab.integrationsStale = true;
      render();
      return;
    }
    if (!live(tab) || params.threadId !== tab.threadId || !tab.busy || tab.connecting || !tab.submitted) return;
    if (tab.starting && !tab.turnId) {
      const early = tab.earlyEvents;
      if (!early) { if (approval) dispatchApproval(); return; }
      const size = JSON.stringify(message).length;
      if (early.events.length >= MAX_EARLY_EVENTS || early.chars + size > MAX_EARLY_CHARS) { server.close("Too many events before turn confirmation; reconnect before retrying"); return; }
      early.events.push(message);
      early.chars += size;
      return;
    }
    if (approval) { dispatchApproval(); return; }
    if (!tab.turnId || eventTurn(message) !== tab.turnId) return;
    if (method === "turn/started") return;
    if (method === "thread/tokenUsage/updated") {
      tab.tokenUsage = projectTokenUsage(params.tokenUsage);
      render(); return;
    }
    if (method === "turn/plan/updated") {
      upsertItem(tab.messages, projectPlan(params, tab.turnId));
      render(); return;
    }
    if (method === "model/rerouted") {
      if (tab.scmAttempt) tab.scmAttempt.model = null; // Mixed execution: do not assert one model.
      tab.serverModel = null;
      return;
    }
    else if (["item/started", "item/completed"].includes(method)) {
      if (!tab.turnId || params.turnId !== tab.turnId || params.item?.type === "userMessage") return;
      const projected = projectItem(params.item, tab.turnId);
      if (projected?.kind === "reasoningSummary") projected.status = method === "item/completed" ? "completed" : "inProgress";
      upsertItem(tab.messages, projected);
      loadSubagentResults(tab, projected);
    } else if (["item/agentMessage/delta", "item/plan/delta", "item/commandExecution/outputDelta"].includes(method)) {
      if (!tab.turnId || params.turnId !== tab.turnId || typeof params.itemId !== "string" || typeof params.delta !== "string") return;
      let item = tab.messages.find(m => m.id === params.itemId && m.turnId === tab.turnId);
      if (item && (method === "item/commandExecution/outputDelta" ? item.kind !== "commandExecution" : item.role !== "Codex")) return;
      if (!item) {
        if (method === "item/commandExecution/outputDelta") return;
        item = { role: "Codex", id: params.itemId, turnId: tab.turnId, text: "" };
        tab.messages.push(item);
      }
      if (method === "item/agentMessage/delta" && !tab.turnLifecycle?.text(tab.turnId, params.delta)) {
        server.close("Could not correlate Codex text; reconnect before retrying");
        return;
      }
      item.text = bounded(item.text + params.delta);
    } else if (method === "turn/diff/updated" && tab.turnId && params.turnId === tab.turnId) {
      tab.diff = bounded(params.diff, MAX_DIFF);
    } else if (method === "error" && (!params.turnId || params.turnId === tab.turnId)) {
      tab.status = (params.willRetry ? "Retrying: " : "Error: ") + bounded(params.error?.message, 1000);
    } else if (method === "turn/completed" && tab.turnId && params.turn?.id === tab.turnId) {
      if (!tab.turnLifecycle?.complete(tab.turnId, params.turn.status)) {
        server.close("Unverified Codex completion; reconnect before retrying");
        return;
      }
      tab.busy = false;
      tab.turnDurationMs = Number.isFinite(tab.turnStartedAt) ? Math.max(0, Date.now() - tab.turnStartedAt) : null;
      tab.turnStartedAt = null;
      tab.completedTurnId = tab.turnId;
      tab.scmReceipt = completedReceipt(tab, tab.turnId, params.turn.status);
      tab.scmAttempt = null;
      tab.lastCompletion = { turnId: tab.turnId, status: ["completed", "failed", "interrupted"].includes(params.turn.status) ? params.turn.status : "unknown", completedAt: Date.now() };
      void adapterLifecycle?.dispatcher.observe(tab.cwd, tab.threadId, tab.lastCompletion);
      tab.turnId = null;
      tab.interrupting = false;
      cancelPendingRequests(tab, tab.completedTurnId);
      tab.recovery = null;
      tab.submitted = false;
      tab.seenTurns.add(tab.completedTurnId);
      if (params.turn.status !== "completed") tab.queuePaused = true;
      void persist();
      tab.status = params.turn.status === "failed" ? "Failed: " + (bounded(params.turn.error?.message, 1000) || "Codex turn failed") : params.turn.status || "Finished";
    }
    render();
    if (method === "turn/completed") drainQueue(tab);
  }

  async function connect(tab) {
    if (!workspaceCwd() || workspaceCwd() !== tab.cwd || !tabs.has(tab.key)) return;
    if (tab.connecting) return;
    tab.integrations = null;
    tab.integrationsError = "";
    tab.integrationsErrors = {};
    tab.integrationsLoading = false;
    tab.integrationsUpdatedAt = null;
    tab.integrationsStale = false;
    tab.oauthLogin = null;
    tab.oauthStatus = "";
    tab.mcpStartup = {};
    tab.selectedSkillKey = null;
    tab.instructionSources = [];
    tab.connecting = true;
    tab.busy = true;
    tab.status = "Connecting…";
    render();
    try {
      const connection = {};
      tab.connection = connection;
      tab.turnLifecycle = null;
      tab.approvalIds = new Set();
      tab.subagentLoads = new Set();
      tab.seenTurns = new Set([tab.completedTurnId, tab.lastCompletion?.turnId].filter(Boolean));
      tab.earlyEvents = null;
      let release, ownedServer;
      const releaseAfterExit = () => {
        const owned = release;
        release = null;
        if (owned) void Promise.resolve(ownedServer.terminated).then(owned).catch(() => {
          void vscode.window.showWarningMessage("Could not release CelestAI thread ownership. Do not reopen it until the old App Server has exited.");
        });
      };
      const acquire = async id => {
        release = await claim(id);
        if (!live(tab) || ownedServer.closed || tab.connection !== connection) { releaseAfterExit(); return false; }
        return true;
      };
      tab.server = ownedServer = makeConnection(tab.cwd, event => {
        if (live(tab) && tab.connection === connection && tab.server && !tab.server.closed) notify(tab, event);
      }, reason => {
        releaseAfterExit();
        if (tab.connection !== connection) return;
        tab.turnLifecycle?.disconnect();
        adapterLifecycle?.revoke(tab.threadId);
        tab.status = reason;
        tab.busy = false;
        tab.turnId = null;
        tab.interrupting = false;
        tab.approvals?.clear();
        tab.earlyEvents = null;
        tab.writeMode = false;
        tab.account = null;
        tab.integrations = null;
        tab.integrationsError = "";
        tab.integrationsErrors = {};
        tab.integrationsLoading = false;
        tab.oauthLogin = null;
        tab.oauthStatus = "";
        tab.mcpStartup = {};
        tab.selectedSkillKey = null;
        tab.limits = null;
        tab.tokenUsage = null;
        tab.usageError = "";
        tab.usageLoading = false;
        tab.scmAttempt = null;
        tab.scmReceipt = null;
        tab.turnStartedAt = null;
        tab.turnDurationMs = null;
        tab.queuePaused = true;
        tab.submitted = false;
        if (tab.recovery) tab.recovery.uncertain = true;
        if (live(tab)) void persist();
        render();
      });
      await tab.server.initialize();
      const account = await checkAccount(tab.server);
      if (!live(tab) || tab.server.closed || tab.connection !== connection) return;
      tab.account = account;
      const resuming = Boolean(tab.threadId);
      if (resuming) {
        if (!await acquire(tab.threadId)) return;
        const metadata = (await tab.server.request("thread/read", { threadId: tab.threadId, includeTurns: false }))?.thread;
        if (!live(tab) || tab.server.closed) return;
        if (metadata?.id !== tab.threadId || metadata.cwd !== tab.cwd || !["idle", "notLoaded"].includes(metadata.status?.type)) throw Error("Thread is unavailable, active, or belongs to a different workspace.");
        if (!tab.verified) tab.label = normalizeLabel(metadata.name || metadata.preview) || tab.label;
      }
      const result = await tab.server.request(resuming ? "thread/resume" : "thread/start",
        { cwd: tab.cwd, ...policy, ...(resuming ? { threadId: tab.threadId, excludeTurns: false } : {}) });
      const thread = result?.thread;
      if (!validThreadId(thread?.id) || (resuming && thread.id !== tab.threadId) || (resuming ? thread.cwd !== tab.cwd : thread.cwd && thread.cwd !== tab.cwd)) throw new Error("Unexpected Codex thread identity or workspace");
      if (!live(tab) || tab.server.closed) {
        tab.server.close();
        return;
      }
      if (thread.status?.type === "active" || thread.turns?.some(turn => turn.status === "inProgress")) {
        tab.server.close("Thread still active; reconnect when its existing turn finishes");
        return;
      }
      if ([...tabs.values()].some(other => other !== tab && other.threadId === thread.id)) throw Error("Duplicate conversation identity");
      if (!resuming && !await acquire(thread.id)) return;
      tab.threadId = thread.id;
      tab.turnLifecycle = createCodexLifecycle(tab.cwd, thread.id);
      tab.instructionSources = normalizeInstructionSources(result.instructionSources || thread.instructionSources);
      tab.serverModel = modelSnapshot(result.model, result.reasoningEffort);
      tab.verified = true;
      persist();
      if (resuming) {
        let turns = Array.isArray(thread.turns) ? thread.turns : [];
        if (!turns.length) {
          try {
            const page = await tab.server.request("thread/turns/list", { threadId: tab.threadId, limit: 50, sortDirection: "desc", itemsView: "full" });
            turns = Array.isArray(page?.data) ? [...page.data].reverse() : [];
            if (page?.nextCursor) tab.historyLimited = true;
          } catch { if (tab.server.closed) throw Error("Disconnected while loading history"); tab.historyLimited = true; }
        }
        if (!live(tab)) return;
        for (const turn of turns) if (typeof turn.id === "string") tab.seenTurns.add(turn.id);
        tab.messages = turns.flatMap(turn => (Array.isArray(turn.items) ? turn.items : []).map(item => projectItem(item, turn.id)).filter(Boolean));
        for (const item of tab.messages) loadSubagentResults(tab, item);
        const recovered = tab.recovery?.turnId && turns.find(turn => turn.id === tab.recovery.turnId && ["completed", "failed", "interrupted"].includes(turn.status));
        if (recovered) {
          tab.completedTurnId = recovered.id;
          tab.lastCompletion = { turnId: recovered.id, status: recovered.status, completedAt: Date.now() };
          void adapterLifecycle?.dispatcher.observe(tab.cwd, tab.threadId, tab.lastCompletion);
          tab.recovery = null;
          void persist();
        }
      }
      tab.status = tab.recovery?.uncertain ? "Review history before resuming; previous delivery is uncertain" : tab.historyLimited ? "Read-only · recent history only" : "Read-only · ready";
    } catch (error) {
      tab.server?.close();
      tab.status = error.message;
    } finally {
      tab.connecting = false;
      tab.busy = false;
      if (tab.threadId && !tab.verified && tabs.get(tab.key) === tab) {
        tab.server?.close();
        tabs.delete(tab.key);
      }
      render();
    }
  }

  async function createTab(existing, background = false) {
    const cwd = workspaceCwd();
    if (!cwd) {
      void vscode.window.showWarningMessage("Experimental Codex requires one trusted local workspace folder.");
      return;
    }
    if (existing) {
      if (!validThreadId(existing.id)) return;
      const known = [...tabs.values()].find(t => t.threadId === existing.id && live(t));
      if (known) return known;
    }
    if (tabs.size + external.size() >= 8) return;
    const tab = { key: String(++count), label: normalizeLabel(existing?.name || existing?.preview) || "Chat " + count, cwd, background, busy: false, status: "Connecting…", messages: [], queue: [], queuePaused: false, recovery: null, mcpStartup: {}, instructionSources: [], ...(existing ? { threadId: existing.id } : {}) };
    tabs.set(tab.key, tab);
    await connect(tab);
    return live(tab) ? tab : undefined;
  }

  async function submit(tab, text, source = "composer", queueId) {
    if (!idle(tab) || scmPending || tab.queueSaving || tab.recovery || !tab.threadId ||
        typeof text !== "string" || !text.trim() || text.length > 100000) return { status: "not-admitted" };
    const queued = source === "queue";
    if (queued ? tab.queuePaused || tab.queue?.[0]?.id !== queueId : tab.queue?.length) return { status: "not-admitted" };
    if ((source === "adapter" || queued) && (tab.writeMode || tab.attachments?.length)) return { status: "not-admitted", reason: "Use the composer for write-enabled chats or attached drafts." };
    const folders = vscode.workspace.workspaceFolders || [];
    if (folders.length !== 1 || folders[0].uri.fsPath !== tab.cwd) {
      tab.status = "Workspace changed; open a new chat";
      render();
      return;
    }
    if (tab.writeMode) {
      tab.configuring = true;
      render();
      try {
        if (!await permitsWorkspaceWrite(tab.server, tab.cwd)) {
          tab.writeMode = false;
          tab.status = "Codex permission policy changed. Review the official Codex settings before retrying.";
          return;
        }
      } catch {
        tab.writeMode = false;
        tab.status = "Could not verify Codex permission policy. Use the official Codex pane or reconnect.";
        return;
      } finally { tab.configuring = false; render(); }
      if (!idle(tab) || scmPending || !tab.writeMode) return;
    }
    const attachments = tab.attachments || [];
    const selectedSkill = source === "composer" && tab.selectedSkillKey ? tab.integrations?.skills.find(skill => skill.key === tab.selectedSkillKey) : null;
    if (source === "composer" && tab.selectedSkillKey && (!selectedSkill || !selectedSkill.enabled || !selectedSkill.path)) {
      tab.selectedSkillKey = null;
      tab.status = "The selected skill is no longer available. Refresh integrations and select it again.";
      render();
      return { status: "not-admitted" };
    }
    const turnInput = buildTurnInput(text, attachments.map(attachment => attachment.input), selectedSkill);
    const displayText = (selectedSkill ? "$" + selectedSkill.name + " " : "") + text;
    if (tab.model && !tab.model.image && attachments.some(a => a.input.type === "image")) { tab.status = "Selected model does not support images"; render(); return; }
    tab.busy = true;
    tab.starting = true;
    tab.submitted = false;
    tab.scmReceipt = null;
    tab.scmAttempt = null;
    if (tab.writeMode) {
      // Concurrent writers cannot be attributed independently in one worktree.
      const others = [...tabs.values()].filter(other => other !== tab && other.cwd === tab.cwd);
      const ambiguous = others.some(other => other.busy || other.starting || other.scmReceipt && !other.scmReceipt.consumed);
      for (const other of others) { other.scmReceipt = null; other.scmAttempt = null; }
      const connection = tab.server;
      try {
        const checkout = await readRepository(vscode, tab.cwd);
        if (!live(tab) || tab.server !== connection || connection.closed || !tab.writeMode) {
          tab.busy = false; tab.starting = false; render(); return { status: "not-admitted" };
        }
        if (!ambiguous && !others.some(other => other.busy || other.starting) && checkout) tab.scmAttempt = {
          checkout, model: modelSnapshot(tab.model?.model || tab.serverModel?.name, tab.model ? tab.effort : tab.serverModel?.effort)
        };
      } catch { /* Missing Git metadata must not prevent a normal chat. */ }
      if (!live(tab) || tab.server !== connection || connection.closed || !tab.writeMode) {
        tab.busy = false; tab.starting = false; tab.scmAttempt = null; render(); return { status: "not-admitted" };
      }
    }
    tab.completedTurnId = null;
    const server = tab.server;
    const entry = queued ? tab.queue.shift() : null;
    const oldDraft = tab.savedDraft;
    if (source === "composer" && oldDraft === text) tab.savedDraft = "";
    tab.recovery = { turnId: null, uncertain: false };
    const journal = tab.recovery;
    tab.status = "Saving turn receipt…";
    render();
    const durable = await persist();
    if (!durable || !live(tab) || tab.server !== server || server.closed || tab.recovery !== journal || !tab.turnLifecycle?.reserve()) {
      if (live(tab) && tab.recovery === journal) {
        if (entry) tab.queue.unshift(entry);
        if (source === "composer" && oldDraft === text) tab.savedDraft = oldDraft;
        tab.recovery = null;
        tab.queuePaused = true;
        tab.status = "Could not reserve or journal the turn; nothing sent";
        void persist();
      }
      tab.busy = false;
      tab.starting = false;
      render();
      return { status: "not-admitted" };
    }
    tab.submitted = true;
    tab.turnStartedAt = Date.now();
    tab.turnDurationMs = null;
    tab.tokenUsage = null;
    tab.earlyEvents = { events: [], chars: 0 };
    tab.diff = "";
    tab.status = "Working…";
    tab.messages.push({ role: "You", text: displayText + attachments.map(a => "\n[Attachment: " + a.name + "]").join("") });
    tab.attachments = [];
    tab.selectedSkillKey = null;
    if (source === "composer" && view) void view.webview.postMessage({ type: "accepted", key: tab.key, text });
    render();
    try {
      const options = tab.writeMode ? { approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite", writableRoots: [tab.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } } : turnPolicy;
      const result = await tab.server.request("turn/start", { threadId: tab.threadId, input: turnInput, cwd: tab.cwd, ...options, ...(tab.model ? { model: tab.model.model } : {}), ...(tab.effort ? { effort: tab.effort } : {}) });
      const id = result?.turn?.id;
      if (!live(tab) || tab.server !== server || server.closed || tab.recovery !== journal || typeof id !== "string" || !id || tab.seenTurns.has(id)) throw new Error("Unexpected turn identity; reconnect before retrying");
      if (!tab.turnLifecycle?.admit(id)) throw Error("Could not correlate the Codex request; reconnect before retrying");
      tab.turnId = id;
      journal.turnId = id;
      void persist();
      const early = tab.earlyEvents?.events || [];
      tab.earlyEvents = null;
      for (const message of early) {
        if (server.closed || !live(tab)) break;
        if (message.id !== undefined || eventTurn(message) === id || message.method === "serverRequest/resolved") notify(tab, message);
      }
      return { status: "admitted", threadId: tab.threadId, turnId: id };
    } catch (error) {
      tab.queuePaused = true;
      if (tab.recovery === journal) journal.uncertain = true;
      server.close();
      void persist();
      tab.status = error.message;
      return { status: "uncertain", reason: "Reconnect and inspect the thread before retrying." };
    } finally {
      tab.starting = false;
      tab.earlyEvents = null;
      render();
      drainQueue(tab);
    }
  }

  function drainQueue(tab) {
    if (!idle(tab) || tab.queueSaving || tab.queuePaused || tab.recovery || tab.writeMode || tab.attachments?.length || !tab.queue?.length) return;
    const next = tab.queue[0];
    void submit(tab, next.text, "queue", next.id).catch(() => { tab.queuePaused = true; void persist(); render(); });
  }

  async function queueAction(tab, message) {
    if (!live(tab) || !tab.verified || tab.queueSaving) return;
    if (message.type === "queuePause") { tab.queuePaused = true; render(); return; }
    if (message.type === "queueResume") {
      if (!idle(tab) || tab.writeMode || tab.attachments?.length) return;
      tab.queueSaving = true;
      const priorRecovery = tab.recovery;
      const connection = tab.server;
      try {
        if (tab.recovery?.uncertain) {
          const answer = await vscode.window.showWarningMessage("Review the restored conversation before continuing. The previous turn may already have been sent; it will not be replayed.", { modal: true }, "Resume without replay");
          if (answer !== "Resume without replay" || !idle(tab) || tab.server !== connection || tab.recovery !== priorRecovery) return;
          tab.recovery = null;
        }
        tab.queuePaused = false;
        if (!await persist()) {
          tab.queuePaused = true;
          if (live(tab) && tab.server === connection && !connection.closed) tab.recovery = priorRecovery;
        }
      } finally { tab.queueSaving = false; render(); drainQueue(tab); }
      return;
    }
    tab.queue ||= [];
    const priorQueue = tab.queue;
    const previous = [...priorQueue];
    let addedId;
    if (message.type === "queue") {
      if (tab.connecting || tab.configuring || tab.writeMode || tab.attachments?.length || !tab.server || tab.server.closed || tab.recovery?.uncertain || !canEnqueue(tab.queue, message.text)) return;
      let id;
      do { id = "q-" + Date.now() + "-" + (++queueSequence); } while (tab.queue.some(q => q.id === id));
      addedId = id;
      tab.queue.push({ id, text: message.text });
    } else if (message.type === "queueEdit" || message.type === "queueMove") {
      if (!tab.queuePaused) return;
      const next = message.type === "queueEdit" ? editQueue(tab.queue, message.id, message.text) : moveQueue(tab.queue, message.id, message.direction);
      if (!next) return;
      tab.queue.splice(0, tab.queue.length, ...next);
    } else if (message.type === "queueRemove") {
      const index = tab.queue.findIndex(q => q.id === message.id);
      if (index < 0) return;
      tab.queue.splice(index, 1);
    } else return;
    const previousDraft = tab.savedDraft;
    const draftEpoch = tab.draftEpoch;
    if (message.type === "queue" && previousDraft === message.text) tab.savedDraft = "";
    tab.queueSaving = true;
    try {
      if (await persist()) {
        if (message.type === "queue" && live(tab) && tab.draftEpoch === draftEpoch && tab.queue.some(q => q.id === addedId) && view) void view.webview.postMessage({ type: "accepted", key: tab.key, text: message.text });
      } else {
        if (tab.queue === priorQueue) tab.queue = previous;
        if (message.type === "queue" && previousDraft === message.text && live(tab) && tab.draftEpoch === draftEpoch && tab.savedDraft === "") tab.savedDraft = previousDraft;
        tab.queuePaused = true;
        tab.status = "Queue save failed; review before resuming";
        void persist();
      }
    } finally { tab.queueSaving = false; render(); drainQueue(tab); }
  }

  let browsing = false;
  async function browseHistory() {
    const cwd = workspaceCwd();
    if (!cwd || browsing || tabs.size >= 8) return;
    browsing = true;
    let server;
    try {
      server = makeConnection(cwd, message => {
        if (message.method === "account/updated") server?.close("Codex account changed");
      }, () => {});
      await server.initialize();
      await checkAccount(server);
      if (workspaceCwd() !== cwd || server.closed) return;
      const result = await server.request("thread/list", { cwd, limit: 100, sourceKinds: ["cli", "vscode", "appServer"] });
      const choices = (Array.isArray(result?.data) ? result.data : []).filter(t => t?.cwd === cwd && typeof t.id === "string" && t.id.length <= 256 && t.status?.type !== "active" && !tabsHasThread(t.id))
        .map(t => ({ label: normalizeLabel(t.name || t.preview) || t.id, description: t.id, thread: t }));
      if (workspaceCwd() !== cwd) return;
      const choice = await vscode.window.showQuickPick(choices, { title: "Resume a recent workspace conversation" });
      if (choice && workspaceCwd() === cwd && !server.closed) await createTab(choice.thread);
    } catch { void vscode.window.showWarningMessage("Could not list Codex history."); }
    finally { server?.close(); browsing = false; }
  }
  const tabsHasThread = id => [...tabs.values()].some(t => t.threadId === id);

  async function refreshUsage(tab) {
    if (!live(tab) || !tab.verified || tab.connecting || !tab.server || tab.server.closed || tab.usageLoading) return;
    const server = tab.server, connection = tab.connection, revision = tab.usageRevision;
    const current = () => live(tab) && tab.server === server && tab.connection === connection && !server.closed;
    tab.usageLoading = true;
    tab.usageError = "";
    render();
    try {
      const result = await server.request("account/rateLimits/read", { threadId: tab.threadId, excludeResetCreditDetails: true });
      if (current() && tab.usageRevision === revision) tab.limits = projectLimits(result);
    } catch { if (current() && tab.usageRevision === revision) { tab.limits = null; tab.usageError = "Usage unavailable from this provider or CLI. Check the official Codex pane."; } }
    finally { if (current()) { tab.usageLoading = false; render(); } }
  }


  async function refreshIntegrations(tab, force = true) {
    if (!live(tab) || !tab.verified || tab.connecting || !tab.server || tab.server.closed || tab.integrationsLoading) return;
    const server = tab.server, connection = tab.connection, cwd = tab.cwd, threadId = tab.threadId;
    const current = () => live(tab) && tab.server === server && tab.connection === connection && !server.closed;
    tab.integrationsLoading = true;
    tab.integrationsError = "";
    render();
    try {
      const settled = await Promise.allSettled([
        server.request("mcpServerStatus/list", { threadId, limit: 100, detail: "toolsAndAuthOnly" }),
        server.request("skills/list", { cwds: [cwd], forceReload: force }),
        server.request("app/list", { cursor: null, limit: 100, threadId, forceRefetch: force }),
        server.request("app/installed", { threadId, forceRefresh: force }),
        server.request("plugin/list", { cwds: [cwd], forceRefetch: force }),
        server.request("plugin/installed", { cwds: [cwd] })
      ]);
      if (!current()) return;
      const value = result => result.status === "fulfilled" ? result.value : null;
      const [mcpResult, skillsResult, appsResult, installedResult, pluginsResult, installedPluginsResult] = settled.map(value);
      const appIds = (Array.isArray(appsResult?.data) ? appsResult.data : [])
        .map(app => app?.id).filter(id => typeof id === "string" && id.length <= 256).slice(0, 100);
      let appDetailsResult = null;
      if (appIds.length) {
        try { appDetailsResult = await server.request("app/read", { appIds, includeTools: true, threadId }); }
        catch { /* Connector availability remains useful without optional tool summaries. */ }
      }
      if (!current()) return;
      tab.integrations = normalizeIntegrations({
        mcpResult, skillsResult, appsResult, installedResult, appDetailsResult, pluginsResult, installedPluginsResult,
        instructionSources: tab.instructionSources, cwd
      });
      tab.integrationsErrors = {
        mcp: mcpResult ? "" : "MCP status unavailable",
        skills: skillsResult ? "" : "Skills unavailable",
        apps: appsResult ? "" : "Connector list unavailable",
        installed: installedResult ? "" : "Connector permission state unavailable",
        details: appIds.length && !appDetailsResult ? "Connector tool summaries unavailable" : "",
        plugins: pluginsResult ? "" : "Plugin discovery unavailable",
        installedPlugins: installedPluginsResult ? "" : "Installed plugin state unavailable"
      };
      tab.integrationsError = Object.values(tab.integrationsErrors).filter(Boolean).join(" · ");
      tab.integrationsUpdatedAt = Date.now();
      tab.integrationsStale = false;
    } catch {
      if (current()) tab.integrationsError = "Could not refresh Codex integrations.";
    } finally {
      if (current()) { tab.integrationsLoading = false; render(); }
    }
  }

  function selectSkill(tab, key) {
    if (!idle(tab) || !tab.integrations) return;
    const skill = tab.integrations.skills.find(item => item.key === key);
    if (!skill || !skill.enabled || !skill.path) {
      tab.status = "This skill is disabled or has no invocation path.";
      render();
      return;
    }
    tab.selectedSkillKey = tab.selectedSkillKey === key ? null : key;
    render();
  }

  async function enableSkill(tab, key) {
    if (!idle(tab) || !tab.integrations) return;
    const skill = tab.integrations.skills.find(item => item.key === key);
    if (!skill || skill.enabled || !skill.path) return;
    const server = tab.server;
    const answer = await vscode.window.showWarningMessage("Enable the Codex skill " + skill.displayName + "?", {
      modal: true,
      detail: "This writes the selected skill's enabled state to Codex configuration. Skill: " + skill.path
    }, "Enable skill");
    if (answer !== "Enable skill" || !live(tab) || tab.server !== server || server.closed) return;
    try {
      await server.request("skills/config/write", { path: skill.path, enabled: true });
      if (live(tab) && tab.server === server && !server.closed) {
        tab.integrationsStale = true;
        tab.oauthStatus = "Skill enabled. Refreshing the skill list…";
        render();
        await refreshIntegrations(tab, true);
      }
    } catch {
      if (live(tab)) { tab.status = "Could not update the Codex skill setting."; render(); }
    }
  }

  async function authenticateMcp(tab, name) {
    if (!idle(tab) || !tab.integrations || typeof name !== "string") return;
    const serverInfo = tab.integrations.mcp.find(server => server.name === name);
    const startup = tab.mcpStartup?.[name];
    if (!serverInfo || (!requiresMcpAuthentication(serverInfo) && startup?.failureReason !== "reauthenticationRequired")) return;
    const server = tab.server, threadId = tab.threadId;
    try {
      const result = await server.request("mcpServer/oauth/login", { name, threadId });
      if (!live(tab) || tab.server !== server || server.closed || tab.threadId !== threadId) return;
      const authorizationUrl = safeAuthorizationUrl(result?.authorizationUrl || result?.authorization_url);
      if (!authorizationUrl) throw Error("Codex did not return a safe HTTP(S) authorization URL.");
      const loginId = typeof result?.loginId === "string" && result.loginId.length <= 256 ? result.loginId : null;
      tab.oauthLogin = { name, loginId };
      tab.oauthStatus = "Waiting for MCP sign-in in your browser…";
      render();
      const opened = await vscode.env.openExternal(vscode.Uri.parse(authorizationUrl));
      if (opened === false && live(tab) && tab.server === server) {
        tab.oauthLogin = null;
        tab.oauthStatus = "Could not open the MCP authorization page.";
        render();
      }
    } catch {
      if (live(tab) && tab.server === server) {
        tab.oauthLogin = null;
        tab.oauthStatus = "MCP sign-in could not be started. Check the server configuration or use the official Codex pane.";
        render();
      }
    }
  }

  async function reloadMcp(tab) {
    if (!idle(tab)) return;
    const server = tab.server;
    const answer = await vscode.window.showWarningMessage("Reload MCP server configuration from Codex config.toml?", {
      modal: true,
      detail: "Codex applies the refreshed configuration to loaded conversations on their next active turn."
    }, "Reload MCP configuration");
    if (answer !== "Reload MCP configuration" || !live(tab) || tab.server !== server || server.closed) return;
    try {
      await server.request("config/mcpServer/reload", {});
      if (!live(tab) || tab.server !== server || server.closed) return;
      tab.oauthStatus = "MCP configuration reloaded.";
      tab.integrationsStale = true;
      render();
      await refreshIntegrations(tab, true);
    } catch {
      if (live(tab)) { tab.oauthStatus = "MCP configuration could not be reloaded."; render(); }
    }
  }

  async function saveDraft(tab, text) {
    if (!live(tab) || !tab.verified || tab.queueSaving || tab.starting || typeof text !== "string" || text.length > 100000) return;
    const previous = tab.savedDraft;
    const epoch = tab.draftEpoch;
    tab.savedDraft = text;
    tab.queueSaving = true;
    try {
      if (!await persist()) { if (live(tab) && tab.draftEpoch === epoch && tab.savedDraft === text) tab.savedDraft = previous; }
      else if (live(tab) && tab.draftEpoch === epoch && view) void view.webview.postMessage({ type: "draftSaved", key: tab.key, text });
    } finally { tab.queueSaving = false; render(); drainQueue(tab); }
  }

  async function configure(tab, type, message = {}) {
    if (!idle(tab) || tab.queueSaving || tab.queue?.length || tab.recovery) return;
    tab.configuring = true;
    render();
    try {
      if (type === "model") {
        const result = await tab.server.request("model/list", { limit: 100, includeHidden: false });
        const models = normalizeModels(result?.data);
        const choice = await vscode.window.showQuickPick(models.map(model => ({ label: model.label, model })), { title: "Codex model (Esc keeps the current model)" });
        if (!choice || !live(tab) || tab.server.closed) return;
        tab.model = choice.model;
        tab.effort = choice.model.efforts.includes(choice.model.defaultEffort) ? choice.model.defaultEffort : null;
        if (choice.model?.efforts.length) {
          const effort = await vscode.window.showQuickPick(choice.model.efforts, { title: "Reasoning effort" });
          if (live(tab) && !tab.server.closed && choice.model.efforts.includes(effort)) tab.effort = effort;
        }
      } else if (type === "attach") {
        const selected = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: true, defaultUri: vscode.workspace.workspaceFolders[0].uri, openLabel: "Attach to this chat" });
        if (!selected || !live(tab)) return;
        const next = [];
        for (const uri of selected.slice(0, MAX_ATTACHMENTS - (tab.attachments?.length || 0))) {
          if (uri.scheme !== "file") throw Error("Only local workspace attachments are supported");
          next.push(await attachmentFor(tab.cwd, uri.fsPath));
        }
        if (live(tab)) tab.attachments = [...(tab.attachments || []), ...next];
      } else if (type === "attachSelection") {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== "file" || editor.selection.isEmpty || (tab.attachments?.length || 0) >= MAX_ATTACHMENTS) return;
        const selection = editor.selection;
        const text = editor.document.getText(selection);
        if (!text || text.length > 90000) throw Error("Select at most 90,000 characters.");
        const connection = tab.server;
        const file = await workspaceFile(tab.cwd, editor.document.uri.fsPath);
        const name = file.name + ":" + (selection.start.line + 1) + "–" + (selection.end.line + 1);
        const accepted = await vscode.window.showWarningMessage("Attach the selected editor text to this chat?", { modal: true, detail: "Thread: " + tab.threadId + "\nFile: " + file.path + "\nSelection: " + name + " (" + text.length + " characters)" }, "Attach selection");
        if (accepted === "Attach selection" && live(tab) && tab.server === connection && !connection.closed && (tab.attachments?.length || 0) < MAX_ATTACHMENTS) {
          tab.attachments = [...(tab.attachments || []), { name, input: { type: "text", text: "User-selected editor text from " + name + ":\n" + text, text_elements: [] } }];
        }
      } else if (type === "removeAttachment") {
        const index = message.index;
        if (Number.isInteger(index) && index >= 0 && index < (tab.attachments?.length || 0) && tab.attachments[index].name === message.name) tab.attachments = tab.attachments.filter((_, i) => i !== index);
      } else if (type === "clearAttachments") tab.attachments = [];
      else if (type === "permissions") {
        if (tab.writeMode) tab.writeMode = false;
        else {
          if (!await permitsWorkspaceWrite(tab.server, tab.cwd)) {
            tab.status = "Existing Codex policy does not allow this permission mode. Use the official Codex pane.";
            return;
          }
          if (!live(tab) || tab.server.closed) return;
          const choice = await vscode.window.showWarningMessage("Enable workspace writes and interactive one-time approvals for this chat?", { modal: true, detail: "Network access stays disabled. Approving a command can run it outside the sandbox. This choice is not persisted." }, "Enable for this chat");
          if (choice === "Enable for this chat" && live(tab) && !tab.server.closed) {
            adapterLifecycle?.revoke(tab.threadId);
            tab.writeMode = true;
          }
        }
        tab.status = tab.writeMode ? "Workspace-write · approvals on request" : "Read-only · ready";
      }
    } catch (error) { if (live(tab)) tab.status = bounded(error.message, 1000); }
    finally { tab.configuring = false; render(); }
  }

  async function openArtifact(tab, message) {
    if (!live(tab)) return;
    try {
      if (message.type === "diff" && tab.diff) {
        const doc = await vscode.workspace.openTextDocument({ language: "diff", content: tab.diff });
        if (live(tab)) await vscode.window.showTextDocument(doc, { preview: true });
      } else if (message.type === "file") {
        let requested, line = null;
        if (typeof message.ref === "string" && message.diff !== true) {
          const parsed = parseFileReference(message.ref);
          if (!parsed || !tab.messages.some(m => m.role === "Codex" && [...m.text.matchAll(/\[[^\]\n]+\]\(([^)\n]+)\)/g)].some(match => match[1] === message.ref))) return;
          requested = parsed.path;
          line = parsed.line;
        } else {
          if (typeof message.path !== "string" || !tab.messages.some(m => m.files?.some(f => f.path === message.path))) return;
          requested = message.path;
        }
        const file = await workspaceFile(tab.cwd, requested);
        if (!live(tab)) return;
        const uri = vscode.Uri.file(file.path);
        if (message.diff === true) await vscode.commands.executeCommand("git.openChange", uri);
        else {
          const doc = await vscode.workspace.openTextDocument(uri);
          if (!live(tab)) return;
          const selection = line ? new vscode.Range(Math.min(line - 1, Math.max(0, doc.lineCount - 1)), 0, Math.min(line - 1, Math.max(0, doc.lineCount - 1)), 0) : undefined;
          await vscode.window.showTextDocument(doc, { preview: true, ...(selection ? { selection } : {}) });
        }
      }
    } catch { if (live(tab)) void vscode.window.showWarningMessage("Could not open the workspace file or diff."); }
  }

  let scmPending = false, autoClaim = null, scmSequence = 0;
  async function scmAction(action, key) {
    const command = action === "commitAttributed" ? "sweetiebot.commitWithCodex" : SCM_COMMANDS.get(action);
    const cwd = workspaceCwd();
    if (!command || !cwd || scmPending) return;
    scmPending = true;
    render();
    try {
      const uri = vscode.workspace.workspaceFolders[0].uri;
      if (action === "commitAttributed") {
        const tab = tabs.get(key), receipt = tab?.scmReceipt;
        const ready = () => tab && live(tab) && receipt && tab.scmReceipt === receipt && !receipt.consumed &&
          !tab.configuring && ![...tabs.values()].some(t => t.busy || t.starting);
        if (!ready()) {
          void vscode.window.showWarningMessage("Wait for active turns to finish and select a completed Codex turn before committing.");
          return;
        }
        const checkout = await readRepository(vscode, cwd);
        if (!sameCheckout(receipt.checkout, checkout)) {
          void vscode.window.showWarningMessage("The repository, branch or HEAD no longer matches this Codex turn. Review the changes in Source Control.");
          return;
        }
        if (!checkout.paths.length) {
          void vscode.window.showInformationMessage("There are no changes to commit.");
          return;
        }
        const accepted = await vscode.window.showWarningMessage("Commit with attribution from this CelestAI conversation?", { modal: true, detail: "Workspace: " + cwd + "\nBranch: " + checkout.branch + "\nThread: " + receipt.threadId + "\nTurn: " + receipt.turnId + "\nModel: " + (receipt.model?.name || "Unverified; generic Codex credit") + "\nReview the staged changes first. Your normal commit and push preferences apply." }, "Continue");
        if (accepted !== "Continue") return;
        const fresh = await readRepository(vscode, cwd);
        if (!ready() || !sameCheckout(checkout, fresh) || !fresh.paths.length) {
          void vscode.window.showWarningMessage("The Codex turn or checkout changed during confirmation. Review the changes before committing.");
          return;
        }
        const result = await vscode.commands.executeCommand(command, uri, { standaloneModel: receipt.model, expectedBranch: fresh.branch, expectedHead: fresh.head, codexCommitContext: false, allowGeneratedMessage: true });
        if (result?.queued || result?.committed) receipt.consumed = true;
      } else if (action === "commit") {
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
      render();
      for (const tab of tabs.values()) drainQueue(tab);
    }
  }

  async function interrupt(tab, expectedTurnId) {
    if (!live(tab) || !tab.busy || !tab.turnId || tab.turnId !== expectedTurnId || tab.interrupting || !tab.server || tab.server.closed) return { status: "not-admitted" };
    if (!tab.turnLifecycle?.cancel(expectedTurnId)) return { status: "not-admitted" };
    const server = tab.server;
    tab.interrupting = true;
    tab.queuePaused = true;
    try {
      cancelPendingRequests(tab, expectedTurnId);
      render();
      await server.request("turn/interrupt", { threadId: tab.threadId, turnId: expectedTurnId });
      return { status: "requested", threadId: tab.threadId, turnId: expectedTurnId };
    } catch (error) {
      server.close();
      if (tab.server === server) { tab.status = error.message; render(); }
      return { status: "uncertain", reason: "Reconnect and inspect the thread before retrying." };
    }
  }

  const byThread = id => [...tabs.values()].find(tab => tab.threadId === id && live(tab));
  const sessionInfo = tab => ({
    threadId: tab.threadId,
    turnId: tab.turnId || null,
    completedTurnId: tab.completedTurnId || null,
    lastCompletion: tab.lastCompletion || null,
    activity: tab.busy || tab.starting ? "busy" : tab.configuring ? "configuring" : tab.server && !tab.server.closed ? "ready" : "offline",
    writeMode: Boolean(tab.writeMode),
    label: tab.label,
    approvalCount: tab.approvals?.size || 0,
    cwd: tab.cwd,
    queuedCount: tab.queue?.length || 0,
    queuePaused: Boolean(tab.queuePaused),
    recoveryRequired: Boolean(tab.recovery?.uncertain)
  });
  if (typeof vscode.commands.registerCommand === "function") {
    context.subscriptions.push(vscode.commands.registerCommand("sweetiebot.celestai.releaseAutoCommit", token => {
      if (autoClaim && token === autoClaim) {
        autoClaim = null; scmPending = false; render();
        for (const tab of tabs.values()) drainQueue(tab);
      }
    }));
    context.subscriptions.push(vscode.commands.registerCommand("sweetiebot.celestai.claimAutoCommit", async (uri, expectedBranch, expectedHead) => {
      const cwd = workspaceCwd();
      if (!cwd || uri?.scheme !== "file" || uri.fsPath !== cwd) return { mode: "native" };
      if (scmPending || [...tabs.values()].some(tab => tab.busy || tab.starting || tab.configuring || tab.recovery)) return { mode: "blocked" };
      const candidates = [...tabs.values()].filter(tab => tab.scmReceipt && !tab.scmReceipt.consumed);
      if (candidates.length !== 1) return { mode: "blocked" };
      const tab = candidates[0], receipt = tab.scmReceipt;
      const checkout = await readRepository(vscode, cwd);
      if (!live(tab) || tab.scmReceipt !== receipt || !eligibleAutomatic(receipt, checkout) || checkout.branch !== expectedBranch || checkout.head !== expectedHead || scmPending || [...tabs.values()].some(t => t.busy || t.starting || t.configuring || t.recovery)) return { mode: "blocked" };
      receipt.consumed = true;
      scmPending = true;
      autoClaim = "standalone-commit-" + (++scmSequence);
      render();
      return { mode: "standalone", model: receipt.model, branch: checkout.branch, head: checkout.head, paths: checkout.paths, token: autoClaim };
    }));
    adapterLifecycle = registerConversationAdapter(vscode, context, {
      workspace: workspaceCwd,
      canRoute(id) {
        const tab = byThread(id);
        return Boolean(tab?.verified && tab.server && !tab.server.closed && !tab.connecting && !tab.writeMode);
      },
      sessions: () => [...tabs.values()].filter(tab => tab.verified && tab.threadId && live(tab)).map(sessionInfo),
      async open(id) {
        let tab = id ? byThread(id) : null;
        if (!tab) tab = await createTab(id ? { id } : undefined, true);
        else if (tab.connecting) return { status: "connecting" };
        else if (!tab.busy && !tab.starting && !tab.configuring && (!tab.server || tab.server.closed)) await connect(tab);
        if (!tab || !live(tab) || !tab.verified || !tab.threadId || !tab.server || tab.server.closed) return { status: "unavailable" };
        return { status: "ok", session: sessionInfo(tab) };
      },
      async send(id, text) {
        const tab = byThread(id);
        if (!tab) return { status: "not-found" };
        return submit(tab, text, "adapter");
      },
      async cancel(id, turnId) {
        const tab = byThread(id);
        if (!tab) return { status: "not-found" };
        return interrupt(tab, turnId);
      }
    });
  }

  let promptingId = false;
  async function resumeById() {
    const cwd = workspaceCwd();
    if (!cwd || promptingId) return;
    promptingId = true;
    try {
      const id = await vscode.window.showInputBox({ title: "Open Codex thread by ID", prompt: "Enter the persistent thread ID for this workspace", validateInput: value => validThreadId(value.trim()) ? undefined : "Enter a valid thread ID" });
      if (!id || !validThreadId(id.trim()) || workspaceCwd() !== cwd) return;
      const existing = byThread(id.trim());
      let tab = existing;
      if (!tab) tab = await createTab({ id: id.trim() });
      else if (!tab.busy && !tab.starting && !tab.configuring && (!tab.server || tab.server.closed)) await connect(tab);
      if (!tab || !live(tab) || !tab.verified || tab.server?.closed) {
        if (workspaceCwd() === cwd) void vscode.window.showWarningMessage("Could not open that thread in this workspace.");
        return;
      }
      render();
      if (view) void view.webview.postMessage({ type: "select", key: tab.key });
    } finally { promptingId = false; }
  }

  const provider = {
    resolveWebviewView(nextView) {
      view = nextView;
      view.webview.options = { enableScripts: true, localResourceRoots: [] };
      view.webview.html = sidebarHtml(readAppearance());
      const sub = view.webview.onDidReceiveMessage(async message => {
        if (view !== nextView || !enabled() || !message || typeof message !== "object") return;
        if (message.type === "ready") return render();
        if (message.type === "fallback") {
          const choice = await vscode.window.showInformationMessage("The official Codex extension remains available from its own Activity Bar icon. Sign in or manage permissions there; existing chats are not transferred automatically.", "Open experimental pane setting");
          if (choice === "Open experimental pane setting") await vscode.commands.executeCommand("workbench.action.openSettings", "sweetiebot.experimentalCodexSidebar");
          return;
        }
        if (message.type === "new") return providers.openNew();
        if (message.type === "history") return browseHistory();
        if (message.type === "resumeId") return resumeById();
        if (message.type === "scm") return scmAction(message.action, message.key);
        if (external.has(message.key)) return external.handle(message);
        const tab = tabs.get(message.key);
        if (!tab) return;
        if (message.type === "copyMessage") {
          if (!live(tab) || typeof message.text !== "string" || !message.text || message.text.length > 100000) return;
          const normalized = message.text.replace(/\r\n?/g, "\n");
          if (!tab.messages.some(item => typeof item.text === "string" && item.text.replace(/\r\n?/g, "\n").includes(normalized))) return;
          try { await vscode.env.clipboard.writeText(message.text); }
          catch { if (live(tab)) void vscode.window.showWarningMessage("Could not copy the conversation text."); }
          return;
        }
        if (message.type === "refreshUsage") return refreshUsage(tab);
        if (message.type === "refreshIntegrations") return refreshIntegrations(tab, true);
        if (message.type === "reloadMcp") return reloadMcp(tab);
        if (message.type === "authenticateMcp") return authenticateMcp(tab, message.name);
        if (message.type === "selectSkill") return selectSkill(tab, message.skillKey);
        if (message.type === "enableSkill") return enableSkill(tab, message.skillKey);
        if (message.type === "clearSkill") { tab.selectedSkillKey = null; render(); return; }
        if (message.type === "saveDraft") return saveDraft(tab, message.text);
        if (message.type === "send") return submit(tab, message.text);
        if (["queue", "queuePause", "queueResume", "queueRemove", "queueEdit", "queueMove"].includes(message.type)) return queueAction(tab, message);
        if (["model", "attach", "attachSelection", "removeAttachment", "clearAttachments", "permissions"].includes(message.type)) return configure(tab, message.type, message);
        if (["file", "diff"].includes(message.type)) return openArtifact(tab, message);
        if (message.type === "rename") {
          const label = normalizeLabel(await vscode.window.showInputBox({ title: "Rename Codex session", value: tab.label, prompt: "Stored only in this workspace", validateInput: value => normalizeLabel(value) ? undefined : "Enter a session name" }));
          if (!label || view !== nextView || workspaceCwd() !== tab.cwd || tabs.get(tab.key) !== tab) return;
          tab.label = label;
          persist();
          return render();
        }
        if (message.type === "reconnect" && !tab.busy && !tab.starting && !tab.queueSaving && tab.threadId && (!tab.server || tab.server.closed)) return connect(tab);
        if (message.type === "close" && !tab.busy && !tab.starting && !tab.configuring && !tab.queueSaving && !tab.queue?.length && !tab.recovery) {
          adapterLifecycle?.revoke(tab.threadId);
          tab.server?.close();
          tabs.delete(tab.key);
          persist();
          return render();
        }
        if (message.type === "stop") return interrupt(tab, tab.turnId);
      });
      nextView.onDidDispose(() => { sub.dispose(); if (view === nextView) view = undefined; });
    }
  };
  restore();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("sweetiebot.codexKeepAwake")) updateWake();
      if (event.affectsConfiguration("sweetiebot." + SHARED_SETTING)) {
        stopAll();
        void saving.then(() => { if (enabled()) { restore(); render(); } });
        return;
      }
      if (event.affectsConfiguration("sweetiebot." + SETTING)) {
        if (!enabled()) stopAll();
        else void saving.then(() => { if (enabled()) { restore(); render(); } });
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      stopAll();
      void saving.then(() => { if (workspaceCwd()) { restore(); render(); } });
    }),
    { dispose() { keepAwake?.dispose(); stopAll(); } }
  );
}

module.exports = { AppServer, registerExperimentalCodex, sidebarHtml, checkAccount, permitsWorkspaceWrite };
