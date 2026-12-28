'use strict';

const vscode = require('vscode');
const { execFile, spawn } = require('child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const path = require('node:path');
const { SearchIndex } = require('./search/index');
const { WorkspaceSearchViewProvider } = require('./search/view');
const { registerBranchCommands } = require('./branches/actions');
const { registerGraphStartupRefresh } = require('./branches/graph-refresh');
const { registerCodexCommitCommand } = require('./commits/codex/manual');
const { registerCommitShortcut } = require('./commits/shortcut');
const { registerBackgroundCommit } = require('./commits/background');
const { registerNativePushProtection } = require('./commits/push-protection');
const { getPushAfterCommit } = require('./commits/push-preference');
const { registerAiReviewReply } = require('./codex/ai-review-reply');
const { registerAutoPublish } = require('./branches/auto-publish');
const { registerAutoCodexCommit } = require('./commits/codex/auto');
const { registerPullRequestCommand } = require('./github/pull-request');
const { resumePRSession } = require('./github/pr-session');
const { configureWorkspaceBrowserStorage } = require('./ui/browser-storage');
const { registerLocalPullRequestCommand } = require('./github/local-pull-request');
const { registerPullRequestBatchCommand } = require('./github/pull-request-batch');
const { registerChangeSummaryCommand } = require('./github/pr-change-summary');
const { registerEditorActions } = require('./ui/editor-actions');
const { registerNewWorkspaceCommand } = require('./branches/new-workspace');
const { registerExperimentWorkspaceCommand } = require('./branches/experiment/workspace');
const { registerSharedMain } = require('./branches/shared-main');
const { registerEditorWorkspaceHandoff } = require('./branches/editor-handoff');
const { registerCodexWorkspaceHandoff } = require('./codex/workspace-handoff');
const { registerTerminalActions } = require('./ui/terminal-actions');
const { registerGitHubPullRequestActions } = require('./github/pr-actions');
const { registerPonyReview } = require('./github/pony-review');
const { registerOpenFileOnGitHub } = require('./github/file');
const { registerBranchMaintenance } = require('./branches/maintenance');
const { registerCloudRepoSync } = require('./branches/cloud-repo-sync');
const { registerWorkspaceCleanup } = require('./branches/workspace/prune');
const { registerWindowOwnership, sanitizeGitEnvironment } = require('./branches/workspace/ownership');
let stopWindowOwnership;
const { registerManagedWindowActivity, stopManagedWindowActivity } = require('./branches/workspace/activity');
const { registerPushRecovery } = require('./commits/recovery/push');
const { registerCodexRefresh } = require('./codex/refresh');
const { registerCodexDraftCommands } = require('./codex/drafts');
const { registerCommitLimitCommand } = require('./commits/limits');
const { registerSpellcheckPreviewCommand } = require('./commits/spellcheck/preview');
const { registerNativeSpellcheckBridge } = require('./commits/spellcheck/native-bridge');
const { registerChatgptCommitTitle } = require('./commits/chatgpt-title');
const { registerPostCommitSpellcheckNotice } = require('./commits/spellcheck/post-commit-notice');
const { registerFilenameSpellcheck } = require('./commits/spellcheck/filename');
const { registerCaseOnlyRenames } = require('./commits/case-only-renames');
const { resolvePythonExecutable, pythonLaunchError } = require('./ui/python-runtime');
const { registerLegacyCommandAliases } = require('./ui/command-aliases');
const { migrateLegacySettings } = require('./ui/settings-migration');
const { registerGitGraphRelativeDates } = require('./ui/git-graph-relative-dates');
const { kefaniaClosePosition } = require('./codex/kefania/close-position');
const { invalidateUserExtensionCache } = require('./ui/extension-cache');

const VIEW_ID = 'sweetiebot.workspaceSearch';
const CONFIG_ROOT = 'sweetiebot.workspaceSearch';
const SETTINGS_BROWSER_COMMAND = 'workbench.action.browser.open';
const SETTINGS_SESSION_URL_KEY = 'scmToolkit.settingsSessionUrl';
const SETTINGS_PAGE_OPENED_KEY = 'scmToolkit.settingsPageOpened';
const WELCOME_SHOWN_KEY = 'scmToolkit.welcomeTourShown';
const INDEX_SYNC_INTERVAL_MS = 2 * 60 * 1000;
let configuratorProcess;
let configuratorURL;
let pendingSettingsOpen;

async function stopSettingsServer() {
  const child = configuratorProcess;
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('The settings server did not stop; try Reload Window again.')), 5000);
    child.once('exit', () => { clearTimeout(timeout); resolve(); });
    child.kill();
  });
}

