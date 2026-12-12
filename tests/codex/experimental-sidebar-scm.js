"use strict";

const assert = require("node:assert/strict");
const { modelSnapshot, relativePath, repositorySnapshot, completedReceipt, eligibleAutomatic } = require("../../extension/codex/experimental-sidebar-scm");

const cwd = "/work";
const repository = { rootUri: { scheme: "file", fsPath: cwd }, state: {
  HEAD: { name: "feature", commit: "a".repeat(40) },
  indexChanges: [], workingTreeChanges: [], untrackedChanges: [], mergeChanges: []
} };
const initial = repositorySnapshot(repository, cwd);
const tab = { cwd, threadId: "thread-a", scmAttempt: { checkout: initial, model: modelSnapshot("GPT-6.2", "high") }, messages: [
  { turnId: "previous", kind: "fileChange", status: "completed", files: [{ path: "unrelated.txt" }] },
  { turnId: "turn-a", kind: "fileChange", status: "completed", files: [{ path: "src/a.js" }] }
] };
const receipt = completedReceipt(tab, "turn-a", "completed");
assert.deepEqual(receipt.paths, ["src/a.js"]);
assert.deepEqual(receipt.model, { name: "GPT-6.2", effort: "high" });
assert.equal(completedReceipt(tab, "turn-a", "interrupted"), null);
assert.equal(relativePath(cwd, "../outside"), null);
assert.equal(modelSnapshot("invalid\nCo-authored-by: Other", "high"), null);
assert.equal(repositorySnapshot(repository, "/other"), null);
assert.equal(eligibleAutomatic(receipt, initial), false);
repository.state.workingTreeChanges = [{ uri: { fsPath: cwd + "/src/a.js" } }];
const current = repositorySnapshot(repository, cwd);
assert.equal(eligibleAutomatic(receipt, current), true);
assert.equal(eligibleAutomatic(receipt, { ...current, branch: "other" }), false);
assert.equal(eligibleAutomatic(receipt, { ...current, head: "b".repeat(40) }), false);
assert.equal(eligibleAutomatic(receipt, { ...current, paths: ["src/a.js", "unrelated.txt"] }), false);
assert.equal(eligibleAutomatic({ ...receipt, consumed: true }, current), false);
assert.equal(eligibleAutomatic({ ...receipt, checkout: current }, current), false);
repository.state.mergeChanges = [{}];
assert.equal(repositorySnapshot(repository, cwd), null);
console.log("Standalone checkout and attribution guards passed");
