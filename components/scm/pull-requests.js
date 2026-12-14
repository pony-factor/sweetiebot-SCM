"use strict";

// These existing services do not require vscode.git when passed a repository
// URL and filesystem root. Load them only for explicit PR actions.
const path = require("node:path");
const { companionRoot: defaultCompanionRoot } = require("../companion");
function services(companionRoot = defaultCompanionRoot) {
  return {
    ...require(path.join(companionRoot, "github/pull-request")),
    ...require(path.join(companionRoot, "github/fork-pr-target")),
    ...require(path.join(companionRoot, "codex/kefania/runner"))
  };
}
async function target(vscode, git, root, remote, base, api) {
  const branch = await git.currentBranch(root);
  const urls = await git.remoteInfo(root, remote);
  const url = api.githubRepository(urls.push);
  const fetch = api.githubRepository(urls.fetch);
  if (!url || !fetch || fetch.toLowerCase() !== url.toLowerCase())
    throw new Error("PR actions require matching GitHub fetch and push repositories.");
  let selection = { repository: url.slice("https://github.com/".length), repositoryUrl: url, base };
  if (base) {
    await git.checkBranch(root, base);
    const stack = await api.stackedPullRequestBase(root, branch, base);
    selection = stack === base ? await api.resolveForkPullRequestTarget(vscode, url, base) :
      { ...selection, base: stack };
    selection = await api.chooseForkPullRequestTarget(vscode, root, selection, branch);
    if (!selection) return null;
    if (selection.base === branch && !selection.headRepository) throw new Error("Choose a different PR base branch.");
  }
  return { branch, url, selection };
}
async function find(vscode, git, root, remote, api = services()) {
  const info = await target(vscode, git, root, remote, undefined, api);
  // Check the upstream fork target as well as the fork itself. No writes.
  const candidate = await api.resolveForkPullRequestTarget(vscode, info.url, undefined);
  if (candidate.headRepository) {
    const pr = await api.findOpenPullRequest(vscode, candidate.repositoryUrl, info.branch, undefined, candidate.headRepository);
    if (pr) return pr;
  }
  return api.findOpenPullRequest(vscode, info.url, info.branch);
}
async function create(vscode, git, root, remote, base, api = services()) {
  const info = await target(vscode, git, root, remote, base, api);
  if (!info) return null;
  const { branch, selection } = info;
  const existing = await api.findOpenPullRequest(vscode, selection.repositoryUrl, branch, undefined, selection.headRepository);
  if (existing) return existing;
  const sha = await git.head(root);
  if (await git.publishedHead(root, remote, branch) !== sha)
    throw new Error("The remote branch is not at your local HEAD. Push and retry.");
  const confirm = await vscode.window.showWarningMessage(
    "Create a pull request from " + branch + " into " + selection.repository + ":" + selection.base + " using Kefania?",
    { modal: true }, "Create PR");
  if (confirm !== "Create PR") return null;
  if (await git.currentBranch(root) !== branch || await git.head(root) !== sha ||
      await git.publishedHead(root, remote, branch) !== sha)
    throw new Error("Branch changed before PR creation. Refresh and retry.");
  // Never publish Git objects or merge here. The existing runner owns
  // authentication, duplicate detection, and PR-description generation.
  return api.runKefania(root, {
    repository: selection.repository, ...(selection.headRepository ? { headRepository: selection.headRepository } : {}),
    head: branch, base: selection.base, expectedHeadSha: sha
  });
}
module.exports = { find, create, services };
