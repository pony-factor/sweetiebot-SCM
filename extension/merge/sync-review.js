'use strict';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { prepareChatGPTSyncPreview } = require('./sync-chatgpt');
const { discoverReferenceMigrations, migrationSummary, migrationReviewPaths } = require('./semantic-sync');
const { collectBranchEvidence, collectChangeInventory } = require('./sync-audit');
const exec = promisify(execFile);
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const gh = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(existsSync) || 'gh';

async function git(root, args) {
  return (await exec('git', args, { cwd: root, timeout: 20000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
}
function githubRepository(url) {
  const found = String(url || '').match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return found ? found[1] + '/' + found[2] : null;
}

// Match the isolated repair executor's incoming-base-first merge orientation.
// Only Git objects may be created; no index, working files, refs or remote are changed.
async function collectSyncEvidence(root, { headSha, baseSha }) {
  const evidence = { headSha, baseSha, status: 'unavailable' };
  if (!root || !SHA.test(headSha || '') || !SHA.test(baseSha || '')) return evidence;
  const read = async (...args) => {
    const { stdout } = await exec('git', args, { cwd: root, encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (!require('node:buffer').isUtf8(stdout)) throw Error('Non-UTF-8 Git output');
    return stdout.toString('utf8');
  };
  try {
    evidence.mergeBaseShas = (await read('merge-base', '--all', baseSha, headSha)).trim().split(/\s+/);
    if (!evidence.mergeBaseShas.every(sha => SHA.test(sha))) throw Error('Invalid merge base');
    if (evidence.mergeBaseShas.length === 1) evidence.mergeBaseSha = evidence.mergeBaseShas[0];
    let output;
    try {
      output = await read('merge-tree', '--write-tree', '--name-only', '-z', baseSha, headSha);
      evidence.status = 'clean';
    } catch (error) {
      if (error.code !== 1 || !Buffer.isBuffer(error.stdout) ||
          !require('node:buffer').isUtf8(error.stdout)) throw error;
      output = error.stdout.toString('utf8');
      evidence.status = 'conflicts';
    }
    const records = output.split('\0');
    if (!SHA.test(records.shift() || '') || (evidence.status === 'conflicts' && !records.includes(''))) {
      throw Error('Invalid merge-tree output');
    }
    evidence.conflictPaths = [...new Set(records.slice(0, records.indexOf('')).filter(Boolean))];
    evidence.omittedConflictPaths = 0;
    evidence.migrations = await discoverReferenceMigrations(read, headSha, baseSha);
    if (!evidence.mergeBaseSha) throw Error('No unique common ancestor');
    const branch = await collectBranchEvidence(root, { head: headSha, incoming: baseSha, ancestor: evidence.mergeBaseSha });
    evidence.ancestorToHead = branch.ancestorToHead;
    evidence.ancestorToIncoming = branch.ancestorToIncoming;
    const related = await migrationReviewPaths(read, evidence.migrations);
    const paths = [...new Set([...evidence.conflictPaths, ...related])];
    if (paths.length) evidence.changeInventory = await collectChangeInventory(root, { head: headSha, incoming: baseSha, paths });
    return evidence;
  } catch {
    // Never treat a clipped or unavailable inspection as a complete review.
    return { ...evidence, status: 'unavailable', reason: 'Local Git could not inspect these exact revisions completely. No partial evidence may authorize integration.' };
  }
}

async function findSyncPullRequest(details, api = githubApi) {
  const { publishingRepository: repo, branch, defaultBranch, head, target } = details;
  const query = new URLSearchParams({ state: 'open', head: repo.split('/')[0] + ':' + branch,
    base: defaultBranch, per_page: '100' });
  const pulls = await api('repos/' + repo + '/pulls?' + query);
  const matching = pulls.filter(pr => pr.state === 'open' && !pr.draft && !pr.merged &&
    pr.head?.repo?.full_name === repo && pr.head.ref === branch && pr.head.sha === head &&
    pr.base?.repo?.full_name === repo && pr.base.ref === defaultBranch &&
    Number.isSafeInteger(pr.number) && pr.number > 0 && pr.title &&
    pr.html_url === 'https://github.com/' + repo + '/pull/' + pr.number);
  if (matching.length !== 1) return undefined;
  // GitHub's PR record can retain an older base SHA after the branch moves.
  const currentBase = await api('repos/' + repo + '/branches/' + encodeURIComponent(defaultBranch));
  if (currentBase?.commit?.sha !== target) return undefined;
  const pr = matching[0];
  return { repository: repo, pullRequests: [
    { number: pr.number, title: pr.title, url: pr.html_url, head: branch, headSha: head, base: defaultBranch }
  ] };
}

async function reviewSyncConflicts(vscode, repository, details, {
  prepareInChatGPT = prepareChatGPTSyncPreview,
  launchPullRequestRepair, findPullRequest = findSyncPullRequest
} = {}) {
  const { branch, defaultBranch, remote, head, target, strategy, migrations = [], batchConflictReview } = details;
  const root = repository.rootUri?.fsPath;
  if (!root || !SHA.test(head) || !SHA.test(target)) throw Error('Missing verified sync revisions.');
  const unchanged = async () => {
    await repository.status();
    if (repository.state.HEAD?.name !== branch
        || await git(root, ['rev-parse', 'HEAD']) !== head
        || await git(root, ['rev-parse', details.targetRef || 'refs/remotes/' + remote + '/' + defaultBranch]) !== target
        || await git(root, ['status', '--porcelain'])) {
      throw Error('Sync revisions or working files changed during review. No merge was started.');
    }
  };
  await unchanged();
  for (;;) {
    const choice = await vscode.window.showQuickPick([
      ...(details.publishingRepository ? [{ id: 'lindsey', label: '$(sparkle) Resolve and sync with Lindsey', description: 'Resolve conflicts and sync the PR branch with the incoming base' }] : []),
      { id: 'inspect', label: '$(diff) Inspect conflict preview', description: 'Read Git conflict details; no files are changed' },
      ...(migrations.length ? [] : [{ id: 'resolve', label: '$(tools) Start conflict resolution', description: 'Proceed to Git merge editor without auto-committing' }]),
      { id: 'own', label: '$(git-commit) Make my own commit first', description: 'Prefill an editable commit title and cancel this sync' },
      { id: 'cancel', label: '$(circle-slash) Cancel sync', description: 'Keep branch and working files unchanged' }
    ], { title: 'Review ' + defaultBranch + ' → ' + branch,
      placeHolder: migrations.length ? 'Configuration references changed; review the related files before syncing' :
        'Git cannot automatically reconcile this ' + strategy + ' sync', ignoreFocusOut: true });
    if (!choice || choice.id === 'cancel') return false;
    await unchanged();
    if (choice.id === 'lindsey') {
      const browserReview = () => ({ browser: true, lindsey: (checkout, output, setReceipt) =>
        prepareInChatGPT(vscode, details.publishingRepository, details, checkout, output, setReceipt) });
      if (batchConflictReview || migrations.length || details.usesApp === false) return browserReview();
      const selection = launchPullRequestRepair
        ? await findPullRequest(details).catch(() => undefined) : undefined;
      if (selection) {
        await unchanged();
        await launchPullRequestRepair(repository.rootUri, selection, details);
        return false;
      }
      // Branch synchronization requires the complete change inventory and the
      // audited proposal protocol, not the legacy stage-only resolver service.
      return browserReview();
    }
    if (choice.id === 'own') {
      const evidence = await collectSyncEvidence(root, {headSha:head, baseSha:target});
      await unchanged();
      if (evidence.status === 'unavailable') throw Error(evidence.reason || 'The exact sync diff could not be verified.');
      const context = [
        'Separate human-authored change — no files or refs were changed',
        'Topic: ' + branch + ' ' + head, 'Incoming: ' + defaultBranch + ' ' + target,
        'Common ancestor: ' + evidence.mergeBaseSha,
        '',
        'Actual conflict paths: ' + (evidence.conflictPaths.join(', ') || 'none'),
        'Configuration paths requiring semantic review: ' + (migrationSummary(migrations) || 'none'),
        '',
        'Topic diff from ancestor:', evidence.ancestorToHead?.text || '(none)',
        '', 'Inherited incoming diff from ancestor:', evidence.ancestorToIncoming?.text || '(none)',
        '', 'Make any additional change in your own normal commit before retrying sync.',
        'Use the Git view to inspect complete diffs if the preview reports truncation.'
      ].join('\n');
      const document = await vscode.workspace.openTextDocument({content:context,language:'diff'});
      await vscode.window.showTextDocument(document,{preview:false});
      const suggested = '🛠️ Prepare ' + branch + ' for synchronization with ' + defaultBranch;
      const input = await vscode.window.showInputBox({
        title: 'Human-authored change before synchronization',
        prompt: 'Edit a suggested title. Stage and commit your own changes; Sweetiebot will not commit or push them.',
        value: suggested, ignoreFocusOut: true
      });
      if (input === undefined) return false;
      await unchanged();
      repository.inputBox.value = input.trim() || suggested;
      await vscode.commands.executeCommand('workbench.view.scm');
      return false;
    }
    if (choice.id === 'inspect') {
      let details = migrations.length ? 'Configuration migrations requiring semantic review:\n' + migrationSummary(migrations) : 'Git found conflicting changes.';
      try { await git(root, ['merge-tree', '--write-tree', head, target]); }
      catch (error) { details += '\n' + String(error.stdout || error.stderr || error.message).slice(0, 30000); }
      const contents = ['Sync preflight review (no files changed)',
        'Branch: ' + branch + ' ' + head,
        'Incoming: ' + defaultBranch + ' ' + target,
        'Strategy: ' + strategy, '', details,
        '', 'Substantive edits require a separately reviewed human-authored commit.'].join('\n');
      const document = await vscode.workspace.openTextDocument({ content: contents, language: 'diff' });
      await vscode.window.showTextDocument(document, { preview: false });
    }
    if (choice.id === 'resolve') { await unchanged(); return true; }
  }
}

function reportBody(report) {
  const lines = names => names.slice(0, 25)
    .map(name => '- `' + String(name).replace(/[\r\n\t]/g, ' ').replace(/[\x60]/g, "'") + '`').join('\n');
  const resolved = report.resolved || [];
  const inherited = report.files.filter(file => !resolved.includes(file));
  return [resolved.length ? '**Sweetiebot reviewed sync report**' : '**Sweetiebot routine sync report**', '',
    'Source: ' + report.defaultBranch + ' → ' + report.branch,
    'Strategy: ' + report.strategy,
    'Commit: ' + report.sha,
    resolved.length ? 'Reviewed conflict or configuration resolutions (' + resolved.length + ' files):' :
      'Automatic Git merge tree verified; no additional substantive edits were included.',
    ...(resolved.length ? [lines(resolved)] : []),
    '', 'Upstream changes incorporated (' + inherited.length + ' files):',
    lines(inherited) || '(no file changes)', '',
    'These file changes were inherited from upstream, not newly authored by the sync.',
    '<!-- sweetiebot-sync-report:' + report.sha + ' -->'].join('\n');
}
async function queueSyncReport(root, input) {
  const { before, sha, target, branch, defaultBranch, strategy, remote, reviewedPaths = [], reviewedCommits = [] } = input;
  if (!SHA.test(before) || !SHA.test(sha) || !SHA.test(target) || before === sha) return false;
  const repo = githubRepository(await git(root, ['remote', 'get-url', '--push', remote]).catch(() => ''));
  if (!repo) return false;
  const chain = (await git(root, ['rev-list', '--reverse', '--first-parent', before + '..' + sha])).split(/\s+/);
  const expected = [...reviewedCommits.filter(commit => commit !== sha), sha];
  if (chain.length !== expected.length || chain.some((commit, i) => commit !== expected[i]))
    throw Error('Refusing a sync report for an unverified commit sequence.');
  let last = before;
  for (const commit of expected) {
    const parents = (await git(root, ['show', '-s', '--format=%P', commit])).split(/\s+/);
    const intended = commit === sha && strategy === 'merge' ? [last, target] : [last];
    if (parents.join(' ') !== intended.join(' '))
      throw Error('Refusing a sync report for an unverified commit ancestry.');
    last = commit;
  }
  const changed = (await git(root, ['diff', '--name-only', '-z', before, sha])).split('\0').filter(Boolean);
  const resolved = [...new Set(reviewedPaths)].filter(file => changed.includes(file)).slice(0, 50);
  const files = changed.slice(0, 50);
  const directory = path.join(await git(root, ['rev-parse', '--absolute-git-dir']), 'sweetiebot-sync-reports');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const record = { version: 1, repo, before, sha, target, branch, defaultBranch, strategy, remote, files, resolved };
  const file = path.join(directory, sha + '.json');
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  return true;
}
async function githubApi(endpoint, method = 'GET', body) {
  const args = ['api', endpoint];
  if (method === 'POST') args.push('-X', 'POST', '-f', 'body=' + body);
  return JSON.parse((await exec(gh, args, { timeout: 30000, maxBuffer: 1024 * 1024 })).stdout);
}
async function publishSyncReports(root, { api, output,
  enabled = require('../github/app-identity').separateAppsEnabled,
  transport = require('./lindsey-transport').createLindseyTransport } = {}) {
  const directory = path.join(await git(root, ['rev-parse', '--absolute-git-dir']), 'sweetiebot-sync-reports');
  let names;
  try { names = await fs.readdir(directory); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let published = 0;
  for (const name of names.filter(item => /^[a-f0-9]{40}(?:[a-f0-9]{24})?\.json$/i.test(item)).slice(0, 5)) {
    const file = path.join(directory, name);
    const lock = file + '.lock';
    let handle;
    try { handle = await fs.open(lock, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    try {
      const stat = await fs.lstat(file).catch(() => null);
      if (!stat?.isFile() || stat.size > 16000) continue;
      const report = JSON.parse(await fs.readFile(file, 'utf8'));
      if (report.version !== 1 || name !== report.sha + '.json'
          || !SHA.test(report.before) || !SHA.test(report.target)
          || !/^[\w.-]+\/[\w.-]+$/.test(report.repo || '')
          || !/^[\w./-]+$/.test(report.branch || '')
          || !Array.isArray(report.files) || report.files.length > 50
          || (report.resolved !== undefined && (!Array.isArray(report.resolved) || report.resolved.length > 50))) continue;
      if (githubRepository(await git(root, ['remote', 'get-url', '--push', report.remote]).catch(() => '')) !== report.repo) continue;
      // Configured App mode must never publish a routine report as the user.
      const app = !api && enabled() ? transport(report.repo) : null;
      const request = api || (app ? (endpoint, method = 'GET', body) =>
        app.api(endpoint, method, body === undefined ? [] : ['-f', 'body=' + body]) : githubApi);
      const branch = report.branch.split('/').map(encodeURIComponent).join('/');
      const ref = await request('repos/' + report.repo + '/git/ref/heads/' + branch);
      if (ref?.object?.sha !== report.sha) continue; // Not yet pushed, or branch advanced.
      const endpoint = 'repos/' + report.repo + '/commits/' + report.sha + '/comments';
      const comments = await request(endpoint + '?per_page=100');
      if (!Array.isArray(comments) || comments.length >= 100) continue;
      const marker = '<!-- sweetiebot-sync-report:' + report.sha + ' -->';
      if (!comments.some(comment => String(comment.body || '').includes(marker))) {
        await request(endpoint, 'POST', reportBody(report));
      }
      await fs.unlink(file);
      output?.appendLine?.('Published verified sync report for ' + report.sha);
      published++;
    } catch (error) {
      output?.appendLine?.('Sync report remains pending: ' + String(error.message).slice(0, 200));
    } finally {
      await handle.close();
      await fs.rm(lock, { force: true });
    }
  }
  return published;
}
function registerSyncReportPublisher(vscode, context) {
  const output = vscode.window.createOutputChannel?.('Sweetiebot Sync Reports');
  if (output) context.subscriptions.push(output);
  let active = false, disposed = false;
  const poll = async () => {
    if (active || disposed) return;
    active = true;
    try {
      const extension = vscode.extensions.getExtension('vscode.git');
      if (!extension) return;
      for (const repository of (await extension.activate()).getAPI(1).repositories || []) {
        if (!repository.rootUri?.fsPath) continue;
        await publishSyncReports(repository.rootUri.fsPath, { output }).catch(error =>
          output?.appendLine?.('Sync reporting unavailable: ' + String(error.message).slice(0, 200)));
      }
    } finally { active = false; }
  };
  const timer = setInterval(() => { void poll().catch(() => {}); }, 60000);
  timer.unref?.();
  context.subscriptions.push({ dispose() { disposed = true; clearInterval(timer); } });
  void poll().catch(() => {});
}
module.exports = { githubRepository, findSyncPullRequest, reviewSyncConflicts, reportBody, collectSyncEvidence,
  queueSyncReport, publishSyncReports, registerSyncReportPublisher };
