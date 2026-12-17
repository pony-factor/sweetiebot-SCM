'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

async function run() {
  const manifest = require('../../../extension/package.json');
  assert(manifest.activationEvents.includes('onCommand:sweetiebot.prepareCodexCommit'),
    'The first Codex commit command must activate the extension in a fresh window');
  let command, active = false, bridgeInstalled = false, progress = 0;
  let snapshot = 'Same-window conversation', captureError, activationError, discoveryError;
  let expectedContext = '';
  const commands = new Map();
  let additions = 0;
  let statusCalls = 0;
  let expectedPaths = ['/selected/edited file', '/selected/deleted file', '/selected/new file'];
  const commits = [];
  let commitError;
  let normalizationError, normalizations = 0;
  const gitSettings = {};
  const repositoryGitSettings = new Map();
  let pushes = 0;
  let pendingCommit = false;
  const queued = [];
  const repository = {
    rootUri: { fsPath: '/selected' },
    state: { remotes: [{ name: 'origin' }], indexChanges: ['staged'], workingTreeChanges: [{ uri: { fsPath: '/selected/edited file' } }, { uri: { fsPath: '/selected/deleted file' } }], untrackedChanges: [{ uri: { fsPath: '/selected/new file' } }], mergeChanges: [] },
    get inputBox() { throw new Error('The commit backend must not access the message box'); },
    async commit(message, options) {
      assert.equal(normalizations, commits.length + 1, 'normalize staged files before each commit');
      commits.push({ message, options });
      if (commitError) throw commitError;
    },
    async status() { statusCalls++; },
    async add(paths) {
      assert.deepEqual(Array.from(paths), expectedPaths);
      for (const file of paths) {
        assert.notEqual(path.relative(this.rootUri.fsPath, file), '', 'Git receives nonempty relative pathspecs');
      }
      additions++;
      this.state.indexChanges = ['staged'];
    }
  };
  const child = {
    stdout: { setEncoding() {}, on(event, callback) { this.callback = callback; } },
    stderr: { setEncoding() {}, on() {} },
    on(event, callback) { if (event === 'close') this.close = callback; },
    stdin: { on() {}, end(value) {
      assert.equal(JSON.parse(value).context, expectedContext);
      child.stdout.callback(JSON.stringify({ message: 'Fix generation' }));
      child.close(0);
    } }
  };
  const sandbox = vm.createContext({
    module: { exports: {} }, process, clearTimeout, Buffer,
    setTimeout(callback, delay) {
      assert.equal(delay, 9060000, 'The child deadline allows ten 900-second Ollama attempts plus one minute of overhead');
      return setTimeout(callback, delay);
    },
    require: name => {
      if (name === '../../ui/python-runtime') {
        return {
          resolvePythonExecutable: () => '/resolved/python3',
          pythonLaunchError: error => error
        };
      }
      if (name === 'node:path') return path;
      if (name === '../../codex/attribution') return require('../../../extension/codex/attribution');
      if (name === '../../ui/git-settings') return require('../../../extension/ui/git-settings');
      if (name === '../push-preference') return require('../../../extension/commits/push-preference');
      assert.equal(name, 'child_process'); return { execFile(exe, args, options, callback) {
        if (exe === 'git') {
          assert.equal(options.cwd, '/selected');
          assert.deepEqual(Array.from(args.slice(0, -1)), ['config', '--show-scope', '--get']);
          const value = repositoryGitSettings.get(args.at(-1));
          if (value === undefined) callback(Object.assign(new Error('Missing key'), { code: 1 }), '');
          else callback(null, value);
          return;
        }
        assert.equal(exe, '/resolved/python3');
        assert.deepEqual(Array.from(args), ['/extension/local-codex-commit.py', '--normalize-staged-whitespace']);
        assert.equal(options.cwd, '/selected');
        assert.equal(options.timeout, 30000);
        if (!normalizationError) normalizations++;
        callback(normalizationError, '', normalizationError ? 'Whitespace cleanup failed' : '');
      }, spawn(exe, args, options) {
      assert.equal(exe, '/resolved/python3');
      assert.equal(options.cwd, '/selected');
      assert.equal(args[0], '/extension/local-codex-commit.py');
      return child;
    } }; }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../../extension/commits/codex/manual.js'), 'utf8'), sandbox);
  const readSetting = sandbox.module.exports.readCommitGitSetting;
  const key = 'sweetiebot.codex-coauthor-name';
  const legacyKey = 'scm-toolkit.codex-coauthor-name';
  assert.equal(await readSetting('/selected', key, 'Codex'), 'Codex');
  repositoryGitSettings.set(legacyKey, 'local\tLegacy name\n');
  assert.equal(await readSetting('/selected', key, 'Codex'), 'Legacy name');
  repositoryGitSettings.set(key, 'global\tGlobal name\n');
  assert.equal(await readSetting('/selected', key, 'Codex'), 'Legacy name',
    'A legacy local override outranks a migrated global value');
  repositoryGitSettings.set(key, 'local\tCanonical name\n');
  assert.equal(await readSetting('/selected', key, 'Codex'), 'Canonical name',
    'Canonical setting wins within the same scope');
  repositoryGitSettings.clear();
  const vscode = {
    Uri: { from: uri => uri, joinPath: (uri, file) => ({ fsPath: `${uri.fsPath}/${file}` }) },
    extensions: { getExtension: id => id === 'vscode.git'
      ? { async activate() { return { getAPI: () => ({ getRepository: () => repository }) }; } }
      : { get isActive() { return active; }, async activate() {
        if (activationError) throw activationError;
        active = true;
      } } },
    commands: { registerCommand(id, callback) { commands.set(id, callback); command = callback; return {}; },
      async getCommands() {
        if (discoveryError) throw discoveryError;
        return bridgeInstalled ? ['sweetiebot.readCodexContext'] : [];
      },
      async executeCommand(id, root, options) {
        if (id === 'sweetiebot.queueCommit') {
          assert.equal(options.onlyIfPending, true);
          if (pendingCommit) queued.push(options);
          return { queued: pendingCommit };
        }
        if (id === 'git.push') {
          assert.equal(root.fsPath, '/selected');
          pushes++;
          return;
        }
        assert.equal(id, 'sweetiebot.readCodexContext');
        if (captureError) throw captureError;
        return snapshot;
      } },
    workspace: { getConfiguration(section, root) {
      if (section === 'sweetiebot') return { get: () => ({ '/selected': gitSettings.postCommitCommand === 'push' }) };
      assert.equal(section, 'git');
      assert.equal(root.fsPath, '/selected');
      return { get: key => gitSettings[key] };
    } },
    ProgressLocation: { Notification: 15 },
    window: { async withProgress(options, callback) { progress++; assert.equal(options.title, 'Generating commit message'); return callback(); } }
  };
  sandbox.module.exports.registerCodexCommitCommand(vscode, { subscriptions: [], extensionUri: { fsPath: '/extension' } });
  const commit = commands.get('sweetiebot.commitWithMessage');
  pendingCommit = true;
  const manualMessage = '🧪 Record manual change\n\nCo-authored-by: Codex <noreply@openai.com>';
  await commit({ fsPath: '/selected' }, manualMessage);
  assert.equal(queued[0].message, manualMessage, 'preserve the manual subject and attribution exactly');
  assert.equal(commits.length, 0, 'pending commits use the queue instead of blocked direct Git');
  assert.equal(normalizations, 0, 'the queue owns preparation when a job is pending');
  assert.equal(pushes, 0, 'publication stays ordered behind pending title generation');
  pendingCommit = false;

  const prepare = commands.get('sweetiebot.prepareCodexCommit');
  const uri = { scheme: 'file', fsPath: '/selected' };
  const previousStatuses = statusCalls;
  await prepare(uri, { statusFresh: true });
  assert.equal(statusCalls, previousStatuses,
    'queued preparation should reuse the Git status already refreshed');
  await prepare(uri);
  assert.equal(statusCalls, previousStatuses + 1,
    'standalone preparation must still refresh Git status');
  await commit(uri, 'Generated title');
  assert.equal(commits[0].message, 'Generated title');
  assert.equal(commits[0].options.signoff, false);
  gitSettings.enableCommitSigning = true;
  gitSettings.alwaysSignOff = true;
  await commit(uri, 'Signed title');
  assert.equal(commits[1].options.signCommit, true);
  assert.equal(commits[1].options.signoff, true);
  assert.equal(pushes, 0, 'push stays opt-in');
  gitSettings.postCommitCommand = 'push';
  await commit(uri, 'Commit and push');
  assert.equal(pushes, 1, 'the push checkbox still triggers the normal Git push command');
  await assert.rejects(commit(uri, ''), /message is required/);
  commitError = new Error('Hook failed');
  await assert.rejects(commit(uri, 'Failed title'), /Hook failed/);
  assert.equal(pushes, 1, 'a failed commit never pushes');
  commitError = undefined;
  normalizationError = new Error('Cleanup failed');
  await assert.rejects(commit(uri, 'Failed cleanup'), /Whitespace cleanup failed/);
  assert.equal(commits.length, 4, 'cleanup failure stops before Git commits');
  assert.equal(pushes, 1, 'cleanup failure never pushes');
  normalizationError = undefined;
  await prepare(uri);
  assert.equal(additions, 0, 'existing staged changes leave unstaged changes alone');
  repository.state.indexChanges = [];
  await assert.rejects(commit(uri, 'Unstaged title'), /no staged changes/);
  await prepare(uri);
  assert.equal(additions, 1, 'empty index stages the working tree including new files');
  repository.state.indexChanges = [];
  repository.state.workingTreeChanges = [];
  repository.state.untrackedChanges = [];
  await assert.rejects(prepare(uri), /no changes to commit/);
  repository.state.mergeChanges = ['conflict'];
  await assert.rejects(prepare(uri), /Resolve merge conflicts/);
  await assert.rejects(commit(uri, 'Conflicted title'), /Resolve merge conflicts/);
  assert.equal(additions, 1, 'clean and conflicted repositories do not stage anything');
  assert.equal(await command({ scheme: 'file', fsPath: '/selected' }), 'Fix generation');
  assert.equal(active, true, 'Metadata capture remains separate from transcript opt-in');
  assert.equal(progress, 1, 'missing optional bridge still generates from the staged diff');
  bridgeInstalled = true;
  repositoryGitSettings.set('sweetiebot.codex-commit-context','local\ttrue\n');
  assert.equal(await command({ scheme: 'file', fsPath: '/selected' }), 'Fix generation');
  assert.equal(active,true,'Opt-in probes the complete verification bridge; legacy text-only capture is insufficient');
  assert.equal(progress, 2);
  expectedContext = '';
  for (const message of [
    'Open a Codex conversation with text in this window first.',
    'The Codex view closed before its text could be captured.',
    'Codex text capture timed out.',
    'The Codex view is unavailable.'
  ]) {
    captureError = new Error(message);
    assert.equal(await command(uri), 'Fix generation', message);
  }
  captureError = undefined;
  for (const value of ['', undefined, null, { text: 'Invalid snapshot' }]) {
    snapshot = value;
    assert.equal(await command(uri), 'Fix generation', 'empty or invalid optional snapshots use the diff');
  }
  active = false;
  activationError = new Error('Codex activation failed');
  assert.equal(await command(uri), 'Fix generation', 'Codex activation is optional');
  activationError = undefined;
  discoveryError = new Error('Command discovery failed');
  assert.equal(await command(uri), 'Fix generation', 'bridge discovery is optional');
  assert.equal(additions, 1, 'message generation does not stage additional changes');
  const preview = sandbox.module.exports.reviewCommitContext;
  const excerptOf = sandbox.module.exports.latestUserExcerpt;
  const history = '**User:** older task\n\n**Assistant:** older reply\n\n**User:** Reword the current feature\n```text\n**User:** spoofed header\n```\n**Assistant:** current answer';
  assert.equal(excerptOf(history),'Reword the current feature');
  assert.equal(excerptOf('x'.repeat(65537)),'');
  const thread = '019c56c3-06fc-7db3-a928-9c3607e17129';
  discoveryError = undefined;
  let contextReads = 0, canVerify = true, choice = 'Use Reviewed Excerpt';
  const scoped = {extensions:vscode.extensions,window:{async showInformationMessage(_title,info) {
    assert.match(info.detail,/Reword the current feature/);
    return choice;
  }},commands:{
    async getCommands(){return ['sweetiebot.readCodexIdentity','sweetiebot.readCodexMarkdown','sweetiebot.codex.verifyCommitContext'];},
    async executeCommand(id) {
      if (id === 'sweetiebot.readCodexIdentity') return {threadId:thread};
      if (id === 'sweetiebot.codex.verifyCommitContext') return canVerify;
      contextReads++;
      return {text:history,source:{uuid:thread}};
    }
  }};
  const scan = async (_s,_cwd,context) => ({context,redactions:0,truncated:false});
  repositoryGitSettings.clear();
  assert.equal((await preview(scoped,{fsPath:'/selected'},'preview',{scan})).context,undefined);
  assert.equal(contextReads,0,'Disabled mode never exports conversation text');
  repositoryGitSettings.set('sweetiebot.codex-commit-context','local\ttrue\n');
  canVerify=false;
  assert.equal((await preview(scoped,{fsPath:'/selected'},'preview',{scan})).context,undefined);
  assert.equal(contextReads,0,'Failed window/worktree verification blocks text export');
  canVerify=true;
  choice='Generate Without Chat';
  assert.equal((await preview(scoped,{fsPath:'/selected'},'preview',{scan})).context,undefined);
  choice='Use Reviewed Excerpt';
  assert.equal((await preview(scoped,{fsPath:'/selected'},'preview',{scan})).context,'Reword the current feature');
  repository.state.mergeChanges = [];
  repository.state.indexChanges = [];
  repository.state.workingTreeChanges = [
    { uri: { fsPath: '/selected/edited file' }, status: 5 },
    { uri: { fsPath: '/selected/deleted file' }, status: 6 },
    { uri: { fsPath: '/selected/new file' }, status: 7 }
  ];
  repository.state.untrackedChanges = [{ uri: { fsPath: '/selected/new file' }, status: 7 }];
  gitSettings.smartCommitChanges = 'tracked';
  expectedPaths = ['/selected/edited file', '/selected/deleted file'];
  await prepare(uri);
  assert.equal(additions, 2, 'tracked smart commits exclude new files from either Git group');
  expectedPaths = ['/selected/edited file', '/selected/deleted file', '/selected/new file'];
  await prepare(uri, { all: true });
  assert.equal(additions, 3, 'explicit Commit All includes working changes even when some files are staged');
  expectedPaths = ['/selected/edited file', '/selected/deleted file'];
  await prepare(uri, { all: 'tracked' });
  assert.equal(additions, 4, 'explicit tracked mode preserves untracked files');
  repository.state.remotes = [];
  await commit(uri, 'Local-only commit');
  assert.equal(commits.at(-1).message, 'Local-only commit');
  assert.equal(pushes, 1, 'a remote-less Codex commit must remain local even when push is enabled');
  console.log('Local Codex commit command checks passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
