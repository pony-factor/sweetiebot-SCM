'use strict';
const { CONFLICT_MODELS, conflictModel, conflictRunner } = require('./sync-local-gemma');

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { parseReportOptions, stripReportOptions, blockerOptions, manualBlockerActions, dashboardActionPlan, launchBlockerAction } = require('./blocker-actions');
const { createReactionChoices } = require('./reaction-choices');
const { createMergeDashboardPersistence } = require('./dashboard-persistence');
const { deferredCiRepairCandidate, deferredConflictRepairCandidate, runnerCapacityFailure } = require('./auto-ci-repair');
const { describeMergeChecks, readMergeChecks } = require('./checks');

const REPORT_MARKER = '<!-- sweetiebot-merge-report -->';
const REVIEW_MARKER = '<!-- sweetiebot-merge-review -->';
const SHA = /^[0-9a-f]{40,64}$/i;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const TIMELINE_MODES = ['hidden', 'relative', 'clock'];
const CHECKABLE_MERGE_STATES = new Set(['blocked', 'unstable']);
const ROUTINE_BATCH_PHASES = new Set(['verifying', 'reviewing', 'applying', 'refreshing']);
const ROUTINE_LOCAL_STAGES = new Set([
  'preparing', 'message-prepared', 'integrating', 'applying-resolution',
  'sync-prepared', 'verifying-push', 'waiting-checks', 'merging'
]);

// Older saved snapshots may already contain routine poll entries. Keep them
// out of the visible timeline without discarding important persisted events.
function routineTimelineEvent(event) {
  const message = String(event?.message || '');
  return message === 'Refreshing GitHub PR status, checks and review activity' ||
    message === 'GitHub status refresh completed' ||
    (event?.state === 'progress' && (
      /^Review round \d+ · waiting for GPT\b/.test(message) ||
      /^Checking current PR head, base and merge eligibility$/.test(message) ||
      /^Handoff received · waiting for local execution$/.test(message) ||
      /^Preparing PR in a temporary checkout$/.test(message) ||
      /^Commit message validated against the selected PR/.test(message) ||
      /^Integrating the full PR with the current base$/.test(message) ||
      /^Applying the complete conflict-resolution patch$/.test(message) ||
      /^Branch synchronization prepared locally$/.test(message) ||
      /^Verifying GitHub sees the pushed PR head$/.test(message) ||
      /^Checking the integrated PR head · waiting for passing checks$/.test(message) ||
      /^Requesting GitHub merge · awaiting confirmation$/.test(message) ||
      /^GitHub checks: pending\b/.test(message) ||
      /^Waiting for GitHub to publish the integrated-head checks$/.test(message)
    ));
}

function branchDisplayLabel(branch, catalog) {
  if (branch === 'main') return '🏠';
  const pony = require('../github/pull-request').matchSweetiebotPonyCatalog(branch, catalog);
  return pony ? '✨ ' + (pony.name || require('../codex/pony-profile').displayName(pony.canonicalSlug)) : branch;
}

function ponyCatalog() {
  for (const file of [path.join(__dirname, '../branch-name-packs.json'),
    path.join(__dirname, '../../', 'scripts', 'branches', 'name-packs.json')]) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* Optional display enrichment. */ }
  }
  return undefined;
}

function configuredTimelineMode(vscode) {
  const value = vscode.workspace?.getConfiguration('sweetiebot')?.get('mergeTimelineTimestampMode', 'hidden');
  return TIMELINE_MODES.includes(value) ? value : 'hidden';
}

function configuredLayout(vscode) {
  const config = vscode.workspace?.getConfiguration('sweetiebot');
  const percent = (key, fallback, max) => {
    const value = config?.get(key, fallback);
    return Number.isInteger(value) && value >= 15 && value <= max ? value : fallback;
  };
  return {
    sidebar: percent('mergeSidebarWidthPercent', 37, 75),
    timeline: percent('mergeTimelineHeightPercent', 34, 80)
  };
}

function validateSelection(selection) {
  if (!REPO.test(selection?.repository || '') ||
      !Array.isArray(selection.pullRequests) ||
      selection.pullRequests.length < 1 || selection.pullRequests.length > 50) {
    throw new Error('Invalid bulk-merge dashboard selection.');
  }
  const numbers = new Set();
  return {
    repository: selection.repository,
    pullRequests: selection.pullRequests.map(pr => {
      const number = Number(pr?.number);
      if (!Number.isSafeInteger(number) || number < 1 || numbers.has(number) ||
          !pr.title || !pr.head || !pr.base || !SHA.test(pr.headSha || '') ||
          pr.url !== 'https://github.com/' + selection.repository + '/pull/' + number) {
        throw new Error('Invalid or duplicate dashboard pull request.');
      }
      numbers.add(number);
      return {
        number, title: String(pr.title).slice(0, 300),
        url: pr.url, head: String(pr.head).slice(0, 255),
        base: String(pr.base).slice(0, 255), headSha: pr.headSha
      };
    })
  };
}

// Only current-head, current-base implementation choices should hold a PR in review.
function hasCurrentReviewDecision(body, scope) {
  if (!SHA.test(scope?.headSha || '') || !SHA.test(scope?.baseSha || '') ||
      String(body).includes('<!-- sweetiebot-merge-review-resolved -->')) return false;
  for (const match of String(body).matchAll(/<!--\s*sweetiebot-merge-options\s*\n([\s\S]*?)\n\s*-->/g)) {
    let payload;
    try { payload = JSON.parse(match[1]); } catch { continue; }
    if (payload?.version !== 1 || payload.headSha !== scope.headSha ||
        payload.baseSha !== scope.baseSha) continue;
    const choices = parseReportOptions(match[0]);
    if (new Set(choices.map(choice => choice.prompt.toLowerCase())).size >= 2) return true;
  }
  return false;
}

function reportFromComments(comments, scope = null) {
  let report = null;
  let review = null;
  const reviewNotes = [];
  for (const comment of comments || []) {
    const body = String(comment?.body || '');
    if (body.includes(REPORT_MARKER)) {
      report = { text: stripReportOptions(body.replace(REPORT_MARKER, '').replace('<!-- sweetiebot-generated-summary -->', '')).slice(0, 12000),
        options: parseReportOptions(body),
        url: comment.html_url || '', id: comment.id };
    }
    if (body.includes(REVIEW_MARKER) && (!scope || hasCurrentReviewDecision(body, scope))) {
      reviewNotes.push({ text: stripReportOptions(body.replace(REVIEW_MARKER, '').replace('<!-- sweetiebot-merge-analysis -->', '')).slice(0, 12000),
        options: parseReportOptions(body).map(option => comment.path && Number.isSafeInteger(comment.id)
          ? { ...option, sourceId: option.id, commentId: comment.id, id: 'report-' + comment.id + '-' + option.id.replace(/^report-/, '') } : option),
        url: comment.html_url || '', id: comment.id });
    }
  }
  if (reviewNotes.length) review = { ...reviewNotes.at(-1), text: reviewNotes.map(note => note.text).join('\n\n'), options: reviewNotes.flatMap(note => note.options) };
  const analysis = (comments || []).filter(comment => String(comment.body || '').startsWith('<!-- sweetiebot-merge-analysis -->')).map(comment => ({ text: stripReportOptions(comment.body.replace('<!-- sweetiebot-merge-analysis -->', '').replace(REVIEW_MARKER, '')), url: comment.html_url, path: comment.path }));
  return { report, review, analysis };
}

// Summarize GitHub code-review threads without trusting comment HTML or losing
// their original file locations when GitHub marks a diff position outdated.
function normalizeInlineReviewComments(comments) {
  const validLine = value => Number.isInteger(value) && value > 0 ? value : null;
  return (comments || []).filter(comment => typeof comment?.path === 'string' &&
    comment.path.trim()).map(comment => {
    const text = stripReportOptions(String(comment.body || '')
      .replaceAll(REVIEW_MARKER, '').replaceAll(REPORT_MARKER, '')).trim().slice(0, 12000);
    const firstLine = text.split('\n').map(line => line.trim()).find(Boolean) || 'Code review comment';
    const cleanTitle = firstLine.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+)/, '').trim();
    const title = (cleanTitle || 'Code review comment').slice(0, 110);
    const line = validLine(comment.line) || validLine(comment.original_line);
    const startLine = validLine(comment.start_line) || validLine(comment.original_start_line);
    return {
      id: comment.id,
      path: comment.path,
      location: line ? (startLine && startLine !== line
        ? 'L' + startLine + '–L' + line : 'L' + line) : 'Line unavailable',
      outdated: !validLine(comment.line) && Boolean(validLine(comment.original_line)),
      title, text, author: String(comment.user?.login || ''),
      url: String(comment.html_url || '')
    };
  });
}

