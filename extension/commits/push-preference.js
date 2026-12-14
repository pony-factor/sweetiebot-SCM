'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const windowPolicies = new WeakMap();
const globalStates = new WeakMap();
const defaultPolicies = new WeakMap();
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
  defaultPolicies.set(vscode, path.join(path.dirname(directory), 'ever-enabled.json'));
  // Migrate any surviving evidence of an earlier opt-in to a sticky default.
  if (getDefaultPushAfterCommit(vscode)) {
    try { rememberPushEnabled(vscode); } catch { /* Legacy evidence remains readable. */ }
  }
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

function hasRememberedPushEnabled(vscode) {
  const target = defaultPolicies.get(vscode);
  if (!target) return false;
  try { return JSON.parse(fs.readFileSync(target, 'utf8')).enabled === true; }
  catch { return false; }
}

function rememberPushEnabled(vscode) {
  const target = defaultPolicies.get(vscode);
  if (target && !hasRememberedPushEnabled(vscode)) writePushPolicy(target, true);
}

function getDefaultPushAfterCommit(vscode) {
  if (hasRememberedPushEnabled(vscode) || getLastPushAfterCommit(vscode) === true) return true;
  const preferences = vscode.workspace?.getConfiguration?.('sweetiebot')
    ?.get('repositoryPushPreferences', {});
  return Object.values(preferences ?? {}).some(enabled => enabled === true);
}

function getPushAfterCommit(vscode, root) {
  if (!root?.fsPath) return false;
  const saved = getWindowPushAfterCommit(vscode, root);
  if (saved !== undefined) return saved;
  const enabled = getDefaultPushAfterCommit(vscode);
  const target = windowPushPolicyPath(vscode, root);
  // Initialize each window once; another window's opt-in must never change
  // an existing local-only choice or release its pending jobs.
  if (target) {
    try { writePushPolicy(target, enabled); } catch { return false; }
  }
  return enabled;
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

module.exports = { getPushAfterCommit, getDefaultPushAfterCommit, rememberPushEnabled, getLastPushAfterCommit, getRepositoryPushAfterCommit,
  getWindowPushAfterCommit, windowPushPolicyPath, pushPolicyDirectory, writePushPolicy };