function persistedSettingsSessionArgs(context) {
  const saved = (context.workspaceState || context.globalState).get(SETTINGS_SESSION_URL_KEY,
    context.globalState.get(SETTINGS_SESSION_URL_KEY, ''));
  if (!saved) return [];
  try {
    const parsed = new URL(saved);
    const token = parsed.searchParams.get('token');
    const port = Number(parsed.port);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !token ||
        !Number.isInteger(port) || port < 1 || port > 65535) return [];
    return ['--port', String(port), `--token=${token}`];
  } catch {
    return [];
  }
}

async function openSettingsBrowser(url, session = configuratorProcess, welcome = false) {
  try {
    const target = new URL(url);
    if (welcome) target.searchParams.set('welcome', '1');
    const browserUrl = welcome ? target.toString() : url;
    await vscode.commands.executeCommand(SETTINGS_BROWSER_COMMAND, {
      url: browserUrl, openToSide: false, reuseUrlFilter: browserUrl
    });
    return true;
  } catch {
    session?.kill();
    vscode.window.showErrorMessage('Sweetiebot: Unable to open settings in the Integrated Browser. Try again.');
    return false;
  }
}

function syncWindowSettingsToConfigurator() {
  if (!configuratorURL) return;
  const url = new URL(configuratorURL);
  url.pathname = '/sync-window-settings';
  const configuration = vscode.workspace.getConfiguration('sweetiebot');
  const body = new URLSearchParams({
    windowHeading: configuration.get('windowHeading', ''),
    windowName: configuration.get('windowName', ''),
    windowShowModifiedStatus: String(configuration.get('windowShowModifiedStatus', true)),
    windowShowPushingStatus: String(configuration.get('windowShowPushingStatus', true))
  });
  void fetch(url, { method: 'POST', body }).catch(() => {
    // The settings server may be restarting; a subsequent page load reads VS Code.
  });
}