function mergePhase(pr, previous, checkResults = null) {
  if (pr.merged || pr.merged_at) return 'merged';
  if (pr.state === 'closed') return 'closed';
  if (previous.state === 'merged' && previous.githubMerged === true) return 'merged';
  if (pr.state !== 'open') return 'blocked';
  if (pr.mergeable_state === 'dirty' || pr.mergeable === false) return 'conflict';
  if (previous.review) return 'review';
  if (CHECKABLE_MERGE_STATES.has(pr.mergeable_state)) {
    if (checkResults?.state === 'pending') return 'checks-pending';
    if (checkResults?.state === 'failed') return 'checks';
    // GitHub can also block an open PR for reviews or repository rules.
    return 'blocked';
  }
  if (previous.sawConflict && pr.mergeable === true && pr.head?.sha !== previous.originalHead) {
    return 'resolved';
  }
  if (pr.mergeable_state === 'queued') return 'queued';
  if (pr.head?.sha && pr.head.sha !== previous.originalHead) return 'updated';
  return 'waiting';
}

function normalizeFiles(files) {
  return (files || []).slice(0, 300).map(file => ({
    name: String(file.filename || ''),
    status: String(file.status || ''),
    additions: Number(file.additions || 0),
    deletions: Number(file.deletions || 0),
    patch: typeof file.patch === 'string' ? file.patch.slice(0, 16000) : ''
  }));
}

async function githubGet(fetchImpl, token, repository, endpoint, { method = 'GET' } = {}) {
  const url = 'https://api.github.com/repos/' + repository + endpoint;
  const request = 'GitHub request failed: ' + method + ' /repos/' + repository + endpoint;
  let response;
  try {
    response = await fetchImpl(url, {
      ...(method === 'GET' ? {} : { method }),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28'
      }
    });
  } catch (failure) {
    if (failure?.code === 'SWEETIEBOT_LINDSEY_READ_AUTH') throw failure;
    const causes = [failure, failure?.cause, ...(failure?.cause?.errors || [])];
    const reasons = {
      ENOTFOUND: 'Could not resolve api.github.com. Check your network or DNS settings.',
      EAI_AGAIN: 'DNS lookup temporarily failed. Retry the refresh.',
      ECONNREFUSED: 'The connection was refused. Check your proxy or firewall.',
      ECONNRESET: 'The connection was interrupted. Retry the refresh.',
      ETIMEDOUT: 'The connection timed out. Check your network and retry.',
      UND_ERR_CONNECT_TIMEOUT: 'Connecting to GitHub timed out. Check your network and retry.',
      UND_ERR_HEADERS_TIMEOUT: 'GitHub did not respond in time. Retry the refresh.',
      UND_ERR_SOCKET: 'The connection closed before the response completed. Retry the refresh.',
      CERT_HAS_EXPIRED: 'The TLS certificate has expired. Check your system clock and proxy.',
      UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The TLS certificate could not be verified. Check your network or proxy certificate configuration.'
    };
    const code = causes.map(cause => cause?.code).find(code => Object.hasOwn(reasons, code));
    throw Error(request + '. ' + (code ? reasons[code] + ' (' + code + ')' :
      'No HTTP response was received. Check your network or proxy, then use Refresh GitHub status.'), { cause: failure });
  }
  if (method === 'POST' && response.status === 201) return;
  if (!response.ok) {
    const hints = { 401: 'GitHub authentication was rejected. Sign in again.',
      403: 'GitHub denied access. Check repository permissions.',
      404: 'The repository or PR was not found, or your account cannot access it.',
      502: 'GitHub is temporarily unavailable. Retry the refresh.',
      503: 'GitHub is temporarily unavailable. Retry the refresh.' };
    throw await require('../github/rate-limit').githubResponseError(response,
      request + ' (HTTP ' + response.status + '). ' + (hints[response.status] || 'Retry the refresh; check GitHub status if this continues.'));
  }
  try { return await response.json(); }
  catch (failure) { throw Error(request + '. The response could not be read as JSON. Retry the refresh.', { cause: failure }); }
}

async function paged(fetchImpl, token, repository, endpoint, maxPages = 3) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const chunk = await githubGet(fetchImpl, token, repository,
      endpoint + (endpoint.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    if (!Array.isArray(chunk)) throw new Error('GitHub returned an invalid list.');
    items.push(...chunk);
    if (chunk.length < 100) break;
  }
  return items;
}

async function readReports(fetchImpl, token, repository, number, maxPages = 2, scope = null) {
  const [conversation, inline, reviews] = await Promise.all([
    paged(fetchImpl, token, repository, '/issues/' + number + '/comments', maxPages),
    paged(fetchImpl, token, repository, '/pulls/' + number + '/comments', maxPages),
    paged(fetchImpl, token, repository, '/pulls/' + number + '/reviews', maxPages)
  ]);
  // Inline decision requests take precedence over legacy Conversation requests.
  return { ...reportFromComments([...conversation, ...inline], scope),
    inlineComments: inline, conversationComments: conversation, reviews };
}

// New GitHub review activity is observed separately from merge reports. GitHub
// review bodies, line comments, and Conversation comments have distinct APIs.
function postedReviewActivity(notes) {
  const entries = [];
  function include(entry, kind, message, location = '', skipMergeMarkers = false) {
    const body = String(entry?.body || '');
    if (!Number.isSafeInteger(entry?.id) || !body.trim() ||
        (skipMergeMarkers && (body.includes(REPORT_MARKER) || body.includes(REVIEW_MARKER)))) return;
    const author = /^[\w-]{1,39}$/.test(entry.user?.login || '') ? '@' + entry.user.login : '';
    const preview = body.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
    entries.push({ key: kind + ':' + entry.id, message,
      details: [author, location, preview].filter(Boolean).join(' · '),
      url: typeof entry.html_url === 'string' ? entry.html_url : '' });
  }
  for (const review of notes.reviews || []) {
    if (review.state !== 'PENDING') include(review, 'review', 'PR review submitted');
  }
  for (const comment of notes.inlineComments || []) {
    const line = Number.isSafeInteger(comment.line) ? comment.line : comment.original_line;
    const location = typeof comment.path === 'string'
      ? comment.path.slice(0, 180) + (Number.isSafeInteger(line) && line > 0 ? ':' + line : '') : '';
    include(comment, 'inline', 'Inline review comment posted', location, true);
  }
  for (const comment of notes.conversationComments || []) {
    include(comment, 'conversation', 'PR conversation comment posted', '', true);
  }
  return entries;
}

