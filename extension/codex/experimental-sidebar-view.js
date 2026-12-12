"use strict";

const { randomBytes } = require("node:crypto");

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
    '<div id="thread-id" class="muted"></div><div id="worktree" class="muted"></div><div id="status" role="status" class="muted"></div><div id="messages" role="region" aria-label="Messages" tabindex="0"></div>' +
    '<section id="queue-panel" hidden aria-label="Queued prompts"><div class="heading"><h2 id="queue-title">Queue</h2><div class="actions"><button type="button" id="queuePause">Pause</button><button type="button" id="queueResume">Resume</button></div></div><div id="queue-items"></div></section><form id="composer"><label class="sr-only" for="draft">Message</label><div class="actions"><button type="button" id="model">Model</button><button type="button" id="permissions">Read-only</button></div><div class="actions"><button type="button" id="attach">Attach…</button><button type="button" id="clearAttachments">Clear</button><span class="muted" id="attachments"></span></div><textarea id="draft" rows="3" placeholder="Ask Codex…"></textarea>' +
    '<div class="composer-actions"><span class="muted" id="hint">Ctrl/⌘ + Enter to send</span><button type="button" id="reconnect">Reconnect</button><button type="button" id="stop">Stop</button><button type="button" id="queue" title="Save an unsent read-only prompt locally in this workspace">Queue</button><button id="send" type="submit">Send</button></div></form></main>' +
    '<script nonce="' + nonce + '">(' + webviewMain.toString() + ')();</script></body></html>';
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
  '.conversation{display:flex;flex:1;min-height:0;flex-direction:column;border-top:1px solid var(--vscode-panel-border);padding-top:8px}.chat-heading{flex:none}#thread-id,#worktree{overflow-wrap:anywhere;user-select:text}#queue-panel{flex:none;border-top:1px solid var(--vscode-panel-border);padding-top:6px}#queue-items{max-height:18vh;overflow-y:auto}.queued-item{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 0}.queued-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#status{flex:none;margin-bottom:6px;overflow-wrap:anywhere}',
  '#messages{flex:1;min-height:0;overflow:auto;overflow-wrap:anywhere;overscroll-behavior:contain}.message{padding:8px 4px;border-bottom:1px solid var(--vscode-panel-border)}.message.you{background:var(--vscode-textBlockQuote-background)}.message-role{font-size:.85em;font-weight:600;margin-bottom:4px}.message-text{white-space:pre-wrap;margin:0;user-select:text}',
  '#composer{flex:none;padding-top:8px}textarea{width:100%;resize:vertical;min-height:48px;max-height:30vh}.composer-actions{justify-content:flex-end;margin-top:5px}#hint{margin-right:auto}',
  '.markdown pre{overflow:auto;white-space:pre-wrap;padding:8px;background:var(--vscode-textCodeBlock-background);border-radius:4px}.markdown code{font-family:var(--vscode-editor-font-family);color:var(--vscode-textPreformat-foreground)}.markdown p,.markdown ul,.markdown ol,.markdown pre,.markdown blockquote{margin:5px 0}.markdown blockquote{border-left:2px solid var(--vscode-textBlockQuote-border);padding-left:8px}.tool{border-left:2px solid var(--vscode-descriptionForeground);padding-left:7px}.tool pre{white-space:pre-wrap;overflow-wrap:anywhere}.file-actions{display:flex;flex-wrap:wrap;gap:3px;margin:4px 0}.file-link{display:inline;padding:0;border:0;background:transparent;color:var(--vscode-textLink-foreground);text-decoration:underline}',
  '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}'
].join("");

