'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openExperimentWorkspace, privateParent, findExperimentWorkspace, trashExperimentWorkspace } =
  require('../../extension/branches/experiment/workspace');
const { isExperimentWorkspace, deferExperimentPublish } = require('../../extension/branches/experiment/policy');

function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function editor(root) {
  const calls = [], warnings = [], errors = [];
  return {
    calls, warnings, errors,
    extensions: { getExtension: () => ({ async activate() {} }) },
    workspace: { workspaceFolders: [{ name: 'Original', uri: { scheme: 'file', fsPath: root } }] },
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    commands: {
      async getCommands() { return ['sweetiebot.readCodexIdentity', 'sweetiebot.codex.sendExperimentDirection']; },
      async executeCommand(id, ...args) {
      calls.push([id, ...args]);
      if (id === 'sweetiebot.readCodexIdentity') return { threadId: 'visible-chat' };
      if (id === 'sweetiebot.codex.sendExperimentDirection') return true;
      if (id !== 'vscode.openFolder') assert.fail('Unexpected chat mutation: ' + id);
    } },
    window: {
      showWarningMessage(message) { warnings.push(message); },
      showErrorMessage(message) { errors.push(message); }
    }
  };
}

(async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-experiment-test-'));
  try {
    const original = path.join(tmp, 'original');
    const copies = path.join(tmp, 'Sweetiebot');
    await fs.mkdir(original);
    git('init', '-b', 'main', original);
    git('-C', original, 'config', 'user.name', 'Sweetiebot Test');
    git('-C', original, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(original, 'tracked.txt'), 'committed\n');
    git('-C', original, 'add', 'tracked.txt');
    git('-C', original, 'commit', '-m', 'Initial');
    git('-C', original, 'switch', '-c', 'topic');
    await fs.writeFile(path.join(original, 'tracked.txt'), 'staged\n');
    git('-C', original, 'add', 'tracked.txt');
    await fs.writeFile(path.join(original, 'tracked.txt'), 'staged\nunstaged\n');
    await fs.writeFile(path.join(original, 'pending.bin'), Buffer.from([0, 128, 255, 10]));

    const before = {
      work: git('-C', original, 'diff', '--binary', 'HEAD'),
      index: git('-C', original, 'diff', '--cached', '--binary', 'HEAD'),
      status: git('-C', original, 'status', '--short')
    };
    const vscode = editor(original);
    const first = await openExperimentWorkspace(vscode, { baseDirectory: copies });
    assert.match(first.branch, /^trial-[a-f0-9]{8}$/);
    assert.equal(await isExperimentWorkspace(first.destination), true);
    assert.equal(await deferExperimentPublish(first.destination), true, 'The copied staged and unstaged changes do not publish the trial');
    assert.equal(await isExperimentWorkspace(original), false);
    const alias = path.join(tmp, 'trial-alias');
    await fs.symlink(first.destination, alias);
    assert.equal(await isExperimentWorkspace(alias), true, 'A folder alias preserves the trial publishing policy');
    assert.equal(first.directionSent, true);
    assert.deepEqual(vscode.calls.map(call => call[0]), [
      'sweetiebot.readCodexIdentity', 'vscode.openFolder', 'sweetiebot.codex.sendExperimentDirection'
    ]);
    assert.deepEqual(vscode.calls[2][1], {
      source: await fs.realpath(original), sourceBranch: 'topic', destination: first.destination,
      branch: first.branch, expectedThreadId: 'visible-chat'
    });
    assert.equal(vscode.calls[1][1].fsPath, first.target);
    assert.deepEqual(vscode.calls[1][2], { forceNewWindow: true },
      'The experiment opens in a new window and leaves the original window open');
    assert.equal(JSON.parse(await fs.readFile(first.target, 'utf8')).folders[0].path, first.destination);
    assert(first.directory.startsWith(await fs.realpath(copies) + path.sep));
    assert.equal((await fs.stat(copies)).mode & 0o077, 0, 'Trusted parent stays private');
    assert.equal(git('-C', first.destination, 'branch', '--show-current'), first.branch);
    assert.equal(git('-C', first.destination, 'rev-parse', 'HEAD'), git('-C', original, 'rev-parse', 'HEAD'));
    assert.equal(git('-C', first.destination, 'diff', '--binary', 'HEAD'), before.work);
    assert.equal(git('-C', first.destination, 'diff', '--cached', '--binary', 'HEAD'), before.index);
    assert.equal(git('-C', first.destination, 'status', '--short'), before.status);
    assert.deepEqual(await fs.readFile(path.join(first.destination, 'pending.bin')), Buffer.from([0, 128, 255, 10]));
    assert.equal(git('-C', first.destination, 'remote'), '', 'No accidental push into the source checkout');
    assert.equal(git('-C', first.destination, 'show-ref', '--verify', 'refs/heads/main').length > 0, true,
      'Other local branches survive removal of temporary clone origin');
    git('-C', first.destination, 'reset', '--hard', 'HEAD');
    const trialBase = git('-C', first.destination, 'rev-parse', 'HEAD');
    git('-C', first.destination, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Trial commit fixture');
    assert.equal(await deferExperimentPublish(alias), false, 'The first new commit allows automatic publishing through an alias');
    git('-C', first.destination, 'reset', '--hard', trialBase);
    assert.equal(await deferExperimentPublish(first.destination), true, 'Returning to the original snapshot keeps an unpublished trial local');
    assert.equal(git('-C', original, 'status', '--short'), before.status,
      'Resetting the experiment never changes the source');

    const second = await openExperimentWorkspace(editor(original), { baseDirectory: copies });
    assert.notEqual(second.directory, first.directory);
    assert.notEqual(second.branch, first.branch);
    assert.equal(git('-C', original, 'branch', '--show-current'), 'topic');

    const failed = editor(original);
    const execute = failed.commands.executeCommand;
    let failedWorkspace;
    failed.commands.executeCommand = async (id, ...args) => {
      if (id === 'vscode.openFolder') { failedWorkspace = args[0].fsPath; throw new Error('Window failed'); }
      return execute(id, ...args);
    };
    await assert.rejects(openExperimentWorkspace(failed, { baseDirectory: copies }), /Window failed/);
    assert.deepEqual(failed.calls.map(call => call[0]), ['sweetiebot.readCodexIdentity'],
      'An open failure does not interrupt, resume or notify the original chat');
    await assert.rejects(fs.stat(path.dirname(failedWorkspace)), { code: 'ENOENT' });

    const noticeFailure = editor(original);
    const notify = noticeFailure.commands.executeCommand;
    noticeFailure.commands.executeCommand = async (id, ...args) => {
      if (id === 'sweetiebot.codex.sendExperimentDirection') throw new Error('Codex unavailable');
      return notify(id, ...args);
    };
    const preserved = await openExperimentWorkspace(noticeFailure, { baseDirectory: copies });
    assert.equal(preserved.directionSent, false);
    assert((await fs.stat(preserved.destination)).isDirectory(), 'Notice failure must not delete an opened trial');
    assert.match(noticeFailure.warnings[0], /queued messages are preserved/);
    assert(noticeFailure.warnings[0].includes(preserved.destination));

    const staleHost = editor(original);
    const copied = [];
    staleHost.commands.getCommands = async () => [];
    staleHost.env = { clipboard: { async writeText(text) { copied.push(text); } } };
    staleHost.window.showWarningMessage = async (message, action) => {
      staleHost.warnings.push(message);
      assert.equal(action, 'Copy Trial Instructions');
      return action;
    };
    const staleTrial = await openExperimentWorkspace(staleHost, { baseDirectory: copies });
    assert.equal(staleTrial.directionSent, false);
    assert.deepEqual(staleHost.calls.map(call => call[0]), ['vscode.openFolder']);
    assert.equal(copied.length, 1);
    assert(copied[0].includes(staleTrial.destination));
    assert(copied[0].includes('Run tests, builds, trial edits'));

    const unreadyChat = editor(original);
    const runUnready = unreadyChat.commands.executeCommand;
    unreadyChat.commands.executeCommand = (id, ...args) => {
      if (id === 'sweetiebot.readCodexIdentity') throw new Error('Codex view is starting');
      return runUnready(id, ...args);
    };
    const unready = await openExperimentWorkspace(unreadyChat, { baseDirectory: copies });
    assert.equal(unready.directionSent, false);
    assert.deepEqual(unreadyChat.calls.map(call => call[0]), ['vscode.openFolder']);
    assert(unreadyChat.warnings[0].includes(unready.destination));

    const noChat = editor(original);
    const withoutChat = noChat.commands.executeCommand;
    noChat.commands.executeCommand = async (id, ...args) => id === 'sweetiebot.readCodexIdentity'
      ? {threadId: null} : withoutChat(id, ...args);
    assert.equal((await openExperimentWorkspace(noChat, {baseDirectory: copies})).directionSent, false);
    assert.equal(noChat.warnings.length, 0, 'Opening without an existing chat needs no notice');

    const bare = path.join(tmp, 'remote.git');
    git('init', '--bare', bare);
    git('-C', original, 'remote', 'add', 'origin', bare);
    const hosted = await openExperimentWorkspace(editor(original), { baseDirectory: copies });
    assert.equal(git('-C', hosted.destination, 'remote', 'get-url', 'origin'), bare);

    const trialEditor = editor(second.destination);
    trialEditor.workspace.workspaceFile = trialEditor.Uri.file(second.target);
    const trialOptions = { baseDirectory: copies };
    const trial = await findExperimentWorkspace(trialEditor, second.destination, trialOptions);
    assert.equal(trial.directory, second.directory);
    assert.equal(await findExperimentWorkspace(trialEditor, original, trialOptions), undefined);
    await assert.rejects(findExperimentWorkspace(editor(second.destination), second.destination, trialOptions),
      /Could not verify this trial workspace/);
    const marker = path.join(second.directory, '.sweetiebot-experiment.json');
    await fs.rename(marker, marker + '.bak');
    await fs.symlink(marker + '.bak', marker);
    await assert.rejects(findExperimentWorkspace(trialEditor, second.destination, trialOptions),
      /Could not verify this trial workspace/);
    await fs.unlink(marker);
    await assert.rejects(findExperimentWorkspace(trialEditor, second.destination, trialOptions),
      /Could not verify this trial workspace/);
    await fs.rename(marker + '.bak', marker);

    trialEditor.commands.executeCommand = async id => trialEditor.calls.push(id);
    trialEditor.workspace.fs = { async delete() { throw new Error('Trash unavailable'); } };
    assert.equal(await trashExperimentWorkspace(trialEditor, trial), false, 'Dirty trials require confirmation');
    assert.deepEqual(trialEditor.calls, []);
    trialEditor.window.showWarningMessage = async () => 'Move to Trash';
    await assert.rejects(trashExperimentWorkspace(trialEditor, trial), /Trash unavailable/);
    assert.deepEqual(trialEditor.calls, [], 'A failed Trash move leaves the window open');
    trialEditor.window.showWarningMessage = async () => { throw new Error('Unexpected confirmation'); };
    await assert.rejects(trashExperimentWorkspace(trialEditor, trial, { ludicrousMode: true }), /Trash unavailable/);
    assert.deepEqual(trialEditor.calls, [], 'A failed Trash move in Ludicrous mode leaves the window open');
    trialEditor.window.tabGroups = { all: [{ tabs: [{ isDirty: true }] }] };
    await assert.rejects(trashExperimentWorkspace(trialEditor, trial), /unsaved editor changes/);
    await assert.rejects(trashExperimentWorkspace(trialEditor, trial, { ludicrousMode: true }), /unsaved editor changes/);
    trialEditor.window.tabGroups.all = [];
    trialEditor.workspace.fs.delete = async (uri, options) => {
      assert.equal(uri.fsPath, second.directory);
      assert.deepEqual(options, { recursive: true, useTrash: true });
      await fs.rename(uri.fsPath, path.join(tmp, 'Trash'));
      trialEditor.calls.push('trashed');
    };
    assert.deepEqual(await trashExperimentWorkspace(trialEditor, trial, { ludicrousMode: true }), { trialTrashed: true });
    assert.deepEqual(trialEditor.calls, ['trashed', 'workbench.action.closeWindow']);
    assert.equal(git('-C', original, 'status', '--short'), before.status);

    await fs.symlink(path.join(original, 'tracked.txt'), path.join(original, 'unsafe-link'));
    await assert.rejects(openExperimentWorkspace(editor(original), { baseDirectory: copies }), /Untracked symbolic links/);
    await fs.unlink(path.join(original, 'unsafe-link'));

    const maliciousParent = path.join(tmp, 'redirect');
    await fs.symlink(copies, maliciousParent);
    await assert.rejects(privateParent(maliciousParent), /private directory/);

    const invalid = editor(original);
    invalid.workspace.workspaceFolders.push({ uri: { scheme: 'file', fsPath: original } });
    await assert.rejects(openExperimentWorkspace(invalid, { baseDirectory: copies }), /exactly one/);

    console.log('Experimental clone, snapshot, safe reset and original-chat trial notice passed.');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
