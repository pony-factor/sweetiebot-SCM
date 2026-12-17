'use strict';

const { readRepositoryGitSetting } = require('../ui/git-settings');

const { execFile } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { existsSync } = require('node:fs');
const { mkdtemp, rm, rmdir, readFile, writeFile, rename, lstat } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const { isConflictState, offerConflictRecoveryOptions, generatePreview, safeRelative } = require('../merge/lindsey-conflicts');
const { reviewSyncConflicts, resolveSyncPullRequest, findSyncPullRequest, queueSyncReport, registerSyncReportPublisher } = require('../merge/sync-review');
const { createResolutionCommits, validateDecisions } = require('../merge/resolution-commits');
const { discoverReferenceMigrations, migrationReviewPaths, verifyReferenceMigrations } = require('../merge/semantic-sync');
const { withReservedBranchName, availableBranchNames } = require('./name-selection');
const { listBranchStrip, checkoutBranchStrip } = require('./strip');
const { preparePullRequestBranch } = require('./pr-checkout');
const { resolvePythonExecutable } = require('../ui/python-runtime');
const { recoveryPlan } = require('../commits/recovery/finalized');
const { protectedGitPush } = require('../commits/push-protection');
const { mergedBranchAction, mergedBranchStatus, warnMergedBranch } = require('./merged-branch');
const { routeBranch, routeExistingBranchWorktree, recordDeletedBranchReturn } = require('./shared-main');
const { createStackedBranch } = require('./stacked-branch');
const { assertWindowOwnership, withCheckoutMaintenance } = require('./workspace/ownership');
const { worktreeLocations } = require('./worktree-registry');
const prepared = require('./prepared-worktrees');
const { isPullRequestReviewBranch } = require('./publish-policy');
const { findExperimentWorkspace, trashExperimentWorkspace } = require('./experiment/workspace');

const repositoryOperations = new WeakMap();
const activeCommits = new WeakMap();
const POST_COMMIT_GATE = 'sweetiebot-post-commit-push.json';

async function asyncCommitPending(repository, { background = true, refs = ['HEAD'] } = {}) {
  const root = repository.rootUri?.fsPath;
  if (!root || !existsSync(path.join(root, '.git'))) return false;
  // A checkout may have a .git directory or a linked-worktree .git file.
  // If a real checkout's metadata cannot be inspected, fail closed.
  try {
    const installedScript = path.join(__dirname, '../background-commit.py');
    const script = existsSync(installedScript) ? installedScript : path.join(__dirname, '../../scripts/commits/background.py');
    const { stdout } = await promisify(execFile)(resolvePythonExecutable(), [
      script, background ? '--pending' : '--pending-legacy', ...refs
    ], { cwd: root, timeout: 10000 });
    const pending = JSON.parse(stdout);
    return typeof pending === 'boolean' ? pending : true;
  } catch {
    return true;
  }
}

async function requireFinalizedCommit(repository, options) {
  if (await asyncCommitPending(repository, options)) {
    throw new Error('A local commit message is still being finalized. Git operations and publishing are paused until it finishes.');
  }
}


// Store coordination only in .git; never stage or alter the committed worktree.
async function spellcheckPushGateFile(repository) {
  const root = repository.rootUri?.fsPath;
  if (!root) return null;
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, timeout: 10000 });
  const gitdir = stdout.trim();
  return path.isAbsolute(gitdir) ? path.join(gitdir, POST_COMMIT_GATE) : null;
}

async function storeSpellcheckPushGate(file, gate) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(gate), { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function armSpellcheckPushGate(repository, token = randomUUID()) {
  try {
    const file = await spellcheckPushGateFile(repository);
    if (!file) return null;
    // Use Git's actual pre-commit HEAD rather than a potentially stale VS Code
    // status snapshot, so the worker can match this gate to the right commit.
    let previousHead = '';
    try {
      previousHead = (await promisify(execFile)('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: repository.rootUri.fsPath, timeout: 10000
      })).stdout.trim();
    } catch { /* An unborn repository has no HEAD yet. */ }
    await storeSpellcheckPushGate(file, {
      token, state: 'pending', created_ms: Date.now(),
      previous_head: previousHead,
      branch: repository.state.HEAD?.name || ''
    });
    return token;
  } catch {
    // Keep normal Git commits usable even when this optional gate is unavailable.
    return null;
  }
}

async function releaseSpellcheckPushGate(repository, token, pushed) {
  if (!token) return;
  try {
    const file = await spellcheckPushGateFile(repository);
    if (!file) return;
    const gate = JSON.parse(await readFile(file, 'utf8'));
    if (gate.token !== token || gate.state !== 'pending') return;
    await storeSpellcheckPushGate(file, { ...gate, state: pushed ? 'pushed' : 'failed' });
  } catch {
    // A worker with an unreleased gate times out without touching files.
  }
}

function commitInProgress(repository) {
  const branch = repository.state.HEAD?.name;
  return [...(activeCommits.get(repository)?.values() || [])]
    .some(owner => !owner || !branch || owner === branch);
}

function beginRepositoryCommit(repository) {
  const token = randomUUID();
  const commits = activeCommits.get(repository) || new Map();
  commits.set(token, repository.state.HEAD?.name);
  activeCommits.set(repository, commits);
  return token;
}

function endRepositoryCommit(repository, token) {
  const commits = activeCommits.get(repository);
  if (!commits) return;
  if (!token) token = [...commits].find(([, owner]) => owner === repository.state.HEAD?.name)?.[0];
  commits.delete(token);
  if (!commits.size) activeCommits.delete(repository);
}

function queueRepositoryOperation(repository, operation) {
  const previous = repositoryOperations.get(repository) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  repositoryOperations.set(repository, current);
  return current.finally(() => {
    if (repositoryOperations.get(repository) === current) repositoryOperations.delete(repository);
  });
}

async function gitConfig(repository, key, fallback) {
  if (!repository.rootUri?.fsPath) return fallback;
  try {
    const stdout = await readRepositoryGitSetting(async args =>
      (await promisify(execFile)('git', args, {
        cwd: repository.rootUri.fsPath, timeout: 10000
      })).stdout, key);
    return stdout.trim() || fallback;
  } catch {
    return fallback;
  }
}

const resolvedDefaultBranches = new WeakMap();

