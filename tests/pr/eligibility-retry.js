'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../../assets/workbench/picker.js'), 'utf8');
const refresh = source.match(/    const refreshPullRequest = \(\) => \{[\s\S]*?\n    };/)[0];
const helpers = source.slice(source.indexOf('    const pullRequestIntentKey = '), source.indexOf('    const refreshPullRequest = '));
const click = source.match(/    const createPullRequest = async event => \{[\s\S]*?\n    };/)[0];
const flush = source.match(/    const flushQueuedPullRequest = async \(\) => \{[\s\S]*?\n    };/)[0];
const settingsAttachment = source.match(/function scmToolkitAttachCommitSettings\([\s\S]*?\n}\n\nasync function scmToolkitPullCleanRepository/)[0];
assert.match(settingsAttachment, /widget\.element\.append\(button\)/,
  'Magic Settings must remain reachable while VS Code has no action dropdown');
assert.match(settingsAttachment, /const destination = dropdown \|\| singleAction \|\| widget\.element/,
  'Magic Settings must return to its inline fallback when action rows are recycled');
assert.match(settingsAttachment, /const singleAction = action\?\.single \? action\.container : undefined/,
  'Magic Settings must attach to the native Sync action container when no Commit dropdown exists');
assert.match(settingsAttachment, /if \(candidates\.length === 1\) action = candidates\[0\]/,
  'Magic Settings must only use an unambiguous visible action when native SCM rows shift');
assert.match(settingsAttachment, /if \(singleAction\) destination\.classList\.add\('scm-toolkit-single-action-settings'\)/,
  'The native Sync container must receive the shared Magic Settings outline class');
