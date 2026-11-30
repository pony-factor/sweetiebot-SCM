'use strict';

const SHA = /^[a-f0-9]{40}$/i;

// The coordinator can defer a failing selected head during review or after
// local execution. The dashboard verifies the failure on GitHub before launch.
function deferredCiRepairCandidate(state, pr) {
  if (!state || state.rateLimit || !Array.isArray(state.deferred) ||
      !Array.isArray(state.history) || !Array.isArray(state.pullRequests)) return null;
  const deferred = state.deferred.find(item => item?.number === pr?.number);
  if (!deferred || (deferred.kind && deferred.kind !== 'failed_checks')) return null;
  const current = state.pullRequests.find(item => item?.number === pr.number);
  if (!current ||
      current.head !== pr.head || current.base !== pr.base ||
      !SHA.test(current.headSha || '') || !SHA.test(current.baseSha || '')) return null;
  if (deferred.headSha !== undefined) {
    if (deferred.kind !== 'failed_checks' || deferred.headSha !== current.headSha) return null;
  } else if (state.history.findLast(item => item?.number === pr.number)?.status !== 'checks_failed') {
    return null;
  }
  return { number: pr.number, head: current.head, headSha: current.headSha,
    base: current.base, baseSha: current.baseSha };
}

function deferredConflictRepairCandidate(state, pr) {
  if (!state || state.rateLimit || !Array.isArray(state.deferred) ||
      !Array.isArray(state.history) || !Array.isArray(state.pullRequests) ||
      !state.deferred.some(item => item?.number === pr?.number &&
        (!item.kind || item.kind === 'conflict'))) return null;
  const latest = state.history.filter(item => item?.number === pr.number).at(-1);
  const current = state.pullRequests.find(item => item?.number === pr.number);
  if (latest?.status !== 'needs_resolution' || !latest.conflictPaths?.length || !current ||
      current.head !== pr.head || current.base !== pr.base ||
      !SHA.test(current.headSha || '') || !SHA.test(current.baseSha || '')) return null;
  return { number: pr.number, head: current.head, headSha: current.headSha,
    base: current.base, baseSha: current.baseSha };
}

async function runnerCapacityFailure(api, repository, sha, failedRuns) {
  if (!failedRuns?.length || failedRuns.some(run =>
    run.app?.slug !== 'github-actions' || !Number.isSafeInteger(run.check_suite?.id))) return null;
  const suites = new Set(failedRuns.map(run => run.check_suite.id));
  const root = 'repos/' + repository;
  const response = await api(root + '/actions/runs?head_sha=' + sha + '&event=pull_request&per_page=100');
  const runs = (response.workflow_runs || []).filter(run =>
    run.head_sha === sha && suites.has(run.check_suite_id) && run.status === 'completed' &&
    ['failure', 'cancelled', 'startup_failure'].includes(run.conclusion) &&
    Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt));
  if (runs.length !== suites.size) return null;

  for (const run of runs) {
    const { jobs, total_count: total } = await api(root + '/actions/runs/' + run.id +
      '/attempts/' + run.run_attempt + '/jobs?per_page=100');
    if (!Array.isArray(jobs) || total !== jobs.length) return null;
    const failures = jobs.filter(job => !['success', 'neutral', 'skipped'].includes(job.conclusion));
    // The repository's aggregate check mirrors the individual job results.
    const candidates = failures.filter(job => job.name !== 'Required CI checks');
    if (!candidates.length || candidates.some(job => !Number.isSafeInteger(job.id) ||
      !['cancelled', 'startup_failure'].includes(job.conclusion))) return null;
    const annotations = await Promise.all(candidates.map(job =>
      api(root + '/check-runs/' + job.id + '/annotations?per_page=100')));
    if (!annotations.every(items => Array.isArray(items) && items.some(item =>
      /the job was not acquired by runner of type hosted/i.test(item.message || '')))) return null;
  }
  return { runIds: runs.filter(run => run.run_attempt === 1).map(run => run.id) };
}

module.exports = { deferredCiRepairCandidate, deferredConflictRepairCandidate, runnerCapacityFailure };
