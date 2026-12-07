'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../../assets/workbench/picker.js'), 'utf8');
const refresh = source.match(/    const refreshPullRequest = \(\) => \{[\s\S]*?\n    };/)[0];
const click = source.match(/    const createPullRequest = async \(event, queued\) => \{[\s\S]*?\n    };/)[0];
const flush = source.match(/    const flushQueuedPullRequest = \(\) => \{[\s\S]*?\n    };/)[0];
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

function harness(executeCommand) {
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
    queuedPullRequest: undefined,
    doc: {}, notifications: { error(error) { throw error; } },
    scmToolkitChatgptConversationSource: () => ({ kind: 'codex', uuid: 'captured-chat' }),
    pullRequestButton: { setAttribute() {}, classList: { toggle(name, enabled) { this[name] = enabled; } } }, pullRequestTooltip: {},
    commands: { executeCommand },
    setTimeout(callback, delay) { assert([15000, 60000].includes(delay)); timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext(`${warningPreference}\n${refresh}\n${click}\n${flush}
    const refreshBranchControls = () => { refreshPullRequest(); flushQueuedPullRequest(); };
    const refreshPullRequestOnFocus = () => {};
    this.refresh = refreshPullRequest; this.click = createPullRequest; this.flush = flushQueuedPullRequest;`, context);
  return { context, timers };
}

async function run() {
  const launches = [];
  const checking = harness((command, repository, options) => {
    if (command === 'sweetiebot.openPullRequestChat') {
      launches.push(options);
      return Promise.resolve({ launched: true });
    }
    return new Promise(() => {});
  });
  const event = { stopPropagation() {} };
  checking.context.refresh();
  assert.equal(checking.context.pullRequestButton.disabled, false,
    'An outstanding eligibility request must not disable New PR');
  await checking.context.click(event);
  assert.equal(launches.length, 1, 'Click-time verification may start before the advisory check finishes');
  assert.equal(launches[0].branch, 'draft');

  const busy = harness((command, repository, options) => {
    if (command === 'sweetiebot.openPullRequestChat') {
      launches.push(options);
      return Promise.resolve({ launched: true });
    }
    return new Promise(() => {});
  });
  busy.context.pending = true;
  busy.context.refresh();
  assert.equal(busy.context.pullRequestButton.disabled, false, 'New PR remains reachable during Git work');
  await busy.context.click(event);
  await busy.context.click(event);
  assert.equal(launches.length, 1, 'Do not launch while a local Git operation is active');
  assert.equal(busy.context.pullRequestButton.disabled, true, 'Only one queued request is accepted');
  busy.context.pending = false;
  busy.context.flush();
  await tick();
  assert.equal(launches.length, 2);
  assert.equal(launches[1].source.uuid, 'captured-chat');
  assert.equal(busy.context.queuedPullRequest, undefined);

  const switchedWhileBusy = harness(() => new Promise(() => {}));
  switchedWhileBusy.context.pending = true;
  switchedWhileBusy.context.refresh();
  await switchedWhileBusy.context.click(event);
  switchedWhileBusy.context.currentBranch = 'other';
  switchedWhileBusy.context.pending = false;
  switchedWhileBusy.context.flush();
  assert.equal(switchedWhileBusy.context.queuedPullRequest, undefined);
  assert.equal(switchedWhileBusy.context.creatingPullRequest, false,
    'A queued request must never follow a checkout onto a different branch');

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
  assert.equal(unqueued.context.pullRequestButton.disabled, true,
    'Without a pending commit, the existing no-commits guard remains');
  let published = false, publicationReads = 0;
  const publication = harness(async () => {
    publicationReads++;
    return published ? { allowed: true } : { allowed: false, reason: 'no-commits' };
  });
  publication.context.refresh();
  await tick();
  assert.equal(publication.context.pullRequestButton.disabled, true);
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