// A repository-local override wins; otherwise identify the real remote HEAD.
// Repositories without remotes use their local base, including unborn HEAD.
// Cache the result briefly so branch-control refreshes do not repeatedly fetch.
async function resolveDefaultBranch(repository, remote = 'origin') {
  const cwd = repository.rootUri?.fsPath;
  if (!cwd) return gitConfig(repository, 'sweetiebot.default-branch', 'main');
  const cached = resolvedDefaultBranches.get(repository);
  if (cached?.remote === remote && cached.expires > Date.now()) return cached.name;
  const git = async args => (await promisify(execFile)('git', args, {
    cwd, timeout: 10000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  let name;
  let remoteWithoutHead = false;
  try {
    name = (await readRepositoryGitSetting(git, 'sweetiebot.default-branch', ['--local'])).trim();
  } catch { /* No local override. */ }
  if (!name && !(await git(['remote']))) {
    const configured = await gitConfig(repository, 'sweetiebot.default-branch', 'main');
    try {
      await git(['show-ref', '--verify', `refs/heads/${configured}`]);
      name = configured;
    } catch {
      // An initial commit has no branch ref yet, but symbolic HEAD still names it.
      try { name = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']); }
      catch { /* Detached HEAD without a known local base remains unresolved. */ }
    }
  }
  if (!name) {
    try {
      const refs = await git(['ls-remote', '--symref', remote, 'HEAD']);
      name = refs.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m)?.[1];
      remoteWithoutHead = !refs;
    } catch { /* Use the remote-tracking symbolic ref when offline. */ }
  }
  if (!name) {
    try {
      const ref = await git(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`]);
      if (ref.startsWith(`${remote}/`)) name = ref.slice(remote.length + 1);
    } catch { /* No remote HEAD available locally. */ }
  }
  if (!name) {
    const configured = await gitConfig(repository, 'sweetiebot.default-branch', 'main');
    try {
      await git(['show-ref', '--verify', `refs/heads/${configured}`]);
      name = configured;
    } catch { /* Do not guess a nonexistent branch. */ }
  }
  if (!name && remoteWithoutHead) {
    try {
      // Both sides can lack branch refs before the first commit to a new remote.
      const localBranches = await git(['for-each-ref', '--count=1', 'refs/heads']);
      if (!localBranches && !(await git(['ls-remote', '--heads', remote]))) {
        name = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      }
    } catch { /* An unknown remote or detached HEAD cannot establish a base. */ }
  }
  if (!name) {
    throw new Error(`Could not determine this repository's default branch. Check ${remote}/HEAD or set a repository-local sweetiebot.default-branch override.`);
  }
  resolvedDefaultBranches.set(repository, { remote, name, expires: Date.now() + 60000 });
  return name;
}

async function automaticPullTarget(repository, head, remote) {
  const defaultBranch = await resolveDefaultBranch(repository, head?.upstream?.remote || 'origin');
  if (head?.name === defaultBranch) {
    // Pulling from a fork's source must not redirect publishing or pushes to it.
    // An explicit pull remote wins; otherwise prefer an existing upstream remote.
    let pullRemote = remote || await gitConfig(repository, 'sweetiebot.pull-remote', 'auto');
    if (pullRemote === 'auto') {
      const root = repository.rootUri?.fsPath;
      if (root) {
        try {
          await promisify(execFile)('git', ['remote', 'get-url', 'upstream'], {
            cwd: root, timeout: 10000
          });
          pullRemote = 'upstream';
        } catch { /* No upstream remote; use the existing publishing remote. */ }
      }
      if (pullRemote === 'auto') {
        pullRemote = await gitConfig(repository, 'sweetiebot.remote', head.upstream?.remote || 'origin');
      }
    }
    return { remote: pullRemote, name: defaultBranch };
  }
  // Topic branches must continue to follow their own tracked branches.
  return { remote: head?.upstream?.remote, name: head?.upstream?.name };
}

async function automaticPullDivergence(repository, head, target) {
  if (target.remote === head?.upstream?.remote && target.name === head?.upstream?.name) {
    return { ahead: head.ahead ?? 0, behind: head.behind ?? 0 };
  }
  if (!repository.rootUri?.fsPath || !target.remote || !target.name) return undefined;
  try {
    const { stdout } = await promisify(execFile)('git', [
      'rev-list', '--left-right', '--count',
      `HEAD...refs/remotes/${target.remote}/${target.name}`
    ], { cwd: repository.rootUri.fsPath, timeout: 10000 });
    const [ahead, behind] = stdout.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return undefined;
    return { ahead, behind };
  } catch {
    return undefined;
  }
}

async function fastForwardWorktree(root, head, incoming) {
  const git = (args, options) => promisify(execFile)('git', args, {
    cwd: root, timeout: 120000, ...options
  });
  const merge = target => git(['merge', '--ff-only', '--no-autostash', target]);
  const apply = (file, options = []) => git(['apply', '--no-ignore-whitespace', '--whitespace=nowarn',
    ...options, file]);
  try {
    await merge(incoming);
    return;
  } catch (mergeError) {
    // Git also refuses an unstaged edit that is already identical to the
    // incoming file. Retry only when every overlapping edit is such a copy.
    const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none'];
    const names = async args => (await git(['diff', ...diffOptions, '--name-only', '-z', ...args, '--']))
      .stdout.split('\0').filter(Boolean);
    const tip = (await git(['rev-parse', '--verify', incoming])).stdout.trim();
    const ref = (await git(['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim();
    const unchangedHead = async () =>
      (await git(['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim() === ref &&
      (await git(['rev-parse', 'HEAD'])).stdout.trim() === head;
    if (!head || head === tip || !await unchangedHead()) throw mergeError;
    try { await git(['merge-base', '--is-ancestor', head, tip]); }
    catch { throw mergeError; }
    const metadata = (await git(['rev-parse', '--absolute-git-dir'])).stdout.trim();
    if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock']
      .some(marker => existsSync(path.join(metadata, marker)))) throw mergeError;
    const [changed, unstaged, staged, differsFromIncoming, modified] = await Promise.all([
      names([head, tip]), names([]), names(['--cached', head]), names([tip]),
      names(['--diff-filter=M', head, tip])
    ]);
    const touched = new Set(changed);
    const overlap = unstaged.filter(name => touched.has(name));
    const modifiedPaths = new Set(modified);
    const mismatches = new Set(differsFromIncoming);
    if (!overlap.length || staged.some(name => touched.has(name)) ||
        overlap.some(name => !modifiedPaths.has(name) || mismatches.has(name))) throw mergeError;
    if (overlap.some(name => name.includes('\ufffd'))) throw mergeError;

    const { stdout: patch } = await git(['--literal-pathspecs', 'diff', ...diffOptions,
      '--binary', '--full-index', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', head, tip, '--', ...overlap],
    { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'sweetiebot-auto-pull-'));
    const patchFile = path.join(temporary, 'incoming.patch');
    let retainPatch = false;
    try {
      await writeFile(patchFile, patch, { mode: 0o600 });
      if (!await unchangedHead() || await asyncCommitPending({ rootUri: { fsPath: root } })) throw mergeError;
      // Remove only the already-merged changes from the working files. Git
      // then owns the fast-forward and carries unrelated staging as usual.
      await apply(patchFile, ['--reverse']);
      try {
        await merge(tip);
      } catch (error) {
        try { await apply(patchFile); }
        catch (restoreError) {
          retainPatch = true;
          throw new AggregateError([error, restoreError],
            `Could not restore the already-merged changes. Recovery patch: ${patchFile}`);
        }
        throw error;
      }
    } finally {
      if (!retainPatch) await rm(temporary, { recursive: true, force: true });
    }
  }
}

async function autoPullClean(repository, { fetch = false, remote } = {}) {
  // A commit and a fast-forward both update HEAD. Never let Sweetiebot move the
  // branch ref while VS Code/Git is building or finalizing a commit.
  if (commitInProgress(repository) || await asyncCommitPending(repository)) return false;
  await repository.status();
  if (commitInProgress(repository) || await asyncCommitPending(repository)) return false;
  const previous = { ...repository.state.HEAD, upstream: { ...repository.state.HEAD?.upstream } };
  const target = await automaticPullTarget(repository, previous, remote);
  if (!target.remote || !target.name) return false;
  if (fetch) {
    if (repository.state.mergeChanges?.length) return false;
    const fetchStarted = Date.now();
    await repository.fetch({ remote: target.remote, ref: target.name, silent: true });
    if (repository.rootUri?.fsPath)
      await prepared.noteFetch(repository.rootUri.fsPath, target.remote, target.name, { now: fetchStarted });
    await repository.status();
    if (commitInProgress(repository) || await asyncCommitPending(repository)) return false;
    const current = repository.state.HEAD;
    if (current?.name !== previous.name || current?.commit !== previous.commit
        || current?.upstream?.remote !== previous.upstream.remote
        || current?.upstream?.name !== previous.upstream.name) return false;
  }
  const { HEAD: head, mergeChanges = [] } = repository.state;
  const divergence = await automaticPullDivergence(repository, head, target);
  if (!divergence?.behind
      || mergeChanges.length || commitInProgress(repository)
      || await asyncCommitPending(repository)) return false;
  if (divergence.ahead !== 0) {
    const root = repository.rootUri?.fsPath;
    if (!root || head.name !== await resolveDefaultBranch(repository, target.remote)) return false;
    if (await gitConfig(repository, 'sweetiebot.auto-reconcile-finalized-commits', 'false') !== 'true') return false;
    const plan = await recoveryPlan(root, head.name, `refs/remotes/${target.remote}/${target.name}`);
    if (!plan || commitInProgress(repository) || await asyncCommitPending(repository)) return false;
    await repository.status();
    if (repository.state.HEAD?.name !== plan.branch
        || repository.state.HEAD?.commit !== plan.local
        || repository.state.indexChanges?.length || repository.state.workingTreeChanges?.length
        || repository.state.mergeChanges?.length) return false;
    // An explicit opt-in permits this new merge commit. Existing commits retain
    // their identities, including any local descendants of the placeholder.
    await promisify(execFile)('git', ['merge', '--no-ff', '--no-edit', '-m',
      '🔄 Reconcile finalized commit history', plan.remote], { cwd: root, timeout: 120000 });
    await repository.status();
    return true;
  }
  if (repository.rootUri?.fsPath) {
    // Let Git carry nonconflicting local edits; never create a merge commit or
    // overwrite a changed path. A failed fast-forward preserves the worktree.
    await fastForwardWorktree(repository.rootUri.fsPath, head.commit, `refs/remotes/${target.remote}/${target.name}`);
  } else {
    await repository.merge(`${target.remote}/${target.name}`);
  }
  await repository.status();
  return true;
}

async function autoPullDefaultWorktree(repository, openRoots = new Set(), attempted = new Set()) {
  const root = repository.rootUri?.fsPath;
  const head = repository.state.HEAD;
  if (!root || !existsSync(path.join(root, '.git')) || !head?.name) return false;
  const defaultBranch = await resolveDefaultBranch(repository);
  if (head.name === defaultBranch) return false;

  const exec = promisify(execFile);
  const git = async (args, cwd = root) => (await exec('git', args, { cwd, timeout: 10000 })).stdout.trim();
  const { stdout } = await exec('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: root, timeout: 10000 });
  const worktree = worktreeLocations(stdout).get(defaultBranch);
  if (!worktree || openRoots.has(worktree) || attempted.has(worktree)) return false;
  attempted.add(worktree);

  const worktreeRepository = { rootUri: { fsPath: worktree } };
  const ref = `refs/heads/${defaultBranch}`;
  const trackedRemote = await git(['config', '--get', `branch.${defaultBranch}.remote`], worktree)
    .catch(error => { if (error.code === 1) return ''; throw error; });
  const { remote, name } = await automaticPullTarget(repository, {
    name: defaultBranch, upstream: { remote: trackedRemote || undefined }
  });
  const incoming = `refs/remotes/${remote}/${name}`;
  if (await asyncCommitPending(worktreeRepository, { refs: [ref] })) return false;
  const fetchStarted = Date.now();
  await repository.fetch({ remote, ref: name, silent: true });
  await prepared.noteFetch(root, remote, name, { now: fetchStarted });

  const before = await git(['rev-parse', '--verify', ref]);
  const tip = await git(['rev-parse', '--verify', incoming]);
  if (before === tip) return false;
  const fastForward = await exec('git', ['merge-base', '--is-ancestor', before, tip], { cwd: root, timeout: 10000 })
    .then(() => true, error => { if (error.code === 1) return false; throw error; });
  if (!fastForward || await asyncCommitPending(worktreeRepository, { refs: [ref] })) return false;
  const metadata = await git(['rev-parse', '--absolute-git-dir'], worktree);
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
    .some(marker => existsSync(path.join(metadata, marker)))) return false;
  if (await git(['symbolic-ref', '--quiet', 'HEAD'], worktree) !== ref ||
      await git(['rev-parse', 'HEAD'], worktree) !== before) return false;
  await fastForwardWorktree(worktree, before, tip);
  return true;
}

async function cleanupMergedBranch(repository, branch) {
  const installedScript = path.join(__dirname, '../prune-merged-branches.py');
  const script = existsSync(installedScript) ? installedScript : path.join(__dirname, '../../scripts/branches/prune-merged.py');
  await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', [
    script, '--force', '--repo', repository.rootUri.fsPath, `--branch=${branch}`
  ], { timeout: 120000 });
}

async function returnHome(repository, { defaultBranch = 'main' } = {}) {
  await repository.checkout(defaultBranch);
  await repository.status();
  if (repository.state.HEAD?.name !== defaultBranch) {
    throw new Error(`Could not switch to ${defaultBranch}.`);
  }
  return defaultBranch;
}

function errorText(error) {
  return [error?.message, error?.stderr, error?.stdout].filter(Boolean).join('\n');
}


function gitErrorLines(error) {
  const seen = new Set();
  const lines = [];
  for (const value of [error?.stderr, error?.stdout, error?.message]) {
    for (const raw of String(value || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line
          || /^(?:Git error|Failed to execute git)$/i.test(line)
          || /^Command failed: git\b/i.test(line)
          || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
  }
  return lines;
}

function formatGitError(error) {
  const details = errorText(error);
  let reason;

  if (/index\.lock|unable to create .*\.lock|another git process/i.test(details)) {
    reason = 'Git is locked by another Git process. Let that operation finish, or remove the stale lock file if no Git process is running.';
  } else if (/CONFLICT|unmerged files|unmerged changes|resolve your current index first|fix conflicts/i.test(details)) {
    reason = 'Git stopped because there are unresolved merge conflicts. Resolve the conflicted files, then try again.';
  } else if (/local changes.*would be overwritten|would be overwritten by (?:checkout|merge)/i.test(details)) {
    reason = 'Git refused because local changes would be overwritten. Commit or move those changes, then try again.';
  } else if (/authentication failed|could not read username|permission denied \(publickey\)|repository not found/i.test(details)) {
    reason = 'Git could not authenticate with the remote. Check the GitHub sign-in and remote access, then try again.';
  } else if (/non-fast-forward|fetch first|tip of your current branch is behind/i.test(details)) {
    reason = 'Git rejected the update because the remote branch has newer commits. Sync the branch, then try again.';
  } else if (/not a git repository/i.test(details)) {
    reason = 'This folder is not a Git repository.';
  } else if (/pathspec .* did not match|unknown revision|bad revision|couldn['’]t find remote ref/i.test(details)) {
    reason = 'Git could not find the requested branch, ref, or path.';
  } else if (/detached HEAD|not currently on a branch/i.test(details)) {
    reason = 'Git cannot complete this operation while HEAD is detached. Check out a branch, then try again.';
  } else {
    const line = gitErrorLines(error)[0];
    reason = line
      ? line.replace(/^(?:fatal|error):\s*/i, '').slice(0, 320)
      : `Git reported ${error?.gitErrorCode || 'an error'} without a specific reason. Open Git Output for the command details.`;
  }

  return reason;
}

function explainGitError(error) {
  const message = String(error?.message || '').trim();
  const isGitFailure = Boolean(
    error?.gitErrorCode
    || error?.stderr
    || error?.stdout
    || /^(?:Git error|Failed to execute git)$/i.test(message)
  );
  if (!isGitFailure || (error?.cause && message === formatGitError(error.cause))) return error;
  return new Error(formatGitError(error), { cause: error });
}


function isBlockedByLocalChanges(error) {
  const details = [errorText(error), errorText(error?.cause)].join('\n');
  return /(?:local changes|untracked (?:working tree )?files)[\s\S]*?would be overwritten|would be overwritten by (?:checkout|merge|switch)|commit or stash your changes before/i.test(details);
}

async function stashLocalChanges(repository, command) {
  const cwd = repository.rootUri?.fsPath;
  if (!cwd) throw new Error('This repository has no local working directory for a Git stash.');
  const git = async args => (await promisify(execFile)('git', args, {
    cwd, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  const before = await git(['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
  await git(['stash', 'push', '--include-untracked', '-m', `Sweetiebot recovery: ${command}`]);
  const after = await git(['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
  if (!after || after === before) {
    throw new Error('Git found no changes to stash. Review the working tree before retrying.');
  }
  return after;
}

// Do not discard or silently move local edits. Only the explicit stash choice
// changes the working tree, and its saved changes stay recoverable after retry.
async function offerBlockedChangesOptions(vscode, repository, command, retry, stash = stashLocalChanges) {
  const choices = [
    { label: '$(diff) Review changes', description: 'Open Source Control without changing files', id: 'review' },
    { label: '$(archive) Stash changes and retry', description: 'Save staged, unstaged, and untracked changes; restore them later', id: 'stash' },
    { label: '$(check) Commit changes', description: 'Open Source Control to commit, then retry manually', id: 'commit' },
    { label: '$(output) Show Git output', description: 'Inspect the original error before deciding', id: 'output' },
    { label: '$(circle-slash) Cancel', description: 'Keep all local changes untouched', id: 'cancel' }
  ];
  const choice = await vscode.window.showQuickPick(choices, {
    title: 'Git blocked this operation to protect local changes',
    placeHolder: 'Choose how to preserve your work',
    ignoreFocusOut: true
  });
  if (choice?.id === 'review' || choice?.id === 'commit') {
    await vscode.commands.executeCommand('workbench.view.scm');
  } else if (choice?.id === 'output') {
    await vscode.commands.executeCommand('git.showOutput');
  } else if (choice?.id === 'stash') {
    const expectedBranch = repository.state.HEAD?.name;
    return queueRepositoryOperation(repository, async () => {
      await repository.status();
      if (repository.state.HEAD?.name !== expectedBranch) {
        throw new Error('The active branch changed while choosing recovery. Review the changes and try again.');
      }
      if (repository.state.mergeChanges?.length) {
        throw new Error('Resolve merge conflicts before stashing changes.');
      }
      const stashSha = await stash(repository, command);
      void vscode.window.showInformationMessage(
        `Saved local changes in Git stash (${stashSha.slice(0, 8)}). Restore them with git stash pop --index when ready.`
      );
      return retry();
    });
  }
  // Cancelling or opening the review/commit/output UI should not report success.
  return undefined;
}

function isTransientNetworkFailure(error) {
  return /timed? out|timeout|tls handshake|connection (?:reset|closed|refused)|could not resolve host(?:name)?|temporary failure in name resolution|failed to connect|error connecting to api\.github\.com|network is unreachable|no route to host|\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNRESET|ETIMEDOUT)\b|HTTP (?:502|503|504)|requested URL returned error: (?:502|503|504)/i
    .test([errorText(error), errorText(error?.cause), error?.code, error?.cause?.code].join('\n'));
}

async function verifiedLocalBranchStart(repository, defaultBranch) {
  const root = repository.rootUri?.fsPath;
  if (root && existsSync(path.join(root, '.git'))) {
    try {
      const { stdout } = await promisify(execFile)('git', [
        'rev-parse', '--verify', `refs/heads/${defaultBranch}^{commit}`
      ], { cwd: root, timeout: 10000 });
      if (stdout.trim()) return stdout.trim();
    } catch { /* Offline creation requires a real local base commit. */ }
  } else if (await repository.getBranch?.(defaultBranch)) {
    // VS Code's virtual/test repositories have no local Git directory to query.
    return `refs/heads/${defaultBranch}`;
  }
  throw new Error(`Cannot create a branch offline: local "${defaultBranch}" is missing or invalid. Fetch the default branch before retrying.`);
}

async function retryConnection(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= 2 || !isTransientNetworkFailure(error)) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

async function retryFetch(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await retryConnection(operation);
    } catch (error) {
      // Another fetch or push can update a tracking ref after Git reads it.
      // Retry Git's comparison; leave persistent locks and other failures alone.
      if (attempt >= 2 || !/cannot lock ref 'refs\/remotes\/[^']+': is at [0-9a-f]+ but expected [0-9a-f]+/i.test(errorText(error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

async function syncDefaultBranch(repository, defaultBranch, remote, checkout = true) {
  if (checkout) await repository.checkout(defaultBranch);
  const checkBranch = async () => {
    await repository.status();
    if (repository.state.HEAD?.name !== defaultBranch) {
      throw new Error(`Could not switch to ${defaultBranch}, or the active branch changed while syncing it.`);
    }
  };
  await checkBranch();
  const upstream = repository.state.HEAD.upstream;
  if (!upstream || upstream.remote !== remote) {
    throw new Error(`${defaultBranch} must track a branch on ${remote} before syncing.`);
  }
  for (let attempt = 0; ; attempt++) {
    // Fetch and merge explicitly: VS Code's throttled pull can retain a failed
    // queued request after a timeout, preventing later attempts from running.
    await retryFetch(async () => {
      await checkBranch();
      await repository.fetch({ remote, ref: upstream.name });
    });
    await checkBranch();
    await repository.merge(`${remote}/${upstream.name}`);
    await checkBranch();
    if (!repository.state.HEAD.ahead) return;
    try {
      await retryConnection(async () => {
        await checkBranch();
        await repository.push(remote, `${defaultBranch}:${upstream.name}`);
      });
      await checkBranch();
      return;
    } catch (error) {
      // Another writer can advance the remote between fetching and pushing.
      // Merge their changes before retrying; never force-push or rebase.
      if (attempt >= 2 || !/non-fast-forward|fetch first|tip of your current branch is behind/i.test(errorText(error))) {
        throw error;
      }
    }
  }
}

async function syncDefaultBranchInBackground(repository, defaultBranch, remote) {
  await repository.status();
  const original = repository.state.HEAD?.name;
  const root = repository.rootUri?.fsPath;
  const run = promisify(execFile);
  const git = async (cwd, args) => (await run('git', args, {
    cwd, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' }
  })).stdout.trim();
  // Single-branch clones may have only the topic branch. Initialize the
  // default branch without checking it out or replacing an existing tip.
  if (root && existsSync(path.join(root, '.git')) &&
      !(original === defaultBranch && repository.state.HEAD.upstream)) {
    const config = async key => {
      try { return await git(root, ['config', '--get', key]); }
      catch (error) { if (error.code === 1) return null; throw error; }
    };
    const configuredRemote = await config(`branch.${defaultBranch}.remote`);
    const configuredMerge = await config(`branch.${defaultBranch}.merge`);
    if (configuredRemote === null && configuredMerge === null) {
      const tracking = `refs/remotes/${remote}/${defaultBranch}`;
      await git(root, ['check-ref-format', `refs/heads/${defaultBranch}`]);
      await git(root, ['check-ref-format', tracking]);
      let exists = true;
      try { await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${defaultBranch}`]); }
      catch (error) { if (error.code === 1) exists = false; else throw error; }
      await retryFetch(() => git(root, ['fetch', '--no-tags', remote,
        `+refs/heads/${defaultBranch}:${tracking}`]));
      if (await config(`branch.${defaultBranch}.remote`) !== null ||
          await config(`branch.${defaultBranch}.merge`) !== null) {
        throw new Error(`The upstream for ${defaultBranch} changed while preparing the new branch. Retry the operation.`);
      }
      if (!exists) await git(root, ['branch', '--no-track', defaultBranch, tracking]);
      await git(root, ['branch', `--set-upstream-to=${remote}/${defaultBranch}`, defaultBranch]);
      await repository.status();
      if (repository.state.HEAD?.name !== original) {
        throw new Error('The active branch changed while preparing the new branch.');
      }
    }
  }
  if (original === defaultBranch) {
    await syncDefaultBranch(repository, defaultBranch, remote, false);
    return `refs/heads/${defaultBranch}`;
  }
  const upstream = await git(root, ['rev-parse', '--symbolic-full-name', `${defaultBranch}@{upstream}`]);
  const prefix = `refs/remotes/${remote}/`;
  if (!upstream.startsWith(prefix)) throw new Error(`${defaultBranch} must track a branch on ${remote} before syncing.`);
  const checkBranch = async () => {
    await repository.status();
    if (repository.state.HEAD?.name !== original) {
      throw new Error('The active branch changed while preparing the new branch.');
    }
  };
  const worktrees = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
  const occupied = worktrees.find(block => block.split('\0').includes(`branch refs/heads/${defaultBranch}`));
  const existing = occupied?.split('\0').find(line => line.startsWith('worktree '))?.slice(9);
  const temporary = existing ? null : await mkdtemp(path.join(os.tmpdir(), 'sweetiebot-branch-'));
  const worktree = existing || path.join(temporary, 'worktree');
  const checkMain = async () => {
    if (await git(worktree, ['branch', '--show-current']) !== defaultBranch) {
      throw new Error(`The ${defaultBranch} worktree changed branches while preparing the new branch.`);
    }
    return await git(worktree, ['status', '--porcelain', '--untracked-files=all']) === '';
  };
  const synchronize = async () => {
    for (let attempt = 0; ; attempt++) {
      await retryFetch(() => git(worktree, ['fetch', remote, `+refs/heads/${upstream.slice(prefix.length)}:${upstream}`]));
      await checkBranch();
      if (existing && !await checkMain()) return await git(root, ['rev-parse', `refs/heads/${defaultBranch}`]);
      try {
        await git(worktree, ['merge', existing ? '--ff-only' : '--no-edit', upstream]);
      } catch (error) {
        // This private checkout started clean and remains under our claim.
        // Abort only the merge we started so Git can remove it without force.
        if (!existing) await git(worktree, ['merge', '--abort']).catch(() => {});
        throw new Error(`Could not sync ${defaultBranch} in the background. ${errorText(error).includes('CONFLICT') ? 'Its local and remote changes conflict; sync and resolve them before creating a new branch.' : error.stderr?.trim() || error.message} Your current branch was preserved.`, { cause: error });
      }
      const tip = await git(worktree, ['rev-parse', 'HEAD']);
      const ahead = await git(worktree, ['rev-list', '--count', `${upstream}..HEAD`]);
      if (ahead === '0') return tip;
      await checkBranch();
      try {
        await retryConnection(() => protectedGitPush(run, ['push', remote, `${defaultBranch}:${upstream.slice(prefix.length)}`],
          { cwd: worktree, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }));
        return tip;
      } catch (error) {
        if (attempt >= 2 || !/non-fast-forward|fetch first/i.test(errorText(error))) throw error;
      }
    }
  };
  try {
    await checkBranch();
    if (existing) {
      // Shared main can be updated only while clean and by fast-forward.
      if (!await checkMain()) return await git(root, ['rev-parse', `refs/heads/${defaultBranch}`]);
      if (defaultBranch === 'main') return await synchronize();
      return await withCheckoutMaintenance(worktree, synchronize) ||
        await git(root, ['rev-parse', `refs/heads/${defaultBranch}`]);
    }
    await git(root, ['worktree', 'add', '--quiet', worktree, defaultBranch]);
    const tip = await withCheckoutMaintenance(worktree, async () => {
      try { return await synchronize(); }
      finally {
        await git(root, ['worktree', 'remove', '--', worktree])
          .catch(error => console.warn('Sweetiebot retained the temporary base checkout:', error.message));
      }
    });
    if (!tip) throw new Error('Another window opened the temporary base checkout. Its files were preserved.');
    return tip;
  } finally {
    if (temporary) await rmdir(temporary).catch(() => {});
  }
}

async function createBranch(repository, { defaultBranch, remote, names, isolateBranch, continueFromBranch, onOfflineMain, usePreparedBase = false, mutateCheckout = work => work() }, secureRandomInt) {
  if (!names?.length) throw new Error('No pony branch names are configured.');
  await repository.status();
  if (repository.state.mergeChanges?.length) {
    throw new Error('Resolve the merge conflicts before creating a new branch.');
  }
  if (continueFromBranch) {
    // Recovery is deliberately a branch at the current local tip, not a
    // rebase/carry-over onto main. No network operation or push is permitted.
    if (typeof continueFromBranch !== 'string' || !continueFromBranch.trim()
        || repository.state.HEAD?.name !== continueFromBranch) {
      throw new Error('The active branch changed. Switch back to the merged branch before continuing.');
    }
    const root = repository.rootUri?.fsPath;
    const hasGitMetadata = Boolean(root && existsSync(path.join(root, '.git')));
    let originalTip = repository.state.HEAD.commit;
    if (!originalTip && hasGitMetadata) {
      // Git may have refreshed the HEAD name before its commit SHA.
      const { stdout } = await promisify(execFile)('git', ['rev-parse', 'HEAD'],
        { cwd: root, timeout: 10000 });
      originalTip = stdout.trim();
    }
    return withReservedBranchName(repository, () => availableBranchNames(repository, names, remote),
      secureRandomInt, async branch => {
      await repository.status();
      if (repository.state.HEAD?.name !== continueFromBranch
          || (originalTip && repository.state.HEAD.commit !== originalTip)) {
        throw new Error('The original branch advanced or changed. Review it before creating a new branch.');
      }
      if (hasGitMetadata) {
        // Use Sweetiebot's own lock-aware fork to avoid the Git wrapper's
        // pending-job checkout gate. The original tip is pinned under that lock.
        const localScript = path.join(__dirname, '../background-commit.py');
        const script = existsSync(localScript) ? localScript
          : path.join(__dirname, '../../scripts/commits/background.py');
        await promisify(execFile)(resolvePythonExecutable(), [
          script, '--fork-verified', `refs/heads/${continueFromBranch}`,
          branch, `refs/heads/${continueFromBranch}`, originalTip
        ], { cwd: root, timeout: 120000 });
        await repository.status();
      } else {
        // API fixtures and virtual repositories retain the normal Git API path.
        await repository.createBranch(branch, true, originalTip || `refs/heads/${continueFromBranch}`);
      }
      return branch;
    });
  }
  let merged = null;
  let offlineReason = '';
  // The default branch cannot be a merged topic PR. Do not involve GitHub
  // GraphQL at all when branching directly from an already checked-out main.
  if (repository.state.HEAD?.name !== defaultBranch) {
    try {
      merged = await mergedBranchStatus(repository, remote);
    } catch (error) {
      if (!isTransientNetworkFailure(error)) throw error;
      // PR metadata is advisory for branch creation; retain the local edits.
      offlineReason = errorText(error);
    }
  }
  if (merged) {
    return withReservedBranchName(repository, () => availableBranchNames(repository, names, remote),
      secureRandomInt, async branch => {
        await mutateCheckout(() => mergedBranchAction(repository, '--new-branch', branch, remote));
        await repository.status();
        return branch;
      });
  }
  let original = repository.state.HEAD?.name;
  let start;
  let forkScript;
  let unfinishedBase = false;
  if (repository.rootUri?.fsPath && existsSync(path.join(repository.rootUri.fsPath, '.git'))) {
    const { stdout } = await promisify(execFile)('git', [
      'log', '-1', '--format=%s', '--extended-regexp',
      '--grep=^(placeholder_[0-9a-f]{16}|💭 Generate local commit message \\[[0-9a-f]{16}\\])$',
      `refs/heads/${defaultBranch}`
    ], { cwd: repository.rootUri.fsPath, timeout: 10000 }).catch(error => {
      if (error.code === 128) return { stdout: '' }; // Sync can create a missing local base ref.
      throw error;
    });
    unfinishedBase = /^(?:placeholder_[0-9a-f]{16}|💭 Generate local commit message \[[0-9a-f]{16}\])$/.test(stdout.trim());
  }
  if (unfinishedBase || await asyncCommitPending(repository, { refs: [`refs/heads/${defaultBranch}`] })) {
    const installedScript = path.join(__dirname, '../background-commit.py');
    const script = existsSync(installedScript) ? installedScript : path.join(__dirname, '../../scripts/commits/background.py');
    forkScript = script;
  } else if (repository.state.indexChanges?.length || repository.state.workingTreeChanges?.length) {
    // Preserve pending edits and their staging by avoiding a remote merge.
    if (isolateBranch) {
      start = `refs/heads/${defaultBranch}`;
    } else {
      await repository.checkout(defaultBranch);
      await repository.status();
      if (repository.state.HEAD?.name !== defaultBranch) {
        throw new Error(`Could not switch to ${defaultBranch}.`);
      }
      original = defaultBranch;
      start = 'HEAD';
    }
  } else {
    try {
      const phase = performance.now();
      const cached = usePreparedBase && repository.rootUri?.fsPath &&
        await prepared.freshBase(repository.rootUri.fsPath, defaultBranch, remote);
      start = cached || await syncDefaultBranchInBackground(repository, defaultBranch, remote);
      prepared.timing(cached ? 'Verified recent base' : 'Foreground base synchronization', phase);
    } catch (error) {
      if (!isTransientNetworkFailure(error)) throw error;
      // The network may be down, but a verified local main commit remains
      // usable. Pin its SHA rather than silently changing the source later.
      start = await verifiedLocalBranchStart(repository, defaultBranch);
      offlineReason ||= errorText(error);
    }
  }
  return withReservedBranchName(repository, () => availableBranchNames(repository, names, remote),
    secureRandomInt, async branch => {
      await repository.status();
      if (repository.state.HEAD?.name !== original) throw new Error('The active branch changed while preparing the new branch.');
      const isolated = isolateBranch && await isolateBranch(branch, start, {
        forkScript, source: `refs/heads/${defaultBranch}`, expectedHead: `refs/heads/${original}`
      });
      if (isolated) {
        // The shared main checkout stays on main even while its title jobs finish.
      } else if (forkScript) {
        await mutateCheckout(() => promisify(execFile)(resolvePythonExecutable(), [
          forkScript, '--fork-branch', `refs/heads/${defaultBranch}`, branch, `refs/heads/${original}`
        ], { cwd: repository.rootUri.fsPath, timeout: 120000 }));
        await repository.status();
      } else {
        await mutateCheckout(() => repository.createBranch(branch, true, start));
      }
      if (offlineReason) {
        try { onOfflineMain?.({ branch, defaultBranch, reason: offlineReason }); }
        catch { /* Notification failure must not invalidate an already-created branch. */ }
      }
      return branch;
    });
}

async function publishBranch(repository, { branch, remote, automatic = false }) {
  if (!branch) throw new Error('No branch was supplied for publishing.');
  if (automatic && isPullRequestReviewBranch(branch)) return false;
  await repository.status();
  const head = repository.state.HEAD;
  if (head?.name !== branch) {
    throw new Error('The active branch changed before it could be published.');
  }
  if (head.upstream?.remote === remote && head.upstream.name === branch) return false;
  await repository.push(remote, branch, true);
  return true;
}

async function pushCommittedBranch(repository, { branch, remote, defaultBranch, expectedHead, canPush = () => true,
  push = async (remote, refspec) => {
    if (!repository.rootUri?.fsPath) throw new Error('No local repository selected for sending commits.');
    // Use Git directly so the native rejected-push recovery cannot merge the
    // branch while this background operation is only authorized to send.
    await protectedGitPush(promisify(execFile),
      ['push', remote, refspec], { cwd: repository.rootUri.fsPath,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  } }) {
  const ready = () => {
    const head = repository.state.HEAD;
    return branch && branch !== defaultBranch && !isPullRequestReviewBranch(branch)
      && head?.name === branch && head.commit === expectedHead
      && head.upstream?.remote === remote && head.upstream?.name === branch
      && head.ahead > 0 && head.behind === 0 && !commitInProgress(repository)
      && !['mergeChanges', 'indexChanges', 'workingTreeChanges', 'untrackedChanges']
        .some(key => repository.state[key]?.length) && canPush();
  };
  await repository.status();
  if (!ready() || await asyncCommitPending(repository, { refs: [branch] })) return false;
  await repository.status();
  if (!ready()) return false;
  await push(remote, `${expectedHead}:refs/heads/${branch}`);
  await repository.status();
  return true;
}

// A shared default workspace owns its branch. Release the topic with a
// detached checkout instead of fetching into or checking out that occupied ref.
async function deletionHome(repository, defaultBranch, targetRef) {
  const root = repository.rootUri?.fsPath;
  const git = async (...args) => (await promisify(execFile)('git', args, {
    cwd: root, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  const listing = root ? await git('worktree', 'list', '--porcelain', '-z') : '';
  const occupied = listing.split('\0\0').some(block =>
    block.split('\0').includes(`branch refs/heads/${defaultBranch}`));
  if (!occupied) return {
    async advance() {
      await repository.fetch({ remote: '.', ref: `${targetRef}:refs/heads/${defaultBranch}` });
    },
    async checkout() { await repository.checkout(defaultBranch); },
    async verify() { return repository.state.HEAD?.name === defaultBranch; }
  };
  if (await git('status', '--porcelain', '--untracked-files=all')) {
    throw new Error('Commit, stash, or discard working-tree changes before deleting a branch with a shared default workspace.');
  }
  const tip = await git('rev-parse', '--verify', targetRef);
  return {
    async advance() {},
    async checkout() {
      if (await git('status', '--porcelain', '--untracked-files=all')) {
        throw new Error('The working tree changed; deletion was cancelled.');
      }
      await git('checkout', '--detach', tip);
    },
    async verify() {
      return !await git('branch', '--show-current') && await git('rev-parse', 'HEAD') === tip;
    },
    detachedTip: tip
  };
}

async function deleteBranch(repository, { branch, defaultBranch, remote, confirmUnverified }, cleanup = cleanupMergedBranch) {
  if (!branch || branch === defaultBranch) throw new Error(`Cannot delete ${defaultBranch}.`);
  await repository.status();
  if (repository.state.HEAD?.name !== branch) {
    throw new Error('The active branch changed; select the branch to delete again.');
  }
  if (repository.state.mergeChanges?.length) {
    throw new Error('Resolve the merge conflicts before deleting the branch.');
  }
  await repository.fetch({ remote, prune: true });
  await repository.status();
  if (repository.state.HEAD?.name !== branch) {
    throw new Error('The active branch changed while preparing branch cleanup.');
  }
  const refs = await repository.getRefs({ pattern: `refs/remotes/${remote}` });
  if (!refs.length) throw new Error(`Cannot delete ${branch}: ${remote} could not be verified.`);
  if (refs.some(ref => ref.name === `${remote}/${branch}`)) {
    throw new Error(`Cannot delete ${branch}: it still exists on ${remote}.`);
  }
  const home = await repository.getBranch(defaultBranch);
  if (home.upstream?.remote !== remote || !home.upstream.name) {
    throw new Error(`${defaultBranch} must track a branch on ${remote} before syncing.`);
  }
  const homeCheckout = await deletionHome(repository, defaultBranch,
    `refs/remotes/${remote}/${home.upstream.name}`);
  await homeCheckout.advance();
  await repository.status();
  if (repository.state.HEAD?.name !== branch) {
    throw new Error('The active branch changed while preparing branch cleanup.');
  }
  await homeCheckout.checkout();
  await repository.status();
  if (!await homeCheckout.verify()) {
    throw new Error(`Could not switch to ${defaultBranch}.`);
  }
  try {
    await repository.deleteBranch(branch, false);
  } catch (error) {
    const stillExists = async () => (await repository.getRefs({ pattern: 'refs/heads' }))
      .some(ref => ref.name === branch);
    // Automatic cleanup may have removed the branch after checkout.
    if (!await stillExists()) return branch;
    if (error?.gitErrorCode !== 'BranchNotFullyMerged' && !/not fully merged/i.test(errorText(error))) {
      throw error;
    }
    // Squash merges do not satisfy Git's ancestry check. Reuse cleanup's
    // GitHub PR verification and atomic tip check rather than force-delete.
    await cleanup(repository, branch);
    if (await stillExists()) {
      // The ordinary merged-PR guard stays fail-closed unless the caller
      // explicitly offers a separate, user-confirmed local-only override.
      if (typeof confirmUnverified === 'function') return confirmUnverified(homeCheckout.detachedTip);
      throw new Error(`Cannot delete ${branch}: its current tip could not be verified as a merged pull request. The branch was preserved; you are now on ${defaultBranch}.`);
    }
    await repository.status();
  }
  return branch;
}

/**
 * Delete a topic with no commits of its own, including the matching origin
 * branch when published. Do not reuse merged-PR cleanup for this: an empty
 * branch has no PR to validate. All remote deletion is SHA-leased.
 */
async function deleteEmptyBranch(repository, { branch, defaultBranch, remote = 'origin', onlyIfEmpty = false }) {
  if (!branch || !defaultBranch || branch === defaultBranch) {
    throw new Error('Select a non-default branch to delete.');
  }
  if (!repository.rootUri?.fsPath) throw new Error('A local Git repository is required.');
  const root = repository.rootUri.fsPath;
  const git = async (...args) => (await promisify(execFile)('git', args, {
    cwd: root, timeout: 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  const localRef = `refs/heads/${branch}`;
  const remoteRef = `refs/heads/${branch}`;
  const verifyCurrent = async () => {
    await repository.status();
    if (repository.state.HEAD?.name !== branch) {
      throw new Error('The active branch changed; no branch was deleted.');
    }
  };
  await verifyCurrent();
  if (commitInProgress(repository)) throw new Error('Finish the current commit before deleting a branch.');
  if (repository.state.mergeChanges?.length || await git('status', '--porcelain')) {
    throw new Error('Commit, stash, or discard working-tree changes before deleting an empty branch.');
  }
  const expected = await git('rev-parse', '--verify', localRef);
  const home = await repository.getBranch(defaultBranch);
  if (!home?.upstream?.name || home.upstream.remote !== remote) {
    throw new Error(`${defaultBranch} must track a branch on ${remote} before deleting an empty branch.`);
  }

  // The actual remote must be reachable; remote-tracking refs alone may be stale.
  await git('fetch', '--prune', '--no-tags', remote);
  const baseRef = `refs/remotes/${remote}/${home.upstream.name}`;
  await git('rev-parse', '--verify', baseRef);
  if (await git('rev-parse', '--verify', localRef) !== expected) {
    throw new Error('The branch advanced while checking it; deletion was cancelled.');
  }
  try {
    await git('merge-base', '--is-ancestor', expected, baseRef);
  } catch (error) {
    if (error.code === 1) {
      if (onlyIfEmpty) return false;
      throw new Error(`Cannot delete ${branch}: it contains commits absent from ${remote}/${home.upstream.name}.`);
    }
    throw error;
  }
  const refs = await git('ls-remote', '--heads', remote, remoteRef);
  const remoteTip = refs.split('\n').filter(Boolean)
    .map(line => line.split('\t'))
    .find(parts => parts.length === 2 && parts[1] === remoteRef)?.[0] || null;
  if (refs.trim() && !remoteTip) throw new Error('Could not verify the remote branch.');
  if (remoteTip && remoteTip !== expected) {
    if (onlyIfEmpty) return false;
    throw new Error(`Cannot delete ${remote}/${branch}: its tip differs from the local branch.`);
  }

  // Fast-forward the inactive default ref when possible. If the local
  // default is already ahead of origin, preserve those unpublished commits.
  await verifyCurrent();
  const localBaseRef = `refs/heads/${defaultBranch}`;
  let canFastForward;
  try {
    await git('merge-base', '--is-ancestor', localBaseRef, baseRef);
    canFastForward = true;
  } catch (error) {
    if (error.code !== 1) throw error;
    canFastForward = false;
  }
  const homeCheckout = await deletionHome(repository, defaultBranch,
    canFastForward ? baseRef : localBaseRef);
  if (canFastForward) {
    await homeCheckout.advance();
  } else {
    try {
      await git('merge-base', '--is-ancestor', expected, localBaseRef);
    } catch (error) {
      if (error.code === 1) {
        throw new Error('The local default branch diverges from the empty branch; deletion was cancelled.');
      }
      throw error;
    }
  }
  await verifyCurrent();
  if (await git('rev-parse', '--verify', localRef) !== expected
      || await git('status', '--porcelain')) {
    throw new Error('The branch or working tree changed during verification; deletion was cancelled.');
  }
  // Shared main requires detaching this worktree. Keep the topic selected
  // through the network operation, then release it immediately before routing.
  if (!homeCheckout.detachedTip) {
    await homeCheckout.checkout();
    await repository.status();
    if (!await homeCheckout.verify()) {
      throw new Error('Could not safely switch to the default branch; deletion was cancelled.');
    }
  }
  if (await git('rev-parse', '--verify', localRef) !== expected) {
    throw new Error('The branch advanced after checkout; deletion was cancelled.');
  }

  // Git compares the exact expected remote tip before accepting the deletion.
  // Never delete a newer remote branch even if another user pushes meanwhile.
  if (remoteTip) {
    await protectedGitPush(promisify(execFile), ['push', `--force-with-lease=${remoteRef}:${remoteTip}`,
      remote, `:${remoteRef}`], { cwd: root, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  }
  if (homeCheckout.detachedTip) {
    await verifyCurrent();
    if (await git('rev-parse', '--verify', localRef) !== expected) {
      throw new Error('The local branch advanced during remote deletion and was preserved.');
    }
    await homeCheckout.checkout();
    await repository.status();
    if (!await homeCheckout.verify()) throw new Error('Could not safely switch to the default branch; the local branch was preserved.');
  }
  if (await git('rev-parse', '--verify', localRef) !== expected) {
    throw new Error('The local branch advanced during remote deletion and was preserved.');
  }
  await repository.deleteBranch(branch, false);
  return { branch, remoteDeleted: Boolean(remoteTip) };
}



async function remoteBranchTip(repository, branch, remote = 'origin') {
  if (!repository.rootUri?.fsPath) throw new Error('A local Git repository is required.');
  const cwd = repository.rootUri.fsPath;
  const git = async (...args) => (await promisify(execFile)('git', args, {
    cwd, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  await git('check-ref-format', '--branch', branch);
  const ref = `refs/heads/${branch}`;
  const response = await git('ls-remote', '--heads', remote, ref);
  const matching = response.split('\n').filter(Boolean)
    .map(line => line.split('\t'))
    .filter(parts => parts.length === 2 && parts[1] === ref && /^[a-f0-9]{40,64}$/i.test(parts[0]));
  if (response && matching.length !== 1) {
    throw new Error(`Could not verify ${remote}/${branch}; no branch was deleted.`);
  }
  return matching[0]?.[0] || null;
}

async function deletePublishedBranch(repository, {
  branch, defaultBranch, remote = 'origin', expectedRemoteTip
}) {
  if (!branch || !defaultBranch || branch === defaultBranch) {
    throw new Error('Select a non-default branch to delete.');
  }
  if (!/^[a-f0-9]{40,64}$/i.test(expectedRemoteTip || '')) {
    throw new Error('Deleting a published branch requires confirmed remote revision.');
  }
  if (!repository.rootUri?.fsPath) throw new Error('A local Git repository is required.');
  const cwd = repository.rootUri.fsPath;
  const git = async (...args) => (await promisify(execFile)('git', args, {
    cwd, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  await git('check-ref-format', '--branch', branch);
  const localRef = `refs/heads/${branch}`;
  const remoteRef = `refs/heads/${branch}`;
  const checkActive = async () => {
    await repository.status();
    if (repository.state.HEAD?.name !== branch) {
      throw new Error('The active branch changed; no branch was deleted.');
    }
  };
  await checkActive();
  if (commitInProgress(repository)) throw new Error('Finish the current commit before deleting a branch.');
  if (repository.state.mergeChanges?.length || await git('status', '--porcelain')) {
    throw new Error('Commit, stash, or discard working-tree changes before deleting a published branch.');
  }
  const localTip = await git('rev-parse', '--verify', localRef);
  if (localTip !== expectedRemoteTip) {
    throw new Error(`Cannot delete ${remote}/${branch}: local and published tips differ.`);
  }
  const home = await repository.getBranch(defaultBranch);
  if (!home?.upstream?.name || home.upstream.remote !== remote) {
    throw new Error(`${defaultBranch} must track a branch on ${remote} before deleting a published branch.`);
  }
  await git('fetch', '--prune', '--no-tags', remote);
  const remoteTip = await remoteBranchTip(repository, branch, remote);
  if (remoteTip !== expectedRemoteTip) {
    throw new Error(`Cannot delete ${remote}/${branch}: its tip changed after confirmation.`);
  }
  const baseRef = `refs/remotes/${remote}/${home.upstream.name}`;
  await git('rev-parse', '--verify', baseRef);
  const localBaseRef = `refs/heads/${defaultBranch}`;
  const canFastForward = await git('merge-base', '--is-ancestor', localBaseRef, baseRef)
    .then(() => true, error => {
      if (error.code === 1) return false;
      throw error;
    });
  await checkActive();
  const homeCheckout = await deletionHome(repository, defaultBranch,
    canFastForward ? baseRef : localBaseRef);
  if (canFastForward) {
    await homeCheckout.advance();
  }
  await checkActive();
  if (await git('rev-parse', '--verify', localRef) !== localTip
      || await git('status', '--porcelain')) {
    throw new Error('The branch or working tree changed during verification; deletion was cancelled.');
  }
  if (!homeCheckout.detachedTip) {
    await homeCheckout.checkout();
    await repository.status();
  }
  if ((!homeCheckout.detachedTip && !await homeCheckout.verify())
      || await git('rev-parse', '--verify', localRef) !== localTip
      || await git('status', '--porcelain')) {
    throw new Error('Checkout or branch verification changed; remote deletion was cancelled.');
  }
  // The remote must still point to the exact SHA confirmed by the user.
  await protectedGitPush(promisify(execFile), ['push', `--force-with-lease=${remoteRef}:${expectedRemoteTip}`,
    remote, `:${remoteRef}`], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  try {
    if (homeCheckout.detachedTip) {
      await checkActive();
      if (await git('rev-parse', '--verify', localRef) !== localTip) {
        throw new Error('The local branch advanced during remote deletion.');
      }
      await homeCheckout.checkout();
      await repository.status();
      if (!await homeCheckout.verify()) throw new Error('Could not safely switch to the default branch.');
    }
    await repository.deleteBranch(branch, true);
  } catch (error) {
    throw new Error(`${remote}/${branch} was deleted, but local branch ${branch} was preserved: ${error.message || error}`);
  }
  return { branch, remoteDeleted: true };
}


/**
 * Opt-in manual override for a branch whose remote ref is already gone but
 * whose exact tip cannot be proven to match a merged PR. Never remove a remote
 * ref here: published branches take the separate SHA-leased deletion path.
 */
async function deleteUnverifiedLocalBranch(repository, {
  branch, defaultBranch, remote = 'origin', expectedTip, detachedTip
}) {
  if (!branch || !defaultBranch || branch === defaultBranch) {
    throw new Error('Select a non-default branch to delete.');
  }
  if (!/^[a-f0-9]{40,64}$/i.test(expectedTip || '')) {
    throw new Error('Deleting an unverified local branch requires its confirmed revision.');
  }
  if (!repository.rootUri?.fsPath) throw new Error('A local Git repository is required.');
  const cwd = repository.rootUri.fsPath;
  const git = async (...args) => (await promisify(execFile)('git', args, {
    cwd, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  await git('check-ref-format', '--branch', branch);
  const ref = 'refs/heads/' + branch;
  const verifyState = async () => {
    await repository.status();
    if (repository.state.HEAD?.name !== defaultBranch && !(detachedTip
        && !await git('branch', '--show-current') && await git('rev-parse', 'HEAD') === detachedTip)) {
      throw new Error('The active branch changed; the local branch was preserved.');
    }
    if (commitInProgress(repository)) throw new Error('Finish the current commit before deleting a branch.');
    if (repository.state.mergeChanges?.length || await git('status', '--porcelain')) {
      throw new Error('Commit, stash, or discard working-tree changes before deleting an unverified branch.');
    }
    if (await git('rev-parse', '--verify', ref) !== expectedTip) {
      throw new Error('The local branch tip changed after confirmation; deletion was cancelled.');
    }
    if (await remoteBranchTip(repository, branch, remote)) {
      throw new Error('The remote branch reappeared; use the published-branch deletion confirmation instead.');
    }
  };
  await verifyState();
  // Let Git enforce linked-worktree protections, even when force is confirmed.
  // Rechecking the exact tip keeps this distinct from unguarded branch removal.
  await verifyState();
  await repository.deleteBranch(branch, true);
  return { branch, remoteDeleted: false, unverifiedDeleted: true };
}

async function confirmUnverifiedLocalDeletion(vscode, repository, {
  branch, defaultBranch, remote = 'origin', detachedTip
}) {
  if (!branch || branch === defaultBranch) throw new Error('Select a non-default branch to delete.');
  if (!repository.rootUri?.fsPath) throw new Error('A local Git repository is required.');
  const cwd = repository.rootUri.fsPath;
  const git = async (...args) => (await promisify(execFile)('git', args, {
    cwd, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  await git('check-ref-format', '--branch', branch);
  const expectedTip = await git('rev-parse', '--verify', 'refs/heads/' + branch);
  const choice = await vscode.window.showWarningMessage(
    'Delete unverified local branch "' + branch + '"?',
    { modal: true, detail: 'The branch no longer exists on ' + remote
      + ', but its current commit could not be verified as belonging to a merged GitHub pull request. '
      + 'Deleting this LOCAL branch may make unmerged commits unreachable. '
      + 'The remote will not be changed. Cancel preserves the branch; you remain on ' + defaultBranch + '.' },
    'Delete Local Branch Anyway'
  );
  if (choice !== 'Delete Local Branch Anyway') return false;
  return deleteUnverifiedLocalBranch(repository, {
    branch, defaultBranch, remote, expectedTip, detachedTip
  });
}

async function syncBranch(repository, { branch, defaultBranch, remote, strategy = 'merge', reviewConflicts, selectedPR,
  resolveConflicts, createPublisher = require('./sync-main').syncPublisher }) {
  if (!branch) throw new Error('Select a branch to sync.');
  if (!['squash', 'merge'].includes(strategy)) throw new Error('Unknown branch synchronization strategy.');
  const checkBranch = async () => {
    await repository.status();
    if (repository.state.HEAD?.name !== branch) {
      throw new Error('The active branch changed; select the branch to sync again.');
    }
  };
  await checkBranch();
  if (!selectedPR && branch === defaultBranch) {
    const root = repository.rootUri?.fsPath;
    if (root && existsSync(path.join(root, '.git'))) {
      const pull = await automaticPullTarget(repository, repository.state.HEAD);
      await requireFinalizedCommit(repository, { refs: [`refs/heads/${defaultBranch}`] });
      const { refreshMain } = require('./sync-main');
      const publish = await createPublisher(root, remote);
      await refreshMain(repository, { defaultBranch, remote: pull.remote, checkBranch });
      await checkBranch();
      const sha = (await promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
      if (publish) await publish(branch, sha);
      else await repository.push(remote, `${branch}:${defaultBranch}`);
      return branch;
    }
    const upstream = repository.state.HEAD.upstream;
    if (!upstream?.remote || !upstream.name) {
      throw new Error(`${branch} must track an upstream branch before syncing.`);
    }
    await syncDefaultBranch(repository, branch, upstream.remote, false);
    return branch;
  }
  const publishingRemote = remote;
  let target;
  if (selectedPR) {
    const root = repository.rootUri.fsPath;
    const readGit = async args => (await promisify(execFile)('git', args, { cwd: root, timeout: 120000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
    if (await readGit(['status', '--porcelain'])) throw Error('Commit or stash your changes before syncing the pull request.');
    defaultBranch = selectedPR.branch;
    remote = selectedPR.remote || 'https://github.com/' + selectedPR.name + '.git';
    const privateRef = 'refs/sweetiebot/sync/' + randomUUID();
    try {
      await readGit(['fetch', '--no-tags', '--no-write-fetch-head', '--', remote,
        'refs/heads/' + defaultBranch + ':' + privateRef]);
      target = await readGit(['rev-parse', '--verify', privateRef]);
      if (target !== selectedPR.sha) throw Error('The pull request base moved. Run Sync again to review the current base.');
    } finally {
      await readGit(['update-ref', '-d', privateRef]).catch(() => {});
    }
    await requireFinalizedCommit(repository, { refs: [branch, target] });
  } else {
    const pull = await automaticPullTarget(repository, { name: defaultBranch, upstream: { remote } });
    remote = pull.remote;
    const { refreshMain } = require('./sync-main');
    const useRemoteBase = await asyncCommitPending(repository, { refs: [`refs/heads/${defaultBranch}`] });
    const mainRef = await refreshMain(repository, { defaultBranch, remote, checkBranch, useRemoteBase });
    if (!mainRef) await retryFetch(() => repository.fetch({ remote, ref: defaultBranch }));
    target = mainRef || `refs/remotes/${remote}/${defaultBranch}`;
    if (useRemoteBase) await requireFinalizedCommit(repository, { refs: [branch, target] });
  }
  await checkBranch();
  const previousMessage = repository.inputBox.value;
  const message = defaultBranch === 'main'
    ? '🔄 Sync brach to main'
    : `🔄 Sync branch to ${defaultBranch}`;
  // Routine Git synchronization has no model-authored changes. Do not
  // invent a Codex/Web co-author; preserve credits in existing commits.
  const routineCommitMessage = message;
  repository.inputBox.value = message;
  let browserReview = false;
  try {
    const root = repository.rootUri?.fsPath;
    const git = root ? async args => (await promisify(execFile)('git', args, {
      cwd: root, timeout: 120000, env: {
        ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no'
      }
    })).stdout.trim() : null;
    if (git && await git(['status', '--porcelain'])) {
      throw new Error('Commit or stash your changes before syncing the default branch. Unrelated edits must be reviewed and committed separately.');
    }
    const publish = git ? await createPublisher(root, publishingRemote) : null;
    const commit = message => publish ? publish.commit(message) : git(['commit', '-m', message]);
    let conflictChoice, resolved = false, resolution, batchConflictReview = false;
    const isAncestor = async (ancestor = target, descendant = 'HEAD') => promisify(execFile)('git',
      ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: root })
      .then(() => true, error => {
        if (error.code === 1) return false;
        throw error;
      });
    const proposedMergeTree = async head => {
      batchConflictReview = false;
      try {
        const output = await git(['merge-tree', '--write-tree', '-z', head, target]);
        const tree = output.split('\0')[0];
        if (!/^[a-f0-9]{40,64}$/i.test(tree)) {
          throw new Error('Git did not provide a verifiable automatic merge tree.');
        }
        return tree;
      } catch (error) {
        // An actual conflict is resolved by the existing review/editor flow.
        // It must never be silently committed as routine sync work.
        if (error.code === 1) {
          const records = String(error.stdout || '').split('\0').slice(1);
          const stages = records.slice(0, records.indexOf('')).flatMap(record => {
            const match = /^100(?:644|755) ([a-f0-9]{40,64}) [123]\t([\s\S]+)$/.exec(record);
            return match ? [{ oid: match[1], path: match[2] }] : [];
          });
          // The Lindsey service accepts at most eight files and 32 KiB per
          // stage. Route large reviews before a remote resolver can reject them.
          batchConflictReview = new Set(stages.map(stage => stage.path)).size > 8;
          if (!batchConflictReview && stages.length) {
            const sizes = await Promise.all(stages.map(({ oid }) => git(['cat-file', '-s', oid])
              .then(Number, () => 0)));
            batchConflictReview = sizes.some(size => size > 32 * 1024) ||
              sizes.reduce((total, size) => total + size, 0) > 96 * 1024;
          }
          return null;
        }
        throw error;
      }
    };
    const verifyAutomaticResult = async expected => {
      if (expected && await git(['write-tree']) !== expected) {
        throw new Error('Sync staged changes outside the automatic Git merge result. Review and commit substantive edits in their own human-authored commit before retrying.');
      }
    };
    const confirmConflict = async (headBefore, expectedTree, migrations, targetSha) => {
      if (expectedTree !== null && !migrations.length) return true;
      if (typeof reviewConflicts !== 'function') {
        if (migrations.length) throw Error('Configuration migration requires Lindsey semantic review before synchronization.');
        return true;
      }
      const approved = await reviewConflicts(repository, {
        branch, defaultBranch, remote, strategy, targetRef: target, head: headBefore, target: targetSha,
        publishingRepository: publish?.repository, publishingRemote, usesApp: publish?.usesApp, migrations,
        batchConflictReview, selectedPR
      });
      if (!approved) return false;
      if (migrations.length && (!approved.lindsey || !publish || typeof resolveConflicts !== 'function')) {
        throw Error('Configuration migration requires an approved Lindsey integration preview.');
      }
      conflictChoice = approved;
      browserReview = approved.browser === true;
      if (browserReview && repository.inputBox.value === message) repository.inputBox.value = previousMessage;
      // A reviewer might switch branches, edit files, or move the target while
      // looking at the preview. Never apply a stale decision.
      await checkBranch();
      if (await git(['rev-parse', 'HEAD']) !== headBefore
          || await git(['rev-parse', target]) !== targetSha
          || await git(['status', '--porcelain'])) {
        throw new Error('Git changed during sync review. Start a fresh sync.');
      }
      return true;
    };
    const merge = async (args, headBefore, expectedTree, migrations) => {
      let mergeError;
      try { await git(conflictChoice?.browser ? ['-c', 'merge.conflictStyle=diff3', ...args] : args); }
      catch (error) {
        if (expectedTree !== null || !conflictChoice?.lindsey || !publish
            || typeof resolveConflicts !== 'function') throw error;
        mergeError = error;
      }
      if (mergeError || migrations.length) {
        if (!mergeError) await verifyAutomaticResult(expectedTree);
        const unmerged = await git(['ls-files', '-u', '-z']);
        if (mergeError && !unmerged) throw mergeError;
        const semanticPaths = await migrationReviewPaths((...args) => git(args), migrations);
        const paths = [...new Set([...unmerged.split('\0').filter(Boolean).map(entry => entry.slice(entry.indexOf('\t') + 1)),
          ...semanticPaths])];
        if (!paths.every(safeRelative)) throw Error('Unsupported sync conflict paths.');
        const index = await git(['ls-files', '--stage', '-z']);
        const targetSha = await git(['rev-parse', target]);
        const proposal = await resolveConflicts(repository, conflictChoice.lindsey, semanticPaths);
        if (!proposal) return false;
        await checkBranch();
        if (await git(['rev-parse', 'HEAD']) !== headBefore
            || await git(['rev-parse', target]) !== targetSha
            || await git(['ls-files', '--stage', '-z']) !== index) {
          throw Error('Git changed during Lindsey conflict review. No sync commit was created.');
        }
        if (!Array.isArray(proposal.files) || proposal.files.length !== paths.length
            || new Set(proposal.files.map(file => file.path)).size !== paths.length
            || !proposal.files.every(file => paths.includes(file.path))) {
          throw Error('Lindsey must resolve every sync conflict before committing.');
        }
        if (conflictChoice.browser || proposal.decisions !== undefined) {
          const decisions = validateDecisions(proposal.decisions);
          if (!publish.author || decisions.length !== paths.length || decisions.some(item => !paths.includes(item.path))) {
            throw Error('Lindsey needs a verified author and one decision for each conflicted file.');
          }
          resolution = { paths, decisions, targetSha };
        }
        for (const file of proposal.files) {
          const filename = path.join(root, file.path);
          if (file.deleted === true) {
            const present = await lstat(filename).then(() => true, error => {
              if (error.code === 'ENOENT') return false;
              throw error;
            });
            if (present) throw Error('A file approved for deletion reappeared after review. No sync commit was created.');
            continue;
          }
          if (!(await lstat(filename)).isFile()) throw Error('A Lindsey proposal changed file type after review.');
          const bytes = await readFile(filename);
          if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
            throw Error('A Lindsey proposal changed after review. No sync commit was created.');
          }
        }
        // The approval explicitly covers staging these reviewed resolutions.
        await git(['--literal-pathspecs', 'add', '--', ...paths]);
        if (await git(['ls-files', '-u']) || await git(['diff', '--name-only'])
            || await git(['ls-files', '--others', '--exclude-standard'])) {
          throw Error('Unreviewed working changes remain. No sync commit was created.');
        }
        await verifyReferenceMigrations((...args) => git(args), migrations, headBefore, targetSha, await git(['write-tree']));
        resolved = true;
      }
      return true;
    };
    const commitSync = async headBefore => {
      const finalTree = await git(['write-tree']);
      if (finalTree === await git(['rev-parse', headBefore + '^{tree}'])) {
        // A merge can advance the comparison base even if its files are already present.
        if (strategy === 'merge') return commit(routineCommitMessage);
        return;
      }
      if (!resolution) return commit(resolved
        ? `🛠️ Resolve conflicts syncing ${branch} to ${defaultBranch}\n\nApply reviewed Lindsey conflict resolutions and incorporate incoming ${defaultBranch} changes.`
        : publish ? message : routineCommitMessage);
      const temporary = await mkdtemp(path.join(os.tmpdir(), 'sweetiebot-sync-decisions-'));
      try {
        const isolatedGit = async (...args) => (await promisify(execFile)('git', args, {
          cwd: root, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0',
            GIT_INDEX_FILE: path.join(temporary, 'index') }
        })).stdout.trimEnd();
        const { sha } = await createResolutionCommits({
          git: isolatedGit, directory: root, messageDirectory: temporary, headSha: headBefore,
          baseSha: resolution.targetSha, finalTree, conflicts: resolution.paths, decisions: resolution.decisions,
          author: publish.author, automationCommitter: publish.author, base: defaultBranch,
          preserveMergeAncestry: strategy === 'merge'
        });
        await checkBranch();
        if (await git(['rev-parse', 'HEAD']) !== headBefore || await git(['rev-parse', target]) !== resolution.targetSha
            || await git(['write-tree']) !== finalTree || await git(['diff', '--name-only'])
            || await git(['ls-files', '--others', '--exclude-standard'])) {
          throw Error('Git changed while preparing Lindsey decision commits. The branch was not advanced.');
        }
        await git(['update-ref', '-m', 'Sweetiebot: sync with Lindsey', 'refs/heads/' + branch, sha, headBefore]);
        await git(['merge', '--quit']);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    };
    const recordSync = async before => {
      if (publish?.usesApp === false) return;
      const sha = await git(['rev-parse', 'HEAD']);
      const targetSha = await git(['rev-parse', target]);
      try {
        await queueSyncReport(root, {
          branch, defaultBranch, remote: publishingRemote, strategy, before, target: targetSha, sha
        });
      } catch (error) {
        // The Git commit already succeeded. A comment outage must not cause
        // a dangerous retry that repeats the merge or changes its authorship.
        console.warn('Sweetiebot could not queue the sync report:', error.message);
      }
    };
    if (git && !await isAncestor() && await isAncestor('HEAD', target)) {
      // A branch without independent commits should track main's actual history.
      // A fast-forward preserves that ancestry without a merge or squash marker.
      const targetSha = await git(['rev-parse', target]);
      await checkBranch();
      await git(['merge', '--ff-only', '--no-autostash', targetSha]);
    } else if (strategy === 'merge') {
      if (!git) {
        // Allow VS Code Git API fixtures that do not expose a real checkout.
        await repository.merge(`${remote}/${defaultBranch}`);
      } else if (!await isAncestor()) {
        const headBefore = await git(['rev-parse', 'HEAD']);
        const targetSha = await git(['rev-parse', target]);
        const migrations = await discoverReferenceMigrations((...args) => git(args), headBefore, targetSha);
        const expectedTree = await proposedMergeTree(headBefore);
        if (!await confirmConflict(headBefore, expectedTree, migrations, targetSha)) return false;
        // Do not let Git auto-commit with an arbitrary/generated description.
        if (!await merge(['merge', '--no-ff', '--no-commit', '-m', message, target], headBefore, expectedTree, migrations)) return false;
        await checkBranch();
        if (await git(['rev-parse', 'HEAD']) !== headBefore) {
          throw new Error('The branch advanced during synchronization; no sync commit was created.');
        }
        const mergeHead = await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => '');
        if (!mergeHead) throw new Error('Git did not leave a verifiable merge to commit.');
        if (!resolved) await verifyAutomaticResult(expectedTree);
        await commitSync(headBefore);
        if (!resolved) await recordSync(headBefore);
      }
    } else {
      if (!git) throw new Error('A local Git checkout is required for squash synchronization.');
      const headBefore = await git(['rev-parse', 'HEAD']);
      // If the target is already an ancestor there is nothing to incorporate.
      if (!await isAncestor()) {
        const targetSha = await git(['rev-parse', target]);
        const migrations = await discoverReferenceMigrations((...args) => git(args), headBefore, targetSha);
        const expectedTree = await proposedMergeTree(headBefore);
        if (!await confirmConflict(headBefore, expectedTree, migrations, targetSha)) return false;
        await checkBranch();
        // A conflict intentionally leaves the index and worktree available to resolve.
        if (!await merge(['merge', '--squash', target], headBefore, expectedTree, migrations)) return false;
        await checkBranch();
        const staged = await promisify(execFile)('git',
          ['diff', '--cached', '--quiet'], { cwd: root })
          .then(() => false, error => {
            if (error.code === 1) return true;
            throw error;
          });
        if (staged) {
          if (await git(['rev-parse', 'HEAD']) !== headBefore) {
            throw new Error('The branch advanced during synchronization; changes were left staged.');
          }
          if (!resolved) await verifyAutomaticResult(expectedTree);
          await commitSync(headBefore);
          if (!resolved) await recordSync(headBefore);
        }
      }
    }
    if (publish) {
      await checkBranch();
      await publish(branch, await git(['rev-parse', 'HEAD']));
    }
  } finally {
    await repository.status();
    if ((browserReview || !repository.state.mergeChanges.length) && repository.inputBox.value === message) {
      repository.inputBox.value = previousMessage;
    }
  }
  return branch;
}

function registerBranchCommands(vscode, context) {
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.refreshRepository', async uri => {
    // A workspace switch briefly leaves Git with no repositories. Unlike
    // git.refresh, background polling must never fall back to its picker,
    // whose error dialog appears even when the caller catches the rejection.
    if (!uri) return false;
    try {
      const extension = vscode.extensions.getExtension('vscode.git');
      if (!extension) return false;
      const git = await extension.activate();
      const repository = git.getAPI(1).getRepository(vscode.Uri.from(uri.rootUri ?? uri));
      if (!repository) return false;
      await repository.status();
      return true;
    } catch {
      // The repository or extension host can disappear during the status read.
      return false;
    }
  }));
  const resolveRepository = async uri => {
    await assertWindowOwnership(vscode);
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension) throw new Error('The VS Code Git extension is unavailable.');
    const git = await extension.activate();
    const repositoryUri = vscode.Uri.from(uri?.rootUri ?? uri);
    const repository = git.getAPI(1).getRepository(repositoryUri);
    if (!repository) throw new Error('The selected Git repository is unavailable.');
    return repository;
  };

  const needsDefaultBranch = new Set([
    'sweetiebot.returnHome', 'sweetiebot.createBranch', 'sweetiebot.createStackedBranch',
    'sweetiebot.deleteBranch', 'sweetiebot.syncBranch', 'sweetiebot.pushCommittedBranch'
  ]);
  let creatingBranch = false;
  for (const [command, action] of [
    ['sweetiebot.returnHome', returnHome],
    ['sweetiebot.autoPullClean', autoPullClean],
    ['sweetiebot.createBranch', createBranch],
    ['sweetiebot.createStackedBranch', (repository, options) => createStackedBranch(vscode, repository, options)],
    ['sweetiebot.publishBranch', publishBranch],
    ['sweetiebot.pushCommittedBranch', async (repository, options) => {
      return pushCommittedBranch(repository, { ...options,
        canPush: () => require('../commits/push-preference').getPushAfterCommit(vscode, repository.rootUri) });
    }],
    ['sweetiebot.deleteBranch', deleteBranch],
    ['sweetiebot.syncBranch', syncBranch]
  ]) {
    context.subscriptions.push(vscode.commands.registerCommand(command, async (uri, options = {}) => {
      const createsBranch = command === 'sweetiebot.createBranch' || command === 'sweetiebot.createStackedBranch';
      if (createsBranch && creatingBranch) return undefined;
      if (createsBranch) creatingBranch = true;
      try {
        const repository = await resolveRepository(uri);
        if (command === 'sweetiebot.deleteBranch') {
          const trial = await findExperimentWorkspace(vscode, repository.rootUri?.fsPath);
          if (trial) {
            return await queueRepositoryOperation(repository, async () => {
              await requireFinalizedCommit(repository);
              const { readLudicrousMode } = require('../github/pull-request');
              return trashExperimentWorkspace(vscode, trial, { ludicrousMode: await readLudicrousMode() });
            });
          }
        }
        if (['sweetiebot.publishBranch', 'sweetiebot.pushCommittedBranch'].includes(command) && options.automatic === true
            && isPullRequestReviewBranch(options.branch)) return false;
        if (['sweetiebot.publishBranch', 'sweetiebot.pushCommittedBranch'].includes(command) && options.automatic === true
            && await require('./experiment/policy').deferExperimentPublish(repository.rootUri?.fsPath)) return false;
        const commitDraftValue = repository.inputBox?.value;
        if (command === 'sweetiebot.createBranch' && repository.rootUri?.fsPath)
          await require('./commit-drafts').preserveCommitDraft(vscode, repository.rootUri.fsPath, undefined, commitDraftValue);
        const attempt = async () => {
          await assertWindowOwnership(vscode);
          const remote = options?.remote || 'origin';
          let syncReadAPI;
          if (command === 'sweetiebot.syncBranch' && vscode.authentication) {
            const session = await require('../github/session').githubSession(vscode, { interactive: false }).catch(() => null);
            if (session) syncReadAPI = require('../github/user-api').githubUserAPI(session.accessToken,
              (url, options) => fetch(url, {...options, signal: AbortSignal.timeout(10000)}));
          }
          const selectedPR = command === 'sweetiebot.syncBranch'
            ? await resolveSyncPullRequest(repository, { branch: options.branch, remote, selected: options.pullRequest }, {
              api: syncReadAPI,
              choose: async matches => (await vscode.window.showQuickPick(matches.map(target => ({
                target, label: '#' + target.pr.number + ' ' + target.pr.title,
                description: target.name + ':' + target.branch
              })), { title: 'Choose which pull request base to sync' }))?.target,
            }) : undefined;
          if (selectedPR === null) return false;
          const defaultBranch = needsDefaultBranch.has(command) && !selectedPR
            && !(command === 'sweetiebot.createBranch' && options.continueFromBranch)
            ? await resolveDefaultBranch(repository, remote) : undefined;
          const refs = [options?.branch || 'HEAD'];
          if (!selectedPR && command === 'sweetiebot.syncBranch') refs.push(`refs/remotes/${remote}/${defaultBranch}`);
          // Switching to an unpublished branch can trigger automatic publishing.
          // Let a later status refresh retry after the background queue drains.
          if (['sweetiebot.publishBranch', 'sweetiebot.pushCommittedBranch'].includes(command) && await asyncCommitPending(repository, { refs })) return false;
          if (['sweetiebot.publishBranch', 'sweetiebot.pushCommittedBranch'].includes(command)) {
            const merged = await mergedBranchStatus(repository, options.remote, options.branch);
            if (merged) return warnMergedBranch(vscode, repository, merged, {
              silent: options.silentMerged === true
            });
          }
          if (command !== 'sweetiebot.autoPullClean' && command !== 'sweetiebot.createBranch') {
            await requireFinalizedCommit(repository, {
              background: !['sweetiebot.returnHome', 'sweetiebot.createBranch'].includes(command), refs
            });
          }
          if (!needsDefaultBranch.has(command)) return action(repository, options);
          if (command === 'sweetiebot.returnHome' && defaultBranch === 'main' &&
              await routeBranch(vscode, repository, { branch: 'main' })) return 'main';
          if (command === 'sweetiebot.createBranch' && !options.names?.length) {
            options = { ...options, names: await mergedBranchAction(repository, '--names') };
          }
          if (command === 'sweetiebot.deleteBranch' && options?.branch
              && options.branch !== defaultBranch && repository.rootUri?.fsPath) {
            const tip = await remoteBranchTip(repository, options.branch, remote);
            if (tip) {
              // Empty published branches have no unique work to confirm losing.
              // Keep all empty-branch checks and the exact remote deletion lease.
              const empty = await deleteEmptyBranch(repository, {
                branch: options.branch, defaultBranch, remote, onlyIfEmpty: true
              });
              if (empty) {
                await recordDeletedBranchReturn(repository, options.branch, defaultBranch);
                if (defaultBranch === 'main') await routeBranch(vscode, repository, { branch: defaultBranch });
                return empty;
              }
              const choice = await vscode.window.showWarningMessage(
                `Delete published branch "${options.branch}"?`,
                { modal: true, detail: `This permanently removes ${remote}/${options.branch} and its local branch. Any associated GitHub pull request may close, and unmerged commits may become unreachable. The working tree must be clean.` },
                'Delete Local and Remote'
              );
              if (choice !== 'Delete Local and Remote') return false;
              const result = await deletePublishedBranch(repository, {
                branch: options.branch, defaultBranch, remote, expectedRemoteTip: tip
              });
              await recordDeletedBranchReturn(repository, options.branch, defaultBranch);
              if (defaultBranch === 'main') await routeBranch(vscode, repository, { branch: defaultBranch });
              return result;
            }
          }
          const actionOptions = {
            ...options, defaultBranch, selectedPR,
            ...(command === 'sweetiebot.createBranch' ? {
              usePreparedBase: vscode.workspace?.isTrusted === true && prepared.config(vscode).enabled,
              mutateCheckout: work => repository.rootUri?.fsPath
                ? withCheckoutMaintenance(repository.rootUri.fsPath, work, { vscode }) : work(),
              onOfflineMain: ({ branch, defaultBranch: base }) => {
                void vscode.window?.showWarningMessage?.(
                  `Created "${branch}" from local ${base}. GitHub was unreachable during branch preparation; the remote may have newer commits. Sync ${base} when connectivity returns.`
                );
              },
              isolateBranch: (branch, start, fork) =>
                routeBranch(vscode, repository, { branch, start, create: true, ...fork, commitDraftValue })
            } : {}),
            ...(command === 'sweetiebot.syncBranch' && vscode.window ? {
              reviewConflicts: (repo, details) => reviewSyncConflicts(vscode, repo, details, {
                findPullRequest: details => findSyncPullRequest(details, syncReadAPI),
                launchPullRequestRepair: (root, selection, sync) =>
                  require('../github/pr-session').launchSyncPullRequestRepair(vscode, context, root, selection, sync)
              }),
              resolveConflicts: async (repo, lindsey, semanticPaths) => {
                try { return await generatePreview(vscode, repo, { sync: true, lindsey, semanticPaths }); }
                catch (error) {
                  // Do not replace a failed Lindsey launch with the generic
                  // conflict picker: that hides the reason Sync stopped.
                  error.lindseySyncFailed = true;
                  throw error;
                }
              }
            } : {}),
            ...(command === 'sweetiebot.deleteBranch' ? {
              confirmUnverified: detachedTip => confirmUnverifiedLocalDeletion(vscode, repository, {
                branch: options?.branch, defaultBranch, remote, detachedTip
              })
            } : {})
          };
          const runAction = () => action(repository, actionOptions);
          const result = command === 'sweetiebot.returnHome' && repository.rootUri?.fsPath
            ? await withCheckoutMaintenance(repository.rootUri.fsPath, runAction, { vscode })
            : selectedPR && vscode.window?.withProgress && vscode.ProgressLocation
              ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
                title: 'Syncing ' + options.branch + ' with ' + selectedPR.name + ':' + selectedPR.branch,
                cancellable: false }, runAction)
              : await runAction();
          if (command === 'sweetiebot.deleteBranch' && result && defaultBranch === 'main') {
            await recordDeletedBranchReturn(repository, options.branch, defaultBranch);
            await routeBranch(vscode, repository, { branch: defaultBranch });
          }
          if (command === 'sweetiebot.createBranch' && commitDraftValue && !repository.inputBox.value)
            repository.inputBox.value = commitDraftValue;
          return selectedPR && result ? { branch: result, base: selectedPR.name + ':' + selectedPR.branch } : result;
        };
        try {
          return await queueRepositoryOperation(repository, attempt);
        } catch (error) {
          if (error.lindseySyncFailed || (options.automatic && isTransientNetworkFailure(error))) throw error;
          // Conflicts differ from a dirty checkout and must never be stashed.
          await repository.status();
          if (isConflictState(repository)) {
            return await offerConflictRecoveryOptions(vscode, repository);
          }
          if (!isBlockedByLocalChanges(error)) throw error;
          return await offerBlockedChangesOptions(vscode, repository, command, attempt);
        }
      } catch (error) {
        throw explainGitError(error);
      } finally {
        if (createsBranch) creatingBranch = false;
      }
    }));
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('sweetiebot.listBranchStrip', async (uri, options = {}) => {
      const repository = await resolveRepository(uri);
      // The workbench already knows this base; avoid an unnecessary ls-remote
      // before the first local-only branch listing.
      const defaultBranch = options.defaultBranch ||
        await resolveDefaultBranch(repository, options.remote || 'origin');
      return listBranchStrip(repository, { ...options, defaultBranch });
    }),
    vscode.commands.registerCommand('sweetiebot.checkoutBranchStrip', async (uri, options = {}) => {
      try {
        const repository = await resolveRepository(uri);
        return await queueRepositoryOperation(repository, async () => {
          await requireFinalizedCommit(repository, { background: false });
          if (options.pullRequest) {
            const branch = await preparePullRequestBranch(repository.rootUri.fsPath, options.pullRequest);
            if (!await routeBranch(vscode, repository, { branch }))
              throw new Error('Could not open the PR worktree; the source checkout was preserved.');
            return true;
          }
          if (await routeBranch(vscode, repository, options)) return options.branch;
          if (options.existingOnly) return false;
          return checkoutBranchStrip(repository, {
            ...options,
            checkoutInPlace: work => withCheckoutMaintenance(repository.rootUri.fsPath, work, { vscode }),
            onOccupiedWorktree: destination =>
              routeExistingBranchWorktree(vscode, repository, destination, options)
          });
        });
      } catch (error) {
        throw explainGitError(error);
      }
    })
  );

  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.deleteEmptyBranch', async (uri, options = {}) => {
    try {
      const repository = await resolveRepository(uri);
      if (await findExperimentWorkspace(vscode, repository.rootUri?.fsPath)) {
        throw new Error('Use the Trash button to close this trial workspace.');
      }
      const defaultBranch = await resolveDefaultBranch(repository, options.remote || 'origin');
      const branch = options.branch;
      if (!branch || branch === defaultBranch) throw new Error('Select a non-default branch to delete.');
      await requireFinalizedCommit(repository, { refs: [branch] });
      return await queueRepositoryOperation(repository, async () => {
        const result = await deleteEmptyBranch(repository, {
          branch, defaultBranch, remote: options.remote || 'origin'
        });
        await recordDeletedBranchReturn(repository, branch, defaultBranch);
        if (defaultBranch === 'main') await routeBranch(vscode, repository, { branch: defaultBranch });
        return result;
      });
    } catch (error) {
      throw explainGitError(error);
    }
  }));

  context.subscriptions.push(
    vscode.commands.registerCommand('sweetiebot.isTrialWorkspace', async uri => {
      const repository = await resolveRepository(uri);
      return Boolean(await findExperimentWorkspace(vscode, repository.rootUri?.fsPath));
    }),
    vscode.commands.registerCommand('sweetiebot.resolveDefaultBranch', async (uri, options) => {
      try {
        const repository = await resolveRepository(uri);
        return await resolveDefaultBranch(repository, options?.remote || 'origin');
      } catch (error) {
        throw explainGitError(error);
      }
    }),
    vscode.commands.registerCommand('sweetiebot.beginCommit', async (uri, options) => {
      const repository = await resolveRepository(uri);
      return queueRepositoryOperation(repository, async () => {
        const token = beginRepositoryCommit(repository);
        if (options?.waitForPush) await armSpellcheckPushGate(repository, token);
        return token;
      });
    }),
    vscode.commands.registerCommand('sweetiebot.endCommit', async (uri, options) => {
      const repository = await resolveRepository(uri);
      const result = await queueRepositoryOperation(repository, async () => {
        try {
          await releaseSpellcheckPushGate(repository, options?.gateToken, options?.pushed === true);
        } finally {
          endRepositoryCommit(repository, options?.gateToken);
        }
      });
      // A finished commit may unblock an incoming fast-forward.
      run();
      return result;
    })
  );

  if (vscode.window?.createOutputChannel) registerSyncReportPublisher(vscode, context);

  let scanning = false, rescanRequested = false, disposed = false, gitApi;
  const lastFetch = new WeakMap();
  const retryAfter = new WeakMap();
  const networkBackoff = new WeakMap();
  const listeners = new Map();
  const fingerprint = repository => {
    const state = repository.state || {};
    const head = state.HEAD || {};
    return JSON.stringify([head.name, head.commit, head.upstream?.remote, head.upstream?.name,
      head.ahead, head.behind, state.mergeChanges?.length]);
  };
  const watch = repository => {
    if (!repository?.rootUri || listeners.has(repository)) return;
    let previous = fingerprint(repository);
    const disposable = repository.state?.onDidChange?.(() => {
      const current = fingerprint(repository);
      if (current === previous) return; // Ignore unrelated status/working-tree redraws.
      previous = current;
      run(); // Commit, push, fetch and checkout changes are checked promptly.
    });
    listeners.set(repository, disposable || { dispose() {} });
  };
  const scan = async () => {
    if (disposed) return;
    if (scanning) { rescanRequested = true; return; }
    scanning = true;
    try {
      const extension = vscode.extensions.getExtension('vscode.git');
      if (!extension) return;
      const git = await extension.activate();
      if (!gitApi) {
        gitApi = git.getAPI(1);
        if (typeof gitApi.onDidOpenRepository === 'function') {
          context.subscriptions.push(gitApi.onDidOpenRepository(repository => {
            watch(repository);
            run();
          }));
        }
        if (typeof gitApi.onDidCloseRepository === 'function') {
          context.subscriptions.push(gitApi.onDidCloseRepository(repository => {
            listeners.get(repository)?.dispose();
            listeners.delete(repository);
          }));
        }
      }
      const repositories = gitApi.repositories ?? [];
      const openRoots = new Set(repositories.map(repository => repository.rootUri.fsPath));
      const checkedDefaultWorktrees = new Set();
      for (const repository of repositories) {
        if (disposed || repository.rootUri.scheme !== 'file') continue;
        watch(repository);
        const head = repository.state.HEAD;
        if (!head?.name || commitInProgress(repository)) continue;
        const now = Date.now();
        if (now < (retryAfter.get(repository) ?? 0)) continue;
        const fetch = now >= (networkBackoff.get(repository)?.until ?? 0)
          && (!lastFetch.has(repository) || now - lastFetch.get(repository) >= 60000);
        // Git may discover an incoming commit through another fetch. Pull it
        // promptly instead of waiting for our next network-fetch interval.
        if (!fetch && (!head.behind || head.ahead)) continue;
        await queueRepositoryOperation(repository, async () => {
          if (disposed || commitInProgress(repository)) return;
          await repository.status();
          // Follow the branch that was scanned, including tracked topic branches.
          // A checkout while this operation was queued must wait for the next scan.
          if (disposed || repository.state.HEAD?.name !== head.name) return;
          try {
            const stdout = await readRepositoryGitSetting(async args =>
              (await promisify(execFile)('git', args, {
                cwd: repository.rootUri.fsPath, timeout: 10000
              })).stdout, 'sweetiebot.auto-pull-clean', ['--bool']);
            if (stdout.trim() !== 'true') return;
          } catch (error) {
            if (error.code !== 1) return; // An unset preference defaults to enabled.
          }
          let defaultFetchError;
          if (fetch) {
            lastFetch.set(repository, Date.now());
            // A topic window may be the only open window for this Git repository.
            await autoPullDefaultWorktree(repository, openRoots, checkedDefaultWorktrees).catch(error => {
              if (isTransientNetworkFailure(error)) defaultFetchError = error;
            });
            if (disposed || repository.state.HEAD?.name !== head.name) return;
          }
          await autoPullClean(repository, { fetch });
          if (defaultFetchError) throw defaultFetchError;
          retryAfter.delete(repository);
          if (fetch) networkBackoff.delete(repository);
        }).catch(error => {
          if (isTransientNetworkFailure(error)) {
            const delay = Math.min(300000, (networkBackoff.get(repository)?.delay ?? 30000) * 2);
            networkBackoff.set(repository, { delay, until: Date.now() + delay });
          } else {
            // Respect a backoff before retrying overlapping changes.
            retryAfter.set(repository, Date.now() + 5000);
          }
        }); // Git preserves edits when an incoming path overlaps.
      }
    } finally {
      scanning = false;
      if (rescanRequested && !disposed) {
        rescanRequested = false;
        run();
      }
    }
  };
  const run = () => void scan().catch(() => {});
  // Git change events are immediate; the minute timer is only a safety net.
  const timer = setInterval(run, 60000);
  timer.unref?.();
  context.subscriptions.push({ dispose() {
    disposed = true;
    clearInterval(timer);
    for (const listener of listeners.values()) listener.dispose();
    listeners.clear();
  } });
  run();
}

module.exports = {
  resolveDefaultBranch,
  returnHome,
  createBranch,
  publishBranch,
  pushCommittedBranch,
  deleteBranch,
  deleteEmptyBranch,
  remoteBranchTip,
  deletePublishedBranch,
  deleteUnverifiedLocalBranch,
  confirmUnverifiedLocalDeletion,
  syncBranch,
  registerBranchCommands,
  autoPullClean,
  autoPullDefaultWorktree,
  beginRepositoryCommit,
  endRepositoryCommit,
  commitInProgress,
  isTransientNetworkFailure,
  formatGitError,
  explainGitError,
  isBlockedByLocalChanges,
  offerBlockedChangesOptions,
  stashLocalChanges
};
