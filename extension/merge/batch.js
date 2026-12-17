'use strict';

const { validateSelection } = require('./dashboard');
const { createHash } = require('node:crypto');
const { createMergeHandoff } = require('./handoff');
const { validateResolution, validateSyncResolution, resolutionInstructions } = require('./resolution');
const SHA = /^[a-f0-9]{40}$/i;
const { orderMergeCandidates } = require('./order');

// The PR payload identifies the destination; it may lag a newly advanced tip.
async function readCurrentBase(api, repository, branch, errorMessage) {
  const segments = typeof branch === 'string' ? branch.split('/') : [];
  if (!segments.length || segments.some(part => !part || part === '.' || part === '..')) {
    throw Error(errorMessage);
  }
  const endpoint = 'repos/' + repository;
  const details = await api(endpoint + '/branches/' + encodeURIComponent(branch));
  if (typeof details?.commit?.sha === 'string' && SHA.test(details.commit.sha) &&
      (details.name === undefined || details.name === branch)) {
    return details.commit.sha;
  }
  // A successful but malformed branch response is not evidence. Confirm via
  // the exact Git ref, never the saved selection, PR snapshot, or a prefix.
  const path = segments.map(encodeURIComponent).join('/');
  const result = await api(endpoint + '/git/ref/heads/' + path);
  if (result?.ref === 'refs/heads/' + branch && result.object?.type === 'commit' &&
      typeof result.object.sha === 'string' && SHA.test(result.object.sha)) return result.object.sha;
  throw Error(errorMessage);
}

// The beginning of a step is not a heartbeat. Retain it across meaningful
// updates to the same phase and round; identical snapshots are not updates.
function recordBatchActivity(activities, number, phase, message, round, now = new Date().toISOString()) {
  const previous = activities[number];
  if (previous?.phase === phase && previous?.message === message && previous?.round === round) return;
  const continuing = previous?.phase === phase && previous?.round === round;
  activities[number] = { phase, message, round, at: continuing ? previous.at : now,
    ...(continuing ? { updatedAt: now } : {}) };
}

