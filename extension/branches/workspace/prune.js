'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify, isDeepStrictEqual } = require('node:util');
const { independentWorkspaceParent } = require('./trust');
const { withCheckoutMaintenance } = require('./ownership');
const { isWorkspaceDirectory, workspaceFileName } = require('./layout');

const execFileAsync = promisify(execFile);
const IDLE_MS = 10 * 60 * 1000;
const SCAN_MS = 10 * 60 * 1000;
const MANIFEST = '.sweetiebot-workspace.json';
const ACTIVATED = '.sweetiebot-activated';
const PROOFS = '.sweetiebot-merged';
const SESSION_PREFIX = '.sweetiebot-session-';
const HANDOFF_BACKUP = '.sweetiebot-handoff-backup';

async function command(binary, args, cwd) {
  // macOS GUI-launched VS Code may omit Homebrew paths from its environment.
  // Resolve the same fixed tool locations as the existing Python PR pruner.
  for (const executable of [binary, '/opt/homebrew/bin/' + binary,
    '/usr/local/bin/' + binary, '/usr/bin/' + binary]) {
    try {
      const result = await execFileAsync(executable, args, {
        windowsHide: true,
        cwd, timeout: 60000, env: {
          ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1'
        }
      });
      return result.stdout.trim();
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      // Authentication, network, Git, or timeout failures never authorize deletion.
      return null;
    }
  }
  return null;
}

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function jsonFile(io, file) {
  try { return JSON.parse(await io.readFile(file, 'utf8')); }
  catch { return null; }
}

async function isPlainDirectory(io, folder) {
  try { return (await io.lstat(folder)).isDirectory(); }
  catch { return false; }
}

