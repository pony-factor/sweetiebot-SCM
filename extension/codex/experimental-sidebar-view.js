"use strict";

const { randomBytes } = require("node:crypto");
const { renderConversationMarkdown } = require("./experimental-sidebar-markdown");

function sidebarHtml() {
  const nonce = randomBytes(24).toString("hex");
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;nonce-' + nonce + '&#39;; style-src &#39;nonce-' + nonce + '&#39;">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style nonce="' + nonce + '">' + styles + '</style></head><body>' +
    '<header><div class="heading"><h1>CelestAI</h1><span class="muted">Experimental</span></div>' +
    '<nav aria-label="Source control"><button type="button" id="scm" title="Open Source Control">Changes</button>' +
    '<button type="button" id="commit" title="Run the existing Sweetiebot commit workflow">Commit…</button>' +
    '<button type="button" id="commitAttributed" title="Commit using the selected completed CelestAI turn">Commit with Codex…</button>' +
    '<button type="button" id="settings" title="Open Sweetiebot settings">Settings</button><button type="button" id="fallback" title="Use the official Codex extension">Official Codex</button></nav></header>' +
    '<section class="sessions" aria-label="Sessions"><div class="heading"><h2>Sessions</h2><div class="actions"><button type="button" id="history">History</button><button type="button" id="resumeId">Open ID…</button><button type="button" id="new">+ New chat</button></div></div>' +
    '<input id="filter" type="search" aria-label="Filter sessions" placeholder="Filter sessions"><div id="tabs" role="group" aria-label="Chat sessions"></div></section>' +
    '<main class="conversation"><div class="heading chat-heading"><h2 id="chat-title">Conversation</h2><div class="actions"><button type="button" id="diff" title="Open turn patch in a native editor">Patch</button><button type="button" id="rename" title="Rename session">Rename</button><button type="button" id="close" title="Close idle session">Close</button></div></div>' +
    '<div id="thread-id" class="muted"></div><div id="worktree" class="muted"></div><div id="status" role="status" class="muted"></div><div id="elapsed" class="muted"></div><details id="usagePanel"><summary>Account and usage</summary><div id="accountInfo" class="muted"></div><div id="quotaInfo" class="muted"></div><div id="tokenInfo" class="muted"></div><div class="actions"><button type="button" id="refreshUsage">Refresh usage</button><button type="button" id="manageAccount">Manage account…</button></div></details><details id="integrationsPanel"><summary>Integrations and tools</summary><div class="actions"><button type="button" id="refreshIntegrations">Refresh</button><button type="button" id="reloadMcp">Reload MCP config</button><span id="integrationStatus" class="muted"></span></div><div class="integration-section"><h2>MCP servers</h2><div id="mcpServers"></div></div><div class="integration-section"><h2>Skills</h2><div id="skillsList"></div></div><div class="integration-section"><h2>Connected apps</h2><div id="appsList"></div></div><div class="integration-section"><h2>Plugins</h2><div id="pluginsList"></div></div><div class="integration-section"><h2>Loaded instructions</h2><div id="instructionSources"></div></div><div class="actions"><span id="integrationSelection" class="muted"></span><button type="button" id="clearSkill">Clear skill</button></div><p class="muted">Plugin discovery is read-only; installation, enabling, and removal are not exposed. Command and file changes require native per-request confirmation. MCP form requests and Codex user-input questions use native VS Code prompts. URL-based MCP requests open only after native confirmation. Permission-profile requests use native approvals with turn/session scope and optional strict auto review; unsupported elicitation modes remain on the official Codex pane. Completed subagent responses appear in the parent conversation after thread and workspace verification. Collaboration-mode switching and cloud task delegation are not enabled here.</p></details><div class="actions history-page"><button type="button" id="olderMessages">Older</button><span id="messagePage" class="muted"></span><button type="button" id="newerMessages">Newer</button></div><div id="messages" role="region" aria-label="Messages" tabindex="0"></div>' +
    '<section id="queue-panel" hidden aria-label="Queued prompts"><div class="heading"><h2 id="queue-title">Queue</h2><div class="actions"><button type="button" id="queuePause">Pause</button><button type="button" id="queueResume">Resume</button></div></div><div id="queue-items"></div><div id="queue-editor" hidden><textarea id="queueEditText" aria-label="Edit queued prompt" rows="3"></textarea><div class="actions"><button type="button" id="queueEditCancel">Cancel</button><button type="button" id="queueEditSave">Save edit</button></div></div></section><form id="composer"><label class="sr-only" for="draft">Message</label><div class="actions"><button type="button" id="model">Model</button><button type="button" id="permissions">Read-only</button></div><div class="actions"><button type="button" id="attach">Attach…</button><button type="button" id="attachSelection">Attach selection</button><button type="button" id="clearAttachments">Clear</button><span class="muted" id="attachments"></span></div><div id="attachmentItems" class="actions"></div><textarea id="draft" rows="3" maxlength="100000" placeholder="Ask Codex…"></textarea><div class="actions"><button type="button" id="promptPrevious" title="Recall an earlier prompt">Previous prompt</button><button type="button" id="promptNext">Next prompt</button><button type="button" id="saveDraft" title="Save text locally in workspace state; do not save secrets">Save draft</button><span class="muted" id="draftStatus"></span></div>' +
    '<div class="composer-actions"><span class="muted" id="hint">Ctrl/⌘ + Enter to send</span><button type="button" id="reconnect">Reconnect</button><button type="button" id="stop">Stop</button><button type="button" id="queue" title="Save an unsent read-only prompt locally in this workspace">Queue</button><button id="send" type="submit">Send</button></div></form></main>' +
    '<script nonce="' + nonce + '">(' + webviewMain.toString() + ')(document,window,acquireVsCodeApi(),(' + renderConversationMarkdown.toString() + '));</script></body></html>';
}

