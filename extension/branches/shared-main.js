'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');
const { isDeepStrictEqual, promisify } = require('node:util');
const { independentWorkspaceParent } = require('./workspace/trust');
const { createWorkspaceDirectory, workspaceFileName } = require('./workspace/layout');
const { workspaceLease, isAlive } = require('./workspace/prune');
const { assertWindowOwnership, withWindowOpening, waitForWindowActivation, withCheckoutMaintenance } = require('./workspace/ownership');
const { worktreeLocations } = require('./worktree-registry');
const { resolvePythonExecutable } = require('../ui/python-runtime');
const { prepareCodexHandoff } = require('../codex/workspace-handoff');
const prepared = require('./prepared-worktrees');
const { saveRepositoryDocuments, assertSavedRepositoryDocuments, moveRepositoryEditors, duringEditorCheckoutSwitch } = require('./editor-handoff');

const { registerWorktreeEditors, assertPeerEditorsSaved, notifyTransferredWorktree,
  refreshTransferredWorktree, TRANSFER_NOTICE } = require('./worktree-editors');

const execute = promisify(execFile);
const exec = (program, args, options) => execute(program, args, { windowsHide: true, ...options });
const DELETION_RETURN = 'sweetiebot-deleted-branch.json';
const MAIN_RETURN = 'sweetiebot-main-return.json';
const FILE_TRANSFER = 'sweetiebot-pending-file-transfer.json';
const sharedMainObservers = new WeakSet();
async function git(args) {
  return (await exec('git', args, { timeout: 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
}
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
};

async function originalRepository(root, {
  run = git, githubDirectory = path.join(os.homedir(), 'GitHub'),
  baseDirectory = independentWorkspaceParent()
} = {}) {
  root = await fs.realpath(root);
  const registered = worktreeLocations(await run(['-C', root, 'worktree', 'list', '--porcelain', '-z']));
  const sharedMain = registered.get('main');
  if (sharedMain && inside(githubDirectory, sharedMain)) return sharedMain;
  // Linked topic worktrees already identify the original repository exactly.
  const common = await run(['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const commonRoot = path.basename(common) === '.git' ? await fs.realpath(path.dirname(common)) : null;
  const managed = inside(baseDirectory, root) || (commonRoot && inside(baseDirectory, commonRoot));
  if (!managed) return commonRoot || root;

  // Prefer the user's source folder even when this linked worktree's Git
  // database was originally created under Sweetiebot's managed directory.
  const remote = await run(['-C', root, 'remote', 'get-url', 'origin']).catch(() => '');
  const match = remote.match(/^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (match) {
    for (const candidate of [path.join(githubDirectory, match[1], match[2]), path.join(githubDirectory, match[2])]) {
      const candidateRemote = await run(['-C', candidate, 'remote', 'get-url', 'origin']).catch(() => '');
      const identity = value => value.replace(/\.git\/?$/, '').replace(/^git@github\.com:/, 'https://github.com/')
        .replace(/^ssh:\/\/git@github\.com\//, 'https://github.com/').replace(/\/$/, '').toLowerCase();
      if (candidateRemote && identity(candidateRemote) === identity(remote)) return await fs.realpath(candidate);
    }
  }
  if (commonRoot && !inside(baseDirectory, commonRoot)) return commonRoot;
  throw new Error('Cannot locate this repository’s original checkout under ~/GitHub. Its independent checkout was preserved.');
}

function checkedOutMain(listing) {
  return worktreeLocations(listing).get('main') || null;
}

async function registeredMain(original, run, io) {
  const registered = checkedOutMain(await run(['-C', original, 'worktree', 'list', '--porcelain', '-z']));
  if (!registered) return null;
  const existing = await io.realpath(registered);
  const commonDir = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const [originalGit, existingGit, branch] = await Promise.all([
    run(['-C', original, ...commonDir]),
    run(['-C', existing, ...commonDir]),
    run(['-C', existing, 'branch', '--show-current'])
  ]);
  if (existingGit !== originalGit || branch !== 'main') {
    throw new Error('The registered main checkout changed. Retry opening shared main.');
  }
  return existing;
}

async function openMainAlongsideTopic(original, baseDirectory, run, io) {
  const common = await io.realpath(await run(['-C', original, 'rev-parse', '--path-format=absolute', '--git-common-dir']));
  const lock = path.join(common, 'sweetiebot-main-checkout.lock');
  // Workbench windows can run in different extension hosts. Wait for the
  // first checkout to finish populating its files before reusing it.
  for (let attempt = 0; attempt < 120; attempt++) {
    const lease = await workspaceLease(io, lock, isAlive);
    if (lease) {
      try { return await ensureLinkedMain(original, baseDirectory, run, io); }
      finally {
        await lease.close();
        await io.rm(lock, { force: true });
      }
    }
    await pause(250);
  }
  throw new Error('Shared main is still being prepared. Retry opening it.');
}

async function ensureLinkedMain(original, baseDirectory, run, io) {
  const existing = await registeredMain(original, run, io);
  if (existing) return existing;
  const name = path.basename(original);
  const directory = await createWorkspaceDirectory(baseDirectory, name, io, { branch: 'main' });
  const destination = path.join(directory, name);
  const manifest = path.join(directory, '.sweetiebot-workspace.json');
  try {
    await io.writeFile(manifest, JSON.stringify({
      version: 1, kind: 'main-worktree', repositories: [name]
    }, null, 2) + '\n');
    await run(['-C', original, 'worktree', 'add', '--', destination, 'main']);
    return await io.realpath(destination);
  } catch (error) {
    const winner = await registeredMain(original, run, io).catch(() => null);
    // A failed Git checkout can leave files or a registration for recovery.
    // Remove our reservation only when no checkout directory was created.
    if (await io.lstat(destination).then(() => false, err => err.code === 'ENOENT')) {
      await io.rm(manifest, { force: true }).catch(() => {});
      await io.rmdir(directory).catch(() => {});
    }
    if (winner && winner !== await io.realpath(destination).catch(() => destination)) return winner;
    throw error;
  }
}

async function mainRoot(root, options = {}) {
  const run = options.run || git;
  const io = options.io || fs;
  const baseDirectory = options.baseDirectory || independentWorkspaceParent();
  const original = await originalRepository(root, options);
  const maintenance = { vscode: options.vscode, throwOnBusy: false };
  const branch = await run(['-C', original, 'branch', '--show-current']);
  if (branch === 'main') return original;
  if (branch) {
    if (options.allowLinkedMain) return openMainAlongsideTopic(original, baseDirectory, run, io);
    const error = new Error('The original source folder is on ' + branch + '. Move that topic to its own worktree before opening shared main; its files and index were preserved.');
    error.code = 'SWEETIEBOT_ORIGINAL_ON_TOPIC';
    throw error;
  }
  // Do not abandon a detached original containing private commits.
  try { await run(['-C', original, 'merge-base', '--is-ancestor', 'HEAD', 'refs/heads/main']); }
  catch (error) {
    if (!options.allowLinkedMain || (error.code ?? error.status) !== 1) throw error;
    return openMainAlongsideTopic(original, baseDirectory, run, io);
  }
  const existing = checkedOutMain(await run(['-C', original, 'worktree', 'list', '--porcelain', '-z']));
  if (existing && await io.realpath(existing) !== original) {
    if (!inside(baseDirectory, existing)) throw new Error('Main is checked out in another source folder; its checkout was preserved.');
    const moved = await withCheckoutMaintenance([existing, original], async () => {
      if (await run(['-C', existing, 'status', '--porcelain']))
        throw new Error('The managed main checkout has pending edits. Preserve them before reconnecting main to the original source folder.');
      const head = await run(['-C', existing, 'rev-parse', 'HEAD']);
      const directory = await run(['-C', existing, 'rev-parse', '--absolute-git-dir']);
      const receipt = path.join(directory, MAIN_RETURN);
      if (await run(['-C', existing, 'branch', '--show-current']) !== 'main' ||
          await run(['-C', existing, 'status', '--porcelain']))
        throw new Error('Main changed while preparing its return; retry the operation.');
      await run(['-C', existing, 'switch', '--detach']);
      try {
        const headStamp = (await io.stat(path.join(directory, 'HEAD'))).mtimeMs;
        await io.writeFile(receipt, JSON.stringify({version: 1, root: await io.realpath(existing),
          destination: original, head, headStamp}) + '\n', {mode: 0o600});
        await run(['-C', original, 'switch', 'main']);
        return true;
      } catch (error) {
        await run(['-C', existing, 'switch', 'main']).catch(() => {});
        await io.rm(receipt, {force: true}).catch(() => {});
        throw error;
      }
    }, maintenance);
    if (moved) return original;
    const stillShared = await registeredMain(original, run, io);
    if (stillShared) return stillShared;
    throw new Error('Main moved while opening the checkout. Retry opening shared main.');
  }
  if (!await withCheckoutMaintenance(original, async () => {
    await run(['-C', original, 'switch', 'main']);
    return true;
  }, maintenance)) throw new Error('The original checkout is in use. Close its window before returning it to main.');
  return original;
}

async function openFolders(vscode, folders, { forceNewWindow = false,
  baseDirectory = independentWorkspaceParent(), io = fs, kind = 'shared-main',
  branch = 'main', prepare = async () => ({}) } = {}) {
  const workspace = vscode.workspace.workspaceFile;
  const reuse = !forceNewWindow && workspace?.scheme === 'file';
  const directory = reuse ? path.dirname(workspace.fsPath)
    : await createWorkspaceDirectory(baseDirectory, path.basename(folders[0].path), io, { branch });
  const target = reuse ? workspace.fsPath : path.join(directory, workspaceFileName(directory));
  let handoff, editors, editorTransition;
  try {
    return await withWindowOpening(vscode, folders.map(folder => folder.path), target, async dispatch => {
      ({ handoff, editors, editorTransition } = await prepare(target));
      if (!reuse) {
        const contents = JSON.stringify({ folders }, null, 2) + '\n';
        await io.writeFile(target, contents);
        await io.writeFile(path.join(directory, '.sweetiebot-workspace.json'), JSON.stringify({
          version: 1, kind, repositories: [], workspaceFileContents: contents
        }, null, 2) + '\n');
        if (editors?.length) await vscode.commands.executeCommand('sweetiebot.editorHandoff.save', target, editors);
      }
      if (handoff) await vscode.commands.executeCommand('sweetiebot.codexHandoff.save', { workspace: target, plan: handoff });
      if (reuse) {
        // Leave unchanged leading/trailing roots in place to avoid unnecessary
        // extension-host restarts when replacing a later root.
        const current = vscode.workspace.workspaceFolders;
        const same = (before, after) => before?.uri.scheme === 'file' &&
          before.uri.fsPath === after.path && before.name === after.name;
        let first = 0, last = 0;
        while (first < current.length && first < folders.length && same(current[first], folders[first])) first++;
        while (last < current.length - first && last < folders.length - first &&
            same(current[current.length - last - 1], folders[folders.length - last - 1])) last++;
        const accepted = await dispatch(() => vscode.workspace.updateWorkspaceFolders(first,
          current.length - first - last,
          ...folders.slice(first, folders.length - last).map(folder => ({ uri: vscode.Uri.file(folder.path), name: folder.name }))));
        if (!accepted) throw new Error('VS Code could not update this workspace’s folders.');
      } else {
        await dispatch(() => vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target),
          forceNewWindow ? { forceNewWindow: true } : { forceReuseWindow: true }));
      }
      await editorTransition?.commit?.().catch(error =>
        console.warn('Sweetiebot could not close the original editors:', error.message));
      return { directory, target, folders };
    }, { newWindow: forceNewWindow });
  } catch (error) {
    await editorTransition?.cancel?.().catch(() => {});
    if (handoff) await vscode.commands.executeCommand('sweetiebot.codexHandoff.clear', target).catch(() => {});
    if (!reuse) {
      if (editors?.length) await vscode.commands.executeCommand('sweetiebot.editorHandoff.save', target).catch(() => {});
      await io.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

async function openSharedMainWorkspace(vscode, options = {}) {
  await assertWindowOwnership(vscode);
  const run = options.run || git;
  const folders = [];
  for (const folder of vscode.workspace.workspaceFolders || []) {
    if (folder.uri.scheme !== 'file') throw new Error('Shared main requires local Git folders.');
    const location = await fs.realpath(folder.uri.fsPath);
    const root = await fs.realpath(await run(['-C', location, 'rev-parse', '--show-toplevel']));
    const main = await mainRoot(root, { ...options, allowLinkedMain: true, vscode });
    folders.push({ path: path.join(main, path.relative(root, location)), name: folder.name });
  }
  if (!folders.length) throw new Error('Open a local Git workspace first.');
  return openFolders(vscode, folders, { ...options, forceNewWindow: options.forceNewWindow !== false });
}

async function replaceRepository(vscode, root, destination, options) {
  const run = options.run || git;
  let replaced = false;
  const folders = await Promise.all((vscode.workspace.workspaceFolders || []).map(async folder => {
    const folderRoot = folder.uri.scheme === 'file'
      ? await run(['-C', folder.uri.fsPath, 'rev-parse', '--show-toplevel']).catch(() => '') : '';
    const [location, canonicalRoot] = folderRoot ? await Promise.all([
      fs.realpath(folder.uri.fsPath), fs.realpath(folderRoot)
    ]) : [folder.uri.fsPath, ''];
    if (canonicalRoot !== root) return { path: folder.uri.fsPath, name: folder.name };
    replaced = true;
    return { path: path.join(destination, path.relative(root, location)), name: folder.name };
  }));
  if (!replaced) throw new Error('Open the selected repository as a workspace folder before switching worktrees.');
  return duringEditorCheckoutSwitch(vscode, async () => {
    return openFolders(vscode, folders, { ...options, async prepare(target) {
      const handoff = await options.prepare?.(target);
      // Only an explicitly created topic receives the draft accompanying its
      // pending edits. Ordinary navigation (especially shared main) restores
      // the destination's own draft instead of copying another window's text.
      await require('./commit-drafts').preserveCommitDraft(vscode, root,
        options.transferCommitDraft ? destination : undefined, options.commitDraftValue);
      const editorTransition = {};
      const editors = await moveRepositoryEditors(vscode, root, destination, { transition: editorTransition });
      return { handoff, editors, editorTransition };
    } });
  });
}

async function capturePendingFiles(root, run) {
  // Git's text hunks can contain non-UTF-8 bytes even with --binary.
  const patchOptions = { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 };
  const patch = (await exec('git', ['-C', root, 'diff', '--binary', 'HEAD', '--'], patchOptions)).stdout;
  const names = (await run(['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  const files = [];
  for (const name of names) {
    const file = path.resolve(root, name);
    if (!inside(root, file)) throw new Error('Invalid untracked path during Codex handoff.');
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('Codex handoff preserves source symlinks and special files in their original checkout.');
    files.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  const head = await run(['-C', root, 'rev-parse', 'HEAD']);
  const ref = await run(['-C', root, 'symbolic-ref', 'HEAD']);
  const index = (await exec('git', ['-C', root, 'diff', '--cached', '--binary', 'HEAD', '--'], patchOptions)).stdout;
  // Cleanup needs both paths of a rename, including the deleted preimage.
  const tracked = (await run(['-C', root, 'diff', '--no-renames', '--name-only', '-z', 'HEAD', '--']))
    .split('\0').filter(Boolean);
  const staged = (await run(['-C', root, 'diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD', '--']))
    .split('\0').filter(Boolean);
  return { patch, files, head, ref, index, tracked: [...new Set([...tracked, ...staged])] };
}

async function backupPendingFiles(root, directory, snapshot) {
  if (!snapshot.patch.length && !snapshot.index.length && !snapshot.files.length) return null;
  const recovery = path.join(directory, '.sweetiebot-handoff-backup');
  await fs.mkdir(recovery, { mode: 0o700 });
  await fs.writeFile(path.join(recovery, 'worktree.patch'), snapshot.patch, { mode: 0o600, flag: 'wx' });
  await fs.writeFile(path.join(recovery, 'index.patch'), snapshot.index, { mode: 0o600, flag: 'wx' });
  await fs.writeFile(path.join(recovery, 'snapshot.json'), JSON.stringify({
    head: snapshot.head, ref: snapshot.ref, tracked: snapshot.tracked, files: snapshot.files
  }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  for (const file of snapshot.files) {
    const target = path.join(recovery, 'files', file.name);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.copyFile(path.join(root, file.name), target, require('node:fs').constants.COPYFILE_EXCL);
    await fs.chmod(target, 0o600);
  }
  return recovery;
}

// A dirty file may have been committed only on the source topic. Seed its
// preimage when main has no such path, so its pending edit can travel alone.
async function seedMissingPreimages(root, destination, snapshot) {
  if (!snapshot.tracked.length) return;
  const staged = new Set((await exec('git', ['-C', root, 'diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD', '--'])).stdout.split('\0').filter(Boolean));
  for (const name of snapshot.tracked) {
    const source = (await exec('git', ['-C', root, 'ls-tree', '-z', snapshot.head, '--', name])).stdout;
    if (!source) continue; // A newly added file already has an addition patch.
    const target = (await exec('git', ['-C', destination, 'ls-tree', '-z', 'HEAD', '--', name])).stdout;
    if (target) continue;
    const match = /^(100644|100755) blob ([0-9a-f]+)\t/.exec(source);
    if (!match) throw new Error('Cannot transfer a missing non-regular tracked file; source files were preserved.');
    const file = path.resolve(destination, name);
    if (!inside(destination, file)) throw new Error('Invalid tracked path during checkout handoff.');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const { stdout } = await exec('git', ['-C', root, 'cat-file', 'blob', match[2]],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
    await fs.writeFile(file, stdout, { flag: 'wx', mode: match[1] === '100755' ? 0o755 : 0o644 });
    // Only paths already staged by the user get a staged preimage.
    if (staged.has(name)) await exec('git', ['-C', destination, 'update-index', '--add', '--cacheinfo', match[1], match[2], name]);
  }
}

async function copyPendingFiles(root, destination, directory, snapshot) {
  await seedMissingPreimages(root, destination, snapshot);
  for (const { name } of snapshot.files) {
    if (await fs.lstat(path.join(destination, name)).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    })) throw new Error('A pending file already exists in the destination; the source files were preserved.');
  }
  if (snapshot.patch.length) {
    const patchFile = path.join(directory, '.sweetiebot-handoff.patch');
    try {
      await fs.writeFile(patchFile, snapshot.patch, { mode: 0o600, flag: 'wx' });
      await exec('git', ['-C', destination, 'apply', '--binary', patchFile]);
    } finally { await fs.rm(patchFile, { force: true }); }
  }
  if (snapshot.index.length) {
    const patchFile = path.join(directory, '.sweetiebot-handoff-index.patch');
    try {
      await fs.writeFile(patchFile, snapshot.index, { mode: 0o600, flag: 'wx' });
      await exec('git', ['-C', destination, 'apply', '--cached', '--binary', patchFile]);
    } finally { await fs.rm(patchFile, { force: true }); }
  }
  for (const file of snapshot.files) {
    const source = path.join(root, file.name);
    const before = await fs.lstat(source);
    if (!before.isFile() || before.size !== file.size || before.mtimeMs !== file.mtimeMs) {
      throw new Error('A pending file changed during checkout handoff; the original files were preserved.');
    }
    const target = path.join(destination, file.name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target, require('node:fs').constants.COPYFILE_EXCL);
  }
}

async function removeTransferredFiles(root, destination, directory, snapshot, run, beforeCleanup) {
  // Validate both copies before removing anything. A changed source or index
  // belongs to the user and must stay in place, even if copying succeeded.
  const { patch, index, ...current } = await capturePendingFiles(root, run);
  const { patch: originalPatch, index: originalIndex, ...original } = snapshot;
  if (!patch.equals(originalPatch) || !index.equals(originalIndex) ||
      !isDeepStrictEqual(current, original)) {
    throw new Error('Source files or staging changed during checkout handoff; both checkouts were preserved.');
  }
  const patchFile = path.join(directory, '.sweetiebot-handoff-verify.patch');
  if (snapshot.patch.length) {
    try {
      await fs.writeFile(patchFile, snapshot.patch, { mode: 0o600, flag: 'wx' });
      await exec('git', ['-C', destination, 'apply', '--reverse', '--check', '--binary', patchFile]);
    } finally { await fs.rm(patchFile, { force: true }); }
  }
  if (snapshot.index.length) {
    const indexPatch = path.join(directory, '.sweetiebot-handoff-index-verify.patch');
    try {
      await fs.writeFile(indexPatch, snapshot.index, { mode: 0o600, flag: 'wx' });
      await exec('git', ['-C', destination, 'apply', '--cached', '--reverse', '--check', '--binary', indexPatch]);
    } finally { await fs.rm(indexPatch, { force: true }); }
  }
  for (const file of snapshot.files) {
    const source = path.join(root, file.name);
    const target = path.join(destination, file.name);
    const targetStat = await fs.lstat(target);
    if (!targetStat.isFile() || !(await fs.readFile(source)).equals(await fs.readFile(target))) {
      throw new Error('A transferred file differs from its source; both checkouts were preserved.');
    }
  }
  beforeCleanup();
  // Remove only transferred tracked paths, including their old staged entries.
  // The destination retains the original staging; unrelated source paths are untouched.
  if (snapshot.tracked.length) {
    await exec('git', ['-C', root, '--literal-pathspecs', 'restore', '--source=' + snapshot.head,
      '--staged', '--worktree', '--', ...snapshot.tracked]);
  }
  for (const file of snapshot.files) {
    const source = path.join(root, file.name);
    const stat = await fs.lstat(source);
    if (!stat.isFile() || stat.size !== file.size || stat.mtimeMs !== file.mtimeMs ||
        !(await fs.readFile(source)).equals(await fs.readFile(path.join(destination, file.name)))) {
      throw new Error('A source file changed during cleanup; its remaining changes were preserved.');
    }
    await fs.unlink(source);
  }
}

async function finishFileTransfer(vscode, destination, gitDirectory, workspace, run = git) {
  if (!workspace) return;
  const receipt = path.join(gitDirectory, FILE_TRANSFER);
  const read = file => fs.readFile(file, 'utf8').then(JSON.parse);
  const transfer = await read(receipt).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!transfer || transfer.workspace !== await fs.realpath(workspace) ||
      !await waitForWindowActivation(vscode, destination, workspace)) return;

  // Keep the receipt available if VS Code terminates the extension host
  // during cleanup. The receiving host can reclaim an abandoned lease.
  const lock = receipt + '.lock';
  const deadline = Date.now() + 5000;
  let lease;
  do {
    lease = await workspaceLease(fs, lock, isAlive);
    if (lease) break;
    if (!await fs.stat(receipt).catch(() => null)) return;
    await pause(100);
  } while (Date.now() < deadline);
  if (!lease) return;
  const directory = path.dirname(destination);
  const recovery = path.join(directory, '.sweetiebot-handoff-backup');
  try {
    if (!await fs.stat(receipt).catch(() => null)) return;
    const { source, branch } = transfer;
    const [sourceGit, sourceCommon, destinationCommon, destinationRef] = await Promise.all([
      run(['-C', source, 'rev-parse', '--absolute-git-dir']),
      run(['-C', source, 'rev-parse', '--path-format=absolute', '--git-common-dir']),
      run(['-C', destination, 'rev-parse', '--path-format=absolute', '--git-common-dir']),
      run(['-C', destination, 'symbolic-ref', 'HEAD'])
    ]);
    if (sourceGit === gitDirectory || sourceCommon !== destinationCommon ||
        destinationRef !== 'refs/heads/' + branch) {
      throw new Error('The checkout changed during the file handoff.');
    }
    const [metadata, patch, index] = await Promise.all([
      read(path.join(recovery, 'snapshot.json')),
      fs.readFile(path.join(recovery, 'worktree.patch')),
      fs.readFile(path.join(recovery, 'index.patch'))
    ]);
    const paths = new Set([...metadata.tracked, ...metadata.files.map(file => file.name)]);
    await removeTransferredFiles(source, destination, directory, { ...metadata, patch, index }, run, () => {
      assertSavedRepositoryDocuments(vscode, source);
      assertPeerEditorsSaved(sourceGit, paths);
    });
    await notifyTransferredWorktree(sourceGit, paths)
      .catch(error => console.warn('Sweetiebot could not notify shared worktree windows:', error.message));
  } catch (error) {
    error.message += ' A recovery copy is saved in ' + recovery + '.';
    throw error;
  } finally {
    await fs.rm(receipt, { force: true });
    await lease.close();
    await fs.rm(lock, { force: true });
  }
}

// An unidentified Codex thread may still be running. Keep its window, workspace,
// editors and files intact, and open only the selected checkout alongside it.
// The ordinary ownership registry still reserves the destination.
async function openAfterCodexIdentityTimeout(vscode, destination, options, pendingEdits = false) {
  const result = await openFolders(vscode, [{ path: destination, name: path.basename(destination) }], {
    ...options, forceNewWindow: true, prepare: async () => ({})
  });
  void vscode.window?.showWarningMessage?.(
    'Codex chat identification timed out. Opened the selected branch in a separate window; ' +
    'the original chat and checkout were preserved.' +
    (pendingEdits ? ' Pending edits remain in the original checkout and were not moved.' : ''));
  return result;
}

async function switchRepository(vscode, root, destination, options) {
  let handoff;
  try {
    return await replaceRepository(vscode, root, destination, {
      ...options, forceNewWindow: false, transferCommitDraft: false,
      async prepare() {
        await saveRepositoryDocuments(vscode, root);
        handoff = await prepareCodexHandoff(vscode, root);
        return handoff && { ...handoff, destination };
      }
    });
  } catch (error) {
    if (error.code === 'SWEETIEBOT_CODEX_IDENTITY_TIMEOUT' && !handoff) {
      return openAfterCodexIdentityTimeout(vscode, destination, options);
    }
    if (handoff) await vscode.commands.executeCommand('sweetiebot.codex.resumeWorkspaceHandoff',
      { ...handoff, destination: root }).catch(() => {});
    throw error;
  }
}

// The branch picker's final fallback uses this path when its Git registry
// shows an occupied worktree. Never call ordinary checkout in that case.
async function routeExistingBranchWorktree(vscode, repository, destination, options = {}) {
  if (!repository.rootUri?.fsPath) return false;
  await assertWindowOwnership(vscode);
  const root = await fs.realpath(repository.rootUri.fsPath);
  const existing = await fs.realpath(destination).catch(() => null);
  if (!existing) return false;
  if (options.branch) {
    // Another window may have changed the registry after the first lookup.
    // Never route to a path without revalidating the selected branch in Git.
    const run = options.run || git;
    const registered = worktreeLocations(await run(['-C', root, 'worktree', 'list', '--porcelain', '-z']))
      .get(options.branch);
    if (!registered || await fs.realpath(registered).catch(() => null) !== existing
        || await run(['-C', existing, 'branch', '--show-current']).catch(() => '') !== options.branch) {
      return false;
    }
  }
  if (root === existing) return true;
  if (!vscode.workspace?.workspaceFolders?.length) return false;
  await switchRepository(vscode, root, existing, options);
  return true;
}

async function routeBranch(vscode, repository, { branch, create = false, adoptExisting = false, start,
  forkScript, source, expectedHead, expectedTip, ...options } = {}) {
  const started = performance.now();
  const run = options.run || git;
  if (!repository.rootUri?.fsPath || !branch || !vscode.workspace?.workspaceFolders?.length) return false;
  await assertWindowOwnership(vscode);
  const root = await fs.realpath(repository.rootUri.fsPath);
  if (!Object.hasOwn(options, 'commitDraftValue') && typeof repository.inputBox?.value === 'string')
    options.commitDraftValue = repository.inputBox.value;
  await require('./commit-drafts').preserveCommitDraft(vscode, root, undefined, options.commitDraftValue);
  let original = await originalRepository(root, options);
  const current = await run(['-C', root, 'branch', '--show-current']);
  if (branch === 'main') {
    const main = await mainRoot(root, { ...options, allowLinkedMain: true, vscode });
    if (root === main && current === 'main') return true;
    await switchRepository(vscode, root, main, options);
    return true;
  }
  if (!create && current === branch) return true;
  if (!create && !adoptExisting && root !== original) {
    // A legacy clone has an independent Git database. Use its own worktree
    // registry for branch navigation, not the canonical checkout's records.
    // Otherwise the fallback checkout rejects an already-occupied branch.
    const common = await Promise.all([root, original].map(directory =>
      run(['-C', directory, 'rev-parse', '--path-format=absolute', '--git-common-dir'])));
    if (common[0] !== common[1]) original = root;
  }
  if ((create || adoptExisting) && root !== original) {
    const common = await Promise.all([root, original].map(directory =>
      run(['-C', directory, 'rev-parse', '--path-format=absolute', '--git-common-dir'])));
    // Legacy independent clones have their own refs and pending title jobs.
    if (common[0] !== common[1]) original = root;
  }
  await run(['-C', original, 'check-ref-format', '--branch', branch]);
  // Reopening an existing topic must use its existing files, including edits.
  const worktrees = worktreeLocations(await run(['-C', original, 'worktree', 'list', '--porcelain', '-z']));
  const registeredDestination = worktrees.get(branch);
  // GitHub retains its normal fetch/checkout flow for branches without a
  // worktree. An occupied branch must follow this window's handoff instead.
  if (options.existingOnly && !registeredDestination) return false;
  if (registeredDestination && adoptExisting) throw new Error('The new stacked branch already has a worktree.');
  if (registeredDestination && !create) {
    return routeExistingBranchWorktree(vscode, repository, registeredDestination, { ...options, branch });
  }
  let tracking;
  if (!create && !await run(['-C', original, 'show-ref', '--verify', '--hash', 'refs/heads/' + branch]).catch(() => '')) {
    tracking = 'refs/remotes/' + (options.remote || 'origin') + '/' + branch;
    if (!await run(['-C', original, 'show-ref', '--verify', '--hash', tracking]).catch(() => '')) return false;
  }
  const baseDirectory = options.baseDirectory || independentWorkspaceParent();
  const directory = await createWorkspaceDirectory(baseDirectory, path.basename(original), fs, { branch });
  const destination = path.join(directory, path.basename(original));
  let added = false;
  let opened = false;
  let handoff;
  let recovery;
  let destinationGit;
  try {
    let phase = performance.now();
    // File ownership follows New Branch even when no Codex chat is open.
    await saveRepositoryDocuments(vscode, root);
    const pendingFiles = create ? await capturePendingFiles(root, run) : null;
    if (expectedTip && (pendingFiles?.head !== expectedTip || pendingFiles?.ref !== expectedHead)) {
      throw new Error('The parent branch changed while preparing the stacked checkout.');
    }
    const paths = new Set(pendingFiles ? [...pendingFiles.tracked, ...pendingFiles.files.map(file => file.name)] : []);
    const gitDirectory = paths.size ? await run(['-C', root, 'rev-parse', '--absolute-git-dir']) : null;
    const assertEditorsSaved = () => {
      assertSavedRepositoryDocuments(vscode, root);
      if (gitDirectory) assertPeerEditorsSaved(gitDirectory, paths);
    };
    if (pendingFiles) {
      assertEditorsSaved();
      recovery = await backupPendingFiles(root, directory, pendingFiles);
    }
    prepared.timing('Save and back up pending edits', phase);
    phase = performance.now();
    const args = ['-C', original, 'worktree', 'add'];
    if (create && !adoptExisting) args.push('-b', branch);
    if (tracking) args.push('--track', '-b', branch);
    args.push('--', destination, tracking || (create && !adoptExisting ? (start || 'main') : branch));
    if (create && forkScript) {
      if (expectedHead && await run(['-C', root, 'symbolic-ref', 'HEAD']) !== expectedHead) {
        throw new Error('The active branch changed while preparing the new branch.');
      }
      // Pending main title jobs and fork subscriptions belong to the original
      // checkout. Validate the source above, then use that job owner's HEAD
      // for the helper's additional check under its repository lock.
      const ownerHead = await run(['-C', original, 'symbolic-ref', 'HEAD']);
      await exec(resolvePythonExecutable(), [forkScript, '--fork-worktree',
        source, branch, ownerHead, destination], { cwd: original, timeout: 120000 });
    } else {
      // Only ordinary new branches use standby slots. Pending-title forks,
      // stacked adoption and existing worktrees retain their original paths.
      const settings = prepared.config(vscode);
      const reused = create && !adoptExisting && settings.enabled &&
        vscode.workspace.isTrusted !== false && !options.run &&
        await prepared.consume(original, destination, branch, start, {
          base: baseDirectory, count: settings.count, run
        });
      if (!reused) await run(args);
      prepared.timing(reused ? 'Warm worktree adoption' : 'Cold worktree creation', phase);
    }
    added = true;
    if (expectedTip && await run(['-C', destination, 'rev-parse', 'HEAD']) !== expectedTip) {
      throw new Error('The stacked branch changed before pending edits could be transferred.');
    }
    phase = performance.now();
    const openedWorkspace = await replaceRepository(vscode, root, destination, {
      ...options, branch, forceNewWindow: false, transferCommitDraft: create,
      async prepare(target) {
        handoff = await prepareCodexHandoff(vscode, root);
        if (pendingFiles) await copyPendingFiles(root, destination, directory, pendingFiles);
        await fs.writeFile(path.join(directory, '.sweetiebot-workspace.json'), JSON.stringify({
          version: 1, kind: 'topic-worktree', repositories: [path.basename(original)]
        }, null, 2) + '\n');
        if (recovery) {
          destinationGit = await run(['-C', destination, 'rev-parse', '--absolute-git-dir']);
          const workspace = await fs.realpath(target).catch(async error => {
            if (error.code !== 'ENOENT') throw error;
            return path.join(await fs.realpath(path.dirname(target)), path.basename(target));
          });
          // Replacing the first workspace folder can restart the source host.
          // Leave the verified destination's activation enough information to finish.
          await fs.writeFile(path.join(destinationGit, FILE_TRANSFER),
            JSON.stringify({ source: root, branch, workspace }), { mode: 0o600, flag: 'wx' });
        }
        return handoff && { ...handoff, destination };
      }
    }).catch(async error => {
      if (error.code !== 'SWEETIEBOT_CODEX_IDENTITY_TIMEOUT' || handoff) throw error;
      // The worktree already exists. Register it for managed cleanup but do
      // not copy or remove pending files while the source chat may be active.
      await fs.writeFile(path.join(directory, '.sweetiebot-workspace.json'), JSON.stringify({
        version: 1, kind: 'topic-worktree', repositories: [path.basename(original)]
      }, null, 2) + '\n');
      return openAfterCodexIdentityTimeout(vscode, destination, { ...options, branch }, Boolean(recovery));
    });
    opened = true;
    // In VS Code, the active workspace observer owns cleanup. The outgoing
    // extension host may still run briefly after its first folder changes.
    if (destinationGit && !sharedMainObservers.has(vscode)) {
      await finishFileTransfer(vscode, destination, destinationGit, openedWorkspace.target, run);
    }
    prepared.timing('Workspace handoff request', phase);
    prepared.timing('Branch routing total', started);
    return true;
  } catch (error) {
    if (!opened) {
      if (destinationGit) await fs.rm(path.join(destinationGit, FILE_TRANSFER), { force: true }).catch(() => {});
      if (handoff) {
        await vscode.commands.executeCommand('sweetiebot.codex.resumeWorkspaceHandoff',
          { ...handoff, destination: root }).catch(() => {});
      }
      if (recovery) error.message += ' A recovery copy is saved in ' + recovery + '.';
    }
    if (!added && !recovery && !error.preservePrepared) await fs.rmdir(directory).catch(() => {});
    throw error;
  }
}

async function reconnectManagedMain(vscode, options = {}) {
  const run = options.run || git;
  const baseDirectory = options.baseDirectory || independentWorkspaceParent();
  if (vscode.workspace.workspaceFolders?.length !== 1) return false;
  const folder = vscode.workspace.workspaceFolders[0];
  if (folder.uri.scheme !== 'file' || !inside(baseDirectory, folder.uri.fsPath)) return false;
  const root = await run(['-C', folder.uri.fsPath, 'rev-parse', '--show-toplevel']);
  const branch = await run(['-C', root, 'branch', '--show-current']);
  if (branch !== 'main') {
    if (branch) return false;
    const directory = await run(['-C', root, 'rev-parse', '--absolute-git-dir']);
    const receipt = await fs.readFile(path.join(directory, MAIN_RETURN), 'utf8')
      .then(text => { try { return JSON.parse(text); } catch { return null; } }, () => null);
    if (receipt?.version !== 1 || receipt.root !== await fs.realpath(root) ||
        receipt.head !== await run(['-C', root, 'rev-parse', 'HEAD']) ||
        receipt.headStamp !== (await fs.stat(path.join(directory, 'HEAD'))).mtimeMs ||
        receipt.destination !== await originalRepository(root, options)) return false;
  }
  let main;
  try { main = await mainRoot(root, { ...options, vscode }); }
  catch (error) {
    if (error.code === 'SWEETIEBOT_ORIGINAL_ON_TOPIC') return false;
    throw error;
  }
  if (await fs.realpath(root) === main) return false;
  if (await run(['-C', root, 'status', '--porcelain'])) {
    throw new Error('This old main checkout has separate pending edits. Reconnect it after preserving those edits in the original repo.');
  }
  const sha = await run(['-C', root, 'rev-parse', 'HEAD']);
  const unfinished = await run(['-C', root, 'log', '--format=%s', '--extended-regexp',
    '--grep=^(placeholder_[0-9a-f]{16}|💭 Generate local commit message \\[[0-9a-f]{16}\\])$', sha]);
  if (unfinished) throw new Error('This main checkout is still finalizing a commit. It will reconnect after finalization.');
  // Compare with the actual shared main checkout, never the legacy clone's
  // own main ref: that independent ref can contain unpublished commits.
  try { await run(['-C', main, 'merge-base', '--is-ancestor', sha, 'HEAD']); }
  catch { throw new Error('This old main checkout has separate commits. Preserve them before reconnecting.'); }
  await switchRepository(vscode, root, main, options);
  return true;
}

async function recordDeletedBranchReturn(repository, branch, defaultBranch) {
  if (defaultBranch !== 'main' || !branch || !repository.rootUri?.fsPath) return;
  const root = await fs.realpath(repository.rootUri.fsPath);
  if (await git(['-C', root, 'branch', '--show-current'])) return;
  if ((await git(['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + branch]))
      .split('\n').includes('refs/heads/' + branch)) return;
  const directory = await git(['-C', root, 'rev-parse', '--absolute-git-dir']);
  const head = await git(['-C', root, 'rev-parse', 'HEAD']);
  const headStamp = (await fs.stat(path.join(directory, 'HEAD'))).mtimeMs;
  const receipt = path.join(directory, DELETION_RETURN);
  const temporary = receipt + '.' + require('node:crypto').randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify({
      version: 1, root, branch, head, headStamp, initiatorPid: process.pid
    }), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, receipt);
  } finally { await fs.rm(temporary, {force: true}); }
}

async function reconnectDeletedBranch(vscode, options = {}) {
  const run = options.run || git;
  for (const folder of vscode.workspace.workspaceFolders || []) {
    if (folder.uri.scheme !== 'file') continue;
    const location = await run(['-C', folder.uri.fsPath, 'rev-parse', '--show-toplevel']).catch(() => null);
    if (!location) continue;
    const root = await fs.realpath(location);
    const directory = await run(['-C', root, 'rev-parse', '--absolute-git-dir']);
    const receipt = await fs.readFile(path.join(directory, DELETION_RETURN), 'utf8')
      .then(text => { try { return JSON.parse(text); } catch { return null; } }, () => null);
    if (receipt?.version !== 1 || receipt.root !== root || typeof receipt.branch !== 'string'
        || !/^[a-f0-9]{40,64}$/i.test(receipt.head || '')) continue;
    if (receipt.initiatorPid === options.ignorePid) continue;
    if (await run(['-C', root, 'branch', '--show-current'])
        || await run(['-C', root, 'rev-parse', 'HEAD']) !== receipt.head
        || (await fs.stat(path.join(directory, 'HEAD'))).mtimeMs !== receipt.headStamp
        || await run(['-C', root, 'status', '--porcelain', '--untracked-files=all'])) continue;
    if ((await run(['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + receipt.branch]))
        .split('\n').includes('refs/heads/' + receipt.branch)) continue;
    return routeBranch(vscode, {rootUri: {fsPath: root}}, {...options, branch: 'main'});
  }
  return false;
}

function registerSharedMain(vscode, context) {
  sharedMainObservers.add(vscode);
  prepared.registerPreparedWorktrees(vscode, context);
  let running = false, again = false;
  const watchers = new Map();
  const trackEditors = registerWorktreeEditors(vscode, context);
  let disposed = false;
  const observe = async () => {
    const locations = new Map();
    for (const folder of vscode.workspace.workspaceFolders || []) {
      if (folder.uri.scheme !== 'file') continue;
      const repository = await git(['-C', folder.uri.fsPath, 'rev-parse', '--absolute-git-dir', '--show-toplevel'])
        .then(output => output.split('\n'), () => []);
      const [directory, root] = repository;
      if (disposed) return;
      if (!directory || !root) continue;
      locations.set(root, directory);
      if (watchers.has(directory)) continue;
      const watcher = require('node:fs').watch(directory, {persistent: false}, (_, name) => {
        if (String(name) === DELETION_RETURN) void reconnect();
        if (String(name) === TRANSFER_NOTICE) {
          void refreshTransferredWorktree(vscode, root, directory)
            .catch(error => console.warn('Sweetiebot could not refresh the transferred worktree:', error.message));
        }
      });
      watcher.on('error', () => { watcher.close(); watchers.delete(directory); });
      watchers.set(directory, watcher);
    }
    const directories = new Set(locations.values());
    for (const [directory, watcher] of watchers) {
      if (!directories.has(directory)) { watcher.close(); watchers.delete(directory); }
    }
    trackEditors(locations);
    const workspace = vscode.workspace.workspaceFile;
    if (workspace?.scheme === 'file') {
      await Promise.all([...locations].map(([root, directory]) =>
        finishFileTransfer(vscode, root, directory, workspace.fsPath)));
    }
  };
  const reconnect = async () => {
    if (running) { again = true; return; }
    running = true;
    try {
      await observe();
      if (!await reconnectDeletedBranch(vscode, {ignorePid: process.pid})) await reconnectManagedMain(vscode);
    }
    catch (error) { vscode.window.showWarningMessage('Sweetiebot: ' + error.message); }
    finally {
      running = false;
      if (again) { again = false; queueMicrotask(() => void reconnect()); }
    }
  };
  // Saved main windows, including retired managed main checkouts, reconnect
  // to the same original source folder while keeping their window identity.
  setImmediate(() => void reconnect());
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void reconnect()));
  context.subscriptions.push({ dispose() {
    disposed = true;
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  } });
}

module.exports = { originalRepository, mainRoot, openSharedMainWorkspace, routeBranch,
  routeExistingBranchWorktree,
  reconnectManagedMain, registerSharedMain, recordDeletedBranchReturn, reconnectDeletedBranch };