async function createMergeBatch(rawSelection, { api, execute, makePrompt, destination,
  onResult = async () => {}, onState = async () => {}, onProgress = () => {}, reviewOrder = 'Oldest first', branchOnly = false, explicitSync = false, fullSyncRepair = false,
  collectSyncEvidence, parallelConflicts = false, persistentHandoffs = false, confirmPrompt = false, allowHeadAdvance = true,
  maxRounds = rawSelection.pullRequests.length * 4 + 4 } = {}) {
  if (explicitSync && !branchOnly) throw Error('Explicit bulk sync requires branch-only execution.');
  const original = validateSelection(rawSelection);
  const entries = new Map(original.pullRequests.map(pr => [pr.number, { ...pr, attempts: 0 }]));
  const merged = [], prepared = [], deferred = [], history = [], bridges = [];
  let round = 0, emptyRounds = 0, disposed = false, rateLimit, executing = false, reconciling = false;
  let generation = 0, pendingReview;
  let executionIdle = Promise.resolve(), finishExecution = () => {}, reconcileTail = Promise.resolve();
  const activities = {};
  const activity = (number, phase, message) => recordBatchActivity(activities, number, phase, message, round);

  const state = () => ({ ...(rateLimit ? {rateLimit} : {}), repository: original.repository, activities: structuredClone(activities), pullRequests: [...entries.values()].map(({ attempts, ...pr }) => pr), round, merged: [...merged], ...(branchOnly ? {prepared:[...prepared]} : {}), deferred: [...deferred], history: [...history] });
  const remaining = () => [...entries.values()].filter(pr => !merged.some(item => item.number === pr.number)
    && !deferred.some(item => item.number === pr.number) && !prepared.some(item => item.number === pr.number));

  // Accept only linear additions to the exact head we previously verified.
  // A branch rewrite, unexpected retarget, or changed PR identity stays blocked.
  async function verifiedHeadAdvance(pr, nextHead) {
    if (!SHA.test(nextHead || '') || nextHead === pr.headSha) return false;
    const compared = await api('repos/' + original.repository + '/compare/' + pr.headSha + '...' + nextHead);
    return compared?.status === 'ahead' && compared.merge_base_commit?.sha === pr.headSha &&
      (!Number.isFinite(compared.ahead_by) || compared.ahead_by > 0);
  }

  function adoptHead(pr, headSha) {
    pr.headSha = headSha;
    pr.attempts = 0;
    pr.checkFailures = 0;
    activity(pr.number, 'refreshing', 'Verified new PR commit · preparing a current-head review');
  }

  async function refreshRemaining() {
    const pending = remaining();
    for (const [index, pr] of pending.entries()) {
      onProgress({ message: `Verifying PR #${pr.number} (${index + 1}/${pending.length})` });
      activity(pr.number, 'verifying', 'Checking current PR head, base and merge eligibility');
      await onState(state());
      const fresh = await api('repos/' + original.repository + '/pulls/' + pr.number);
      // GitHub can retarget an open child when this batch merges and deletes
      // its parent branch. Accept only that verified parent's destination;
      // the child's selected identity must still match. A new head must be
      // a verified fast-forward before any older GPT patch can be reused.
      const parent = [...entries.values()].find(candidate => candidate.head === pr.base &&
        merged.some(item => item.number === candidate.number));
      const expectedBase = parent && fresh.base?.ref === parent.base ? parent.base : pr.base;
      if (fresh.state !== 'open' || fresh.merged || fresh.draft ||
          fresh.head?.ref !== pr.head || fresh.base?.ref !== expectedBase || fresh.title !== pr.title ||
          fresh.head?.repo?.full_name !== original.repository ||
          (fresh.base?.repo !== undefined && fresh.base.repo?.full_name !== original.repository) ||
          (fresh.head?.sha !== pr.headSha && (!allowHeadAdvance || !(await verifiedHeadAdvance(pr, fresh.head?.sha))))) {
        deferred.push({ number: pr.number, kind: 'snapshot_changed', reason: 'The selected PR changed outside this batch; review the new head or PR state.' });
        activity(pr.number, 'blocked', 'PR identity or history changed; a fresh selection is required');
        continue;
      }
      if (fresh.head.sha !== pr.headSha) {
        adoptHead(pr, fresh.head.sha);
        await onState(state());
      }
      pr.base = expectedBase;
      pr.baseSha = await readCurrentBase(api, original.repository, pr.base,
        'Cannot verify the remaining PR base for #' + pr.number + ' (' + pr.base + ').');
      if (pr.initialBaseSha === undefined) {
        pr.initialBaseSha = pr.baseSha;
        pr.initialMergeable = fresh.mergeable;
      }
      pr.mergeable = fresh.mergeable;
      pr.mergeableState = fresh.mergeable_state;
      if (Number.isFinite(fresh.additions) && Number.isFinite(fresh.deletions)) {
        pr.changeSize = fresh.additions + fresh.deletions;
      }
      pr.waitingFor = [...entries.values()].filter(parent => parent.number !== pr.number && parent.head === pr.base
        && !merged.some(item => item.number === parent.number)
        && !(branchOnly && prepared.some(item => item.number === parent.number))).map(parent => parent.number);
      pr.baseAdvanced = pr.baseSha !== pr.initialBaseSha;
    }
  }

  function validateRound(input, selection) {
    (branchOnly ? validateSyncResolution : validateResolution)(input, selection);
    if (!branchOnly && input.results.some(item => item.operation === 'sync')) {
      throw Error('Automatic merges cannot synchronize PR branches. Use Sweetiebot Sync explicitly.');
    }
    if (input.results.length > 1) throw Error('Return one PR per round so the next resolution uses the actual merged base.');
    for (const item of input.results) {
      const pr = entries.get(item.number);
      if (pr.waitingFor?.length) throw Error(branchOnly
        ? 'Synchronize the selected ancestor before its dependent PR.' : 'Merge the selected ancestor before its dependent PR.');
      if (explicitSync && item.repairChecks) throw Error('Bulk synchronization does not authorize unrelated CI repair.');
    }
    if (input.deferred !== undefined && (!Array.isArray(input.deferred) || input.deferred.length > selection.pullRequests.length)) {
      throw Error('Invalid deferred PR decisions.');
    }
    const seen = new Set(input.results.map(item => item.number));
    for (const item of input.deferred || []) {
      const pr = selection.pullRequests.find(pr => pr.number === item?.number);
      if (!pr || seen.has(item.number) || item.headSha !== pr.headSha ||
          !['human_review', 'capability', 'failed_checks'].includes(item.kind) ||
          typeof item.reason !== 'string' || !item.reason.trim() || item.reason.length > 4000) {
        throw Error('Deferred decisions must identify a current selected PR and its specific non-routine blocker.');
      }
      require('./resolution-commits').validateDecisions(item.decisions);
      if (item.paths !== undefined && (!Array.isArray(item.paths) || item.paths.length > 100 ||
          item.paths.some(file => !require('./patch').safePatchPath(file)))) throw Error('Invalid deferred conflict paths.');
      seen.add(item.number);
    }
  }

  async function startRound() {
    if (disposed) return null;
    if (rateLimit) return null;
    try { await refreshRemaining(); } catch (error) {
      if (!error.rateLimited) throw error;
      rateLimit = {message:error.message,retryAt:error.retryAt,configured:error.configured};
      await onState(state());
      return null;
    }
    if (!remaining().length || round >= maxRounds) {
      for (const pr of remaining()) deferred.push({ number: pr.number, reason: 'Automatic integration retry limit reached; inspect the latest report.' });
      await onState(state());
      return null;
    }
    round++;
    const currentGeneration = ++generation;
    const snapshots = orderMergeCandidates(remaining()).map(({ attempts, ...pr }) => ({ ...pr }));
    const selection = validateSelection({ repository: original.repository, pullRequests: snapshots });
    if (pendingReview && !snapshots.some(pr => pr.number === pendingReview.number &&
        pr.headSha === pendingReview.headSha && pr.baseSha === pendingReview.baseSha)) pendingReview = undefined;
    let syncEvidence;
    for (const pr of snapshots) activity(pr.number, 'reviewing', 'Review round ' + round + ' · waiting for GPT to return a current-base handoff');
    let submitted;
    const bridge = await createMergeHandoff(selection, {
      persistent:persistentHandoffs,
      confirmPrompt,
      validate: (input, selected) => {
        if (disposed || reconciling || currentGeneration !== generation) throw Error('This handoff is stale; use the refreshed merge review.');
        validateRound(input, selected);
        if (fullSyncRepair && input.results.length) {
          const item = input.results[0];
          const pr = snapshots.find(pr => pr.number === item.number);
          if (item.baseSha !== pr.baseSha) throw Error('The proposal must match the current incoming base.');
          if (pendingReview) {
            const ids = item.reviewedChangeIds;
            if (item.number !== pendingReview.number || item.reviewOf !== pendingReview.reviewOf ||
                !Array.isArray(ids) || ids.length !== pendingReview.reviewedChangeIds.length ||
                [...ids].sort().some((id, index) => id !== pendingReview.reviewedChangeIds[index])) {
              throw Error('Independent review must identify the exact first proposal and account for every source edit ID.');
            }
          } else if (item.reviewOf !== undefined || item.reviewedChangeIds !== undefined) {
            throw Error('A second review cannot precede the first proposal.');
          }
        }
      },
      execute: async (input, selected) => {
        executing = true;
        executionIdle = new Promise(resolve => { finishExecution = resolve; });
        submitted = input;
        try {
          const item = input.results[0];
          if (fullSyncRepair && item && !pendingReview && (item.patch !== null ||
              item.resolutionHunks?.length || item.decisions?.length)) {
            const reviewOf = createHash('sha256').update(JSON.stringify({
              repository: original.repository, proposal: item
            })).digest('hex');
            const reviewedChangeIds = (syncEvidence?.changeInventory?.files || [])
              .flatMap(file => file.changes.map(change => change.id)).sort();
            pendingReview = { number: item.number, headSha: item.headSha, baseSha: item.baseSha,
              reviewOf, reviewedChangeIds, firstProposal: structuredClone(item) };
            activity(item.number, 'reviewing', 'First proposal received · independent second review required');
            return { repository: original.repository, results: [], syncSecondReview: true };
          }
          if (fullSyncRepair) pendingReview = undefined;
          for (const item of input.results) activity(item.number, 'applying', 'Handoff received · waiting for local execution');
          await onState(state());
          return await execute(input, selected);
        } catch (error) {
          executing = false;
          finishExecution();
          for (const item of input.results) activity(item.number, 'blocked', 'Local execution failed; inspect the handoff error');
          try { await onState(state()); } catch { /* Preserve the execution error. */ }
          throw error;
        }
      },
      onResult: async result => {
        try {
        if (result.syncSecondReview === true) {
          // The first handoff does not execute Git, consume a repair attempt,
          // or trigger a success callback. Only the fresh second round can.
          await onState(state());
          const next = await startRound();
          return { batch: state(), ...(next ? { continueUrl: next.url } : {}) };
        }
        // Old workers could report a direct squash plus PR closure as merged.
        // Reject that legacy result before publishing it or advancing the queue.
        result.results = result.results.map(item => item.merged === true && item.githubMerged !== true
          ? { ...item, merged: false, status: 'blocked',
              reason: 'GitHub merge confirmation is missing. A closed PR or published commit is not a completed merge; the worker must use the current native merge executor.' }
          : item);
        // Dashboard rendering must not prevent a verified Git result from
        // advancing the coordinator (for example, after its panel is closed).
        try { await onResult(result); } catch { /* State below remains authoritative. */ }
        for (const decision of submitted.deferred || []) {
          deferred.push({ ...decision });
          activity(decision.number, 'blocked', 'Review stopped · ' + decision.reason);
        }
        if (result.results.length) emptyRounds = 0;
        else emptyRounds++;
        for (const item of result.results) {
          const pr = entries.get(item.number);
          const input = submitted.results.find(entry => entry.number === item.number);
          if (!pr || !input) throw Error('Local result does not match the submitted round.');
          activity(item.number, item.status, item.merged ? (item.githubMerged === false ? 'Local squash published · original PR closed' : 'GitHub merge confirmed') : ({
            needs_resolution: 'Conflict found · preparing a fresh resolution review',
            needs_refresh: 'Base advanced · regenerating the integration handoff',
            checks_failed: 'Integrated-head checks failed · assessing repair',
            waiting: 'Waiting for integrated-head checks', synced: 'PR branch synchronization finished',
            blocked: 'Local execution stopped · attention required'
          }[item.status] || 'Local execution finished'));
          if (item.rateLimited) { rateLimit = {message:item.reason,retryAt:item.retryAt,configured:item.configured}; continue; }
          // A parallel lane can advance the base before any local work starts.
          // Regenerating that untouched patch is bounded by maxRounds, rather
          // than consuming the PR's budget for actual integration failures.
          if (!(item.status === 'needs_refresh' && item.retryableBaseAdvance === true)) pr.attempts++;
          const detail = { number: item.number, title: pr.title, base: pr.base,
            status: item.status, githubMerged: item.githubMerged, prClosed: item.prClosed, method: item.method, explanation: input.explanation, decisions: require('./resolution-commits').validateDecisions(input.decisions), reason: item.reason || '',
            sourceHeadSha: input.headSha, destinationSha: item.merged ? item.sha : undefined,
            sha: item.sha, previousHeadSha: item.previousHeadSha, repairChecks: input.repairChecks === true,
            conflictPaths: item.conflictPaths || [], additionalFiles: item.additionalFiles || [], baseSha: item.baseSha || pr.baseSha,
            ...(fullSyncRepair && item.auditFindings ? { auditFindings: item.auditFindings } : {}),
            ...(fullSyncRepair && item.changeInventory ? { changeInventory: item.changeInventory } : {}) };
          history.push(detail);
          if (item.merged === true && item.githubMerged === true && item.status === 'merged') merged.push(detail);
          else if (['synced', 'waiting', 'checks_failed', 'needs_refresh'].includes(item.status) && item.previousHeadSha === pr.headSha && SHA.test(item.sha || '')) {
            // Only our verified executor can refresh an authorized head.
            pr.headSha = item.sha;
          }
          if (branchOnly && item.status === 'synced') prepared.push(detail);
          if (!branchOnly && item.status === 'synced' && item.unchanged === true) deferred.push({ number: pr.number,
            reason: item.reason || 'Nothing needed synchronization; do not retry the unchanged branch.' });
          // Keep textual conflicts in this authorized integration loop. A
          // separate repair launch is not proof that another worker owns them.
          if (item.status === 'checks_failed') {
            pr.checkFailures = (pr.checkFailures || 0) + 1;
            // A deterministic CI failure is not a reason to synchronize main again.
            // A dedicated check-repair task can act on this verified failing head.
            deferred.push({ number: pr.number, kind: 'failed_checks',
              reason: item.reason || 'Inspect failing job logs and repair the selected PR.' });
          }
          else if (!item.merged && !(branchOnly && item.status === 'synced') && (item.status === 'blocked' || pr.attempts >= 3)) deferred.push({ number: pr.number, ...(item.kind ? { kind: item.kind } : {}),
            reason: item.reason || 'Repeated integration attempts require inspection.' });
        }
        // Empty results cannot silently abandon remaining routine integration.
        if (emptyRounds >= 2) for (const pr of remaining()) deferred.push({ number: pr.number,
          reason: 'No executable resolution was returned after a refreshed-base retry.' });
        await onState(state());
        const next = await startRound();
        return { batch: state(), ...(next ? { continueUrl: next.url } : {}) };
        } finally { executing = false; finishExecution(); }
      }
    });
    bridges.push(bridge);
    const compact = item => ({ ...item, explanation: item.explanation?.slice(0, 900),
      reason: item.reason?.slice(0, 600), conflictPaths: item.conflictPaths?.slice(0, 20) });
    const previous = history.slice(-3).map(compact);
    const instructions = [
      ...(branchOnly ? ['BRANCH-ONLY EXECUTION: This is an automatic PR repair loop. Every result MUST use operation:"sync". Main is read-only; merging and closing the PR are not authorized. A needs_resolution result automatically starts the next GPT round with the named conflicted files and current-base snapshots. Inspect both intentions and return the complete resolution patch. A synced result completes this repair task without merging the PR. These restrictions override all merge-oriented instructions below.'] : []),
      'AUTOMATIC SEQUENTIAL BULK MERGE — ROUND ' + round + ': Work only on the remaining selected PRs below. Return at most ONE PR for local execution per round. Do not merge any PR directly through GitHub tools: the local runner preserves attribution, integrates the latest base, waits for checks, and verifies the destination commit. Its result automatically starts the next round.',
      'INTELLIGENT MERGE ORDER: Follow the refreshed priority order below. Selected ancestors must merge before their descendants; never execute a PR with waitingFor ancestors. Prefer clean, ready PRs over unknown readiness, conflicts, and failing or blocked checks. Among equally ready PRs, avoid repeating a stuck attempt while other work can progress, prefer ancestors that unlock selected children, then smaller integrations. Lane direction (' + reviewOrder + ') breaks remaining ties only. This priority overrides any global oldest-first instruction. Reassess after each verified result; preserve merged intent and never bypass checks. If code inspection reveals a feature dependency beyond the branch stack, resolve that selected dependency first or defer the dependent PR with the exact reason.',
      'ROUTINE INTEGRATION POLICY: Earlier successful merges in THIS batch are authoritative base changes, not a reason to stop. Infer clear ordering from their verified changes and the remaining PR’s feature intent. Preserve what is now on main and add the remaining proposed features. Use common ancestor + current base + PR head when reconciling overlaps; never restore outdated code just because it appears in an old PR diff. Try the local three-way Git route first with patch:null; for needs_resolution, inspect the overlapping files and provide the complete current-base resolution patch. Do this autonomously when both intentions are clear. A Git textual conflict, base advancement, or old failing checks alone does not require human help.',
      'Verified completed merge intent: ' + JSON.stringify(merged.map(compact)),
      'Recent local integration results: ' + JSON.stringify(previous),
      'Refreshed selected snapshots: ' + JSON.stringify(snapshots.map(pr => ({ number: pr.number, title: pr.title,
        head: pr.head, headSha: pr.headSha, base: pr.base, baseSha: pr.baseSha,
        mergeable: pr.mergeable, mergeableState: pr.mergeableState, waitingFor: pr.waitingFor, changeSize: pr.changeSize,
        initiallyMergeable: pr.initialMergeable, baseAdvancedByEarlierWork: pr.baseAdvanced }))),
      'Reassess remaining PRs after every merge. Do not treat checks from the old PR head as checks on the integrated tree. Local preparation is allowed to incorporate the new base; merging still requires the resulting head’s checks to pass. After resolving conflicts in the disposable integration tree, check CI. Defer confirmed failures immediately with kind:failed_checks for a dedicated current-head repair; inspect the failing job logs and correct the actual failure before retrying a merge. Never synchronize the PR head because main advanced or CI failed. Sweetiebot Sync is a separate maintainer action. Do not repeat deterministic failures or bypass checks, reviews and branch policy. Ambiguous behavior choices remain blockers. Update existing tagged reports rather than duplicating them.',
      'For a genuine non-routine blocker, include deferred:[{"number":123,"headSha":"exact selected head","kind":"human_review|capability|failed_checks","reason":"specific ambiguity or actual failure"}] in the versioned result JSON. Do not defer routine integration merely because it needs a new Git resolution. Continue unrelated remaining PRs. An unrelated external head/title/base-branch change is outside this batch’s snapshot and must not be overwritten.',
      require('./blocker-actions').reportOptionsInstructions(),
      resolutionInstructions(selection, bridge.url),
      ...(explicitSync ? ['EXPLICIT BULK SYNC overrides the generic no-op/conflict-only guidance: sync each selected PR with its own current base even when the merge is clean. Return operation:"sync" and patch:null to attempt ordinary local integration. Already-current or identical trees must remain unchanged; never make an empty commit. Synchronize selected ancestors before children, do not merge or close any PR, and do not request unrelated CI repair. Resolve conflicts against the refreshed base only.'] : [])
    ].join('\n\n');
    syncEvidence = fullSyncRepair && collectSyncEvidence
      ? await collectSyncEvidence(snapshots[0]) : undefined;
    const prompt = fullSyncRepair
      ? require('./resolution').syncRepairInstructions(snapshots[0], original.repository, previous, bridge.url, syncEvidence)
      : (makePrompt ? makePrompt(selection) + '\n\n' : '') + instructions;
    const url = new URL(destination);
    bridge.setPrompt(pendingReview && fullSyncRepair ? [
      'INDEPENDENT SECOND PASS — challenge the first proposal against the complete original ancestor, topic, and incoming snapshots. Check every edit individually and every decision to discard or adapt an edit. Correct omissions and new regressions, compare the complete corrected candidate again, and return a complete replacement resolution, not an approval-only response. Do not publish anything yourself.',
      prompt,
      'Add reviewOf and reviewedChangeIds to the result using the exact digest and all source edit IDs below. Only after reviewing every ID may you submit the complete corrected handoff.',
      JSON.stringify(pendingReview)
    ].join('\n\n') : prompt);
    url.searchParams.set('sweetiebot_launch', new URL(bridge.url).pathname.split('/').pop());
    url.hash = new URLSearchParams({ sweetiebot_merge: '1', return_to: bridge.url,
      ...(confirmPrompt ? { sweetiebot_confirm_prompt: '1' } : {}) }).toString();
    await onState(state());
    return { url: url.href, callback: bridge.url, instructions, promptResult: bridge.promptResult };
  }

  const first = await startRound();
  function reconcile(repairedNumbers = [], { waitForIdle = false, recoveredCi = new Map() } = {}) {
    // Dashboard refreshes can run inside onResult. Waiting there would await
    // the very callback that called us. Completed repair tasks may opt in.
    if (!waitForIdle && (executing || reconciling)) return Promise.resolve(null);
    const next = reconcileTail.then(() => reconcileWhenIdle(repairedNumbers, recoveredCi));
    reconcileTail = next.catch(() => {});
    return next;
  }
  async function reconcileWhenIdle(repairedNumbers, recoveredCi) {
    // Parallel repairs can finish during another result's application. Keep
    // their verified-head refresh rather than dropping a busy-lane request.
    await executionIdle;
    if (disposed || rateLimit) return null;
    reconciling = true;
    let changed = false;
    const updates = [];
    try {
      for (const pr of entries.values()) {
        if (merged.some(item => item.number === pr.number) || prepared.some(item => item.number === pr.number)) continue;
        const blocked = deferred.find(item => item.number === pr.number);
        const sameHeadCi = blocked?.kind === 'failed_checks' && recoveredCi.get(pr.number) === pr.headSha;
        // A completed parallel repair may also resume a CI/conflict deferral.
        // Human-review decisions remain deferred until explicitly resolved.
        if (blocked && !(sameHeadCi || blocked.kind === 'snapshot_changed' ||
            (repairedNumbers.includes(pr.number) && ['conflict','failed_checks'].includes(blocked.kind)) ||
            (!blocked.kind && /selected PR (?:head, base or title changed|changed outside this batch)/i.test(blocked.reason)))) continue;
        const fresh = await api('repos/' + original.repository + '/pulls/' + pr.number);
        if (fresh.title !== pr.title || fresh.head?.ref !== pr.head || fresh.base?.ref !== pr.base ||
            fresh.head?.repo?.full_name !== original.repository) continue;
        if (fresh.merged === true && SHA.test(fresh.merge_commit_sha || '')) {
          updates.push({ pr, blocked, mergedSha: fresh.merge_commit_sha });
          continue;
        }
        if (sameHeadCi && fresh.state === 'open' && !fresh.draft && fresh.head?.sha === pr.headSha) {
          updates.push({ pr, blocked, recoveredChecks: true });
          continue;
        }
        if (!repairedNumbers.includes(pr.number) || fresh.state !== 'open' || fresh.draft ||
            !(await verifiedHeadAdvance(pr, fresh.head?.sha))) continue;
        updates.push({ pr, blocked, headSha: fresh.head.sha });
      }
      for (const { pr, blocked, mergedSha, headSha, recoveredChecks } of updates) {
        if (mergedSha) merged.push({ number: pr.number, title: pr.title, base: pr.base, status: 'merged', destinationSha: mergedSha });
        else if (recoveredChecks) {
          activity(pr.number, 'refreshing', 'CI passed on the same PR head · requesting a fresh merge review');
        }
        else {
          adoptHead(pr, headSha);
          activity(pr.number, 'refreshing', 'New PR commit verified · retiring stale patches and requesting a fresh review');
        }
        const index = deferred.indexOf(blocked);
        if (index >= 0) deferred.splice(index, 1);
        changed = true;
      }
      if (!changed) return null;
      // A patch from the previous generation must never reach the executor.
      generation++;
      emptyRounds = 0;
      for (const bridge of bridges) bridge.dispose();
      await onState(state());
      return await startRound();
    } finally { reconciling = false; }
  }
  return { ...first, state, reconcile, dispose() { disposed = true; for (const bridge of bridges) bridge.dispose(); } };
}

module.exports = { createMergeBatch, recordBatchActivity, readCurrentBase };