async function ensureSettingsServer(context, openBrowserWhenReady = false, welcome = false) {
  if (configuratorProcess && configuratorProcess.exitCode === null) {
    if (openBrowserWhenReady && !configuratorURL) {
      pendingSettingsOpen = { welcome };
    }
    if (openBrowserWhenReady && configuratorURL) {
      if (await openSettingsBrowser(configuratorURL, configuratorProcess, welcome)) {
        await context.globalState.update(SETTINGS_PAGE_OPENED_KEY, true);
        if (welcome) await context.globalState.update(WELCOME_SHOWN_KEY, true);
      }
    }
    return;
  }

  const script = vscode.Uri.joinPath(context.extensionUri, 'configurator.py').fsPath;
  const python = resolvePythonExecutable();
  const openPanelOnStartup = vscode.workspace.getConfiguration('sweetiebot').get('openPanelOnStartup', true);
  const scm = vscode.workspace.getConfiguration('sweetiebot');
  const currentSettings = {
    workspaceSearch: settings(),
    vscodeSettings: {
      sourceControlLabel: scm.get('sourceControlLabel', "Sweetiebot"),
      messageBarLayout: scm.get('messageBarLayout', ""),
      hideIncomingSyncCount: scm.get('hideIncomingSyncCount', false),
      hideOutgoingSyncCount: scm.get('hideOutgoingSyncCount', true),
      caseOnlyRenameDetection: scm.get('caseOnlyRenameDetection', true),
      stagingGroups: scm.get('stagingGroups', false),
      prewarmBranchWorktrees: scm.get('prewarmBranchWorktrees', true),
      prewarmModels: scm.inspect?.('prewarmModels')?.globalValue ?? [],
      experimentalCodexSidebar: scm.inspect?.('experimentalCodexSidebar')?.globalValue === true,
      experimentalCodexSharedServer: scm.inspect?.('experimentalCodexSharedServer')?.globalValue === true,
      experimentalStandaloneScm: scm.inspect?.('experimentalStandaloneScm')?.globalValue === true,
      experimentalStandaloneHistory: scm.inspect?.('experimentalStandaloneHistory')?.globalValue === true,
      preparedWorktreesPerRepository: scm.get('preparedWorktreesPerRepository', 3),
      replenishPreparedWorktrees: scm.get('replenishPreparedWorktrees', true),
      preparedWorktreeIdleMinutes: scm.get('preparedWorktreeIdleMinutes', 30),
      promptForIndependentWorkspaceTrust: scm.get('promptForIndependentWorkspaceTrust', true),
      mergePostStatusUpdates: scm.get('mergePostStatusUpdates', false),
      mergeAutoFixCi: scm.get('mergeAutoFixCi', true),
      mergeAutoFixConflicts: scm.get('mergeAutoFixConflicts', false),
      mergeConflictRunner: scm.get('mergeConflictRunner', 'ollama'),
      ollamaConflictModel: scm.get('ollamaConflictModel', 'gemma4:26b'),
      gptWebMode: scm.get('gptWebMode', 'thinking'),
      gptWebThinkingEffort: scm.get('gptWebThinkingEffort', 'maximum'),
      mergeAutoFixCiMethod: scm.get('mergeAutoFixCiMethod', "web"),
      singleRepositoryPerWindow: scm.get('singleRepositoryPerWindow', true),
      prWarningHighlights: scm.get('prWarningHighlights', false),
      pullRequestRefreshIntervalSeconds: scm.get('pullRequestRefreshIntervalSeconds', 120),
      filterSyncCommitSummaries: scm.get('filterSyncCommitSummaries', true),
      squashOmitBulletsForEmojiTitles: scm.get('squashOmitBulletsForEmojiTitles', false),
      squashTrailerSeparatorStyle: scm.get('squashTrailerSeparatorStyle', "underscores"),
      mergePostSummaries: scm.get('mergePostSummaries', false),
      kefaniaAutoShareCodexChat: scm.get('kefaniaAutoShareCodexChat', false),
      kefaniaUseThemeColors: scm.get('kefaniaUseThemeColors', true),
      chatgptReviewProjectUrl: scm.get('chatgptReviewProjectUrl', ""),
      ponyReviewVerify: scm.get('ponyReviewVerify', false),
      ponyReviewCouncil: scm.get('ponyReviewCouncil', false),
      ponyReviewRemoteChecks: scm.get('ponyReviewRemoteChecks', false),
      ponyReviewLinkedContext: scm.get('ponyReviewLinkedContext', false),
      ponyReviewFeedback: scm.get('ponyReviewFeedback', false),
      ponyReviewMaxTurns: scm.get('ponyReviewMaxTurns', 300),
      ponyReviewDeadlineMinutes: scm.get('ponyReviewDeadlineMinutes', 120),
      ponyReviewPublication: scm.get('ponyReviewPublication', 'confirm'),
      spellcheckDateFormat: scm.get('spellcheckDateFormat', "preserve"),
      aiReviewModel: scm.get('aiReviewModel', 'qwen2.5-coder:7b'),
      durableBackgroundCommits: scm.get('durableBackgroundCommits', false),
      compactWindowButton: scm.get('compactWindowButton', true),
      newWorkspaceWindowButton: scm.get('newWorkspaceWindowButton', true),
      windowHeading: scm.get('windowHeading', ''),
      windowName: scm.get('windowName', ''),
      windowShowModifiedStatus: scm.get('windowShowModifiedStatus', true),
      windowShowPushingStatus: scm.get('windowShowPushingStatus', true),
      openPanelOnStartup,
      automaticAppRepair: scm.get('automaticAppRepair', true),
      messagePlaceholder: scm.get('messagePlaceholder', 'Message'),
      commitButtonLabel: scm.get('commitButtonLabel', 'Send'),
      commitAndSendButtonLabel: scm.get('commitAndSendButtonLabel', 'Send'),
      hideIncomingSyncArrow: scm.get('hideIncomingSyncArrow', false),
      hideOutgoingSyncArrow: scm.get('hideOutgoingSyncArrow', false),
      incomingSyncLabel: scm.get('incomingSyncLabel', ''),
      outgoingSyncLabel: scm.get('outgoingSyncLabel', ''),
      autoPublishNewBranches: scm.get('autoPublishNewBranches', false),
      automaticBranchCleanup: scm.get('automaticBranchCleanup', true),
      automaticWorkspaceCleanup: scm.get('automaticWorkspaceCleanup', true),
      gitGraphRelativeDates: scm.get('gitGraphRelativeDates', false),
      cloudRepositorySync: scm.get('cloudRepositorySync', false),
      codexKeepAwake: scm.get('codexKeepAwake', true),
      codexContinueAtReset: scm.get('codexContinueAtReset', false),
      pullRequestAutoRefresh: scm.get('pullRequestAutoRefresh', true),
      pullRequestQuickMerge: scm.get('pullRequestQuickMerge', true),
      autoPublishPullRequests: scm.get('autoPublishPullRequests', true),
      mergeAutoRefresh: scm.get('mergeAutoRefresh', true),
      mergeRefreshIntervalSeconds: scm.get('mergeRefreshIntervalSeconds', 120),
      githubRateLimitCooldownSeconds: scm.get('githubRateLimitCooldownSeconds', 900),
      mergeTimelineTimestampMode: scm.get('mergeTimelineTimestampMode', 'hidden'),
      mergeShowPrCommits: scm.get('mergeShowPrCommits', true),
      mergeSidebarWidthPercent: scm.get('mergeSidebarWidthPercent', 37),
      mergeTimelineHeightPercent: scm.get('mergeTimelineHeightPercent', 34),
      kefaniaShowCloseButton: scm.get('kefaniaShowCloseButton', true),
      kefaniaCloseAfterMerge: scm.get('kefaniaCloseAfterMerge', false),
      kefaniaCloseButtonPosition: kefaniaClosePosition(scm),
      chatgptProjectUrl: scm.get('chatgptProjectUrl', '')
    },
    appUpdateSettings: {
      mode: vscode.workspace.getConfiguration('update').get('mode', 'default')
    },
    extensionUpdateSettings: {
      autoCheckUpdates: vscode.workspace.getConfiguration('extensions').get('autoCheckUpdates', true),
      autoUpdate: ![false, 'off'].includes(vscode.workspace.getConfiguration('extensions').get('autoUpdate', 'on'))
    },
    editorSettings: {
      'inlineSuggest.enabled': vscode.workspace.getConfiguration('editor').get('inlineSuggest.enabled', true)
    },
    workbenchNotificationSettings: {
      position: vscode.workspace.getConfiguration('workbench.notifications').get('position', 'bottom-left')
    },
    gitSettings: {
      postCommitCommand: getPushAfterCommit(vscode, vscode.workspace.workspaceFolders?.[0]?.uri) ? 'push' : 'none'
    }
  };
  const child = spawn(python, [
    script, '--no-browser', '--vscode-settings', JSON.stringify(currentSettings),
    '--parent-pid', String(process.pid),
    ...(context.globalStorageUri?.fsPath ? [
      `--keybindings-file=${path.join(path.dirname(path.dirname(context.globalStorageUri.fsPath)), 'keybindings.json')}`
    ] : []),
    ...persistedSettingsSessionArgs(context)
  ], {
    // This server survives extension repairs; its cwd must not be a replaceable install folder.
    windowsHide: true,
    cwd: os.homedir(),
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  configuratorProcess = child;
  configuratorURL = undefined;
  pendingSettingsOpen = openBrowserWhenReady ? { welcome } : undefined;
  let output = '';
  let stderr = '';
  let rebuildReloadRequested = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    output += chunk;
    let newline;
    while ((newline = output.indexOf('\n')) !== -1) {
      const line = output.slice(0, newline);
      output = output.slice(newline + 1);
      try {
        const message = JSON.parse(line);
        if (message.codexPermissions === true) {
          void vscode.commands.executeCommand('sweetiebot.codex.openPermissions').catch(error => vscode.window.showErrorMessage(error.message));
          continue;
        }
        if (message.rebuildComplete === true) {
          if (rebuildReloadRequested || configuratorProcess !== child) continue;
          rebuildReloadRequested = true;
          if (message.restartRequired === true) {
            // A renderer reload cannot activate the main-process browser patch.
            // Keep the settings page open with the full restart instructions.
            void Promise.resolve(vscode.window.showInformationMessage(
              'Sweetiebot rebuilt. Fully quit VS Code (Cmd+Q), then reopen it to apply browser session changes. Reload Window is not sufficient.'
            )).finally(() => { rebuildReloadRequested = false; });
            continue;
          }
          void (async () => {
            await stopSettingsServer();
            invalidateUserExtensionCache(context);
            await vscode.commands.executeCommand('workbench.action.reloadWindow');
          })().catch(error => {
            rebuildReloadRequested = false;
            vscode.window.showErrorMessage(`Rebuild completed, but this window could not reload: ${error.message}`);
          });
          continue;
        }
        const settingUpdates = [];
        if (message.workspaceSearch) {
          const cfg = vscode.workspace.getConfiguration(CONFIG_ROOT);
          settingUpdates.push(...Object.entries(message.workspaceSearch).map(([key, value]) =>
            cfg.update(key, value, vscode.ConfigurationTarget.Global)
          ));
        }
        if (message.vscodeSettings) {
          const cfg = vscode.workspace.getConfiguration('sweetiebot');
          settingUpdates.push(...Object.entries(message.vscodeSettings).map(([key, value]) =>
            cfg.update(key, value, vscode.ConfigurationTarget.Global)
          ));
        }
        for (const [group, root] of [
          ['appUpdateSettings', 'update'],
          ['extensionUpdateSettings', 'extensions'],
          ['workbenchNotificationSettings', 'workbench.notifications'],
          ['editorSettings', 'editor']
        ]) {
          if (!message[group]) continue;
          const cfg = vscode.workspace.getConfiguration(root);
          settingUpdates.push(...Object.entries(message[group]).map(([key, value]) => {
            // New VS Code versions use on/off; older versions use booleans.
            let settingValue = value;
            if (root === 'extensions' && key === 'autoUpdate') {
              const current = cfg.get(key, 'on');
              if (current === 'on' || current === 'off') settingValue = value ? 'on' : 'off';
              else if (current === 'onlyEnabledExtensions' && value) settingValue = current;
            }
            return cfg.update(key, settingValue, vscode.ConfigurationTarget.Global);
          }));
        }
        if (typeof message.gitSettings?.postCommitCommand === 'string') {
          settingUpdates.push(vscode.commands.executeCommand(
            'sweetiebot.pushAfterCommit', undefined, message.gitSettings.postCommitCommand === 'push'
          ));
        }
        if (settingUpdates.length) {
          void Promise.all(settingUpdates).catch(error =>
            vscode.window.showErrorMessage(`Sweetiebot: Unable to apply settings: ${error.message}`)
          );
          continue;
        }
        if (configuratorURL) continue;
        const { url } = message;
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) continue;
        configuratorURL = url;
        void (context.workspaceState || context.globalState).update(SETTINGS_SESSION_URL_KEY, url);
        if (pendingSettingsOpen) {
          const { welcome } = pendingSettingsOpen;
          pendingSettingsOpen = undefined;
          void openSettingsBrowser(url, child, welcome).then(opened => {
            if (opened) {
              void context.globalState.update(SETTINGS_PAGE_OPENED_KEY, true);
              if (welcome) void context.globalState.update(WELCOME_SHOWN_KEY, true);
            }
          });
        }
      } catch { /* Ignore non-protocol output without displaying the private URL. */ }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const clear = () => {
    if (configuratorProcess !== child) return;
    configuratorProcess = undefined;
    configuratorURL = undefined;
    pendingSettingsOpen = undefined;
  };
  child.on('error', error => {
    clear();
    const launchError = pythonLaunchError(error);
    vscode.window.showErrorMessage(`Sweetiebot: Unable to open settings: ${launchError.message}`);
  });
  child.on('exit', code => {
    clear();
    if (code && code !== 0) {
      vscode.window.showErrorMessage(
        `Sweetiebot: Settings exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : '.'}`
      );
    }
  });
}

async function openSettings(context, welcome = false) {
  if (!(await vscode.commands.getCommands(true)).includes(SETTINGS_BROWSER_COMMAND)) {
    vscode.window.showErrorMessage('Sweetiebot: Update VS Code to a version with the Integrated Browser to open settings.');
    return;
  }
  return ensureSettingsServer(context, true, welcome);
}

async function linkedGithubRepositories(query = '') {
  const session = await require('./github/session').githubSession(vscode);
  const needle = String(query || '').trim().toLowerCase();
  const repositories = [];

  for (let page = 1; page <= 20; page += 1) {
    const response = await fetch(
      `https://api.github.com/user/repos?visibility=all&affiliation=owner,collaborator,organization_member&sort=updated&per_page=100&page=${page}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${session.accessToken}`,
          'X-GitHub-Api-Version': '2022-11-28'
        }
      }
    );
    if (!response.ok) {
      throw new Error(`GitHub repository search failed (${response.status}).`);
    }
    const pageItems = await response.json();
    if (!Array.isArray(pageItems)) break;
    for (const repo of pageItems) {
      const fullName = String(repo.full_name || '');
      if (!fullName || (needle && !fullName.toLowerCase().includes(needle))) continue;
      repositories.push({
        fullName,
        private: Boolean(repo.private),
        htmlUrl: String(repo.html_url || ''),
        permissions: repo.permissions || {}
      });
    }
    if (pageItems.length < 100) break;
  }

  return repositories;
}