async function workspaceLease(io, lock, alive) {
  let lease;
  try { lease = await io.open(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') return null;
    // Older versions left an empty lock permanently after a crash. New locks
    // record their owner so only a dead worker's lease can be reclaimed.
    const before = await io.lstat(lock).catch(() => null);
    if (!before?.isFile()) return null;
    const owner = await jsonFile(io, lock);
    const stale = owner && Number.isSafeInteger(owner.pid) && owner.pid > 0
      ? !alive(owner.pid)
      : before.size === 0 && Date.now() - before.mtimeMs > 24 * 60 * 60 * 1000;
    if (!stale) return null;
    const current = await io.lstat(lock).catch(() => null);
    if (!current || current.ino !== before.ino || current.dev !== before.dev) return null;
    await io.rm(lock, { force: true });
    try { lease = await io.open(lock, 'wx', 0o600); }
    catch { return null; }
  }
  try {
    await lease.writeFile?.(JSON.stringify({ pid: process.pid }) + '\n');
    return lease;
  } catch (error) {
    await lease.close();
    await io.rm(lock, { force: true });
    throw error;
  }
}

async function managedRetarget(io, group, baseDirectory, recorded, current) {
  try {
    const before = JSON.parse(recorded), after = JSON.parse(current);
    if (!Array.isArray(before.folders) || !Array.isArray(after.folders) ||
        !after.folders.length || before.folders.length !== after.folders.length) return false;
    const withoutPaths = workspace => ({ ...workspace,
      folders: workspace.folders.map(({ path: _path, ...rest }) => rest) });
    if (!isDeepStrictEqual(withoutPaths(before), withoutPaths(after)) ||
        isDeepStrictEqual(before.folders, after.folders)) return false;
    for (const folder of after.folders) {
      if (typeof folder.path !== 'string' || !folder.path) return false;
      const root = path.resolve(group, folder.path), target = path.dirname(root);
      if (!await isWorkspaceDirectory(io, target, baseDirectory)) return false;
      const manifest = await jsonFile(io, path.join(target, MANIFEST));
      if (!['topic-worktree', 'main-worktree'].includes(manifest?.kind) ||
          !manifest.repositories?.includes(path.basename(root))) return false;
    }
    return true;
  } catch { return false; }
}

async function archiveRecovery(io, source, baseDirectory, label) {
  const recovery = path.join(baseDirectory, '.sweetiebot-recovery');
  await io.mkdir(recovery, { recursive: true });
  if (!await isPlainDirectory(io, recovery)) throw Error('Unsafe recovery directory');
  const destination = await io.mkdtemp(path.join(recovery, label + '-'));
  await io.rename(source, path.join(destination, path.basename(source)));
}

async function eligibleGroup(io, group, baseDirectory, now, alive, { idleMs = IDLE_MS } = {}) {
  if (!await isWorkspaceDirectory(io, group, baseDirectory) || !await isPlainDirectory(io, group)) return null;
  const manifest = await jsonFile(io, path.join(group, MANIFEST));
  const kind = manifest?.kind;
  if (manifest?.version !== 1 ||
      !['independent-clone', 'shared-main', 'topic-worktree', 'main-worktree'].includes(kind) ||
      !Array.isArray(manifest.repositories)) return null;
  const names = manifest.repositories;
  // Shared-main files have no checkout. Worktrees register one checkout;
  // independently cloned workspaces retain their legacy repository limits.
  if ((kind === 'independent-clone' && (!names.length || names.length > 20)) ||
      (kind === 'shared-main' && names.length !== 0) ||
      ((kind === 'topic-worktree' || kind === 'main-worktree') && names.length !== 1)) return null;
  if (new Set(names).size !== names.length || names.some(name =>
    typeof name !== 'string' || !name || name === '.' || name === '..' ||
    path.basename(name) !== name || name.startsWith('.'))) return null;

  // A workspace never activated by Sweetiebot may be open in Restricted Mode.
  // Do not consider it closed merely because no extension-host heartbeat exists.
  const activeStamp = path.join(group, ACTIVATED);
  let lastActive;
  try { lastActive = await io.lstat(activeStamp); }
  catch { return null; }
  if (!lastActive.isFile() || now - lastActive.mtimeMs < idleMs) return null;

  const workspaceNames = new Set(['workspace.code-workspace', workspaceFileName(group)]);
  const allowed = new Set([MANIFEST, ACTIVATED, PROOFS, HANDOFF_BACKUP, ...workspaceNames, ...names]);
  const entries = await io.readdir(group, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(SESSION_PREFIX) && entry.isFile()) {
      const session = await jsonFile(io, path.join(group, entry.name));
      // Corrupted session records are not proof that a window has closed.
      if (!session || alive(session.pid)) return null;
      continue;
    }
    if (!allowed.has(entry.name) || entry.isSymbolicLink()) return null;
    if (names.includes(entry.name) && !entry.isDirectory()) return null;
    if (entry.name === PROOFS && !entry.isDirectory()) return null;
    if (entry.name === HANDOFF_BACKUP && (!['topic-worktree', 'main-worktree'].includes(kind)
        || !entry.isDirectory())) return null;
    if ((entry.name === MANIFEST || entry.name === ACTIVATED ||
         workspaceNames.has(entry.name)) && !entry.isFile()) return null;
  }
  for (const name of names) if (!await isPlainDirectory(io, path.join(group, name))) return null;
  // .code-workspace files are not part of Git status. Preserve user edits.
  // Support legacy workspace.code-workspace and new branch-color filenames.
  const workspaceFiles = entries.filter(entry => workspaceNames.has(entry.name));
  if (kind === 'shared-main' ||
      (kind === 'independent-clone' && names.length > 1)) {
    // Never discard edited or unreadable saved settings.
    if (workspaceFiles.length !== 1 || typeof manifest.workspaceFileContents !== 'string') return null;
    try {
      const current = await io.readFile(path.join(group, workspaceFiles[0].name), 'utf8');
      if (current !== manifest.workspaceFileContents &&
          !(kind === 'shared-main' && await managedRetarget(io, group, baseDirectory,
            manifest.workspaceFileContents, current))) return null;
    } catch { return null; }
  } else if (workspaceFiles.length) return null;
  // Merge-proof directories only belong to legacy independent clones.
  if (kind !== 'independent-clone' && entries.some(entry => entry.name === PROOFS)) return null;
  // Only our own per-repository proof files may live in the proof directory.
  if (entries.some(entry => entry.name === PROOFS)) {
    const proofs = await io.readdir(path.join(group, PROOFS), { withFileTypes: true });
    if (proofs.some(entry => !entry.isFile() ||
        !names.some(name => entry.name === name + '.json'))) return null;
  }
  return names;
}

