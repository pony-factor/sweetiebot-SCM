"use strict";

const path = require("node:path");
const { companionRoot } = require("../companion");
const { modelQualifier } = require(path.join(companionRoot, "codex/attribution"));
const hash = value => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

function modelSnapshot(name, effort) {
  const model = { name, effort };
  return modelQualifier(model) ? model : null;
}

function relativePath(root, file) {
  if (typeof file !== "string" || !file || /[\x00-\x1f]/.test(file)) return null;
  const relative = path.relative(root, path.resolve(root, file));
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

function repositorySnapshot(repository, cwd) {
  if (repository?.rootUri?.scheme !== "file" || repository.rootUri.fsPath !== cwd) return null;
  const state = repository.state;
  if (!state?.HEAD?.name || !hash(state.HEAD.commit) || state.mergeChanges?.length) return null;
  const changes = [...(state.indexChanges || []), ...(state.workingTreeChanges || []), ...(state.untrackedChanges || [])];
  const files = [];
  for (const change of changes) {
    const file = relativePath(cwd, change.uri?.fsPath);
    if (!file) return null;
    files.push(file);
    if (change.originalUri && change.originalUri.fsPath !== change.uri.fsPath) {
      const original = relativePath(cwd, change.originalUri.fsPath);
      if (!original) return null;
      files.push(original);
    }
  }
  return { cwd, branch: state.HEAD.name, head: state.HEAD.commit, paths: [...new Set(files)].sort() };
}

async function readRepository(vscode, cwd) {
  const extension = vscode.extensions?.getExtension("vscode.git");
  if (!extension) return null;
  const git = await extension.activate();
  const repository = (git.getAPI(1).repositories || []).find(repo => repo.rootUri?.scheme === "file" && repo.rootUri.fsPath === cwd);
  if (!repository) return null;
  await repository.status();
  return repositorySnapshot(repository, cwd);
}

function sameCheckout(a, b) {
  return Boolean(a && b && a.cwd === b.cwd && a.branch === b.branch && a.head === b.head);
}

function completedReceipt(tab, turnId, status) {
  const attempt = tab.scmAttempt;
  if (!attempt || !attempt.checkout || status !== "completed") return null;
  const paths = new Set();
  for (const item of tab.messages || []) {
    if (item.turnId !== turnId || item.kind !== "fileChange" || item.status !== "completed") continue;
    for (const file of item.files || []) {
      const relative = relativePath(tab.cwd, file.path);
      if (!relative) return null;
      paths.add(relative);
    }
  }
  return { threadId: tab.threadId, turnId, checkout: attempt.checkout, model: attempt.model, paths: [...paths].sort(), consumed: false };
}

function eligibleAutomatic(receipt, current) {
  return Boolean(receipt && !receipt.consumed && receipt.checkout.paths.length === 0 &&
    sameCheckout(receipt.checkout, current) && current.paths.length > 0 &&
    current.paths.every(file => receipt.paths.includes(file)));
}

module.exports = { modelSnapshot, relativePath, repositorySnapshot, readRepository, sameCheckout, completedReceipt, eligibleAutomatic };