async function searchLinkedGithubRepositories(query) {
  const supplied = typeof query === 'string';
  const search = supplied
    ? query
    : await vscode.window.showInputBox({
        prompt: 'Search repositories available through the linked GitHub account',
        placeHolder: 'owner/repository'
      });
  if (search === undefined) return [];
  const repositories = await linkedGithubRepositories(search);
  if (supplied) return repositories;

  if (!repositories.length) {
    vscode.window.showInformationMessage('No accessible GitHub repositories matched that search.');
    return [];
  }

  const pick = await vscode.window.showQuickPick(
    repositories.map(repo => ({
      label: repo.fullName,
      description: repo.private ? 'private' : 'public',
      repo
    })),
    { placeHolder: 'Repositories use the same linked GitHub authorization boundary.' }
  );
  if (pick?.repo?.htmlUrl) {
    await vscode.env.openExternal(vscode.Uri.parse(pick.repo.htmlUrl));
  }
  return repositories;
}

function settings() {
  const cfg = vscode.workspace.getConfiguration(CONFIG_ROOT);
  return {
    embeddingModel: cfg.get('embeddingModel', 'qwen3-embedding:0.6b'),
    askOllama: cfg.get('askOllama', false),
    chatModel: cfg.get('chatModel', '').trim(),
    placeholder: cfg.get('placeholder', 'Search your workspace…'),
    ollamaUrl: cfg.get('ollamaUrl', 'http://127.0.0.1:11434'),
    mode: cfg.get('mode', 'hybrid'),
    resultLimit: cfg.get('resultLimit', 100),
    maxFiles: cfg.get('maxFiles', 5000),
    maxFileSizeMB: cfg.get('maxFileSizeMB', 10),
    exclude: cfg.get('exclude', '**/{.git,node_modules,dist,build,out,target,.venv,venv,__pycache__,coverage}/**'),
    autoReindex: cfg.get('autoReindex', true)
  };
}

