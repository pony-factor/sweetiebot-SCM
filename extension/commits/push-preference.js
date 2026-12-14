'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const windowPolicies = new WeakMap();
const globalStates = new WeakMap();
const LAST_PUSH_AFTER_COMMIT = 'sweetiebot.lastPushAfterCommit';

function pushPolicyDirectory(vscode, context) {
  // VS Code gives independent workspace windows separate storage, even when
  // their folders point at the same checkout. Keep the worker's files outside Git.
  const workspace = context.storageUri?.fsPath ?? vscode.workspace.workspaceFile?.fsPath
    ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? randomUUID();
  const key = createHash('sha256').update(workspace).digest('hex');
  const directory = path.join(context.globalStorageUri.fsPath, 'push-checkbox', key);
  windowPolicies.set(vscode, directory);
  globalStates.set(vscode, context.globalState);
  return directory;
}

function windowPushPolicyPath(vscode, root) {
  const directory = windowPolicies.get(vscode);
  if (!directory || !root?.fsPath) return undefined;
  const name = createHash('sha256').update(root.fsPath).digest('hex');
  return path.join(directory, 'window-' + name + '.json');
}

function getWindowPushAfterCommit(vscode, root) {
  const policy = windowPushPolicyPath(vscode, root);
  if (policy) {
    try { return JSON.parse(fs.readFileSync(policy, 'utf8')).enabled === true; }
    catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
  }
}

function getRepositoryPushAfterCommit(vscode, root) {
  if (!root?.fsPath) return undefined;
  const preferences = vscode.workspace?.getConfiguration?.('sweetiebot')
    ?.get('repositoryPushPreferences', {});
  if (!preferences || !Object.prototype.hasOwnProperty.call(preferences, root.fsPath)) return undefined;
  return preferences[root.fsPath] === true;
}

function getLastPushAfterCommit(vscode) {
  const value = globalStates.get(vscode)?.get?.(LAST_PUSH_AFTER_COMMIT);
  return typeof value === 'boolean' ? value : undefined;
}

function getDefaultPushAfterCommit(vscode, root) {
  return getRepositoryPushAfterCommit(vscode, root) ?? getLastPushAfterCommit(vscode) ?? true;
}

function getPushAfterCommit(vscode, root) {
  if (!root?.fsPath) return false;
  return getWindowPushAfterCommit(vscode, root) ?? getDefaultPushAfterCommit(vscode, root);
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

module.exports = { getPushAfterCommit, getDefaultPushAfterCommit, getLastPushAfterCommit, getRepositoryPushAfterCommit,
  getWindowPushAfterCommit, windowPushPolicyPath, pushPolicyDirectory, writePushPolicy };
