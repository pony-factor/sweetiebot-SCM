'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { resolvePythonExecutable, pythonLaunchError } = require('../../ui/python-runtime');

const FILENAME_SPELLCHECK_TIMEOUT_MS = 370000;
const MAX_MANAGER_OUTPUT_BYTES = 4096;
const MAX_FILES = 80;

// A filename correction may fix words, never file-system structure or code punctuation.
function safeFilenameSuggestion(original, suggestion) {
  if (typeof original !== 'string' || typeof suggestion !== 'string'
      || !original || !suggestion || original === suggestion
      || original.startsWith('.') || suggestion.startsWith('.')
      || Buffer.byteLength(suggestion, 'utf8') > 255
      || /[\\/\x00-\x1f\x7f]/.test(suggestion) || /[\\/\x00-\x1f\x7f]/.test(original)
      || suggestion === '.' || suggestion === '..') return false;
  const split = name => {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  };
  const [before, extension] = split(original);
  const [after, correctedExtension] = split(suggestion);
  if (!before || !after || extension !== correctedExtension) return false;
  const wordPattern = /\p{L}+/gu;
  const wordsBefore = before.match(wordPattern) || [];
  const wordsAfter = after.match(wordPattern) || [];
  if (!wordsBefore.length || wordsBefore.length !== wordsAfter.length) return false;
  // Do not allow changes to separators, numbers, identifiers, or punctuation.
  if (before.replace(wordPattern, '#') !== after.replace(wordPattern, '#')) return false;
  if (wordsBefore.some((word, i) => word.length > 60 || wordsAfter[i].length > 60)) return false;
  return true;
}

function sourceUri(resource) {
  const candidate = resource?.resourceUri || resource?.uri || resource;
  return candidate?.fsPath && (!candidate.scheme || candidate.scheme === 'file') ? candidate : null;
}

function changedFileUris(repositories, resource) {
  const selected = sourceUri(resource);
  if (selected) return [selected];
  const files = [];
  for (const repository of repositories || []) {
    for (const group of ['workingTreeChanges', 'indexChanges', 'untrackedChanges', 'mergeChanges']) {
      for (const change of repository.state?.[group] || []) {
        const uri = sourceUri(change);
        if (uri) files.push(uri);
      }
    }
  }
  return [...new Map(files.map(uri => [path.resolve(uri.fsPath), uri])).values()].slice(0, MAX_FILES);
}

function repoForPath(repositories, filename) {
  const absolute = path.resolve(filename);
  return (repositories || []).find(repo => {
    const root = repo.rootUri?.fsPath;
    if (!root) return false;
    const relative = path.relative(path.resolve(root), absolute);
    return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
}

function runFilenameSpellcheck(filename, model, dependencies = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const timeout = setTimeout(() => fail(new Error(
      'Filename spellcheck timed out while waiting for the shared inference manager.'
    )), dependencies.timeoutMs ?? FILENAME_SPELLCHECK_TIMEOUT_MS);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) {
        child?.kill();
        reject(error);
      } else {
        resolve(value);
      }
    }
    function fail(error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }

    try {
      const python = dependencies.pythonExecutable || resolvePythonExecutable();
      const script = dependencies.script || path.resolve(__dirname, '../../ai-commit.py');
      child = (dependencies.spawnProcess || spawn)(python, [script, '--spellcheck-filename'], {
        cwd: path.dirname(filename),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(model ? {SCM_TOOLKIT_SPELLCHECK_MODEL: model} : {})
        }
      });
    } catch (error) {
      fail(pythonLaunchError(error));
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', data => {
      stdout += data;
      if (Buffer.byteLength(stdout, 'utf8') > MAX_MANAGER_OUTPUT_BYTES) {
        fail(new Error('Filename spellcheck returned an oversized response.'));
      }
    });
    child.stderr.on('data', data => {
      if (stderr.length < MAX_MANAGER_OUTPUT_BYTES) {
        stderr += String(data).slice(0, MAX_MANAGER_OUTPUT_BYTES - stderr.length);
      }
    });
    child.stdin.on('error', fail);
    child.on('error', error => fail(pythonLaunchError(error)));
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(stderr.trim() || 'Filename spellcheck failed.'));
        return;
      }
      try {
        const response = JSON.parse(stdout);
        if (!response || typeof response !== 'object' || Array.isArray(response)
            || Object.keys(response).length !== 1 || !Object.hasOwn(response, 'filename')
            || !(response.filename === null || typeof response.filename === 'string')) {
          throw new Error('Filename spellcheck returned an invalid manager response.');
        }
        finish(null, response.filename);
      } catch (error) {
        fail(error);
      }
    });
    child.stdin.end(JSON.stringify({filename: path.basename(filename)}));
  });
}

async function proposeFilename(filename, model, manager = runFilenameSpellcheck) {
  const name = path.basename(filename);
  if (name.startsWith('.') || !/\p{L}/u.test(name)) return null;
  const corrected = await manager(filename, model);
  return safeFilenameSuggestion(name, corrected) ? corrected : null;
}