async function mergedEvidence(io, group, name, run) {
  const proofFile = path.join(group, PROOFS, name + '.json');
  let proofStat;
  try { proofStat = await io.lstat(proofFile); } catch { return null; }
  if (!proofStat.isFile()) return null;
  const proof = await jsonFile(io, proofFile);
  if (!proof || !Array.isArray(proof.merges) || !proof.merges.length || proof.merges.length > 100) return null;
  const verified = [];
  for (const merge of proof.merges) {
    if (!Number.isSafeInteger(merge.number) || merge.number < 1 ||
        typeof merge.repository !== 'string' || !/^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(merge.repository) ||
        typeof merge.branch !== 'string' || merge.branch === 'main' ||
        !/^[0-9a-f]{40,64}$/.test(merge.oid) || merge.base !== 'main') return null;
    const cwd = path.join(group, name);
    const metadata = await run('gh', ['pr', 'view', String(merge.number),
      '--repo', merge.repository,
      '--json', 'state,mergedAt,baseRefName,headRefName,headRefOid,isCrossRepository,commits'], cwd);
    if (metadata === null) return null;
    let pr;
    try { pr = JSON.parse(metadata); } catch { return null; }
    const commit = pr?.headRefOid ?? pr?.commits?.at(-1)?.oid;
    if (pr.state !== 'MERGED' || !pr.mergedAt || pr.isCrossRepository ||
        pr.baseRefName !== 'main' || pr.headRefName !== merge.branch ||
        commit !== merge.oid) return null;
    const open = await run('gh', ['pr', 'list', '--repo', merge.repository,
      '--head', merge.branch, '--state', 'open', '--limit', '1', '--json', 'number'], cwd);
    if (open === null) return null;
    try { if (JSON.parse(open).length !== 0) return null; } catch { return null; }
    verified.push(merge);
  }
  return verified;
}

async function cleanClone(group, name, io, run) {
  const cwd = path.join(group, name);
  const proofs = await mergedEvidence(io, group, name, run);
  if (!proofs) return false;
  // Reconcile the remote before checking for unpushed commits.
  if (await run('git', ['fetch', '--prune', '--no-tags', 'origin'], cwd) === null) return false;
  const origin = await run('git', ['remote', 'get-url', 'origin'], cwd);
  if (!origin) return false;
  const repoMatch = origin.match(/(?:https?:\/\/|ssh:\/\/git@|git@)([^/:]+)[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!repoMatch || proofs.some(proof =>
    proof.repository !== repoMatch.slice(1).join('/'))) return false;
  if (await run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd) !== 'main') return false;
  if (await run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], cwd) !== 'main') return false;
  if (await run('git', ['status', '--porcelain', '--ignored', '--untracked-files=all'], cwd) !== '') return false;
  if (await run('git', ['rev-parse', '--verify', '--quiet', 'refs/stash'], cwd) !== null) return false;
  if (await run('git', ['merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main'], cwd) === null) return false;
  if (await run('git', ['rev-list', '--count', '--branches', '--not', '--remotes'], cwd) !== '0') return false;

  // A deleted branch may leave merged commits in the HEAD reflog. Every such
  // commit must be reachable from upstream main or an independently verified
  // merged PR head. Unknown orphaned commits always protect this clone.
  const history = await run('git', ['reflog', 'show', '--all', '--format=%H'], cwd);
  if (history === null) return false;
  const commits = [...new Set(history.split('\n').filter(Boolean))];
  if (commits.length > 500) return false;
  for (const sha of commits) {
    if (await run('git', ['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main'], cwd) !== null) continue;
    let recognized = false;
    for (const proof of proofs) {
      if (await run('git', ['merge-base', '--is-ancestor', sha, proof.oid], cwd) !== null) {
        recognized = true; break;
      }
    }
    if (!recognized) return false;
  }
  return true;
}

// A linked worktree shares its Git objects with the original repository. Never
// recursively remove the checkout: Git must detach it from the shared database.
async function cleanWorktree(group, name, io, run, dryRun, { maintain = withCheckoutMaintenance, ...options } = {}) {
  return maintain(path.join(group, name),
    () => cleanUnownedWorktree(group, name, io, run, dryRun, options));
}

