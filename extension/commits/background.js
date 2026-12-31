'use strict';

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const { promisify } = require('node:util');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { resolvePythonExecutable, pythonLaunchError } = require('../ui/python-runtime');
const { warnMergedBranch } = require('../branches/merged-branch');
const { getPushAfterCommit, getDefaultPushAfterCommit, rememberPushEnabled, getWindowPushAfterCommit, windowPushPolicyPath, pushPolicyDirectory, writePushPolicy } = require('./push-preference');

function enqueue(script, cwd, request, action = '--enqueue') {
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonExecutable(), [script, action], {
      windowsHide: true,
      cwd, stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '';
    const timeout = setTimeout(() => {
      // Do not kill a child after it may have durably accepted the job.
      reject(new Error('Background commit acknowledgement timed out. Check the saved job before retrying.'));
    }, 30000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.stdin.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('error', error => { clearTimeout(timeout); reject(pythonLaunchError(error)); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) return reject(new Error(stderr.trim() || 'Could not queue the background commit.'));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function normalizeStage(script, cwd, preserveWhitespace = false) {
  return new Promise((resolve, reject) => {
    // Staged content is normalized before its final diff and limit inspection.
    const args = [script, '--prepare-stage', ...(preserveWhitespace ? ['--preserve-whitespace'] : [])];
    execFile(resolvePythonExecutable(), args, {
      windowsHide: true,
      cwd, timeout: 120000
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr?.trim() || pythonLaunchError(error).message));
        return;
      }
      try {
        const { stagedTree, whitespaceOnly } = JSON.parse(stdout);
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(stagedTree ?? '')) {
          throw new Error('Could not verify the normalized staged tree.');
        }
        resolve(whitespaceOnly ? null : stagedTree);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function inspectGroup(vscode, root, tree) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-group-check-'));
  try {
    const indexFile = path.join(directory, 'index');
    await promisify(execFile)('git', ['read-tree', tree], {
      windowsHide: true,
      cwd: root.fsPath, env: { ...process.env, GIT_INDEX_FILE: indexFile }, timeout: 120000
    });
    return await vscode.commands.executeCommand('sweetiebot.checkCommitLimits', root, {
      captureTree: true, indexFile
    });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

function readStatus(script, cwd, branch, publicationOnly = false) {
  return new Promise(resolve => {
    const args = publicationOnly ? ['--publication-review-status'] :
      branch === undefined ? ['--status'] : ['--pr-status', branch];
    execFile(resolvePythonExecutable(), [script, ...args], { windowsHide: true, cwd, timeout: 10000 },
      (error, stdout) => {
        try { resolve(error ? null : JSON.parse(stdout)); } catch { resolve(null); }
      });
  });
}

const readPublicationReviewStatus = (script, root) => readStatus(script, root, undefined, true);

function blockedNotification(root, status) {
  const uncommitted = status.hasLocalCommit === false;
  const retryAction = status.diffWarnings?.length ? 'Continue despite diff warnings' : uncommitted ? 'Retry captured commit' : 'Retry sync and push';
  const stopAction = uncommitted ? 'Dismiss failed commit' : 'Stop background push';
  const conflict = /merge conflicts?/i.test(status.error || '');
  const files = Array.isArray(status.conflictPaths) ? status.conflictPaths : [];
  const branch = status.branch?.replace(/^refs\/heads\//, '');
  const count = files.length ? ` in ${files.length} file${files.length === 1 ? '' : 's'}` : '';
  return {
    retryAction, stopAction,
    message: uncommitted
      ? `Sweetiebot: Commit paused. ${status.error || 'The local commit failed; your changes remain staged.'}`
      : conflict
      ? `Sweetiebot: Push blocked by merge conflicts${count}. Your local commit is preserved.`
      : `Sweetiebot: Commit & Push paused. ${status.error || 'The background job needs attention.'}`,
    action: conflict ? 'View conflicting files' : 'View details',
    detail: [
      'Repository: ' + root, ...(branch ? ['Branch: ' + branch] : []), '',
      ...(conflict ? ['Push blocked: local and remote changes conflict.', '',
        ...files.map(file => '  • ' + file), ...(files.length ? [''] : [])] : []),
      status.error || '', '',
      uncommitted
        ? 'Retry captured commit uses the original snapshot. Dismiss the failed commit to keep your staged changes and prepare a fresh attempt.'
        : status.diffWarnings?.length
        ? 'Continue despite diff warnings explicitly approves the captured commit.'
        : 'Retry sync and push after resolving the problem.',
      uncommitted
        ? 'No local commit was created. Dismissing preserves your files and staging.'
        : 'Stop background push keeps your local commit and stops this queued push.'
    ].join('\n')
  };
}

function registerBackgroundCommit(vscode, context, showSensitiveReview) {
  const script = vscode.Uri.joinPath(context.extensionUri, 'background-commit.py').fsPath;
  const resume = () => {
    const child = spawn(resolvePythonExecutable(), [script, '--resume'], {
      windowsHide: true,
      detached: true, stdio: 'ignore'
    });
    child.on('error', () => {});
    child.unref();
  };
  // Use separate checkout-specific files in each originating window. Old
  // jobs retain their recorded policy paths, including legacy window.json.
  const directory = pushPolicyDirectory(vscode, context);
  context.subscriptions.push(vscode.commands.registerCommand(
    'sweetiebot.pushAfterCommit', async (uri, enabled) => {
      const root = uri ? vscode.Uri.from(uri) : vscode.workspace.workspaceFolders?.[0]?.uri;
      if (enabled === 'override') return getWindowPushAfterCommit(vscode, root);
      if (!root?.fsPath) return false;
      if (typeof enabled === 'boolean') {
        const configuration = vscode.workspace.getConfiguration('sweetiebot');
        const preferences = configuration.get('repositoryPushPreferences', {}) ?? {};
        // Latch the default before replacing any legacy evidence of an opt-in.
        if (enabled || getDefaultPushAfterCommit(vscode)) {
          rememberPushEnabled(vscode);
          await context.globalState?.update?.('sweetiebot.lastPushAfterCommit', true);
        }
        await configuration.update('repositoryPushPreferences', { ...preferences, [root.fsPath]: enabled }, true);
        writePushPolicy(windowPushPolicyPath(vscode, root), enabled);
        for (const policyRoot of policyRoots.values()) refreshPushPolicy(policyRoot);
        await vscode.commands.executeCommand('setContext', 'sweetiebot.pushAfterCommit', { root: root.fsPath, enabled });
      }
      return getPushAfterCommit(vscode, root);
    }
  ));
  const policyRoots = new Map();
  const savePushPolicy = root => {
    if (root.scheme !== 'file') return undefined;
    const name = 'repository-' + createHash('sha256').update(root.fsPath).digest('hex') + '.json';
    const target = path.join(directory, name);
    policyRoots.set(root.fsPath, root);
    try {
      writePushPolicy(target, getPushAfterCommit(vscode, root));
    } catch (error) {
      // Do not retain a stale affirmative permission after a failed update.
      try { fs.unlinkSync(target); } catch {}
      throw error;
    }
    return { path: target, enabled: getPushAfterCommit(vscode, root) };
  };
  const refreshPushPolicy = root => {
    try { savePushPolicy(root); }
    catch (error) { void vscode.window.showErrorMessage('Could not save the Push checkbox state: ' + error.message); }
  };
  const configurationListener = vscode.workspace.onDidChangeConfiguration(event => {
    for (const root of policyRoots.values()) {
      if (event.affectsConfiguration('sweetiebot.repositoryPushPreferences')) refreshPushPolicy(root);
    }
  });
  context.subscriptions.push(configurationListener);
  const control = (root, action, jobId) => {
    // Dismiss the specific blocked job without resetting notification identity.
    if (action !== 'dismiss-merged') seen.delete(root);
    const child = spawn(resolvePythonExecutable(), [script, '--' + action, ...(jobId ? [jobId] : [])], {
      windowsHide: true,
      cwd: root, detached: true, stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', error => { void vscode.window.showErrorMessage(pythonLaunchError(error).message); });
    child.on('close', code => {
      if (code) void vscode.window.showErrorMessage(stderr.trim() || 'Could not update background job.');
    });
    child.unref();
  };
  const reviewPush = (uri, status, automatic = false, revisit = false) => {
    if (!status?.sensitivePushReview || !status.sensitivePushReviewAttempt) return false;
    const origin = gitApi?.repositories?.find(repository => repository.rootUri.fsPath === uri.fsPath);
    const expectedBranch = origin?.state.HEAD?.name;
    const expectedCommit = origin?.state.HEAD?.commit;
    const runControl = (action, job, value) => promisify(execFile)(resolvePythonExecutable(),
      [script, action, job, value], { windowsHide: true, cwd: uri.fsPath, timeout: 10000 });
    const retry = status.sensitivePushReviewJob ? async (approved, id) => {
      if (approved) await runControl('--retry-reviewed-push', status.sensitivePushReviewJob, id);
    } : undefined;
    const cancel = status.sensitivePushReviewBackground !== false &&
      status.sensitivePushBlockedAttempt === status.sensitivePushReviewAttempt ? () =>
      runControl('--cancel-reviewed-push', status.id, status.sensitivePushReviewAttempt) : undefined;
    return showSensitiveReview(uri, undefined, retry, {
      automatic, revisit, expectedId: status.sensitivePushReview, attempt: status.sensitivePushReviewAttempt, cancel,
      validate: async (id, attempt) => {
        const current = await readPublicationReviewStatus(script, uri.fsPath);
        const active = gitApi?.repositories?.find(repository => repository.rootUri.fsPath === uri.fsPath);
        if (origin && (!active || active.state.HEAD?.name !== expectedBranch ||
            active.state.HEAD?.commit !== expectedCommit)) return false;
        if (automatic && gitApi?.repositories.some(repository => repository.ui?.selected) && !active?.ui?.selected) {
          return false;
        }
        return current?.sensitivePushReview === id && current.sensitivePushReviewAttempt === attempt &&
          current.sensitivePushReviewJob === status.sensitivePushReviewJob;
      }
    });
  };
  if (showSensitiveReview) {
    context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.reviewSensitivePush',
      async (uri, options) => {
        if (options?.unavailable) return;
        const repositories = gitApi?.repositories || [];
        const selected = repositories.filter(repository => repository.ui?.selected);
        const root = uri ? vscode.Uri.from(uri.rootUri || uri) :
          (selected.length === 1 ? selected[0].rootUri :
            repositories.length === 1 ? repositories[0].rootUri :
              vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0].uri : undefined);
        if (root?.scheme !== 'file') return;
        const status = await readPublicationReviewStatus(script, root.fsPath);
        if (!status?.sensitivePushReview) {
          void vscode.window.showInformationMessage('No sensitive-content review applies to this checkout.');
          return;
        }
        if (await reviewPush(root, status) === false) {
          void vscode.window.showInformationMessage('The review changed or is open in another window.');
        }
      }));
  }
  let scanning = false, disposed = false;
  const seen = new Map();
  const ollamaWarnings = new Map();
  const sensitiveReports = new Map();
  const reviewMonitors = new Map();
  const explicitPushRequests = new Map();
  let gitApi;
  const attachReviewMonitor = repository => {
    const root = repository.rootUri.fsPath;
    if (reviewMonitors.has(root)) return;
    const monitor = {
      branch: repository.state.HEAD?.name, commit: repository.state.HEAD?.commit,
      ready: false, entering: true, seen: new Set(), selected: repository.ui?.selected
    };
    const update = () => {
      const branch = repository.state.HEAD?.name;
      const commit = repository.state.HEAD?.commit;
      const selected = repository.ui?.selected;
      if (selected && !monitor.selected) {
        for (const other of gitApi.repositories) {
          if (!other.ui?.selected) showSensitiveReview?.invalidate?.(other.rootUri.fsPath);
        }
      }
      if (monitor.branch !== branch) explicitPushRequests.delete(root);
      if (monitor.branch !== branch || (selected && !monitor.selected)) monitor.entering = true;
      if (monitor.branch !== branch || (monitor.selected && !selected &&
          gitApi.repositories.some(other => other !== repository && other.ui?.selected))) {
        monitor.ready = false;
        showSensitiveReview?.invalidate?.(root);
      } else if (monitor.commit !== commit) {
        showSensitiveReview?.reconcile?.(root);
      }
      const changed = monitor.branch !== branch || monitor.commit !== commit || monitor.selected !== selected;
      Object.assign(monitor, { branch, commit, selected });
      if (changed) void scan().catch(() => {});
    };
    monitor.update = update;
    monitor.listeners = [repository.state.onDidChange?.(update), repository.ui?.onDidChange?.(update)];
    reviewMonitors.set(root, monitor);
  };
  const detachReviewMonitor = root => {
    for (const listener of reviewMonitors.get(root)?.listeners ?? []) listener?.dispose();
    reviewMonitors.delete(root);
    explicitPushRequests.delete(root);
    showSensitiveReview?.invalidate?.(root);
  };
  let output;
  let scanOutput;
  const generation = new Map();
  const generationRevision = new Map();
  const pendingPushes = new Set();
  let pushing;
  const setPushPending = async (root, pending) => {
    if (pending) pendingPushes.add(root);
    else pendingPushes.delete(root);
    const value = pendingPushes.size > 0;
    if (value === pushing) return;
    await vscode.commands.executeCommand('setContext', 'sweetiebot.pushPending', value);
    pushing = value;
  };
  const showGeneration = root => {
    if (generation.has(root)) return;
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    // Keep this entry until generation ends so polling cannot reopen the toast.
    const timer = setTimeout(finish, 1000);
    generation.set(root, { finish, timer });
    void vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: 'Generating commit message asynchronously', cancellable: false
    }, () => pending).catch(() => {});
  };
  const closeGeneration = root => {
    const notice = generation.get(root);
    if (notice) {
      clearTimeout(notice.timer);
      notice.finish();
    }
    generation.delete(root);
  };
  const scan = async () => {
    if (scanning || disposed) return;
    scanning = true;
    try {
      const extension = vscode.extensions.getExtension('vscode.git');
      if (!extension) return;
      if (!gitApi) {
        const git = await extension.activate();
        if (disposed) return;
        gitApi = git.getAPI(1);
        for (const repository of gitApi.repositories || []) attachReviewMonitor(repository);
        if (gitApi.onDidOpenRepository) context.subscriptions.push(gitApi.onDidOpenRepository(repository => {
          attachReviewMonitor(repository);
          void scan().catch(() => {});
        }));
        if (gitApi.onDidCloseRepository) context.subscriptions.push(gitApi.onDidCloseRepository(repository =>
          detachReviewMonitor(repository.rootUri.fsPath)));
      }
      const repositories = gitApi.repositories || [];
      const roots = new Set(repositories.map(repository => repository.rootUri.fsPath));
      for (const root of pendingPushes) {
        if (!roots.has(root)) await setPushPending(root, false);
      }
      for (const root of ollamaWarnings.keys()) {
        if (!roots.has(root)) ollamaWarnings.delete(root);
      }
      for (const root of sensitiveReports.keys()) {
        if (!roots.has(root)) sensitiveReports.delete(root);
      }
      for (const root of reviewMonitors.keys()) {
        if (!roots.has(root)) detachReviewMonitor(root);
      }
      showSensitiveReview?.reconcileUntracked?.(roots);
      for (const repository of repositories) {
        const root = repository.rootUri.fsPath;
        attachReviewMonitor(repository);
        const monitor = reviewMonitors.get(root);
        monitor.update();
        if (!policyRoots.has(root)) refreshPushPolicy(repository.rootUri);
        const revision = generationRevision.get(root);
        const { branch, commit, selected } = monitor;
        const status = await readStatus(script, root);
        if (disposed) return;
        if (reviewMonitors.get(root) !== monitor || branch !== monitor.branch ||
            commit !== monitor.commit || selected !== monitor.selected) continue;
        if (!status) {
          showSensitiveReview?.reconcile?.(root);
          continue;
        }
        const attempt = status.sensitivePushReviewAttempt;
        const blocked = status.sensitivePushBlockedAttempt;
        // Ordinary polling offers new attempts only. A branch/repository entry
        // can also offer a persisted report proven current by the status helper.
        const anySelected = repositories.some(other => other.ui?.selected);
        const activeEntry = monitor.entering && branch && vscode.window.state?.focused !== false &&
          (selected || (!anySelected && repositories.length === 1));
        if (activeEntry) monitor.entering = false;
        const isBackgroundReview = status.sensitivePushReviewBackground ?? Boolean(status.sensitivePushReviewJob);
        const matchingJob = attempt === blocked &&
          (!status.branch || status.branch === branch || status.branch === 'refs/heads/' + branch);
        const relevant = attempt && status.sensitivePushReview && (!isBackgroundReview || matchingJob);
        const request = status.sensitivePushRequest;
        const explicit = request && explicitPushRequests.get(root) === request;
        const newlyBlocked = blocked && !monitor.seen.has(blocked) &&
          (request ? explicit : monitor.ready);
        monitor.ready = true;
        if (blocked) monitor.seen.add(blocked);
        showSensitiveReview?.reconcile?.(root, status.sensitivePushReview, attempt);
        if (showSensitiveReview && relevant && (activeEntry || (newlyBlocked && isBackgroundReview && matchingJob))) {
          if (!anySelected || selected) {
            if (explicit) explicitPushRequests.delete(root);
            void reviewPush(repository.rootUri, status, true, Boolean(activeEntry && !explicit)).catch(() => {});
          }
        }
        const reports = status.sensitiveScans ?? [];
        const knownReports = sensitiveReports.get(root);
        sensitiveReports.set(root, new Set(reports.map(report => report.id)));
        for (const report of knownReports ? reports.filter(item => !knownReports.has(item.id)) : []) {
          const count = report.findings.length;
          const summary = count
            ? `Sweetiebot reported ${count} sensitive-content finding${count === 1 ? '' : 's'} in the local commit.`
            : 'Sweetiebot could only scan part of the local commit for sensitive content.';
          void vscode.window.showWarningMessage(summary, 'View scan report').then(choice => {
            if (choice !== 'View scan report') return;
            if (!scanOutput) {
              scanOutput = vscode.window.createOutputChannel('Sensitive Content Scan');
              context.subscriptions.push(scanOutput);
            }
            scanOutput.appendLine(`Scanned ${report.filesScanned} changed files in ${report.commit}.`);
            for (const { rule, confidence, location, origin } of report.findings) {
              const { source, line, column, encoding, page } = location;
              const position = encoding === 'path' ? 'filename' : `line ${line}, column ${column}`;
              const decoded = encoding === 'plain' || encoding === 'path' ? '' : ` (${encoding})`;
              const detector = origin === 'contextual' ? 'local model, ' : '';
              const part = encoding.startsWith('embedded-') ? 'embedded image' : encoding.startsWith('image-') ? 'frame' : 'page';
              const media = page ? `${part} ${page}, ` : '';
              scanOutput.appendLine(`  Changed file ${source}, ${media}${position}${decoded} — ${rule} (${detector}${confidence} confidence)`);
            }
            for (const issue of report.issues) scanOutput.appendLine(`  Scan coverage: ${issue}`);
            scanOutput.appendLine('');
            scanOutput.show(true);
          });
        }
        if (status.ollamaWarning) {
          if (ollamaWarnings.get(root) !== status.ollamaWarning) {
            ollamaWarnings.set(root, status.ollamaWarning);
            // Inventory failures already have diagnostics and a commit-title fallback.
            if (status.ollamaWarning !== 'The shared inference manager could not read the local model inventory. Repair Sweetiebot.') {
              void vscode.window.showWarningMessage(status.ollamaWarning);
            }
          }
        } else {
          ollamaWarnings.delete(root);
        }
        if (revision === generationRevision.get(root)) {
          await setPushPending(root, status.pushPending === true);
          if (status.titleJobs?.length) showGeneration(root);
          else closeGeneration(root);
        }
        const previous = seen.get(root);
        seen.set(root, status.id ? status : undefined);
        if (status.recoverable) {
          if (!previous?.recoverable || previous.id !== status.id) resume();
        } else if (status.phase === 'blocked'
            && (previous?.phase !== 'blocked' || previous?.recoverable || previous?.id !== status.id)) {
          if (status.sensitivePushBlocked) continue;
          if (status.mergedBranch) {
            void warnMergedBranch(vscode, repository, status.mergedBranch).then(branch => {
              // Dismiss this specific old-branch push only after a new local
              // branch has been created. Preserve the old local commits.
              if (branch) control(root, 'dismiss-merged', status.id);
            }).catch(error => vscode.window.showErrorMessage(error.message));
            continue;
          }
          const notice = blockedNotification(root, status);
          void vscode.window.showErrorMessage(notice.message,
            notice.action, notice.retryAction, notice.stopAction).then(choice => {
              if (choice === notice.action) {
                if (!output) {
                  output = vscode.window.createOutputChannel('Commit & Push problems');
                  context.subscriptions.push(output);
                }
                output.appendLine(notice.detail + '\n');
                output.show(true);
              }
              if (choice === notice.retryAction) {
                if (status.diffWarnings?.length) control(root, 'approve-diff', status.id);
                else control(root, 'retry');
              }
              if (choice === notice.stopAction) control(root, 'cancel', status.id);
            });
        } else if (previous?.id && !status.id) {
          await repository.status();
        }
      }
    } finally { scanning = false; }
  };
  const timer = setInterval(() => { void scan().catch(() => {}); }, 10000);
  context.subscriptions.push({ dispose() {
    disposed = true;
    clearInterval(timer);
    for (const root of reviewMonitors.keys()) detachReviewMonitor(root);
    for (const root of generation.keys()) closeGeneration(root);
    pendingPushes.clear();
    explicitPushRequests.clear();
    void vscode.commands.executeCommand('setContext', 'sweetiebot.pushPending', false);
  } });
  void scan().catch(() => {}).finally(resume);
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.undoPendingCommit', async (uri, sha) => {
    const root = vscode.Uri.from(uri);
    if (root.scheme !== 'file' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha ?? '')) return false;
    const { undone } = await new Promise((resolve, reject) => {
      execFile(resolvePythonExecutable(), [script, '--undo-pending', sha],
        { windowsHide: true, cwd: root.fsPath, timeout: 30000 }, (error, stdout, stderr) => {
          if (error) return reject(new Error(stderr.trim() || error.message));
          try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
        });
    });
    if (undone) {
      const revision = (generationRevision.get(root.fsPath) || 0) + 1;
      generationRevision.set(root.fsPath, revision);
      const status = await readStatus(script, root.fsPath);
      if (status && generationRevision.get(root.fsPath) === revision) {
        await setPushPending(root.fsPath, status.pushPending === true);
        if (!status.titleJobs?.length) closeGeneration(root.fsPath);
      }
    }
    return undone;
  }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.queuePush', async (uri, options = {}) => {
    const root = vscode.Uri.from(uri?.rootUri ?? uri);
    if (root.scheme !== 'file') return { queued: false };
    // The durable worker validates the merged-PR guard immediately before push.
    const request = randomBytes(16).toString('hex');
    // Register before dispatch: the worker can block before either the first
    // queue poll or the command acknowledgement returns.
    explicitPushRequests.set(root.fsPath, request);
    const result = await enqueue(script, root.fsPath, { ...options, reviewRequest: request }, '--request-push');
    if (!result.reviewRetry && explicitPushRequests.get(root.fsPath) === request) {
      explicitPushRequests.delete(root.fsPath);
    }
    if (result.queued) {
      generationRevision.set(root.fsPath, (generationRevision.get(root.fsPath) || 0) + 1);
      if (result.reviewRetry) {
        void scan().catch(() => {});
      } else {
        await setPushPending(root.fsPath, true);
        void vscode.window.showInformationMessage(
          'Commit message generation is in progress. Your changes will be pushed as soon as it completes.');
      }
    }
    return result;
  }));
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.queueCommit', async (uri, options = {}) => {
    const root = vscode.Uri.from(uri?.rootUri ?? uri);
    if (root.scheme !== 'file') throw new Error('Background commits need a local repository.');
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension) throw new Error('The Git extension is unavailable.');
    const git = await extension.activate();
    const repository = git.getAPI(1).getRepository(root);
    if (!repository) throw new Error('The selected repository is unavailable.');
    const group = options.groupSelection;
    if (group && (options.all || options.paths)) throw new Error('Conflicting commit selections.');
    let expectedBranch = options.expectedBranch;
    if (options.onlyIfPending) {
      const branch = repository.state.HEAD?.name;
      if (!branch) return { queued: false };
      const status = await readStatus(script, root.fsPath, branch);
      if (!status) throw new Error('Could not check the background commit queue.');
      if (!status.id) return { queued: false };
      expectedBranch ??= branch;
    }
    const assertStandaloneCheckout = () => {
      if (!options.expectedHead && options.expectedPaths === undefined) return;
      const snapshot = require(require('../ui/component-path').componentPath('codex', 'scm')).repositorySnapshot(repository, root.fsPath);
      if (!snapshot || snapshot.head !== options.expectedHead || snapshot.branch !== expectedBranch) {
        throw new Error('The standalone checkout changed; review before committing.');
      }
      if (options.expectedPaths !== undefined && (!Array.isArray(options.expectedPaths) ||
          JSON.stringify(snapshot.paths) !== JSON.stringify(options.expectedPaths))) {
        throw new Error('Standalone worktree changes differ from the attributed turn; review before committing.');
      }
    };
    // Commit preflight uses local state; the worker guards remote publication.
    await repository.status();
    if (expectedBranch && repository.state.HEAD?.name !== expectedBranch) {
      throw new Error('The branch changed before automatic commit preparation.');
    }
    assertStandaloneCheckout();
    if (repository.state.mergeChanges.length) throw new Error('Resolve conflicts before queuing a commit.');
    const fastPlaceholder = !group && !String(options.message ?? '').trim() && !options.paths;
    const captureBranch = expectedBranch ?? repository.state.HEAD?.name;
    if (!group && (!repository.state.indexChanges.length || options.all)) {
      // Preparation reuses the fresh status and refreshes once after staging.
      await vscode.commands.executeCommand('sweetiebot.prepareCodexCommit', root, {
        all: options.all, statusFresh: true, ...(fastPlaceholder ? { deferStatus: true } : {})
      });
    }
    if (!fastPlaceholder && !repository.state.indexChanges.length) throw new Error('There are no changes to commit.');
    let snapshot = '';
    if (options.codex && options.codexCommitContext !== false && !String(options.message ?? '').trim()) {
      try {
        const codex = vscode.extensions.getExtension('openai.chatgpt');
        if (codex && !codex.isActive) await codex.activate();
        if ((await vscode.commands.getCommands(true)).includes('sweetiebot.readCodexContext')) {
          snapshot = await vscode.commands.executeCommand('sweetiebot.readCodexContext');
        }
      } catch { /* Chat context is optional; the staged tree remains authoritative. */ }
    }
    const configuration = vscode.workspace.getConfiguration('git', root);
    let result;
    const makeRequest = () => {
      // Keep the resource-scoped publication policy for both paths.
      const policy = options.followPushCheckbox === true || options.push === undefined
        ? savePushPolicy(root) : undefined;
      return {
        ...(policy ? { pushPolicy: policy.path, windowPushPolicy: windowPushPolicyPath(vscode, root) } : {}),
        message: options.message ?? '', context: typeof snapshot === 'string' ? snapshot.slice(-6000) : '',
        trailer: options.trailer ?? '', push: policy?.enabled ?? options.push ?? getPushAfterCommit(vscode, root),
        sign: options.sign ?? configuration.get('enableCommitSigning') === true,
        signoff: options.signoff ?? configuration.get('alwaysSignOff') === true,
        noVerify: options.noVerify === true,
        ...(expectedBranch ? {expectedBranch} : {}),
        ...(options.expectedHead ? {expectedHead: options.expectedHead} : {}),
        ...(options.expectedPaths !== undefined ? {expectedPaths: options.expectedPaths} : {}),
        ...(options.paths ? {paths: options.paths} : {}), description: options.description ?? '',
        skipSpellcheck: options.skipSpellcheck === true,
        remote: vscode.workspace.getConfiguration('sweetiebot', root).get('remote', 'origin')
      };
    };
    if (fastPlaceholder) {
      if (options.expectedHead) { await repository.status(); assertStandaloneCheckout(); }
      result = await enqueue(script, root.fsPath, {
        ...makeRequest(), deferDiffInspection: true, expectedBranch: captureBranch
      });
      if (result.requireFullPreflight) {
        result = undefined;
        expectedBranch = captureBranch;
      }
    }
    // Normalize first, then inspect the exact staged content that will be
    // committed. Concurrent staging requires another normalization/inspection
    // pair; no approval can be reused across distinct trees.
    for (let attempt = 0; !result && attempt < 3; attempt++) {
      const preparedGroup = group
        ? await enqueue(script, root.fsPath, { ...group, preserveWhitespace: options.skipSpellcheck === true }, '--prepare-group') : undefined;
      const normalizedTree = preparedGroup?.tree ?? await normalizeStage(script, root.fsPath, options.skipSpellcheck === true);
      if (normalizedTree === null) {
        result = { cancelled: true, reason: 'whitespace-normalized' };
        break;
      }
      const limits = preparedGroup
        ? await inspectGroup(vscode, root, normalizedTree)
        : await vscode.commands.executeCommand('sweetiebot.checkCommitLimits', root, { captureTree: true });
      if (limits?.approved !== true || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(limits.stagedTree ?? '')) {
        return { cancelled: true };
      }
      if (limits.stagedTree !== normalizedTree || (preparedGroup && limits.validatedSnapshot?.parent !== preparedGroup.parent)) {
        if (group) throw new Error('The selected staging group changed; review and retry.');
        if (attempt === 2) {
          throw new Error('Staged files changed repeatedly during normalization. Review and retry.');
        }
        await repository.status();
        if (repository.state.mergeChanges.length) {
          throw new Error('Resolve conflicts before queuing a commit.');
        }
        continue;
      }
      if (expectedBranch) {
        await repository.status();
        if (repository.state.HEAD?.name !== expectedBranch) {
          throw new Error('The branch changed before automatic commit enqueue.');
        }
        assertStandaloneCheckout();
      }
      try {
        const request = makeRequest();
        result = await enqueue(script, root.fsPath, {
          ...request, expectedTree: limits.stagedTree,
          normalizedTree, validatedSnapshot: limits.validatedSnapshot,
          ...(preparedGroup ? {groupSelection: preparedGroup} : {})
        });
        if (result.queued === false && !result.cancelled) {
          if (group) throw new Error('The selected group must be split into smaller staging groups before committing.');
          // The worker declined after a validated preflight. The direct Git
          // path can reuse approval only if the staged tree is still identical.
          const pushOverride = request.pushPolicy ? getPushAfterCommit(vscode, root) : undefined;
          return {
            ...result, preflightApproved: true, stagedTree: limits.stagedTree,
            ...(pushOverride !== undefined
              ? { pushAfterCommit: pushOverride && Boolean(repository.state.remotes?.length) }
              : {})
          };
        }
        break;
      } catch (error) {
        // This specific Python failure happens before it writes a job journal
        // or creates a commit. Do not retry timeouts or uncertain Git errors:
        // those may have already created a durable local commit.
        if (group || !String(error?.message ?? '').startsWith(
          'Staged changes changed after the commit-size check.'
        )) throw error;
        if (attempt === 2) {
          throw new Error('Staged files changed repeatedly during commit validation. Review and retry.');
        }
        await repository.status();
        if (repository.state.mergeChanges.length) {
          throw new Error('Resolve conflicts before queuing a commit.');
        }
      }
    }
    if (result.reason === 'whitespace-normalized') {
      void vscode.window.showInformationMessage(
        'Sweetiebot normalized whitespace and line endings. The files now match the last commit.'
      );
      await repository.status();
    }
    if (result.queued) {
      generationRevision.set(root.fsPath, (generationRevision.get(root.fsPath) || 0) + 1);
      if (options.followPushCheckbox === true || options.push === undefined
          ? getPushAfterCommit(vscode, root)
          : options.push) {
        await setPushPending(root.fsPath, true);
      }
      // The durable commit is already recorded; repaint without blocking acknowledgement.
      void Promise.resolve().then(() => repository.status()).catch(() => {});
      if (!String(options.message ?? '').trim()) showGeneration(root.fsPath);
    }
    return result;
  }));
}

module.exports = { enqueue, normalizeStage, readStatus, readPublicationReviewStatus, blockedNotification, registerBackgroundCommit };
