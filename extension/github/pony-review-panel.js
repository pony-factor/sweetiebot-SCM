"use strict";

const { randomBytes } = require("node:crypto");

const TERMINAL = new Set(["published", "existing", "incomplete", "preview", "cancelled", "failed", "uncertain"]);
const CANCELLABLE = new Set(["preparing", "screening", "reviewing", "verifying", "synthesizing", "ready", "confirming", "publishing"]);

function panelHtml(nonce) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
body{padding:18px;color:var(--vscode-foreground);font-family:var(--vscode-font-family)}
h1{font-size:1.4em;margin:0 0 8px} p{line-height:1.5} #options{color:var(--vscode-descriptionForeground)}
#status{font-weight:600} #counts{color:var(--vscode-descriptionForeground)}
progress{width:100%;height:6px;accent-color:var(--vscode-progressBar-background)}
#actions{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}
button{font:inherit;padding:7px 14px;border:1px solid var(--vscode-button-border,transparent);background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer}
button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
button:disabled{opacity:.5;cursor:default} [hidden]{display:none!important}
pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55;font:inherit;border-top:1px solid var(--vscode-panel-border);padding-top:12px}
</style></head><body>
<h1 id="title">Codex Pony Review</h1>
<p id="options"></p><p id="status" role="status" aria-live="polite"></p>
<progress id="progress" aria-label="Changed files reviewed"></progress><p id="counts"></p>
<div id="actions"><button id="cancel">Cancel review</button><button id="publish" class="primary" hidden>Publish review</button><button id="close">Close</button></div>
<pre id="report" hidden></pre>
<script nonce="${nonce}">
(() => {
  const api = acquireVsCodeApi();
  const byId = id => document.getElementById(id);
  const cancel = byId('cancel'), publish = byId('publish'), close = byId('close');
  let revision = -1;
  function send(action) { api.postMessage({action, revision}); }
  for (const [button,action] of [[cancel,'cancel'],[publish,'publish'],[close,'close']]) button.addEventListener('click', () => {
    button.disabled = true; send(action);
  });
  window.addEventListener('message', event => {
    const state = event.data;
    if (!state || state.type !== 'reviewState' || state.revision < revision) return;
    revision = state.revision;
    byId('title').textContent = state.title;
    byId('options').textContent = state.options;
    byId('status').textContent = state.message;
    const progress = byId('progress');
    progress.hidden = !state.running;
    if (state.total > 0) { progress.max = state.total; progress.value = state.completed; }
    else progress.removeAttribute('value');
    byId('counts').textContent = (state.total > 0 ? state.completed + ' / ' + state.total + ' changed files · ' : '') + state.turns + ' GPT turns started';
    cancel.hidden = !state.canCancel; cancel.disabled = !state.canCancel;
    publish.hidden = !state.canPublish; publish.disabled = !state.canPublish;
    close.disabled = false;
    byId('report').textContent = state.report || '';
    byId('report').hidden = !state.report;
  });
  api.postMessage({action:'ready'});
})();
</script></body></html>`;
}

// No review text is embedded in the HTML, persisted in webview state, or
// interpreted as Markdown/HTML. The host is the sole authority for actions.
function createReviewPanel(vscode, target, controller, options) {
  const panel = vscode.window.createWebviewPanel("sweetiebot.ponyReview", "Codex Pony — #" + target.number,
    vscode.ViewColumn.Beside, { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: false });
  const nonce = randomBytes(24).toString("base64");
  let state = { title: target.repository + " #" + target.number, options, phase: "preparing",
    message: "Preparing review…", completed: 0, total: 0, turns: 0, report: "", revision: 0 };
  let disposed = false, waiter;
  function send() {
    if (disposed) return;
    const canCancel = CANCELLABLE.has(state.phase);
    const canPublish = state.phase === "ready" && Boolean(waiter);
    void Promise.resolve(panel.webview.postMessage({ ...state, type: "reviewState", canCancel, canPublish,
      running: canCancel && !["ready", "confirming"].includes(state.phase) || state.phase === "sending" })).catch(() => {});
  }
  function update(patch) {
    if (disposed || TERMINAL.has(state.phase)) return;
    state = { ...state, ...patch, revision: state.revision + 1 };
    send();
  }
  function finishWait(value) {
    const resolve = waiter; waiter = undefined; resolve?.(value);
  }
  function abort() {
    finishWait(false);
    if (!disposed && !TERMINAL.has(state.phase) && state.phase !== "sending") {
      update({ phase: "cancelled", message: "Review cancelled. No further source will be shared or review submitted." });
    }
  }
  controller.signal.addEventListener("abort", abort);
  const messages = panel.webview.onDidReceiveMessage(message => {
    if (disposed || !message || typeof message.action !== "string") return;
    if (message.action === "ready") { send(); return; }
    // Cancel and close apply to this exact panel even when a progress update
    // raced the click. A publish request must match the current preview.
    if (message.action === "close") { panel.dispose(); return; }
    if (message.action === "cancel" && CANCELLABLE.has(state.phase)) {
      controller.abort(); return;
    }
    if (message.revision !== state.revision) { send(); return; }
    if (message.action === "publish" && state.phase === "ready" && waiter && !controller.signal.aborted) {
      const resolve = waiter;
      waiter = undefined;
      update({ phase: "confirming", message: "Confirm publication in VS Code." });
      resolve(true);
    }
  });
  const visibility = panel.onDidChangeViewState(() => { if (panel.visible) send(); });
  const lifetime = panel.onDidDispose(() => {
    disposed = true;
    controller.signal.removeEventListener("abort", abort);
    finishWait(false);
    if (!TERMINAL.has(state.phase) && state.phase !== "sending") controller.abort();
    messages.dispose(); visibility.dispose(); lifetime.dispose();
  });
  panel.webview.html = panelHtml(nonce);
  function waitForPublish(report, message = "Review complete. Inspect the findings before publishing.") {
    if (disposed || controller.signal.aborted) return Promise.resolve(false);
    if (waiter) throw Error("Review publication already awaiting a decision.");
    return new Promise(resolve => {
      waiter = resolve;
      update({ phase: "ready", report, message });
    });
  }
  return { panel, update, waitForPublish, get phase() { return state.phase; }, get disposed() { return disposed; } };
}

module.exports = { panelHtml, createReviewPanel };
