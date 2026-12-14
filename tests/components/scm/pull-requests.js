"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { create } = require("../../../components/scm/pull-requests");
const sha = "a".repeat(40);
function fixture() {
  let writes = 0;
  const git = { currentBranch: async () => "topic", remoteInfo: async () => ({
    fetch: "https://github.com/owner/repo.git", push: "git@github.com:owner/repo.git"
  }), checkBranch: async () => {}, head: async () => sha, publishedHead: async () => sha };
  const api = { githubRepository: () => "https://github.com/owner/repo",
    stackedPullRequestBase: async (_, __, base) => base,
    resolveForkPullRequestTarget: async (_, url, base) => ({ repository: "owner/repo", repositoryUrl: url, base }),
    chooseForkPullRequestTarget: async (_, __, target) => target,
    findOpenPullRequest: async () => null,
    runKefania: async (_, args) => { writes++; return args; } };
  const vscode = { window: { showWarningMessage: async () => "Create PR" } };
  return { git, api, vscode, writes: () => writes };
}
test("creation pins published head and requires confirmation", async () => {
  const f = fixture();
  const result = await create(f.vscode, f.git, "/repo", "origin", "main", f.api);
  assert.equal(result.expectedHeadSha, sha);
  assert.equal(result.base, "main");
  assert.equal(f.writes(), 1);
});
test("existing PR is returned without creation", async () => {
  const f = fixture();
  f.api.findOpenPullRequest = async () => ({ number: 12 });
  assert.equal((await create(f.vscode, f.git, "/repo", "origin", "main", f.api)).number, 12);
  assert.equal(f.writes(), 0);
});
test("unpublished or changed head blocks creation", async () => {
  const f = fixture();
  f.git.publishedHead = async () => "b".repeat(40);
  await assert.rejects(create(f.vscode, f.git, "/repo", "origin", "main", f.api), /remote branch/);
  assert.equal(f.writes(), 0);
});
