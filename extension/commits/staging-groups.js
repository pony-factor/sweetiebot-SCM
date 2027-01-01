'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const providerId = 'sweetiebot.stagingGroups';
const openDiffCommand = 'sweetiebot.openStagedGroupDiff';
const nativeBridgeKey = Symbol.for('sweetiebot.nativeStaging.v1');

async function git(root, args, index) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  delete env.GIT_INDEX_FILE;
  if (index) env.GIT_INDEX_FILE = index;
  return (await execute('git', ['-C', root, '--literal-pathspecs', ...args], {
    windowsHide: true, env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 120000
  })).stdout;
}

const split = buffer => buffer.toString('utf8').split('\0').filter(Boolean);
const equalPaths = (left, right) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

function parseEntries(raw) {
  const fields = split(raw);
  const entries = [];
  while (fields.length) {
    const metadata = fields.shift();
    const status = metadata.split(' ').pop();
    const paths = [fields.shift()];
    if (/^[RC]/.test(status)) paths.push(fields.shift());
    if (!metadata.startsWith(':') || paths.some(file => !file)) {
      throw new Error('Could not interpret the staged Git entries.');
    }
    entries.push({ paths, status, key: paths.join('\0') });
  }
  return entries;
}

async function snapshot(root, index) {
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).toString().trim();
  const branch = (await git(root, ['symbolic-ref', '--quiet', 'HEAD'])).toString().trim();
  const raw = await git(root, ['diff', '--cached', '--raw', '-z', '--abbrev=64',
    '--find-renames', '--no-relative', '--'], index);
  return { head, branch, raw, entries: parseEntries(raw) };
}

function sameSnapshot(a, b) {
  return a.head === b.head && a.branch === b.branch && a.raw.equals(b.raw);
}

async function ensureOrdinaryCommit(root) {
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG']) {
    const location = (await git(root, ['rev-parse', '--path-format=absolute',
      '--git-path', marker])).toString().trim();
    try {
      await fs.access(location);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error('Finish the current Git operation before committing a staging group.');
  }
  if ((await git(root, ['ls-files', '--unmerged', '-z'])).length) {
    throw new Error('Resolve index conflicts before committing a staging group.');
  }
}

// Work from the real index and Git's literal paths, not a possibly stale SCM view.
async function stageForEmptyGroups(root, expected, trackedOnly) {
  if (expected.entries.length) throw new Error('The staged changes changed; press Commit again.');
  return stageUnstagedFiles(root, expected, trackedOnly);
}

