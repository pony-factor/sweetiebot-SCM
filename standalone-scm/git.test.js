"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGit, parseStatus, environment, literal } = require("./git");
test("porcelain preserves paths and separates index, worktree, and conflicts", () => {
  const [mixed, untracked, conflict, removed] = parseStatus("MM a b\nc\0?? --file\0UU conflict\0D  removed\0");
  assert.equal(mixed.file, "a b\nc");
  assert.ok(mixed.staged && mixed.changed);
  assert.ok(untracked.changed && !untracked.staged);
  assert.ok(conflict.conflict && !conflict.changed && !conflict.staged);
  assert.ok(removed.staged && !removed.changed);
});
test("literal pathspecs and clean Git environment", () => {
  assert.equal(literal("a*[b]"), ":(literal)a*[b]");
  assert.throws(() => literal("../other"));
  assert.deepEqual(environment({ GIT_DIR: "elsewhere", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "x", PATH: "/bin" }),
    { PATH: "/bin", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" });
});
test("writes use the wrapper, and no implicit staging or force push occurs", async () => {
  const calls = [];
  const git = createGit({ wrapper: "/wrapper", checkWrapper: async () => {},
    run: async (exe, args) => {
      calls.push([exe, ...args]);
      return { stdout: args[0] === "status" ? "MM a*b\0" : "main\n" };
    } });
  await git.change("/repo", "stage", "a*b");
  await git.change("/repo", "unstage", "a*b");
  await git.commit("/repo", "message");
  await git.push("/repo");
  assert.deepEqual(calls.filter(call => call[0] === "/wrapper"), [
    ["/wrapper", "add", "--", ":(literal)a*b"],
    ["/wrapper", "restore", "--staged", "--", ":(literal)a*b"],
    ["/wrapper", "commit", "-m", "message"],
    ["/wrapper", "push"]
  ]);
  await assert.rejects(git.change("/repo", "stage", "other"), /status changed/);
});
test("missing wrapper fails closed", async () => {
  const git = createGit({ wrapper: "/missing", checkWrapper: async () => { throw Error("missing"); },
    run: async (_, args) => ({ stdout: args[0] === "status" ? "M  a\0" : "main\n" }) });
  await assert.rejects(git.commit("/repo", "message"), /wrapper is unavailable/);
});
