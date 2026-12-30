'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { windowsDataDirectory } = require('../ui/platform-paths');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { withWindowOpening } = require('../branches/workspace/ownership');
const { mainRoot } = require('../branches/shared-main');
const { displayName } = require('../codex/pony-profile');
const run = promisify(execFile);

async function repositorySessions(root) {
  const { stdout } = await run('git', ['rev-parse', '--absolute-git-dir'], { windowsHide: true, cwd: root, timeout: 10000 });
  return path.join(stdout.trim(), 'sweetiebot-pr-sessions');
}

const draftRepositoryFile = 'draft-repository.json';

async function draftRepository(directory) {
  const root = await fs.readFile(path.join(directory, draftRepositoryFile), 'utf8')
    .then(JSON.parse, error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
  if (typeof root !== 'string' || !path.isAbsolute(root)) return;
  const sessions = await repositorySessions(root);
  if (await fs.realpath(sessions) === path.dirname(await fs.realpath(directory))) return root;
}

// Only empty status files are shared between hosts. Draft content stays in its
// owning session. An expired marker cannot block retries after a host crashes.
const DRAFT_MARKER_LIFETIME = 120000;
async function draftMarkerDirectory(root, repositoryUrl, branch) {
  const key = createHash('sha256').update(JSON.stringify([repositoryUrl.toLowerCase(), branch])).digest('hex');
  return path.join(await repositorySessions(root), 'drafting', key);
}

const markerId = /^[0-9a-f-]{36}$/;
async function hasActivePRDraft(root, repositoryUrl, branch, ownId) {
  const directory = await draftMarkerDirectory(root, repositoryUrl, branch);
  const entries = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const id of entries) {
    if (id === ownId || !markerId.test(id)) continue;
    const modified = await fs.stat(path.join(directory, id)).then(stat => stat.mtimeMs, error => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
    if (Date.now() - modified < DRAFT_MARKER_LIFETIME) return true;
  }
  return false;
}

async function trackPRDraft(root, repositoryUrl, { branch, draftMarker }, active = () => true) {
  const id = markerId.test(draftMarker || '') ? draftMarker : randomUUID();
  const directory = await draftMarkerDirectory(root, repositoryUrl, branch);
  const file = path.join(directory, id);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(file, '', { mode: 0o600 });
  const dispose = async () => {
    clearInterval(timer);
    await fs.rm(file, { force: true }).catch(() => {});
  };
  const timer = setInterval(() => {
    if (!active()) { void dispose(); return; }
    const now = new Date();
    void fs.utimes(file, now, now).catch(() => {});
  }, 30000);
  timer.unref();
  return {
    id,
    // Once handed off, leave the marker for the receiving host to renew.
    handoff() { clearInterval(timer); },
    dispose,
  };
}

async function sessionDirectory(vscode, context) {
  const workspace = vscode.workspace.workspaceFile;
  if (workspace?.scheme !== 'file' || !context.globalStorageUri) return undefined;
  const directory = path.dirname(workspace.fsPath);
  if (!path.basename(directory).startsWith('session-') ||
      !workspace.fsPath.endsWith('.code-workspace')) return undefined;
  // Retain recognition of older sessions if the user explicitly trusted one.
  if (path.dirname(directory) === path.join(context.globalStorageUri.fsPath, 'pr-sessions')) return directory;
  if (await draftRepository(directory)) return directory;
  for (const folder of vscode.workspace.workspaceFolders || []) {
    if (folder.uri.scheme !== 'file') continue;
    try {
      if (path.dirname(directory) === await repositorySessions(folder.uri.fsPath)) return directory;
    } catch { /* A non-Git folder cannot own a PR session. */ }
  }
}

async function pullRequestRepository(vscode, context, uri, remote, { openRepository = false } = {}) {
  const root = vscode.Uri.from(uri?.rootUri ?? uri);
  if (root.scheme !== 'file') throw new Error('Select a local Git repository.');
  const directory = await sessionDirectory(vscode, context);
  const draftRoot = directory && await draftRepository(directory);
  if (draftRoot) {
    if (root.fsPath !== draftRoot) throw new Error('The PR workspace belongs to a different checkout.');
    if (typeof remote !== 'string' || !remote) throw new Error('Select a Git remote.');
    const { stdout } = await run('git', ['remote', 'get-url', '--push', '--', remote],
      { windowsHide: true, cwd: draftRoot, timeout: 10000 });
    return { root, remoteUrl: stdout.trim() };
  }
  const extension = vscode.extensions.getExtension('vscode.git');
  if (!extension) throw new Error('The VS Code Git extension is unavailable.');
  const api = (await extension.activate()).getAPI(1);
  const repository = api.getRepository(root) || (openRepository && await api.openRepository?.(root));
  if (!repository || repository.rootUri.scheme !== 'file') throw new Error('Select a local Git repository.');
  await repository.status();
  const selected = repository.state.remotes.find(item => item.name === remote);
  return { root: repository.rootUri, remoteUrl: selected?.pushUrl || selected?.fetchUrl };
}

async function launchPRSession(vscode, context, root, options) {
  return launchSession(vscode, context, root, options);
}

async function launchMergeSession(vscode, context, root, url, selection) {
  return launchSession(vscode, context, root, { expandedOnStartup: true }, url, selection);
}

async function launchBulkSyncSession(vscode, context, root, url, selection) {
  return launchSession(vscode, context, root, { expandedOnStartup: true, syncOnly: true, explicitSync: true,
    sessionTitle: `Bulk Sync [${path.basename(root.fsPath)}]` }, url, selection);
}

async function launchBlockerWebSession(vscode, context, root, url, number, selection, { automatic = false } = {}) {
  if (selection && activeRepairRuntime?.repository === selection.repository &&
      activeRepairRuntime.root === root.fsPath && activeRepairRuntime.accepts(selection))
    return activeRepairRuntime.open(url,number,selection,automatic);
  if (automatic) throw Error('The original Bulk Merge session is inactive. Start a current-base review to resume automatic repair.');
  return launchSession(vscode, context, root,
    { sessionTitle: `Resolve #${number} [${path.basename(root.fsPath)}]`, ...(selection ? { syncOnly: true } : {}) }, url, selection);
}

async function launchSyncPullRequestRepair(vscode, context, root, selection, sync) {
  const [pr] = selection.pullRequests;
  const { chatgptMergeUrl } = require('../codex/chatgpt-project');
  const project = vscode.workspace.getConfiguration('sweetiebot').get('chatgptProjectUrl', '');
  const url = new URL(chatgptMergeUrl('', project));
  const reviewSync = { remote: sync.publishingRemote, head: pr.headSha, branch: pr.head };
  const publications = require('../merge/publication-queue').createPublicationQueue(vscode, selection, {
    publish: publishOptionalMergeSummaries,
    onErrors: errors => notifyPublicationErrors(vscode, errors)
  });
  const token = (await require('./session').githubSession(vscode)).accessToken;
  const handoff = await prepareBranchRepair(vscode, selection, url, {
    api: mergeReadAPI(selection.repository, token), reviewSync, root,
    execute: localResolutionRunner(vscode, root, token, {
      syncOnly: true, reviewSync, recordPublication: publications.record
    })
  });
  try {
    if (!handoff.url) {
      const state = handoff.state();
      throw Error(state.rateLimit?.message || state.deferred[0]?.reason || 'Lindsey could not prepare the PR repair.');
    }
    await require('../merge/sync-layout').openSyncWorkflow(vscode, handoff.url);
    context.subscriptions?.push(handoff);
    return true;
  } catch (error) { handoff.dispose(); throw error; }
}

async function refreshSyncedCheckout(root, { remote, head, branch }, sha) {
  const git = async (...args) => (await run('git', args, { windowsHide: true, cwd: root, timeout: 20000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
  const unchanged = async () => await git('symbolic-ref', '--short', 'HEAD') === branch &&
    await git('rev-parse', 'HEAD') === head && !await git('status', '--porcelain');
  if (!remote || !/^[a-f0-9]{40}$/i.test(sha || '') || !await unchanged()) return false;
  await git('fetch', '--no-tags', '--', remote, 'refs/heads/' + branch);
  if (await git('rev-parse', 'FETCH_HEAD') !== sha || !await unchanged()) return false;
  await git('merge', '--ff-only', sha);
  return true;
}

async function launchBlockerCodexSession(vscode, context, root, task) {
  return launchSession(vscode, context, root,
    { sessionTitle: `Codex #${task.number} [${task.head}]`,
      windowTitle: `Codex #${task.number} [\${activeRepositoryBranchName}]`, blockerTask: task });
}

async function launchSession(vscode, context, root, options, mergeUrl, mergeSelection) {
  if (!mergeUrl && !options.blockerTask && await sessionDirectory(vscode, context)) return false;
  // Workspace trust includes the saved workspace file itself. Global storage
  // is outside the trusted repository and leaves the new host in Restricted
  // Mode, where this extension cannot start. Git metadata stays under a normal
  // trusted checkout and never adds a workspace/request to the working tree.
  // Drafts use the source repository without opening its editable checkout in
  // a second window. Merge dashboards display shared main and Codex tasks
  // open their own clone.
  const draft = !mergeUrl && !options.blockerTask;
  const folder = mergeUrl ? await mainRoot(root.fsPath, { allowLinkedMain: true }) : root.fsPath;
  const sessions = await repositorySessions(folder);
  // Electron owns the encrypted browser data; never read or copy credentials.
  // All dedicated PR workspaces use this same persistent profile.
  await fs.mkdir(process.platform === 'win32'
    ? path.join(windowsDataDirectory(), 'browserStorage')
    : path.join(os.homedir(), 'Library', 'Application Support', 'Sweetiebot', 'browserStorage'),
    { recursive: true, mode: 0o700 });
  await fs.mkdir(sessions, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(path.join(sessions, 'session-'));
  try {
    // A saved workspace has its own main window and extension host. Auxiliary
    // browser windows and the draft server are consequently owned by this
    // session, rather than by the repository window that launched New PR.
    const title = options.sessionTitle || (mergeUrl ? `Bulk Merge [${path.basename(root.fsPath)}]`
      : `${displayName(options.branch)} PR [${path.basename(root.fsPath)}]`);
    const filename = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-');
    const workspace = path.join(directory, filename + '.code-workspace');
    const config = vscode.workspace.getConfiguration('sweetiebot');
    await fs.writeFile(workspace, JSON.stringify({
      folders: draft ? [] : [{ path: folder }],
      settings: {
        'sweetiebot.openPanelOnStartup': false,
        'sweetiebot.automaticBranchCleanup': false,
        // PR drafts and repair sessions open compact; bulk merges start expanded.
        'sweetiebot.startCompactPRSession': options.expandedOnStartup !== true,
        'sweetiebot.startExpandedMergeSession': options.expandedOnStartup === true,
        ...(mergeUrl ? { 'workbench.editor.closeEmptyGroups': false, 'workbench.editor.showTabs': 'none',
          'workbench.editor.editorActionsLocation': 'hidden' } : {}),
        'workbench.browser.dataStorage': 'workspace',
        'sweetiebot.chatgptProjectUrl': config.get('chatgptProjectUrl', ''),
        'sweetiebot.autoPublishPullRequests': config.get('autoPublishPullRequests', true),
        'window.title': options.windowTitle || title,
      },
    }), { mode: 0o600 });
    if (draft) {
      await fs.writeFile(path.join(directory, draftRepositoryFile), JSON.stringify(root.fsPath), { mode: 0o600 });
    }
    if (mergeUrl && mergeSelection) {
      await fs.writeFile(path.join(directory, 'merge-selection.json'),
        JSON.stringify(mergeSelection), { mode: 0o600 });
    }
    await fs.writeFile(path.join(directory, 'request.json'), JSON.stringify({
      root: root.fsPath, options, ...(mergeUrl ? { mergeUrl } : {}),
    }), { mode: 0o600 });
    await withWindowOpening(vscode, draft ? [] : [folder], workspace, dispatch =>
      dispatch(() => vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(workspace), { forceNewWindow: true })),
    { newWindow: true });
    return true;
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// Summary comments are optional. A stale extension install or GitHub failure
// must never turn an independently completed local merge into a failed handoff.
async function publishOptionalMergeSummaries({ enabled, postStatusUpdates = false, selection, input, result, token },
  loadPublisher = () => require('../merge/summary').publishMergeSummaries) {
  if (enabled !== true && postStatusUpdates !== true) return [];
  const merged = Array.isArray(result?.results)
    ? result.results.filter(item => item.status === 'merged' && item.merged === true ? enabled === true
      : postStatusUpdates && ['synced', 'waiting', 'checks_failed'].includes(item.status)
        && /^[a-f0-9]{40}$/i.test(item.sha || '') && /^[a-f0-9]{40}$/i.test(item.previousHeadSha || '')
        && item.sha !== item.previousHeadSha) : [];
  if (!merged.length) return [];
  try {
    const publish = loadPublisher();
    if (typeof publish !== 'function') {
      // A mistaken async loader may return a rejected promise instead of a
      // publisher function. Consume that rejection without treating it as a
      // valid publisher or letting it crash the merge-session process.
      if (publish && typeof publish.then === 'function') {
        void Promise.resolve(publish).catch(() => {});
      }
      throw Error('The installed Sweetiebot merge summary module is out of date. Reload or reinstall Sweetiebot.');
    }
    return await publish({ enabled, postStatusUpdates, selection, input, result, token });
  } catch (error) {
    return merged.map(item => ({ number: item.number,
      error: error?.message || String(error) }));
  }
}

let mergeDashboardStarted = false;
let mergeDashboardOpening;
let mergeDashboardController;
let activeMergeBatch;
let mergePublications;
const mergeWorkerTabs = new Map();
let activeRepairRuntime;
const queueLocalExecution = require('../merge/runner-layout').createExecutionQueue();

function mergeReadAPI(repository, token) {
  const { githubGet } = require('../merge/dashboard');
  const fetch = globalThis.fetch;
  const prefix = 'repos/' + repository;
  return endpoint => {
    if (!endpoint.startsWith(prefix + '/')) throw Error('GitHub request is outside the selected repository.');
    return githubGet(fetch, token, repository, endpoint.slice(prefix.length));
  };
}

function notifyPublicationErrors(vscode, errors) {
  if (errors.length) vscode.window.showWarningMessage(
    'Lindsey could not publish GitHub updates: ' + errors.map(item => '#' + item.number + ': ' + item.error).join('; '));
}

function localResolutionRunner(vscode, root, token, { syncOnly, explicitSync = false, reviewSync, getDashboard, recordPublication }) {
  const { invokeResolutionCLI, validateSyncResolution } = require('../merge/resolution');
  const { withMergeProgress } = require('../merge/progress');
  const { executionResources } = require('../merge/runner-layout');
  return (result, snapshot) => queueLocalExecution(() => withMergeProgress(vscode, {
    numbers: result.results.map(item => item.number),
    branchOnly: syncOnly || result.results.every(item => item.operation === 'sync')
  }, async report => {
    const controller = await getDashboard?.();
    if (reviewSync) {
      for (const item of validateSyncResolution(result, snapshot)) {
        if (item.headSha !== reviewSync.head) {
          return { repository: snapshot.repository, results: [{ number: item.number, status: 'blocked',
            reason: 'The PR head changed. Start a fresh sync.' }] };
        }
      }
    }
    const executed = await invokeResolutionCLI(result, snapshot, token, undefined,
      event => { report(event); controller?.recordLocalProgress?.(event); }, { explicitSync });
    if (reviewSync) {
      const synced = executed.results.find(item => item.status === 'synced' && !item.unchanged);
      if (synced && !await refreshSyncedCheckout(root.fsPath, reviewSync, synced.sha).catch(() => false)) {
        void vscode.window.showInformationMessage('Lindsey published the PR repair. The original checkout still needs to pull the updated branch.');
      }
    }
    const summaryErrors = await recordPublication(snapshot, result, executed);
    return { ...executed, summaryErrors };
  }), executionResources(result, snapshot, syncOnly));
}

function prepareBranchRepair(vscode, selection, url, { reviewSync, explicitSync = false, root, api, execute, onResult, onState }) {
  const initialPrompt = new URLSearchParams(url.hash.slice(1)).get('q') || '';
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
    title: 'Preparing Lindsey PR fix ' + selection.pullRequests.map(pr => '#' + pr.number).join(', '), cancellable: false
  }, progress => require('../merge/batch').createMergeBatch(selection, {
    persistentHandoffs: true, branchOnly: true, explicitSync, fullSyncRepair: Boolean(reviewSync),
    ...(reviewSync && root?.fsPath ? { collectSyncEvidence: pr => require('../merge/sync-review').collectSyncEvidence(root.fsPath, pr) } : {}),
    api, execute, onResult, onState, onProgress: update => progress.report(update),
    destination: url.origin + url.pathname,
    makePrompt: () => initialPrompt + '\n\n' + require('../merge/review-policy').statusUpdateInstructions(
      vscode.workspace?.getConfiguration?.('sweetiebot')?.get('mergePostStatusUpdates', false) === true)
  }));
}

async function openMergeWorker(vscode, launch) {
  const id=launch.id || 1;
  const previous=mergeWorkerTabs.get(id);
  if (previous && vscode.window.tabGroups?.all.some(group=>group.tabs.includes(previous)))
    await vscode.window.tabGroups.close(previous,true);
  const opened=await require('../merge/runner-layout').openInlineRepairRunner(vscode,launch.url,'batch:'+id);
  if (opened.tab) mergeWorkerTabs.set(id,opened.tab);
  require('../merge/runner-layout').registerMergeRunner(vscode,'batch:'+id,opened.tab);
  return opened;
}

function createBulkRepairRuntime(vscode, context, root, selection, api, execute) {
  const layout=require('../merge/runner-layout');
  const pool=layout.createRepairPool(1);
  const activeLaunches = new Set();
  let disposed=false;
  const runtime={repository:selection.repository,root:root.fsPath,
    setRunnerCount(count) {pool.setRunnerCount(count);},
    accepts(repairSelection) {
      return repairSelection.pullRequests.length === 1 && repairSelection.pullRequests.every(pr=>
        selection.pullRequests.some(original=>original.number===pr.number && original.head===pr.head &&
          original.base===pr.base && original.url===pr.url));
    },
    open(url,number,repairSelection,confirmPrompt) {
      return pool.run(selection.repository+'#'+number,async slot=>{
        if (disposed) throw Error('The bulk repair queue was closed.');
        const initialPrompt=new URLSearchParams(new URL(url).hash.slice(1)).get('q') || '';
        let finish, batch, close, tabListener, promptTimer, submitted=false, repaired=false;
        const completion=new Promise(resolve=>{finish=resolve;});
        activeLaunches.add(finish);
        const done=completion.then(async()=>{
          activeLaunches.delete(finish);
          batch?.dispose(); tabListener?.dispose(); clearTimeout(promptTimer);
          // Only this repair's task-owned tab is closed. Its conversation
          // remains in ChatGPT history; review tabs and user editors are retained.
          if (!confirmPrompt || submitted) await close?.();
          mergeWorkerTabs.delete(slot);
          mergeDashboardController?.recordRepairWorker?.(slot,null);
          if (repaired && !disposed) {
            const refreshed=await activeMergeBatch?.reconcile?.([number],{waitForIdle:true});
            for (const launch of refreshed?.launches || (refreshed?.url?[{url:refreshed.url}]:[]))
              await openMergeWorker(vscode,launch);
          }
        });
        try {
          batch=await require('../merge/batch').createMergeBatch(repairSelection,{
            branchOnly:true,persistentHandoffs:true,confirmPrompt,api,execute,destination:new URL(url).origin+new URL(url).pathname,
            allowHeadAdvance:!confirmPrompt,
            makePrompt:()=>initialPrompt+'\n\n'+require('../merge/review-policy').statusUpdateInstructions(
              vscode.workspace?.getConfiguration?.('sweetiebot')?.get('mergePostStatusUpdates',false)===true),
            onResult:async result=>mergeDashboardController?.recordLocalResult?.(result),
            onState:async state=>{
              repaired=state.prepared?.length === repairSelection.pullRequests.length;
              const settled=repaired || state.deferred.length>0 || state.rateLimit;
              const activity=state.activities?.[number];
              mergeDashboardController?.recordRepairWorker?.(slot,{label:'Repair #'+number,
                phase:settled?'Finished':activity?.phase==='applying'?'Applying':confirmPrompt&&!submitted?'Sending prompt':'Resolving',
                numbers:[number],merged:0,total:1});
              // Allow the callback's response to flush before retiring its tab.
              if (settled) setTimeout(finish,0);
            }
          });
          if (disposed) throw Error('The bulk repair queue was closed.');
          if (!batch.url) {
            const state = batch.state();
            throw Error(state.rateLimit?.message || state.deferred[0]?.reason ||
              'Lindsey could not prepare the PR repair.');
          }
          const baseSha = batch.state().pullRequests[0].baseSha;
          close=await layout.openInlineRepairRunner(vscode,batch.url,'repair:'+selection.repository+'#'+number);
          if (!close.tab) throw Error('VS Code did not open the PR repair tab.');
          mergeWorkerTabs.set(slot,close.tab);
          tabListener=vscode.window.tabGroups?.onDidChangeTabs?.(()=>{
            if (close.tab && !vscode.window.tabGroups.all.some(group=>group.tabs.includes(close.tab))) finish();
          });
          if (confirmPrompt) {
            const timeout=new Promise(resolve=>{promptTimer=setTimeout(()=>resolve(false),195000);});
            submitted=await Promise.race([batch.promptResult,timeout,completion.then(()=>false)]);
            clearTimeout(promptTimer);
            if (!submitted) throw Object.assign(Error('ChatGPT did not confirm sending the repair prompt. The repair tab was kept for inspection.'),
              { code: 'SWEETIEBOT_REPAIR_PROMPT_UNCONFIRMED' });
            mergeDashboardController?.recordRepairWorker?.(slot,{label:'Repair #'+number,phase:'Resolving',
              numbers:[number],merged:0,total:1});
          }
          return {done,tab:close.tab,dispose:finish,baseSha};
        } catch (error) {finish();await done.catch(()=>{});throw error;}
      });
    },
    dispose(){
      disposed=true;
      pool.dispose();
      for (const finish of activeLaunches) finish();
      if(activeRepairRuntime===runtime)activeRepairRuntime=undefined;
    }
  };
  context.subscriptions?.push(runtime);
  return runtime;
}


async function resumeMergeDashboard(vscode, directory, context) {
  if (mergeDashboardStarted) return mergeDashboardController;
  if (mergeDashboardOpening) return mergeDashboardOpening;
  const opening=createMergeDashboard(vscode,directory,context);
  mergeDashboardOpening=opening;
  try { return await opening; }
  finally { if (mergeDashboardOpening===opening) mergeDashboardOpening=undefined; }
}

async function createMergeDashboard(vscode, directory, context) {
  if (mergeDashboardStarted) return mergeDashboardController;
  let selection;
  try { selection = JSON.parse(await fs.readFile(path.join(directory, 'merge-selection.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  let savedState;
  try { savedState = JSON.parse(await fs.readFile(path.join(directory, 'merge-batch-state.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') console.warn('Could not restore local merge explanations.'); }
  mergePublications ||= require('../merge/publication-queue').createPublicationQueue(vscode, selection, {
    history: savedState?.history || [], publish: publishOptionalMergeSummaries,
    onErrors: errors => notifyPublicationErrors(vscode, errors)
  });
  context.subscriptions?.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (['mergePostSummaries', 'mergePostStatusUpdates'].some(key => event.affectsConfiguration('sweetiebot.' + key))) {
      void mergePublications.replay().catch(() => vscode.window.showWarningMessage('Lindsey could not publish GitHub updates.'));
    }
  }));
  const auth = await require('./session').githubSession(vscode);
  const dashboard = require('../merge/dashboard');
  const hasEditors = vscode.window.tabGroups?.all.some(group => group.tabs.length) === true;
  let observedDashboardWidth;
  // A dedicated merge workspace owns this layout; no edits to the source window.
  mergeDashboardController = dashboard.startMergeDashboard(vscode, selection, auth.accessToken, {
    onRefresh: async (repairedNumbers, recoveredCi) => {
      const next = await activeMergeBatch?.reconcile?.(repairedNumbers, { recoveredCi });
      for (const launch of next?.launches || (next?.url ? [{ url: next.url }] : [])) {
        await openMergeWorker(vscode,launch);
      }
    },
    onClose: () => {
      const previous=mergeDashboardController;
      mergeDashboardController=undefined;
      mergeDashboardStarted=false;
      // Closing a report tab must not remove the batch's main surface. Restore
      // its local state in this window without relaunching or replaying chats.
      setTimeout(() => {
        void Promise.resolve(previous?.flushLocalState?.()).then(() =>
          resumeMergeDashboard(vscode,directory,context)).catch(() => {});
      },0);
    },
    onViewportChange: async width => {
      observedDashboardWidth = width;
      if (mergeDashboardStarted) {
        await require('../merge/runner-layout').updateResponsiveRunnerLayout(vscode,width);
      }
    },
    onFocusWorker: async id => {
      const tab = mergeWorkerTabs.get(id);
      const groups = vscode.window.tabGroups?.all || [];
      const group = groups.find(group => group.tabs.includes(tab));
      if (!group) return;
      const names = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth'];
      const column = (group.viewColumn || groups.indexOf(group) + 1) - 1;
      const index = group.tabs.indexOf(tab);
      if (!names[column] || index < 0 || index > 8) return;
      await vscode.commands.executeCommand('workbench.action.focus' + names[column] + 'EditorGroup');
      await vscode.commands.executeCommand('workbench.action.openEditorAtIndex' + (index + 1));
    },
    initialRateLimit: savedState?.rateLimit,
    viewColumn: hasEditors ? (vscode.ViewColumn?.Two || 2) : (vscode.ViewColumn?.One || 1),
    context, rootUri: vscode.workspace.workspaceFolders?.find(folder => folder.uri.scheme === 'file')?.uri
  });
  if (activeMergeBatch) mergeDashboardController.recordBatchState(activeMergeBatch.state());
  else if (savedState) mergeDashboardController.recordBatchState(savedState, { restored: true });
  await vscode.commands.executeCommand('vscode.setEditorLayout', {
    orientation: 0, groups: hasEditors ? [{ size: 0.2 }, { size: 0.8 }] : [{}]
  });
  await require('../merge/runner-layout').arrangeRunnerPanes(vscode);
  mergeDashboardStarted = true;
  if (Number.isInteger(observedDashboardWidth)) {
    await require('../merge/runner-layout').updateResponsiveRunnerLayout(vscode,observedDashboardWidth);
  }
  return mergeDashboardController;
}

async function resumePRSession(vscode, context) {
  const directory = await sessionDirectory(vscode, context);
  if (!directory) return;
  const request = path.join(directory, 'request.json');
  let input;
  try { input = JSON.parse(await fs.readFile(request, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await resumeMergeDashboard(vscode, directory, context);
    return;
  }
  // Consume once: reloading or restoring this workspace must not publish a
  // second request. Keep the saved workspace so VS Code can restore its chats.
  await fs.unlink(request);
  const draftRoot = await draftRepository(directory);
  if (draftRoot && (draftRoot !== input.root || input.mergeUrl || input.options?.blockerTask)) {
    throw new Error('Invalid pull-request workspace request.');
  }
  const root = vscode.Uri.file(input.root);
  if (input.options?.blockerTask) {
    const task = input.options.blockerTask;
    const folders = vscode.workspace.workspaceFolders || [];
    if (!folders.some(folder => folder.uri.scheme === 'file' && folder.uri.fsPath === root.fsPath) ||
        !Number.isSafeInteger(task.number) || task.number < 1 ||
        !/^[a-f0-9]{40}$/i.test(task.headSha || '') ||
        typeof task.prompt !== 'string' || !task.prompt.trim() || task.prompt.length > 24000) {
      throw Error('Invalid Codex implementation workspace request.');
    }
    const head = await run('git', ['rev-parse', 'HEAD'], { windowsHide: true, cwd: root.fsPath, timeout: 10000 });
    const branch = await run('git', ['symbolic-ref', '--short', 'HEAD'], { windowsHide: true, cwd: root.fsPath, timeout: 10000 });
    if (head.stdout.trim() !== task.headSha || branch.stdout.trim() !== task.head) {
      throw Error('The Codex branch workspace changed before its task started.');
    }
    const extension = vscode.extensions.getExtension('openai.chatgpt');
    if (!extension) throw Error('Codex is unavailable in the branch workspace.');
    await extension.activate();
    if (!(await vscode.commands.getCommands(true)).includes('sweetiebot.codex.startBlockerTask')) {
      throw Error('Reload this window to start the Codex implementation task.');
    }
    await vscode.commands.executeCommand('sweetiebot.codex.startBlockerTask', { cwd: root.fsPath, prompt: task.prompt });
    return;
  }

  for (const command of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) {
    await vscode.commands.executeCommand(command);
  }
  if (input.mergeUrl) {
    const url = new URL(input.mergeUrl);
    if (url.origin !== 'https://chatgpt.com' ||
        new URLSearchParams(url.hash.slice(1)).get('sweetiebot_merge') !== '1') {
      throw new Error('Invalid bulk merge chat URL.');
    }
    let handoff;
    // Only a fresh, explicitly selected batch gets a local mutation capability.
    // Restoring a dashboard never resubmits a chat or executes an old result.
    let selection;
    try { selection = JSON.parse(await fs.readFile(path.join(directory, 'merge-selection.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // An explicit recovery request may reselect current heads without replacing
    // the dashboard's original session snapshots or replaying saved patches.
    if (selection && input.resumeSelection) {
      const resumed = require('../merge/dashboard').validateSelection(input.resumeSelection);
      if (resumed.repository !== selection.repository || resumed.pullRequests.some(pr =>
        !selection.pullRequests.some(original => original.number === pr.number && original.title === pr.title &&
          original.head === pr.head && original.base === pr.base && original.url === pr.url))) {
        throw Error('The recovery selection is outside the original merge session.');
      }
      selection = resumed;
    }
    if (selection) {
      const auth = await require('./session').githubSession(vscode);
      const syncOnly = input.options?.syncOnly === true;
      const explicitSync = syncOnly && input.options?.explicitSync === true;
      const reviewSync = input.options?.reviewSync;
      const initialPrompt = new URLSearchParams(url.hash.slice(1)).get('q') || '';
      const api = mergeReadAPI(selection.repository, auth.accessToken);
      const runLocal = localResolutionRunner(vscode, root, auth.accessToken, {
        syncOnly, explicitSync, reviewSync, getDashboard: () => resumeMergeDashboard(vscode, directory, context),
        recordPublication: (...args) => mergePublications.record(...args)
      });
      if (!syncOnly) {
        activeRepairRuntime?.dispose();
        activeRepairRuntime = createBulkRepairRuntime(vscode, context, root, selection, api, runLocal);
      }
      if (syncOnly) {
        handoff = await prepareBranchRepair(vscode, selection, url, {
          reviewSync, explicitSync, root, api, execute: runLocal,
          onResult: async result => {
            const controller = await resumeMergeDashboard(vscode, directory, context);
            controller?.recordLocalResult?.(result);
          },
          onState: async state => {
            await fs.writeFile(path.join(directory, 'merge-batch-state.json'), JSON.stringify(state), {mode: 0o600});
            mergeDashboardController?.recordBatchState?.(state);
            require('../merge/session-completion').updateMergeSessionCompletion(vscode, selection, state);
          }
        });
      } else {
      const blockerReports = {};
      const keepAwake = require('../merge/keep-awake').createMergeKeepAwake();
      let awakeState;
      const updateAwake = () => {
        if (awakeState) keepAwake.update(awakeState, selection,
          vscode.workspace.getConfiguration('sweetiebot').get('codexKeepAwake', true));
      };
      context.subscriptions?.push(keepAwake, vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('sweetiebot.codexKeepAwake')) updateAwake();
      }));
      const startBatch = progress => require('../merge/parallel-merge-batch').createParallelMergeBatch(selection, {
        persistentHandoffs:true,
        onProgress: update => progress?.report(update),
        api,
        destination: url.origin + url.pathname,
        makePrompt: snapshot => require('./pull-request-batch').batchMergePrompt({
          repositoryUrl: 'https://github.com/' + snapshot.repository,
          postStatusUpdates: vscode.workspace?.getConfiguration?.('sweetiebot')?.get('mergePostStatusUpdates', false) === true,
          postMergeSummaries: vscode.workspace?.getConfiguration?.('sweetiebot')?.get('mergePostSummaries', false) === true,
          pullRequests: snapshot.pullRequests, localHandoff: true,
          filterSyncCommitSummaries: !initialPrompt.includes('SYNC COMMIT FILTER DISABLED'),
          omitBulletsForEmojiTitles: initialPrompt.includes('EMOJI-ONLY SUBJECT LINES ENABLED')
        }),
        execute: runLocal,
        parallelConflicts:()=>vscode.workspace.getConfiguration('sweetiebot').get('mergeAutoFixConflicts',false)===true,
        onState: async state => {
          activeRepairRuntime?.setRunnerCount(state.workers?.length || 1);
          awakeState = state;
          updateAwake();
          for (const number of Object.keys(blockerReports)) {
            if (!state.deferred.some(item => item.number === Number(number))) delete blockerReports[number];
          }
          if (state.rateLimit) {
            const error = Object.assign(Error(state.rateLimit.message), {rateLimited:true,retryAt:state.rateLimit.retryAt,configured:state.rateLimit.configured});
            void require('./rate-limit').promptRateLimit(vscode, error, {context,retryPriority:1,retry:()=>vscode.commands.executeCommand('sweetiebot.mergeAllPullRequests')}).catch(()=>{});
          }
          for (const deferred of state.deferred) {
            if (blockerReports[deferred.number]) continue;
            const pr = (state.pullRequests || selection.pullRequests).find(pr => pr.number === deferred.number);
            const history = state.history.filter(item => item.number === deferred.number);
            const paths = [...(deferred.paths || []), ...history.flatMap(item => item.conflictPaths || [])];
            const decisions = require('../merge/resolution-commits').validateDecisions(deferred.decisions);
            if (!pr) continue;
            if (!paths.length) {
              blockerReports[pr.number] = { ...require('../merge/blocker-report').blockerReport(pr, deferred.reason, []),
                posted: false, error: 'No conflict location was supplied, so an inline comment could not be anchored. The executor details remain available locally.' };
              continue;
            }
            try {
              // Per-file commit rationale is not a product decision. Only use
              // choices explicitly returned with this human-review deferral.
              if (deferred.kind !== 'human_review' || !decisions.length) continue;
              const actor = await require('./lindsey-api').lindseyAPI(selection.repository);
              blockerReports[pr.number] = await require('../merge/blocker-report').publishBlockerReport({
                repository: selection.repository, pr, reason: deferred.reason, kind: deferred.kind,
                paths, decisions, actorLogin: actor.login, api: actor.api
              });
            } catch (error) {
              blockerReports[pr.number] = { posted: false, error: error.message };
            }
          }
          state.blockerReports = blockerReports;
          await fs.writeFile(path.join(directory, 'merge-batch-state.json'), JSON.stringify(state), { mode: 0o600 });
          mergeDashboardController?.recordBatchState?.(state);
          require('../merge/session-completion').updateMergeSessionCompletion(vscode, selection, state);
        },
        onResult: async result => {
          const controller = await resumeMergeDashboard(vscode, directory, context);
          controller?.recordLocalResult?.(result);
          await controller?.refresh?.();
        }
      });
      try { handoff = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'Preparing Lindsey merge queue', cancellable: false
      }, startBatch); }
      catch (error) { keepAwake.dispose(); throw error; }
      const disposeBatch = handoff.dispose.bind(handoff);
      handoff.dispose = () => { keepAwake.dispose(); disposeBatch(); };
      }
      context.subscriptions?.push(handoff);
      activeMergeBatch = handoff;
      if (handoff.launches?.length) {
        try {
          for (const launch of handoff.launches) {
            await openMergeWorker(vscode,launch);
          }
        } catch (error) { handoff.dispose(); throw error; }
        const controller = await resumeMergeDashboard(vscode, directory, context);
        controller?.recordBatchState?.(handoff.state());
        return;
      }
      if (!handoff.url) { await resumeMergeDashboard(vscode, directory, context); return; }
      url.href = handoff.url;
    }
    try {
      const close = await require('./pr-workflows').openWorkflow(vscode, url.href);
      if (selection) {
        require('../merge/runner-layout').registerMergeRunner(vscode,'batch',close.tab);
        if (!input.options?.syncOnly && close.tab) mergeWorkerTabs.set(1,close.tab);
      }
    }
    catch (error) { handoff?.dispose(); throw error; }
    await resumeMergeDashboard(vscode, directory, context);
    return;
  }
  try {
    await vscode.commands.executeCommand('sweetiebot.openPullRequestChat', root, input.options);
  } catch (error) {
    if (!error?.browserUnavailable && error?.name !== 'SweetiebotBrowserUnavailable') throw error;
    await vscode.commands.executeCommand('sweetiebot.createLocalPullRequest', root, input.options);
  }
}

async function closePRSession(vscode, context) {
  // Only the dedicated session may close its workspace. The originating
  // repository window must never be closed by the confirmation control.
  if (!await sessionDirectory(vscode, context)) return false;
  await vscode.commands.executeCommand('workbench.action.switchToMainWindow');
  await vscode.commands.executeCommand('workbench.action.closeWindow');
  return true;
}

module.exports = { sessionDirectory, pullRequestRepository, launchPRSession, hasActivePRDraft, trackPRDraft, launchMergeSession, launchBulkSyncSession, launchBlockerWebSession,
  launchBlockerCodexSession, launchSyncPullRequestRepair, resumePRSession, closePRSession, publishOptionalMergeSummaries };
