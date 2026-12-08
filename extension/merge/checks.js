'use strict';

async function checkPages(api, endpoint, field, query = '') {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const response = await api(endpoint + '?per_page=100&page=' + page + query);
    if (!Array.isArray(response?.[field])) throw Error('Cannot verify GitHub checks.');
    all.push(...response[field]);
    if (response[field].length < 100) return all;
  }
  throw Error('GitHub check history is incomplete.');
}

async function readMergeChecks(api, repository, sha, { expectChecks = false, collectEvidence = false, collectFailedRuns = false } = {}) {
  const root = 'repos/' + repository + '/commits/' + sha;
  // These three independent GitHub endpoints need no serial round trips.
  const [runs, suites, statuses] = await Promise.all([
    // GitHub's default filter can omit cancelled jobs entirely, leaving a
    // startup failure with no job names and hiding the checks that need retry.
    checkPages(api, root + '/check-runs', 'check_runs', '&filter=all'),
    checkPages(api, root + '/check-suites', 'check_suites'),
    checkPages(api, root + '/status', 'statuses')
  ]);
  // Installed apps can leave queued suites with no jobs indefinitely. These
  // are not checks to wait for; GitHub's merge endpoint still enforces any
  // required checks that have not been created. Keep running/failed suites.
  const activeSuites = suites.filter(suite =>
    suite.status !== 'queued' || suite.latest_check_runs_count !== 0);
  // Reruns and legacy statuses can contain older failures for the same check.
  const latest = (items, key) => {
    const map = new Map();
    for (const item of items) {
      const id = key(item), prior = map.get(id);
      if (!prior) {
        map.set(id, item);
        continue;
      }
      // A late update on an older run must not supersede its rerun.
      const order = item.id && prior.id && item.id !== prior.id
        ? Number(item.id) - Number(prior.id)
        : String(item.updated_at || item.completed_at || item.created_at || '').localeCompare(
          String(prior.updated_at || prior.completed_at || prior.created_at || ''));
      if (order > 0) map.set(id, item);
    }
    return [...map.values()];
  };
  const activeRuns = latest(runs, run => (run.app?.id || '') + ':' + run.name).map(run => {
    // GitHub can retain in_progress on a finished job. Require both its
    // terminal timestamp/conclusion and the matching completed suite on this
    // exact head before treating that inconsistent status as completed.
    const suite = suites.find(suite => suite.id && suite.id === run.check_suite?.id);
    const settled = run.head_sha === sha && Number.isFinite(Date.parse(run.completed_at)) &&
      typeof run.conclusion === 'string' && run.conclusion &&
      suite?.head_sha === sha && suite.status === 'completed' && suite.conclusion === run.conclusion;
    return run.status !== 'completed' && settled ? { ...run, status: 'completed' } : run;
  });
  const activeStatuses = latest(statuses, status => status.context);
  const passing = new Set(['success', 'neutral', 'skipped']);
  const failedRuns = activeRuns.filter(run => run.status === 'completed' && !passing.has(run.conclusion));
  const failed = failedRuns.map(run => String(run.name || 'GitHub check'));
  failed.push(...activeStatuses.filter(status => ['failure', 'error'].includes(status.state)).map(status => String(status.context)));
  const suitesWithJobs = new Set(runs.map(run => run.check_suite?.id).filter(Boolean));
  const failedSuites = suites.filter(suite => suite.status === 'completed' && suite.conclusion &&
    !passing.has(suite.conclusion) && !suitesWithJobs.has(suite.id));
  const suiteEvidence = failedSuites.map(suite => ({
    name: String(suite.app?.name || 'GitHub check suite'), result: suite.conclusion
  }));
  failed.push(...suiteEvidence.map(suite => suite.name));
  const evidence = collectEvidence ? { evidence: [
    ...activeRuns.map(run => ({ name: String(run.name || 'GitHub check'), result: run.status === 'completed' ? String(run.conclusion) : String(run.status) })),
    ...activeStatuses.map(status => ({ name: String(status.context), result: String(status.state) })),
    ...latest(suiteEvidence, suite => suite.name + ':' + suite.result)
  ] } : {};
  if (failed.length) return { state: 'failed', names: [...new Set(failed)], hasChecks: true, ...evidence,
    ...(collectFailedRuns && failed.length === failedRuns.length ? { failedRuns } : {}) };
  const hasChecks = Boolean(runs.length || activeSuites.length || statuses.length);
  const pending = activeRuns.some(run => run.status !== 'completed') ||
    activeSuites.some(suite => suite.status !== 'completed') ||
    activeStatuses.some(status => status.state !== 'success') ||
    (expectChecks && !hasChecks);
  return { state: pending ? 'pending' : 'passed', names: [], hasChecks, ...evidence };
}

async function waitForMergeChecks(api, repository, sha, { expectChecks = false,
  collectEvidence = false, timeoutMs = 30 * 60 * 1000, intervalMs = 15000,
  initialPollIntervalMs = 5000, initialPollWindowMs = 30000, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), onPoll } = {}) {
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  for (;;) {
    const result = await readMergeChecks(api, repository, sha, { expectChecks, collectEvidence: collectEvidence || typeof onPoll === 'function' });
    const checkedAt = now();
    const canRetry = result.state === 'pending' && checkedAt < deadline;
    const interval = checkedAt - startedAt < initialPollWindowMs
      ? Math.min(intervalMs, initialPollIntervalMs) : intervalMs;
    const waitMs = canRetry ? Math.min(interval, deadline - checkedAt) : 0;
    try { onPoll?.({ state: result.state, hasChecks: result.hasChecks,
      evidence: (result.evidence || []).slice(0, 20).map(check => ({
        name: String(check.name || '').slice(0, 160), result: String(check.result || '').slice(0, 48) })),
      checkedAt: new Date(checkedAt).toISOString(), nextPollAt: canRetry ? checkedAt + waitMs : 0 }); }
    catch { /* Display callbacks cannot change check enforcement. */ }
    if (!canRetry) return result;
    await sleep(waitMs);
  }
}

function mergeCheckNames(checks) {
  const names = checks.state === 'failed' ? checks.names : checks.state === 'pending'
    ? (checks.evidence || []).filter(check =>
      ['queued', 'in_progress', 'pending', 'waiting', 'requested'].includes(check.result)).map(check => check.name)
    : [];
  return [...new Set(names)];
}

function describeMergeChecks(checks, { includeNames = true } = {}) {
  const label = {
    failed: 'CI checks failed',
    pending: 'CI checks are still running or queued',
    passed: checks.hasChecks ? 'CI checks passed' : 'GitHub has reported no CI checks'
  }[checks.state];
  const unique = includeNames ? mergeCheckNames(checks) : [];
  return unique.length ? `${label} — ${unique.slice(0, 4).join(', ')}${unique.length > 4 ? ` and ${unique.length - 4} more` : ''}.`
    : label + '.';
}

module.exports = { readMergeChecks, waitForMergeChecks, describeMergeChecks, mergeCheckNames };