const warningPreference = source.match(/function scmToolkitHighlightPrWarnings\([\s\S]*?\n}/)?.[0];
assert.ok(warningPreference, 'PR eligibility test must include the warning-preference helper');
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness(executeCommand, storage = new Map()) {
  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    configuration: { getValue() { return undefined; } },
    settings: { mcpPullRequest: true, remote: 'origin' },
    currentBranch: 'draft', currentDefaultBranch: 'main', currentBranchRevision: 'head1',
    currentBranchPublication: '2 outgoing',
    currentRepositoryUri: { toString: () => 'file:///workspace/repository' },
    pullRequestEligibilityKey: undefined, pullRequestEligibility: undefined,
    pullRequestEligibilityRetry: undefined, pullRequestEligibilityRequest: 0,
    recheckPullRequestEligibility: false,
    pending: false, deletingBranch: false, creatingPullRequest: false, creatingPonyBranch: false,
    activePullRequestIntentId: undefined, confirmingPullRequestOverride: false,
    queuedPullRequestRetry: undefined,
    pullRequestIntents: new Map(), pullRequestSnapshots: new Map(), capturingPullRequests: new Set(),
    doc: { defaultView: { localStorage: {
      getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    } } }, notifications: { error() {} },
    scmToolkitChatgptConversationSource: () => ({ kind: 'codex', uuid: 'captured-chat' }),
    pullRequestButton: { setAttribute() {}, classList: { toggle(name, enabled) { this[name] = enabled; } } },
    pullRequestCheck: { classList: { toggle(name, enabled) { this[name] = enabled; } } }, pullRequestTooltip: {},
    commands: { executeCommand },
    setTimeout(callback, delay) { assert([15000, 60000].includes(delay)); timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext(`${warningPreference}\n${helpers}\n${refresh}\n${click}\n${flush}
    const refreshBranchControls = () => { refreshPullRequest(); };
    this.refresh = refreshPullRequest; this.click = createPullRequest; this.flush = flushQueuedPullRequest;
    this.intent = readPullRequestIntent;`, context);
  return { context, timers };
}

async function run() {
  const launches = [];
  const event = { stopPropagation() {} };
  let eligible = false, failLaunch = false;
  const command = async (name, repository, options) => {
    if (name === 'sweetiebot.openPullRequestChat') {
      if (failLaunch) throw new Error('Git is busy');
      launches.push(options);
      return { launched: true };
    }
    return eligible ? { allowed: true } : { allowed: false, reason: 'no-commits' };
  };
  const storage = new Map();
  const busy = harness(command, storage);
  busy.context.pending = true;
  busy.context.refresh();
  assert.equal(busy.context.pullRequestButton.disabled, false, 'Checking must not disable New PR');
  await busy.context.click(event);
  await tick();
  assert.equal(busy.context.pullRequestButton.disabled, false, 'Queued action remains clickable');
  assert.match(busy.context.pullRequestTooltip.textContent, /Waiting for the current Git operation/);
  assert.ok(busy.context.intent(), 'Persist a request even without commits');
  assert.equal(busy.context.pullRequestCheck.classList['codicon-clock'], true, 'Use a neutral clock badge for the saved request');
  assert.equal(launches.length, 0);
  await busy.context.click(event);
  assert.equal(busy.context.intent(), undefined, 'Second click cancels');
  assert.equal(busy.context.pullRequestCheck.classList['codicon-clock'], false);
  await busy.context.click(event);
  await tick();
  assert.ok(busy.context.intent());
  busy.context.pending = false;
  busy.context.refresh();
  assert.match(busy.context.pullRequestTooltip.textContent, /Waiting for published commits/);
  const restored = harness(command, storage);
  restored.context.currentBranch = 'other';
  restored.context.refresh();
  await tick();
  assert.equal(restored.context.intent(), undefined, 'Do not retarget to another branch');
  restored.context.currentBranch = 'draft';
  restored.context.refresh();
  await tick();
  assert.ok(restored.context.intent(), 'Restore original branch request after reload');
  eligible = true;
  failLaunch = true;
  restored.context.currentBranchRevision = 'head2';
  restored.context.refresh();
  await tick();
  assert.ok(restored.context.intent(), 'Keep request after a transient launch failure');
  assert.equal(launches.length, 0);
  failLaunch = false;
  const retryLaunch = restored.timers.get(restored.context.queuedPullRequestRetry);
  assert.ok(retryLaunch);
  restored.timers.delete(restored.context.queuedPullRequestRetry);
  retryLaunch.callback();
  await tick();
  assert.equal(launches.length, 1);
  assert.equal(launches[0].branch, 'draft');
  assert.equal(launches[0].source.uuid, 'captured-chat');
  assert.equal(restored.context.intent(), undefined, 'Consume request only after dispatch');

  for (const reason of ['drafting', 'open-pr', 'same-starting-base']) {
    let confirmed = false, prompts = 0, dispatched = 0;
    const duplicate = harness(async (name, branch, options) => {
      if (name === 'sweetiebot.warnAboutDuplicatePullRequest') {
        prompts++;
        assert.equal(options.reason, reason);
        return confirmed;
      }
      if (name === 'sweetiebot.openPullRequestChat') {
        dispatched++;
        assert.equal(options.allowDuplicatePR, true);
        return { launched: true };
      }
      return { allowed: false, reason };
    });
    duplicate.context.refresh();
    await tick();
    await duplicate.context.click(event);
    assert.equal(prompts, 1);
    assert.equal(dispatched, 0, 'Cancel leaves the existing PR or draft alone');
    confirmed = true;
    await duplicate.context.click(event);
    await tick();
    assert.equal(prompts, 2, 'Explicit second click asks once again');
    assert.equal(dispatched, 1, 'Bypass dispatches the new attempt');
  }

  let completeFirst;
  let activeLaunches = 0;
  const active = harness(async (name, branch, options) => {
    if (name === 'sweetiebot.warnAboutDuplicatePullRequest') return true;
    if (name === 'sweetiebot.openPullRequestChat') {
      activeLaunches++;
      if (activeLaunches === 1) return new Promise(resolve => { completeFirst = resolve; });
      assert.equal(options.allowDuplicatePR, true);
      return { launched: true };
    }
    return { allowed: true };
  });
  active.context.refresh();
  await tick();
  await active.context.click(event);
  await tick();
  assert.equal(activeLaunches, 1);
  await active.context.click(event);
  assert.ok(active.context.intent().allowDuplicatePR);
  completeFirst({ launched: true });
  await tick();
  assert.equal(activeLaunches, 2, 'A confirmed request during launch dispatches when the first launch settles');

  let attempts = 0;
  const { context, timers } = harness(async () => {
    if (++attempts === 1) throw new Error('Kefania was not found');
    return { allowed: true, reason: 'new-starting-base' };
  });
  context.refresh();
  await tick();
  assert.equal(context.pullRequestButton.disabled, false, 'Access failures stay clickable for setup recovery');
  assert.equal(timers.size, 1);
  const retry = [...timers.values()][0].callback;
  timers.clear();
  retry();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(context.pullRequestButton.disabled, false, 'Repair enables New PR without a head change or window reload');
  context.refresh();
  assert.equal(attempts, 2, 'Successful evidence remains cached');

  const throttled = harness(async () => { throw new Error('GitHub App request failed (HTTP 422).'); });
  throttled.context.refresh();
  await tick();
  assert.equal([...throttled.timers.values()][0].delay, 60000,
    'Avoid high-frequency token issuance after GitHub rejects an App check');
  assert.equal(throttled.context.pullRequestButton.disabled, false, 'A manual retry remains possible');
  await throttled.context.click(event);
  await tick();
  assert.match(throttled.context.pullRequestTooltip.textContent, /GitHub App request failed \(HTTP 422\)/);

  const blocked = harness(async () => { throw new Error('Setup unavailable'); });
  blocked.context.refresh();
  await tick();
  blocked.context.currentBranch = 'main';
  blocked.context.refresh();
  assert.equal(blocked.timers.size, 0, 'Do not retry on the base branch');

  const pending = [];
  const switched = harness(() => new Promise(resolve => pending.push(resolve)));
  switched.context.refresh();
  switched.context.pullRequestEligibilityKey = undefined;
  switched.context.pullRequestEligibilityRequest += 1;
  switched.context.refresh();
  pending[1]({ allowed: true });
  await tick();
  pending[0]({ allowed: false, reason: 'no-commits' });
  await tick();
  assert.equal(switched.context.pullRequestButton.disabled, false, 'An older request cannot replace evidence after rebinding the same repository');
  const deferred = harness(async () => ({ allowed: true, reason: 'pending-commits' }));
  deferred.context.refresh();
  await tick();
  assert.equal(deferred.context.pullRequestButton.disabled, false,
    'Queued commit titles must not block opening a New PR window');
  const unqueued = harness(async () => ({ allowed: false, reason: 'no-commits' }));
  unqueued.context.refresh();
  await tick();
  assert.equal(unqueued.context.pullRequestButton.disabled, false,
    'An empty branch can accept a durable request');
  let published = false, publicationReads = 0;
  const publication = harness(async () => {
    publicationReads++;
    return published ? { allowed: true } : { allowed: false, reason: 'no-commits' };
  });
  publication.context.refresh();
  await tick();
  assert.equal(publication.context.pullRequestButton.disabled, false);
  published = true;
  publication.context.currentBranchPublication = '0 outgoing';
  publication.context.refresh();
  await tick();
  assert.equal(publicationReads, 2, 'A push rechecks the remote even when HEAD is unchanged');
  assert.equal(publication.context.pullRequestButton.disabled, false);
  let eligibility = { allowed: false, reason: 'drafting' };
  const draft = harness(async () => eligibility);
  draft.context.refresh();
  await tick();
  const button = draft.context.pullRequestButton;
  assert.equal(button.disabled, false, 'The warning must remain clickable while drafting');
  assert.equal(button.classList['scm-toolkit-pr-already-started'], true);
  eligibility = { allowed: false, reason: 'open-pr', pullRequest: { number: 7, isDraft: true } };
  const draftRetry = [...draft.timers.values()][0].callback;
  draft.timers.clear();
  draftRetry();
  await tick();
  assert.match(draft.context.pullRequestTooltip.textContent, /Draft PR #7/);
  assert.equal(button.classList['scm-toolkit-pr-already-started'], true);
  draft.context.currentBranch = 'main';
  draft.context.refresh();
  assert.equal(button.classList['scm-toolkit-pr-already-started'], false, 'The badge must follow the selected branch');
  console.log('PR eligibility recovery checks passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
