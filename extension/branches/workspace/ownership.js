'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { promisify } = require('node:util');
const { independentWorkspaceParent } = require('./trust');
const { resolvePythonExecutable } = require('../../ui/python-runtime');

const exec = promisify(execFile);
const windows = new WeakMap();
const database = () => path.join(path.dirname(independentWorkspaceParent()), 'worktree-ownership.sqlite3');

function sanitizeGitEnvironment(environment = process.env) {
  // VS Code can inherit Git's inline-config protocol from a launcher or an
  // extension host. A stale count with a missing value makes every Git command
  // fail before it can inspect the workspace.
  for (const key of Object.keys(environment)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key) || key === 'GIT_CONFIG_COUNT') {
      delete environment[key];
    }
  }
  return environment;
}

function gitEnvironment() {
  return sanitizeGitEnvironment({ ...process.env, LC_ALL: 'C' });
}

async function checkoutAt(location) {
  let output;
  const env = gitEnvironment();
  // Identify the checkout represented by the folder, even when VS Code was
  // launched from a shell with Git plumbing overrides.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  // Git's command-line config is a separate inherited environment protocol.
  // Strip the whole protocol so an incomplete pair cannot break discovery.
  for (const key of Object.keys(env)) {
    if (key === 'GIT_CONFIG_COUNT' || key === 'GIT_CONFIG_PARAMETERS' ||
        /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete env[key];
  }
  try {
    ({ stdout: output } = await exec('git', ['-C', location, 'rev-parse',
      '--show-toplevel', '--absolute-git-dir'], { timeout: 10000, env }));
  } catch (error) {
    if (error.code === 128 && /not a git repository|must be run in a work tree/.test(error.stderr)) return null;
    throw error;
  }
  const [root, directory] = await Promise.all(output.replace(/\n$/, '').split('\n').map(file => fs.realpath(file)));
  const { dev, ino } = await fs.stat(directory);
  return { root, directory, identity: [dev, ino] };
}

async function checkoutList(locations) {
  const results = await Promise.all(locations.map(checkoutAt));
  return [...new Map(results.filter(Boolean).map(checkout => [checkout.directory, checkout])).values()];
}

async function transact(request, file = database()) {
  const child = exec(resolvePythonExecutable(), [path.join(__dirname, 'ownership.py'), file], { timeout: 20000 });
  child.child.stdin.on('error', () => {});
  child.child.stdin.end(JSON.stringify({ pid: process.pid, ...request }));
  const { stdout } = await child;
  const conflict = JSON.parse(stdout);
  if (typeof conflict === 'string') {
    throw Object.assign(new Error('Another VS Code window or worktree operation owns ' + conflict +
      '. Close that window or let the operation finish before opening this checkout.'),
    { code: 'SWEETIEBOT_WORKTREE_OWNED' });
  }
  return conflict;
}

async function workspaceIdentity(file, locations) {
  if (!file) return locations[0] ? 'folder:' + await fs.realpath(locations[0]) : 'empty';
  // A saved workspace may use an alias. Resolve its parent as well when
  // preparing a newly allocated workspace file that has yet to be written.
  return 'workspace:' + await fs.realpath(file).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    return path.join(await fs.realpath(path.dirname(file)), path.basename(file));
  });
}

async function activeWorkspaceForCheckout(location) {
  const checkout = await checkoutAt(location);
  if (!checkout) return null;
  const query = { action: 'lookup-active', checkout };
  const claim = await transact(query);
  if (!claim?.target.startsWith('workspace:')) return null;
  const file = claim.target.slice('workspace:'.length);
  if (!path.isAbsolute(file) || !file.endsWith('.code-workspace') || await fs.realpath(file) !== file) return null;
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 1048576) return null;
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!Array.isArray(data.folders)) return null;
  const member = await Promise.all(data.folders.filter(entry => typeof entry?.path === 'string')
    .map(entry => checkoutAt(path.resolve(path.dirname(file), entry.path)).catch(() => null)));
  if (!member.some(entry => entry?.root === checkout.root && entry?.directory === checkout.directory &&
      entry.identity.every((value, index) => value === checkout.identity[index]))) return null;
  const verified = await transact(query);
  return verified && claim.owner === verified.owner && claim.pid === verified.pid &&
    claim.birth === verified.birth && claim.target === verified.target ? file : null;
}

function currentLocations(vscode) {
  return (vscode.workspace.workspaceFolders || [])
    .filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
}