async function cleanUnownedWorktree(group, name, io, run, dryRun, {
  baseDirectory = path.dirname(path.dirname(group)), alive = isAlive
} = {}) {
  const cwd = path.join(group, name);
  const root = await run('git', ['rev-parse', '--show-toplevel'], cwd);
  if (!root || path.normalize(root) !== path.normalize(cwd)) return false;
  const common = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (!common || path.basename(common) !== '.git') return false;
  const original = path.dirname(common);
  if (path.resolve(original) === path.resolve(cwd) ||
      !await isPlainDirectory(io, original)) return false;
  // A managed window can change branches in place, including when a return
  // to shared main leaves the linked checkout detached.
  const branch = await run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd);
  const recorded = await jsonFile(io, path.join(group, MANIFEST));
  if (!recorded || (branch && recorded.branch && recorded.branch !== branch)) return false;
  const head = await run('git', ['rev-parse', 'HEAD'], cwd);
  if (!head || (branch &&
      await run('git', ['rev-parse', 'refs/heads/' + branch], original) !== head)) return false;
  const registered = async () => {
    const worktrees = await run('git', ['worktree', 'list', '--porcelain'], original);
    return worktrees?.split('\n\n').some(block => {
      const lines = block.split('\n');
      return lines.includes('worktree ' + cwd.split(path.sep).join('/')) && lines.includes('HEAD ' + head)
        && lines.includes(branch ? 'branch refs/heads/' + branch : 'detached');
    });
  };
  if (!await registered()) return false;
  if (await run('git', ['status', '--porcelain', '--ignored', '--untracked-files=all'], cwd) !== '') return false;
  // Stashes live in the common Git database. Do not erase associated worktree
  // state while there is anything left to recover.
  if (await run('git', ['rev-parse', '--verify', '--quiet', 'refs/stash'], cwd) !== null) return false;
  const origin = await run('git', ['remote', 'get-url', 'origin'], original);
  const match = origin?.match(/^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (!match || await run('git', ['fetch', '--prune', '--no-tags', 'origin'], original) === null) return false;

  const onMain = await run('git', ['merge-base', '--is-ancestor', head,
    'refs/remotes/origin/main'], cwd) !== null;
  const topic = branch && branch !== 'main';
  if (!topic) {
    // In particular, do not discard local main commits that were never pushed.
    if (!onMain) return false;
  } else {
    const repository = match[1] + '/' + match[2];
    const open = await run('gh', ['pr', 'list', '--repo', repository, '--head',
      branch, '--state', 'open', '--limit', '1', '--json', 'number'], cwd);
    if (open === null) return false;
    try { if (JSON.parse(open).length) return false; } catch { return false; }
    // A local-only branch already reachable from fetched main has no work
    // unique to the workspace, even if GitHub never assigned it a PR.
    const published = await run('git', ['for-each-ref', '--format=%(refname)',
      `refs/remotes/origin/${branch}`], original);
    if (published === null) return false;
    if (!onMain || published.split('\n').includes(`refs/remotes/origin/${branch}`)) {
      if (!await hasMergedWorktreePullRequest(run, repository, cwd, branch, head)) return false;
    }
  }

  // Recheck close, Git state and registration before non-forced removal.
  if (!await eligibleGroup(io, group, baseDirectory, Date.now(), alive)
      || await run('git', ['status', '--porcelain', '--ignored', '--untracked-files=all'], cwd) !== ''
      || !await idleGitWorktree(io, run, cwd)
      || !await registered()) return false;
  if (dryRun) return true;
  if (await run('git', ['worktree', 'remove', '--', cwd], original) === null) return false;
  // Handoff backups contain recovery data, not pending checkout edits. Move
  // them intact outside the workspace rather than deleting or reading them.
  const backup = path.join(group, HANDOFF_BACKUP);
  if (await isPlainDirectory(io, backup)) {
    await archiveRecovery(io, backup, baseDirectory, path.basename(group));
  }
  if (topic) {
    // Compare-and-delete preserves any commit created during removal. Squash
    // merges do not satisfy Git's ordinary branch-deletion ancestry check.
    const worktrees = await run('git', ['worktree', 'list', '--porcelain'], original);
    if (worktrees && !worktrees.split('\n').includes('branch refs/heads/' + branch)) {
      await run('git', ['update-ref', '-d', 'refs/heads/' + branch, head], original);
    }
  }
  await io.rm(group, { recursive: true, force: false });
  return true;
}

