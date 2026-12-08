'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const windowPolicies = new WeakMap();

function pushPolicyDirectory(vscode, context) {
  // VS Code gives independent workspace windows separate storage, even when
  // their folders point at the same checkout. Keep the worker's files outside Git.
  const workspace = context.storageUri?.fsPath ?? vscode.workspace.workspaceFile?.fsPath
    ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? randomUUID();
  const key = createHash('sha256').update(workspace).digest('hex');
  const directory = path.join(context.globalStorageUri.fsPath, 'push-checkbox', key);
  windowPolicies.set(vscode, path.join(directory, 'window.json'));
  return directory;
}

function getWindowPushAfterCommit(vscode) {
  const policy = windowPolicies.get(vscode);
  if (policy) {
    try { return JSON.parse(fs.readFileSync(policy, 'utf8')).enabled === true; }
    catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
  }
}

function getPushAfterCommit(vscode, root) {
  return getWindowPushAfterCommit(vscode)
    ?? (vscode.workspace?.getConfiguration?.('git', root)?.get('postCommitCommand', 'none') === 'push');
}

function writePushPolicy(target, enabled) {
  const temporary = target + '.' + randomUUID();
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, JSON.stringify({ enabled }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally {
    try { fs.unlinkSync(temporary); } catch {}
  }
}

module.exports = { getPushAfterCommit, getWindowPushAfterCommit, pushPolicyDirectory, writePushPolicy };