function createWindowOwner({ file } = {}) {
  const owner = randomUUID();
  let active = false;
  return {
    owner,
    async activate(locations, workspaceFile) {
      const checkouts = await checkoutList(locations);
      if (!checkouts.length && !active) return;
      await transact({ action: 'activate', owner, checkouts,
        target: await workspaceIdentity(workspaceFile, locations) }, file);
      active = checkouts.length > 0;
    },
    async release({ restarting = false } = {}) {
      if (active) await transact({ action: restarting ? 'restart' : 'release', owner }, file);
      active = false;
    }
  };
}

async function registerWindowOwnership(vscode, context) {
  const window = createWindowOwner();
  let pending = Promise.resolve();
  let stopped = false;
  const refresh = () => {
    pending = pending.catch(() => {}).then(() => {
      if (stopped) return;
      const workspace = vscode.workspace.workspaceFile;
      return window.activate(currentLocations(vscode), workspace?.scheme === 'file' ? workspace.fsPath : undefined);
    });
    return pending;
  };
  await refresh();
  windows.set(vscode, { ...window, refresh });
  const listener = vscode.workspace.onDidChangeWorkspaceFolders?.(() => {
    void refresh().catch(error => vscode.window.showErrorMessage('Sweetiebot: ' + error.message));
  });
  // Built-in Git and CLI changes to HEAD do not fire folder-change events.
  const timer = setInterval(() => void refresh().catch(error =>
    console.warn('Sweetiebot worktree ownership:', error.message)), 30000);
  timer.unref();
  let stopping;
  const dispose = () => stopping ??= (async () => {
    stopped = true;
    clearInterval(timer);
    listener?.dispose();
    await pending.catch(() => {});
    windows.delete(vscode);
    await window.release({ restarting: true });
  })();
  context.subscriptions.push({ dispose() { void dispose().catch(console.warn); } });
  return dispose;
}

async function assertWindowOwnership(vscode) {
  await windows.get(vscode)?.refresh();
}

async function withWindowOpening(vscode, locations, workspaceFile, open, { newWindow = false } = {}) {
  const window = windows.get(vscode);
  await window?.refresh();
  const owner = newWindow ? randomUUID() : window?.owner || randomUUID();
  const checkouts = await checkoutList(locations);
  if (!checkouts.length) return open(callback => callback());
  const token = randomUUID();
  await transact({ action: 'reserve', owner, token, checkouts,
    target: await workspaceIdentity(workspaceFile, locations) });
  let accepted = false;
  try {
    const result = await open(async callback => {
      await transact({ action: 'dispatch', owner, token });
      return callback();
    });
    accepted = true;
    return result;
  } finally {
    // VS Code can restart the host before reporting a successful open. The
    // receiving host redeems the reservation, including after source shutdown.
    if (!accepted || !window) await transact({ action: 'cancel', owner, token });
  }
}

async function waitForWindowActivation(vscode, location, workspaceFile) {
  if (!windows.has(vscode)) return true;
  const { directory } = await checkoutAt(location);
  const target = await workspaceIdentity(workspaceFile, [location]);
  const deadline = Date.now() + 8000;
  do {
    if (await transact({ action: 'acknowledged', directory, target })) return true;
    await pause(200);
  } while (Date.now() < deadline);
  return false;
}

async function withCheckoutMaintenance(location, work, { vscode, throwOnBusy = Boolean(vscode) } = {}) {
  const locations = Array.isArray(location) ? location : [location];
  const roots = await Promise.all(locations.map(root => fs.realpath(root)));
  const checkouts = await checkoutList(roots);
  if (!checkouts.length || roots.some(root => !checkouts.some(checkout => checkout.root === root))) return false;
  const owner = randomUUID();
  try {
    await transact({ action: 'maintenance', owner, checkouts,
      allowOwner: windows.get(vscode)?.owner });
  } catch (error) {
    if (error.code === 'SWEETIEBOT_WORKTREE_OWNED' && !throwOnBusy) return false;
    throw error;
  }
  try { return await work(); }
  finally { await transact({ action: 'release', owner }); }
}

module.exports = { createWindowOwner, gitEnvironment, sanitizeGitEnvironment, registerWindowOwnership, assertWindowOwnership,
  withWindowOpening, waitForWindowActivation, withCheckoutMaintenance, activeWorkspaceForCheckout };