async function idleGitWorktree(io, run, cwd) {
  const gitDir = await run('git', ['rev-parse', '--absolute-git-dir'], cwd);
  if (!gitDir || !path.isAbsolute(gitDir)) return false;
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START',
    'rebase-merge', 'rebase-apply', 'sequencer']) {
    try {
      await io.lstat(path.join(gitDir, marker));
      return false;
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
  }
  return true;
}

async function hasMergedWorktreePullRequest(run, repository, cwd, branch, head) {
  const merged = await run('gh', ['pr', 'list', '--repo', repository, '--head',
    branch, '--state', 'merged', '--limit', '100', '--json', 'number'], cwd);
  if (merged === null) return false;
  let candidates;
  try { candidates = JSON.parse(merged); } catch { return false; }
  if (!Array.isArray(candidates) || candidates.length > 100) return false;
  for (const { number } of candidates) {
    if (!Number.isSafeInteger(number) || number < 1) return false;
    const value = await run('gh', ['pr', 'view', String(number), '--repo',
      repository, '--json', 'state,mergedAt,baseRefName,headRefName,headRefOid,isCrossRepository,commits'], cwd);
    if (value === null) return false;
    let pr;
    try { pr = JSON.parse(value); } catch { return false; }
    const mergedHead = pr.headRefOid ?? pr.commits?.at(-1)?.oid;
    if (pr.state === 'MERGED' && pr.mergedAt && !pr.isCrossRepository &&
        pr.baseRefName === 'main' && pr.headRefName === branch &&
        /^[0-9a-f]{40,64}$/.test(mergedHead || '') &&
        (mergedHead === head || await run('git',
          ['merge-base', '--is-ancestor', head, mergedHead], cwd) !== null)) {
      return true;
    }
  }
  return false;
}

