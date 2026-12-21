"use strict";

const vscode = require("vscode");
const { randomBytes } = require("node:crypto");
const { createGit } = require("./git");
const pullRequests = require("./pull-requests");
const worktrees = require("./worktrees");
const { registerHistory } = require("./history-panel");

function activate(context, options = {}) {
  const git = createGit();
  const assetUri = options.assetUri || context.extensionUri;
  const scmEnabled = options.scmEnabled || (() => true);
  const historyEnabled = options.historyEnabled || (() => true);
  const openHistory = registerHistory(vscode, context, git, {
    assetUri, enabled: historyEnabled, command: options.historyCommand, scheme: options.historyScheme
  });
  const prApi = () => options.companionRoot ? pullRequests.services(options.companionRoot) : undefined;
  const grouping = root => !!options.companionRoot &&
    vscode.workspace.getConfiguration('sweetiebot', vscode.Uri.file(root)).get('stagingGroups', false) === true;
  const stageModel = (root, request) =>
    vscode.commands.executeCommand("sweetiebot.stagingGroupsModel", vscode.Uri.file(root), request);
  const provider = {
    resolveWebviewView(view) {
      const webview = view.webview;
      const nonce = randomBytes(24).toString("base64");
      const script = webview.asWebviewUri(vscode.Uri.joinPath(assetUri, "view.js"));
      const stylesheet = webview.asWebviewUri(vscode.Uri.joinPath(assetUri, "view.css"));
      webview.options = { enableScripts: true, localResourceRoots: [assetUri] };
      webview.html = '<!doctype html><html><head><meta charset="utf-8">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-' + nonce +
        '\'; style-src ' + webview.cspSource + ';">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<link rel="stylesheet" href="' + stylesheet + '"></head><body>' +
        '<label for="repo" class="sr-only">Repository</label><select id="repo"></select>' +
        '<div class="branchbar"><button id="branch" class="branch-trigger" aria-expanded="false" title="Choose branch"></button>' +
        '<button id="home" class="icon" title="Return home" aria-label="Return home">⌂</button>' +
        '<button id="managedNew" class="icon" title="New pony branch" aria-label="New pony branch">＋</button>' +
        '<button id="sync" class="icon" title="Sync (fast-forward only)" aria-label="Sync branch">↻</button>' +
        '<button id="publish" class="icon" title="Publish branch" aria-label="Publish branch">↑</button>' +
        '<button id="history" class="icon" title="Open history graph" aria-label="Open history graph">⑂</button></div>' +
        '<div id="branchPicker" hidden><input id="filter" type="search" placeholder="Filter branches" aria-label="Filter branches">' +
        '<ul id="branches" class="branch-list"></ul>' +
        '<button id="newBranch" class="secondary">New local branch (in place)</button></div>' +
        '<details id="worktreeSection" open><summary>Worktrees <span id="worktreeCount"></span></summary>' +
        '<ul id="worktrees" class="branch-list"></ul><p id="worktreeHint" class="hint"></p></details>' +
        '<textarea id="message" rows="3" placeholder="Commit message" aria-label="Commit message"></textarea>' +
        '<div class="actions commit-actions"><button id="commit">Commit</button><button id="both">Commit &amp; Push</button></div>' +
        '<div class="actions scm-toolbar" role="group" aria-label="Source control actions"><button id="suggest">Generate AI message</button>' +
        '<button id="push">Push</button><button id="refresh">Refresh</button></div>' +
        '<h3>Pull Requests</h3><div class="actions"><button id="findPr">Find PR</button>' +
        '<button id="createPr">Create PR</button></div><p id="prStatus" role="status"></p>' +
        '<p id="notice" role="status" aria-live="polite"></p>' +
         '<section id="plainStaged"><h3>Staged Changes</h3><ul id="staged"></ul></section>' +
        '<section id="stageGroups" hidden aria-label="Staging groups"></section>' +
        '<h3>Changes</h3><ul id="changed"></ul>' +
        '<h3>Conflicts</h3><ul id="conflicts"></ul>' +
        '<script nonce="' + nonce + '" src="' + script + '"></script></body></html>';
      let disposed = false, ready = false, busy = false, selected, roots = [];
      let revision = 0;
      const send = message => { if (!disposed) void webview.postMessage(message); };
      const fail = error => send({ type: "notice", text: error.message || "Git operation failed.", error: true });
      async function refresh() {
        const ticket = ++revision;
        if (!scmEnabled()) throw new Error("Enable Standalone Source Control in Magic Settings in a trusted local window.");
        if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before using Sweetiebot SCM.");
        const folders = (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === "file");
        const found = [...new Set((await Promise.all(folders.map(folder => git.rootAt(folder.uri.fsPath)))).filter(Boolean))];
        if (disposed || ticket !== revision) return;
        roots = found;
        if (!roots.includes(selected)) selected = roots[0];
        const state = selected ? { ...await git.status(selected), branches: await git.branches(selected),
          worktrees: await git.worktrees(selected), managed: worktrees.available(vscode) } :
          { branch: "", files: [], branches: [], worktrees: [], managed: false, detached: true };
        const grouped = selected ? grouping(selected) : false;
        let stages;
        let stageError;
        if (grouped) {
          try { stages = await stageModel(selected); }
          catch { stageError = "Staging groups are unavailable on this branch. Refresh in a local Git worktree with a committed branch."; }
        }
        if (!disposed && ticket === revision) send({ type: "state", roots, root: selected, ...state,
          grouped, stages, stageError });
      }
      async function handle(message) {
        if (disposed || !message || typeof message !== "object" || !scmEnabled()) return;
        if (message.type === "ready") { ready = true; send({ type: "historyEnabled", value: historyEnabled() }); }
        if (busy) return;
        busy = true;
        send({ type: "busy", value: true });
        try {
          if (message.type === "ready" || message.type === "refresh") await refresh();
          else if (message.type === "select" && roots.includes(message.root)) {
            selected = message.root;
            await refresh();
          } else {
            if (!vscode.workspace.isTrusted || !selected || message.root !== selected || !roots.includes(selected)) {
              throw new Error("Select a trusted repository and refresh before acting.");
            }
            // A workspace folder may have been removed since the last render.
            const current = await Promise.all((vscode.workspace.workspaceFolders || [])
              .filter(folder => folder.uri.scheme === "file").map(folder => git.rootAt(folder.uri.fsPath)));
            if (!scmEnabled() || !current.includes(selected)) throw new Error("Standalone SCM is disabled or the repository is no longer in this workspace.");
            const root = selected;
            if (message.type === "history") {
              await openHistory(root);
              return;
            }
            if (message.type === "stage" || message.type === "unstage") {
              await git.change(root, message.type, message.file);
            } else if (["stageMove", "stageCommit", "stageDiff"].includes(message.type)) {
              if (!grouping(root)) throw new Error("Enable Three staging groups before using a staging group.");
              const type = message.type === "stageMove" ? "move" : message.type === "stageDiff" ? "diff" : "commit";
              const result = await stageModel(root, { type, token: message.token, key: message.key,
                direction: message.direction, number: message.number, message: message.message });
              if (type === "commit") {
                if (result?.cancelled) return;
                if (result?.queued !== true) throw new Error("The staging group was not queued.");
                send({ type: "notice", text: "Staging group queued for local commit." });
                return;
              }
            } else if (message.type === "commit" || message.type === "both") {
              if (grouping(root)) throw new Error("Commit a specific staging group instead of the whole index.");
              const branch = (await git.status(root)).branch;
              await git.commit(root, message.message);
              send({ type: "committed", root, branch });
              if (message.type === "both") {
                try { await git.push(root); }
                catch (error) { throw new Error("Commit succeeded; push failed: " + error.message); }
              }
            } else if (message.type === "push") await git.push(root);
            else if (message.type === "switch") {
              if (worktrees.available(vscode)) await worktrees.managedAction(vscode, git, root, "open", message.branch);
              else {
                if ((await git.worktrees(root)).some(item => item.branch === message.branch))
                  throw new Error("Enable Sweetiebot to open an existing linked worktree.");
                await git.switchBranch(root, message.branch);
              }
            } else if (message.type === "openWorktree") {
              await worktrees.managedAction(vscode, git, root, "existing", message.branch);
            } else if (message.type === "home" || message.type === "managedNew") {
              await worktrees.managedAction(vscode, git, root, message.type === "home" ? "home" : "new");
            }
            else if (message.type === "newBranch") {
              const name = await vscode.window.showInputBox({ prompt: "New local branch from current HEAD", ignoreFocusOut: true });
              if (!name) return;
              await git.switchBranch(root, name, true);
            } else if (message.type === "sync") await git.sync(root);
            else if (message.type === "suggest") {
              if (typeof message.message === "string" && message.message.trim() &&
                  await vscode.window.showWarningMessage("Replace the current draft with an AI-generated message?",
                    { modal: true }, "Replace draft") !== "Replace draft") return;
              const branch = (await git.status(root)).branch;
              const draft = await git.suggest(root);
              send({ type: "suggested", root, branch, draft });
            } else if (["publish", "findPr", "createPr"].includes(message.type)) {
              const remotes = await git.remotes(root);
              if (!remotes.length) throw new Error("Add a Git remote first.");
              const remote = remotes.length === 1 ? remotes[0] :
                await vscode.window.showQuickPick(remotes, { placeHolder: "Choose Git remote" });
              if (!remote) return;
              if (message.type === "publish") {
                const branch = await git.currentBranch(root);
                if (await vscode.window.showWarningMessage("Publish " + branch + " to " + remote + " and set upstream?",
                    { modal: true }, "Publish") !== "Publish") return;
                if (await git.currentBranch(root) !== branch) throw new Error("Branch changed; retry publication.");
                await git.publish(root, remote);
              } else {
                let result;
                if (message.type === "findPr") result = await pullRequests.find(vscode, git, root, remote, prApi());
                else {
                  const base = await vscode.window.showInputBox({ prompt: "Target base branch (for example main)" });
                  if (!base) return;
                  result = await pullRequests.create(vscode, git, root, remote, base, prApi());
                }
                send({ type: "prStatus", root, text: result?.url ? "PR available: " + result.url :
                  message.type === "findPr" ? "No open PR found." : result?.reason || "No PR created." });
                if (result?.url) {
                  const url = vscode.Uri.parse(result.url);
                  if (url.scheme !== "https" || url.authority.toLowerCase() !== "github.com" ||
                      !/^\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url.path))
                    throw new Error("Unexpected PR URL.");
                  await vscode.env.openExternal(url);
                }
              }
            } else return;
            send({ type: "notice", text: "Done." });
          }
        } catch (error) { fail(error); }
        finally {
          if (message.type !== "ready" && message.type !== "refresh" && message.type !== "select") {
            try { await refresh(); } catch (error) { fail(error); }
          }
          busy = false;
          send({ type: "busy", value: false });
        }
      }
      const listener = webview.onDidReceiveMessage(message => { void handle(message); });
      // Refresh on focus and workspace changes, plus a bounded visible-only poll
      // to pick up changes from terminals and other Git clients.
      const update = () => {
        if (scmEnabled() && ready && view.visible && !busy) void handle({ type: "refresh" });
      };
      const folderListener = vscode.workspace.onDidChangeWorkspaceFolders(update);
      const settingsListener = vscode.workspace.onDidChangeConfiguration(() => {
        send({ type: "historyEnabled", value: historyEnabled() });
        update();
      });
      const visibilityListener = view.onDidChangeVisibility(update);
      const timer = setInterval(update, 4000);
      view.onDidDispose(() => {
        disposed = true;
        clearInterval(timer);
        listener.dispose();
        folderListener.dispose();
        settingsListener.dispose();
        visibilityListener.dispose();
      });
    }
  };
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(options.viewId || "sweetiebotStandalone.changes", provider));
}
module.exports = { activate };
