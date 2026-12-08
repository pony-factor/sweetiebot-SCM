'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { connectLindseyResolver } = require('./lindsey-resolver-auth');
const { validateDecisions } = require('./resolution-commits');
const { confirmSync } = require('./sync-confirmation');
const { prepareSyncLayout } = require('./sync-layout');

const exec = promisify(execFile);
const sha256 = data => createHash('sha256').update(data).digest('hex');
const git = async (cwd, args) => (await exec('git', args, {
  cwd, timeout: 15000, maxBuffer: 1024 * 1024
})).stdout.trim();

function lindseyScript(repoRoot, folders = [], configured = process.env.LINDSEY_SYNC_REPO,
  home = os.homedir()) {
  const candidates = [configured, path.join(path.dirname(repoRoot), 'lindsey-sync'),
    ...folders.map(folder => folder?.uri?.fsPath || folder?.fsPath || ''),
    path.join(home, 'GitHub', 'pony-factor', 'lindsey-sync'),
    path.join(home, 'GitHub', 'lindsey-sync')].filter(Boolean);
  for (const directory of candidates) {
    const script = path.resolve(directory, 'scripts', 'resolve-conflicts.js');
    if (existsSync(script)) return script;
  }
  throw new Error('Lindsey Sync is not available locally. Open the lindsey-sync repository in this VS Code workspace, keep it under ~/GitHub/pony-factor or ~/GitHub, put it beside this repository, or set LINDSEY_SYNC_REPO.');
}

async function checkLindseyResolver(vscode, root, repository) {
  const script = lindseyScript(root, vscode.workspace?.workspaceFolders || []);
  const { prepareConflictPreview } = await import(pathToFileURL(script).href);
  if (typeof prepareConflictPreview !== 'function') {
    throw Error('Update the local lindsey-sync checkout to a version that supports the saved Lindsey App connection.');
  }
  const requestResolution = await connectLindseyResolver(repository);
  return (repo, output) => prepareConflictPreview(repo, output, requestResolution);
}

function isConflictState(repository) {
  return Boolean(repository.state?.mergeChanges?.length);
}

function safeRelative(relative) {
  return typeof relative === 'string' && relative.length > 0 && relative.length <= 1024
    && !path.isAbsolute(relative) && !relative.includes('\\')
    && !relative.split('/').some(part => !part || part === '.' || part === '..' || part === '.git')
    && !/[\x00-\x1f]/.test(relative);
}
function inside(root, relative) {
  if (!safeRelative(relative)) throw new Error('Lindsey returned an unsafe file path.');
  const resolved = path.resolve(root, relative);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) {
    throw new Error('Lindsey returned a path outside the workspace.');
  }
  return resolved;
}

async function inspectPreview(repository, temporary, manifest, semanticPaths = []) {
  const root = repository.rootUri?.fsPath;
  if (!root || manifest?.version !== 1 || !Array.isArray(manifest.files)
      || !manifest.files.length || manifest.files.length > 512
      || !/^[a-f0-9]{40,64}$/i.test(manifest.head || '')) {
    throw new Error('Lindsey returned an invalid conflict preview.');
  }
  if ((await git(root, ['rev-parse', 'HEAD'])) !== manifest.head
      || (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])) !== manifest.branch) {
    throw new Error('The active branch advanced during conflict resolution. No changes were made.');
  }
  const seen = new Set(), files = [];
  for (const entry of manifest.files) {
    if (!safeRelative(entry?.path) || seen.has(entry.path)
        || !safeRelative(entry?.candidate) || entry.candidate.includes('/')
        || (entry.deleted !== undefined && typeof entry.deleted !== 'boolean')
        || !/^[a-f0-9]{64}$/i.test(entry.originalSha || '')) {
      throw new Error('Lindsey returned an invalid or duplicate conflict file.');
    }
    seen.add(entry.path);
    const target = inside(root, entry.path);
    const candidate = inside(temporary, entry.candidate);
    const stat = await fs.lstat(target);
    const proposalStat = await fs.lstat(candidate);
    if (!stat.isFile() || !proposalStat.isFile() || proposalStat.size > 256 * 1024 ||
        (entry.deleted && proposalStat.size !== 0)) {
      throw new Error('Conflict resolution only supports regular text files up to 256 KiB.');
    }
    if (!(await git(root, ['--literal-pathspecs', 'ls-files', '-u', '--', entry.path]))) {
      const staged = semanticPaths.includes(entry.path) &&
        await git(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', entry.path]);
      if (!staged || !/^100(?:644|755) [a-f0-9]{40,64} 0\t[^\0]+\0?$/.test(staged)) {
        throw new Error(entry.path + ' is not an unresolved conflict or approved semantic supporting file.');
      }
    }
    if (await fs.realpath(target) !== path.join(await fs.realpath(root), entry.path)) {
      throw Error('Proposal target must not traverse symlinks.');
    }
    const original = await fs.readFile(target);
    if (sha256(original) !== entry.originalSha) {
      throw new Error(entry.path + ' changed while Lindsey was preparing its proposal.');
    }
    const proposed = await fs.readFile(candidate);
    if (proposed.includes(0) || proposed.toString('utf8').includes('\uFFFD')) {
      throw new Error('Lindsey returned invalid text for ' + entry.path);
    }
    files.push({ path: entry.path, target, candidate, original, proposed, mode: stat.mode, deleted: entry.deleted });
  }
  return files;
}

