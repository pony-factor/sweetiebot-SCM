'use strict';

async function localPrompt(address) {
  const callback = new URLSearchParams(new URL(address).hash.slice(1)).get('return_to');
  return new Promise((resolve, reject) => {
    require('node:http').get(callback + '/prompt', response => {
      let body = ''; response.on('data', chunk => {body += chunk;});
      response.on('end', () => {try {resolve(JSON.parse(body).prompt);} catch(error){reject(error);}});
    }).on('error', reject);
  });
}


const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { launchPRSession, launchMergeSession, resumePRSession, sessionDirectory, closePRSession,
  publishOptionalMergeSummaries, launchBlockerCodexSession, hasActivePRDraft, trackPRDraft,
  launchSyncPullRequestRepair, pullRequestRepository } = require('../../extension/github/pr-session');
const { createWindowOwner } = require('../../extension/branches/workspace/ownership');
const { openCodexBranch, launchBlockerAction, blockerOptions, manualBlockerActions } = require('../../extension/merge/blocker-actions');

(async () => {
  // Disabled or irrelevant optional summaries must not even load their module.
  const summaryPayload = { selection: { repository: 'pony-factor/example' },
    input: { results: [{ number: 12, explanation: 'Integrated the change.' }] },
    result: { results: [{ number: 12, status: 'merged', merged: true, sha: 'a'.repeat(40) }] },
    token: 'token' };
  const unavailable = () => { throw Error('The publisher should not be loaded'); };
  assert.deepEqual(await publishOptionalMergeSummaries({ ...summaryPayload, enabled: false }, unavailable), []);
  assert.deepEqual(await publishOptionalMergeSummaries({
    ...summaryPayload, enabled: true, result: { results: [{ number: 12, status: 'synced', merged: false }] }
  }, unavailable), []);
  const staleErrors = await publishOptionalMergeSummaries({ ...summaryPayload, enabled: true }, () => undefined);
  assert.equal(staleErrors[0].number, 12);
  assert.match(staleErrors[0].error, /out of date/);
  const loadErrors = await publishOptionalMergeSummaries({ ...summaryPayload, enabled: true }, () => {
    throw Error('Cannot find module');
  });
  assert.match(loadErrors[0].error, /Cannot find module/);
  const rejected = await publishOptionalMergeSummaries({ ...summaryPayload, enabled: true },
    async () => { throw Error('GitHub unavailable'); });
  assert.match(rejected[0].error, /out of date/); // An asynchronous loader is not a synchronous publisher.
  const publisherErrors = await publishOptionalMergeSummaries({ ...summaryPayload, enabled: true },
    () => async () => { throw Error('GitHub unavailable'); });
  assert.match(publisherErrors[0].error, /GitHub unavailable/);
  const published = await publishOptionalMergeSummaries({ ...summaryPayload, enabled: true },
    () => async args => {
      assert.deepEqual(args, { ...summaryPayload, enabled: true, postStatusUpdates: false });
      return [];
    });
  assert.deepEqual(published, []);

  const storage = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-pr-session-')));
  const originalHome = os.homedir;
  const originalLocal = process.env.LOCALAPPDATA;
  if (process.platform === 'win32') process.env.LOCALAPPDATA = path.join(storage, 'Local Data');
  os.homedir = () => storage;
  try {
    const calls = [];
    const file = fsPath => ({ scheme: 'file', fsPath });
    const root = file(path.join(storage, 'repository'));
    await fs.mkdir(root.fsPath);
    execFileSync('git', ['init', '--quiet', '-b', 'main', root.fsPath]);
    execFileSync('git', ['-C', root.fsPath, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
    const draftRepository = 'https://github.com/owner/repo';
    const marker = await trackPRDraft(root.fsPath, draftRepository, { branch: 'draft' });
    assert.equal(await hasActivePRDraft(root.fsPath, draftRepository, 'draft'), true);
    assert.equal(await hasActivePRDraft(root.fsPath, draftRepository, 'draft', marker.id), false);
    assert.equal(await hasActivePRDraft(root.fsPath, draftRepository, 'other'), false);
    marker.handoff();
    const resumedMarker = await trackPRDraft(root.fsPath, draftRepository, { branch: 'draft', draftMarker: marker.id });
    await resumedMarker.dispose();
    assert.equal(await hasActivePRDraft(root.fsPath, draftRepository, 'draft'), false);
    const sessions = path.join(root.fsPath, '.git', 'sweetiebot-pr-sessions');
    const context = { globalStorageUri: file(storage), subscriptions: [] };
    const source = {
      Uri: { file },
      workspace: { getConfiguration: () => ({ get: (key, fallback) =>
        key === 'autoPublishPullRequests' ? false : fallback }) },
      commands: { async executeCommand(...args) { calls.push(args); } },
    };
    const options = { branch: 'draft', base: 'main', remote: 'origin',
      source: { kind: 'codex', id: 'original-conversation' }, conversationContext: 'Original intent' };
    const topic = { ...source, workspace: { ...source.workspace, workspaceFolders: [{ uri: root }] } };
    execFileSync('git', ['-C', root.fsPath, 'symbolic-ref', 'HEAD', 'refs/heads/draft']);
    const owner = createWindowOwner();
    await owner.activate([root.fsPath]);
    try {
      assert.equal(await launchPRSession(topic, context, root, options), true, 'An owned topic still opens a dedicated PR window');
    } finally {
      execFileSync('git', ['-C', root.fsPath, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
      await owner.release();
    }
    const [command, workspaceUri, openOptions] = calls[0];
    assert.equal(command, 'vscode.openFolder');
    assert.deepEqual(openOptions, { forceNewWindow: true });
    const saved = JSON.parse(await fs.readFile(workspaceUri.fsPath, 'utf8'));
    assert.equal(path.basename(workspaceUri.fsPath), 'Draft PR [repository].code-workspace');
    assert.equal(saved.settings['window.title'], 'Draft PR [repository]');
    assert.deepEqual(saved.folders, [], 'The draft window does not claim the editable topic');
    assert.equal(saved.settings['sweetiebot.autoPublishPullRequests'], false);
    assert.equal(saved.settings['sweetiebot.automaticBranchCleanup'], false);
    assert.equal(saved.settings['sweetiebot.startCompactPRSession'], true, 'PR drafting starts compact');
    assert.equal(saved.settings['sweetiebot.startExpandedMergeSession'], false, 'PR drafting does not auto-expand');
    assert.equal(saved.settings['workbench.browser.dataStorage'], 'workspace');
    const browserStorage = process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA, 'Sweetiebot', 'browserStorage')
      : path.join(storage, 'Library/Application Support/Sweetiebot/browserStorage');
    assert((await fs.stat(browserStorage)).isDirectory());
    if (process.platform !== 'win32') assert.equal((await fs.stat(browserStorage)).mode & 0o777, 0o700);
    assert.equal(await sessionDirectory(source, context), undefined);
    assert.equal(path.dirname(path.dirname(workspaceUri.fsPath)), sessions, 'Saved workspace inherits repository trust');
    assert.equal(execFileSync('git', ['-C', root.fsPath, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'Session files never appear in the working tree');

    // The originating window and command object no longer exist. A fresh
    // extension host resumes entirely from its own workspace and saved request.
    const resumed = [];
    const target = { Uri: { file, from: uri => uri }, workspace: { workspaceFile: workspaceUri, workspaceFolders: [] },
      commands: { async executeCommand(...args) { resumed.push(args); } } };
    assert.deepEqual(await pullRequestRepository(target, context, root, 'origin'), {
      root, remoteUrl: 'https://github.com/owner/repo.git'
    }, 'Resolve the bound repository without opening it through native SCM');
    await assert.rejects(pullRequestRepository(target, context, file(storage), 'origin'), /different checkout/);
    await resumePRSession(target, context);
    const layoutCommands = ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel'];
    assert.deepEqual(resumed, [...layoutCommands.map(command => [command]), ['sweetiebot.openPullRequestChat', root, options]]);
    assert.equal(await launchPRSession(target, context, root, options), false, 'Never recursively open another session');
    await resumePRSession(target, context);
    assert.equal(resumed.length, 4, 'Restoring a workspace must not repeat a PR request');
    const closeCommands = [];
    assert.equal(await closePRSession({ ...target, commands: { async executeCommand(command) { closeCommands.push(command); } } }, context), true);
    assert.deepEqual(closeCommands, ['workbench.action.switchToMainWindow', 'workbench.action.closeWindow'], 'Close the session workspace, including its auxiliary windows');
    assert.equal(await closePRSession(source, context), false, 'Never close the originating repository workspace');

    const foreign = { ...target, workspace: { workspaceFile: file('/elsewhere/session-x/Pull Request.code-workspace') } };
    assert.equal(await sessionDirectory(foreign, context), undefined);
    await resumePRSession(foreign, context);
    assert.equal(resumed.length, 4);

    await fs.writeFile(path.join(path.dirname(workspaceUri.fsPath), 'request.json'), JSON.stringify({ root: root.fsPath, options }));
    const fallbackCalls = [];
    const unavailable = { ...target, commands: { async executeCommand(...args) {
      fallbackCalls.push(args);
      if (args[0] === 'sweetiebot.openPullRequestChat') {
        const error = new Error('Browser unavailable');
        error.browserUnavailable = true;
        throw error;
      }
    } } };
    await resumePRSession(unavailable, context);
    assert.deepEqual(fallbackCalls.map(call => call[0]), [...layoutCommands, 'sweetiebot.openPullRequestChat', 'sweetiebot.createLocalPullRequest']);

    const failed = { ...source, commands: { async executeCommand() { throw new Error('Open failed'); } } };
    const before = await fs.readdir(sessions);
    await assert.rejects(launchPRSession(failed, context, root, options), /Open failed/);
    assert.deepEqual(await fs.readdir(sessions), before, 'Remove only the failed launch');
    const mergeUrl = 'https://chatgpt.com/#sweetiebot_merge=1&q=Selected%20PRs';
    await launchMergeSession(source, context, root, mergeUrl);
    const mergeWorkspace = calls.at(-1)[1];
    assert.deepEqual(calls.at(-1)[2], { forceNewWindow: true });
    assert.equal(path.basename(mergeWorkspace.fsPath), 'Bulk Merge [repository].code-workspace');
    const initialMergeSettings = JSON.parse(await fs.readFile(mergeWorkspace.fsPath, 'utf8')).settings;
    assert.equal(initialMergeSettings['sweetiebot.startCompactPRSession'], false);
    assert.equal(initialMergeSettings['sweetiebot.startExpandedMergeSession'], true,
      'Even bulk merges without a saved selection start expanded');
    const mergeCalls = [];
    const mergeHost = { ...target, workspace: { workspaceFile: mergeWorkspace, workspaceFolders: [{ uri: root }] },
      window: {}, commands: { async executeCommand(...args) { mergeCalls.push(args); } } };
    await resumePRSession(mergeHost, context);
    const openedMerge = new URL(mergeCalls.at(-1)[1].url);
    assert(openedMerge.searchParams.get('sweetiebot_launch'));
    openedMerge.searchParams.delete('sweetiebot_launch');
    assert.equal(openedMerge.href, mergeUrl);
    mergeCalls.at(-1)[1].url = openedMerge.href;
    assert.deepEqual(mergeCalls, [...layoutCommands.map(command => [command]),
      ['workbench.action.browser.open', { url: mergeUrl, openToSide: false }]]);
    await resumePRSession(mergeHost, context);
    assert.equal(mergeCalls.length, 4, 'Reloading never resubmits a bulk merge');
    await launchMergeSession(source, context, root, mergeUrl);
    assert.notEqual(calls.at(-1)[1].fsPath, mergeWorkspace.fsPath, 'Each merge request owns an independent workspace');
    const syncPR = { number: 290, title: 'Branch repair fixture', head: 'topic', base: 'main',
      headSha: 'b'.repeat(40), url: 'https://github.com/pony-factor/example/pull/290' };
    const syncRepository = 'pony-factor/example';
    const syncCalls = [];
    const syncContext = { ...context, subscriptions: [] };
    const project = 'https://chatgpt.com/g/g-p-fixture/project';
    const syncHost = { ...source, ViewColumn: { One: 1, Two: 2 }, ProgressLocation: { Notification: 15 },
      window: {
        tabGroups: { all: [] },
        withProgress: (_options, task) => task({ report() {} }),
        async showTextDocument() { assert.fail('Sync must not open a second review'); },
        async showInformationMessage() { assert.fail('Sync must not ask for another approval'); }
      },
      workspace: { getConfiguration: () => ({ get: (key, fallback) =>
        key === 'chatgptProjectUrl' ? project : fallback }) },
      authentication: { async getSession() { return { accessToken: 'fixture', scopes: ['repo'] }; } },
      commands: { async executeCommand(...args) { syncCalls.push(args); } }
    };
    const fetchBeforeSync = globalThis.fetch;
    const resolution = require('../../extension/merge/resolution');
    const invokeBeforeSync = resolution.invokeResolutionCLI;
    let executionCount = 0;
    resolution.invokeResolutionCLI = async (input, snapshot) => {
      executionCount++;
      assert.equal(snapshot.repository, syncRepository);
      assert.equal(input.results[0].decisions[0].path, 'fixture.js');
      return { repository: syncRepository, results: [{ number: syncPR.number, status: 'synced',
        unchanged: true, sha: syncPR.headSha, previousHeadSha: syncPR.headSha }] };
    };
    globalThis.fetch = async address => {
      const endpoint = new URL(address).pathname;
      const base = { ref: syncPR.base, commit: { sha: 'a'.repeat(40) } };
      const head = { ref: syncPR.head, sha: syncPR.headSha, repo: { full_name: syncRepository } };
      if (endpoint.endsWith('/branches/main')) return { ok: true, json: async () => base };
      assert.equal(endpoint, '/repos/' + syncRepository + '/pulls/290');
      return { ok: true, json: async () => ({ ...syncPR, state: 'open', mergeable: false, head, base }) };
    };
    try {
      const beforeSync = await fs.readdir(sessions);
      assert.equal(await launchSyncPullRequestRepair(syncHost, syncContext, root,
        { repository: syncRepository, pullRequests: [syncPR] }, { publishingRemote: 'origin' }), true);
      assert.deepEqual(await fs.readdir(sessions), beforeSync, 'Sync repair creates no workspace');
      assert.deepEqual(syncCalls.slice(0, 2), [
        ['vscode.setEditorLayout', { orientation: 0, groups: [{ size: 800 }, { size: 200 }] }],
        ['workbench.action.focusLastEditorGroup']
      ]);
      const [open, { url: syncUrl, openToSide }] = syncCalls[2];
      assert.equal(open, 'workbench.action.browser.open');
      assert.equal(openToSide, false);
      const destination = new URL(syncUrl);
      assert.equal(destination.origin + destination.pathname, project);
      const syncPrompt = await localPrompt(syncUrl);
      assert(syncPrompt.includes(syncPR.url));
      assert.match(syncPrompt, /supporting source or test files/);
      assert.match(syncPrompt, /one commit per related repair category/);
      const callback = new URLSearchParams(destination.hash.slice(1)).get('return_to');
      const submit = (item, targetCallback = callback) => fetchBeforeSync(targetCallback, { method: 'POST', headers: {
        Origin: new URL(targetCallback).origin, 'Content-Type': 'application/json'
      }, body: JSON.stringify({ version: 1, repository: syncRepository, results: [{ number: syncPR.number,
        headSha: syncPR.headSha, baseSha: 'a'.repeat(40), patch: null,
        explanation: 'Retain the incoming change.', ...item }] }) });
      const rejected = await submit({ operation: 'merge' });
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).error, /merging is not authorized/);
      const proposal = { operation: 'sync', decisions: [{ path: 'fixture.js', keepBase: true,
        title: '🛠️ Retain the incoming implementation', description: 'The incoming change handles this case.' }] };
      const first = await submit(proposal);
      assert.equal(first.status, 200);
      const firstResult = await first.json();
      assert.equal(executionCount, 0, 'First proposal must not execute Git');
      assert(firstResult.continueUrl);
      const secondPrompt = await localPrompt(firstResult.continueUrl);
      assert.match(secondPrompt, /INDEPENDENT SECOND PASS/);
      const review = JSON.parse(secondPrompt.slice(secondPrompt.lastIndexOf('\n\n') + 2));
      const secondCallback = new URLSearchParams(new URL(firstResult.continueUrl).hash.slice(1)).get('return_to');
      const applied = await submit({ ...proposal, reviewOf: review.reviewOf,
        reviewedChangeIds: review.reviewedChangeIds }, secondCallback);
      assert.equal(applied.status, 200);
      assert.equal((await applied.json()).results[0].status, 'synced');
      assert.equal(executionCount, 1);
    } finally {
      resolution.invokeResolutionCLI = invokeBeforeSync;
      globalThis.fetch = fetchBeforeSync;
      for (const disposable of syncContext.subscriptions) disposable.dispose();
    }

    // A selected batch persists only its public PR snapshot in the dedicated
    // workspace and restores a live dashboard without resubmitting ChatGPT.
    const selection = { repository: 'pony-factor/example', pullRequests: [{
      number: 12, title: 'Fix a conflict',
      url: 'https://github.com/pony-factor/example/pull/12',
      head: 'my-feature', base: 'main', headSha: 'a'.repeat(40)
    }] };
    await launchMergeSession(source, context, root, mergeUrl, selection);
    const dashboardWorkspace = calls.at(-1)[1];
    const dashboardDirectory = path.dirname(dashboardWorkspace.fsPath);
    assert.deepEqual(JSON.parse(await fs.readFile(
      path.join(dashboardDirectory, 'merge-selection.json'), 'utf8')), selection);
    const mergeSettings = JSON.parse(await fs.readFile(dashboardWorkspace.fsPath, 'utf8'));
    assert.equal(mergeSettings.settings['sweetiebot.startCompactPRSession'], false);
    assert.equal(mergeSettings.settings['sweetiebot.startExpandedMergeSession'], true,
      'Lindsey merge dashboards start at 75% of the display');
    let launches = 0;
    const dashboardModulePath = require.resolve('../../extension/merge/dashboard');
    const dashboardExports = require('../../extension/merge/dashboard');
    const previousDashboard = require.cache[dashboardModulePath];
    require.cache[dashboardModulePath] = {
      id: dashboardModulePath, filename: dashboardModulePath, loaded: true,
      exports: { ...dashboardExports, startMergeDashboard(host, snapshot, token) {
        assert.equal(host, instrumented);
        assert.deepEqual(snapshot, selection);
        assert.equal(token, 'merge-session-token');
        launches++;
        return { recordBatchState(state) { assert.equal(state.repository, selection.repository); } };
      } }
    };
    const dashboardCalls = [];
    const startupProgress = [];
    let startupVisible = false;
    context.subscriptions = [];
    const instrumented = { ...target,
      ProgressLocation: { Notification: 15 },
      window: { async withProgress(options, task) {
        assert.equal(options.location, 15);
        assert(options.title === 'Preparing Lindsey merge queue' || options.title.startsWith('Preparing Lindsey PR fix '));
        assert.equal(options.cancellable, false);
        startupVisible = true;
        try { return await task({ report(update) { startupProgress.push(update.message); } }); }
        finally { startupVisible = false; }
      } },
      workspace: { workspaceFile: dashboardWorkspace, workspaceFolders: [{ uri: root }],
        getConfiguration:()=>({get:(_key,fallback)=>fallback}),onDidChangeConfiguration:()=>({dispose(){}}) },
      authentication: { async getSession(provider, scopes, options) {
        assert.equal(provider, 'github');
        if (options.silent) return undefined;
        assert.deepEqual(scopes, ['repo']);
        assert.equal(options.createIfNone, true);
        return { accessToken: 'merge-session-token' };
      } },
      commands: { async executeCommand(...args) { dashboardCalls.push(args); } }
    };
    const priorFetch = globalThis.fetch;
    const fixtureFetch = async address => {
      assert(startupVisible, 'Show startup feedback before waiting for GitHub snapshot verification');
      const endpoint = new URL(address).pathname;
      const pr = selection.pullRequests[0];
      const result = endpoint.endsWith('/branches/main') ? { commit: { sha: 'b'.repeat(40) } } : {
        number: pr.number, state: 'open', draft: false, title: pr.title, mergeable: true,
        head: { ref: pr.head, sha: pr.headSha, repo: { full_name: selection.repository } }, base: { ref: pr.base }
      };
      return { ok: true, json: async () => result };
    };
    globalThis.fetch = fixtureFetch;
    try {
      await resumePRSession(instrumented, context);
      assert.equal(startupVisible, false, 'Finish startup feedback once the handoff is ready');
      assert.deepEqual(startupProgress, ['Verifying PR #12 (1/1)']);
      const launchPayload = new URLSearchParams(new URL(dashboardCalls[3][1].url).hash.slice(1));
      assert(launchPayload.get('return_to').includes('/lindsey-merge/'));
      assert.match(launchPayload.get('return_to'), /^http:\/\/127\.0\.0\.1:\d+\/lindsey-merge\/[\da-f-]{36}$/);
      assert.equal(launchPayload.has('q'), false);
      const transportedPrompt = await localPrompt(dashboardCalls[3][1].url);
      assert(transportedPrompt.includes('LOCAL LINDSEY CLI HANDOFF'));
      assert(transportedPrompt.includes('COMPLETE git unified diff'));
      assert.deepEqual(dashboardCalls.map((call, index) => index === 3 ? [call[0]] : call), [
        ...layoutCommands.map(command => [command]),
        ['workbench.action.browser.open'],
        ['vscode.setEditorLayout', { orientation: 0, groups: [{}] }]
      ]);
      assert.equal(launches, 1);
      await resumePRSession(instrumented, context);
      assert.equal(launches, 1, 'Reload/restore must not duplicate a running dashboard');
      assert.equal(dashboardCalls.length, 5, 'Reload must not resubmit ChatGPT');
    } finally {
      globalThis.fetch = priorFetch;
      for (const disposable of context.subscriptions) disposable.dispose();
      if (previousDashboard) require.cache[dashboardModulePath] = previousDashboard;
      else delete require.cache[dashboardModulePath];
    }
    const pr = { ...selection.pullRequests[0], state: 'blocked', headSha: selection.pullRequests[0].headSha };
    const option = blockerOptions({ ...pr, review: { options: [{id:'report-retain-api',suggested:true,label:'Retain the public API',description:'Keep callers compatible.',prompt:'Preserve what is already on the current main branch and adapt the new feature internally.'},{id:'report-replace-api',suggested:true,label:'Adopt the new interface',prompt:'Update callers to the new interface.'}] } })[0];
    const runners=require('../../extension/merge/runner-layout');
    const previousRunner=runners.openRepairRunner;
    let embeddedUrl;
    runners.openRepairRunner=async(host,url,selected)=>{
      assert.equal(host,source);assert.equal(selected.number,12);embeddedUrl=url;return true;
    };
    try {await launchBlockerAction(source,context,root,selection.repository,pr,option,'web');}
    finally {runners.openRepairRunner=previousRunner;}
    const directPrompt=new URLSearchParams(new URL(embeddedUrl).hash.slice(1)).get('q');
    assert(directPrompt.includes('DIRECT WEB REPAIR'));
    assert(directPrompt.includes('Implement the selected repair directly'));
    assert(directPrompt.includes('Do not bury conflict decisions'));
    assert(directPrompt.includes('one explanatory commit per cohesive repair category'));
    assert(directPrompt.includes('When synchronization has remaining nonconflicting incoming changes, append a separate sync commit containing only those changes'));
    assert(directPrompt.includes('record incoming ancestry in the final substantive category instead'));
    assert(directPrompt.includes('Never create an unchanged commit'));
    assert(!new URLSearchParams(new URL(embeddedUrl).hash.slice(1)).has('return_to'),'Direct web repairs have no local apply callback');
    // App-enabled web repairs launch the same branch-only executor route.
    const localOption = manualBlockerActions({ ...pr, state: 'conflict' }).find(item => item.id === 'resolve-conflicts-local');
    const modeBeforeRepair = process.env.SWEETIEBOT_BOT_IDENTITY_MODE;
    process.env.SWEETIEBOT_BOT_IDENTITY_MODE = 'separate-apps';
    try { await launchBlockerAction(source, context, root, selection.repository, pr, localOption, 'web'); }
    finally {
      if (modeBeforeRepair === undefined) delete process.env.SWEETIEBOT_BOT_IDENTITY_MODE;
      else process.env.SWEETIEBOT_BOT_IDENTITY_MODE = modeBeforeRepair;
    }
    const actionWorkspace = calls.at(-1)[1];
    const actionDirectory = path.dirname(actionWorkspace.fsPath);
    assert.equal(path.basename(actionWorkspace.fsPath), 'Resolve #12 [repository].code-workspace');
    const repairSettings = JSON.parse(await fs.readFile(actionWorkspace.fsPath, 'utf8')).settings;
    assert.equal(repairSettings['sweetiebot.startCompactPRSession'], true,
      'Individual PR repair windows remain compact');
    assert.equal(repairSettings['sweetiebot.startExpandedMergeSession'], false);
    const actionRequest = JSON.parse(await fs.readFile(path.join(actionDirectory, 'request.json'), 'utf8'));
    const actionPrompt = new URLSearchParams(new URL(actionRequest.mergeUrl).hash.slice(1)).get('q');
    assert(actionPrompt.includes('LOCAL KEFANIA REPAIR'));
    assert(actionPrompt.includes('one explanatory decision per actual conflicted file'));
    assert(actionPrompt.includes('shared emoji-led groupTitle'));
    assert(actionPrompt.includes('one commit per related repair category, skipping unchanged groups'));
    assert(actionPrompt.includes('record incoming ancestry in the final substantive category instead'));
    assert(!actionPrompt.includes('DIRECT WEB REPAIR'));
    assert(actionPrompt.includes('does not authorize merging or closing'));
    assert.equal(actionRequest.options.syncOnly, true, 'Implementation follow-ups receive only branch synchronization authority');
    const branchSelection = JSON.parse(await fs.readFile(path.join(actionDirectory, 'merge-selection.json'), 'utf8'));
    assert.deepEqual(branchSelection.pullRequests.map(item => item.number), [12]);
    globalThis.fetch = fixtureFetch;
    try {
      await resumePRSession({ ...instrumented,
        workspace: { workspaceFile: actionWorkspace, workspaceFolders: [{ uri: root }] } }, context);
      const branchLaunch = new URLSearchParams(new URL(dashboardCalls.at(-1)[1].url).hash.slice(1));
      assert((await localPrompt(dashboardCalls.at(-1)[1].url)).includes('BRANCH-ONLY EXECUTION'));
      const callback = branchLaunch.get('return_to');
      const rejected = await priorFetch(callback, { method: 'POST', headers: {
        Origin: new URL(callback).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({
          version: 1, repository: selection.repository, results: [{ number: 12,
            headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), operation: 'merge', patch: null,
            explanation: 'Attempt to merge from a branch-only task.' }] }) });
      assert.equal(rejected.status, 400, 'Branch-only handoffs reject merging before the Git executor can run');
      assert((await rejected.json()).error.includes('merging is not authorized'));
    } finally { globalThis.fetch=priorFetch; for (const disposable of context.subscriptions) disposable.dispose(); }

    // Exercise an actual independent clone and verify the task resumes only
    // in its selected branch, leaving the source checkout unchanged.
    execFileSync('git', ['-C', root.fsPath, 'symbolic-ref', 'HEAD', 'refs/heads/my-feature']);
    await fs.writeFile(path.join(root.fsPath, 'fixture.txt'), 'Local workspace fixture\n');
    execFileSync('git', ['-C', root.fsPath, 'add', 'fixture.txt']);
    execFileSync('git', ['-C', root.fsPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', '🧪 Create branch fixture']);
    const fixtureSha = execFileSync('git', ['-C', root.fsPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const branchPr = { ...pr, headSha: fixtureSha };
    const codexSource = { ...source,
      extensions: { getExtension: () => ({ async activate() {} }) },
      commands: { ...source.commands, getCommands: async () => ['sweetiebot.codex.startBlockerTask'] }
    };
    const localGit = async (cwd, args) => {
      const copy = [...args];
      if (copy[0] === 'remote' && copy[1] === 'set-url') copy[3] = root.fsPath;
      return execFileSync('git', copy, { cwd, encoding: 'utf8' }).trim();
    };
    await openCodexBranch(codexSource, context, root.fsPath, selection.repository, branchPr,
      'Keep main and add the proposed features.', { git: localGit, baseDirectory: path.join(storage, 'clones') });
    const codexWorkspace = calls.at(-1)[1];
    const codexSettings = JSON.parse(await fs.readFile(codexWorkspace.fsPath, 'utf8'));
    const cloneRoot = codexSettings.folders[0].path;
    assert.notEqual(cloneRoot, root.fsPath);
    assert.equal(execFileSync('git', ['-C', cloneRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), fixtureSha);
    assert.equal(execFileSync('git', ['-C', root.fsPath, 'status', '--porcelain'], { encoding: 'utf8' }), '');
    const startedCodex = [];
    const codexHost = { ...codexSource, workspace: { workspaceFile: codexWorkspace,
      workspaceFolders: [{ uri: file(cloneRoot) }] }, commands: { ...codexSource.commands,
      async executeCommand(...args) { startedCodex.push(args); } } };
    await resumePRSession(codexHost, context);
    assert.equal(startedCodex.length, 1);
    assert.equal(startedCodex[0][0], 'sweetiebot.codex.startBlockerTask');
    assert.equal(startedCodex[0][1].cwd, cloneRoot);
    assert.equal(startedCodex[0][1].prompt, 'Keep main and add the proposed features.');
    await resumePRSession(codexHost, context);
    assert.equal(startedCodex.length, 1, 'Reload never resubmits the selected implementation');
    await launchBlockerCodexSession(source, context, root, {number:249, head:'deleted-branch'});
    const renamedCodexWorkspace = JSON.parse(await fs.readFile(calls.at(-1)[1].fsPath, 'utf8'));
    assert.equal(renamedCodexWorkspace.settings['window.title'], 'Codex #249 [${activeRepositoryBranchName}]');
    assert(!renamedCodexWorkspace.settings['window.title'].includes('deleted-branch'));
    console.log('Independent PR workspaces, selected web prompts and isolated Codex branch tasks passed.');
  } finally {
    require('../../extension/merge/handoff-proxy').shutdownHandoffProxy();
    os.homedir = originalHome;
    if (originalLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocal;
    await fs.rm(storage, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

const {updateMergeSessionCompletion} = require('../../extension/merge/session-completion');
(async () => {
  const local = {label:'Lindsey · Local merge'}, other = {label:'My unrelated ChatGPT conversation'};
  const closed = [], callbacks = [];
  const vscode = {window:{tabGroups:{all:[{tabs:[local,other]}],close:async tabs=>closed.push(tabs)}}};
  const selection = {repository:'owner/repo',pullRequests:[{number:1},{number:2}]};
  const schedule = callback => {callbacks.push(callback); return {unref(){}};};
  updateMergeSessionCompletion(vscode,selection,{repository:'owner/repo',merged:[{number:1}],deferred:[]},schedule);
  assert.equal(callbacks.length,0);
  const finished = {repository:'owner/repo',merged:[{number:1}],deferred:[{number:2,reason:'Checks failed'}]};
  updateMergeSessionCompletion(vscode,selection,finished,schedule);
  updateMergeSessionCompletion(vscode,selection,finished,schedule);
  assert.equal(callbacks.length,0,'Deferred failures remain visible');
  updateMergeSessionCompletion(vscode,selection,{repository:'owner/repo',merged:[{number:1},{number:2}],deferred:[]},schedule);
  assert.equal(callbacks.length,1);
  callbacks[0](); await Promise.resolve();
  assert.deepEqual(closed,[[local]],'Close only the completed local callback, preserving dashboard and unrelated chats');
})().catch(error=>{console.error(error);process.exitCode=1;});
