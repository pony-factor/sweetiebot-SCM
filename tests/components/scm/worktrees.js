"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseWorktrees, managedAction } = require("../../../components/scm/worktrees");
test("worktree registry preserves paths and distinguishes locked and stale entries", () => {
  const trees = parseWorktrees("worktree /repo with spaces\0HEAD abc\0branch refs/heads/main\0\0worktree /tmp/topic\nname\0HEAD def\0branch refs/heads/topic\0locked reason\0\0worktree /tmp/old\0prunable reason\0detached\0\0");
  assert.equal(trees[0].directory, "/repo with spaces");
  assert.equal(trees[0].branch, "main");
  assert.equal(trees[1].directory, "/tmp/topic\nname");
  assert.equal(trees[1].locked, true);
  assert.equal(trees[2].prunable, true);
  assert.equal(trees[2].detached, true);
});
function fixture() {
  const calls = [];
  const vscode = { workspace: { isTrusted: true }, extensions: { getExtension: () => ({ activate: async () => {} }) },
    commands: { getCommands: async () => ["sweetiebot.checkoutBranchStrip", "sweetiebot.createBranch", "sweetiebot.returnHome"],
      executeCommand: async (...args) => { calls.push(args); return true; } },
    Uri: { file: path => ({ fsPath: path }) } };
  const git = { status: async () => ({ detached: false, files: [{ changed: true }] }),
    checkBranch: async () => {}, branches: async () => ["main", "topic"],
    worktrees: async () => [{ branch: "topic", directory: "/worktree" }], remotes: async () => ["origin"] };
  return { vscode, git, calls };
}
test("managed actions use existing commands without changing source checkout", async () => {
  const { vscode, git, calls } = fixture();
  await managedAction(vscode, git, "/repo", "existing", "topic");
  await managedAction(vscode, git, "/repo", "new");
  await managedAction(vscode, git, "/repo", "home");
  assert.deepEqual(calls, [
    ["sweetiebot.checkoutBranchStrip", { fsPath: "/repo" }, { branch: "topic", existingOnly: true, remote: "origin" }],
    ["sweetiebot.createBranch", { fsPath: "/repo" }, { remote: "origin" }],
    ["sweetiebot.returnHome", { fsPath: "/repo" }, { remote: "origin" }]
  ]);
});
test("missing companion and stale worktree fail without fallback", async () => {
  const { vscode, git, calls } = fixture();
  git.worktrees = async () => [{ branch: "topic", prunable: true }];
  await assert.rejects(managedAction(vscode, git, "/repo", "existing", "topic"), /no longer registered/);
  vscode.extensions.getExtension = () => undefined;
  await assert.rejects(managedAction(vscode, git, "/repo", "new"), /Enable the existing/);
  assert.equal(calls.length, 0);
});