// Observe GitHub state and dispatch explicit user decisions. Never infer
// successful conflict resolution from an AI assertion or stale snapshot.
function startMergeDashboard(vscode, rawSelection, token, { fetchImpl = globalThis.fetch, refreshOnOpen = false,
  initialRateLimit, intervalMs, setTimer = setInterval, clearTimer = clearInterval,
  context, rootUri, launchAction = launchBlockerAction, onRefresh = async () => {}, onFocusWorker = async () => {}, onViewportChange = async () => {}, onClose = () => {}, viewColumn = vscode.ViewColumn?.Two || 2 } = {}) {
  const selection = validateSelection(rawSelection);
  // Merge-dashboard reads belong to the authenticated local handoff, not Lindsey's App.
  const readFetch = fetchImpl;
  // Source checkouts and installed extensions keep shared assets in different roots.
  const sourceArtworkRoot = path.join(__dirname, '../../assets/imgs');
  const artworkRoot = fs.existsSync(path.join(sourceArtworkRoot, 'bulk-merge-cannon.jpeg'))
    ? sourceArtworkRoot : path.join(__dirname, '../codex-customizations/assets/imgs');
  const artwork = require('./completion-artwork').completionArtwork(vscode, context,
    path.join(artworkRoot, 'bulk-merge-cannon.jpeg'));
  const panel = vscode.window.createWebviewPanel('sweetiebot.bulkMergeDashboard',
    'Lindsey · Merge progress', viewColumn,
    { enableScripts: true, retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.file(artworkRoot), ...artwork.roots] });
  const nonce = randomBytes(16).toString('hex');
  const celebrationBackgroundUri = panel.webview.asWebviewUri(
    vscode.Uri.file(artwork.current().path)).toString();
  panel.webview.html = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8')
    .replaceAll('__NONCE__', nonce)
    .replaceAll('__CSP_SOURCE__', panel.webview.cspSource || '')
    .replace('__CELEBRATION_BACKGROUND__', celebrationBackgroundUri)
    .replace('__ARTWORK_CREDIT_HIDDEN__', artwork.current().custom ? 'hidden' : '')
    .replace('__ARTWORK_RESET_HIDDEN__', artwork.current().custom ? '' : 'hidden')
    .replace('__MERGE_CELEBRATION_PREDICATE__', require('./celebration').allPullRequestsMerged.toString())
    .replace('__MERGE_HEADER_CSS__', fs.readFileSync(path.join(__dirname, 'header.css'), 'utf8'))
    .replace('__MARKDOWN_RENDERER__', fs.readFileSync(path.join(__dirname, 'dashboard-markdown.js'), 'utf8'))
    .replace('__COMMIT_TREE__', fs.readFileSync(path.join(__dirname, 'commit-tree.js'), 'utf8'))
    .replace('__ACTIVITY_RENDERER__', fs.readFileSync(path.join(__dirname, 'dashboard-activity.js'), 'utf8'))
    .replace('__DIFF_RENDERER__', fs.readFileSync(path.join(__dirname, 'dashboard-diff.js'), 'utf8'))
    .replace('__RATE_LIMIT_FORMATTER__', require('../github/rate-limit').rateLimitMessage.toString())
    .replace('__TIMESTAMP_FORMATTER__', fs.readFileSync(path.join(__dirname, 'dashboard-timestamps.js'), 'utf8'));
  const catalog = ponyCatalog();
  const persistence = createMergeDashboardPersistence(context, selection);
  const prs = selection.pullRequests.map(pr => ({
    ...pr, originalHead: pr.headSha, currentHead: pr.headSha, state: 'waiting',
    headLabel: branchDisplayLabel(pr.head, catalog), baseLabel: branchDisplayLabel(pr.base, catalog),
    files: [], inlineReviewComments: [], commits: context?.workspaceState?.get('sweetiebot.prCommits.' + selection.repository + '.' + pr.number, []) || [], report: null, review: null, sawConflict: context?.workspaceState?.get('sweetiebot.sawConflict.' + selection.repository + '.' + pr.number + '.' + pr.headSha, false) === true, conflictCleared: context?.workspaceState?.get('sweetiebot.conflictCleared.' + selection.repository + '.' + pr.number + '.' + pr.headSha, false) === true, localRecovery: persistence.restoredRecovery[pr.number] || null,
    events: persistence.restoredEvents.filter(event => event.number === pr.number).slice(-35)
  }));
  const byNumber = new Map(prs.map(pr => [pr.number, pr]));
  const additionalFilesKey = pr => 'sweetiebot.additionalFiles.' + selection.repository + '.' + pr.number + '.' + pr.originalHead;
  function recordAdditionalFiles(pr, files) {
    if (!Array.isArray(files)) return;
    pr.additionalFiles = [...new Set([...(pr.additionalFiles || []), ...files]
      .filter(file => require('./patch').safePatchPath(file)))].sort();
    void Promise.resolve(context?.workspaceState?.update(additionalFilesKey(pr), pr.additionalFiles)).catch(() => {});
  }
  for (const pr of prs) recordAdditionalFiles(pr, context?.workspaceState?.get(additionalFilesKey(pr), []) || []);
  let workers = [];
  const repairWorkers = new Map();
  let disposed = false;
  let working = false;
  let activeRefresh = null;
  let queuedRefresh = null;
  let queuedForce = false;
  let cycle = 0;
  let rateLimitedUntil = initialRateLimit?.retryAt || 0;
  let error = initialRateLimit?.message || '';
  const events = [...persistence.restoredEvents];
  const launchingActions = new Set();
  const inlineComments = new Map();
  const observedReviewActivity = new Map();
  const reportedDeferrals = new Set();
  const autoRepairAttempts = new Set();
  const capacityRetries = new Map();
  let latestBatchState = null;
  const reactionChoices = createReactionChoices({ repository: selection.repository, token, fetchImpl,
    storageDirectory: context?.globalStorageUri?.fsPath,
    launch: async (pr, comment, option, engine = 'web') => {
      if (disposed || launchingActions.has(pr.number)) return;
      launchingActions.add(pr.number);
      publish();
      try {
        const fresh = await githubGet(readFetch, token, selection.repository, '/pulls/' + pr.number);
        if (fresh.state !== 'open' || fresh.merged || fresh.merged_at || fresh.number !== pr.number ||
            fresh.html_url !== pr.url || fresh.base?.ref !== pr.base || fresh.base?.sha !== pr.baseSha ||
            fresh.head?.ref !== pr.head || fresh.head?.sha !== pr.headSha ||
            fresh.head?.repo?.full_name !== selection.repository) {
          throw Error('The PR changed after your reaction. Refresh the inline choices and react again.');
        }
        const snapshot = { ...pr, ...reportFromComments([comment]) };
        const opened = await launchAction(vscode, context, rootUri, selection.repository, snapshot, option, engine);
        addEvent(byNumber.get(pr.number), 'action', opened === false
          ? 'Reaction task was not opened; add a fresh reaction to retry.'
          : 'Your emoji selected: ' + option.label + ' · opened ' + (engine === 'web' ? 'ChatGPT' : 'Codex'));
      } finally {
        launchingActions.delete(pr.number);
        publish();
      }
    }
  });

  let nextEventId = 0;
  function addEvent(pr, state, message, details, url = '', commit = null, location = state === 'action' ? 'local' : 'upstream') {
    const validCommit = SHA.test(commit?.sha || '');
    const event = { id: ++nextEventId, number: pr.number, state, message, location,
      ...(details ? { details } : {}),
      ...(url ? { url } : {}),
      ...(validCommit ? { commitSha: commit.sha,
        commitTitle: String(commit.title || '').split('\n')[0].slice(0, 160) } : {}),
      at: new Date().toISOString() };
    events.push(event);
    pr.events.push(event);
    if (events.length > 400) events.shift();
    if (pr.events.length > 35) pr.events.shift();
    persistence.recordEvent(event);
  }
  function publish() {
    if (disposed) return;
    void panel.webview.postMessage({
      type: 'state', repository: selection.repository,
      // Lane and overall totals must use the same verified PR states. Runner
      // snapshots can lag after a merge is confirmed by GitHub or local execution.
      workers: [...workers,...repairWorkers.values()].map(worker => ({ ...worker,
        merged: worker.numbers.filter(number => byNumber.get(number)?.state === 'merged').length })),
      rateLimitRetryAt: rateLimitedUntil,
      prs: prs.map(pr => ({ ...pr, blockerOptions: blockerOptions(pr), manualActions: manualBlockerActions(pr), actionPlan: dashboardActionPlan(pr), actionPending: launchingActions.has(pr.number) })),
      events: events.filter(event => !routineTimelineEvent(event)), error,
      postStatusUpdates: vscode.workspace?.getConfiguration('sweetiebot')?.get('mergePostStatusUpdates', false) === true,
      postSummaries: vscode.workspace?.getConfiguration('sweetiebot')?.get('mergePostSummaries', false) === true,
      autoFixCi: vscode.workspace?.getConfiguration('sweetiebot')?.get('mergeAutoFixCi', true) === true,
      autoFixConflicts: vscode.workspace?.getConfiguration('sweetiebot')?.get('mergeAutoFixConflicts', false) === true,
      autoFixCiMethod: vscode.workspace?.getConfiguration('sweetiebot')?.get('mergeAutoFixCiMethod', 'web') === 'codex' ? 'codex' : 'web',
      conflictRunner: conflictRunner(vscode),
      conflictModel: conflictModel(vscode), conflictModels: CONFLICT_MODELS,
      selectedNumber: persistence.selectedNumber(),
      timestampMode: configuredTimelineMode(vscode),
      showPrCommits: vscode.workspace?.getConfiguration('sweetiebot')?.get('mergeShowPrCommits', true) !== false,
      layoutPreferences: configuredLayout(vscode)
    });
  }

  function recordActivity(pr, phase, message, key, source = {}) {
    if (pr.activityKey === key) return;
    pr.activityKey = key;
    const location = require('./progress').stageLocation(phase);
    const now = new Date().toISOString();
    const start = Number.isFinite(Date.parse(source.at)) ? source.at : now;
    const continuing = pr.activity?.phase === phase && pr.activity?.at === start;
    const updatedAt = Number.isFinite(Date.parse(source.updatedAt))
      ? source.updatedAt : continuing ? now : undefined;
    pr.activity = { phase, message, location, at: start,
      ...(updatedAt ? { updatedAt } : {}) };
    if (!ROUTINE_BATCH_PHASES.has(phase) ||
        (phase === 'refreshing' && /^(?:Repair|New PR) commit verified\b/.test(message))) {
      addEvent(pr, 'progress', message, '', '', null, location);
    }
  }

  function recordReviewActivity(item, notes) {
    const entries = postedReviewActivity(notes);
    const seen = observedReviewActivity.get(item.number);
    if (!seen) {
      // The first complete fetch establishes history; old PR comments are not new work.
      observedReviewActivity.set(item.number, new Set(entries.map(entry => entry.key)));
      return;
    }
    for (const entry of entries) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      // Only the selected PR's GitHub discussion URLs become timeline links.
      const url = entry.url.startsWith(item.url + '#') ||
        entry.url.startsWith(item.url + '/files#') ? entry.url : '';
      addEvent(item, 'review-comment', entry.message, entry.details, url);
    }
  }

  function confirmMerge(item, sha, mergedAt, githubMerged = true) {
    item.state = 'merged';
    item.githubMerged = githubMerged;
    item.statusMessage = githubMerged ? 'GitHub confirms the pull request was merged'
      : 'Human-attributed squash published; original PR closed with its branch history intact';
    if (SHA.test(sha || '')) item.mergeCommit = sha;
    if (mergedAt) item.mergedAt = mergedAt;
  }

  async function refreshOne(item) {
    let decisionComments = inlineComments.get(item.number) || [];
    const info = await githubGet(readFetch, token, selection.repository,
      '/pulls/' + item.number);
    // Poll the selected PR even after retargeting. Execution still uses the
    // immutable selection and independently rejects changed snapshots.
    if (info.number !== item.number || !info.base?.ref ||
        info.head?.ref !== item.head || info.head?.repo?.full_name !== selection.repository ||
        info.html_url !== item.url) {
      if (!['blocked', 'merged'].includes(item.state)) {
        item.state = 'blocked';
        addEvent(item, 'blocked', 'PR identity changed; manual verification required');
      }
      publish();
      return;
    }
    // Publish authoritative merge status before optional files/comments can fail.
    // A late open response cannot undo a merge already verified by the executor.
    if (item.state === 'merged' && item.githubMerged === true && info.state === 'open' && !info.merged && !info.merged_at) return;
    if (info.merged || info.merged_at) {
      const wasMerged = item.state === 'merged';
      confirmMerge(item, info.merge_commit_sha, info.merged_at);
      if (!wasMerged) addEvent(item, 'merged', item.statusMessage);
      publish();
    }
    const baseChanged = info.base.ref !== (item.currentBase || item.base);
    item.currentBase = info.base.ref;
    item.baseLabel = branchDisplayLabel(item.currentBase, catalog);
    if (baseChanged) {
      addEvent(item, 'updated', 'PR base changed; refreshing live GitHub status');
    }
    item.snapshotChanged = Boolean(item.snapshotDeferred || item.currentBase !== item.base);
    const changed = info.head?.sha !== item.currentHead;
    const before = item.state;
    const previousMessage = item.statusMessage;
    if (changed) {
      item.currentHead = info.head?.sha || '';
      addEvent(item, 'updated', 'PR head changed; reviewing the new GitHub diff');
    }
    if (cycle === 1 || changed || baseChanged || !item.files.length) {
      const files = await paged(readFetch, token, selection.repository,
        '/pulls/' + item.number + '/files');
      try {
        item.commits = require('./commit-tree').mergeCommitHistory(item.commits, await paged(readFetch, token, selection.repository, '/pulls/' + item.number + '/commits', 30));
        await context?.workspaceState?.update('sweetiebot.prCommits.' + selection.repository + '.' + item.number, item.commits);
        item.commitError = '';
      }
      catch (error) { if (error.rateLimited) throw error; item.commitError = error.message; }
      item.files = normalizeFiles(files);
      item.filesTruncated = files.length >= 300;
    }
    // Mergeability transitions may make new blocker choices actionable before the next periodic poll.
    if (cycle === 1 || cycle % 3 === 0 || changed || baseChanged || info.merged || item.review ||
        item.mergeableState !== (info.mergeable_state || '')) {
      const notes = await readReports(readFetch, token, selection.repository, item.number, 2,
        { headSha: info.head?.sha, baseSha: info.base?.sha });
      decisionComments = notes.inlineComments;
      inlineComments.set(item.number, decisionComments);
      recordReviewActivity(item, notes);
      if (notes.report?.id !== item.report?.id && notes.report) {
        addEvent(item, 'reported', 'AI merge explanation recorded on the pull request');
      }
      if (notes.review?.id !== item.review?.id && notes.review) {
        addEvent(item, 'review', 'A current implementation decision needs human judgment');
      } else if (item.review && !notes.review) {
        addEvent(item, 'updated', 'The previous review request is no longer active for this PR revision');
      }
      item.report = notes.report;
      item.review = notes.review;
      item.inlineReviewComments = normalizeInlineReviewComments(notes.inlineComments);
      item.analysis = notes.analysis;
    }
    // GitHub can report `blocked` for a failed required check. Check the
    // current head to distinguish CI failures from other merge restrictions.
    let checkResults = null;
    if (info.state === 'open' && !info.merged && !info.merged_at &&
        info.mergeable !== false && !item.review &&
        CHECKABLE_MERGE_STATES.has(info.mergeable_state) && SHA.test(info.head?.sha || '')) {
      const prefix = 'repos/' + selection.repository;
      const checkApi = endpoint => {
        if (!endpoint.startsWith(prefix + '/')) throw Error('Unexpected GitHub checks endpoint.');
        return githubGet(readFetch, token, selection.repository, endpoint.slice(prefix.length));
      };
      checkResults = await readMergeChecks(checkApi, selection.repository, info.head.sha,
        { expectChecks: info.mergeable_state === 'unstable' });
    }
    const next = mergePhase(info, item, checkResults);
    item.state = next;
    if (!item.conflictCleared && (item.sawConflict && ((info.mergeable === true && info.head?.sha !== item.originalHead) || next === 'merged'))) {
      item.conflictCleared = true;
      await context?.workspaceState?.update('sweetiebot.conflictCleared.' + selection.repository + '.' + item.number + '.' + item.originalHead, true);
    }
    if (next === 'conflict') {
      item.sawConflict = true;
      await context?.workspaceState?.update('sweetiebot.sawConflict.' + selection.repository + '.' + item.number + '.' + item.originalHead, true);
    }
    if (item.state === 'merged' && next !== 'merged') return;
    const labels = {
      merged: 'GitHub confirms the pull request was merged',
      closed: 'PR was closed without merging',
      resolved: 'Conflict cleared after head revision; awaiting merge',
      conflict: 'GitHub reports merge conflicts',
      review: 'Human review required',
      queued: 'GitHub reports the pull request is queued',
      'checks-pending': 'PR is open; checks are queued or in progress',
      blocked: info.state !== 'open' ? 'GitHub PR state is unavailable; merging is blocked'
        : checkResults?.state === 'passed' && checkResults.hasChecks ? 'Checks passed; GitHub is still blocking the merge'
        : 'PR is open; merging is blocked',
      updated: 'PR head differs from the selected snapshot',
      waiting: 'GitHub reports the PR is open; awaiting merge'
    };
    item.statusMessage = next === 'checks' ? describeMergeChecks(checkResults) : labels[next];
    if (before !== next || previousMessage !== item.statusMessage) {
      addEvent(item, next, item.statusMessage);
    }
    item.mergeable = info.mergeable;
    item.mergeableState = info.mergeable_state || '';
    item.mergedAt = info.merged_at || item.mergedAt || null;
    if (info.merged || info.merged_at) item.mergeCommit = info.merge_commit_sha || item.mergeCommit || '';
    item.description = String(info.body || '').slice(0, 12000);
    publish();
    if (!item.snapshotChanged && !launchingActions.has(item.number)) {
      await reactionChoices.inspect({ ...item, headSha: info.head?.sha, baseSha: info.base?.sha }, decisionComments);
    }
  }

  function refresh({ force = false } = {}) {
    if (disposed) return Promise.resolve();
    if (activeRefresh) {
      if (force) queuedForce = true;
      if (!queuedRefresh) queuedRefresh = activeRefresh.then(() => {
        const nextForce = queuedForce;
        queuedRefresh = null;
        queuedForce = false;
        return refresh({ force: nextForce });
      });
      return queuedRefresh;
    }
    activeRefresh = (async () => {
    if (working || disposed || Date.now() < rateLimitedUntil ||
        require('../github/rate-limit').activeRateLimit(vscode)) return;
    if (!force && !isActive()) {
      // A background tab does not need a full dashboard refresh, but an
      // authorized batch still needs to retry deferred repair launches.
      if (config()?.get('mergeAutoRefresh', true) !== false) queueAutomaticRepair(latestBatchState);
      return;
    }
    working = true;
    cycle++;
    error = '';
    try {
      // Limit simultaneous GitHub calls so selections of 50 PRs remain polite.
      const active = prs.filter(pr => force || pr.state !== 'merged' || !pr.mergedAt);
      for (let start = 0; start < active.length && !disposed; start += 3) {
        await Promise.all(active.slice(start, start + 3).map(async pr => {
          pr.githubRefreshing = true;
          publish();
          try {
            await refreshOne(pr);
            pr.lastGitHubCheckAt = new Date().toISOString();
            pr.lastError = '';
          } catch (failure) {
            error = failure.message;
            if (failure.rateLimited) {
              rateLimitedUntil = Math.max(rateLimitedUntil, failure.retryAt || Date.now() + 60000);
              void require('../github/rate-limit').promptRateLimit(vscode, failure, { context, retry: () => refresh({ force: true }) }).catch(() => {});
              rateLimitedUntil = Math.max(rateLimitedUntil, failure.retryAt);
            }
            if (pr.lastError !== failure.message) {
              pr.lastError = failure.message;
              addEvent(pr, 'error', 'Fetch failed', failure.message);
            }
          } finally {
            pr.githubRefreshing = false;
          }
        }));
        if (rateLimitedUntil > Date.now()) break;
      }
      if (!disposed && !error) {
        try {
          const batchHeads = new Map((latestBatchState?.pullRequests || [])
            .map(pr => [pr.number, pr.headSha]));
          const candidates = prs.filter(pr =>
            (pr.sawConflict && pr.conflictCleared && pr.mergeable === true && !pr.review) ||
            (SHA.test(pr.currentHead || '') &&
              pr.currentHead !== (batchHeads.get(pr.number) || pr.originalHead)));
          const recovered = new Map();
          for (const pr of prs) {
            const retry = capacityRetries.get(pr.number);
            if (!retry || retry.head !== pr.currentHead || pr.review || !batchHeads.has(pr.number)) continue;
            if (!deferredCiRepairCandidate(latestBatchState, pr)) {
              capacityRetries.delete(pr.number);
              continue;
            }
            const attempts = await Promise.all(retry.runIds.map(id =>
              githubGet(readFetch, token, selection.repository, '/actions/runs/' + id)));
            if (attempts.some(run => run.run_attempt < 2 || run.status !== 'completed')) continue;
            const checks = await require('./checks').readMergeChecks(endpoint =>
              githubGet(readFetch, token, selection.repository, endpoint.slice(('repos/' + selection.repository).length)),
            selection.repository, pr.currentHead, { expectChecks: true });
            if (checks.state === 'passed') recovered.set(pr.number, pr.currentHead);
            if (checks.state === 'failed') {
              capacityRetries.delete(pr.number);
              autoRepairAttempts.delete(retry.key);
            }
          }
          await onRefresh(candidates.map(pr => pr.number), recovered);
        } catch (failure) {
          error = 'Could not refresh the merge queue: ' + failure.message;
          if (failure.rateLimited) rateLimitedUntil = failure.retryAt || Date.now() + 60000;
        }
      }
    } finally {
      working = false;
      publish();
      if (latestBatchState) queueAutomaticRepair(latestBatchState);
    }
    })().finally(() => { activeRefresh = null; });
    return activeRefresh;
  }


  // Let the existing in-batch integrated-head repair finish before opening a
  // separate runner. A task never grants permission to merge or waive checks.
  function queueAutomaticRepair(state) {
    if (disposed || !state || state.repository !== selection.repository || state.rateLimit) return;
    const config = vscode.workspace?.getConfiguration('sweetiebot');
    for (const pr of prs) {
      const ci = config?.get('mergeAutoFixCi', true) === true && deferredCiRepairCandidate(state, pr);
      const conflict = config?.get('mergeAutoFixConflicts', false) === true && deferredConflictRepairCandidate(state, pr);
      const candidate = ci || conflict;
      if (!candidate || pr.review || launchingActions.has(pr.number) ||
          [...repairWorkers.values()].some(worker => worker.numbers.includes(pr.number))) continue;
      const kind = ci ? 'CI' : 'conflict';
      const preference = ci ? 'mergeAutoFixCi' : 'mergeAutoFixConflicts';
      const headKey = kind + ':' + pr.number + ':' + candidate.headSha;
      if (autoRepairAttempts.has(headKey)) continue;
      launchingActions.add(pr.number);
      publish();
      void (async () => {
        const fresh = await githubGet(readFetch, token, selection.repository, '/pulls/' + pr.number);
        if (disposed || fresh.state !== 'open' || fresh.draft || fresh.merged ||
            fresh.merged_at || fresh.number !== pr.number || fresh.html_url !== pr.url ||
            fresh.head?.repo?.full_name !== selection.repository ||
            fresh.head?.ref !== candidate.head || fresh.head?.sha !== candidate.headSha ||
            fresh.base?.ref !== candidate.base) {
          addEvent(pr, 'updated', 'Automatic ' + kind + ' repair skipped · PR head, base or state changed');
          return;
        }
        // PR base.sha can be the last common snapshot rather than today's tip.
        // Bind the repair to the branch endpoint, just like the Git executor.
        const baseTip=await githubGet(readFetch,token,selection.repository,
          '/branches/'+encodeURIComponent(candidate.base));
        if(disposed || !SHA.test(baseTip.commit?.sha || '')) return;
        // No repair patch exists yet. Use the current base for the new task and
        // verify any CI failures on the exact selected PR head below.
        const repairCandidate = { ...candidate, baseSha: baseTip.commit.sha };
        const key = ci ? headKey : headKey + ':' + repairCandidate.baseSha;
        if (autoRepairAttempts.has(key)) return;
        const checkApi = endpoint => {
          const prefix = 'repos/' + selection.repository;
          if (!endpoint.startsWith(prefix + '/')) throw Error('Unexpected GitHub checks endpoint.');
          return githubGet(readFetch, token, selection.repository, endpoint.slice(prefix.length));
        };
        const checks = ci ? await readMergeChecks(
          checkApi, selection.repository, candidate.headSha, { collectFailedRuns: true }) : null;
        if (ci && checks.state !== 'failed') {
          addEvent(pr, 'updated', 'Automatic CI repair skipped · current checks are ' + checks.state);
          return;
        }
        if (ci) {
          const capacity = await runnerCapacityFailure(checkApi, selection.repository, candidate.headSha, checks.failedRuns);
          if (capacity) {
            if (disposed || vscode.workspace?.getConfiguration('sweetiebot')?.get(preference, true) !== true) return;
            for (const id of capacity.runIds) {
              await githubGet(fetchImpl, token, selection.repository, '/actions/runs/' + id + '/rerun-failed-jobs', { method: 'POST' });
            }
            if (capacity.runIds.length)
              capacityRetries.set(pr.number, { head: candidate.headSha, runIds: capacity.runIds, key });
            autoRepairAttempts.add(key);
            addEvent(pr, 'action', capacity.runIds.length
              ? 'Retried CI jobs after GitHub could not assign a hosted runner'
              : 'GitHub hosted runner capacity failure · automatic retry already used');
            return;
          }
        }
        if (conflict && (fresh.mergeable !== false || fresh.mergeable_state !== 'dirty')) {
          addEvent(pr, 'updated', 'Automatic conflict repair skipped · conflicts are no longer confirmed');
          return;
        }
        const notes = await readReports(readFetch, token, selection.repository, pr.number, 3,
          { headSha: repairCandidate.headSha, baseSha: repairCandidate.baseSha });
        const snapshot = { ...pr, ...repairCandidate, ...notes, state: conflict ? 'conflict' : 'blocked',
          currentHead: candidate.headSha, mergeableState: fresh.mergeable_state };
        if (notes.review || blockerOptions(snapshot).length >= 2) {
          addEvent(pr, 'blocked', 'Automatic ' + kind + ' repair skipped · a human implementation choice is pending');
          return;
        }
        if (disposed || vscode.workspace?.getConfiguration('sweetiebot')?.get(preference, ci ? true : false) !== true) {
          addEvent(pr, 'updated', 'Automatic ' + kind + ' repair canceled · preference disabled');
          return;
        }
        const method = conflict ? conflictRunner(vscode)
          : vscode.workspace?.getConfiguration('sweetiebot')?.get('mergeAutoFixCiMethod', 'web') === 'codex' ? 'codex' : 'web';
        const option = manualBlockerActions(snapshot).find(action => action.id === (ci ? 'fix-checks' : 'resolve-conflicts'));
        if (!option) return;
        const opened = await launchAction(vscode, context, rootUri, selection.repository, snapshot,
          {...option,automatic:true},method);
        if (opened !== false) {
          // An inline worker may get its slot after another lane advances main.
          autoRepairAttempts.add(ci ? key : headKey + ':' + (opened?.baseSha || repairCandidate.baseSha));
        }
        addEvent(pr, opened === false ? 'updated' : 'action',
          opened === false ? 'Automatic ' + kind + ' repair was not opened'
            : 'Automatic ' + kind + (method === 'ollama' ? ' reviewed with Ollama · ' + conflictModel(vscode)
              : method === 'codex' ? ' repair opened with Codex' : ' repair prompt sent to ChatGPT') +
              ' · merge remains blocked until checks pass',
          ci ? checks.names.join(', ').slice(0, 1000) : 'Resolve compatible intentions from the PR and current base.');
      })().catch(failure => {
        // The draft may already have been submitted. Leave it available for inspection.
        if (failure.code === 'SWEETIEBOT_REPAIR_PROMPT_UNCONFIRMED') autoRepairAttempts.add(headKey);
        if (!disposed) addEvent(pr, 'error', 'Automatic ' + kind + ' repair could not start',
          String(failure.message || failure).slice(0, 1000));
      }).finally(() => {
        launchingActions.delete(pr.number);
        publish();
      });
    }
  }

  panel.webview.onDidReceiveMessage(async message => {
    if (message?.type === 'choose-completion-image' || message?.type === 'reset-completion-image') {
      try {
        if (await artwork.change(message.type === 'reset-completion-image')) {
          const current = artwork.current();
          await panel.webview.postMessage({ type: 'completion-artwork', custom: current.custom,
            uri: panel.webview.asWebviewUri(vscode.Uri.file(current.path)).toString() + '?v=' + Date.now() });
        }
      } catch (error) { void vscode.window.showWarningMessage(error.message); }
      return;
    }
    if (message?.type === 'focus-worker' && [...workers,...repairWorkers.values()].some(worker => worker.id === message.number)) {
      return onFocusWorker(message.number);
    }
    if (message?.type === 'dashboard-viewport') {
      if (Number.isInteger(message.width) && message.width >= 160 && message.width <= 20000)
        return onViewportChange(message.width);
      return;
    }
    if (message?.type === 'ready') return publish();
    if (message?.type === 'refresh') return refresh({ force: true });
    if (message?.type === 'select-pr') {
      if (Number.isSafeInteger(message.number) && byNumber.has(message.number)) persistence.select(message.number);
      return;
    }
    if (['conflict-runner', 'conflict-model'].includes(message?.type)) {
      const choosingModel = message.type === 'conflict-model';
      if (!(choosingModel ? CONFLICT_MODELS : ['ollama', 'web', 'codex']).includes(message.value)) return;
      try {
        await vscode.workspace.getConfiguration('sweetiebot').update(
          choosingModel ? 'ollamaConflictModel' : 'mergeConflictRunner', message.value, vscode.ConfigurationTarget.Global);
      } catch (failure) { error = 'Could not save conflict runner preference: ' + failure.message; }
      publish();
      return;
    }
    if (['auto-fix-ci', 'auto-fix-conflicts', 'auto-fix-ci-method'].includes(message?.type)) {
      const enabled = message.type !== 'auto-fix-ci-method';
      if (enabled ? typeof message.enabled !== 'boolean'
        : !['web', 'codex'].includes(message.method)) return;
      try {
        await vscode.workspace.getConfiguration('sweetiebot').update(
          enabled ? (message.type === 'auto-fix-conflicts' ? 'mergeAutoFixConflicts' : 'mergeAutoFixCi') : 'mergeAutoFixCiMethod',
          enabled ? message.enabled : message.method, vscode.ConfigurationTarget.Global);
      } catch (failure) {
        error = 'Could not save automatic fixing preference: ' + failure.message;
      }
      publish();
      if (latestBatchState) queueAutomaticRepair(latestBatchState);
      return;
    }
    if (['post-summaries', 'post-status-updates'].includes(message?.type)) {
      if (typeof message.enabled !== 'boolean') return;
      try {
        await vscode.workspace.getConfiguration('sweetiebot').update(
          message.type === 'post-status-updates' ? 'mergePostStatusUpdates' : 'mergePostSummaries', message.enabled, vscode.ConfigurationTarget.Global);
      } catch (failure) { error = 'Could not save the GitHub posting preference: ' + failure.message; }
      publish();
      return;
    }
    if (message?.type === 'show-pr-commits') {
      if (typeof message.enabled !== 'boolean') return;
      try {
        await vscode.workspace.getConfiguration('sweetiebot').update(
          'mergeShowPrCommits', message.enabled, vscode.ConfigurationTarget.Global);
      } catch (failure) {
        error = 'Could not save PR commit graph preference: ' + failure.message;
      }
      publish();
      return;
    }
    if (message?.type === 'timestamp-mode') {
      if (!TIMELINE_MODES.includes(message.mode)) return;
      try {
        await vscode.workspace.getConfiguration('sweetiebot').update(
          'mergeTimelineTimestampMode', message.mode, vscode.ConfigurationTarget.Global);
      } catch (failure) {
        error = 'Could not save activity timeline time preference: ' + failure.message;
      }
      publish();
      return;
    }
    if (message?.type === 'open-link') {
      if (typeof message.url !== 'string' || message.url.length > 4096) return;
      let target;
      try { target = new URL(message.url); } catch { return; }
      if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) return;
      return vscode.env.openExternal(vscode.Uri.parse(target.href));
    }
    if (!Number.isSafeInteger(message?.number)) return;
    const pr = byNumber.get(message.number);
    if (!pr) return;
    if (message.type === 'post-change-summary') {
      try {
        await vscode.commands.executeCommand('sweetiebot.postPullRequestChangeSummary', pr.url);
      } catch (failure) {
        error = 'Could not open the PR summary form: ' + failure.message;
        publish();
      }
      return;
    }
    if (message.type === 'blocker-action') {
      if (launchingActions.has(pr.number) || !['web', 'codex', 'kefania', 'ollama'].includes(message.engine || 'web')) return;
      launchingActions.add(pr.number);
      error = '';
      let reactionSelection;
      publish();
      try {
        const fresh = await githubGet(readFetch, token, selection.repository, '/pulls/' + pr.number);
        const localRepair = message.actionId === 'resolve-conflicts-local';
        const expectedBase = localRepair ? (pr.currentBase || pr.base) : pr.base;
        if (fresh.state !== 'open' || fresh.merged || fresh.merged_at ||
            (localRepair && (fresh.title !== pr.title || message.baseRef !== fresh.base?.ref)) ||
            fresh.number !== pr.number || fresh.html_url !== pr.url || fresh.base?.ref !== expectedBase ||
            fresh.head?.ref !== pr.head || fresh.head?.sha !== message.headSha ||
            fresh.head?.repo?.full_name !== selection.repository) {
          throw Error('The PR changed. Refresh its status and review the options before choosing again.');
        }
        const notes = await readReports(readFetch, token, selection.repository, pr.number, 3,
          { headSha: fresh.head?.sha, baseSha: fresh.base?.sha });
        const snapshot = { ...pr, ...notes, headSha: fresh.head.sha, currentHead: fresh.head.sha,
          baseSha: fresh.base.sha, state: mergePhase(fresh, { ...pr, ...notes }),
          ...(localRepair ? { base: fresh.base.ref, snapshotChanged: false, snapshotDeferred: false } : {}) };
        const option = [...blockerOptions(snapshot), ...manualBlockerActions(localRepair ? { ...snapshot, snapshotChanged: true } : snapshot)].find(item => item.id === message.actionId && item.key === message.optionKey);
        if (!option) throw Error('That implementation option changed. Refresh the report and choose again.');
        const engine = option.engine || message.engine || 'web';
        if (engine === 'ollama' && (option.id !== 'resolve-conflicts' || option.reaction || fresh.mergeable !== false || fresh.mergeable_state !== 'dirty'))
          throw Error('Ollama needs a current, confirmed Git conflict.');
        if (option.reaction) {
          const comment = notes.inlineComments.find(comment => (!option.commentId || comment.id === option.commentId) && parseReportOptions(comment.body).some(candidate => candidate.id === (option.sourceId || option.id) && candidate.prompt === option.prompt && candidate.reaction === option.reaction));
          if (!comment) throw Error('The code thread for this choice is no longer available.');
          await reactionChoices.select(snapshot, comment, option);
          addEvent(pr, 'action', 'Recorded your GitHub reaction: ' + option.label);
          reactionSelection = { snapshot, comment, engine };
        } else {
          const opened = await launchAction(vscode, context, rootUri, selection.repository, snapshot, option, engine);
          if (opened !== false) addEvent(pr, 'action', 'Opened ' + (engine === 'ollama' ? 'Ollama · ' + conflictModel(vscode) : engine === 'kefania' ? 'Kefania conflict repair' : engine === 'web' ? 'ChatGPT' : 'Codex branch workspace') + ': ' + option.label);
        }
      } catch (failure) {
        error = 'Could not start the selected implementation: ' + failure.message;
      } finally {
        launchingActions.delete(pr.number);
        publish();
      }
      if (reactionSelection) {
        try { await reactionChoices.inspect(reactionSelection.snapshot, [reactionSelection.comment], reactionSelection.engine); }
        catch (failure) { error = 'Your reaction was recorded, but its task could not start: ' + failure.message; publish(); }
      }
      return;
    }
    if (message.type === 'open-commit') {
      if (!pr.commits?.some(commit => commit.sha === message.url)) return;
      return vscode.env.openExternal(vscode.Uri.parse(
        'https://github.com/' + selection.repository + '/commit/' + message.url));
    }
    if (message.type === 'open-pr' || message.type === 'open-diff') {
      const target = pr.url + (message.type === 'open-diff' ? '/files' : '');
      await vscode.env.openExternal(vscode.Uri.parse(target));
    }
  });
  const config = () => vscode.workspace?.getConfiguration('sweetiebot');
  const isActive = () => panel.visible !== false && vscode.window.state?.focused !== false && config()?.get('mergeAutoRefresh', true) !== false;
  const refreshInterval = () => intervalMs || Math.max(30000, Math.min(3600000, Number(config()?.get('mergeRefreshIntervalSeconds', 120)) * 1000 || 120000));
  let actualInterval = refreshInterval();
  let timer = setTimer(() => { void refresh(); }, actualInterval);
  const visibilityListener = panel.onDidChangeViewState?.(() => { if (isActive()) void refresh(); });
  const focusListener = vscode.window.onDidChangeWindowState?.(() => { if (isActive()) void refresh(); });
  const configurationListener = vscode.workspace?.onDidChangeConfiguration?.(event => {
    if (event.affectsConfiguration('sweetiebot.mergeRefreshIntervalSeconds')) {
      clearTimer(timer); actualInterval = refreshInterval();
      timer = setTimer(() => { void refresh(); }, actualInterval);
    }
    if (['mergePostSummaries', 'mergePostStatusUpdates', 'mergeAutoFixCi', 'mergeAutoFixConflicts', 'mergeAutoFixCiMethod', 'mergeConflictRunner', 'ollamaConflictModel', 'mergeTimelineTimestampMode', 'mergeShowPrCommits', 'mergeSidebarWidthPercent', 'mergeTimelineHeightPercent']
      .some(key => event.affectsConfiguration('sweetiebot.' + key))) publish();
  });
  panel.onDidDispose(() => {
    disposed = true;
    clearTimer(timer);
    configurationListener?.dispose(); visibilityListener?.dispose(); focusListener?.dispose();
    onClose();
  });
  publish();
  void refresh({ force: refreshOnOpen });
  return { panel, refresh, selection, flushLocalState: () => persistence.flush(), recordLocalProgress(event) {
    const pr = byNumber.get(event?.number);
    if (!pr) return;
    recordAdditionalFiles(pr, event.additionalFiles);
    const stages = {
      ...require('./progress').stages,
      preparing: 'Preparing PR in a temporary checkout',
      'message-prepared': 'Commit message validated against the selected PR and original contributors',
      integrating: 'Integrating the full PR with the current base',
      'applying-resolution': 'Applying the complete conflict-resolution patch',
      'rewrite-approved': 'Using an explicitly approved history rewrite as a last resort',
      prepared: 'Full PR squash prepared locally · not pushed yet',
      'decision-commit': 'Related conflict decisions recorded as a local commit',
      'sync-prepared': 'Branch synchronization prepared locally',
      pushed: 'Prepared commit pushed to the PR branch · not merged',
      'verifying-push': 'Verifying GitHub sees the pushed PR head',
      'waiting-checks': 'Checking the integrated PR head · waiting for passing checks',
      'checks-passed': 'Integrated-head checks passed · merge not yet confirmed',
      merging: 'Requesting GitHub merge · awaiting confirmation'
    };
    if (!Object.hasOwn(stages, event.stage)) return;
    const location = require('./progress').stageLocation(event.stage);
    const checks = (Array.isArray(event.evidence) ? event.evidence : []).slice(0, 20).map(check => ({
      name: String(check.name || '').slice(0, 160), result: String(check.result || '').slice(0, 48) }));
    const phase = event.stage === 'checks-polled'
      ? event.state === 'pending' ? 'waiting-checks' : event.state === 'passed' ? 'checks-passed' : 'checks_failed'
      : event.stage;
    const now = new Date().toISOString();
    const message = event.stage === 'checks-polled'
      ? checks.length ? 'GitHub checks: ' + event.state + ' · ' + checks.length + ' checks reported'
        : event.state === 'pending' ? 'Waiting for GitHub to publish the integrated-head checks' : 'GitHub checks: ' + event.state
      : stages[event.stage];
    pr.activity = { phase, message, location, at: pr.activity?.phase === phase ? pr.activity.at : now,
      updatedAt: now, ...(checks.length ? { checks } : {}),
      ...(Number.isFinite(event.nextPollAt) && event.nextPollAt > 0 ? { nextPollAt: event.nextPollAt } : {}) };
    const sha = SHA.test(event.sha || '') ? event.sha : '';
    const file = typeof event.path === 'string' && require('./patch').safePatchPath(event.path) ? event.path : '';
    if (event.stage === 'preparing') {
      pr.lastPushedHead = '';
      if (typeof event.description === 'string' && event.description.trim()) {
        pr.localExplanation = event.description.trim().slice(0, 4000);
      }
    }
    if (event.stage === 'decision-commit') {
      pr.localDecisions ||= {};
      for (const item of Array.isArray(event.decisions) ? event.decisions : file ? [event] : []) {
        if (!require('./patch').safePatchPath(item?.path)) continue;
        pr.localDecisions[item.path] = { path: item.path, title: String(item.title || '').slice(0, 160),
          description: String(item.description || '').slice(0, 4000) };
      }
    }
    if (event.stage === 'pushed') pr.lastPushedHead = sha;
    const decision = ['decision-commit', 'preparing', 'rewrite-approved', 'message-prepared'].includes(event.stage)
      ? [String(event.title || '').slice(0, 160), String(event.description || '').slice(0, 1000)].filter(Boolean).join('\n') : '';
    const progressKey = JSON.stringify([event.stage, event.state, sha, file, decision, checks]);
    if (pr.localProgressKey === progressKey) { publish(); return; }
    pr.localProgressKey = progressKey;
    // Routine local work and nonterminal checks update Current activity, but
    // only durable milestones/failures belong in the historical timeline.
    const routine = ROUTINE_LOCAL_STAGES.has(event.stage) ||
      (event.stage === 'checks-polled' && phase === 'waiting-checks');
    if (!routine) addEvent(pr, 'progress', message,
      [file, decision, ...checks.map(check => check.name + ': ' + check.result)].filter(Boolean).join('\n'), '',
      sha ? { sha, title: event.title } : null, location);
    pr.localRecovery = persistence.recordRecovery(pr.number, pr.originalHead,
      event.stage, pr.lastPushedHead || '') || pr.localRecovery;
    publish();
    if (event.stage === 'pushed' || event.stage === 'checks-passed') void refresh();
  }, recordBatchState(state, { restored = false } = {}) {
    if (state?.repository !== selection.repository || !Array.isArray(state.deferred)) return;
    latestBatchState = restored ? null : state;
    for (const [number, item] of Object.entries(state.activities || {})) {
      const pr = byNumber.get(Number(number));
      if (!pr || typeof item?.phase !== 'string' || typeof item.message !== 'string') continue;
      if (restored) {
        pr.activity = { phase: 'paused', message: 'Runner not resumed · last saved activity: ' + item.message.slice(0, 240), at: item.at };
        continue;
      }
      recordActivity(pr, item.phase.slice(0, 48), item.message.slice(0, 320),
        JSON.stringify([item.round, item.phase, item.message, item.at, item.updatedAt]), item);
    }
    workers = (Array.isArray(state.workers) ? state.workers : []).filter(worker => Number.isInteger(worker.id) && worker.id > 0 && worker.id <= 3)
      .map(worker => ({ id: worker.id, label: String(worker.label || '').slice(0, 80),
        phase: String(worker.phase || '').slice(0, 80), merged: Number(worker.merged) || 0,
        total: Number(worker.total) || 0, numbers: (Array.isArray(worker.numbers) ? worker.numbers : []).filter(number => byNumber.has(number)) }));
    if (state.rateLimit) {
      rateLimitedUntil = Math.max(rateLimitedUntil, state.rateLimit.retryAt); error = state.rateLimit.message;
      if (rateLimitedUntil > Date.now()) void require('../github/rate-limit').promptRateLimit(vscode,
        Object.assign(Error(error), { rateLimited: true, retryAt: rateLimitedUntil, configured: true }),
        { context, retryPriority: 1, retry: () => vscode.commands.executeCommand('sweetiebot.mergeAllPullRequests') }).catch(() => {});
    }
    for (const item of state.history || []) {
      const pr = byNumber.get(item.number);
      if (!pr) continue;
      recordAdditionalFiles(pr, item.additionalFiles);
      if (item.status === 'needs_resolution' || item.conflictPaths?.length) pr.sawConflict = true;
      if (typeof item.explanation === 'string' && item.explanation.trim()) {
        pr.localExplanation = item.explanation.trim().slice(0, 4000);
      }
      if (typeof item.reason === 'string') pr.localResultReason = item.reason.slice(0, 4000);
      for (const decision of item.decisions || []) {
        if (!require('./patch').safePatchPath(decision?.path)) continue;
        pr.localDecisions ||= {};
        pr.localDecisions[decision.path] = { path: decision.path,
          title: String(decision.title || '').slice(0, 160), description: String(decision.description || '').slice(0, 4000) };
      }
    }
    for (const item of state.deferred) {
      const pr = byNumber.get(item.number);
      if (pr) {
        // Recognize older persisted batches as well as typed new deferrals.
        pr.snapshotDeferred = item.kind === 'snapshot_changed' ||
          /The selected PR changed (?:outside this batch|while its parallel review)/.test(String(item.reason || ''));
        pr.snapshotChanged = Boolean(pr.snapshotDeferred || (pr.currentBase && pr.currentBase !== pr.base));
        const paths = (state.history || []).filter(entry => entry.number === item.number).flatMap(entry => entry.conflictPaths || []);
        pr.localReview = require('./blocker-report').blockerReport(pr, String(item.reason || 'Local integration stopped.'), paths, '', Object.values(pr.localDecisions || {}));
      }
    }
    for (const pr of prs) {
      if (!state.deferred.some(item => item.number === pr.number)) {
        pr.localReview = null;
        reportedDeferrals.delete(pr.number);
      }
    }
    for (const [number, report] of Object.entries(state.blockerReports || {})) {
      const pr = byNumber.get(Number(number));
      if (pr && state.deferred.some(item => item.number === pr.number)) pr.localReview = report;
    }
    for (const item of state.deferred) {
      const pr = byNumber.get(item.number);
      if (!pr || reportedDeferrals.has(item.number)) continue;
      pr.activity = { phase: 'blocked', message: String(item.reason || 'Queue paused for attention.').slice(0, 320), at: new Date().toISOString() };
      reportedDeferrals.add(item.number);
      addEvent(pr, 'blocked', 'Deferred for this batch · other selected PRs can continue', String(item.reason || '').slice(0, 4000));
    }
    publish();
    queueAutomaticRepair(latestBatchState);
  }, recordRepairWorker(id, worker) {
    if (!Number.isInteger(id) || id < 4 || id > 9) return;
    if (worker) repairWorkers.set(id,{...worker,id,kind:'repair'});
    else repairWorkers.delete(id);
    publish();
  }, recordLocalResult(result) {
    if (result?.repository !== selection.repository || !Array.isArray(result.results)) return;
    for (const failure of result.summaryErrors || []) {
      const pr = byNumber.get(failure.number);
      if (pr) addEvent(pr, 'error', 'Merge verified; optional GitHub summary was not posted', String(failure.error).slice(0, 1000));
    }
    for (const item of result.results) {
      const pr = byNumber.get(item.number);
      if (!pr) continue;
      recordAdditionalFiles(pr, item.additionalFiles);
      const merged = item.status === 'merged' && item.merged === true && item.githubMerged === true && SHA.test(item.sha || '');
      if (merged) confirmMerge(pr, item.sha, undefined, item.githubMerged !== false);
      if (typeof item.reason === 'string') pr.localResultReason = item.reason.slice(0, 4000);
      const continuing = ['synced', 'needs_resolution', 'needs_refresh', 'waiting'].includes(item.status);
      const pushed = SHA.test(item.preparedHead || '') ? item.preparedHead : pr.lastPushedHead;
      const message = merged ? (item.githubMerged === false ? 'Local squash published · PR closed · destination commit ' : 'Merge confirmed · destination commit ') + item.sha?.slice(0, 12)
        : item.status === 'synced' ? item.sha === item.previousHeadSha
          ? 'PR branch already up to date · no commit or push needed'
          : 'PR branch synchronized with incremental commits · existing history retained'
        : item.status === 'needs_resolution' ? 'Automatically reconciling overlapping changes against current main: ' + (item.conflictPaths || []).join(', ')
        : item.status === 'needs_refresh' ? 'Main advanced; automatically refreshing the integration.'
        : item.status === 'waiting' ? 'Checks still pending · prepared PR remains unmerged'
        : item.status === 'checks_failed' ? 'Integrated-head checks failed · PR remains unmerged'
        : SHA.test(item.publishedSha || '') ? 'Local squash published · original PR closure requires retry'
        : pushed ? 'Stopped after pushing the prepared PR branch · merge not confirmed'
        : 'Local preparation stopped · merge not confirmed';
      const commitSha = merged
        ? item.sha : SHA.test(item.publishedSha || '') ? item.publishedSha : pushed;
      const location = require('./progress').stageLocation(item.status);
      pr.activity = { phase: item.status, message, location, at: new Date().toISOString() };
      addEvent(pr, merged ? 'merged' : continuing ? 'updated' : 'blocked',
        message, String(item.reason || '').slice(0, 4000), '',
        commitSha ? { sha: commitSha, title: item.commitTitle } : null, location);
      pr.localRecovery = persistence.recordRecovery(pr.number, pr.originalHead,
        item.status, pushed || '') || pr.localRecovery;
    }
    publish();
    void refresh({ force: true });
  } };
}

module.exports = { REPORT_MARKER, REVIEW_MARKER, validateSelection,
  reportFromComments, normalizeInlineReviewComments, mergePhase, normalizeFiles, githubGet, configuredTimelineMode,
  routineTimelineEvent, startMergeDashboard, branchDisplayLabel };
