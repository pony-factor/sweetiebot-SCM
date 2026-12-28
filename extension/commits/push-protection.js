'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const candidates = [
  path.join(__dirname, 'push-protection.py'),
  path.join(__dirname, '../push-protection.py'),
  path.join(__dirname, '../../scripts/sensitive/push-protection.py')
];
const scanner = () => {
  const script = candidates.find(existsSync);
  if (!script) throw new Error('Sensitive content protection is unavailable. Repair Sweetiebot before pushing.');
  return script;
};
function pythonExecutable() {
  const runtime = path.join(__dirname, '../ui/python-runtime.js');
  if (existsSync(runtime)) return require(runtime).resolvePythonExecutable();
  return process.env.SWEETIEBOT_PUSH_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

const defaultGit = () => process.env.SCM_TOOLKIT_REAL_GIT || (existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git');
const blockPrefix = 'Sweetiebot sensitive content protection blocked publication';
const publicationContext = new AsyncLocalStorage();
const verifiedPublicationPlans = new WeakSet();
let showBlocked;

function normalizePublicationEndpoint(endpoint) {
  return decodeURIComponent(String(endpoint).split('?')[0]).replace(/^\/+/, '');
}

function publicationFingerprint(endpoint, method, body) {
  return createHash('sha256').update(JSON.stringify([
    normalizePublicationEndpoint(endpoint), String(method || 'GET').toUpperCase(),
    body === undefined ? null : body
  ])).digest('hex');
}

async function waitForReview(root, review, signal) {
  const controller = new AbortController();
  const id = await new Promise(resolve => {
    const cancel = () => {
      controller.abort();
      finish(false);
    };
    const finish = (approved, id) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(approved ? id : undefined);
    };
    const timer = setTimeout(cancel, 10 * 60 * 1000);
    timer.unref();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    void showBlocked(root, review, finish, { signal: controller.signal })
      .then(opened => { if (!opened) finish(false); }, () => finish(false));
  });
  return id;
}

async function protectedGitPush(run, args, options, git = defaultGit()) {
  const { beforeReviewRetry, ...execution } = options;
  const directory = args.lastIndexOf('-C');
  const root = directory < 0 ? execution.cwd : args[directory + 1];
  const access = createReviewAccess(run, git);
  const attempt = randomBytes(16).toString('hex');
  const execute = async expectedReview => {
    try {
      return await run(pythonExecutable(), [scanner(), '--push', git, ...args], {
        windowsHide: true,
        ...execution, timeout: 540000,
        env: { ...(execution.env ?? process.env), SWEETIEBOT_NATIVE_PUSH_ATTEMPT: attempt,
          ...(expectedReview && { SWEETIEBOT_EXPECTED_PUSH_REVIEW: expectedReview }) }
      });
    } catch (error) {
      const stderr = String(error.stderr || '');
      const detail = stderr.split(/\r?\n/).find(line => line.startsWith(blockPrefix));
      if (!detail) throw error;
      const reviewId = /^Sweetiebot push review: ([a-f0-9]{64})\r?$/m.exec(stderr)?.[1];
      const found = root && !expectedReview && reviewId ? await access.read(root).catch(() => null) : null;
      const review = found?.id === reviewId && found?.presentation?.attempt === attempt ? found : null;
      const blocked = Object.assign(new Error(detail),
        { code: 'SWEETIEBOT_SENSITIVE_CONTENT', reviewRoot: review ? root : undefined });
      if (showBlocked && !expectedReview && reviewId && review?.id === reviewId &&
          review.enforcement === 'review' && review.findings.length && !review.issues.length) {
        const authorizedId = await waitForReview(root, review, execution.signal);
        if (!authorizedId) throw blocked;
        if (beforeReviewRetry) {
          try { await beforeReviewRetry(); } catch { throw blocked; }
        }
        return execute(authorizedId);
      }
      if (showBlocked && review && !execution.signal?.aborted) await showBlocked(root, review).catch(() => {});
      throw blocked;
    }
  };
  return execute();
}

function guardRemotePublication(endpoint, method, body) {
  const verb = String(method || 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return;
  const route = normalizePublicationEndpoint(endpoint);
  if (verb === 'DELETE' && /\/git\/refs\//i.test(route)) return;
  const createsObjects = /\/(?:pulls\/\d+\/(?:merge(?:-async)?|update-branch)|git\/(?:refs|commits|trees|blobs|tags)|contents|stacks?\/[^/]+\/merge)(?:\/|$)/i;
  const publishesGraphQL = route === 'graphql' &&
    /\b(?:mergePullRequest|enqueuePullRequest|enablePullRequestAutoMerge|createCommitOnBranch|createRef|updateRefs?)\b/.test(body?.query || '');
  if (createsObjects.test(route) || publishesGraphQL) {
    const context = publicationContext.getStore();
    if (context && !context.used && context.plan.endpoint === route && context.plan.method === verb &&
        context.plan.fingerprint === publicationFingerprint(route, verb, body)) {
      context.used = true;
      return;
    }
    requireInspectablePublication();
  }
}

async function inspectGitPublicationPlan(run, options, git = defaultGit()) {
  const { root, url, localSha, remoteSha, localRef, remoteRef, endpoint, method, body,
    beforeReviewRetry, env = {}, treeSha, baseSha, headSha } = options || {};
  const route = normalizePublicationEndpoint(endpoint);
  const verb = String(method || '').toUpperCase();
  const validOid = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value || '');
  const restMerge = /^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pulls\/\d+\/merge$/i.test(route) &&
    verb === 'PUT' && ['squash', 'rebase'].includes(body?.merge_method) && validOid(body?.sha);
  const graphMerge = route === 'graphql' && verb === 'POST' && typeof body?.query === 'string' &&
    /\bmergePullRequest\b/.test(body.query) && /\bmergeMethod\s*:\s*SQUASH\b/.test(body.query);
  if (typeof run !== 'function' || !path.isAbsolute(root || '') ||
      !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/i.test(url || '') ||
      !validOid(localSha) || !validOid(remoteSha) || localSha === remoteSha ||
      !validOid(treeSha) || !validOid(headSha) || baseSha !== remoteSha ||
      !/^refs\/sweetiebot\/merge-plan\/[^\s]+$/.test(localRef || '') ||
      !localRef.endsWith('/' + headSha) || !/^refs\/heads\/[^\s]+$/.test(remoteRef || '') ||
      (restMerge && body.sha !== headSha) ||
      (graphMerge && !body.query.includes('expectedHeadOid:' + JSON.stringify(headSha))) ||
      (!restMerge && !graphMerge)) {
    throw Error('Invalid inspectable local Git publication plan.');
  }
  const attempt = randomBytes(16).toString('hex');
  const environment = { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1',
    SWEETIEBOT_NATIVE_PUSH_ATTEMPT: attempt };
  for (const key of Object.keys(environment)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete environment[key];
  }
  const gh = process.env.KEFANIA_GH_COMMAND ||
    ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(existsSync) || 'gh';
  environment.GIT_CONFIG_COUNT = '1';
  environment.GIT_CONFIG_KEY_0 = 'credential.helper';
  environment.GIT_CONFIG_VALUE_0 = '!' + gh + ' auth git-credential';
  const fingerprint = publicationFingerprint(route, verb, body);
  const args = [scanner(), '--inspect-plan', git, url, localSha, remoteSha, localRef, remoteRef, fingerprint];
  const execute = expectedReview => run(pythonExecutable(), args, {
    windowsHide: true,
    cwd: root, timeout: 540000, maxBuffer: 2 * 1024 * 1024,
    env: expectedReview ? { ...environment, SWEETIEBOT_EXPECTED_PUSH_REVIEW: expectedReview } : environment
  });
  let passed = false;
  try {
    await execute();
    passed = true;
  } catch (error) {
    const stderr = String(error.stderr || '');
    const detail = stderr.split(/\r?\n/).find(line => line.startsWith(blockPrefix));
    const reviewId = /^Sweetiebot push review: ([a-f0-9]{64})\r?$/m.exec(stderr)?.[1];
    if (!detail) throw error;
    const access = createReviewAccess(run, git);
    const found = reviewId ? await access.read(root).catch(() => null) : null;
    const review = found?.id === reviewId && found?.presentation?.attempt === attempt ? found : null;
    const blocked = Object.assign(new Error(detail),
      { code: 'SWEETIEBOT_SENSITIVE_CONTENT', reviewRoot: review ? root : undefined });
    if (showBlocked && beforeReviewRetry && reviewId && review?.id === reviewId &&
        review.findings.length && !review.issues.length &&
        review.enforcement === 'review') {
      const authorizedId = await waitForReview(root, review);
      if (!authorizedId) throw blocked;
      try {
        await beforeReviewRetry();
        await execute(authorizedId);
        passed = true;
      } catch (retryError) {
        const retryDetail = String(retryError.stderr || '').split(/\r?\n/).find(line => line.startsWith(blockPrefix));
        if (!retryDetail) throw retryError;
        throw Object.assign(new Error(retryDetail),
          { code: 'SWEETIEBOT_SENSITIVE_CONTENT', reviewRoot: root });
      }
    } else {
      if (showBlocked && review) await showBlocked(root, review).catch(() => {});
      throw blocked;
    }
  }
  if (!passed) throw Error('The local Git publication plan was not inspected.');
  const plan = Object.freeze({ endpoint: route, method: verb,
    fingerprint, treeSha, baseSha, headSha });
  verifiedPublicationPlans.add(plan);
  return plan;
}

// A clean, already-public GitHub test merge is itself publication evidence.
// Read it without credentials, and derive the request only from public PR data.
// Never grant this optimization for private, stale, custom, or unverified content.
async function inspectPublicSquashPlan(repository, number, selected, { graphql = false } = {}) {
  // The standalone Git wrapper also installs this file at its runtime root.
  // Public PR evidence is an extension-only operation; never load merge modules
  // or attempt to authorize a public merge from the flattened wrapper copy.
  if (path.basename(__dirname) !== 'commits') return null;
  const mergeDirectory = path.join(__dirname, '..', 'merge');
  const oid = value => /^[a-f0-9]{40}$/i.test(value || '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(number) ||
      number < 1 || !oid(selected?.headSha) || !oid(selected?.baseSha)) return null;
  const root = 'repos/' + repository;
  const route = root + '/pulls/' + number;
  const read = async (endpoint, refresh = false) => {
    const response = await fetch('https://api.github.com/' + endpoint, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
        ...(refresh ? { 'Cache-Control': 'no-cache' } : {}) },
      ...(refresh ? { cache: 'reload' } : {}),
      redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw Error('Public GitHub evidence unavailable.');
    return response.json();
  };
  try {
    const samePublicRepo = repo => repo?.private === false &&
      (!repo.visibility || repo.visibility === 'public') &&
      repo.full_name?.toLowerCase() === repository.toLowerCase();
    let pr, treeSha;
    for (let attempt = 0; attempt < 2; attempt++) {
      const refresh = attempt === 1;
      pr = await read(route, refresh);
      if (pr.number !== number || pr.state !== 'open' || pr.draft || pr.merged_at ||
          pr.stack || pr.mergeable !== true || !samePublicRepo(pr.head?.repo) ||
          !samePublicRepo(pr.base?.repo) || pr.head.sha !== selected.headSha ||
          !oid(pr.base.sha) || pr.head.ref !== selected.head || pr.base.ref !== selected.base ||
          pr.title !== selected.title || !oid(pr.merge_commit_sha) || !pr.user?.login ||
          !['User', 'Bot'].includes(pr.user.type)) return null;
      let stale = pr.base.sha !== selected.baseSha;
      if (!stale) {
        const preview = await read(root + '/commits/' + pr.merge_commit_sha, refresh);
        treeSha = preview?.commit?.tree?.sha;
        if (preview.sha !== pr.merge_commit_sha || preview.parents?.length !== 2 ||
            !oid(preview.parents[0].sha) || preview.parents[1].sha !== selected.headSha ||
            !oid(treeSha)) return null;
        stale = preview.parents[0].sha !== selected.baseSha;
      }
      if (!stale) break;
      // GitHub can lag behind its live branch tip when computing a public
      // test merge. Bypass caches once, but never authorize the older tree.
      if (refresh) return Object.freeze({ stalePreview: true });
    }
    const { readCommits, squashMessage } = require(path.join(mergeDirectory, 'squash-attribution'));
    const [baseCommit, commits] = await Promise.all([
      read(root + '/commits/' + selected.baseSha),
      readCommits(([endpoint]) => read(endpoint), repository, number)
    ]);
    if (baseCommit.sha !== selected.baseSha || !oid(baseCommit?.commit?.tree?.sha) ||
        treeSha === baseCommit.commit.tree.sha || !commits.length ||
        commits.at(-1)?.sha !== selected.headSha || commits.some(commit => !oid(commit.sha))) return null;
    const author = require(path.join(mergeDirectory, 'human-squash-merge')).verifiedHumanAuthor(commits);
    const openerIsAuthor = pr.user.type === 'User' &&
      pr.user.login.toLowerCase() === author.login.toLowerCase();
    const prepared = squashMessage(pr.title, number, commits, {
      primaryAuthor: openerIsAuthor ? author : undefined
    });
    let endpoint = route + '/merge', method = 'PUT';
    let body = { sha: selected.headSha, merge_method: 'squash',
      commit_title: prepared.title, commit_message: prepared.message };
    if (graphql) {
      if (!openerIsAuthor || typeof pr.node_id !== 'string' || !pr.node_id) return null;
      const input = { pullRequestId: pr.node_id, expectedHeadOid: selected.headSha,
        authorEmail: author.email, commitHeadline: prepared.title, commitBody: prepared.message };
      const fields = Object.entries(input).map(([key, value]) => key + ':' + JSON.stringify(value)).join(',');
      endpoint = 'graphql';
      method = 'POST';
      body = { query: 'mutation { mergePullRequest(input:{' + fields +
        ',mergeMethod:SQUASH}) { pullRequest { merged mergeCommit { oid } } } }' };
    }
    const permit = Object.freeze({ endpoint, method,
      fingerprint: publicationFingerprint(endpoint, method, body),
      treeSha, baseSha: selected.baseSha, headSha: selected.headSha });
    verifiedPublicationPlans.add(permit);
    return Object.freeze({ publicPermit: permit, treeSha, baseSha: selected.baseSha,
      headSha: selected.headSha, message: prepared.title + '\n\n' + prepared.message });
  } catch {
    // An unavailable or incomplete public proof is not an authorization.
    return null;
  }
}

async function withInspectablePublicationPlan(plan, operation) {
  if (!verifiedPublicationPlans.has(plan) || typeof operation !== 'function') {
    throw Error('A verified local Git publication plan is required.');
  }
  verifiedPublicationPlans.delete(plan);
  const context = { plan, used: false };
  const result = await publicationContext.run(context, operation);
  if (!context.used) throw Error('The inspected Git publication plan did not match the GitHub merge request.');
  return result;
}

function requireInspectablePublication() {
  throw Object.assign(new Error(blockPrefix + ': this operation has no locally inspectable push.'),
    { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
}

function createReviewAccess(run, git = defaultGit(), launch = spawn) {
  const call = async (root, action, ...args) => {
    const result = await run(pythonExecutable(), [scanner(), action, git, ...args.map(String)],
      { windowsHide: true, cwd: root, timeout: 540000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(result.stdout);
  };
  const object = async (root, oid, kind, size) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) || !['blob', 'commit', 'tag'].includes(kind)) {
      throw new Error('Invalid review snapshot object.');
    }
    const options = { windowsHide: true, cwd: root, timeout: 15000, maxBuffer: 12 * 1024 * 1024,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' } };
    const args = size ? ['cat-file', '-s', oid] : ['cat-file', kind, oid];
    const { stdout } = await run(defaultGit(), args, { ...options, ...(!size && { encoding: 'buffer' }) });
    return size ? Number(stdout) : Buffer.from(stdout);
  };
  return {
    read: root => call(root, '--current-review'),
    hold: (root, id, attempt, automatic, lost) => new Promise(resolve => {
      const child = launch(pythonExecutable(), [scanner(), '--hold-review-panel', git, id, attempt,
        automatic ? 'auto' : 'explicit'], { windowsHide: true, cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
      let claimed = false;
      const release = () => {
        claimed = false;
        child.stdin.end();
      };
      child.stdin.on('error', () => resolve(null));
      child.on('error', () => resolve(null));
      child.on('close', () => {
        if (claimed) lost();
        resolve(null);
      });
      child.stdout.setEncoding('utf8');
      let received = '';
      child.stdout.on('data', chunk => {
        received += chunk;
        if (!received.includes('\n')) return;
        claimed = received === 'claimed\n' || received === 'claimed\r\n';
        if (!claimed) release();
        resolve(claimed ? release : null);
      });
    }),
    previews: async (root, id) => {
      try {
        // This response is for the local panel only. Never propagate process errors
        // from this command, since execFile can attach captured source to them.
        const { stdout } = await run(pythonExecutable(), [scanner(), '--review-previews', git, id],
          { windowsHide: true, cwd: root, timeout: 120000, maxBuffer: 256 * 1024 * 1024 });
        const result = JSON.parse(stdout);
        if (Array.isArray(result?.findings) && Array.isArray(result.lines)) return result;
      } catch {}
      return null;
    },
    rescan: (root, id, attempt) => call(root, '--rescan-current', id, attempt),
    authorize: (root, id, attempt) => call(root, '--authorize-current', id, attempt),
    navigate: (root, id, index) => call(root, '--navigate', id, index),
    size: (root, oid, kind) => object(root, oid, kind, true),
    content: (root, oid, kind) => object(root, oid, kind, false)
  };
}

function registerNativePushProtection(vscode, context, run, launch) {
  const show = require('./sensitive-review').registerSensitiveReview(vscode, context, createReviewAccess(run, undefined, launch));
  showBlocked = (root, review, resolve, options) => show(vscode.Uri.file(root), review, resolve, { ...options, automatic: true });
  const leases = new Map();
  const remove = directory => fs.rm(directory, { recursive: true, force: true });
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.prepareProtectedPush',
    async (uri, args, git) => {
      const root = vscode.Uri.from(uri);
      if (root.scheme !== 'file' || !root.fsPath || !Array.isArray(args)
          || args[0] !== 'push' || !args.every(arg => typeof arg === 'string')) {
        throw new Error('Sensitive content protection requires a local Git push.');
      }
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-protected-push-'));
      try {
        const result = await run(pythonExecutable(),
          [scanner(), '--prepare', git || defaultGit(), directory, ...args], { windowsHide: true, cwd: root.fsPath });
        const protectedArgs = JSON.parse(result.stdout);
        leases.set(directory, true);
        return { directory, args: protectedArgs, attempt: randomBytes(16).toString('hex') };
      } catch (error) {
        await remove(directory);
        throw error;
      }
    }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.confirmProtectedPushRetry',
    async (uri, git, expectedId, expectedAttempt) => {
      const root = vscode.Uri.from(uri);
      if (root.scheme !== 'file' || !root.fsPath || !expectedAttempt) return undefined;
      const review = await createReviewAccess(run, git).read(root.fsPath).catch(() => null);
      if (!review || review.id !== expectedId || review.presentation?.attempt !== expectedAttempt) return undefined;
      if (review.issues.length || !review.findings.length || review.enforcement !== 'review') {
        await show(root, review, undefined, { automatic: true });
        return undefined;
      }
      return waitForReview(root.fsPath, review);
    }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.releaseProtectedPush', async directory => {
    if (leases.delete(directory)) await remove(directory);
  }));
  return show;
}

module.exports = { createReviewAccess, guardRemotePublication, inspectGitPublicationPlan, inspectPublicSquashPlan, withInspectablePublicationPlan,
  protectedGitPush, registerNativePushProtection, requireInspectablePublication };
