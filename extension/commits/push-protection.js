'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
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
  return process.env.SWEETIEBOT_PUSH_PYTHON || 'python3';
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

async function waitForReview(root, review) {
  const controller = new AbortController();
  const id = await new Promise(resolve => {
    const timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, 10 * 60 * 1000);
    timer.unref();
    const finish = (approved, id) => {
      clearTimeout(timer);
      resolve(approved ? id : undefined);
    };
    void showBlocked(root, review, finish, { signal: controller.signal }).catch(() => finish(false));
  });
  return id;
}

async function protectedGitPush(run, args, options, git = defaultGit()) {
  const { beforeReviewRetry, ...execution } = options;
  const directory = args.lastIndexOf('-C');
  const root = directory < 0 ? execution.cwd : args[directory + 1];
  const access = createReviewAccess(run, git);
  const execute = async expectedReview => {
    try {
      return await run(pythonExecutable(), [scanner(), '--push', git, ...args], {
        ...execution, timeout: 540000,
        ...(expectedReview && { env: { ...(execution.env ?? process.env), SWEETIEBOT_EXPECTED_PUSH_REVIEW: expectedReview } })
      });
    } catch (error) {
      const stderr = String(error.stderr || '');
      const detail = stderr.split(/\r?\n/).find(line => line.startsWith(blockPrefix));
      if (!detail) throw error;
      const reviewId = /^Sweetiebot push review: ([a-f0-9]{64})\r?$/m.exec(stderr)?.[1];
      const review = root ? await access.read(root).catch(() => null) : null;
      const blocked = Object.assign(new Error(detail),
        { code: 'SWEETIEBOT_SENSITIVE_CONTENT', reviewRoot: review ? root : undefined });
      if (showBlocked && !expectedReview && reviewId && review?.id === reviewId &&
          review.enforcement === 'review' && review.findings.length && !review.issues.length) {
        const authorizedId = await waitForReview(root, review);
        if (!authorizedId) throw blocked;
        if (beforeReviewRetry) {
          try { await beforeReviewRetry(); } catch { throw blocked; }
        }
        return execute(authorizedId);
      }
      if (showBlocked) await showBlocked(root, review || { unavailable: true }).catch(() => {});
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
  const environment = { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
  for (const key of Object.keys(environment)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete environment[key];
  }
  const gh = process.env.KEFANIA_GH_COMMAND ||
    ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(existsSync) || 'gh';
  environment.GIT_CONFIG_COUNT = '1';
  environment.GIT_CONFIG_KEY_0 = 'credential.helper';
  environment.GIT_CONFIG_VALUE_0 = '!' + gh + ' auth git-credential';
  const args = [scanner(), '--inspect-plan', git, url, localSha, remoteSha, localRef, remoteRef];
  const execute = expectedReview => run(pythonExecutable(), args, {
    cwd: root, timeout: 540000, maxBuffer: 2 * 1024 * 1024,
    env: expectedReview ? { ...environment, SWEETIEBOT_EXPECTED_PUSH_REVIEW: expectedReview } : environment
  });
  let passed = false;
  try {
    await execute();
    passed = true;
  } catch (error) {
    const detail = String(error.stderr || '').split(/\r?\n/).find(line => line.startsWith(blockPrefix));
    if (!detail) throw error;
    const access = createReviewAccess(run, git);
    const review = await access.read(root).catch(() => null);
    const blocked = Object.assign(new Error(detail),
      { code: 'SWEETIEBOT_SENSITIVE_CONTENT', reviewRoot: review ? root : undefined });
    if (showBlocked && beforeReviewRetry && review?.findings?.length && !review.issues?.length &&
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
        const retryReview = await access.read(root).catch(() => null);
        if (showBlocked) await showBlocked(root, retryReview || { unavailable: true }).catch(() => {});
        throw Object.assign(new Error(retryDetail),
          { code: 'SWEETIEBOT_SENSITIVE_CONTENT', reviewRoot: retryReview ? root : undefined });
      }
    } else {
      if (showBlocked) await showBlocked(root, review || { unavailable: true }).catch(() => {});
      throw blocked;
    }
  }
  if (!passed) throw Error('The local Git publication plan was not inspected.');
  const plan = Object.freeze({ endpoint: route, method: verb,
    fingerprint: publicationFingerprint(route, verb, body), treeSha, baseSha, headSha });
  verifiedPublicationPlans.add(plan);
  return plan;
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
  if (showBlocked) void showBlocked(undefined, { unavailable: true }).catch(() => {});
  throw Object.assign(new Error(blockPrefix + ': this operation has no locally inspectable push.'),
    { code: 'SWEETIEBOT_SENSITIVE_CONTENT' });
}

function createReviewAccess(run, git = defaultGit()) {
  const call = async (root, action, ...args) => {
    const result = await run(pythonExecutable(), [scanner(), action, git, ...args.map(String)],
      { cwd: root, timeout: 540000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(result.stdout);
  };
  const object = async (root, oid, kind, size) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) || !['blob', 'commit', 'tag'].includes(kind)) {
      throw new Error('Invalid review snapshot object.');
    }
    const options = { cwd: root, timeout: 15000, maxBuffer: 12 * 1024 * 1024,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' } };
    const args = size ? ['cat-file', '-s', oid] : ['cat-file', kind, oid];
    const { stdout } = await run(defaultGit(), args, { ...options, ...(!size && { encoding: 'buffer' }) });
    return size ? Number(stdout) : Buffer.from(stdout);
  };
  return {
    read: root => call(root, '--review'),
    rescan: (root, id) => call(root, '--rescan', id),
    authorize: (root, id) => call(root, '--authorize', id),
    navigate: (root, id, index) => call(root, '--navigate', id, index),
    size: (root, oid, kind) => object(root, oid, kind, true),
    content: (root, oid, kind) => object(root, oid, kind, false)
  };
}

function registerNativePushProtection(vscode, context, run) {
  const show = require('./sensitive-review').registerSensitiveReview(vscode, context, createReviewAccess(run));
  showBlocked = (root, review, resolve, options) => show(root ? vscode.Uri.file(root) : undefined, review, resolve, options);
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
          [scanner(), '--prepare', git || defaultGit(), directory, ...args], { cwd: root.fsPath });
        const protectedArgs = JSON.parse(result.stdout);
        leases.set(directory, true);
        return { directory, args: protectedArgs };
      } catch (error) {
        await remove(directory);
        if (String(error.stderr || '').includes(blockPrefix)) {
          await show(root, { unavailable: true });
        }
        throw error;
      }
    }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.confirmProtectedPushRetry',
    async (uri, git, expectedId) => {
      const root = vscode.Uri.from(uri);
      if (root.scheme !== 'file' || !root.fsPath) return undefined;
      const review = await createReviewAccess(run, git).read(root.fsPath).catch(() => null);
      if (!review || review.id !== expectedId) return undefined;
      if (review.issues.length || !review.findings.length || review.enforcement !== 'review') {
        await show(root, review);
        return undefined;
      }
      return new Promise((resolve, reject) => {
        void show(root, review, (authorized, id) => resolve(authorized ? id : undefined)).catch(reject);
      });
    }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.releaseProtectedPush', async directory => {
    if (leases.delete(directory)) await remove(directory);
  }));
  return show;
}

module.exports = { createReviewAccess, guardRemotePublication, inspectGitPublicationPlan, withInspectablePublicationPlan,
  protectedGitPush, registerNativePushProtection, requireInspectablePublication };
