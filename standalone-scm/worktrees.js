"use strict";
const path = require("node:path");

const companionId = "pony-factor.sweetiebot-scm";

// Preserve NUL-delimited paths, including whitespace. Never infer a branch
// from the checkout directory name or offer stale/detached entries to open.
function parseWorktrees(raw) {
  return String(raw).split("\0\0").filter(Boolean).map(block => {
    const lines = block.split("\0");
    const directory = lines.find(line => line.startsWith("worktree "))?.slice(9);
    const branch = lines.find(line => line.startsWith("branch refs/heads/"))?.slice(18);
    const head = lines.find(line => line.startsWith("HEAD "))?.slice(5);
    const flag = name => lines.some(line => line === name || line.startsWith(name + " "));
    return { directory, branch, head, locked: flag("locked"), prunable: flag("prunable"),
      bare: flag("bare"), detached: flag("detached") };
  }).filter(item => item.directory && path.isAbsolute(item.directory));
}
function available(vscode) {
  return !!vscode.extensions.getExtension(companionId);
}
async function managedAction(vscode, git, root, action, branch) {
  if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace first.");
  const companion = vscode.extensions.getExtension(companionId);
  if (!companion) throw new Error("Enable the existing Sweetiebot extension to use managed worktrees.");
  // One owner/queue implementation during coexistence. Never independently
  // acquire a duplicate window lease or fall back to an unsafe worktree add.
  await companion.activate();
  const commands = await vscode.commands.getCommands(true);
  const command = {
    open: "sweetiebot.checkoutBranchStrip", existing: "sweetiebot.checkoutBranchStrip",
    new: "sweetiebot.createBranch", home: "sweetiebot.returnHome"
  }[action];
  if (!command || !commands.includes(command)) throw new Error("The existing Sweetiebot worktree service is unavailable.");
  const current = await git.status(root);
  if (action === "new" && (current.detached || current.files.some(file => file.conflict)))
    throw new Error("Choose a named branch and resolve conflicts before creating a worktree.");
  let options = {};
  if (action === "open" || action === "existing") {
    await git.checkBranch(root, branch);
    if (!(await git.branches(root)).includes(branch)) throw new Error("Branch is no longer available.");
    if (action === "existing") {
      const match = (await git.worktrees(root)).find(item => item.branch === branch && !item.prunable && !item.bare);
      if (!match) throw new Error("Worktree is no longer registered. Refresh before opening.");
    }
    options = { branch, ...(action === "existing" ? { existingOnly: true } : {}) };
  }
  const remotes = await git.remotes(root);
  if (remotes.includes("origin")) options.remote = "origin";
  else if (remotes.length === 1) options.remote = remotes[0];
  else if (remotes.length > 1) {
    const remote = await vscode.window.showQuickPick(remotes, { placeHolder: "Choose Git remote" });
    if (!remote) return false;
    options.remote = remote;
  }
  const result = await vscode.commands.executeCommand(command, vscode.Uri.file(root), options);
  if (action === "existing" && !result) throw new Error("The worktree changed before it could be opened.");
  return result;
}
module.exports = { parseWorktrees, available, managedAction };
