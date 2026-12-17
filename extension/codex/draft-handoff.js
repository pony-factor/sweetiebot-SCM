'use strict';
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const MAX_REQUEST_BYTES = 100000;
const DRAFT_IDLE_MS = 60 * 60 * 1000;
const DRAFT_MAX_AGE_MS = 12 * DRAFT_IDLE_MS;
const CI_REFRESH_MS = 15000;
const PONY_IMAGE_LINK = /^\[!\[[^\]\n]+\]\(https:\/\/[^\s)]+\)\]\(https:\/\/[^\s)]+\)$/;

function validPonyProfile(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 60000) return false;
  let codeFence = false;
  for (const rawLine of value.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith(String.fromCharCode(96).repeat(3))) { codeFence = !codeFence; continue; }
    if (codeFence || (!line.startsWith('[!') && !line.startsWith('![') && !line.includes('!['))) continue;
    if (!PONY_IMAGE_LINK.test(line)) return false;
    const destinations = [...line.matchAll(/\((https:\/\/[^\s)]+)\)/g)].map(match => match[1]);
    if (destinations.length !== 2) return false;
    try {
      for (const destination of destinations) {
        const parsed = new URL(destination);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
      }
    } catch { return false; }
  }
  return true;
}

function gitHubReadDenied(error) {
  return !error?.rateLimited && [401, 403, 404].includes(error?.status);
}

function mergeAccessIssue(error, stage) {
  if (error?.code === 'SWEETIEBOT_APP_REPOSITORY_ACCESS') {
    return 'The Lindsey GitHub App does not have access to this repository. Check that its installation includes this repository.';
  }
  if (error?.code === 'SWEETIEBOT_APP_PERMISSIONS') return error.message;
  if (stage === 'reading-pr' && gitHubReadDenied(error)) {
    return 'Kefania could not read the pull request with the current GitHub credentials. Check repository access for the account or GitHub App used to merge.';
  }
}

function mergeFailure(error, stage) {
  const access = mergeAccessIssue(error, stage);
  if (access) return { kind: 'access', message: 'The pull request was published. ' + access +
    ' Open the PR link in GitHub to review or manage it with an account that has access.' };
  const message = String(error?.message || 'Merge failed. Check GitHub.');
  const kind = error?.code === 'SQUASH_AUTHOR_CHOICE_REQUIRED' ? 'method'
    : error?.code === 'SWEETIEBOT_CI_PENDING' ? 'ci-pending'
    : error?.code === 'SWEETIEBOT_CI_FAILED' ? 'ci-failed'
    : error?.code === 'SWEETIEBOT_MERGE_CONFLICT' || /resolve (?:the )?overlapping edits|merge conflicts? detected|conflicting files/i.test(message) ? 'conflict' : 'blocked';
  return { kind, message };
}

function refreshCI(state, now) {
  if (!state.result || state.mergeResult || state.merging || typeof state.onReadCI !== 'function' ||
      state.readingCI || now < state.nextCIRefresh) return;
  state.readingCI = true;
  state.ci ??= { state: 'loading', message: 'Checking CI status…' };
  const issue = state.mergeIssue;
  let retryAt = 0;
  void Promise.resolve().then(() => state.onReadCI(state.result)).then(ci => {
    if (state.mergeIssue !== issue) return;
    state.ci = ci;
    if (ci && ['pending', 'failed', 'passed'].includes(ci.state) && issue?.kind.startsWith('ci-')) {
      if (issue.kind === 'ci-' + ci.state) {
        issue.message = ci.message;
        state.errors.merge = ci.message;
      } else {
        delete state.mergeIssue;
        delete state.errors.merge;
      }
    }
  }, error => {
    if (error?.rateLimited && Number.isFinite(error.retryAt)) retryAt = error.retryAt;
    if (state.mergeIssue !== issue) return;
    state.ci = { state: 'unavailable', message: error?.rateLimited
      ? 'GitHub rate limited CI status updates. Retrying when the limit resets.'
      : gitHubReadDenied(error) ? 'Could not load checks for the published PR. Check that your VS Code GitHub account can access this repository, or open the PR link in GitHub.'
        : 'Could not load CI status from GitHub. Retrying…' };
  }).finally(() => {
    state.nextCIRefresh = Math.max(retryAt, state.mergeIssue === issue || !state.mergeIssue ? Date.now() + CI_REFRESH_MS : 0);
    state.readingCI = false;
  });
}