const styles = [
  '*{box-sizing:border-box}[hidden]{display:none!important}',
  'html,body{height:100%;margin:0}body{display:flex;flex-direction:column;gap:10px;padding:10px;overflow:hidden;font-family:var(--vscode-font-family);font-size:var(--vscode-font-size,13px);color:var(--vscode-foreground);background:var(--vscode-sideBar-background)}',
  'header,.sessions{flex:none}header{border-bottom:1px solid var(--vscode-sideBarSectionHeader-border,var(--vscode-panel-border));padding-bottom:10px}',
  '.heading,.actions,nav,.composer-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.heading{justify-content:space-between;margin-bottom:6px}.actions{justify-content:flex-end}',
  'h1,h2{margin:0;font-size:inherit;font-weight:600;overflow-wrap:anywhere}h1{font-size:1.15em}.muted{color:var(--vscode-descriptionForeground);font-size:.9em}',
  'button,input,textarea{font:inherit;border:1px solid var(--vscode-input-border,transparent);border-radius:3px;padding:5px 8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);min-width:0}',
  'button{cursor:pointer;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border-color:transparent}button:not(:disabled):hover{background:var(--vscode-button-secondaryHoverBackground)}button:disabled{opacity:.5;cursor:default}',
  'button:focus-visible,input:focus-visible,textarea:focus-visible,[tabindex]:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:1px}',
  '#new,#send{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}#new:not(:disabled):hover,#send:not(:disabled):hover{background:var(--vscode-button-hoverBackground)}',
  '#filter{width:100%;margin-bottom:4px}#tabs{max-height:26vh;overflow-y:auto;display:flex;flex-direction:column;gap:2px;padding:2px}',
  '.session{width:100%;display:flex;align-items:center;justify-content:space-between;text-align:left;gap:6px;background:transparent;color:var(--vscode-sideBar-foreground,var(--vscode-foreground));border:1px solid transparent}',
  '.session[aria-pressed=true]{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground);border-color:var(--vscode-focusBorder)}.session:not([aria-pressed=true]):hover{background:var(--vscode-list-hoverBackground)}.session-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.session-state{flex:none;font-size:.85em;opacity:.85}',
  '.conversation{display:flex;flex:1;min-height:0;flex-direction:column;border-top:1px solid var(--vscode-panel-border);padding-top:8px}.chat-heading{flex:none}#thread-id,#worktree{overflow-wrap:anywhere;user-select:text}#queue-panel{flex:none;border-top:1px solid var(--vscode-panel-border);padding-top:6px}#queue-items{max-height:18vh;overflow-y:auto}.queued-item{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 0}.queued-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#status{flex:none;margin-bottom:6px;overflow-wrap:anywhere}#usagePanel{flex:none;margin-bottom:5px;overflow-wrap:anywhere}#usagePanel summary{cursor:pointer}#quotaInfo{white-space:pre-line;max-height:24vh;overflow:auto}#integrationsPanel{flex:none;max-height:32vh;overflow:auto;margin-bottom:5px}#integrationsPanel summary{cursor:pointer}#integrationsPanel h2{margin:8px 0 4px;font-size:.95em}.integration-section{margin:4px 0}.integration-row{border-top:1px solid var(--vscode-panel-border);padding:5px 0;overflow-wrap:anywhere}.integration-row strong{display:block}.integration-row .muted{display:block;white-space:pre-wrap}.integration-row button{margin-top:4px;font-size:.9em}',
  '#messages{flex:1;min-height:0;overflow:auto;overflow-wrap:anywhere;overscroll-behavior:contain}.message{padding:8px 4px;border-bottom:1px solid var(--vscode-panel-border)}.message.you{background:var(--vscode-textBlockQuote-background)}.message-role{font-size:.85em;font-weight:600;margin-bottom:4px}.message-text{white-space:pre-wrap;margin:0;user-select:text}',
  '#composer{flex:none;padding-top:8px}textarea{width:100%;resize:vertical;min-height:48px;max-height:30vh}.composer-actions{justify-content:flex-end;margin-top:5px}#hint{margin-right:auto}',
  '.markdown pre{overflow:auto;white-space:pre-wrap;padding:8px;background:var(--vscode-textCodeBlock-background);border-radius:4px}.markdown code{font-family:var(--vscode-editor-font-family);color:var(--vscode-textPreformat-foreground)}.markdown p,.markdown ul,.markdown ol,.markdown pre,.markdown blockquote{margin:5px 0}.markdown blockquote{border-left:2px solid var(--vscode-textBlockQuote-border);padding-left:8px}.tool{border-left:2px solid var(--vscode-descriptionForeground);padding-left:7px}.tool pre{white-space:pre-wrap;overflow-wrap:anywhere}.file-actions{display:flex;flex-wrap:wrap;gap:3px;margin:4px 0}.file-link{display:inline;padding:0;border:0;background:transparent;color:var(--vscode-textLink-foreground);text-decoration:underline}',
  '.history-page{justify-content:center;margin-bottom:3px}.history-page:has(button[hidden]){min-height:0}.message-toolbar,.code-toolbar{display:flex;align-items:center;justify-content:space-between;gap:5px}.message-toolbar button,.code-toolbar button{font-size:.85em;padding:2px 5px}.code-block{background:var(--vscode-textCodeBlock-background);border-radius:4px;padding:5px}.code-block pre{margin:0;white-space:pre;overflow:auto}.syntax-keyword{color:var(--vscode-symbolIcon-keywordForeground,var(--vscode-textLink-foreground))}.syntax-string{color:var(--vscode-symbolIcon-stringForeground,var(--vscode-textPreformat-foreground))}.syntax-number{color:var(--vscode-symbolIcon-numberForeground,var(--vscode-textPreformat-foreground))}.syntax-comment{color:var(--vscode-descriptionForeground);font-style:italic}.table-scroll{overflow-x:auto}.markdown table{border-collapse:collapse;width:100%}.markdown td,.markdown th{border:1px solid var(--vscode-panel-border);padding:4px 6px;vertical-align:top}.markdown th{background:var(--vscode-textBlockQuote-background)}.align-right{text-align:right}.align-center{text-align:center}.markdown math[display=block]{overflow:auto;display:block;margin:8px 0}.markdown .math-source{white-space:pre-wrap}.markdown hr{border:0;border-top:1px solid var(--vscode-panel-border)}.tool summary{cursor:pointer;font-weight:600}.tool details[open] summary{margin-bottom:6px}.tool pre{max-height:40vh;overflow:auto}.plan-step{display:flex;gap:6px;align-items:baseline}.plan-step input{flex:none}.message{content-visibility:auto;contain-intrinsic-size:auto 80px}',
  '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}'
].join("");

