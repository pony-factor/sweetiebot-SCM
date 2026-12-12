"use strict";

const { randomBytes } = require("node:crypto");

function sidebarHtml() {
  const nonce = randomBytes(24).toString("hex");
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;nonce-' + nonce + '&#39;; style-src &#39;nonce-' + nonce + '&#39;">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style nonce="' + nonce + '">' + styles + '</style></head><body>' +
    '<header><div class="heading"><h1>CelestAI</h1><span class="muted">Experimental · read-only</span></div>' +
    '<nav aria-label="Source control"><button type="button" id="scm" title="Open Source Control">Changes</button>' +
    '<button type="button" id="commit" title="Run the existing Sweetiebot commit workflow">Commit…</button>' +
    '<button type="button" id="settings" title="Open Sweetiebot settings">Settings</button></nav></header>' +
    '<section class="sessions" aria-label="Sessions"><div class="heading"><h2>Sessions</h2><button type="button" id="new">+ New chat</button></div>' +
    '<input id="filter" type="search" aria-label="Filter sessions" placeholder="Filter sessions"><div id="tabs" role="group" aria-label="Chat sessions"></div></section>' +
    '<main class="conversation"><div class="heading chat-heading"><h2 id="chat-title">Conversation</h2><div class="actions"><button type="button" id="rename" title="Rename session">Rename</button><button type="button" id="close" title="Close idle session">Close</button></div></div>' +
    '<div id="status" role="status" class="muted"></div><div id="messages" role="region" aria-label="Messages" tabindex="0"></div>' +
    '<form id="composer"><label class="sr-only" for="draft">Message</label><textarea id="draft" rows="3" placeholder="Ask Codex…"></textarea>' +
    '<div class="composer-actions"><span class="muted" id="hint">Ctrl/⌘ + Enter to send</span><button type="button" id="reconnect">Reconnect</button><button type="button" id="stop">Stop</button><button id="send" type="submit">Send</button></div></form></main>' +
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
  '.conversation{display:flex;flex:1;min-height:0;flex-direction:column;border-top:1px solid var(--vscode-panel-border);padding-top:8px}.chat-heading{flex:none}#status{flex:none;margin-bottom:6px;overflow-wrap:anywhere}',
  '#messages{flex:1;min-height:0;overflow:auto;overflow-wrap:anywhere;overscroll-behavior:contain}.message{padding:8px 4px;border-bottom:1px solid var(--vscode-panel-border)}.message.you{background:var(--vscode-textBlockQuote-background)}.message-role{font-size:.85em;font-weight:600;margin-bottom:4px}.message-text{white-space:pre-wrap;margin:0;user-select:text}',
  '#composer{flex:none;padding-top:8px}textarea{width:100%;resize:vertical;min-height:48px;max-height:30vh}.composer-actions{justify-content:flex-end;margin-top:5px}#hint{margin-right:auto}',
  '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}'
].join("");

function webviewMain(document = globalThis.document, window = globalThis.window, vscode = acquireVsCodeApi()) {
  const byId = id => document.getElementById(id);
  const drafts = new Map();
  const scrollPositions = new Map();
  let tabs = [], selected, renderedKey;
  let renderedMessages = [];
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
      status.textContent = tab.busy ? "Working" : tab.reconnectable ? "Offline" : tab.canSend ? "Ready" : "Idle";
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

  function render() {
    if (!tabs.some(t => t.key === selected)) {
      selected = tabs.at(-1)?.key;
      byId("draft").value = drafts.get(selected) || "";
    }
    const tab = current();
    renderSessions();
    byId("chat-title").textContent = tab?.label || "Conversation";
    byId("status").textContent = tab?.status || "Create a chat to start.";
    const messages = byId("messages");
    const changed = renderedKey !== selected;
    const nearBottom = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 40;
    const previousTop = messages.scrollTop;
    const nextMessages = tab?.messages || [];
    const messagesChanged = changed || nextMessages.length !== renderedMessages.length || nextMessages.some((message, i) => message.role !== renderedMessages[i]?.role || message.text !== renderedMessages[i]?.text);
    if (messagesChanged) {
      messages.replaceChildren(...nextMessages.map(message => {
        const item = document.createElement("article");
        item.className = message.role === "You" ? "message you" : "message";
        const role = document.createElement("div");
        role.className = "message-role";
        role.textContent = message.role;
        const body = document.createElement("p");
        body.className = "message-text";
        body.textContent = message.text;
        item.append(role, body);
        return item;
      }));
      renderedMessages = nextMessages.map(({ role, text }) => ({ role, text }));
      if (changed) messages.scrollTop = scrollPositions.get(selected) ?? messages.scrollHeight;
      else messages.scrollTop = nearBottom ? messages.scrollHeight : previousTop;
    }
    renderedKey = selected;
    byId("composer").hidden = !tab;
    byId("send").disabled = !available || !tab?.canSend;
    byId("stop").disabled = !available || !tab?.cancellable;
    byId("reconnect").hidden = !tab?.reconnectable;
    byId("reconnect").disabled = !available;
    byId("rename").disabled = !available || !tab;
    byId("close").disabled = !available || !tab || tab.busy || tab.starting;
    byId("new").disabled = !available || tabs.length >= 8;
    for (const id of ["scm", "commit", "settings"]) byId(id).disabled = !available;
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
  for (const id of ["stop", "close", "reconnect", "rename"]) byId(id).onclick = () => send(id);
  for (const action of ["scm", "commit", "settings"]) byId(action).onclick = () => vscode.postMessage({ type: "scm", action });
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
    if (event.data?.type !== "state") return;
    const previousKeys = new Set(tabs.map(tab => tab.key));
    tabs = event.data.tabs;
    available = Boolean(event.data.available);
    const added = tabs.filter(tab => !previousKeys.has(tab.key));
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
