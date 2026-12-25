"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGit, parseStatus, environment, literal } = require("../../../components/scm/git");
const python = process.env.SWEETIEBOT_PYTHON || (process.platform === "win32" ? "python" : "python3");
function wrapperCalls(calls) {
  return calls.map(call => {
    if (process.platform !== "win32" || call[0] !== python) return call;
    assert.deepEqual(call.slice(1, 3), ["-X", "utf8"]);
    return call.slice(3);
  }).filter(call => call[0] === "/wrapper");
}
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
  assert.deepEqual(wrapperCalls(calls), [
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

test("branch switching and publishing use protected wrapper with exact ref", async () => {
  const calls = [];
  const git = createGit({ wrapper: "/wrapper", checkWrapper: async () => {},
    run: async (exe, args) => {
      calls.push([exe, ...args]);
      const outputs = { "for-each-ref": "main\ntopic\n", "check-ref-format": args[2] + "\n",
        "rev-parse": "main\n", "symbolic-ref": "main\n", "status": "", "remote": "origin\n" };
      return { stdout: outputs[args[0]] || "" };
    } });
  await git.switchBranch("/repo", "topic");
  await git.switchBranch("/repo", "new-topic", true);
  await git.publish("/repo", "origin");
  await assert.rejects(git.switchBranch("/repo", "--force"), /Invalid branch/);
  assert.deepEqual(wrapperCalls(calls), [
    ["/wrapper", "switch", "--no-guess", "topic"],
    ["/wrapper", "switch", "-c", "new-topic"],
    ["/wrapper", "push", "--set-upstream", "origin", "refs/heads/main:refs/heads/main"]
  ]);
});
test("branch switch refuses dirty checkout", async () => {
  const git = createGit({ wrapper: "/wrapper", checkWrapper: async () => {},
    run: async (_, args) => ({ stdout: ({ "check-ref-format": "topic\n", "for-each-ref": "topic\n",
      "status": " M file\0", "rev-parse": "main\n", "symbolic-ref": "main\n" })[args[0]] || "" }) });
  await assert.rejects(git.switchBranch("/repo", "topic"), /Commit or stash/);
});

test("AI draft uses installed engine and rejects changed index", async () => {
  let indexReads = 0, changeIndex = false;
  const git = createGit({ wrapper: "/wrapper", checkWrapper: async () => {},
    run: async (exe, args) => {
      if (exe === python) {
        assert.equal(args.at(-1), "/wrapper");
        return { stdout: JSON.stringify({ title: "Generated title", description: "Details" }) };
      }
      const outputs = { status: "M  file\0", "symbolic-ref": "main\n", "rev-parse": "main\n",
        "ls-files": changeIndex ? String(++indexReads) : "same" };
      return { stdout: outputs[args[0]] || "" };
    } });
  assert.equal(await git.suggest("/repo"), "Generated title\n\nDetails");
  changeIndex = true;
  await assert.rejects(git.suggest("/repo"), /changed during generation/);
});
