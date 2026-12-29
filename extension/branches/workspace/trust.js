'use strict';

const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TRUST_SETUP_COMMAND = 'sweetiebot.configureIndependentWorkspaceTrust';
const TRUST_SETUP_SEEN_KEY = 'scmToolkit.independentWorkspaceTrustSetupSeen.' +
  (process.platform === 'win32' ? 'v4' : 'v3');
const REQUEST_PARENT_TRUST_COMMAND = 'sweetiebot.requestIndependentWorkspaceTrust';
let firstRunInFlight;

function independentWorkspaceParent(platform = process.platform, home = os.homedir(),
  localAppData = process.env.LOCALAPPDATA) {
  if (platform === 'win32') {
    // LOCALAPPDATA may be redirected. Match Python's workspace directory rather
    // than assuming it is always underneath USERPROFILE.
    const data = localAppData && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(localAppData)
      ? localAppData : path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(data, 'Sweetiebot', 'Workspaces');
  }
  return path.join(home, 'Library', 'Application Support', 'Sweetiebot', 'Workspaces');
}

function workspaceOwnershipDatabase(platform = process.platform, home = os.homedir(),
  localAppData = process.env.LOCALAPPDATA, exists = existsSync) {
  const parent = independentWorkspaceParent(platform, home, localAppData);
  const paths = platform === 'win32' ? path.win32 : path;
  const current = paths.join(paths.dirname(parent), 'worktree-ownership.sqlite3');
  if (platform !== 'win32') return current;
  // Preserve one ownership registry if a previously hardcoded HOME-relative
  // location exists. Never copy a live SQLite database to a second location.
  const legacy = paths.join(home, 'AppData', 'Local', 'Sweetiebot', 'worktree-ownership.sqlite3');
  if (legacy.toLowerCase() !== current.toLowerCase() && exists(legacy)) {
    if (exists(current)) throw new Error('Two Sweetiebot worktree ownership registries exist. Close all Sweetiebot windows and reconcile the registries before opening another checkout.');
    return legacy;
  }
  return current;
}

// The workbench opens VS Code's native resource-trust dialog for the fixed
// Sweetiebot parent. VS Code owns both approval and its trust database.
async function showIndependentWorkspaceTrustSetup(vscode, context, {
  manual = false, baseDirectory = independentWorkspaceParent(), io = fs
} = {}) {
  if (!manual) {
    const enabled = vscode.workspace.getConfiguration('sweetiebot')
      .get('promptForIndependentWorkspaceTrust', true);
    const untrustedClone = vscode.workspace.isTrusted === false &&
      (vscode.workspace.workspaceFolders || []).some(({ uri }) => {
        if (uri.scheme !== 'file') return false;
        const relative = path.relative(baseDirectory, uri.fsPath);
        return relative !== '' && relative !== '..' &&
          !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      });
    // A dismissed first-run guide must not suppress help in a new restricted
    // clone. Remember that clone's dismissal separately to avoid reload nagging.
    const state = untrustedClone ? context.workspaceState : context.globalState;
    if (!enabled || state.get(TRUST_SETUP_SEEN_KEY, false)) return false;
    // Mark before displaying the dialog, so a second activating window does
    // not intentionally re-prompt after the first one has shown it.
    await state.update(TRUST_SETUP_SEEN_KEY, true);
  }

  await io.mkdir(baseDirectory, { recursive: true });
  return (await vscode.commands.executeCommand(REQUEST_PARENT_TRUST_COMMAND)) === true;
}

function promptForIndependentWorkspaceTrust(vscode, context) {
  if (!firstRunInFlight) {
    firstRunInFlight = showIndependentWorkspaceTrustSetup(vscode, context)
      .finally(() => { firstRunInFlight = undefined; });
  }
  return firstRunInFlight;
}

function registerIndependentWorkspaceTrustCommand(vscode, context) {
  context.subscriptions.push(vscode.commands.registerCommand(TRUST_SETUP_COMMAND, () =>
    showIndependentWorkspaceTrustSetup(vscode, context, { manual: true })));
}

module.exports = {
  TRUST_SETUP_COMMAND, TRUST_SETUP_SEEN_KEY, REQUEST_PARENT_TRUST_COMMAND, independentWorkspaceParent, workspaceOwnershipDatabase,
  showIndependentWorkspaceTrustSetup, promptForIndependentWorkspaceTrust,
  registerIndependentWorkspaceTrustCommand
};