// A saved workspace (including an edited one) may still refer to the checkout.
// Remove that workspace first, or preserve the worktree for reopening.
async function hasSavedWorkspaceReference(io, groups, worktree) {
  for (const group of groups) {
    const manifest = await jsonFile(io, path.join(group, MANIFEST));
    if (manifest?.kind !== 'shared-main') continue;
    let saved;
    try {
      const knownNames = new Set(['workspace.code-workspace', workspaceFileName(group)]);
      const files = (await io.readdir(group, { withFileTypes: true }))
        .filter(entry => entry.name.endsWith('.code-workspace'));
      // Missing, ambiguous, unfamiliar, or symlinked saved windows must
      // protect their linked checkout until a human can inspect them.
      if (files.length !== 1 || !knownNames.has(files[0].name) ||
          !files[0].isFile() || files[0].isSymbolicLink()) return true;
      saved = JSON.parse(await io.readFile(path.join(group, files[0].name), 'utf8'));
    } catch { return true; } // Unknown references are not proof of safety.
    if (!Array.isArray(saved.folders)) return true;
    for (const folder of saved.folders) {
      if (typeof folder.path !== 'string' || !folder.path) return true;
      // VS Code saves folder paths relative to the .code-workspace file.
      const relative = path.relative(worktree, path.resolve(group, folder.path));
      if (relative === '' || (relative !== '..' &&
          !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) return true;
    }
  }
  return false;
}

async function pruneManagedWorkspaces({
  baseDirectory = independentWorkspaceParent(), io = fs, run = command,
  now = Date.now(), alive = isAlive, dryRun = false, log = () => {}, groups,
  maintain = withCheckoutMaintenance
} = {}) {
  if (!await isPlainDirectory(io, baseDirectory)) return [];
  // Multiple VS Code windows run this extension. An exclusive file lease
  // prevents overlapping deletion scans across windows.
  const lock = path.join(baseDirectory, '.sweetiebot-workspace-prune.lock');
  const lease = await workspaceLease(io, lock, alive);
  if (!lease) return [];
  const pruned = [];
  try {
    const entries = await io.readdir(baseDirectory, { withFileTypes: true });
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const parent = path.join(baseDirectory, entry.name);
      candidates.push(parent);
      try {
        // Only inspect one extra level; never descend into a legacy checkout.
        if (await jsonFile(io, path.join(parent, MANIFEST))) continue;
        for (const child of await io.readdir(parent, { withFileTypes: true })) {
          if (child.isDirectory() && !child.isSymbolicLink()) candidates.push(path.join(parent, child.name));
        }
      } catch (error) {
        log('Preserved ' + parent + ': ' + error.message);
      }
    }
    // Metadata first; a linked checkout may only be removed once every
    // saved workspace pointing at it is gone.
    const ranks = { 'shared-main': 0, 'topic-worktree': 1,
      'main-worktree': 2, 'independent-clone': 3 };
    const kinds = new Map();
    for (const group of candidates) {
      const manifest = await jsonFile(io, path.join(group, MANIFEST));
      kinds.set(group, manifest?.kind);
    }
    candidates.sort((a, b) => (ranks[kinds.get(a)] ?? 4) - (ranks[kinds.get(b)] ?? 4));
    for (const group of candidates) {
      // A targeted scan still inspects all saved workspace references.
      if (groups && !groups.includes(group)) continue;
      try {
        const names = await eligibleGroup(io, group, baseDirectory, now, alive);
        if (!names) continue;
        const kind = kinds.get(group);
        if (kind === 'independent-clone') {
          const removed = await maintain(names.map(name => path.join(group, name)), async () => {
            let safe = true;
            for (const name of names) if (!await cleanClone(group, name, io, run)) {
              safe = false; break;
            }
            if (!safe || !await eligibleGroup(io, group, baseDirectory, Date.now(), alive)) return false;
            // Recheck the clones immediately before the destructive operation.
            for (const name of names) {
              const dirty = await run('git',
                ['status', '--porcelain', '--ignored', '--untracked-files=all'], path.join(group, name));
              if (dirty !== '') { safe = false; break; }
            }
            if (!safe) return false;
            if (!dryRun) await io.rm(group, { recursive: true, force: false });
            return true;
          });
          if (!removed) continue;
        } else if (kind === 'shared-main') {
          if (!await eligibleGroup(io, group, baseDirectory, Date.now(), alive)) continue;
          if (!dryRun) {
            const manifest = await jsonFile(io, path.join(group, MANIFEST));
            const workspace = (await io.readdir(group)).find(name => name.endsWith('.code-workspace'));
            const current = await io.readFile(path.join(group, workspace), 'utf8');
            if (current !== manifest.workspaceFileContents) {
              await archiveRecovery(io, group, baseDirectory, path.basename(group));
            } else await io.rm(group, { recursive: true, force: false });
          }
        } else if (kind === 'topic-worktree' || kind === 'main-worktree') {
          if (await hasSavedWorkspaceReference(io, candidates.filter(candidate =>
            candidate !== group && !pruned.includes(candidate)),
          path.join(group, names[0]))) continue;
          if (!await cleanWorktree(group, names[0], io, run, dryRun,
            { baseDirectory, alive, maintain })) continue;
        } else continue;
        pruned.push(group);
        log((dryRun ? 'Would prune ' : 'Pruned ') + group);
      } catch (error) {
        log('Preserved ' + group + ': ' + error.message);
      }
    }
    return pruned;
  } finally {
    await lease.close();
    await io.rm(lock, { force: true });
  }
}

/**
 * Detach a closed, clean linked worktree without deleting its branch. Keep
 * normal merged-PR pruning (which may delete proven merged refs) separate.
 * A detached shutdown worker calls this after a reload-safe grace period.
 */