async function applyPreview(repository, temporary, manifest, semanticPaths = []) {
  const files = await inspectPreview(repository, temporary, manifest, semanticPaths);
  const applied = [];
  try {
    for (const file of files) {
      if (sha256(await fs.readFile(file.target)) !== sha256(file.original)) {
        throw new Error(file.path + ' was edited during approval. No further proposals were applied.');
      }
      if (file.deleted) await fs.unlink(file.target);
      else await fs.writeFile(file.target, file.proposed);
      applied.push(file);
    }
  } catch (error) {
    for (const file of applied.reverse()) {
      if (file.deleted) await fs.writeFile(file.target, file.original, { flag: 'wx', mode: file.mode & 0o777 });
      else await fs.writeFile(file.target, file.original);
    }
    throw error;
  }
  await repository.status();
  return files.length;
}

async function generatePreview(vscode, repository, { sync = false, lindsey, run = exec, findScript = lindseyScript, semanticPaths = [] } = {}) {
  const root = repository.rootUri?.fsPath;
  if (!root) throw new Error('No local Git repository selected.');
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-lindsey-'));
  let receipt;
  try {
    let manifest;
    if (lindsey) {
      manifest = await lindsey(root, temporary, value => { receipt = value; });
    } else try {
      const script = findScript(root, vscode.workspace?.workspaceFolders || []);
      const { stdout } = await run(process.execPath,
        [script, '--repo', root, '--output', temporary], {
          cwd: root, timeout: 180000, maxBuffer: 1024 * 1024,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', GIT_TERMINAL_PROMPT: '0' }
        });
      manifest = JSON.parse(stdout);
    } catch (error) {
      // Never send provider output through the Git error formatter, which
      // mistakes the resolver's filename for an ordinary merge failure.
      // Only recognize fixed setup diagnostics; provider output stays private.
      const missingService = /Set LINDSEY_RESOLVE_SECRET|LINDSEY_RESOLVE_URL must be HTTPS/.test(String(error.stderr || ''));
      throw new Error(missingService
        ? 'Lindsey conflict resolution service is not configured. Configure LINDSEY_RESOLVE_URL and LINDSEY_RESOLVE_SECRET in the local VS Code environment, then retry. No resolutions were applied.'
        : 'Lindsey could not prepare conflict proposals. Check the local resolution service and retry. No resolutions were applied.');
    }
    if (manifest === undefined) return undefined;
    const files = await inspectPreview(repository, temporary, manifest, semanticPaths);
    const decisions = sync && manifest.decisions !== undefined ? validateDecisions(manifest.decisions) : undefined;
    if (decisions && (decisions.length !== files.length || decisions.some(decision => !files.some(file => file.path === decision.path)))) {
      throw Error('Each proposed conflict resolution needs its own decision.');
    }
    const showDiff = (file, options) => vscode.commands.executeCommand('vscode.diff',
      vscode.Uri.file(file.target), vscode.Uri.file(file.candidate),
      (file.deleted ? 'Lindsey proposes deleting: ' : 'Lindsey proposal: ') + file.path, options);
    if (sync) {
      const { left, right } = await prepareSyncLayout(vscode);
      if (!await confirmSync(vscode, right, files, decisions,
        file => showDiff(file, { viewColumn: left, preserveFocus: true, preview: true }), receipt?.closeBrowser,
        manifest.nonVerbatim)) return undefined;
    } else {
      for (const file of files) await showDiff(file);
      const action = 'Apply proposed resolutions';
      const approval = await vscode.window.showInformationMessage(
        'Review the Lindsey diff editors, then choose Apply proposed resolutions to write ' + files.length + ' working-tree file(s). Nothing will be staged, committed or pushed.', action);
      if (approval !== action) return undefined;
    }
    const applied = await applyPreview(repository, temporary, manifest, semanticPaths);
    if (sync) return { files: files.map(file => file.deleted
      ? { path: file.path, deleted: true } : { path: file.path, sha256: sha256(file.proposed) }),
      ...(decisions ? { decisions } : {}) };
    void vscode.window.showInformationMessage(
      'Applied Lindsey proposals to ' + applied + ' file(s). Review, stage and commit the results yourself.');
    return undefined;
  } finally {
    receipt?.dispose();
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

async function offerConflictRecoveryOptions(vscode, repository, propose = generatePreview) {
  const choice = await vscode.window.showQuickPick([
    { id: 'lindsey', label: '$(sparkle) Resolve with Lindsey', description: 'Preview AI proposals from a local lindsey-sync checkout' },
    { id: 'review', label: '$(diff) Review conflicts', description: 'Inspect conflicted files in Source Control' },
    { id: 'manual', label: '$(tools) Resolve manually', description: 'Open the merge editor' },
    { id: 'output', label: '$(output) Show Git output', description: 'Inspect Git diagnostics' },
    { id: 'cancel', label: '$(circle-slash) Cancel', description: 'Leave conflicts and files untouched' }
  ], { title: 'Merge conflicts need resolution', placeHolder: 'Choose a recovery action', ignoreFocusOut: true });
  if (choice?.id === 'lindsey') return propose(vscode, repository);
  if (choice?.id === 'output') return vscode.commands.executeCommand('git.showOutput');
  if (choice?.id === 'review' || choice?.id === 'manual') {
    await vscode.commands.executeCommand('workbench.view.scm');
    if (choice.id === 'manual') {
      const uri = repository.state?.mergeChanges?.[0]?.resourceUri;
      if (uri) try { await vscode.commands.executeCommand('git.openMergeEditor', uri); }
      catch { /* Keep Source Control open when the merge editor is unavailable. */ }
    }
  }
  return undefined;
}

module.exports = { isConflictState, lindseyScript, checkLindseyResolver, safeRelative, inspectPreview,
  applyPreview, generatePreview, offerConflictRecoveryOptions };