async function spellcheckFilenames(vscode, resource, dependencies = {}) {
  const repositories = dependencies.repositories || (await vscode.extensions.getExtension('vscode.git')?.activate())?.getAPI(1)?.repositories || [];
  const uris = changedFileUris(repositories, resource);
  if (!uris.length) {
    vscode.window.showInformationMessage('No changed filenames to spellcheck. Select a file or make a change first.');
    return [];
  }
  const model = dependencies.model;
  const proposals = [];
  const stat = dependencies.stat || (uri => vscode.workspace.fs.stat(uri));
  const suggest = dependencies.suggest || proposeFilename;
  const progress = async (_progress, cancellation) => {
    for (const uri of uris) {
      if (cancellation?.isCancellationRequested) break;
      const repo = repoForPath(repositories, uri.fsPath);
      if (!repo) continue;
      let info;
      try { info = await stat(uri); } catch { continue; }
      if (!(info.type & vscode.FileType.File) || (info.type & vscode.FileType.SymbolicLink)) continue;
      const root = await fs.realpath(repo.rootUri.fsPath).catch(() => null);
      const actual = await fs.realpath(uri.fsPath).catch(() => null);
      if (!root || !actual || !repoForPath([{rootUri: {fsPath: root}}], actual)) continue;
      const manager = dependencies.manager || ((file, configuredModel) => runFilenameSpellcheck(
        file, configuredModel, {script: dependencies.script}
      ));
      const corrected = await suggest(uri.fsPath, model, manager);
      const before = path.basename(uri.fsPath);
      if (!safeFilenameSuggestion(before, corrected)) continue;
      const destination = path.join(path.dirname(uri.fsPath), corrected);
      try { await stat(vscode.Uri.file(destination)); continue; } catch (error) {
        if (error?.code && error.code !== 'ENOENT' && error.code !== 'FileNotFound') continue;
      }
      proposals.push({uri, destination, before, corrected,
        relative: path.relative(repo.rootUri.fsPath, uri.fsPath)});
    }
  };
  try {
    if (vscode.window.withProgress) {
      await vscode.window.withProgress({location: vscode.ProgressLocation.Notification,
        title: 'Spellchecking filenames with the shared inference manager', cancellable: true}, progress);
    } else await progress(null, null);
  } catch (error) {
    vscode.window.showErrorMessage('Filename spellcheck could not complete: ' + error.message);
    return [];
  }
  if (!proposals.length) {
    vscode.window.showInformationMessage('No safe filename spelling suggestions were found.');
    return [];
  }
  const selection = await vscode.window.showQuickPick(proposals.map(proposal => ({
    label: `${proposal.before} → ${proposal.corrected}`,
    description: path.dirname(proposal.relative),
    detail: 'Filename only; extension and folder unchanged',
    picked: true, proposal
  })), {
    canPickMany: true,
    placeHolder: 'Choose filename corrections to apply (nothing is renamed until confirmed)'
  });
  if (!selection?.length) return [];
  const accepted = selection.map(entry => entry.proposal);
  const targetSet = new Set(accepted.map(p => p.destination.toLowerCase()));
  if (targetSet.size !== accepted.length) {
    vscode.window.showErrorMessage('Multiple filenames would collide; review them separately.');
    return [];
  }
  const confirmation = await vscode.window.showWarningMessage(
    `Rename ${accepted.length} file(s)? Review any links and references affected by these filenames.`,
    {modal: true}, 'Rename files'
  );
  if (confirmation !== 'Rename files') return [];
  // Revalidate after the review; never overwrite files or move across directories.
  const edit = new vscode.WorkspaceEdit();
  for (const proposal of accepted) {
    if (!safeFilenameSuggestion(proposal.before, proposal.corrected)
        || path.dirname(proposal.destination) !== path.dirname(proposal.uri.fsPath)) return [];
    try {
      const source = await stat(proposal.uri);
      if (!(source.type & vscode.FileType.File) || (source.type & vscode.FileType.SymbolicLink)) return [];
      await stat(vscode.Uri.file(proposal.destination));
      vscode.window.showErrorMessage(`Filename already exists: ${proposal.corrected}`);
      return [];
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'FileNotFound') return [];
    }
    edit.renameFile(proposal.uri, vscode.Uri.file(proposal.destination), {overwrite: false});
  }
  if (!await vscode.workspace.applyEdit(edit)) {
    vscode.window.showErrorMessage('VS Code could not apply the reviewed filename changes.');
    return [];
  }
  vscode.window.showInformationMessage(`Renamed ${accepted.length} file(s). Review the changes before committing.`);
  return accepted;
}

function registerFilenameSpellcheck(vscode, context) {
  const script = vscode.Uri.joinPath(context.extensionUri, 'ai-commit.py').fsPath;
  context.subscriptions.push(vscode.commands.registerCommand('sweetiebot.spellcheckFilenames', resource =>
    spellcheckFilenames(vscode, resource, {script})));
}

module.exports = {
  safeFilenameSuggestion, sourceUri, changedFileUris, repoForPath,
  proposeFilename, runFilenameSpellcheck, spellcheckFilenames, registerFilenameSpellcheck
};
