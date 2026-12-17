'use strict';

const { readRepositoryGitSetting } = require('../../ui/git-settings');
const { getPushAfterCommit } = require('../push-preference');

const { spawn, execFile } = require('child_process');
const { resolvePythonExecutable, pythonLaunchError } = require('../../ui/python-runtime');
const { isCodex, withModel, collapse } = require('../../codex/attribution');

function generateMessage(script, cwd, context, reviewedContext, codexMetadata) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonExecutable(), [script], {
      cwd, stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    // Python enforces the configured timeout × attempts budget (up to 9000s).
    // Leave an extra minute for context collection and process shutdown.
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Local commit-message generation timed out. Ollama may be busy processing other requests.')); }, 9060000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.stdin.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('error', error => { clearTimeout(timeout); reject(pythonLaunchError(error)); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) return reject(new Error(stderr.trim() || 'Local commit-message generation failed.'));
      try {
        const message = JSON.parse(stdout).message;
        if (typeof message !== 'string' || !message.trim()) throw new Error('Local Ollama returned an empty commit message.');
        resolve(message);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ context, reviewedContext, codexMetadata }));
  });
}

function normalizeStagedWhitespace(script, cwd) {
  return new Promise((resolve, reject) => {
    execFile(resolvePythonExecutable(), [script, '--normalize-staged-whitespace'],
      { cwd, timeout: 30000 }, (error, _stdout, stderr) => {
        if (error) return reject(new Error(stderr?.trim() || pythonLaunchError(error).message));
        resolve();
      });
  });
}


const path = require('node:path');
const activeCodexCommits = new Set();

// Keyboard commands have no repository argument. Never guess when multiple SCM
// repositories are open and none can be identified from the active editor.
async function resolveCommitRepository(vscode, uri) {
  const gitExtension = vscode.extensions.getExtension('vscode.git');
  if (!gitExtension) throw new Error('The VS Code Git extension is unavailable.');
  const git = await gitExtension.activate();
  const api = git.getAPI(1);
  if (uri) {
    const root = vscode.Uri.from(uri?.rootUri ?? uri);
    const repository = api.getRepository(root);
    if (!repository) throw new Error('The selected Git repository is unavailable.');
    return repository;
  }
  const repositories = api.repositories || [];
  if (!repositories.length) throw new Error('No Git repository is open.');
  if (repositories.length === 1) return repositories[0];
  // A keyboard shortcut has no SCM repository argument. When a commit title
  // has already been drafted, prefer the repository that owns that draft,
  // even if an unrelated file is still the active editor.
  const withDrafts = repositories.filter(repository =>
    typeof repository.inputBox?.value === 'string' && repository.inputBox.value.trim()
  );
  const candidates = withDrafts.length ? withDrafts : repositories;
  if (candidates.length === 1) return candidates[0];
  const editorPath = vscode.window.activeTextEditor?.document?.uri?.fsPath;
  if (editorPath) {
    const matching = candidates.filter(repository => {
      const rootPath = repository.rootUri.fsPath;
      const relative = path.relative(rootPath, editorPath);
      return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
    }).sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length);
    if (matching.length) return matching[0];
  }
  const selections = candidates.map(repository => ({
    label: path.basename(repository.rootUri.fsPath),
    description: repository.rootUri.fsPath,
    repository
  }));
  const selection = await vscode.window.showQuickPick(selections, {
    title: 'Choose repository to commit',
    placeHolder: 'Choose the repository to commit'
  });
  return selection?.repository;
}

async function readCommitGitSetting(rootPath, name, fallback) {
  try {
    const stdout = await readRepositoryGitSetting(args => new Promise((resolve, reject) => {
      execFile('git', args, { cwd: rootPath, timeout: 5000 },
        (error, output) => error ? reject(error) : resolve(output));
    }), name);
    return stdout.trim() || fallback;
  } catch {
    return fallback;
  }
}

function coauthorTrailer(name, email) {
  if (typeof name !== 'string' || !name.trim() || name.length > 100
      || /[\x00-\x1f\x7f<>\u2028\u2029]/.test(name)
      || typeof email !== 'string' || email.length > 254
      || !/^[^\s<>@]+@[^\s<>@]+$/.test(email)) {
    throw new Error('Invalid co-author name or email in Sweetiebot settings.');
  }
  return 'Co-authored-by: ' + name + ' <' + email + '>';
}