// Each independent workflow returns through a same-origin local intake page.
// Collecting a result never calls the publisher; only the confirmation button does.
async function createDraftHandoff(publish, { now = () => Date.now(), sweepMs = 30000 } = {}) {
  // Load the PR-only asset when starting a handoff so an incomplete install
  // cannot prevent unrelated SCM commands from registering during activation.
  const page = readFileSync(join(__dirname, '../ui/draft-confirmation.html'), 'utf8')
    .replace('__MARKDOWN_RENDERER__', readFileSync(join(__dirname, '../merge/dashboard-markdown.js'), 'utf8'));
  const { normalizeKefaniaClosePosition } = require('./kefania/close-position');
  const drafts = new Map();
  let sweep, disposed = false;
  const hasWork = state => state.publishing || state.merging || state.ponyCachePending || state.mergeHelpOpening;
  const expired = (state, time = now()) => !hasWork(state) && time >= state.expires;
  const release = id => {
    const state = drafts.get(id);
    if (!state) return;
    drafts.delete(id);
    void Promise.resolve().then(() => state.onExpire?.()).catch(() => {});
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(sweep);
    for (const id of drafts.keys()) release(id);
    server.close();
    server.closeIdleConnections?.();
  };
  async function publishDraft(id, state) {
    if (state.result) return state.result;
    if (state.attempted) throw new Error('Publication was already attempted. Check GitHub before starting again.');
    state.attempted = true;
    state.publishing = true;
    try {
      const result = await publish({path: `/kefania-draft/${id}`, query: new URLSearchParams(state.draft).toString()});
      if (!result?.url) throw new Error('PR could not be published. Check the VS Code notification and GitHub.');
      state.result = result;
      return result;
    } catch (error) { state.errors.publish = error.message; throw error; }
    finally { state.publishing = false; }
  }
  const server = createServer({ maxHeaderSize: MAX_REQUEST_BYTES }, async (request, response) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' https://derpibooru.org https://*.wikia.nocookie.net; img-src https:; base-uri 'none'; frame-ancestors 'none'");
    const json = (code, value) => { response.writeHead(code, {'Content-Type':'application/json'}); response.end(JSON.stringify(value)); };
    const fail = (code, error) => json(code, {error});
    const match = /^\/kefania-draft\/([0-9a-f-]{36})(?:\/(draft|pony|state|close|merge|merge-history|merge-local-signed|merge-help|artwork))?$/.exec(request.url);
    if (request.headers.host !== new URL(origin).host || !match) return fail(404, 'Unknown draft.');
    const kind = match[2];
    const state = drafts.get(match[1]);
    const time = now();
    if (!state || state.closing || expired(state, time)) return fail(410,
      'This confirmation expired. Check GitHub for the PR before starting a new workflow.');
    // The confirmation window polls /state while open. Keep a live workflow
    // usable during long-running commit/push and draft preparation, but still
    // expire unattended pages and enforce a hard cap on old capabilities.
    if (state && kind === 'state' && request.method === 'GET') {
      state.expires = Math.min(time + DRAFT_IDLE_MS, state.registeredAt + DRAFT_MAX_AGE_MS);
    }
    if (request.method === 'GET') {
      if (kind === 'artwork') return fail(405, 'Artwork references are collected by POST.');
      if (kind === 'state') refreshCI(state, time);
      if (kind === 'state') return json(200, { draft: state.draft, draftStopped: state.draftStopped, waitingForCommits: state.waitingForCommits, pony: state.pony, profile: state.profile, ponyArt: state.ponyArt, artworkRefreshPending: Boolean(state.artworkRefreshPending), artwork: state.artwork, artworkEnabled: typeof state.onArtwork === 'function', result: state.result, mergeResult: state.mergeResult, merging: Boolean(state.merging), mergeProgress: state.mergeProgress, ci: state.ci, ponyCachePending: Boolean(state.ponyCachePending), errors: state.errors, mergeChoice: state.mergeChoice, localSignedMergeAvailable: typeof state.onMergeLocalSigned === 'function', mergeIssue: state.mergeIssue, mergeHelpOpening: Boolean(state.mergeHelpOpening), mergeHelpOpened: Boolean(state.mergeHelpOpened), mergeHelpAvailable: typeof state.onMergeHelp === 'function', publishing: Boolean(state.publishing), attempted: Boolean(state.attempted), autoPublish: state.autoPublish, closeAfterMerge: (typeof state.closeAfterMerge === 'function' ? await state.closeAfterMerge() : state.closeAfterMerge) === true, ludicrousMode: (typeof state.ludicrousMode === 'function' ? await state.ludicrousMode() : state.ludicrousMode) === true, showKefaniaCloseButton: (typeof state.showKefaniaCloseButton === 'function' ? await state.showKefaniaCloseButton() : state.showKefaniaCloseButton) !== false, appearance: typeof state.appearance === 'function' ? await state.appearance() : state.appearance, kefaniaCloseButtonPosition: normalizeKefaniaClosePosition(typeof state.kefaniaCloseButtonPosition === 'function' ? await state.kefaniaCloseButtonPosition() : state.kefaniaCloseButtonPosition) });
      if (kind === 'close' || kind === 'merge' || kind === 'merge-history' || kind === 'merge-local-signed' || kind === 'merge-help') return fail(405, 'Use the confirmation page controls.');
      response.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); response.end(page); return;
    }
    if (request.method !== 'POST' || kind === 'state' || request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') return fail(403, 'Use the local confirmation page.');
    if (kind === 'merge' || kind === 'merge-history' || kind === 'merge-local-signed') {
      if (!state.result) return fail(409, 'Publish the pull request before merging.');
      if (state.mergeResult) return json(200, state.mergeResult);
      if (state.merging) return fail(409, 'Merge already in progress.');
      const merge = kind === 'merge-history' ? state.onMergePreservingCommits : kind === 'merge-local-signed' ? state.onMergeLocalSigned : state.onMerge;
      if (kind === 'merge-history' && state.mergeChoice !== 'SQUASH_AUTHOR_CHOICE_REQUIRED') return fail(409, 'Review the squash attribution choice first.');
      if (typeof merge !== 'function') return fail(503, 'Merging is unavailable in this confirmation window.');
      state.merging = true;
      state.mergeProgress = { stage: 'starting', startedAt: Date.now(), updatedAt: Date.now() };
      try {
        const result = await merge(state.result, detail => {
          if (!state.merging || typeof detail?.stage !== 'string') return;
          const stage = /^[a-z-]{1,48}$/.test(detail.stage) ? detail.stage : 'working';
          const prior = state.mergeProgress;
          const sameHead = !detail.sha || detail.sha === prior.checkHead;
          const ci = stage === 'checks-polled' && Array.isArray(detail.evidence)
            ? { state: detail.state, message: ({
                pending: 'CI checks are still running or queued.',
                failed: 'CI checks failed.',
                passed: detail.hasChecks === false ? 'GitHub has reported no CI checks.' : 'CI checks passed.'
              })[detail.state] || 'Checking CI status…', checks: detail.evidence }
            : sameHead ? prior.ci : undefined;
          state.mergeProgress = { stage, checksState: stage === 'checks-polled' ? detail.state : undefined,
            startedAt: prior.startedAt, updatedAt: Date.now(), checkHead: detail.sha || prior.checkHead, ci };
        });
        if (!result?.merged && !result?.published) throw new Error('GitHub did not confirm the merge. Check the pull request.');
        state.mergeResult = result;
        delete state.errors.merge;
        delete state.errors.mergeHelp;
        delete state.mergeIssue;
        return json(200, result);
      } catch (error) {
        if (error.code === 'SQUASH_AUTHOR_CHOICE_REQUIRED') state.mergeChoice = error.code;
        state.mergeIssue = mergeFailure(error, state.mergeProgress.stage);
        state.errors.merge = state.mergeIssue.message;
        return fail(409, state.errors.merge);
      } finally { state.merging = false; state.mergeProgress = undefined; }
    }
    if (kind === 'merge-help') {
      if (!state.result || state.mergeResult || !state.mergeIssue) return fail(409, 'A merge blocker is required to review recovery options.');
      if (state.mergeHelpOpening) return fail(409, 'Merge recovery options are already opening.');
      if (typeof state.onMergeHelp !== 'function') return fail(503, 'Merge recovery is not available in this workspace.');
      state.mergeHelpOpening = true;
      delete state.errors.mergeHelp;
      try {
        const opened = await state.onMergeHelp(state.result);
        if (opened === false) throw new Error('The recovery view did not open.');
        state.mergeHelpOpened = true;
        return json(200, { opened: true });
      } catch (error) {
        state.errors.mergeHelp = error.message || 'Could not open the resolution options.';
        return fail(409, state.errors.mergeHelp);
      } finally { state.mergeHelpOpening = false; }
    }
    if (kind === 'close') {
      if (typeof state.onClose !== 'function') return fail(503, 'Cannot close the confirmation window automatically. Use its window controls.');
      if (hasWork(state)) return fail(409, 'Wait for the current publication, merge, or cache operation to finish before closing.');
      state.closing = true;
      try {
        await state.onClose();
        json(200, {closed:true});
        release(match[1]);
        if (!drafts.size) dispose();
        return;
      } catch {
        state.closing = false;
        return fail(503, 'Could not close the confirmation window. Use its window controls.');
      }
    }
    if (state.draftStopped && (!kind || kind === 'draft')) return fail(409, state.draftStopped);
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > MAX_REQUEST_BYTES) return fail(413, 'Result exceeds the 100 KB size limit.');
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (kind === 'artwork') {
        if (!state.pony || !state.profile || typeof state.onArtwork !== 'function') return fail(409, 'Artwork cache unavailable.');
        if (typeof input.url !== 'string' || input.url.length > 2000 || typeof input.source !== 'string' || input.source.length > 2000) return fail(400, 'Invalid artwork.');
        if (state.artworkAttempts.has(input.url)) return json(200, { collected: kind });
        if (state.artworkAttempts.size >= 30) return fail(429, 'Artwork limit reached.');
        state.artworkAttempts.add(input.url);
        try {
          const entry = await state.onArtwork({url: input.url, source: input.source, alt: input.alt, credit: input.credit});
          if (entry) state.artwork = [...state.artwork.filter(item => item.key !== entry.key), entry].slice(0, 30);
          return json(200, { collected: kind });
        } catch { return fail(400, 'Artwork could not be cached.'); }
      }
      let newPonyProfile = false;
      if (kind === 'pony') {
        if (!validPonyProfile(input.profile)) return fail(400, 'Invalid pony profile. Use standard Markdown and complete linked HTTPS image syntax.');
        if (state.profile && state.artworkRefreshRequested) {
          if (state.ponyArt !== undefined) return json(200, { collected: kind });
          // Treat the result exclusively as new gallery entries, never as a biography.
          const known = new Set([...state.profile.matchAll(/https:\/\/[^\s)\]>]+/g)].map(match => match[0]));
          for (const item of state.artwork) { known.add(item.url); known.add(item.source); }
          const images = [];
          for (const match of input.profile.matchAll(/\[!\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)\]\((https:\/\/[^\s)]+)\)/g)) {
            const [, , url, source] = match;
            if (known.has(url) || known.has(source)) continue;
            try {
              if ([url, source].some(value => { const parsed = new URL(value); return parsed.protocol !== 'https:' || parsed.username || parsed.password; })) continue;
            } catch { continue; }
            known.add(url); known.add(source);
            images.push(match[0]);
          }
          state.ponyArt = images.join('\n');
          state.artworkRefreshPending = false;
          delete state.errors.pony;
          json(200, { collected: kind });
          void Promise.resolve().then(() => state.onResult?.(kind)).catch(() => {});
          return;
        }
        newPonyProfile = !state.profile;
        if (newPonyProfile) {
          state.profile = input.profile;
          state.ponyCachePending = true;
        }
      } else if (kind === 'draft') {
        if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 256 || typeof input.body !== 'string' || !input.body.trim() || Buffer.byteLength(input.body) > 60000) return fail(400, 'Invalid PR draft.');
        const draft = typeof state.decorateDraft === 'function'
          ? state.decorateDraft({ title: input.title, body: input.body })
          : { title: input.title, body: input.body };
        if (!draft || typeof draft.title !== 'string' || typeof draft.body !== 'string' ||
            Buffer.byteLength(draft.body) > 60000) return fail(400, 'PR description with source details exceeds the 60 KB limit.');
        state.draft ||= draft;
      } else {
        if (state.result) return json(200, state.result);
        if (state.attempted) return fail(409, 'Publication was already attempted. Check GitHub before starting again.');
        // Legacy prepared drafts still require the explicit POST publication action.
        const draft = state.draft || (typeof state.decorateDraft === 'function' ? state.decorateDraft(input) : input);
        if (!draft || typeof draft.title !== 'string' || !draft.title.trim() || draft.title.length > 256 || typeof draft.body !== 'string' || !draft.body.trim() || Buffer.byteLength(draft.body) > 60000) return fail(400, 'Wait for a valid PR draft.');
        state.draft = draft;
        return json(200, await publishDraft(match[1], state));
      }
      json(200, { collected: kind });
      // Accept duplicate pony callbacks without enqueuing duplicate cache writes.
      if (kind === 'pony' && !newPonyProfile) return;
      const callback = Promise.resolve().then(() => state.onResult?.(kind, kind === 'pony' ? state.profile : undefined));
      if (kind === 'pony') {
        void callback.then(() => { state.ponyCachePending = false; },
          error => {
            state.ponyCachePending = false;
            state.errors.ponyCache = String(error?.message || error);
          });
      } else void callback.catch(() => {});
      if (kind === 'draft' && state.autoPublish && !state.attempted) void publishDraft(match[1], state).catch(() => {});
    } catch { fail(400, 'Request failed. Check the VS Code notification before retrying publication.'); }
  });
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  server.unref();
  sweep = setInterval(() => {
    for (const [id, state] of drafts) {
      if (expired(state)) release(id);
    }
    if (!drafts.size) dispose();
  }, sweepMs);
  sweep.unref?.();
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    isActive(id) {
      const state = drafts.get(id);
      return Boolean(state && !state.closing && !state.draftStopped && !expired(state) && (state.publishing || !state.attempted));
    },
    canPublish(id) {
      const state = drafts.get(id);
      return Boolean(state && !state.closing && !state.draftStopped && !state.result && !expired(state));
    },
    register(id, {pony, profile, waitingForCommits = false, artwork = [], artworkRefreshPending = false, onArtwork, onResult, onExpire, onClose, onMerge, onReadCI, decorateDraft, onMergePreservingCommits, onMergeLocalSigned, onMergeHelp, autoPublish = false, closeAfterMerge = false, ludicrousMode = false, showKefaniaCloseButton = true, kefaniaCloseButtonPosition, kefaniaCloseButtonLeft = true, appearance} = {}) { const registeredAt = now(); drafts.set(id, {pony, profile, waitingForCommits, artwork, artworkRefreshPending: Boolean(profile && artworkRefreshPending), artworkRefreshRequested: Boolean(profile && artworkRefreshPending), artworkAttempts: new Set(), onArtwork, onResult, onExpire, onClose, onMerge, onReadCI, decorateDraft, onMergePreservingCommits, onMergeLocalSigned, onMergeHelp, autoPublish, closeAfterMerge, ludicrousMode, showKefaniaCloseButton, kefaniaCloseButtonPosition: kefaniaCloseButtonPosition ?? (kefaniaCloseButtonLeft === false ? 'right' : 'left'), appearance, errors: {}, registeredAt, expires: registeredAt + DRAFT_IDLE_MS}); },
    setWaitingForCommits(id, waiting) { const state = drafts.get(id); if (state) state.waitingForCommits = waiting; },
    stopDraft(id, message) { const state = drafts.get(id); if (state) state.draftStopped = message; },
    reportError(id, kind, error) { const state = drafts.get(id); if (state) { state.errors[kind] = String(error); if (kind === 'pony') state.artworkRefreshPending = false; } },
    dispose
  };
}
module.exports = {createDraftHandoff, MAX_REQUEST_BYTES};