function webviewMain(document = globalThis.document, window = globalThis.window, vscode = acquireVsCodeApi(), markdown = renderConversationMarkdown) {
  const byId = id => document.getElementById(id);
  const drafts = new Map();
  const promptPositions = new Map();
  let queueEdit = null;
  const scrollPositions = new Map();
  let tabs = [], selected, renderedKey;
  const PAGE_SIZE = 60;
  const pages = new Map();
  const expanded = new Map();
  let renderedNodes = new Map();
  let available = false;
  const current = () => tabs.find(tab => tab.key === selected);
  const send = (type, extra = {}) => vscode.postMessage({ type, key: selected, ...extra });
  function updateUsage() {
    const tab = current(), account = tab?.account, limits = tab?.limits, tokens = tab?.tokenUsage;
    const provider = { chatgpt: "ChatGPT", apiKey: "API key", amazonBedrock: "Amazon Bedrock", gcp: "Google Cloud" };
    byId("accountInfo").textContent = account ? [provider[account.type] || (account.requiresAuth ? "Sign-in required" : "External / unspecified provider"), account.plan, account.workspace].filter(Boolean).join(" · ") : "Account information unavailable; reconnect or use official Codex.";
    const lines = [];
    if (tab?.usageLoading) lines.push("Refreshing usage…");
    if (tab?.usageError) lines.push(tab.usageError);
    const windowLabel = (value, fallback) => value.minutes === 300 ? "5-hour" : value.minutes === 10080 ? "Weekly" : value.minutes ? value.minutes + "-minute" : fallback;
    const countdown = reset => {
      if (!Number.isFinite(reset)) return "Reset time unavailable";
      const left = Math.max(0, Math.ceil(reset - Date.now() / 1000));
      if (!left) return "Reset time reached; refresh to verify";
      const minutes = Math.ceil(left / 60);
      const hours = Math.floor(minutes / 60);
      return "Resets in " + (hours ? hours + "h " : "") + minutes % 60 + "m";
    };
    if (limits) {
      for (const bucket of limits.buckets) {
        for (const [window, fallback] of [[bucket.primary, "Primary"], [bucket.secondary, "Secondary"]]) {
          if (window) lines.push(bucket.name + " · " + windowLabel(window, fallback) + ": " + (100 - window.usedPercent) + "% remaining · " + countdown(window.resetsAt));
        }
      }
      if (limits.ordinaryAllowed === false) lines.push("Included usage blocked by provider; inspect before resuming.");
      if (limits.ordinaryAllowed === true) lines.push("Included usage allowed at last refresh.");
      if (!limits.buckets.length) lines.push("No quota windows reported.");
      const age = Math.max(0, Math.floor((Date.now() - limits.observedAt) / 60000));
      lines.push("Snapshot age: " + age + "m" + (age >= 5 ? " · refresh recommended" : ""));
    } else if (!tab?.usageLoading && !tab?.usageError) lines.push("Refresh to retrieve provider quota windows.");
    byId("quotaInfo").textContent = lines.join("\n");
    byId("tokenInfo").textContent = tokens ? [
      tokens.last === null ? "" : "Last reported tokens: " + tokens.last.toLocaleString(),
      tokens.total === null ? "" : "Thread total: " + tokens.total.toLocaleString(),
      tokens.contextWindow === null ? "" : "Model context window: " + tokens.contextWindow.toLocaleString()
    ].filter(Boolean).join(" · ") : "Token usage unavailable until reported by Codex.";
    byId("refreshUsage").disabled = !available || !tab?.canRefreshUsage;
  }
  function updateElapsed() {
    updateUsage();
    const tab = current();
    const ms = tab?.busy && Number.isFinite(tab.startedAt) ? Math.max(0, Date.now() - tab.startedAt) : tab?.durationMs;
    const seconds = Math.floor(ms / 1000);
    byId("elapsed").textContent = Number.isFinite(ms) ? (tab?.busy ? "Working · " : "Last turn · ") + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "";
  }
  window.setInterval?.(updateElapsed, 1000);


  function renderIntegrations() {
    const tab = current();
    const snapshot = tab?.integrations;
    byId("refreshIntegrations").disabled = !available || !tab?.canRefreshIntegrations;
    byId("reloadMcp").disabled = !available || !tab?.canReloadMcp;
    byId("clearSkill").hidden = !tab?.selectedSkillName;
    byId("clearSkill").disabled = !available || !tab?.selectedSkillName;
    byId("integrationSelection").textContent = tab?.selectedSkillName ? "Next message uses " + tab.selectedSkillName : "";
    const status = [];
    if (tab?.integrationsLoading) status.push("Refreshing Codex integrations…");
    else if (!snapshot) status.push("Refresh to inspect this workspace.");
    else if (tab?.integrationsUpdatedAt) status.push("Updated " + new Date(tab.integrationsUpdatedAt).toLocaleTimeString());
    if (tab?.integrationsStale) status.push("Results changed; refresh to update.");
    if (tab?.integrationsError) status.push(tab.integrationsError);
    if (tab?.oauthStatus) status.push(tab.oauthStatus);
    byId("integrationStatus").textContent = status.join(" · ");

    const mcpRows = (snapshot?.mcp || []).map(server => {
      const row = document.createElement("div"); row.className = "integration-row";
      const title = document.createElement("strong"); title.textContent = server.name;
      const auth = ({ unknown: "Auth unknown", unsupported: "No auth support", notLoggedIn: "Sign-in required", bearerToken: "Bearer token", oAuth: "OAuth" })[server.authStatus] || server.authStatus;
      const detail = document.createElement("span"); detail.className = "muted";
      detail.textContent = [server.runtimeStatus || "Status unknown", auth, server.toolCount + " tools"].join(" · ");
      row.append(title, detail);
      const startup = tab?.mcpStartup?.[server.name];
      if (startup?.status || startup?.failureReason) {
        const state = document.createElement("span"); state.className = "muted";
        state.textContent = [startup.status, startup.failureReason].filter(Boolean).join(" · ");
        row.append(state);
      }
      if (server.toolNames?.length) {
        const tools = document.createElement("span"); tools.className = "muted";
        tools.textContent = "Tools: " + server.toolNames.join(", ");
        row.append(tools);
      }
      if (server.requiresAuthentication || startup?.failureReason === "reauthenticationRequired") {
        const button = document.createElement("button"); button.type = "button"; button.textContent = "Sign in";
        button.disabled = !available || !tab?.canReloadMcp;
        button.onclick = () => send("authenticateMcp", { name: server.name });
        row.append(button);
      }
      return row;
    });
    byId("mcpServers").replaceChildren(...mcpRows);
    if (!mcpRows.length) {
      const empty = document.createElement("div"); empty.className = "muted";
      empty.textContent = snapshot ? "No MCP servers were reported." : "MCP server status has not been loaded.";
      byId("mcpServers").replaceChildren(empty);
    }

    const skillRows = (snapshot?.skills || []).map(skill => {
      const row = document.createElement("div"); row.className = "integration-row";
      const title = document.createElement("strong"); title.textContent = skill.displayName || skill.name;
      const detail = document.createElement("span"); detail.className = "muted";
      detail.textContent = (skill.enabled ? "Enabled" : "Disabled") + (skill.description ? " · " + skill.description : "");
      row.append(title, detail);
      const button = document.createElement("button"); button.type = "button";
      const selected = tab?.selectedSkillKey === skill.key;
      button.textContent = !skill.enabled ? "Enable" : selected ? "Selected · clear" : skill.hasPath ? "Use next message" : "No invocation path";
      button.disabled = !available || !tab?.canReloadMcp || (skill.enabled && !skill.hasPath);
      button.onclick = () => {
        if (!skill.enabled) send("enableSkill", { skillKey: skill.key });
        else if (selected) send("clearSkill");
        else send("selectSkill", { skillKey: skill.key });
      };
      row.append(button);
      return row;
    });
    byId("skillsList").replaceChildren(...skillRows);
    if (!skillRows.length) {
      const empty = document.createElement("div"); empty.className = "muted";
      empty.textContent = snapshot ? "No skills were discovered for this workspace." : "Skill discovery has not been loaded.";
      byId("skillsList").replaceChildren(empty);
    }

    const appRows = (snapshot?.apps || []).map(app => {
      const row = document.createElement("div"); row.className = "integration-row";
      const title = document.createElement("strong"); title.textContent = app.name;
      const detail = document.createElement("span"); detail.className = "muted";
      const state = value => value === true ? "Yes" : value === false ? "No" : "Unknown";
      detail.textContent = "Accessible: " + state(app.accessible) + " · Enabled: " + state(app.enabled) + " · Callable: " + state(app.callable);
      row.append(title, detail);
      if (app.description) {
        const description = document.createElement("span"); description.className = "muted"; description.textContent = app.description; row.append(description);
      }
      if (app.pluginDisplayNames?.length) {
        const plugins = document.createElement("span"); plugins.className = "muted"; plugins.textContent = "Provided by: " + app.pluginDisplayNames.join(", "); row.append(plugins);
      }
      for (const tool of (app.tools || []).slice(0, 20)) {
        const summary = document.createElement("span"); summary.className = "muted";
        summary.textContent = (tool.title || tool.name) + " · " + (tool.isReadOnly === true ? "read-only" : "may require approval") +
          (tool.isEnabled === false ? " · disabled" : "") + (tool.disabledReason ? " · " + tool.disabledReason : "");
        row.append(summary);
      }
      return row;
    });
    byId("appsList").replaceChildren(...appRows);
    if (!appRows.length) {
      const empty = document.createElement("div"); empty.className = "muted";
      empty.textContent = snapshot ? "No connector apps were reported." : "Connector availability has not been loaded.";
      byId("appsList").replaceChildren(empty);
    }


    const pluginRows = (snapshot?.plugins || []).map(plugin => {
      const row = document.createElement("div"); row.className = "integration-row";
      const title = document.createElement("strong"); title.textContent = plugin.displayName || plugin.name;
      const detail = document.createElement("span"); detail.className = "muted";
      detail.textContent = [
        plugin.marketplaceName || "Marketplace unknown",
        plugin.sourceType || "Source unknown",
        plugin.installed ? "Installed" : "Not installed",
        plugin.enabled ? "Enabled" : "Disabled",
        plugin.availability || "Availability unknown"
      ].join(" · ");
      row.append(title, detail);
      if (plugin.description) {
        const description = document.createElement("span"); description.className = "muted";
        description.textContent = plugin.description; row.append(description);
      }
      if (plugin.developerName || plugin.category) {
        const metadata = document.createElement("span"); metadata.className = "muted";
        metadata.textContent = [plugin.developerName, plugin.category].filter(Boolean).join(" · "); row.append(metadata);
      }
      if (plugin.disabledReason) {
        const reason = document.createElement("span"); reason.className = "muted";
        reason.textContent = "Unavailable: " + plugin.disabledReason; row.append(reason);
      }
      if (plugin.keywords?.length) {
        const keywords = document.createElement("span"); keywords.className = "muted";
        keywords.textContent = "Keywords: " + plugin.keywords.join(", "); row.append(keywords);
      }
      return row;
    });
    byId("pluginsList").replaceChildren(...pluginRows);
    if (!pluginRows.length) {
      const empty = document.createElement("div"); empty.className = "muted";
      empty.textContent = snapshot ? "No plugins were reported for this workspace." : "Plugin discovery has not been loaded.";
      byId("pluginsList").replaceChildren(empty);
    }
    if (snapshot?.pluginMarketplaceErrorCount) {
      const warning = document.createElement("div"); warning.className = "muted";
      warning.textContent = snapshot.pluginMarketplaceErrorCount + " plugin marketplace source(s) could not be read.";
      byId("pluginsList").append(warning);
    }

    const instructions = (snapshot?.instructionSources || []).map(path => {
      const item = document.createElement("div"); item.className = "muted"; item.textContent = path; return item;
    });
    byId("instructionSources").replaceChildren(...instructions);
    if (!instructions.length) {
      const empty = document.createElement("div"); empty.className = "muted";
      empty.textContent = snapshot ? "Codex did not report loaded instruction files." : "Instruction sources appear after a conversation starts.";
      byId("instructionSources").replaceChildren(empty);
    }
  }

  function select(key) {
    if (key === selected) return;
    if (selected) scrollPositions.set(selected, byId("messages").scrollTop);
    selected = key;
    queueEdit = null;
    byId("draft").value = drafts.get(key) ?? current()?.savedDraft ?? "";
    render();
  }

  function renderSessions() {
    const filter = byId("filter").value.trim().toLowerCase();
    const list = byId("tabs");
    const focused = document.activeElement?.dataset?.sessionKey;
    const top = list.scrollTop;
    const visible = tabs.filter(tab => [tab.providerLabel, tab.label].filter(Boolean).join(" ").toLowerCase().includes(filter));
    list.replaceChildren(...visible.map(tab => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "session";
      button.dataset.sessionKey = tab.key;
      button.setAttribute("aria-pressed", String(tab.key === selected));
      const label = document.createElement("span");
      label.className = "session-label";
      label.textContent = tab.providerLabel ? tab.providerLabel + " · " + tab.label : tab.label;
      label.title = label.textContent;
      const status = document.createElement("span");
      status.className = "session-state";
      const completion = { completed: "Finished", failed: "Failed", interrupted: "Stopped" }[tab.completion?.status];
      status.textContent = tab.busy || tab.starting ? "Working" : tab.reconnectable ? "Offline" : completion || (tab.canSend ? "Ready" : "Idle");
      if (tab.approvalCount) status.textContent = "Request (" + tab.approvalCount + ")";
      if (tab.queue?.length) status.textContent += " · " + tab.queue.length + (tab.queuePaused ? " paused" : " queued");
      if (tab.recovery) status.textContent = "Review" + (tab.queue?.length ? " · " + tab.queue.length : "");
      button.append(label, status);
      button.onclick = () => select(tab.key);
      return button;
    }));
    if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = tabs.length ? "No matching sessions." : "No conversations yet.";
      list.append(empty);
    }
    if (focused) [...list.children].find(el => el.dataset.sessionKey === focused)?.focus({ preventScroll: true });
    list.scrollTop = top;
  }

  function renderMessage(message, key, index, prior) {
    const item = prior?.node || document.createElement("article");
    item.className = message.role === "You" ? "message you" : message.role === "Tool" ? "message tool" : "message";
    const actions = {
      openFile: ref => { if (message.role === "Codex" && available && selected === key) vscode.postMessage({ type: "file", key, ref }); },
      copy: text => { if (available && selected === key) vscode.postMessage({ type: "copyMessage", key, text }); }
    };
    const role = document.createElement("div");
    role.className = "message-role";
    role.textContent = message.role === "Tool" ? (message.kind === "reasoningSummary" ? "Reasoning summary" : message.kind === "turnPlan" ? "Plan" : message.kind || "Tool") + " · " + (message.status || "") : message.role;
    const body = document.createElement(message.role === "Tool" && !["reasoningSummary","turnPlan"].includes(message.kind) ? "pre" : "div");
    body.className = "message-text";
    if (message.role === "Codex" || message.kind === "reasoningSummary") { body.className += " markdown"; markdown(document, body, message.text, actions); }
    else if (message.kind === "turnPlan") {
      if (message.text) { const p = document.createElement("p"); p.textContent = message.text; body.append(p); }
      for (const step of message.steps || []) {
        const row = document.createElement("div"); row.className = "plan-step";
        const check = document.createElement("input"); check.type = "checkbox"; check.disabled = true; check.checked = step.status === "completed"; check.setAttribute("aria-label", step.status);
        const label = document.createElement("span"); label.textContent = step.step + (step.status === "inProgress" ? " (in progress)" : "");
        row.append(check, label); body.append(row);
      }
    } else body.textContent = message.text;
    const copy = document.createElement("button"); copy.type = "button"; copy.textContent = "Copy"; copy.onclick = () => actions.copy(message.text);
    const content = [role, body, copy];
    for (const [agentIndex, agent] of (message.agents || []).entries()) {
      const row = document.createElement("div"); row.className = "subagent-result";
      const heading = document.createElement("strong");
      heading.textContent = "Agent " + (agentIndex + 1) + " · " + (agent.status || "unknown");
      const thread = document.createElement("span"); thread.className = "muted";
      thread.textContent = "Thread " + agent.threadId;
      const result = document.createElement("pre"); result.className = "message-text";
      result.textContent = agent.loading ? "Loading subagent result…" : agent.result || agent.error || "Waiting for the agent to finish.";
      row.append(heading, thread, result);
      content.push(row);
    }
    for (const path of message.files || []) {
      const row = document.createElement("div"); row.className = "file-actions";
      for (const diff of [false, true]) {
        const button = document.createElement("button"); button.type = "button";
        button.textContent = diff ? "Git diff" : "Open " + path;
        button.onclick = () => { if (available && selected === key) vscode.postMessage({ type: "file", key, path, diff }); };
        row.append(button);
      }
      content.push(row);
    }
    if (message.role === "Tool") {
      const details = document.createElement("details"), summary = document.createElement("summary");
      summary.textContent = role.textContent;
      const stateKey = JSON.stringify([key, index, message.turnId, message.id]);
      details.open = prior?.details?.open ?? expanded.get(stateKey) ?? (message.kind === "turnPlan" || message.status === "inProgress");
      details.ontoggle = () => { expanded.set(stateKey, details.open); if (expanded.size > 1000) expanded.delete(expanded.keys().next().value); };
      details.append(summary, ...content); item.replaceChildren(details);
      return { node: item, details };
    }
    item.replaceChildren(...content);
    return { node: item };
  }

  function render() {
    if (!tabs.some(t => t.key === selected)) {
      selected = tabs.at(-1)?.key;
      queueEdit = null;
      byId("draft").value = drafts.get(selected) ?? current()?.savedDraft ?? "";
    }
    const tab = current();
    renderSessions();
    updateElapsed();
    renderIntegrations();
    byId("chat-title").textContent = tab?.label || "Conversation";
    byId("thread-id").textContent = tab?.threadId ? "Thread: " + tab.threadId : "";
    byId("worktree").textContent = tab?.cwd ? "Worktree: " + tab.cwd : "";
    byId("status").textContent = (tab?.status || "Create a chat to start.") + (tab?.approvalCount ? " · " + tab.approvalCount + " request(s) awaiting native response" : "");
    const messages = byId("messages");
    const changed = renderedKey !== selected;
    const nearBottom = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 40;
    const previousTop = messages.scrollTop;
    const nextMessages = tab?.messages || [];
    if (pages.has(selected) && pages.get(selected) >= nextMessages.length) pages.delete(selected);
    const end = Math.min(pages.get(selected) ?? nextMessages.length, nextMessages.length);
    const start = Math.max(0, end - PAGE_SIZE);
    byId("olderMessages").hidden = start === 0;
    byId("newerMessages").hidden = end === nextMessages.length;
    byId("messagePage").textContent = nextMessages.length > PAGE_SIZE ? (start + 1) + "–" + end + " of " + nextMessages.length : "";
    if (changed) renderedNodes = new Map();
    const nextNodes = new Map();
    let contentChanged = changed;
    for (let index = start; index < end; index++) {
      const message = nextMessages[index];
      const identity = JSON.stringify([index, message.turnId, message.id, message.role]);
      const signature = JSON.stringify(message);
      const prior = renderedNodes.get(identity);
      const same = prior?.signature === signature;
      if (!same) contentChanged = true;
      const entry = same ? prior : { ...renderMessage(message, selected, index, prior), signature };
      nextNodes.set(identity, entry);
    }
    const nodes = [...nextNodes.values()].map(entry => entry.node);
    const membershipChanged = changed || nodes.length !== messages.children.length || nodes.some((node, index) => messages.children[index] !== node);
    if (membershipChanged) messages.replaceChildren(...nodes);
    renderedNodes = nextNodes;
    if (changed) messages.scrollTop = scrollPositions.get(selected) ?? messages.scrollHeight;
    else if ((contentChanged || membershipChanged) && nearBottom && !pages.has(selected)) messages.scrollTop = messages.scrollHeight;
    else messages.scrollTop = previousTop;
    renderedKey = selected;
    byId("composer").hidden = !tab;
    byId("send").disabled = !available || !tab?.canSend;
    byId("queue").disabled = !available || !tab?.canQueue;
    const queue = tab?.queue || [];
    byId("queue-panel").hidden = !queue.length && !tab?.recovery;
    byId("queue-title").textContent = tab?.recovery ? "Review previous delivery" : "Queue (" + queue.length + ")" + (tab?.queuePaused ? " · paused" : "");
    byId("queuePause").disabled = !available || !queue.length || tab?.queuePaused;
    byId("queueResume").disabled = !available || !tab?.canResumeQueue;
    byId("queueResume").textContent = tab?.recovery ? "Review / resume" : "Resume";
    byId("queue-items").replaceChildren(...queue.map((entry, index) => {
      const row = document.createElement("div"); row.className = "queued-item";
      const label = document.createElement("span"); label.textContent = entry.text; label.title = entry.text;
      const remove = document.createElement("button"); remove.type = "button"; remove.textContent = "Remove"; remove.disabled = !available || Boolean(tab?.queueSaving);
      remove.onclick = () => send("queueRemove", { id: entry.id });
      row.append(label, remove);
      for (const [name, direction] of [["↑", -1], ["↓", 1]]) {
        const move = document.createElement("button"); move.type = "button"; move.textContent = name; move.title = direction < 0 ? "Move earlier" : "Move later"; move.disabled = !available || !tab?.queuePaused || Boolean(tab?.queueSaving) || index + direction < 0 || index + direction >= queue.length;
        move.onclick = () => send("queueMove", { id: entry.id, direction }); row.append(move);
      }
      const edit = document.createElement("button"); edit.type = "button"; edit.textContent = "Edit"; edit.disabled = !available || !tab?.queuePaused || Boolean(tab?.queueSaving);
      edit.onclick = () => { queueEdit = { key: selected, id: entry.id }; byId("queueEditText").value = entry.text; render(); byId("queueEditText").focus(); }; row.append(edit);
      return row;
    }));
    if (queueEdit && (queueEdit.key !== selected || !tab?.queuePaused || !queue.some(entry => entry.id === queueEdit.id))) queueEdit = null;
    byId("queue-editor").hidden = !queueEdit;
    byId("queueEditSave").disabled = !available || !queueEdit || Boolean(tab?.queueSaving);
    byId("stop").disabled = !available || !tab?.cancellable;
    byId("reconnect").hidden = !tab?.reconnectable;
    byId("reconnect").disabled = !available;
    byId("rename").disabled = !available || !tab;
    byId("close").disabled = !available || !tab || tab.busy || tab.starting;
    byId("new").disabled = !available || tabs.length >= 8;
    byId("history").disabled = byId("new").disabled;
    byId("resumeId").disabled = !available;
    byId("model").textContent = (tab?.model || "Current model") + " · " + (tab?.effort || "Current effort");
    byId("permissions").textContent = tab?.writeMode ? "Workspace write" : "Read-only";
    byId("attachments").textContent = (tab?.attachments || []).length ? (tab.attachments.length + " attached") : "";
    byId("attachmentItems").replaceChildren(...(tab?.attachments || []).map((name, index) => {
      const item = document.createElement("button"); item.type = "button"; item.textContent = name + " ×"; item.title = "Remove " + name; item.disabled = !available || !tab?.canSend; item.onclick = () => send("removeAttachment", { index, name }); return item;
    }));
    byId("attachSelection").disabled = !available || !tab?.canSend;
    byId("saveDraft").disabled = !available || !tab?.threadId || Boolean(tab?.queueSaving || tab?.starting);
    byId("draftStatus").textContent = tab?.savedDraft ? "Draft saved locally" : "";
    const history = promptHistory(tab);
    byId("promptPrevious").disabled = !tab || !history.length;
    byId("promptNext").disabled = !promptPositions.has(selected);
    for (const id of ["model", "permissions", "attach", "clearAttachments"]) byId(id).disabled = !available || !tab?.canSend;
    byId("clearAttachments").hidden = !(tab?.attachments || []).length;
    byId("diff").disabled = !available || !tab?.hasDiff;
    byId("close").disabled ||= Boolean(tab?.configuring || tab?.queueSaving || queue.length || tab?.recovery);
    for (const id of ["scm", "commit", "settings"]) byId(id).disabled = !available;
    byId("commitAttributed").hidden = !tab?.scmAttributed;
    byId("commitAttributed").disabled = !available || !tab?.scmAttributed || tabs.some(t => t.busy || t.starting || t.configuring);
  }

  byId("olderMessages").onclick = () => {
    const count = current()?.messages.length || 0;
    const end = Math.min(pages.get(selected) ?? count, count);
    if (end <= PAGE_SIZE) return;
    pages.set(selected, end - PAGE_SIZE); render(); byId("messages").scrollTop = 0;
  };
  byId("newerMessages").onclick = () => {
    const count = current()?.messages.length || 0;
    const end = Math.min((pages.get(selected) ?? count) + PAGE_SIZE, count);
    if (end === count) pages.delete(selected); else pages.set(selected, end);
    render(); byId("messages").scrollTop = end === count ? byId("messages").scrollHeight : 0;
  };
  byId("filter").oninput = renderSessions;
  function promptHistory(tab) { return (tab?.messages || []).filter(item => item.role === "You" && typeof item.text === "string" && !item.text.includes("[Attachment")).map(item => item.text).slice(-100); }
  function recall(direction) {
    const history = promptHistory(current());
    if (!history.length) return;
    const previous = promptPositions.get(selected) || { index: history.length, original: byId("draft").value };
    const index = Math.max(0, Math.min(history.length, previous.index + direction));
    const text = index === history.length ? previous.original : history[index];
    if (index === history.length) promptPositions.delete(selected); else promptPositions.set(selected, { ...previous, index });
    byId("draft").value = text; drafts.set(selected, text); render(); byId("draft").focus();
  }
  byId("promptPrevious").onclick = () => recall(-1);
  byId("promptNext").onclick = () => recall(1);
  byId("saveDraft").onclick = () => { if (!byId("saveDraft").disabled) send("saveDraft", { text: byId("draft").value }); };
  byId("queueEditCancel").onclick = () => { queueEdit = null; render(); };
  byId("queueEditSave").onclick = () => { if (!queueEdit || byId("queueEditSave").disabled) return; send("queueEdit", { id: queueEdit.id, text: byId("queueEditText").value }); queueEdit = null; render(); };
  byId("refreshUsage").onclick = () => { if (!byId("refreshUsage").disabled) send("refreshUsage"); };
  byId("refreshIntegrations").onclick = () => { if (!byId("refreshIntegrations").disabled) send("refreshIntegrations"); };
  byId("reloadMcp").onclick = () => { if (!byId("reloadMcp").disabled) send("reloadMcp"); };
  byId("clearSkill").onclick = () => send("clearSkill");
  byId("manageAccount").onclick = () => vscode.postMessage({ type: "fallback" });
  byId("draft").oninput = () => { drafts.set(selected, byId("draft").value); promptPositions.delete(selected); byId("promptNext").disabled = true; };
  byId("draft").onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !byId("send").disabled) {
      event.preventDefault();
      byId("composer").requestSubmit();
    } else if (event.key === "Escape" && !byId("stop").disabled) {
      event.preventDefault();
      send("stop");
    }
  };
  byId("new").onclick = () => vscode.postMessage({ type: "new" });
  byId("history").onclick = () => vscode.postMessage({ type: "history" });
  byId("resumeId").onclick = () => vscode.postMessage({ type: "resumeId" });
  byId("fallback").onclick = () => vscode.postMessage({ type: "fallback" });
  for (const id of ["model", "permissions", "attach", "attachSelection", "clearAttachments", "diff"]) byId(id).onclick = () => send(id);
  byId("queue").onclick = () => {
    const text = byId("draft").value;
    if (available && current()?.canQueue && text.trim()) send("queue", { text });
  };
  for (const id of ["queuePause", "queueResume"]) byId(id).onclick = () => send(id);
  for (const id of ["stop", "close", "reconnect", "rename"]) byId(id).onclick = () => send(id);
  for (const action of ["scm", "commit", "settings"]) byId(action).onclick = () => vscode.postMessage({ type: "scm", action });
  byId("commitAttributed").onclick = () => {
    const tab = current();
    if (available && tab?.scmAttributed && !byId("commitAttributed").disabled) vscode.postMessage({ type: "scm", action: "commitAttributed", key: tab.key });
  };
  byId("composer").onsubmit = event => {
    event.preventDefault();
    const text = byId("draft").value;
    if (!available || !current()?.canSend || !text.trim()) return;
    send("send", { text });
  };
  window.addEventListener("message", event => {
    if (event.data?.type === "resetDrafts") { drafts.clear(); promptPositions.clear(); queueEdit = null; byId("draft").value = ""; return; }
    if (event.data?.type === "draftSaved") { const { key, text } = event.data; if (!drafts.has(key)) drafts.set(key, text); return; }
    if (event.data?.type === "accepted") {
      const { key, text } = event.data;
      promptPositions.delete(key);
      if ((drafts.get(key) ?? tabs.find(t => t.key === key)?.savedDraft) === text) {
        drafts.set(key, "");
        if (key === selected && byId("draft").value === text) byId("draft").value = "";
      }
      return;
    }
    if (event.data?.type === "select") {
      if (tabs.some(t => t.key === event.data.key)) { byId("filter").value = ""; select(event.data.key); renderSessions(); }
      return;
    }
    if (event.data?.type !== "state") return;
    const previousKeys = new Set(tabs.map(tab => tab.key));
    tabs = event.data.tabs;
    available = Boolean(event.data.available);
    const added = tabs.filter(tab => !previousKeys.has(tab.key) && !tab.background);
    if (added.length === 1 && previousKeys.size) {
      if (selected) scrollPositions.set(selected, byId("messages").scrollTop);
      selected = added[0].key;
      byId("filter").value = "";
      byId("draft").value = drafts.get(selected) || "";
    }
    for (const key of drafts.keys()) if (!tabs.some(t => t.key === key)) drafts.delete(key);
    for (const key of scrollPositions.keys()) if (!tabs.some(t => t.key === key)) scrollPositions.delete(key);
    for (const key of pages.keys()) if (!tabs.some(t => t.key === key)) pages.delete(key);
    for (const key of promptPositions.keys()) if (!tabs.some(t => t.key === key)) promptPositions.delete(key);
    render();
  });
  render();
  vscode.postMessage({ type: "ready" });
}

module.exports = { sidebarHtml, webviewMain };