function coauthorTrailerForModel(name, email, model) {
  return coauthorTrailer(isCodex(name, email) ? withModel(name, model) : name, email);
}

function withCoauthorTrailer(message, trailer) {
  return collapse(message, trailer);
}

// Read only the active Codex window's displayed model and effort; never
// request conversation text solely for co-author attribution.
async function activeCodexModel(vscode) {
  try {
    const extension = vscode.extensions.getExtension('openai.chatgpt');
    if (!extension) return undefined;
    if (!extension.isActive) await extension.activate();
    if (!(await vscode.commands.getCommands(true)).includes('sweetiebot.readCodexModel')) return undefined;
    const model = await vscode.commands.executeCommand('sweetiebot.readCodexModel');
    return model && typeof model === 'object' ? model : undefined;
  } catch { return undefined; }
}

function latestUserExcerpt(markdown) {
  if (typeof markdown !== 'string' || Buffer.byteLength(markdown) > 64 * 1024) return '';
  // Accept explicit role boundaries from Codex's native Markdown export only.
  // Ignoring fenced content avoids treating code examples as role markers.
  let role, pending = [], latest = [], fence;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0];
    if (marker) { if (!fence) fence = marker; else if (fence === marker) fence = undefined; continue; }
    if (fence) continue;
    const roleLine = /^\s*(?:\*\*(user|assistant|developer|system|tool):?\*\*\s*:?|#{1,6}\s+(user|assistant|developer|system|tool)\s*:?)\s*(.*)$/i.exec(line);
    if (roleLine) {
      if (role === 'user') latest = pending;
      role = (roleLine[1] || roleLine[2]).toLowerCase();
      pending = role === 'user' ? [roleLine[3]] : [];
    } else if (role === 'user') pending.push(line);
  }
  if (role === 'user') latest = pending;
  return latest.join('\n').trim();
}

function scanContextPreview(script, cwd, text) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonExecutable(), [script, '--preview-context'], {cwd,stdio:['pipe','pipe','ignore']});
    let output = '';
    const timer = setTimeout(() => {child.kill();reject(Error('Context preview timed out.'));},3000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {output += data; if (output.length > 4096) child.kill();});
    child.stdin.on('error',reject);
    child.on('error',error => {clearTimeout(timer);reject(error);});
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(Error('Could not safely prepare a context preview.'));
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({context:text}));
  });
}

async function reviewCommitContext(vscode, root, script, {scan = scanContextPreview} = {}) {
  try {
    if ((await readCommitGitSetting(root.fsPath,'sweetiebot.codex-commit-context','false')) !== 'true') return {};
    const codex = vscode.extensions.getExtension('openai.chatgpt');
    if (!codex) return {};
    if (!codex.isActive) await codex.activate();
    const commands = await vscode.commands.getCommands(true);
    if (!['sweetiebot.readCodexIdentity','sweetiebot.readCodexMarkdown','sweetiebot.codex.verifyCommitContext'].every(command => commands.includes(command))) return {};
    const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(identity?.threadId || '')) return {};
    const verify = () => vscode.commands.executeCommand('sweetiebot.codex.verifyCommitContext',
      { root:root.fsPath, threadId:identity.threadId });
    if (!await verify()) return {};
    const snapshot = await vscode.commands.executeCommand('sweetiebot.readCodexMarkdown', identity.threadId);
    const captured = Date.now();
    if (snapshot?.source?.uuid !== identity.threadId || !await verify()) return {};
    const latest = latestUserExcerpt(snapshot.text);
    if (!latest) return {};
    let preview = await scan(script, root.fsPath, latest);
    const include = 'Use Reviewed Excerpt', trim = 'Edit Excerpt', skip = 'Generate Without Chat';
    if (!preview?.context || Buffer.byteLength(preview.context) > 256) return {};
    for (let tries = 0; tries < 3; tries++) {
      const choice = await vscode.window.showInformationMessage('Include this excerpt in the local commit generator?', {
        modal:true, detail: preview.context + '\n\n' + (preview.redactions || 0) +
          ' sensitive line/path redaction(s). ' + (preview.truncated ? 'Excerpt shortened. ' : '') +
          'Automated redaction can miss sensitive details. Remove anything you do not want included.',
      },include,trim,skip);
      if (choice === include) {
        if (Date.now() - captured > 120000 || !await verify()
            || (await readCommitGitSetting(root.fsPath,'sweetiebot.codex-commit-context','false')) !== 'true') return {};
        return { threadId:identity.threadId, context: preview.context, reviewedContext: { capturedAt: captured,
          redactions: preview.redactions || 0, truncated: preview.truncated === true } };
      }
      if (choice !== trim) return {};
      const edited = await vscode.window.showInputBox({title:'Trim the Codex excerpt',value:preview.context.replace(/\n/g,' ')});
      if (typeof edited !== 'string' || !edited.trim()) return {};
      preview = await scan(script,root.fsPath,edited);
      if (!preview?.context || Buffer.byteLength(preview.context) > 256) return {};
    }
  } catch { /* Always allow staged-diff-only generation. */ }
  return {};
}

