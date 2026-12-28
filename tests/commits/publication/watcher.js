'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { registerAutoPublish } = require('../../../extension/branches/auto-publish');
const tick = () => new Promise(resolve => setTimeout(resolve,650));
(async () => {
  const trial = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-publish-trial-'));
  const trialRoot = path.join(trial, 'repository');
  await fs.mkdir(trialRoot);
  const git = (...args) => execFileSync('git', ['-C', trialRoot, ...args], {
    encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  }).trim();
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Trial fixture');
  git('init', '-b', 'trial-12345678');
  commit();
  const baseline = git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(trial, '.sweetiebot-experiment.json'), JSON.stringify({ head: baseline }));
  const {resolveDefaultBranch} = require('../../../extension/branches/actions');
  const module = require('../../../extension/branches/actions');
  module.resolveDefaultBranch = async () => 'main';
  let change, open, enabled=true, pushAfterCommit=false, reviewStatus = {};
  const calls=[];
  const repository={rootUri:{fsPath:'/repo'},state:{HEAD:{name:'manual',commit:'a'.repeat(40)},remotes:[{name:'origin'}],onDidChange(fn){change=fn;return{dispose(){}};}}};
  const api={repositories:[repository],onDidOpenRepository(fn){open=fn;return{dispose(){}};},onDidCloseRepository(){return{dispose(){}};}};
  const context={subscriptions:[]};
  const vscode={extensions:{getExtension(){return{activate:async()=>({getAPI:()=>api})};}},
    workspace:{getConfiguration:()=>({get:(key,fallback)=>key==='autoPublishNewBranches'?enabled:key==='repositoryPushPreferences'?{[repository.rootUri.fsPath]:pushAfterCommit}:fallback}),onDidChangeConfiguration(){return{dispose(){}};}},
    commands:{executeCommand:async(...args)=>{calls.push(args);repository.state.HEAD.upstream={remote:'origin',name:repository.state.HEAD.name};repository.state.HEAD.ahead=0;return true;}},
    window:{showWarningMessage:assert.fail}};
  try {
    await registerAutoPublish(vscode, context, async () => reviewStatus); await tick();
    assert.equal(calls.length,1,'A branch in a new workspace publishes without a prior branch event');
    assert.equal(calls[0][2].silentMerged, true,
      'Background publishing must not display the merged-PR recovery dialog');
    assert.equal(calls[0][2].automatic, true);
    change(); await tick(); assert.equal(calls.length,1,'Tracking branches are not republished');
    repository.state.HEAD={name:'pr/bobmahalo/12',commit:'a'.repeat(40)};
    change();await tick();assert.equal(calls.length,1,'Checking out a contributor fork PR does not publish a remote branch');
    repository.state.HEAD={name:'pr/other-contributor/13',commit:'a'.repeat(40)};
    change();await tick();assert.equal(calls.length,1,'Other fork PR review branches also stay local');
    repository.state.HEAD={name:'manual-two',commit:'a'.repeat(40),upstream:{remote:'origin',name:'main'}};
    change(); await tick(); assert.equal(calls.length,2,'Inherited tracking does not suppress a new branch');
    repository.state.HEAD={name:'main',commit:'a'.repeat(40)};change();await tick();assert.equal(calls.length,2);
    module.resolveDefaultBranch=async()=>assert.fail('Empty/local-only repositories must not resolve a remote default branch');
    repository.state.HEAD={name:'title-startup'};change();await tick();
    assert.equal(calls.length,2,'Unborn branches are not published');
    repository.state.HEAD={name:'local-only',commit:'a'.repeat(40)};repository.state.remotes=[];change();await tick();
    assert.equal(calls.length,2,'Repositories without the publish remote are skipped');
    module.resolveDefaultBranch=async ()=>'main';repository.state.remotes=[{name:'origin'}];
    change();await tick();assert.equal(calls.length,3,'Adding the publish remote enables publishing');
    repository.rootUri = { fsPath: trialRoot };
    repository.state.HEAD = { name: 'trial-12345678', commit: 'a'.repeat(40) };
    change();await tick();assert.equal(calls.length,3,'A trial stays local at its initial commit');
    repository.state.HEAD = { name: 'renamed-experiment', commit: 'a'.repeat(40) };
    change();await tick();assert.equal(calls.length,3,'Renaming a trial branch does not enable automatic publishing');
    await fs.writeFile(path.join(trialRoot, 'draft.txt'), 'Uncommitted trial edit');
    change();await tick();assert.equal(calls.length,3,'Editing trial files does not publish');
    commit();
    repository.state.HEAD.commit = git('rev-parse', 'HEAD');
    enabled = false;
    change();await tick();assert.equal(calls.length,3,'A new commit still respects disabled automatic publishing');
    enabled = true;
    change();await tick();assert.equal(calls.length,4,'The first new trial commit enables publishing without changing branches');
    change();await tick();assert.equal(calls.length,4,'The published trial is not published again');
    await fs.unlink(path.join(trial, '.sweetiebot-experiment.json'));
    repository.state.HEAD = { name: 'trial-87654321', commit: 'a'.repeat(40) };
    change();await tick();assert.equal(calls.length,5,'A normal workspace is not excluded merely by its branch name');
    enabled=false;repository.state.HEAD={name:'local',commit:'a'.repeat(40)};change();await tick();assert.equal(calls.length,5);
    pushAfterCommit=true;
    repository.rootUri={fsPath:'/repo'};
    repository.state.HEAD={name:'tracked-topic',commit:'b'.repeat(40),ahead:2,behind:0,upstream:{remote:'origin',name:'tracked-topic'}};
    change();await tick();assert.equal(calls.length,6,'The checked push preference sends finalized commits on an existing branch');
    assert.equal(calls.at(-1)[0],'sweetiebot.pushCommittedBranch');
    assert.equal(calls.at(-1)[2].expectedHead,'b'.repeat(40));
    change();await tick();assert.equal(calls.length,6,'A completed push is not repeated');
    repository.state.HEAD={name:'diverged-topic',commit:'b'.repeat(40),ahead:1,behind:1,upstream:{remote:'origin',name:'diverged-topic'}};
    change();await tick();assert.equal(calls.length,6,'Automatic sending does not merge diverged branches');
    pushAfterCommit=false;
    repository.state.HEAD={name:'push-disabled',commit:'b'.repeat(40),ahead:1,behind:0,upstream:{remote:'origin',name:'push-disabled'}};
    change();await tick();assert.equal(calls.length,6,'Unchecking push keeps existing-branch commits local');
    const execute = vscode.commands.executeCommand;
    const originalNow = Date.now;
    const originalSetTimeout = global.setTimeout;
    let retry, offline = true, advance = 0;
    const fallback = new Error('Failed to verify the branch', {
      cause: Object.assign(new Error('Git failed'), { stderr: 'fatal: Could not resolve host: github.com' })
    });
    try {
      Date.now = () => originalNow() + advance;
      global.setTimeout = (task, delay, ...args) => {
        if (delay >= 29000) {
          retry = { task, delay };
          return originalSetTimeout(() => {}, delay);
        }
        return originalSetTimeout(task, delay, ...args);
      };
      vscode.commands.executeCommand = async (...args) => {
        if (!offline) return execute(...args);
        calls.push(args);
        throw fallback;
      };
      enabled = true;
      repository.state.HEAD = { name: 'offline-topic', commit: 'c'.repeat(40) };
      change();
      await tick();
      assert.equal(calls.length, 7, 'One publication attempt can discover the outage');
      assert.equal(retry.delay, 30000, 'An offline publication schedules a quiet retry');
      change();
      await tick();
      assert.equal(calls.length, 7, 'Repository events respect the network backoff');
      offline = false;
      advance = 31000;
      retry.task();
      await tick();
      assert.equal(calls.length, 8, 'The scheduled retry resumes publication without a new Git event');

      const digest = value => createHash('sha256').update(value).digest('hex');
      const review = {
        sensitivePushReview: '4'.repeat(64),
        sensitivePushReviewAttempt: '5'.repeat(32),
        sensitivePushReviewRemote: digest('origin'),
        sensitivePushReviewRefs: [digest('refs/heads/review-topic')]
      };
      reviewStatus = review;
      pushAfterCommit = true;
      repository.state.HEAD = { name: 'review-topic', commit: 'd'.repeat(40), ahead: 1, behind: 0,
        upstream: { remote: 'origin', name: 'review-topic' } };
      change();
      await tick();
      change();
      await tick();
      assert.equal(calls.length, 8, 'Repository refreshes must not supersede a matching blocked publication review');

      reviewStatus = { ...review, sensitivePushReviewRefs: [digest('refs/heads/other-topic')] };
      change();
      await tick();
      assert.equal(calls.length, 9, 'A review for another destination ref does not pause automatic publishing');
    } finally {
      Date.now = originalNow;
      global.setTimeout = originalSetTimeout;
      vscode.commands.executeCommand = execute;
    }
    console.log('Repository automatic publishing watcher checks passed.');
  } finally {context.subscriptions.forEach(item=>item.dispose()); module.resolveDefaultBranch=resolveDefaultBranch;await fs.rm(trial,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
