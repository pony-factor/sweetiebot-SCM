'use strict';
const assert = require('node:assert/strict');
const { deferredCiRepairCandidate, deferredConflictRepairCandidate, runnerCapacityFailure } = require('../../extension/merge/auto-ci-repair');
const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40);
const pr = { number: 12, head: 'feature', base: 'main' };
const candidate = { ...pr, headSha, baseSha };
const state = { repository: 'o/r', pullRequests: [candidate],
  history: [{ number: 12, status: 'checks_failed' }],
  deferred: [{ number: 12, reason: 'CI failed after bounded retry' }] };
assert.deepEqual(deferredCiRepairCandidate(state, pr), candidate);
assert.equal(deferredCiRepairCandidate({ ...state, deferred: [] }, pr), null);
assert.equal(deferredCiRepairCandidate({ ...state, rateLimit: {} }, pr), null);
assert.equal(deferredCiRepairCandidate({ ...state, history: [{ number: 12, status: 'waiting' }] }, pr), null);
assert.equal(deferredCiRepairCandidate({ ...state, history: [...state.history, { number: 12, status: 'synced' }] }, pr), null);
assert.equal(deferredCiRepairCandidate({ ...state, pullRequests: [{ ...candidate, baseSha: 'bad' }] }, pr), null);
assert.equal(deferredCiRepairCandidate({ ...state, pullRequests: [{ ...candidate, headSha: 'bad' }] }, pr), null);
assert.equal(deferredCiRepairCandidate({ ...state, deferred: [{ number: 12, kind: 'human_review' }] }, pr), null);
assert.equal(deferredCiRepairCandidate(state, { ...pr, number: 13 }), null);
assert.equal(deferredCiRepairCandidate(state, { ...pr, base: 'other' }), null);
const reviewDeferral = { ...state, history: [],
  deferred: [{ number: 12, kind: 'failed_checks', headSha }] };
assert.deepEqual(deferredCiRepairCandidate(reviewDeferral, pr), candidate);
assert.equal(deferredCiRepairCandidate({ ...reviewDeferral,
  pullRequests: [{ ...candidate, headSha: 'c'.repeat(40) }] }, pr), null);
assert.equal(deferredCiRepairCandidate({ ...reviewDeferral,
  deferred: [{ number: 12, kind: 'human_review', headSha }] }, pr), null);
console.log('Deferred CI auto-repair selection gates passed.');

const conflicts = { ...state, history: [{ number: 12, status: 'needs_resolution', conflictPaths: ['feature.js'] }] };
assert.deepEqual(deferredConflictRepairCandidate(conflicts, pr), candidate);
assert.equal(deferredConflictRepairCandidate({ ...conflicts, deferred: [] }, pr), null);
assert.equal(deferredConflictRepairCandidate({ ...conflicts, deferred: [{ number: 12, kind: 'human_review' }] }, pr), null);
assert.equal(deferredConflictRepairCandidate({ ...conflicts, history: [{ number: 12, status: 'needs_resolution' }] }, pr), null);
assert.equal(deferredConflictRepairCandidate({ ...conflicts, history: [...conflicts.history, { number: 12, status: 'synced' }] }, pr), null);
assert.equal(deferredConflictRepairCandidate({ ...conflicts, rateLimit: {} }, pr), null);
assert.equal(deferredConflictRepairCandidate({ ...conflicts, pullRequests: [{ ...candidate, baseSha: 'bad' }] }, pr), null);
assert.equal(deferredConflictRepairCandidate(state, pr), null);
console.log('Deferred conflict repair gates passed.');

(async () => {
  const checks = [{app:{slug:'github-actions'},check_suite:{id:10}}];
  let attempt = 1, conclusion = 'cancelled', annotation = 'The job was not acquired by Runner of type hosted even after multiple attempts';
  const api = async endpoint => {
    if (endpoint.includes('/actions/runs?')) {
      assert(endpoint.includes(headSha));
      return {workflow_runs:[{id:1,head_sha:headSha,check_suite_id:10,status:'completed',
        conclusion:'failure',run_attempt:attempt}]};
    }
    if (endpoint.includes('/jobs?')) return {total_count:2,jobs:[
      {id:2,name:'Required CI checks',conclusion:'failure'},{id:3,name:'macOS CI',conclusion}]};
    assert.match(endpoint,/check-runs\/3\/annotations/);
    return [{message:annotation}];
  };
  assert.deepEqual(await runnerCapacityFailure(api,'o/r',headSha,checks), {runIds:[1]});
  attempt = 2;
  assert.deepEqual(await runnerCapacityFailure(api,'o/r',headSha,checks), {runIds:[]});
  annotation = 'The job was manually cancelled';
  assert.equal(await runnerCapacityFailure(api,'o/r',headSha,checks), null);
  conclusion = 'failure';
  assert.equal(await runnerCapacityFailure(api,'o/r',headSha,checks), null);
})().catch(error => { console.error(error); process.exitCode = 1; });
