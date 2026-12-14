"use strict";

// Restricted-mode inventory only. Never execute workspace code, invoke Git,
// load project configuration, follow links, or send workspace data anywhere.
const COMMAND = "sweetiebot.scanWorkspaceSafety";
const SCAN = "Run Workspace Safety Scan";
const MAX_ENTRIES = 10000;
const MAX_DIRECTORIES = 500;
const MAX_DEPTH = 12;
const MAX_FINDINGS = 200;
const EXCLUDED = new Set([".git", "node_modules", ".venv", "vendor"]);
const CONFIG = /^(?:package\.json|.*\.code-workspace|\.gitmodules|\.gitattributes|\.gitconfig|\.envrc|\.npmrc|\.yarnrc(?:\.yml)?|\.pnp\.cjs|makefile|dockerfile(?:\..*)?|compose.*\.ya?ml|pyproject\.toml|setup\.py|cargo\.toml|build\.rs|gradlew|gradle\.properties|settings\.gradle(?:\.kts)?|pom\.xml)$/i;
const EXECUTABLE = /\.(?:sh|bash|zsh|fish|ps1|bat|cmd|exe|dll|so|dylib|app|jar|msi|command|desktop|lnk|scpt|vbs|wsf)$/i;
const clean = value => String(value).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "?").slice(0, 500);

async function inventory(vscode, folders, token) {
  const result = { entries: 0, directories: 0, findings: [], findingCount: 0, gaps: 0, cancelled: false };
  const { FileType } = vscode;
  function finding(label, relative, reason) {
    result.findingCount++;
    if (result.findings.length < MAX_FINDINGS) {
      result.findings.push(clean(label) + "/" + clean(relative) + " — " + reason);
    }
  }
  const queue = [];
  for (const folder of folders) {
    if (folder.uri.scheme !== "file") { result.gaps++; continue; }
    queue.push({ uri: folder.uri, label: folder.name, relative: "", depth: 0 });
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    if (token.isCancellationRequested) { result.cancelled = true; break; }
    if (result.directories >= MAX_DIRECTORIES || result.entries >= MAX_ENTRIES) {
      result.gaps++; break;
    }
    const current = queue[cursor];
    result.directories++;
    let entries;
    try { entries = await vscode.workspace.fs.readDirectory(current.uri); }
    catch { result.gaps++; continue; }
    for (const [name, type] of entries) {
      if (token.isCancellationRequested) { result.cancelled = true; break; }
      if (result.entries >= MAX_ENTRIES) { result.gaps++; break; }
      result.entries++;
      if (!name || name === "." || name === ".." || /[\\/\x00]/.test(name)) {
        result.gaps++; continue;
      }
      const relative = current.relative ? current.relative + "/" + name : name;
      if (type & FileType.SymbolicLink) {
        finding(current.label, relative, "symbolic link (not followed)");
        result.gaps++;
        continue;
      }
      if (type === FileType.Directory) {
        if (EXCLUDED.has(name.toLowerCase()) || current.depth >= MAX_DEPTH ||
            queue.length >= MAX_DIRECTORIES) { result.gaps++; continue; }
        queue.push({ uri: vscode.Uri.joinPath(current.uri, name), label: current.label,
          relative, depth: current.depth + 1 });
      } else if (type === FileType.File) {
        if (CONFIG.test(name) || EXECUTABLE.test(name) ||
            /^(?:\.vscode|\.devcontainer|\.github\/workflows|\.husky)\//i.test(relative)) {
          finding(current.label, relative, "configuration or executable entry point; review before trusting");
        }
      } else { result.gaps++; }
    }
    if (result.cancelled) break;
  }
  return result;
}

function registerWorkspaceSafetyScan(vscode, context) {
  let running = false;
  let output;
  context.subscriptions.push(vscode.commands.registerCommand(COMMAND, async () => {
    if (running) return;
    const folders = vscode.workspace.workspaceFolders || [];
    if (vscode.env.remoteName || !folders.some(folder => folder.uri.scheme === "file")) {
      await vscode.window.showWarningMessage("Workspace safety scanning is available for local folders only.");
      return;
    }
    running = true;
    try {
      const result = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Sweetiebot: Workspace safety scan",
        cancellable: true
      }, (_progress, token) => inventory(vscode, folders, token));
      if (!output) {
        output = vscode.window.createOutputChannel("Sweetiebot Workspace Safety");
        context.subscriptions.push(output);
      }
      output.clear();
      output.appendLine("Read-only workspace safety inventory — not a malware or content scan.");
      output.appendLine("Entries inspected: " + result.entries + "; directories: " + result.directories);
      output.appendLine("Review candidates: " + result.findingCount + "; coverage gaps: " + result.gaps);
      if (result.cancelled) output.appendLine("Cancelled: results are partial.");
      for (const line of result.findings) output.appendLine(line);
      if (result.findingCount > result.findings.length) output.appendLine("Additional candidates omitted from this bounded report.");
      output.appendLine("File contents and history were not inspected. No result establishes that a workspace is safe.");
      output.appendLine("Workspace trust has not been changed.");
      output.show(true);
    } catch {
      await vscode.window.showWarningMessage("Workspace safety scan could not finish. Workspace trust has not been changed.");
    } finally { running = false; }
  }));
}

async function promptForWorkspaceSafetyScan(vscode) {
  if (vscode.workspace.isTrusted || vscode.env.remoteName ||
      !(vscode.workspace.workspaceFolders || []).some(folder => folder.uri.scheme === "file")) return;
  const choice = await vscode.window.showWarningMessage(
    "This workspace is untrusted. Run a read-only workspace safety scan before deciding whether to trust it?",
    SCAN, "Not Now");
  if (choice === SCAN && !vscode.workspace.isTrusted) await vscode.commands.executeCommand(COMMAND);
}

module.exports = { COMMAND, inventory, registerWorkspaceSafetyScan, promptForWorkspaceSafetyScan };
