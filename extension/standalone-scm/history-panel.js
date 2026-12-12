"use strict";

const { randomBytes } = require("node:crypto");
const path = require("node:path");
const { createHistory, PAGE, MAX } = require("./history");

function registerHistory(vscode, context, git, options = {}) {
  const assetUri = options.assetUri || context.extensionUri;
  const enabled = options.enabled || (() => true);
  const history = createHistory();
  const panels = new Map();
  const documents = new Map();
  const scheme = options.scheme || "sweetiebot-history";
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent(uri) {
      if (!enabled() || !vscode.workspace.isTrusted || !documents.has(uri.toString())) throw new Error("History preview expired.");
      return documents.get(uri.toString());
    }
  }));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
    if (document.uri.scheme === scheme) documents.delete(document.uri.toString());
  }));
  async function roots() {
    if (!enabled()) throw new Error("Enable Standalone History Graph in Magic Settings in a trusted local window.");
    if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before opening history.");
    const folders = (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === "file");
    return [...new Set((await Promise.all(folders.map(folder => git.rootAt(folder.uri.fsPath)))).filter(Boolean))];
  }
  async function open(hint) {
    const choices = await roots();
    let root = typeof hint === "string" && choices.includes(hint) ? hint : undefined;
    if (!root) root = choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices, { placeHolder: "Choose repository for history graph" });
    if (!root || !enabled()) return;
    if (panels.has(root)) { panels.get(root).reveal(); return; }
    const panel = vscode.window.createWebviewPanel("sweetiebotStandalone.history",
      "History: " + path.basename(root), vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [assetUri] });
    panels.set(root, panel);
    const webview = panel.webview;
    const nonce = randomBytes(24).toString("base64");
    const uri = name => webview.asWebviewUri(vscode.Uri.joinPath(assetUri, name));
    webview.html = '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-' + nonce +
      '\'; style-src ' + webview.cspSource + ';">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<link rel="stylesheet" href="' + uri("history.css") + '"></head><body>' +
      '<header><h2>Commit history</h2><span id="repo"></span></header>' +
      '<div class="toolbar"><label for="scope">Show</label><select id="scope"><option value="all">All refs (local cache)</option>' +
      '<option value="current">Current branch</option></select><button id="refresh">Refresh</button><button id="detach" title="Move graph to a separate VS Code window">Open in New Window</button>' +
      '<input id="search" type="search" placeholder="Find commit, author, or ref" aria-label="Find in loaded commits">' +
      '<button id="prev" title="Previous match">↑</button><button id="next" title="Next match">↓</button><span id="matches"></span></div>' +
      '<p id="status" role="status" aria-live="polite"></p>' +
      '<main><section id="graphPane" aria-label="Commit graph"><div id="graph"></div><button id="more">Load more</button></section>' +
      '<section id="detailPane" aria-label="Commit details"><h3 id="detailTitle">Select a commit</h3>' +
      '<div class="detail-actions"><button id="copy" disabled>Copy SHA</button><button id="copySubject" disabled>Copy subject</button>' +
      '<button id="audit" title="Run existing Sweetiebot repository privacy audit">Privacy audit</button></div>' +
      '<label for="parent">Compare against</label><select id="parent" disabled></select>' +
      '<h4>Changed files</h4><div id="files" aria-label="Changed files"></div>' +
      '<p id="detailStatus" role="status"></p><pre id="detail"></pre></section></main>' +
      '<script nonce="' + nonce + '" src="' + uri("history-view.js") + '"></script></body></html>';
    let disposed = false, revision = 0, detailRevision = 0, count = PAGE, scope = "all";
    let visible = new Map(), loading = false;
    let selectedSha, selectedParent, selectedFiles = new Set();
    const send = message => { if (!disposed) void webview.postMessage(message); };
    async function requireRoot() {
      if (!(await roots()).includes(root)) throw new Error("Repository is no longer in this workspace. Reopen history.");
    }
    async function refresh(reset = false) {
      const ticket = ++revision;
      ++detailRevision;
      visible = new Map();
      selectedSha = undefined;
      selectedFiles = new Set();
      loading = true;
      if (reset) count = PAGE;
      send({ type: "loading", value: true });
      try {
        await requireRoot();
        const data = await history.list(root, count, scope);
        if (disposed || ticket !== revision) return;
        visible = new Map(data.rows.map(row => [row.sha, row]));
        send({ type: "history", root, ...data });
      } catch (error) {
        if (ticket === revision) send({ type: "error", text: error.message });
      } finally {
        if (ticket === revision) { loading = false; send({ type: "loading", value: false }); }
      }
    }
    const listener = webview.onDidReceiveMessage(async message => {
      if (disposed || !enabled() || !message || typeof message !== "object") return;
      if (["ready", "refresh"].includes(message.type)) return refresh();
      if (message.type === "scope" && ["all", "current"].includes(message.scope)) {
        scope = message.scope;
        return refresh(true);
      }
      if (message.type === "more" && !loading && count < MAX) {
        count = Math.min(MAX, count + PAGE);
        return refresh();
      }
      if (message.type === "detach") {
        try {
          await requireRoot();
          if (!panel.active) throw new Error("Focus the History tab before moving it.");
          if (!(await vscode.commands.getCommands(true)).includes("workbench.action.moveEditorToNewWindow"))
            throw new Error("Use the editor tab context menu to move the graph to another window.");
          if (!panel.active) return;
          await vscode.commands.executeCommand("workbench.action.moveEditorToNewWindow");
        } catch (error) { await vscode.window.showWarningMessage(error.message); }
        return;
      }
      if (message.type === "audit") {
        try {
          await requireRoot();
          const companion = vscode.extensions.getExtension("pony-factor.sweetiebot-scm");
          if (!companion) throw new Error("Enable the existing Sweetiebot extension to use its privacy audit.");
          await companion.activate();
          if (!(await vscode.commands.getCommands(true)).includes("sweetiebot.auditRepositoryPrivacy"))
            throw new Error("Repository privacy audit is unavailable in this companion version.");
          await vscode.commands.executeCommand("sweetiebot.auditRepositoryPrivacy", vscode.Uri.file(root));
        } catch (error) { await vscode.window.showWarningMessage(error.message); }
        return;
      }
      if (!["select", "copy", "copySubject", "parent", "diff"].includes(message.type) || loading || !visible.has(message.sha)) return;
      const row = visible.get(message.sha);
      if (message.type === "copy" || message.type === "copySubject") {
        try { await requireRoot(); if (visible.has(message.sha)) await vscode.env.clipboard.writeText(
          message.type === "copy" ? message.sha : row.subject); }
        catch (error) { await vscode.window.showWarningMessage(error.message); }
        return;
      }
      if (message.type === "diff") {
        if (selectedSha !== row.sha || selectedParent !== message.parent || !selectedFiles.has(message.file)) return;
        const ticket = detailRevision;
        const parent = selectedParent;
        try {
          await requireRoot();
          const result = await history.fileDiff(root, row.sha, parent, message.file);
          if (disposed || ticket !== detailRevision) return;
          // Content provider documents are immutable; no temporary working-tree writes.
          if (documents.size >= 80) throw new Error("Close existing history diff tabs before opening more.");
          const id = randomBytes(16).toString("hex");
          const filename = path.basename(message.file);
          const uri = side => vscode.Uri.from({ scheme, path: "/" + id + "/" + side + "/" + filename });
          const left = uri("before"), right = uri("after");
          documents.set(left.toString(), result.before);
          documents.set(right.toString(), result.after);
          try { await vscode.commands.executeCommand("vscode.diff", left, right,
            filename + " (" + (parent ? parent.slice(0, 8) : "empty") + " → " + row.sha.slice(0, 8) + ")"); }
          catch (error) { documents.delete(left.toString()); documents.delete(right.toString()); throw error; }
        } catch (error) { await vscode.window.showWarningMessage(error.message); }
        return;
      }
      if (message.type === "parent" && selectedSha !== row.sha) return;
      const parent = message.type === "select" ? row.parents[0] || null : message.parent;
      if (row.parents.length ? !row.parents.includes(parent) : parent !== null) return;
      selectedSha = row.sha;
      selectedParent = parent;
      selectedFiles = new Set();
      const ticket = ++detailRevision;
      try {
        await requireRoot();
        const files = await history.changedFiles(root, row.sha, parent);
        if (disposed || ticket !== detailRevision) return;
        selectedFiles = new Set(files.map(file => file.file));
        send({ type: "files", sha: row.sha, parent, files });
        const result = await history.details(root, row.sha);
        if (!disposed && ticket === detailRevision && visible.has(row.sha))
          send({ type: "detail", sha: row.sha, ...result });
      } catch (error) {
        if (ticket === detailRevision) send({ type: "detailError", sha: row.sha, text: error.message });
      }
    });
    panel.onDidDispose(() => { disposed = true; ++revision; ++detailRevision; listener.dispose(); panels.delete(root); });
  }
  context.subscriptions.push(vscode.commands.registerCommand(options.command || "sweetiebotStandalone.openHistory", hint =>
    open(hint).catch(error => vscode.window.showErrorMessage("Sweetiebot History: " + error.message))));
  const closeAll = () => { for (const panel of panels.values()) panel.dispose(); panels.clear(); documents.clear(); };
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(() => { if (!enabled()) closeAll(); }));
  context.subscriptions.push({ dispose: closeAll });
  return open;
}
module.exports = { registerHistory };