async function stageUnstagedFiles(root, expected, trackedOnly = false) {
  if (!sameSnapshot(expected, await snapshot(root))) {
    throw new Error('The branch or staged changes changed; press Commit again.');
  }
  await ensureOrdinaryCommit(root);
  const tracked = split(await git(root, ['diff', '--name-only', '--no-renames', '--no-relative', '-z', '--']));
  const untracked = trackedOnly ? [] :
    split(await git(root, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z']));
  // A file already in a stage must keep its exact index version.
  const existing = new Set(expected.entries.flatMap(entry => entry.paths));
  const paths = [...new Set([...tracked, ...untracked])].filter(file => !existing.has(file));
  if (!paths.length) return null;
  const index = (await git(root, ['rev-parse', '--path-format=absolute',
    '--git-path', 'index'])).toString().trim();
  const lockPath = index + '.lock';
  let lock;
  let temporary;
  try {
    try {
      lock = await fs.open(lockPath, 'wx');
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Git is busy; retry when its index is unlocked.');
      throw error;
    }
    await ensureOrdinaryCommit(root);
    if (!sameSnapshot(expected, await snapshot(root))) {
      throw new Error('The branch or staged changes changed; press Commit again.');
    }
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-smart-stage-'));
    const alternate = path.join(temporary, 'index');
    await fs.copyFile(index, alternate);
    // Lock the real index while Git stages only the candidate paths in a copy.
    // No partial or unexpected staging is written if validation fails.
    await git(root, ['add', '-A', '--', ...paths], alternate);
    const staged = await snapshot(root, alternate);
    const stagedKeys = new Set(staged.entries.map(entry => entry.key));
    if (staged.head !== expected.head || staged.branch !== expected.branch ||
        !equalPaths(new Set(staged.entries.flatMap(entry => entry.paths)), [...existing, ...paths]) ||
        expected.entries.some(entry => !stagedKeys.has(entry.key)) ||
        !sameSnapshot(expected, await snapshot(root))) {
      throw new Error(expected.entries.length
        ? 'Staged content changed during stage promotion. Review Source Control and retry.'
        : 'Staged content changed during Smart Commit; nothing was queued. Review Source Control and retry.');
    }
    await fs.copyFile(alternate, lockPath);
    await lock.close();
    await fs.rename(lockPath, index);
    lock = undefined;
    return staged;
  } finally {
    try {
      if (temporary) await fs.rm(temporary, { recursive: true, force: true });
    } finally {
      if (lock) {
        try { await lock.close(); }
        finally { await fs.unlink(lockPath); }
      }
    }
  }
}

// Build a temporary index from HEAD and the selected staged patch, not from
// working-tree files. The ordinary index already contains all staged blobs;
// after HEAD advances, the other groups remain staged without resetting it.
async function commitGroup(root, expected, files, message) {
  if (!files.length || !message.trim()) throw new Error('Select staged files and enter a message.');
  const selected = new Set(files);
  const expectedPaths = expected.entries.flatMap(entry => entry.paths);
  if (selected.size !== files.length || files.some(file => !expectedPaths.includes(file)) ||
      expected.entries.some(entry => entry.paths.some(file => selected.has(file)) &&
        !entry.paths.every(file => selected.has(file)))) {
    throw new Error('Select complete staged entries, including both sides of a rename.');
  }
  const index = (await git(root, ['rev-parse', '--path-format=absolute',
    '--git-path', 'index'])).toString().trim();
  const lockPath = index + '.lock';
  let lock;
  let temporary;
  try {
    try {
      lock = await fs.open(lockPath, 'wx');
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Git is busy; retry when its index is unlocked.');
      throw error;
    }
    await ensureOrdinaryCommit(root);
    if (!sameSnapshot(expected, await snapshot(root))) {
      throw new Error('The branch or staged content changed; refresh and retry.');
    }
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-stage-'));
    const alternate = path.join(temporary, 'index');
    const patchFile = path.join(temporary, 'staged.patch');
    const patch = await git(root, ['diff', '--cached', '--binary', '--full-index',
      '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
      '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '--', ...files]);
    await fs.writeFile(patchFile, patch);
    await git(root, ['read-tree', expected.head], alternate);
    await git(root, ['apply', '--cached', '--binary', '--whitespace=nowarn', patchFile], alternate);
    const included = split(await git(root, ['diff', '--cached', '--name-only',
      '--no-renames', '--no-relative', '-z', '--'], alternate));
    if (!equalPaths(included, files)) {
      throw new Error('The temporary index does not contain exactly the selected files.');
    }
    const intendedTree = (await git(root, ['write-tree'], alternate)).toString().trim();
    if (!sameSnapshot(expected, await snapshot(root))) {
      throw new Error('The branch or staged content changed; refresh and retry.');
    }
    await git(root, ['commit', '-m', message], alternate);
    const sha = (await git(root, ['rev-parse', '--verify', 'HEAD'])).toString().trim();
    const committedTree = (await git(root, ['rev-parse', 'HEAD^{tree}'])).toString().trim();
    return { sha, treeChanged: committedTree !== intendedTree };
  } finally {
    try {
      if (temporary) await fs.rm(temporary, { recursive: true, force: true });
    } finally {
      if (lock) {
        try { await lock.close(); }
        finally { await fs.unlink(lockPath); }
      }
    }
  }
}

const stageNumber = (assignments, key) => {
  const number = assignments.get(key);
  return Number.isInteger(number) && number >= 1 && number <= 3 ? number : 1;
};

function retainAssignments(entries, assignments) {
  const retained = new Map();
  for (const entry of entries) {
    const number = stageNumber(assignments, entry.key);
    if (number > 1) retained.set(entry.key, number);
  }
  return retained;
}

// Match the native SCM tree's folder-first, numeric filename ordering.
const treeNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareTreePaths(left, right) {
  const a = left.split('/');
  const b = right.split('/');
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const aFolder = i < a.length - 1;
    const bFolder = i < b.length - 1;
    if (aFolder !== bFolder) return aFolder ? -1 : 1;
    const result = treeNameCollator.compare(a[i], b[i]) ||
      (a[i] < b[i] ? -1 : a[i] > b[i] ? 1 : 0);
    if (result) return result;
  }
  return a.length - b.length;
}

function orderedEntries(entries, assignments) {
  return [...entries].sort((a, b) =>
    stageNumber(assignments, a.key) - stageNumber(assignments, b.key) ||
    compareTreePaths(a.paths.at(-1), b.paths.at(-1)) ||
    a.key.localeCompare(b.key));
}

function shiftStage(entries, assignments, keys, direction = 1) {
  if (direction !== 1 && direction !== -1) throw new Error('Invalid stage direction.');
  const current = retainAssignments(entries, assignments);
  const ordered = orderedEntries(entries, current);
  const selected = new Set(keys);
  if (!selected.size || [...selected].some(key => !ordered.some(entry => entry.key === key))) {
    throw new Error('Select existing staged files.');
  }
  const targets = ordered.filter(entry => selected.has(entry.key));
  if (targets.some(entry => stageNumber(current, entry.key) + direction > 3)) {
    throw new Error('The staging stack is already at its three-stage limit.');
  }
  if (targets.some(entry => stageNumber(current, entry.key) + direction < 1)) {
    throw new Error('The selected file is already in the first stage.');
  }
  const next = new Map(current);
  for (const entry of targets) {
    const number = stageNumber(current, entry.key) + direction;
    if (number === 1) next.delete(entry.key);
    else next.set(entry.key, number);
  }
  return retainAssignments(entries, next);
}

function firstNonemptyGroup(entries, assignments) {
  return [1, 2, 3].find(number =>
    entries.some(entry => (assignments.get(entry.key) || 1) === number));
}

function enabled(vscode, uri) {
  return vscode.workspace.getConfiguration('sweetiebot', uri).get('stagingGroups', false) === true;
}

async function registerStagingGroups(vscode, context, { standaloneEnabled = () => false } = {}) {
  const extension = vscode.extensions.getExtension('vscode.git');
  if (!extension) return;
  const api = (await extension.activate()).getAPI(1);
  const repositories = new Map();
  let disposed = false;

  const keyFor = state => 'sweetiebot.stagingGroups.v1:' +
    JSON.stringify([state.repo.rootUri.fsPath, state.snapshot.branch]);
  const report = error => vscode.window.showErrorMessage('Sweetiebot staging groups: ' + error.message);

  async function refresh(state) {
    if (disposed || state.closed || !enabled(vscode, state.repo.rootUri)) return;
    const revision = ++state.revision;
    let next;
    try {
      next = await snapshot(state.repo.rootUri.fsPath);
    } catch {
      if (revision !== state.revision || state.closed || !enabled(vscode, state.repo.rootUri)) return;
      state.snapshot = undefined;
      state.resources.clear();
      if (state.native) state.native.render();
      else for (const group of state.groups) group.resourceStates = [];
      return;
    }
    if (revision !== state.revision || state.closed || !enabled(vscode, state.repo.rootUri)) return;
    if (state.snapshot?.branch !== next.branch) {
      state.snapshot = next;
      state.assignments = new Map(context.workspaceState.get(keyFor(state), []));
    }
    state.snapshot = next;
    const retained = retainAssignments(next.entries, state.assignments);
    const changed = retained.size !== state.assignments.size ||
      [...retained].some(([key, number]) => state.assignments.get(key) !== number);
    state.assignments = retained;
    state.resources.clear();
    const groups = [[], [], []];
    for (const entry of orderedEntries(next.entries, state.assignments)) {
      const uri = vscode.Uri.joinPath(state.repo.rootUri, ...entry.paths.at(-1).split('/'));
      const number = state.assignments.get(entry.key) || 1;
      state.resources.set(uri.toString(), entry);
      groups[number - 1].push({
        resourceUri: uri,
        command: { command: openDiffCommand, title: 'Open Staged Diff',
          arguments: [state.repo.rootUri, entry.key] },
        decorations: { tooltip: entry.paths.join(' → ') + ' (staged)' }
      });
    }
    if (state.native) state.native.render(groups);
    else state.groups.forEach((group, i) => { group.resourceStates = groups[i]; });
    // The native Git provider already supplies the staged-file badge.
    if (state.provider) state.provider.count = 0;
    if (changed) await context.workspaceState.update(keyFor(state), [...state.assignments]);
  }

  function removeProvider(state) {
    state.revision++;
    state.native?.render();
    state.native = undefined;
    state.provider?.dispose();
    state.provider = undefined;
    state.groups = [];
  }

  function synchronize(state) {
    if (disposed || state.closed) return;
    if (!enabled(vscode, state.repo.rootUri)) {
      removeProvider(state);
      state.snapshot = undefined;
      state.resources.clear();
      return;
    }
    if (standaloneEnabled()) {
      if (state.provider || state.native) removeProvider(state);
    } else if (state.repo[nativeBridgeKey]) {
      state.native = state.repo[nativeBridgeKey];
      state.groups = state.native.groups;
    } else if (!state.provider && vscode.scm?.createSourceControl) {
      try {
        state.provider = vscode.scm.createSourceControl(providerId,
          'Sweetiebot Staging Groups (native Git commits all)', state.repo.rootUri);
        state.provider.inputBox.visible = false;
        state.groups = [1, 2, 3].map(number => {
          const group = state.provider.createResourceGroup('stage' + number, 'Staged ' + number);
          group.hideWhenEmpty = true;
          return group;
        });
      } catch (error) {
        removeProvider(state);
        report(error);
      }
    }
    void refresh(state).catch(report);
  }

  function open(repo) {
    if (repo.rootUri?.scheme !== 'file' || repositories.has(repo)) return;
    const state = { repo, revision: 0, groups: [], assignments: new Map(),
      resources: new Map(), closed: false, busy: false };
    state.listener = repo.state.onDidChange(() => synchronize(state));
    repositories.set(repo, state);
    synchronize(state);
  }

  function close(repo) {
    const state = repositories.get(repo);
    if (!state) return;
    state.closed = true;
    state.listener.dispose();
    removeProvider(state);
    repositories.delete(repo);
  }

  const stateAt = uri => [...repositories.values()].find(candidate =>
    candidate.repo.rootUri.toString() === uri?.toString());
  const tokenFor = state => createHash('sha256')
    .update(JSON.stringify([state.snapshot.head, state.snapshot.branch, [...state.assignments].sort()]))
    .update(state.snapshot.raw).digest('hex');

  function openStagedDiff(state, key) {
    const entry = state.snapshot.entries.find(candidate => candidate.key === key);
    if (!entry) throw new Error('That file is no longer staged; refresh and retry.');
    const root = state.repo.rootUri;
    const left = vscode.Uri.joinPath(root, ...entry.paths[0].split('/'));
    const right = vscode.Uri.joinPath(root, ...entry.paths.at(-1).split('/'));
    const empty = uri => uri.with({ scheme: 'sweetiebot-empty-staged-diff', query: '', fragment: '' });
    return vscode.commands.executeCommand('vscode.diff',
      entry.status === 'A' ? empty(left) : api.toGitUri(left, state.snapshot.head),
      entry.status === 'D' ? empty(right) : api.toGitUri(right, ''),
      entry.paths.join(' → ') + ' (Staged)');
  }

  function stageKeys(state, number) {
    return state.snapshot.entries
      .filter(entry => stageNumber(state.assignments, entry.key) === number)
      .map(entry => entry.key);
  }

  async function model(uri, request) {
    const state = stateAt(uri);
    if (!state || state.closed || !enabled(vscode, state.repo.rootUri)) {
      throw new Error('Staging groups are unavailable; refresh Source Control and retry.');
    }
    if (state.busy) throw new Error('Another staging group action is still running; refresh and retry.');
    await refresh(state);
    if (state.busy) throw new Error('Another staging group action is still running; refresh and retry.');
    if (!state.snapshot || state.closed || !enabled(vscode, state.repo.rootUri)) {
      throw new Error('Cannot read staging groups on this branch; finish any in-progress Git operation and refresh.');
    }
    const token = tokenFor(state);
    if (request === undefined) {
      const { entries } = state.snapshot;
      const assignments = state.assignments;
      const ordered = orderedEntries(entries, assignments);
      return { token, entries: ordered.map(entry => {
        const number = stageNumber(assignments, entry.key);
        return { key: entry.key, paths: entry.paths, number,
          promote: number < 3, demote: number > 1, revert: entry.status !== 'D' };
      }) };
    }
    if (request?.type === 'nativeDiff') return openStagedDiff(state, request.key);
    if (request?.token !== token) {
      throw new Error('The branch, staged changes, or group assignments changed; refresh and retry.');
    }
    if (request.key === undefined && [1, 2, 3].includes(request.number)) {
      const keys = stageKeys(state, request.number);
      if (request.type === 'move') return moveKeys(state, keys, request.direction, request.number);
      if (request.type === 'unstage' && request.number === 1) return changePaths(state, keys, 'unstage');
    }
    if (request.type === 'unstage' || request.type === 'revert') {
      return changePaths(state, [request.key], request.type);
    }
    if (request.type === 'diff') return openStagedDiff(state, request.key);
    if (request.type === 'move') {
      return moveKeys(state, [request.key], request.direction);
    }
    if (request.type === 'commit' && [1, 2, 3].includes(request.number) &&
        typeof request.message === 'string' && request.message.trim()) {
      return commit(state, request.number, request.message);
    }
    throw new Error('Invalid staging group action.');
  }

  function nativeSelection(resources) {
    const selection = resources.flat();
    if (!selection.length) return;
    const uris = selection.map(resource => resource?.resourceUri?.toString());
    if (uris.some(uri => !uri)) throw new Error('Select staged files or folders from one repository.');
    const state = [...repositories.values()].find(candidate =>
      uris.every(uri => candidate.resources.has(uri)));
    if (!state?.snapshot) throw new Error('Select staged files or folders from one repository.');
    return { state, keys: uris.map(uri => state.resources.get(uri).key) };
  }

  function groupSelection(resources) {
    const group = resources.flat()[0];
    if (!Array.isArray(group?.resourceStates)) return nativeSelection(resources);

    // A header identifies a stage. Its rendered rows can be a partial view.
    const selection = nativeSelection(group.resourceStates);
    if (!selection) return;
    const { state, keys } = selection;
    const number = state.groups.findIndex(candidate => candidate.id === group.id) + 1;
    if (!number || keys.some(key => stageNumber(state.assignments, key) !== number)) {
      throw new Error('The staging group changed; refresh and retry.');
    }
    return { state, keys: stageKeys(state, number), number };
  }

  async function move(direction, ...resources) {
    const selection = groupSelection(resources);
    if (selection && !selection.state.busy) return moveKeys(selection.state, selection.keys, direction, selection.number);
  }

  async function changeNative(action, ...resources) {
    const selection = groupSelection(resources);
    if (selection) return changePaths(selection.state, selection.keys, action);
  }

  async function changePaths(state, keys, action) {
    if (state.busy || !state.snapshot) return;
    if (vscode.workspace.isTrusted === false) throw new Error('Trust the workspace before changing files.');
    const root = state.repo.rootUri.fsPath;
    const expected = state.snapshot;
    const entries = [...new Set(keys)].map(key => expected.entries.find(entry => entry.key === key));
    if (!entries.length || entries.some(entry => !entry)) throw new Error('Select existing staged files.');
    const check = async () => {
      if (state.closed || !enabled(vscode, state.repo.rootUri) ||
          !sameSnapshot(expected, await snapshot(root))) throw new Error('The staged content changed; select the files again.');
      await ensureOrdinaryCommit(root);
    };
    state.busy = true;
    try {
      await check();
      if (action === 'unstage') {
        await git(root, ['restore', '--staged', '--', ...entries.flatMap(entry => entry.paths)]);
        return;
      }
      if (entries.some(entry => entry.status === 'D')) throw new Error('A staged deletion has no staged version to restore.');
      const paths = entries.map(entry => entry.paths.at(-1));
      const workingDiff = () => git(root, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--', ...paths]);
      const before = await workingDiff();
      if (!before.length) return;
      const choice = await vscode.window.showWarningMessage(
        'Revert unstaged edits to ' + paths.join(', ') + '? The staged versions will be kept.',
        { modal: true }, 'Revert Unstaged Edits');
      if (choice !== 'Revert Unstaged Edits') return;
      await check();
      if (!before.equals(await workingDiff())) throw new Error('The working files changed; review them before reverting.');
      await git(root, ['restore', '--worktree', '--no-recurse-submodules', '--', ...paths]);
    } finally {
      state.busy = false;
      try { await state.repo.status(); }
      finally { await refresh(state); }
    }
  }

  async function moveKeys(state, keys, direction, groupNumber) {
    const expected = state.snapshot;
    state.busy = true;
    try {
      const current = await snapshot(state.repo.rootUri.fsPath);
      if (state.closed || !enabled(vscode, state.repo.rootUri) ||
          !state.snapshot || !sameSnapshot(expected, current) || !sameSnapshot(expected, state.snapshot)) {
        throw new Error('The staged content changed; select the files again.');
      }
      const next = shiftStage(current.entries, state.assignments, keys, direction);
      if (next.size === state.assignments.size &&
          [...next].every(([key, number]) => state.assignments.get(key) === number)) return;
      const refill = groupNumber === 1 && direction === 1;
      if (refill) {
        if (vscode.workspace.isTrusted === false) throw new Error('Trust the workspace before changing files.');
        await stageUnstagedFiles(state.repo.rootUri.fsPath, current);
      }
      state.assignments = next;
      await context.workspaceState.update(keyFor(state), [...next]);
      if (refill) await state.repo.status();
    } finally {
      state.busy = false;
      await refresh(state);
    }
  }

  async function commit(state, number, explicitDraft) {
    if (!state?.snapshot || state.busy) return;
    const expected = state.snapshot;
    const entries = expected.entries.filter(entry => (state.assignments.get(entry.key) || 1) === number);
    if (!entries.length) return;
    state.busy = true;
    try {
      const root = state.repo.rootUri;
      const draft = explicitDraft ?? state.repo.inputBox?.value ?? '';
      await ensureOrdinaryCommit(root.fsPath);
      const fullTree = (await git(root.fsPath, ['write-tree'])).toString().trim();
      if (state.closed || !enabled(vscode, root) ||
          !sameSnapshot(expected, await snapshot(root.fsPath))) {
        throw new Error('The branch or staged content changed; refresh and retry.');
      }
      const groupSelection = {
        paths: entries.flatMap(entry => entry.paths), parent: expected.head, fullTree
      };
      const result = await vscode.commands.executeCommand(
        'sweetiebot.queueCommit', root, {
          message: draft, groupSelection, expectedBranch: expected.branch.replace(/^refs\/heads\//, ''),
          ...(explicitDraft === undefined ? { followPushCheckbox: true } : { push: false, followPushCheckbox: false })
        });
      if (result?.cancelled) return result;
      if (result?.queued !== true) {
        throw new Error('The selected group could not be queued; no all-index fallback is allowed.');
      }
      if (explicitDraft === undefined && draft && state.repo.inputBox?.value === draft &&
          state.snapshot?.branch === expected.branch) state.repo.inputBox.value = '';
      if (state.snapshot?.branch === expected.branch) {
        for (const entry of entries) state.assignments.delete(entry.key);
        await context.workspaceState.update(keyFor(state), [...state.assignments]);
      }
      return result;
    } finally {
      state.busy = false;
      try { await state.repo.status(); }
      finally { await refresh(state); }
    }
  }

  async function commitFirst(uri) {
    const state = [...repositories.values()].find(candidate =>
      candidate.repo.rootUri.toString() === uri?.toString());
    if (!state || !enabled(vscode, state.repo.rootUri)) {
      throw new Error('Staging groups are unavailable; refresh Source Control and retry.');
    }
    if (state.busy) return;
    await refresh(state);
    if (!state.snapshot || state.closed || !enabled(vscode, state.repo.rootUri)) {
      throw new Error('Cannot read staging groups; refresh Source Control and retry.');
    }
    if (state.busy) return;
    let number = firstNonemptyGroup(state.snapshot.entries, state.assignments);
    if (number === undefined) {
      const config = vscode.workspace.getConfiguration('git', state.repo.rootUri);
      if (!config.get('enableSmartCommit', false)) {
        vscode.window.showInformationMessage('No staged changes in Sweetiebot staging groups.');
        return;
      }
      const expected = state.snapshot;
      let staged;
      state.busy = true;
      try {
        await state.repo.status();
        if (state.closed || disposed || !enabled(vscode, state.repo.rootUri) ||
            !config.get('enableSmartCommit', false)) {
          throw new Error('Staging groups or Smart Commit became unavailable; retry from Source Control.');
        }
        if (state.repo.state.indexChanges.length) {
          throw new Error('The staged changes changed; press Commit again.');
        }
        staged = await stageForEmptyGroups(state.repo.rootUri.fsPath, expected,
          config.get('smartCommitChanges', 'all') === 'tracked');
        await state.repo.status();
        await refresh(state);
        if (!staged) return;
        if (state.closed || disposed || !enabled(vscode, state.repo.rootUri) ||
            !state.snapshot || !sameSnapshot(staged, state.snapshot)) {
          throw new Error('Staged content changed during Smart Commit; nothing was queued. Review Source Control and retry.');
        }
        number = firstNonemptyGroup(state.snapshot.entries, state.assignments);
      } finally {
        state.busy = false;
      }
    }
    return commit(state, number);
  }

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider('sweetiebot-empty-staged-diff', {
      provideTextDocumentContent: () => ''
    }),
    vscode.commands.registerCommand(openDiffCommand, (uri, key) =>
      model(uri, { type: 'nativeDiff', key }).catch(report)),
    vscode.commands.registerCommand('sweetiebot.stagingGroupsModel', model),
    vscode.commands.registerCommand('sweetiebot.commitFirstStagingGroup', uri => commitFirst(uri).catch(report)),
    vscode.commands.registerCommand('sweetiebot.moveStagingGroup', (...args) => move(1, ...args).catch(report)),
    vscode.commands.registerCommand('sweetiebot.demoteStagingGroup', (...args) => move(-1, ...args).catch(report)),
    vscode.commands.registerCommand('sweetiebot.moveStagingFolder', (...args) => move(1, ...args).catch(report)),
    vscode.commands.registerCommand('sweetiebot.demoteStagingFolder', (...args) => move(-1, ...args).catch(report)),
    vscode.commands.registerCommand('sweetiebot.unstageGroupedFiles', (...args) => changeNative('unstage', ...args).catch(report)),
    vscode.commands.registerCommand('sweetiebot.revertGroupedFiles', (...args) => changeNative('revert', ...args).catch(report)),
    api.onDidOpenRepository(open),
    api.onDidCloseRepository(close),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('sweetiebot.stagingGroups') ||
          event.affectsConfiguration('sweetiebot.experimentalStandaloneScm')) {
        for (const state of repositories.values()) synchronize(state);
      }
    }),
    { dispose() {
      disposed = true;
      for (const repo of [...repositories.keys()]) close(repo);
    } }
  );
  for (const repo of api.repositories) open(repo);
}

module.exports = { commitGroup, snapshot, stageForEmptyGroups, firstNonemptyGroup, retainAssignments, orderedEntries, shiftStage, registerStagingGroups };