async function activate(context) {
  try {
    sanitizeGitEnvironment();
    stopWindowOwnership = await registerWindowOwnership(vscode, context);
  } catch (error) {
    void vscode.window.showErrorMessage('Sweetiebot could not activate this workspace. ' + error.message);
    throw error;
  }
  require('./privacy-audit').registerPrivacyAudit(vscode, context);
  const { componentPath } = require('./ui/component-path');
  require(componentPath('codex', 'sidebar')).registerExperimentalCodex(vscode, context);
  const standaloneScm = componentPath('scm');
  const enabled = key => () => vscode.workspace.isTrusted && !vscode.env.remoteName &&
    vscode.workspace.getConfiguration('sweetiebot').inspect?.(key)?.globalValue === true;
  let standaloneScmAvailable = false;
  const standaloneScmEnabled = enabled('experimentalStandaloneScm');
  try {
    require(componentPath('scm', 'extension')).activate(context, {
      assetUri: vscode.Uri.file(standaloneScm),
      companionRoot: __dirname,
      viewId: 'sweetiebot.standaloneScm',
      historyCommand: 'sweetiebot.openStandaloneHistory',
      historyScheme: 'sweetiebot-standalone-history',
      scmEnabled: standaloneScmEnabled,
      historyEnabled: enabled('experimentalStandaloneHistory'),
    });
    standaloneScmAvailable = true;
  } catch (error) {
    console.warn('Sweetiebot standalone SCM registration:', error.message);
  }
  registerEditorWorkspaceHandoff(vscode, context);
  await migrateLegacySettings(vscode);
  require('./search/ollama-scheduler').startModelPrewarm(vscode);
  require('./search/ollama-scheduler').registerIdleModelUnload(vscode, context);
  // Choose native persistent workspace browser storage before opening ChatGPT
  // tabs; never overwrite explicit user settings or erase existing drafts.
  try {
    await configureWorkspaceBrowserStorage(vscode);
  } catch (error) {
    console.warn('Sweetiebot could not configure workspace browser storage:', error.message);
  }
  registerCodexDraftCommands(vscode, context);
  require('./branches/development-launcher').registerDevelopmentLauncher(vscode, context);
  // The workbench reads branch preferences while SCM is opening, before the
  // remaining asynchronous startup work has finished.
  registerAutoCodexCommit(vscode, context);
  void require('./commits/staging-groups').registerStagingGroups(vscode, context, {
    standaloneEnabled: () => standaloneScmAvailable && standaloneScmEnabled(),
  })
    .catch(error => console.warn('Sweetiebot staging groups initialization:', error.message));
  registerGitGraphRelativeDates(vscode, context);
  void require('./branches/commit-drafts').registerCommitDrafts(vscode, context)
    .catch(error => console.warn('Sweetiebot commit draft restore:', error.message));
  registerCodexWorkspaceHandoff(vscode, context);
  registerCommitLimitCommand(vscode, context);
  registerSpellcheckPreviewCommand(vscode, context);
  registerFilenameSpellcheck(vscode, context);
  void registerCaseOnlyRenames(vscode, context).catch(error =>
    console.warn('Sweetiebot case-only rename initialization:', error.message));
  registerNativeSpellcheckBridge(vscode, context);
  registerChatgptCommitTitle(vscode, context);
  void registerPostCommitSpellcheckNotice(vscode, context).catch(error => {
    console.warn('Sweetiebot spellcheck notification initialization:', error.message);
  });
  // Register PR merge commands before compatibility aliases and awaited startup
  // work so a stale legacy command cannot leave contributed actions without handlers.
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.githubRateLimited', message => {
    const error = require('./github/rate-limit').rateLimitError({ status: 403, message });
    if (error) return require('./github/rate-limit').promptRateLimit(vscode, error, { context, retry: () => vscode.commands.executeCommand('pr.refreshList') });
  }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.repairMergeReview', () =>
    require('./merge/review-repair').repairMergeReview(vscode).catch(error => vscode.window.showErrorMessage(error.message))));
  registerPullRequestBatchCommand(vscode, context);
  registerChangeSummaryCommand(vscode, context);
  registerGitHubPullRequestActions(vscode, context);
  registerPonyReview(vscode, context);
  registerLegacyCommandAliases(vscode, context);
  registerNewWorkspaceCommand(vscode, context);
  registerExperimentWorkspaceCommand(vscode, context);
  registerSharedMain(vscode, context);
  // Register an active-window marker before any independent clone is eligible
  // for background pruning. Restricted Mode cannot create the marker.
  await registerManagedWindowActivity(vscode, context);
  await registerPushRecovery(vscode, context);
  registerCodexRefresh(vscode, context, stopSettingsServer);
  // Prime Git's repository state before opening the Source Control graph.
  // A late discovery receives the same refresh through Git's repository event.
  try {
    await registerGraphStartupRefresh(vscode, context);
  } catch (error) {
    console.warn('Sweetiebot Git graph initialization:', error.message);
  }
  // Hidden panel tabs can still be restored as the active container.
  // Select the user's SCM container explicitly once the workbench has started.
  if (vscode.workspace.getConfiguration('sweetiebot').get('openPanelOnStartup', true)) {
    await vscode.commands.executeCommand('workbench.view.scm');
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  }
  registerBranchCommands(vscode, context);
  void registerAutoPublish(vscode, context).catch(error => console.warn('Automatic branch publishing:', error.message));
  registerCodexCommitCommand(vscode, context);
  registerCommitShortcut(vscode, context);
  const showSensitiveReview = registerNativePushProtection(vscode, context, promisify(execFile));
  registerBackgroundCommit(vscode, context, showSensitiveReview);
  registerAiReviewReply(vscode, context);
  registerPullRequestCommand(vscode, context);
  // Schedule after activation completes so command execution never waits on
  // the activation promise that is currently registering its own handler.
  setImmediate(() => {
    void resumePRSession(vscode, context).catch(error =>
      vscode.window.showErrorMessage('Could not start the pull-request session: ' + error.message));
  });
  registerLocalPullRequestCommand(vscode, context);
  registerEditorActions(vscode, context);
  registerTerminalActions(vscode, context);
  registerOpenFileOnGitHub(vscode, context);
  registerBranchMaintenance(vscode, context);
  registerCloudRepoSync(vscode, context);
  registerWorkspaceCleanup(vscode, context);
  const index = new SearchIndex(context, settings);
  // Keep all ~/GitHub checkout directories out of VS Code's source-control roots.
  const githubIndex = new SearchIndex(context, settings, { githubFolder: path.join(os.homedir(), 'GitHub') });
  const provider = new WorkspaceSearchViewProvider(index, settings, githubIndex);
  context.subscriptions.push(provider);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, { webviewOptions: { retainContextWhenHidden: true } })
  );
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('sweetiebot.windowHeading') ||
        event.affectsConfiguration('sweetiebot.windowName') ||
        event.affectsConfiguration('sweetiebot.windowShowModifiedStatus') ||
        event.affectsConfiguration('sweetiebot.windowShowPushingStatus')) {
      syncWindowSettingsToConfigurator();
    }
    if (event.affectsConfiguration(`${CONFIG_ROOT}.placeholder`)) {
      provider.post({ type: 'placeholder', value: settings().placeholder });
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.openSettings', () => {
    return openSettings(context);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.openWelcome', () => {
    return openSettings(context, true);
  }));
  const hasOpenedSettings = context.globalState.get(SETTINGS_PAGE_OPENED_KEY, false);
  if (!hasOpenedSettings && !context.globalState.get(WELCOME_SHOWN_KEY, false)) {
    // First activation after installation: open the guided tour once, not on
    // every reload. Existing users who have opened Settings are unaffected.
    setImmediate(() => {
      void openSettings(context, true).catch(error =>
        vscode.window.showErrorMessage('Sweetiebot welcome tour: ' + error.message));
    });
  } else if (hasOpenedSettings) {
    void ensureSettingsServer(context, false);
  }
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.chatgpt.searchRepositories', query => {
    return searchLinkedGithubRepositories(query);
  }));

  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate(uri => index.markDirty(uri)),
    watcher.onDidChange(uri => index.markDirty(uri)),
    watcher.onDidDelete(uri => index.remove(uri))
  );

  void index.refreshAutomatically().catch(error => {
    console.error('Workspace Search startup index sync failed:', error);
  });

  let indexSyncRunning = false;
  const indexSyncTimer = setInterval(() => {
    if (indexSyncRunning || !settings().autoReindex) return;
    indexSyncRunning = true;
    void Promise.all([index.refreshAutomatically(), ...(githubIndex.loaded ? [githubIndex.refreshAutomatically()] : [])]).catch(error => {
      console.error('Workspace Search automatic index sync failed:', error);
    }).finally(() => {
      indexSyncRunning = false;
    });
  }, INDEX_SYNC_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(indexSyncTimer) });

  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.workspaceSearch.clearIndex', async () => {
    await Promise.all([index.clear(), githubIndex.clear()]);
    provider.lastResults = [];
    provider.post({ type: 'results', results: [], warning: '', mode: settings().mode });
    vscode.window.showInformationMessage('Workspace Search index cleared.');
  }));

}

async function deactivate() {
  try { await stopManagedWindowActivity(); }
  finally { await stopWindowOwnership?.(); }
  await stopSettingsServer();
}

module.exports = { activate, deactivate };
