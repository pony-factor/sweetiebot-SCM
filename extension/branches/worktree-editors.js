'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isAlive } = require('./workspace/prune');
const { relativeFile } = require('./editor-handoff');

const DIRTY_PREFIX = 'sweetiebot-dirty-editors-';
const TRANSFER_NOTICE = 'sweetiebot-worktree-transfer';

// Extension hosts are independent even when their windows share one worktree.
// Keep only path metadata in the worktree's own Git directory, which also
// distinguishes linked worktrees that share their repository's Git objects.
function registerWorktreeEditors(vscode, context) {
  const id = process.pid + '-' + randomUUID();
  const records = new Map();

  const publish = () => {
    const resources = [
      ...(vscode.workspace.textDocuments || []).filter(document => document.isDirty).map(document => document.uri),
      ...(vscode.workspace.notebookDocuments || []).filter(document => document.isDirty).map(document => document.uri),
      ...(vscode.window.tabGroups?.all || []).flatMap(group => group.tabs.filter(tab => tab.isDirty)
        .map(tab => tab.input?.modified || tab.input?.uri))
    ];
    for (const [root, record] of records) {
      const dirty = JSON.stringify([...new Set(resources.map(uri => relativeFile(root, uri)).filter(Boolean))].sort());
      if (dirty === record.dirty) continue;
      try {
        if (dirty === '[]') {
          fs.rmSync(record.file, { force: true });
        } else {
          // Publish a complete snapshot even when another host is mid-read.
          const temporary = record.file + '.tmp';
          try {
            fs.writeFileSync(temporary, dirty, { mode: 0o600, flag: 'wx' });
            fs.renameSync(temporary, record.file);
          } finally { fs.rmSync(temporary, { force: true }); }
        }
        record.dirty = dirty;
      } catch (error) {
        console.warn('Sweetiebot could not update shared worktree editor state:', error.message);
      }
    }
  };

  const remove = root => {
    const { file } = records.get(root);
    records.delete(root);
    try { fs.rmSync(file, { force: true }); }
    catch (error) { console.warn('Sweetiebot could not clear shared worktree editor state:', error.message); }
  };

  // Text/notebook change events identify edits. Tab changes also track custom
  // editors and restored dirty tabs, and save/close events clear their state.
  for (const event of [
    vscode.workspace.onDidOpenTextDocument, vscode.workspace.onDidChangeTextDocument,
    vscode.workspace.onDidSaveTextDocument, vscode.workspace.onDidCloseTextDocument,
    vscode.workspace.onDidOpenNotebookDocument, vscode.workspace.onDidChangeNotebookDocument,
    vscode.workspace.onDidSaveNotebookDocument, vscode.workspace.onDidCloseNotebookDocument,
    vscode.window.tabGroups?.onDidChangeTabs
  ]) {
    if (event) context.subscriptions.push(event(publish));
  }
  context.subscriptions.push({ dispose() { for (const root of records.keys()) remove(root); } });
  return locations => {
    for (const root of records.keys()) if (!locations.has(root)) remove(root);
    for (const [root, directory] of locations) {
      if (!records.has(root)) records.set(root, { file: path.join(directory, DIRTY_PREFIX + id), dirty: '[]' });
    }
    publish();
  };
}

function assertPeerEditorsSaved(directory, files) {
  if (!files.size) return;
  for (const name of fs.readdirSync(directory)) {
    const pid = Number(name.match(/^sweetiebot-dirty-editors-(\d+)-[a-f\d-]{36}$/)?.[1]);
    if (!pid || pid === process.pid) continue;
    const file = path.join(directory, name);
    if (!isAlive(pid)) {
      fs.rmSync(file, { force: true });
      continue;
    }
    let dirty;
    try { dirty = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (dirty.some(name => files.has(name))) {
      throw new Error('Another VS Code window has unsaved edits to files being moved. Save or discard those edits in that window, then try New Branch again.');
    }
  }
}

async function notifyTransferredWorktree(directory, files) {
  const target = path.join(directory, TRANSFER_NOTICE);
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(temporary, JSON.stringify({ pid: process.pid, files: [...files] }),
      { mode: 0o600, flag: 'wx' });
    await fs.promises.rename(temporary, target);
  } finally { await fs.promises.rm(temporary, { force: true }); }
}

async function refreshTransferredWorktree(vscode, root, directory) {
  const { pid, files } = JSON.parse(await fs.promises.readFile(path.join(directory, TRANSFER_NOTICE), 'utf8'));
  const groups = vscode.window.tabGroups;
  if (pid !== process.pid && groups?.all) {
    const transferred = new Set(files);
    const tabs = groups.all.flatMap(group => group.tabs);
    for (const tab of tabs) {
      const uri = tab.input?.modified || tab.input?.uri;
      const file = relativeFile(root, uri);
      if (tab.isDirty || !transferred.has(file)) continue;
      // VS Code can keep a clean editor open after external deletion.
      // Close only transferred files that no longer exist on this checkout
      // so their old buffers cannot recreate them when edited here.
      const missing = await fs.promises.lstat(path.join(root, file))
        .then(() => false, error => error.code === 'ENOENT');
      if (missing && !tab.isDirty && groups.all.some(group => group.tabs.includes(tab))) {
        await groups.close(tab, true);
      }
    }
  }

  const git = vscode.extensions?.getExtension('vscode.git')?.exports?.getAPI(1);
  const repository = git?.repositories.find(({ rootUri }) =>
    rootUri.scheme === 'file' && resolveRoot(rootUri.fsPath) === root);
  if (repository) await repository.status();
}

function resolveRoot(location) {
  try { return fs.realpathSync.native(location); }
  catch { return null; }
}

module.exports = { registerWorktreeEditors, assertPeerEditorsSaved, notifyTransferredWorktree,
  refreshTransferredWorktree, TRANSFER_NOTICE };