async function releaseClosedWorktree(group, {
  baseDirectory = independentWorkspaceParent(), io = fs, run = command,
  alive = isAlive, idleMs = 90 * 1000
} = {}) {
  if (!path.isAbsolute(group) || !await isPlainDirectory(io, baseDirectory)) return false;
  const lock = path.join(baseDirectory, '.sweetiebot-workspace-prune.lock');
  const lease = await workspaceLease(io, lock, alive);
  if (!lease) return false;
  try {
    const eligible = () => eligibleGroup(io, group, baseDirectory, Date.now(), alive, { idleMs });
    const names = await eligible();
    if (names?.length !== 1) return false;
    const manifest = await jsonFile(io, path.join(group, MANIFEST));
    if (!['topic-worktree', 'main-worktree'].includes(manifest?.kind)) return false;
    const cwd = path.join(group, names[0]);
    return await withCheckoutMaintenance(cwd, async () => {
      const siblings = [];
      // Saved workspaces, including multi-root ones, can refer to this checkout.
      // Search the full managed parent instead of assuming same-repository files.
      for (const entry of await io.readdir(baseDirectory, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const parent = path.join(baseDirectory, entry.name);
        siblings.push(parent);
        if (await jsonFile(io, path.join(parent, MANIFEST))) continue;
        for (const child of await io.readdir(parent, { withFileTypes: true })) {
          if (child.isDirectory() && !child.isSymbolicLink()) siblings.push(path.join(parent, child.name));
        }
      }
      const referenced = () => hasSavedWorkspaceReference(io,
        siblings.filter(candidate => candidate !== group), cwd);
      if (await referenced()) return false;
      const root = await run('git', ['rev-parse', '--show-toplevel'], cwd);
      if (!root || path.normalize(root) !== path.normalize(cwd)) return false;
      const common = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
      if (!common || path.basename(common) !== '.git') return false;
      const original = path.dirname(common);
      if (path.resolve(original) === path.resolve(cwd) ||
          !await isPlainDirectory(io, original)) return false;
      const branch = await run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd);
      if (!branch || (manifest.kind === 'main-worktree' ? branch !== 'main' : branch === 'main') ||
          (manifest.branch && manifest.branch !== branch)) return false;
      const head = await run('git', ['rev-parse', 'HEAD'], cwd);
      if (!head || await run('git', ['rev-parse', 'refs/heads/' + branch], original) !== head) return false;
      const status = () => run('git', ['status', '--porcelain', '--ignored', '--untracked-files=all'], cwd);
      if (await status() !== '') return false;
      // Preserve every stash and any staged, unstaged, untracked or ignored file.
      if (await run('git', ['rev-parse', '--verify', '--quiet', 'refs/stash'], cwd) !== null) return false;
      const list = await run('git', ['worktree', 'list', '--porcelain'], original);
      if (!list || !list.split('\n\n').some(block => {
        const lines = block.split('\n');
        return lines.includes('worktree ' + cwd.split(path.sep).join('/')) && lines.includes('branch refs/heads/' + branch);
      })) return false;

      // The source may have reopened while Git was being inspected. No force
      // removal: changes written during this check make Git refuse to detach.
      if (!await eligible() || await referenced() || await status() !== '' ||
          await run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd) !== branch ||
          await run('git', ['rev-parse', 'HEAD'], cwd) !== head ||
          await run('git', ['rev-parse', 'refs/heads/' + branch], original) !== head) return false;
      if (await run('git', ['worktree', 'remove', '--', cwd], original) === null) return false;
      // Only known Sweetiebot metadata is removed; an unexpected new file
      // prevents rmdir and remains untouched for inspection.
      await io.rm(path.join(group, MANIFEST), { force: true });
      await io.rm(path.join(group, ACTIVATED), { force: true });
      for (const entry of await io.readdir(group, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.startsWith(SESSION_PREFIX) ||
            !entry.name.endsWith('.json')) continue;
        const record = await jsonFile(io, path.join(group, entry.name));
        if (record && !alive(record.pid)) await io.rm(path.join(group, entry.name), { force: true });
      }
      await io.rmdir(group).catch(() => {});
      return true;
    });
  } finally {
    await lease.close();
    await io.rm(lock, { force: true });
  }
}

function registerWorkspaceCleanup(vscode, context) {
  const output = vscode.window.createOutputChannel('Sweetiebot Workspace Cleanup');
  context.subscriptions.push(output);
  let running = false;
  let disposed = false;
  const scan = async () => {
    if (disposed || running || !vscode.workspace.getConfiguration('sweetiebot')
      .get('automaticWorkspaceCleanup', true)) return;
    running = true;
    try { await pruneManagedWorkspaces({ log: message => output.appendLine(message) }); }
    catch (error) { output.appendLine('Workspace cleanup failed: ' + error.message); }
    finally { running = false; }
  };
  const timer = setInterval(() => void scan(), SCAN_MS);
  context.subscriptions.push({ dispose() { disposed = true; clearInterval(timer); } });
  setImmediate(() => void scan());
}

module.exports = { pruneManagedWorkspaces, eligibleGroup, mergedEvidence, cleanClone,
  cleanWorktree, releaseClosedWorktree, hasSavedWorkspaceReference, registerWorkspaceCleanup,
  workspaceLease, isAlive, MANIFEST, ACTIVATED, PROOFS, SESSION_PREFIX };