function webviewMain(document = globalThis.document, window = globalThis.window, vscode = acquireVsCodeApi()) {
  const byId = id => document.getElementById(id);
  const drafts = new Map();
  const scrollPositions = new Map();
  let tabs = [], selected, renderedKey;
  let renderedMessages = "";
  let available = false;
  const current = () => tabs.find(tab => tab.key === selected);
  const send = (type, extra = {}) => vscode.postMessage({ type, key: selected, ...extra });

  function select(key) {
    if (key === selected) return;
    if (selected) scrollPositions.set(selected, byId("messages").scrollTop);
    selected = key;
    byId("draft").value = drafts.get(key) || "";
    render();
  }

  function renderSessions() {
    const filter = byId("filter").value.trim().toLowerCase();
    const list = byId("tabs");
    const focused = document.activeElement?.dataset?.sessionKey;
    const top = list.scrollTop;
    const visible = tabs.filter(tab => tab.label.toLowerCase().includes(filter));
    list.replaceChildren(...visible.map(tab => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "session";
      button.dataset.sessionKey = tab.key;
      button.setAttribute("aria-pressed", String(tab.key === selected));
      const label = document.createElement("span");
      label.className = "session-label";
      label.textContent = tab.label;
      label.title = tab.label;
      const status = document.createElement("span");
      status.className = "session-state";
      const completion = { completed: "Finished", failed: "Failed", interrupted: "Stopped" }[tab.completion?.status];
      status.textContent = tab.busy || tab.starting ? "Working" : tab.reconnectable ? "Offline" : completion || (tab.canSend ? "Ready" : "Idle");
      if (tab.approvalCount) status.textContent = "Approval (" + tab.approvalCount + ")";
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

  function markdown(parent, text) {
    // Render a conservative Markdown subset as DOM nodes. Never interpret raw HTML, URIs, or commands.
    const inline = (node, value) => {
      const tokens = value.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\))/g);
      for (const token of tokens) {
        if (!token) continue;
        const link = token.match(/^\[([^\]\n]+)\]\(([^)\n]+)\)$/);
        if (link && !/^[a-z][a-z0-9+.-]*:/i.test(link[2]) && !link[2].startsWith("//") && !/\s/.test(link[2])) {
          const button = document.createElement("button"); button.type = "button"; button.className = "file-link"; button.textContent = link[1]; button.title = "Open workspace reference " + link[2];
          button.onclick = () => send("file", { ref: link[2] }); node.append(button); continue;
        }
        const tag = token.startsWith("`") && token.endsWith("`") ? "code" : token.startsWith("**") && token.endsWith("**") ? "strong" : token.startsWith("*") && token.endsWith("*") ? "em" : "span";
        const child = document.createElement(tag);
        child.textContent = tag === "code" || tag === "em" ? token.slice(1, -1) : tag === "strong" ? token.slice(2, -2) : token;
        node.append(child);
      }
    };
    let fence = null, list = null, listTag = "";
    for (const line of String(text).split("\n")) {
      if (/^\s*```/.test(line)) {
        if (fence) fence = null;
        else { const pre = document.createElement("pre"); fence = document.createElement("code"); pre.append(fence); parent.append(pre); }
        list = null;
        continue;
      }
      if (fence) { fence.textContent += line + "\n"; continue; }
      const bullet = line.match(/^\s*(?:([-*+])|(\d+)\.)\s+(.*)$/);
      if (bullet) {
        const tag = bullet[2] ? "ol" : "ul";
        if (!list || tag !== listTag) { list = document.createElement(tag); listTag = tag; parent.append(list); }
        const li = document.createElement("li"); inline(li, bullet[3]); list.append(li); continue;
      }
      list = null;
      if (!line.trim()) continue;
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      const quote = line.match(/^>\s?(.*)$/);
      const node = document.createElement(heading ? "h" + heading[1].length : quote ? "blockquote" : "p");
      inline(node, heading ? heading[2] : quote ? quote[1] : line); parent.append(node);
    }
  }

  function render() {
    if (!tabs.some(t => t.key === selected)) {
      selected = tabs.at(-1)?.key;
      byId("draft").value = drafts.get(selected) || "";
    }
    const tab = current();
    renderSessions();
    byId("chat-title").textContent = tab?.label || "Conversation";
    byId("thread-id").textContent = tab?.threadId ? "Thread: " + tab.threadId : "";
    byId("worktree").textContent = tab?.cwd ? "Worktree: " + tab.cwd : "";
    byId("status").textContent = (tab?.status || "Create a chat to start.") + (tab?.approvalCount ? " · " + tab.approvalCount + " approval(s) awaiting native confirmation" : "");
    const messages = byId("messages");
    const changed = renderedKey !== selected;
    const nearBottom = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 40;
    const previousTop = messages.scrollTop;
    const nextMessages = tab?.messages || [];
    const snapshot = JSON.stringify(nextMessages);
    const messagesChanged = changed || snapshot !== renderedMessages;
    if (messagesChanged) {
      messages.replaceChildren(...nextMessages.map(message => {
        const item = document.createElement("article");
        item.className = message.role === "You" ? "message you" : message.role === "Tool" ? "message tool" : "message";
        const role = document.createElement("div");
        role.className = "message-role";
        role.textContent = message.role === "Tool" ? (message.kind || "Tool") + " · " + (message.status || "") : message.role;
        const body = document.createElement(message.role === "Tool" ? "pre" : "div");
        body.className = "message-text";
        if (message.role === "Codex") { body.className += " markdown"; markdown(body, message.text); }
        else body.textContent = message.text;
        item.append(role, body);
        for (const path of message.files || []) {
          const row = document.createElement("div"); row.className = "file-actions";
          for (const diff of [false, true]) {
            const button = document.createElement("button"); button.type = "button";
            button.textContent = diff ? "Git diff" : "Open " + path;
            button.onclick = () => send("file", { path, diff }); row.append(button);
          }
          item.append(row);
        }
        return item;
      }));
      renderedMessages = snapshot;
      if (changed) messages.scrollTop = scrollPositions.get(selected) ?? messages.scrollHeight;
      else messages.scrollTop = nearBottom ? messages.scrollHeight : previousTop;
    }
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
    byId("queue-items").replaceChildren(...queue.map(entry => {
      const row = document.createElement("div"); row.className = "queued-item";
      const label = document.createElement("span"); label.textContent = entry.text; label.title = entry.text;
      const remove = document.createElement("button"); remove.type = "button"; remove.textContent = "Remove"; remove.disabled = !available || Boolean(tab?.queueSaving);
      remove.onclick = () => send("queueRemove", { id: entry.id }); row.append(label, remove); return row;
    }));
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
    byId("attachments").textContent = (tab?.attachments || []).join(", ");
    for (const id of ["model", "permissions", "attach", "clearAttachments"]) byId(id).disabled = !available || !tab?.canSend;
    byId("clearAttachments").hidden = !(tab?.attachments || []).length;
    byId("diff").disabled = !available || !tab?.hasDiff;
    byId("close").disabled ||= Boolean(tab?.configuring || tab?.queueSaving || queue.length || tab?.recovery);
    for (const id of ["scm", "commit", "settings"]) byId(id).disabled = !available;
    byId("commitAttributed").hidden = !tab?.scmAttributed;
    byId("commitAttributed").disabled = !available || !tab?.scmAttributed || tabs.some(t => t.busy || t.starting || t.configuring);
  }

  byId("filter").oninput = renderSessions;
  byId("draft").oninput = () => drafts.set(selected, byId("draft").value);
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
  for (const id of ["model", "permissions", "attach", "clearAttachments", "diff"]) byId(id).onclick = () => send(id);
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
    if (event.data?.type === "accepted") {
      const { key, text } = event.data;
      if (drafts.get(key) === text) {
        drafts.delete(key);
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
    render();
  });
  render();
  vscode.postMessage({ type: "ready" });
}

module.exports = { sidebarHtml, webviewMain };