async function captureCommitContext(vscode, root, script, {allowText = false} = {}) {
  const reviewed = allowText ? await reviewCommitContext(vscode,root,script) : {};
  let metadata;
  try {
    const extension = vscode.extensions.getExtension('openai.chatgpt');
    if (extension && !extension.isActive) await extension.activate();
    if ((await vscode.commands.getCommands(true)).includes('sweetiebot.codex.readContextTelemetry')) {
      const status = await vscode.commands.executeCommand('sweetiebot.codex.readContextTelemetry');
      if (status?.checkout === root.fsPath && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(status.threadId || '')) {
        const label = value => typeof value === 'string' && /^[\w.\/:+-]{1,100}$/.test(value) ? value : null;
        metadata = {version:1, threadId:status.threadId, capturedAt:Date.now(),
          source:'verified-app-server-thread', model:label(status.model), effort:label(status.effort)};
      }
    }
  } catch { /* The staged diff is still usable without Codex metadata. */ }
  return { ...(metadata && reviewed.threadId && reviewed.threadId !== metadata.threadId ? {} : reviewed),
    metadata: metadata || {} };
}

async function commitWithCodex(vscode, uri, options = {}) {
  const repository = await resolveCommitRepository(vscode, uri);
  if (!repository) return { cancelled: true };
  const root = repository.rootUri;
  const lockKey = root.toString();
  if (activeCodexCommits.has(lockKey)) throw new Error('A Codex co-author commit is already in progress.');
  activeCodexCommits.add(lockKey);
  try {
    const configuredName = options.trailer === undefined
      ? await readCommitGitSetting(root.fsPath, 'sweetiebot.codex-coauthor-name', 'Codex')
      : null;
    const configuredEmail = options.trailer === undefined
      ? await readCommitGitSetting(root.fsPath, 'sweetiebot.codex-coauthor-email', 'noreply@openai.com')
      : null;
    let trailer = options.trailer === undefined
      ? coauthorTrailer(configuredName, configuredEmail)
      : options.trailer;
    // Validate even caller-provided trailers; no arbitrary commit-message injection.
    if (typeof trailer !== 'string' || !/^Co-authored-by: [^\r\n<>]+ <[^\s<>@\r\n]+@[^\s<>@\r\n]+>$/.test(trailer)) {
      throw new Error('Invalid Codex co-author trailer.');
    }
    const parts = /^Co-authored-by: (.+?) <([^<>]+)>$/.exec(trailer);
    const standalone = Object.prototype.hasOwnProperty.call(options, 'standaloneModel');
    if (isCodex(parts[1], parts[2])) {
      const model = standalone ? options.standaloneModel : await activeCodexModel(vscode);
      const provenance = !standalone && options.trailer === undefined && /^Codex$/i.test(parts[1]) ? 'Codex (Local)' : parts[1];
      trailer = coauthorTrailerForModel(provenance, parts[2], model);
    }
    const input = repository.inputBox;
    const originalMessage = options.message === undefined ? (input?.value ?? '') : options.message;
    if (typeof originalMessage !== 'string') throw new Error('The commit message must be text.');
    const useCodexContext = !standalone && (options.codexCommitContext === undefined
      ? (await readCommitGitSetting(root.fsPath, 'sweetiebot.codex-commit-context', 'false')) === 'true'
      : options.codexCommitContext === true);
    if (!originalMessage.trim() && !useCodexContext && !(standalone && options.allowGeneratedMessage === true)) {
      throw new Error('Enter a commit message before committing with Codex attribution.');
    }
    const push = getPushAfterCommit(vscode, root);
    const message = originalMessage.trim() ? withCoauthorTrailer(originalMessage, trailer) : '';
    return await vscode.commands.executeCommand('sweetiebot.queueCommit', root, {
      message, codex: !standalone, codexCommitContext: useCodexContext,
      trailer: message ? '' : trailer, push, followPushCheckbox: true,
      ...(options.expectedBranch ? { expectedBranch: options.expectedBranch } : {}),
      ...(options.expectedHead ? { expectedHead: options.expectedHead } : {}),
      ...(options.groupSelection ? { groupSelection: options.groupSelection } : {})
    });
  } finally {
    activeCodexCommits.delete(lockKey);
  }
}

