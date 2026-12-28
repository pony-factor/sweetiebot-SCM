'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { withWindowOpening, withCheckoutMaintenance } = require('../workspace/ownership');
const { constants } = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createWorkspaceDirectory, isWorkspaceDirectory, workspaceFileName } = require('../workspace/layout');
const { randomBytes } = require('node:crypto');
const { copyRemotes } = require('../new-workspace');
const experimentDirection = require('./direction');

const OPEN_EXPERIMENT_COMMAND = 'sweetiebot.openExperimentWorkspace';
const EXPERIMENT_PARENT = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA, 'Sweetiebot', 'Experiments') : '/var/tmp/Sweetiebot';
const execFileAsync = promisify(execFile);

async function runGit(args) {
  return (await execFileAsync('git', args, {
    windowsHide: true,
    timeout: 120000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

async function verifyPrivateParent(baseDirectory, io) {
  const stat = await io.lstat(baseDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('The experimental workspace parent must be a private directory owned by you (mode 0700): ' + baseDirectory);
  }
  return io.realpath(baseDirectory);
}

async function privateParent(baseDirectory, io = fs) {
  await io.mkdir(baseDirectory, { recursive: true, mode: 0o700 });
  return verifyPrivateParent(baseDirectory, io);
}

async function realpathIfPresent(io, target) {
  try {
    return await io.realpath(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

async function findExperimentWorkspace(vscode, root, { io = fs, baseDirectory = EXPERIMENT_PARENT } = {}) {
  if (!root) return;
  const parent = await realpathIfPresent(io, baseDirectory);
  const repository = await realpathIfPresent(io, root);
  if (!parent || !repository || repository === parent || !inside(parent, repository)) return;
  const directory = path.dirname(repository);
  const name = path.basename(directory);
  const marker = path.join(directory, '.sweetiebot-experiment.json');
  const stat = await io.lstat(marker).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat && !/^trial-[a-f0-9]{8}-/.test(name)) return;

  const invalid = () => new Error('Could not verify this trial workspace. Its files are still in place.');
  if (!stat?.isFile() || !await isWorkspaceDirectory(io, directory, parent)) throw invalid();
  await verifyPrivateParent(baseDirectory, io);
  let snapshot;
  try {
    snapshot = JSON.parse(await io.readFile(marker, 'utf8'));
  } catch {
    throw invalid();
  }
  if (snapshot?.version !== 1 || snapshot.kind !== 'experiment' || snapshot.repository !== repository ||
      !/^trial-[a-f0-9]{8}$/.test(snapshot.branch) || !name.startsWith(snapshot.branch + '-') ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshot.head) ||
      typeof snapshot.source !== 'string' || !path.isAbsolute(snapshot.source) || inside(directory, snapshot.source)) {
    throw invalid();
  }

  const { workspaceFile, workspaceFolders = [] } = vscode.workspace || {};
  if (workspaceFile?.scheme !== 'file' || workspaceFolders.length !== 1 ||
      workspaceFolders[0].uri.scheme !== 'file') throw invalid();
  const folder = await realpathIfPresent(io, workspaceFolders[0].uri.fsPath);
  if (!folder || !inside(repository, folder) ||
      await realpathIfPresent(io, workspaceFile.fsPath) !== path.join(directory, workspaceFileName(directory))) {
    throw invalid();
  }
  return { directory, repository, head: snapshot.head };
}

async function trashExperimentWorkspace(vscode, trial, { git = runGit, ludicrousMode = false } = {}) {
  const ensureSaved = () => {
    if (vscode.window.tabGroups?.all.some(group => group.tabs.some(tab => tab.isDirty))) {
      throw new Error('Save or discard unsaved editor changes before moving the trial to Trash.');
    }
  };
  ensureSaved();
  const [head, status] = await Promise.all([
    git(['-C', trial.repository, 'rev-parse', 'HEAD']),
    git(['-C', trial.repository, 'status', '--porcelain', '--untracked-files=normal'])
  ]);
  if (ludicrousMode !== true && (head.trim() !== trial.head || status.trim())) {
    const choice = await vscode.window.showWarningMessage('Move this trial workspace to Trash?', {
      modal: true,
      detail: 'This trial has local changes or a different commit from its starting point. You can recover the checkout from Trash.'
    }, 'Move to Trash');
    if (choice !== 'Move to Trash') return false;
  }
  ensureSaved();
  await vscode.workspace.fs.delete(vscode.Uri.file(trial.directory), { recursive: true, useTrash: true });
  await vscode.commands.executeCommand('workbench.action.closeWindow');
  return { trialTrashed: true };
}

async function captureSnapshot(root, git = runGit, io = fs) {
  const command = args => git(['-C', root, ...args]);
  const head = (await command(['rev-parse', 'HEAD'])).trim();
  const branch = (await command(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim();
  if ((await command(['ls-files', '--unmerged'])).trim()) {
    throw new Error('Resolve unmerged Git paths before making an experimental snapshot.');
  }
  // Capture both index and working-tree changes, rather than moving or stashing
  // them from the source. Git binary patches include tracked symlinks.
  const [worktree, staged, untracked] = await Promise.all([
    command(['diff', '--binary', 'HEAD', '--']),
    command(['diff', '--cached', '--binary', 'HEAD', '--']),
    command(['ls-files', '--others', '--exclude-standard', '-z'])
  ]);
  const files = [];
  for (const name of untracked.split('\0').filter(Boolean)) {
    const source = path.resolve(root, name);
    if (!inside(root, source) || source === root) throw new Error('Unsafe untracked file path.');
    const stat = await io.lstat(source);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Untracked symbolic links or special files need manual review: ' + name);
    }
    const hash = (await command(['hash-object', '--', name])).trim();
    files.push({ name, hash });
  }
  return { head, branch, worktree, staged, files };
}

async function applyPatch(git, io, root, directory, name, patch, cached = false) {
  if (!patch) return;
  const file = path.join(directory, name);
  try {
    await io.writeFile(file, patch, { mode: 0o600, flag: 'wx' });
    await git(['-C', root, 'apply', ...(cached ? ['--cached'] : []), '--binary', '--', file]);
  } finally {
    await io.rm(file, { force: true });
  }
}

async function copySnapshot(root, destination, directory, snapshot, git = runGit, io = fs) {
  await applyPatch(git, io, destination, directory, '.sweetiebot-experiment-worktree.patch', snapshot.worktree);
  await applyPatch(git, io, destination, directory, '.sweetiebot-experiment-index.patch', snapshot.staged, true);
  for (const file of snapshot.files) {
    const target = path.resolve(destination, file.name);
    if (!inside(destination, target) || target === destination) throw new Error('Unsafe destination file path.');
    await io.mkdir(path.dirname(target), { recursive: true });
    const resolvedParent = await io.realpath(path.dirname(target));
    if (!inside(destination, resolvedParent)) throw new Error('An untracked file would escape the experiment.');
    await io.copyFile(path.join(root, file.name), target, constants.COPYFILE_EXCL);
    const copiedHash = (await git(['-C', destination, 'hash-object', '--', file.name])).trim();
    if (copiedHash !== file.hash) throw new Error('An untracked file changed while making the experiment: ' + file.name);
  }
}

function snapshotEqual(before, after) {
  return JSON.stringify(before) === JSON.stringify(after);
}

async function openExperimentWorkspace(vscode, {
  git = runGit, io = fs, baseDirectory = EXPERIMENT_PARENT
} = {}) {
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length !== 1 || folders[0].uri.scheme !== 'file') {
    throw new Error('Open exactly one local Git repository to create an experiment.');
  }
  const location = await io.realpath(folders[0].uri.fsPath);
  const root = await io.realpath((await git(['-C', location, 'rev-parse', '--show-toplevel'])).trim());
  const relative = path.relative(root, location);
  const parent = await privateParent(baseDirectory, io);
  const label = path.basename(root);
  // An experiment opens alongside this window. Keep the original chat, draft,
  // attachments and native message queue here; do not prepare a branch handoff.
  const codex = vscode.extensions?.getExtension('openai.chatgpt');
  let noticeThread, noticeUnavailable;
  if (codex) {
    try {
      await codex.activate();
      const commands = await vscode.commands.getCommands(true);
      noticeUnavailable = !commands.includes('sweetiebot.readCodexIdentity')
        || !commands.includes('sweetiebot.codex.sendExperimentDirection');
      if (!noticeUnavailable) {
        noticeThread = (await vscode.commands.executeCommand('sweetiebot.readCodexIdentity'))?.threadId;
      }
    } catch {
      // A temporarily unavailable Codex view must not prevent opening the trial.
      noticeUnavailable = true;
    }
  }
  let directory, destination, workspace;
  let opened = false;
  try {
    const snapshot = await captureSnapshot(root, git, io);
    const branch = 'trial-' + randomBytes(4).toString('hex');
    directory = await createWorkspaceDirectory(parent, label, io, { branch });
    destination = path.join(directory, label);
    const clone = ['clone', '--local', '--no-hardlinks'];
    if (snapshot.branch) clone.push('--branch', snapshot.branch);
    clone.push('--', root, destination);
    await git(clone);
    if (!snapshot.branch) await git(['-C', destination, 'checkout', '--detach', snapshot.head]);
    const head = (await git(['-C', destination, 'rev-parse', 'HEAD'])).trim();
    if (head !== snapshot.head) throw new Error('The experiment did not clone the selected commit.');
    await copyRemotes(root, destination, args => git(args).then(value => value.trim()));
    await copySnapshot(root, destination, directory, snapshot, git, io);
    if (!snapshotEqual(snapshot, await captureSnapshot(root, git, io)) ||
        !snapshotEqual(snapshot, await captureSnapshot(destination, git, io))) {
      throw new Error('The experimental checkout differs from the source snapshot. The source was not modified.');
    }
    await git(['-C', destination, 'switch', '--no-track', '-c', branch]);
    const folder = path.join(destination, relative);
    workspace = path.join(directory, workspaceFileName(directory));
    await io.writeFile(workspace, JSON.stringify({ folders: [{ path: folder }] }, null, 2) + '\n');
    await io.writeFile(path.join(directory, '.sweetiebot-experiment.json'), JSON.stringify({
      version: 1, kind: 'experiment', source: root, repository: destination,
      branch, sourceBranch: snapshot.branch || null, head: snapshot.head
    }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await withWindowOpening(vscode, [folder], workspace, dispatch =>
      dispatch(() => vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(workspace), { forceNewWindow: true })),
    { newWindow: true });
    opened = true;
    let directionSent = false;
    const notice = { source: root, sourceBranch: snapshot.branch || null, destination: folder, branch };
    if (noticeThread) {
      try {
        directionSent = await vscode.commands.executeCommand('sweetiebot.codex.sendExperimentDirection', {
          ...notice, expectedThreadId: noticeThread
        }) === true;
      } catch {
        // A lost reply can follow a successful send. Never retry automatically.
      }
    }
    if (noticeUnavailable || (noticeThread && !directionSent)) {
      const copy = 'Copy Trial Instructions';
      const warning = vscode.window.showWarningMessage(
        'The trial window is open, but delivery to the original Codex chat could not be confirmed. ' +
        'The chat and queued messages are preserved. Trial checkout: ' + folder, copy);
      void Promise.resolve(warning).then(choice => {
        if (choice === copy) return vscode.env.clipboard.writeText(experimentDirection(notice));
      }).catch(() => vscode.window.showErrorMessage('Could not copy the trial instructions. Trial checkout: ' + folder));
    }
    return { directory, destination, target: workspace, branch, directionSent };
  } catch (error) {
    if (!opened && destination) {
      await withCheckoutMaintenance(destination,
        () => io.rm(directory, { recursive: true, force: true })).catch(() => {});
      await io.rmdir(directory).catch(() => {});
    }
    throw error;
  }
}

function registerExperimentWorkspaceCommand(vscode, context) {
  let opening = false;
  context.subscriptions.push(vscode.commands.registerCommand(OPEN_EXPERIMENT_COMMAND, async () => {
    if (opening) return;
    opening = true;
    try {
      return await openExperimentWorkspace(vscode);
    } catch (error) {
      vscode.window.showErrorMessage('Could not open an experimental workspace: ' + error.message);
      throw error;
    } finally {
      opening = false;
    }
  }));
}

module.exports = {
  OPEN_EXPERIMENT_COMMAND, EXPERIMENT_PARENT, openExperimentWorkspace,
  captureSnapshot, privateParent, findExperimentWorkspace, trashExperimentWorkspace, registerExperimentWorkspaceCommand
};
