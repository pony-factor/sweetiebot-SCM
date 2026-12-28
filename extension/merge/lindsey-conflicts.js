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
const { prepareChatGPTSyncPreview } = require('./sync-chatgpt');

const exec = promisify(execFile);
const sha256 = data => createHash('sha256').update(data).digest('hex');
const maxBlobBytes = 32 * 1024 * 1024;
const missing = error => { if (error.code !== 'ENOENT') throw error; return null; };
const git = async (cwd, args) => (await exec('git', args, {
  windowsHide: true,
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
  if (manifest.provider === 'local-gemma') {
    const ref = manifest.incomingRef;
    if (ref !== 'MERGE_HEAD') {
      if (typeof ref !== 'string' || !/^refs\/(?:heads|remotes)\//.test(ref))
        throw Error('Local Gemma returned an invalid incoming ref.');
      await git(root, ['check-ref-format', ref]);
    }
    if (ref === 'MERGE_HEAD') {
      const mergePath = await git(root, ['rev-parse', '--git-path', 'MERGE_HEAD']);
      if ((await fs.readFile(path.resolve(root, mergePath), 'utf8').catch(missing))?.trim() !== manifest.verifiedIncoming)
        throw Error('The merge changed during local review. No changes were made.');
    }
    if (!/^[a-f0-9]{40,64}$/i.test(manifest.verifiedIncoming || '')
        || await git(root, ['rev-parse', '--verify', ref]) !== manifest.verifiedIncoming
        || sha256(await git(root, ['ls-files', '--stage', '-z'])) !== manifest.verifiedIndex) {
      throw Error('The incoming revision or conflict index changed during local review. No changes were made.');
    }
  }
  const seen = new Set(), files = [];
  let totalBytes = 0;
  for (const entry of manifest.files) {
    if (!safeRelative(entry?.path) || seen.has(entry.path)
        || !safeRelative(entry?.candidate) || entry.candidate.includes('/')
        || (entry.deleted !== undefined && typeof entry.deleted !== 'boolean')
        || (entry.stageChoice !== undefined && !['ours', 'theirs'].includes(entry.stageChoice))
        || (entry.originalSha !== null || !entry.stageChoice) && !/^[a-f0-9]{64}$/i.test(entry.originalSha || '')) {
      throw new Error('Lindsey returned an invalid or duplicate conflict file.');
    }
    seen.add(entry.path);
    const target = inside(root, entry.path);
    const candidate = inside(temporary, entry.candidate);
    const stat = await fs.lstat(target).catch(missing);
    const proposalStat = await fs.lstat(candidate);
    const limit = entry.stageChoice ? maxBlobBytes : 256 * 1024;
    if ((stat ? !stat.isFile() || stat.size > limit : !entry.stageChoice || entry.originalSha !== null) ||
        !proposalStat.isFile() || proposalStat.size > limit ||
        (entry.deleted && proposalStat.size !== 0)) {
      throw new Error('Conflict resolution requires safe regular files within its size limit: ' + entry.path);
    }
    totalBytes += (stat?.size || 0) + proposalStat.size;
    if (totalBytes > 64 * 1024 * 1024) throw Error('Conflict preview exceeds 64 MiB.');
    const unmerged = await git(root, ['--literal-pathspecs', 'ls-files', '-u', '--', entry.path]);
    if (!unmerged) {
      if (entry.stageChoice) throw Error('Git-stage choices require an unresolved path.');
      const staged = semanticPaths.includes(entry.path) &&
        await git(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', entry.path]);
      if (!staged || !/^100(?:644|755) [a-f0-9]{40,64} 0\t[^\0]+\0?$/.test(staged)) {
        throw new Error(entry.path + ' is not an unresolved conflict or approved semantic supporting file.');
      }
    }
    const realRoot = await fs.realpath(root);
    if (stat ? await fs.realpath(target) !== path.join(realRoot, entry.path) :
        !entry.deleted && await fs.realpath(path.dirname(target)) !== path.join(realRoot, path.dirname(entry.path))) {
      throw Error('Proposal target must not traverse symlinks.');
    }
    const original = stat ? await fs.readFile(target) : null;
    if ((original === null ? null : sha256(original)) !== entry.originalSha) {
      throw new Error(entry.path + ' changed while Lindsey was preparing its proposal.');
    }
    const proposed = await fs.readFile(candidate);
    if (manifest.provider === 'local-gemma' && sha256(proposed) !== entry.candidateSha) {
      throw Error('The audited Gemma proposal changed before it could be applied: ' + entry.path);
    }
    let proposedMode = stat?.mode;
    if (entry.stageChoice) {
      const records = (await git(root, ['--literal-pathspecs', 'ls-files', '-u', '-z', '--', entry.path]))
        .split('\0').filter(Boolean);
      const stage = entry.stageChoice === 'ours' ? '2' : '3';
      const entries = records.map(record => /^(100644|100755) ([a-f0-9]{40,64}) ([123])\t([^\0]+)$/.exec(record));
      if (!entries.length || entries.some(item => !item || item[4] !== entry.path)) {
        throw Error('Invalid Git-stage evidence for ' + entry.path);
      }
      const selected = entries.find(item => item[3] === stage);
      if ((selected?.[2] || null) !== entry.stageOid || Boolean(entry.deleted) !== !selected) {
        throw Error('Git-stage choice no longer matches the index: ' + entry.path);
      }
      if (selected) {
        const { stdout } = await exec('git', ['cat-file', 'blob', selected[2]], {
          cwd: root, encoding: 'buffer', timeout: 15000, maxBuffer: maxBlobBytes
        });
        if (!proposed.equals(stdout)) throw Error('Candidate does not match the selected Git blob: ' + entry.path);
        proposedMode = selected[1] === '100755' ? 0o755 : 0o644;
      }
    } else if (proposed.includes(0) || proposed.toString('utf8').includes('\uFFFD')) {
      throw new Error('Lindsey returned invalid text for ' + entry.path);
    }
    files.push({ path: entry.path, target, candidate, original, proposed, mode: stat?.mode,
      proposedMode, deleted: entry.deleted, stageChoice: entry.stageChoice });
  }
  return files;
}

async function applyPreview(repository, temporary, manifest, semanticPaths = []) {
  const files = await inspectPreview(repository, temporary, manifest, semanticPaths);
  const applied = [];
  try {
    for (const file of files) {
      const currentStat = await fs.lstat(file.target).catch(missing);
      const current = currentStat?.isFile() ? await fs.readFile(file.target) : null;
      if (currentStat && !currentStat.isFile() || (current === null ? file.original !== null :
          file.original === null || !current.equals(file.original))) {
        throw new Error(file.path + ' was edited during approval. No further proposals were applied.');
      }
      if (file.deleted) {
        if (currentStat) await fs.unlink(file.target);
        else continue;
      } else {
        await fs.writeFile(file.target, file.proposed, currentStat ? {} : { flag: 'wx', mode: file.proposedMode });
      }
      applied.push(file);
      if (!file.deleted && file.stageChoice) await fs.chmod(file.target, file.proposedMode);
    }
  } catch (error) {
    for (const file of applied.reverse()) {
      if (file.original === null) await fs.unlink(file.target);
      else if (file.deleted) await fs.writeFile(file.target, file.original, { flag: 'wx', mode: file.mode & 0o777 });
      else {
        await fs.writeFile(file.target, file.original);
        if (file.stageChoice) await fs.chmod(file.target, file.mode & 0o777);
      }
    }
    throw error;
  }
  await repository.status();
  return files.length;
}

async function generatePreview(vscode, repository, { sync = false, lindsey, run = exec, findScript = lindseyScript, semanticPaths = [], onApplied } = {}) {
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
    const local = manifest.provider === 'local-gemma';
    const decisions = (sync || local) && manifest.decisions !== undefined ? validateDecisions(manifest.decisions) : undefined;
    if (decisions && (decisions.length !== files.length || decisions.some(decision => !files.some(file => file.path === decision.path)))) {
      throw Error('Each proposed conflict resolution needs its own decision.');
    }
    const showDiff = async (file, options) => {
      if (file.original === null && file.deleted) return;
      // A missing path has no working-tree URI to compare. Use the verified
      // candidate directly when restoring it; binary assets keep their suffix.
      if (file.original === null) return vscode.commands.executeCommand('vscode.open',
        vscode.Uri.file(file.candidate), options);
      return vscode.commands.executeCommand('vscode.diff',
        vscode.Uri.file(file.target), vscode.Uri.file(file.candidate),
        (file.deleted ? 'Lindsey proposes deleting: ' : 'Lindsey proposal: ') + file.path, options);
    };
    if (sync || local) {
      const { left, right } = await (receipt?.prepareResults ? receipt.prepareResults() : prepareSyncLayout(vscode));
      if (!await confirmSync(vscode, right, files, decisions,
        file => showDiff(file, { viewColumn: left, preserveFocus: true, preview: true }), receipt?.closeBrowser,
        manifest.nonVerbatim, manifest.auditFailure,
        { provider: manifest.provider, workingTreeOnly: !sync, localContext: manifest.localContext }) || manifest.auditFailure) return undefined;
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
    if (onApplied) return onApplied(applied);
    return undefined;
  } finally {
    try { await receipt?.dispose(); }
    finally { await fs.rm(temporary, { recursive: true, force: true }); }
  }
}

async function prepareActiveLocalMerge(vscode, repository, propose = generatePreview,
  prepare = prepareChatGPTSyncPreview) {
  const root = repository.rootUri?.fsPath;
  if (!root) throw Error('No local Git repository selected.');
  const [branch, head, target] = await Promise.all([
    git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    git(root, ['rev-parse', '--verify', 'HEAD']),
    git(root, ['rev-parse', '--verify', 'MERGE_HEAD']).catch(() => ''),
  ]);
  if (!/^[a-f0-9]{40,64}$/i.test(target)) throw Error('Local Gemma requires a single active Git merge; this checkout was left unchanged.');
  return propose(vscode, repository, { lindsey: (checkout, output, receipt) =>
    prepare(vscode, 'local/merge', { branch, head, target, defaultBranch: 'MERGE_HEAD' },
      checkout, output, receipt, { provider: 'local-gemma' }) });
}

async function offerConflictRecoveryOptions(vscode, repository, propose = generatePreview) {
  const choice = await vscode.window.showQuickPick([
    { id: 'gemma', label: 'Gemma', description: 'Ollama · ' + require('./sync-local-gemma').conflictModel(vscode) + ' · Default · Review locally before writing any files' },
    { id: 'lindsey', label: '$(sparkle) Resolve with Lindsey (GPT Web)', description: 'Explicit web alternative; review proposals before writing any files' },
    { id: 'review', label: '$(diff) Review conflicts', description: 'Inspect conflicted files in Source Control' },
    { id: 'manual', label: '$(tools) Resolve manually', description: 'Open the merge editor' },
    { id: 'output', label: '$(output) Show Git output', description: 'Inspect Git diagnostics' },
    { id: 'cancel', label: '$(circle-slash) Cancel', description: 'Leave conflicts and files untouched' }
  ], { title: 'Merge conflicts need resolution', placeHolder: 'Choose a recovery action', ignoreFocusOut: true });
  if (choice?.id === 'gemma') return prepareActiveLocalMerge(vscode, repository, propose);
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
  applyPreview, generatePreview, offerConflictRecoveryOptions, prepareActiveLocalMerge };