function registerCodexCommitCommand(vscode, extensionContext) {
  extensionContext.subscriptions.push(vscode.commands.registerCommand('sweetiebot.showCommitContextDiagnostics', async () => {
    let snapshot;
    try {
      const codex = vscode.extensions.getExtension('openai.chatgpt');
      if (codex && !codex.isActive) await codex.activate();
      if ((await vscode.commands.getCommands(true)).includes('sweetiebot.codex.readContextTelemetry')) {
        snapshot = await vscode.commands.executeCommand('sweetiebot.codex.readContextTelemetry');
      }
    } catch { /* Older or unavailable extensions provide no session telemetry. */ }
    const format = value => Number.isSafeInteger(value) ? value.toLocaleString() : 'Unavailable';
    const time = value => Number.isSafeInteger(value) ? new Date(value).toISOString() : 'Unavailable';
    const configured = process.env.SCM_TOOLKIT_AI_NUM_CTX ?? '4096';
    const configuredNumCtx = /^\d+$/.test(configured) ? Number(configured) : null;
    const report = {
      codex: snapshot || { status:'unavailable', reason:'The active integration does not expose runtime telemetry.' },
      ollama: { configuredNumCtx: configuredNumCtx > 0 && Number.isSafeInteger(configuredNumCtx) ? configuredNumCtx : null,
        effectiveNumCtx: null },
    };
    const { codex } = report;
    await vscode.window.showInformationMessage('Sweetiebot commit context diagnostics', { modal: true, detail: [
      'Codex capacity: ' + format(codex.modelContextWindow),
      'Codex input tokens (last observed request): ' + format(codex.lastInputTokens),
      'Codex remaining tokens: Unavailable',
      'Usage source / observed at: ' + (codex.usageSource || 'Unavailable') + ' / ' + time(codex.usageObservedAt),
      'Codex reported model: ' + (codex.model || 'Unavailable') + ' (' + (codex.modelSource || 'no source') + ', ' + time(codex.modelObservedAt) + ')',
      'Codex compaction: ' + (codex.compaction || 'Unavailable') + ' (' + (codex.compactionSource || 'no source') + ', ' + time(codex.compactionObservedAt) + ')',
      ...(codex.threadId ? ['Codex session: ' + codex.threadId, 'Worktree: ' + codex.checkout] : []),
      ...(codex.reason ? [codex.reason] : []),
      '',
      'Ollama configured num_ctx: ' + format(report.ollama.configuredNumCtx),
      'Ollama effective num_ctx: Unavailable until an actual generation request is measured',
    ].join('\n') });
    return report;
  }));
  extensionContext.subscriptions.push(vscode.commands.registerCommand('sweetiebot.commitWithCodex', (uri, options) =>
    commitWithCodex(vscode, uri, options)
  ));
  extensionContext.subscriptions.push(vscode.commands.registerCommand('sweetiebot.commitWithMessage', async (uri, message) => {
    if (typeof message !== 'string' || !message.trim()) throw new Error('A commit message is required.');
    const root = vscode.Uri.from(uri?.rootUri ?? uri);
    // Manual attribution shares the queue while earlier titles are pending.
    // Keep the exact supplied message, including its co-author trailer.
    const queued = await vscode.commands.executeCommand('sweetiebot.queueCommit', root, {
      message, onlyIfPending: true
    });
    if (queued?.queued || queued?.cancelled) return queued;
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension) throw new Error('The VS Code Git extension is unavailable.');
    const git = await extension.activate();
    const repository = git.getAPI(1).getRepository(root);
    if (!repository) throw new Error('The selected Git repository is unavailable.');
    await repository.status();
    if (repository.state.mergeChanges.length) throw new Error('Resolve merge conflicts before committing.');
    if (!repository.state.indexChanges.length) throw new Error('There are no staged changes to commit.');
    const script = vscode.Uri.joinPath(extensionContext.extensionUri, 'local-codex-commit.py').fsPath;
    await normalizeStagedWhitespace(script, root.fsPath);
    const configuration = vscode.workspace.getConfiguration('git', root);
    // Pass the message directly to Git; never publish it to the SCM input.
    await repository.commit(message, {
      signCommit: configuration.get('enableCommitSigning') === true ? true : undefined,
      signoff: configuration.get('alwaysSignOff') === true
    });
    // The public Git API suppresses post-commit commands. Keep the Push
    // checkbox behavior by dispatching the normal push command afterward.
    if (getPushAfterCommit(vscode, root) && repository.state.remotes?.length) {
      await vscode.commands.executeCommand('git.push', root);
    }
    return { committed: true };
  }));
  extensionContext.subscriptions.push(vscode.commands.registerCommand('sweetiebot.prepareCodexCommit', async (uri, options = {}) => {
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension) throw new Error('The VS Code Git extension is unavailable.');
    const git = await extension.activate();
    const repository = git.getAPI(1).getRepository(vscode.Uri.from(uri?.rootUri ?? uri));
    if (!repository) throw new Error('The selected Git repository is unavailable.');
    // Queue callers have already refreshed the Git API. Standalone
    // preparation still refreshes, and staging refreshes again afterward.
    if (options.statusFresh !== true) await repository.status();
    if (repository.state.mergeChanges.length) throw new Error('Resolve merge conflicts before committing.');
    const all = options.all === true || options.all === 'tracked';
    if (repository.state.indexChanges.length && !all) return;
    if (!repository.state.workingTreeChanges.length && !repository.state.untrackedChanges.length) {
      if (repository.state.indexChanges.length) return;
      throw new Error('There are no changes to commit.');
    }
    // The Git API makes paths relative to the root, which becomes an invalid
    // empty pathspec when the root itself is passed. Stage the changed files.
    const configuration = vscode.workspace.getConfiguration('git', repository.rootUri);
    const trackedOnly = options.all === 'tracked'
      || (!all && configuration.get('smartCommitChanges', 'all') === 'tracked');
    const paths = [...repository.state.workingTreeChanges, ...(trackedOnly ? [] : repository.state.untrackedChanges)]
      .filter(change => !trackedOnly || change.status !== 7 /* Git Status.UNTRACKED */)
      .map(change => change.uri.fsPath);
    if (paths.length) await repository.add([...new Set(paths)]);
    // The durable worker validates the actual index, not a second SCM refresh.
    if (options.deferStatus === true) return;
    await repository.status();
    if (!repository.state.indexChanges.length) throw new Error('No changes were staged.');
  }));
  extensionContext.subscriptions.push(vscode.commands.registerCommand('sweetiebot.generateCodexCommitMessage', async uri => {
    const root = vscode.Uri.from(uri?.rootUri ?? uri);
    if (root.scheme !== 'file') throw new Error('Local commit generation requires a local repository.');
    return vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: 'Generating commit message', cancellable: false
    }, async () => {
      const script = vscode.Uri.joinPath(extensionContext.extensionUri, 'local-codex-commit.py').fsPath;
      const snapshot = await captureCommitContext(vscode,root,script,{allowText:true});
      return generateMessage(script,root.fsPath,snapshot.context || '',snapshot.reviewedContext,snapshot.metadata);
    });
  }));
}

module.exports = { captureCommitContext, reviewCommitContext, latestUserExcerpt, generateMessage, registerCodexCommitCommand, resolveCommitRepository, coauthorTrailer, coauthorTrailerForModel, readCommitGitSetting };
