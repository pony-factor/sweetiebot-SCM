'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createWindowOwner } = require('../../extension/branches/workspace/ownership');
const { openIndependentWorkspace } = require('../../extension/branches/new-workspace');
const { maintain } = require('../../extension/branches/prepared-worktrees');
const { registerCommitDrafts } = require('../../extension/branches/commit-drafts');
const { routeBranch, mainRoot, originalRepository, reconnectManagedMain, recordDeletedBranchReturn, reconnectDeletedBranch } = require('../../extension/branches/shared-main');
const { registerManagedWindowActivity, stopManagedWindowActivity } =
  require('../../extension/branches/workspace/activity');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const editor = root => ({
  workspace: { workspaceFolders: [{ uri: { scheme: 'file', fsPath: root }, name: 'Repo' }] },
  Uri: { file: fsPath => ({ fsPath }) },
  calls: [], commands: { async executeCommand(...args) { this.calls.push(args); }, calls: [] }
});
async function openedRoot(result) {
  return JSON.parse(await fs.readFile(result.target, 'utf8')).folders[0].path;
}

(async () => {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'shared-main-test-')));
  const githubDirectory = path.join(temporary, 'GitHub');
  const baseDirectory = path.join(temporary, 'Workspaces');
  const root = path.join(githubDirectory, 'owner', 'repo');
  const options = { githubDirectory, baseDirectory, alive: () => true };
  try {
    await fs.mkdir(root, { recursive: true });
    git('init', '-b', 'main', root);
    git('-C', root, 'config', 'user.name', 'Test');
    git('-C', root, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(root, 'file.txt'), 'committed main\n');
    await fs.writeFile(path.join(root, 'mixed.txt'), 'committed mixed\n');
    const document = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0a, 0xff, 0x0a]);
    await fs.writeFile(path.join(root, 'old.pdf'), document);
    git('-C', root, 'add', 'file.txt', 'mixed.txt', 'old.pdf');
    git('-C', root, 'commit', '-m', 'Fixture');
    git('-C', root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git');

    const first = await openIndependentWorkspace(editor(root), options);
    const second = await openIndependentWorkspace(editor(root), options);
    assert.notEqual(first.target, second.target, 'Window identities remain independent');
    assert.equal(path.dirname(first.directory), path.join(baseDirectory, 'repo'));
    assert.match(path.basename(first.directory), /^main-[a-z]+$/);
    assert.equal(path.basename(first.target), path.basename(first.directory) + '.code-workspace');
    assert.equal(await openedRoot(first), root);
    assert.equal(await openedRoot(second), root);
    await fs.writeFile(path.join(root, 'file.txt'), 'pending shared main\n');
    assert.equal(await fs.readFile(path.join(await openedRoot(second), 'file.txt'), 'utf8'), 'pending shared main\n');
    await fs.writeFile(path.join(root, 'staged.txt'), 'staged addition\n');
    await fs.writeFile(path.join(root, 'staged.pdf'), document);
    await fs.writeFile(path.join(root, 'mixed.txt'), 'staged mixed\n');
    git('-C', root, 'add', 'staged.txt', 'staged.pdf', 'mixed.txt');
    await fs.rename(path.join(root, 'old.pdf'), path.join(root, 'new.pdf'));
    assert.equal(git('-C', root, 'diff', '--numstat', '--', 'old.pdf'), '0\t2\told.pdf');
    await fs.appendFile(path.join(root, 'mixed.txt'), 'unstaged mixed\n');
    await fs.writeFile(path.join(root, 'untracked.txt'), 'untracked addition\n');
    const initialStatus = git('-C', root, 'status', '--porcelain');
    const initialIndex = git('-C', root, 'diff', '--cached', '--binary');

    const nativeFallback = editor(root);
    assert.equal(await routeBranch(nativeFallback, { rootUri: { fsPath: root } },
      { ...options, branch: 'unoccupied-pr', existingOnly: true }), false);
    assert.equal(nativeFallback.commands.calls.length, 0, 'Do not switch windows for an unoccupied PR');
    assert(!git('-C', root, 'branch', '--list', 'unoccupied-pr'), 'Do not create a fallback branch');
    git('-C', root, 'update-ref', 'refs/remotes/origin/remote-only', 'HEAD');
    const remoteWindow = editor(root);
    assert.equal(await routeBranch(remoteWindow, { rootUri: { fsPath: root } },
      { ...options, branch: 'remote-only' }), true);
    const remoteCheckout = await openedRoot({ target: remoteWindow.commands.calls.at(-1)[1].fsPath });
    assert.notEqual(remoteCheckout, root, 'Tracking a remote branch must leave shared main checked out');
    assert.equal(git('-C', remoteCheckout, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/remote-only');
    assert.equal(git('-C', root, 'status', '--porcelain'), initialStatus);
    const unsaved = editor(root);
    unsaved.workspace.textDocuments = [{ uri: { scheme: 'file', fsPath: path.join(root, 'file.txt') },
      isDirty: true, async save() { return false; } }];
    await assert.rejects(routeBranch(unsaved, { rootUri: { fsPath: root } },
      { ...options, branch: 'unsaved-refused', create: true }), /Save the repository/);
    assert(!git('-C', root, 'branch', '--list', 'unsaved-refused'), 'A refused save must not create a branch');
    // Other windows must settle overlapping buffers before the source can
    // be cleaned. A late edit must also stop cleanup after the copy.
    const peerMarker = path.join(root, '.git',
      'sweetiebot-dirty-editors-' + process.ppid + '-00000000-0000-0000-0000-000000000001');
    await fs.writeFile(peerMarker, JSON.stringify(['file.txt']));
    await assert.rejects(routeBranch(editor(root), { rootUri: { fsPath: root } },
      { ...options, branch: 'peer-unsaved', create: true }), /Another VS Code window has unsaved edits/);
    assert.equal(git('-C', root, 'branch', '--list', 'peer-unsaved'), '');
    assert.equal(git('-C', root, 'status', '--porcelain'), initialStatus);
    await fs.writeFile(peerMarker, JSON.stringify(['unrelated.txt']));
    await assert.rejects(routeBranch(editor(root), { rootUri: { fsPath: root } }, {
      ...options, branch: 'peer-edited-during-transfer', create: true,
      run: async args => {
        const result = git(...args);
        if (args.includes('worktree') && args.includes('add'))
          await fs.writeFile(peerMarker, JSON.stringify(['untracked.txt']));
        return result;
      }
    }), /Another VS Code window has unsaved edits.*A recovery copy is saved/);
    assert.equal(git('-C', root, 'status', '--porcelain'), initialStatus);
    assert.equal(git('-C', root, 'diff', '--cached', '--binary'), initialIndex);
    assert.equal(await fs.readFile(path.join(root, 'untracked.txt'), 'utf8'), 'untracked addition\n');
    await fs.writeFile(peerMarker, JSON.stringify(['unrelated.txt']));

    // The exact five-second identity timeout is recoverable without changing
    // the original workspace, guessing a Codex thread, or cleaning source files.
    const timeoutMessage = 'Codex chat identification timed out. Reload this window and retry the branch switch.';
    const timingOut = (location, message = timeoutMessage) => {
      const source = editor(location);
      source.workspace.workspaceFile = { scheme: 'file', fsPath: first.target };
      source.workspace.updateWorkspaceFolders = () => assert.fail('Do not replace an unidentified chat workspace');
      source.extensions = { getExtension: () => ({ async activate() {} }) };
      source.commands.getCommands = async () => ['sweetiebot.codex.prepareWorkspaceHandoff'];
      const execute = source.commands.executeCommand;
      source.commands.executeCommand = async function (id, ...args) {
        if (id === 'sweetiebot.codex.prepareWorkspaceHandoff') throw new Error(message);
        return execute.call(this, id, ...args);
      };
      source.warnings = [];
      source.window = { showWarningMessage: message => source.warnings.push(message),
        tabGroups: { all: [], async close() { assert.fail('Do not close source editors on identity timeout'); } } };
      return source;
    };
    const timedOut = timingOut(root);
    assert.equal(await routeBranch(timedOut, { rootUri: { fsPath: root } },
      { ...options, branch: 'identity-timeout', create: true }), true);
    const fallbackOpen = timedOut.commands.calls.at(-1);
    assert.equal(fallbackOpen[0], 'vscode.openFolder');
    assert.deepEqual(fallbackOpen[2], { forceNewWindow: true });
    assert.notEqual(fallbackOpen[1].fsPath, first.target);
    const fallbackCheckout = await openedRoot({ target: fallbackOpen[1].fsPath });
    assert.equal(git('-C', fallbackCheckout, 'branch', '--show-current'), 'identity-timeout');
    assert.equal(git('-C', fallbackCheckout, 'status', '--porcelain'), '');
    assert.equal(git('-C', root, 'status', '--porcelain'), initialStatus);
    assert.equal(git('-C', root, 'diff', '--cached', '--binary'), initialIndex);
    assert.equal(git('-C', root, 'branch', '--show-current'), 'main');
    assert.equal(await openedRoot(first), root);
    assert.equal(await fs.readFile(path.join(root, 'untracked.txt'), 'utf8'), 'untracked addition\n');
    assert.equal(JSON.parse(await fs.readFile(path.join(path.dirname(fallbackCheckout), '.sweetiebot-workspace.json'), 'utf8')).kind,
      'topic-worktree');
    assert(!timedOut.commands.calls.some(call => /Handoff\.save|resumeWorkspaceHandoff/.test(call[0])));
    assert.match(timedOut.warnings[0], /separate window.*Pending edits remain.*not moved/);

    const reopenTimeout = timingOut(root);
    assert.equal(await routeBranch(reopenTimeout, { rootUri: { fsPath: root } },
      { ...options, branch: 'identity-timeout' }), true);
    const reopened = reopenTimeout.commands.calls.at(-1);
    assert.deepEqual(reopened[2], { forceNewWindow: true });
    assert.equal(await openedRoot({ target: reopened[1].fsPath }), fallbackCheckout);
    const fallbackHome = timingOut(fallbackCheckout);
    assert.equal(await routeBranch(fallbackHome, { rootUri: { fsPath: fallbackCheckout } },
      { ...options, branch: 'main' }), true);
    assert.equal(await openedRoot({ target: fallbackHome.commands.calls.at(-1)[1].fsPath }), root);

    const activeFailure = timingOut(root, 'Cannot identify the active Codex turn; the checkout was not switched.');
    await assert.rejects(routeBranch(activeFailure, { rootUri: { fsPath: root } },
      { ...options, branch: 'identity-timeout' }), /Cannot identify the active Codex turn/);
    assert.equal(activeFailure.commands.calls.length, 0, 'Do not fall back after an active-turn safety failure');
    const owner = createWindowOwner();
    await owner.activate([fallbackCheckout], fallbackOpen[1].fsPath);
    try {
      const occupied = timingOut(root);
      await assert.rejects(routeBranch(occupied, { rootUri: { fsPath: root } },
        { ...options, branch: 'identity-timeout' }), { code: 'SWEETIEBOT_WORKTREE_OWNED' });
      assert.equal(occupied.commands.calls.length, 0, 'Do not fall back to an occupied worktree');
      assert.equal(occupied.warnings.length, 0);
    } finally { await owner.release(); }

    const topicEditor = editor(root);
    const sourceTab = { input: { uri: { scheme: 'file', fsPath: path.join(root, 'file.txt') } }, isActive: true };
    let closedSourceTab = false;
    topicEditor.window = { tabGroups: { all: [{ viewColumn: 1, tabs: [sourceTab] }],
      async close(tabs) { closedSourceTab = tabs.includes(sourceTab); return true; } } };
    const savedBuffer = 'unsaved editor text\n';
    let savedWorktree;
    topicEditor.workspace.textDocuments = [{ uri: { scheme: 'file', fsPath: path.join(root, 'file.txt') },
      isDirty: true, async save() {
        await fs.writeFile(this.uri.fsPath, savedBuffer);
        savedWorktree = git('-C', root, 'diff', '--binary');
        this.isDirty = false;
        return true;
      } }];
    assert.equal(await routeBranch(topicEditor, { rootUri: { fsPath: root } },
      { ...options, branch: 'topic', create: true, start: 'main' }), true);
    assert.deepEqual(topicEditor.commands.calls.at(-1)[2], { forceReuseWindow: true },
      'The selected branch replaces this window so the same Codex chat can follow');
    assert.equal(topicEditor.workspace.workspaceFolders[0].uri.fsPath, root,
      'The originating main workspace and Codex session remain untouched');
    const topicWorkspace = topicEditor.commands.calls.at(-1)[1].fsPath;
    const topic = await openedRoot({ target: topicWorkspace });
    assert(closedSourceTab, 'A new branch must close editors that still point into main');
    assert(topicEditor.commands.calls.some(call => call[0] === 'vscode.open' &&
      call[1].fsPath === path.join(topic, 'file.txt')), 'The open working file follows the new branch');
    const editorHandoff = topicEditor.commands.calls.at(-2);
    assert.equal(editorHandoff[0], 'sweetiebot.editorHandoff.save');
    assert.equal(editorHandoff[1], topicWorkspace);
    assert.equal(editorHandoff[2][0].uri.fsPath, path.join(topic, 'file.txt'),
      'The replacement window can restore the file from the topic checkout');
    assert.equal(path.dirname(path.dirname(topic)), path.join(baseDirectory, 'repo'));
    assert.match(path.basename(path.dirname(topic)), /^topic-(?:\d+-)?[a-z]+$/);
    assert.equal(path.dirname(path.dirname(topicWorkspace)), path.join(baseDirectory, 'repo'));
    assert.equal(path.basename(topicWorkspace), path.basename(path.dirname(topicWorkspace)) + '.code-workspace');
    assert.equal(git('-C', topic, 'branch', '--show-current'), 'topic');
    assert.equal(git('-C', root, 'branch', '--show-current'), 'main', 'Never switch the shared main folder');
    assert.equal(await originalRepository(topic, options), root);
    assert.equal(await fs.readFile(path.join(topic, 'file.txt'), 'utf8'), savedBuffer);
    assert.equal(git('-C', topic, 'status', '--porcelain'), initialStatus,
      'New Branch transfers staged, unstaged, partially staged and untracked changes without Codex');
    assert.equal(git('-C', topic, 'diff', '--cached', '--binary'), initialIndex);
    assert.equal(git('-C', topic, 'diff', '--binary'), savedWorktree);
    assert.deepEqual(await fs.readFile(path.join(topic, 'new.pdf')), document);
    assert.deepEqual(execFileSync('git', ['-C', topic, 'show', ':staged.pdf']), document);
    assert.equal(git('-C', root, 'status', '--porcelain'), '', 'Verified transfer cleans main');
    await fs.unlink(peerMarker);
    await fs.access(path.join(root, '.git', 'sweetiebot-worktree-transfer'));
    const recovery = path.join(path.dirname(topic), '.sweetiebot-handoff-backup');
    assert.equal((await fs.readFile(path.join(recovery, 'index.patch'), 'utf8')).trim(), initialIndex);
    assert.equal(await fs.readFile(path.join(recovery, 'files/untracked.txt'), 'utf8'), 'untracked addition\n');
    await fs.writeFile(path.join(topic, 'file.txt'), 'private topic edit\n');
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), 'committed main\n');
    const returning = editor(topic);
    const draftValues = new Map();
    const draftRepository = { rootUri: { fsPath: topic }, inputBox: { value: 'Private topic draft' } };
    let openedDraftRepository;
    const draftGit = {
      repositories: [draftRepository],
      onDidOpenRepository(listener) { openedDraftRepository = listener; return { dispose() {} }; }
    };
    returning.extensions = { getExtension: id => id === 'vscode.git' ? ({ activate: async () => ({ getAPI: () => draftGit }) }) : undefined };
    returning.window = { showWarningMessage: message => assert.fail(message) };
    await registerCommitDrafts(returning, {
      subscriptions: [],
      globalState: {
        get: key => draftValues.get(key),
        update: async (key, value) => value === undefined ? draftValues.delete(key) : draftValues.set(key, value)
      }
    });
    assert.equal(await routeBranch(returning, draftRepository, { ...options, branch: 'main' }), true);
    assert.equal(await openedRoot({ target: returning.commands.calls.at(-1)[1].fsPath }), root);
    const mainDraftRepository = { rootUri: { fsPath: root }, inputBox: { value: '' } };
    openedDraftRepository(mainDraftRepository);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mainDraftRepository.inputBox.value, '', 'Returning to shared main must not copy a topic draft');
    draftRepository.inputBox.value = '';
    openedDraftRepository(draftRepository);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(draftRepository.inputBox.value, 'Private topic draft', 'Reopening topic restores its own draft');
    assert.equal(await fs.readFile(path.join(topic, 'file.txt'), 'utf8'), 'private topic edit\n', 'Returning home preserves private topic edits');
    const reopening = editor(root);
    await routeBranch(reopening, { rootUri: { fsPath: root } }, { ...options, branch: 'topic', existingOnly: true });
    assert.equal(await openedRoot({ target: reopening.commands.calls.at(-1)[1].fsPath }), topic);

    // A busy topic may not move the initiating window or its conversation.
    const ownerWindow = editor(topic);
    ownerWindow.workspace.workspaceFile = { scheme: 'file', fsPath: topicWorkspace };
    const activityContext = { subscriptions: [] };
    const activeOwner = createWindowOwner();
    await activeOwner.activate([topic], topicWorkspace);
    await registerManagedWindowActivity(ownerWindow, activityContext, {
      groups: [path.dirname(topic)], uuid: 'ci-live-window', pid: process.pid
    });
    try {
      const sessionFile = path.join(path.dirname(topic),
        '.sweetiebot-session-' + process.pid + '-ci-live-window.json');
      const published = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
      assert.deepEqual(published.roots, [topic]);
      assert.equal(published.workspaceFile, topicWorkspace);
      const switchingWindow = editor(root);
      await assert.rejects(routeBranch(switchingWindow, { rootUri: { fsPath: root } },
        { ...options, branch: 'topic' }), { code: 'SWEETIEBOT_WORKTREE_OWNED' });
      assert.deepEqual(switchingWindow.commands.calls, [],
        'Refuse before opening a window, moving editors, or interrupting Codex');
      assert.equal(git('-C', root, 'branch', '--show-current'), 'main');
      assert.equal(git('-C', topic, 'branch', '--show-current'), 'topic');
    } finally {
      await activeOwner.release();
      await stopManagedWindowActivity();
    }
    assert.equal(await fs.stat(path.join(path.dirname(topic),
      '.sweetiebot-session-' + process.pid + '-ci-live-window.json')).then(
      () => true, () => false), false, 'Stopping the owner removes its live-session marker');

    // A failed destination apply must retain the source and a recovery copy.
    await fs.writeFile(path.join(root, 'file.txt'), 'preserve on failed transfer\n');
    git('-C', root, 'add', 'file.txt');
    const failedStatus = git('-C', root, 'status', '--porcelain');
    const failedIndex = git('-C', root, 'diff', '--cached');
    let failedDestination;
    await assert.rejects(routeBranch(editor(root), { rootUri: { fsPath: root } }, {
      ...options, branch: 'failed-transfer', create: true,
      run: async args => {
        const result = git(...args);
        if (args.includes('worktree') && args.includes('add')) {
          failedDestination = args[args.indexOf('--') + 1];
          await fs.writeFile(path.join(failedDestination, 'file.txt'), 'conflicting destination\n');
        }
        return result;
      }
    }), /recovery copy is saved/);
    assert.equal(git('-C', root, 'status', '--porcelain'), failedStatus);
    assert.equal(git('-C', root, 'diff', '--cached'), failedIndex);
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), 'preserve on failed transfer\n');
    assert.equal((await fs.readFile(path.join(path.dirname(failedDestination),
      '.sweetiebot-handoff-backup/index.patch'), 'utf8')).trim(), failedIndex);
    const rejected = editor(root);
    rejected.extensions = { getExtension: () => ({ async activate() {} }) };
    rejected.commands.getCommands = async () => ['sweetiebot.codex.prepareWorkspaceHandoff'];
    rejected.commands.executeCommand = async function (id, ...args) {
      this.calls.push([id, ...args]);
      if (id === 'sweetiebot.codex.prepareWorkspaceHandoff') return { threadId: 'fixture', relative: '', wasActive: true };
    };
    rejected.workspace.workspaceFile = { scheme: 'file', fsPath: first.target };
    rejected.workspace.updateWorkspaceFolders = () => false;
    const buffer = 'saved buffer with separate staging\n';
    const originalTab = { input: { uri: { scheme: 'file', fsPath: path.join(root, 'file.txt') } } };
    rejected.window = { tabGroups: { all: [{ viewColumn: 1, tabs: [originalTab] }],
      async close(tabs) { assert(!tabs.includes(originalTab), 'A refused window handoff keeps the source tab'); return true; } } };
    rejected.workspace.textDocuments = [{ uri: originalTab.input.uri, isDirty: true,
      async save() { await fs.writeFile(this.uri.fsPath, buffer); this.isDirty = false; return true; } }];
    await assert.rejects(routeBranch(rejected, { rootUri: { fsPath: root } },
      { ...options, branch: 'window-refused', create: true, start: 'main' }), /could not update/);
    assert.equal(git('-C', root, 'diff', '--cached'), failedIndex, 'A refused handoff keeps the original index');
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), buffer);
    assert(rejected.commands.calls.some(call => call[0] === 'sweetiebot.codex.resumeWorkspaceHandoff' &&
      call[1].destination === root), 'A refused handoff resumes the same chat in its source');
    git('-C', root, 'restore', '--source=HEAD', '--staged', '--worktree', 'file.txt');

    await fs.writeFile(path.join(root, 'draft.txt'), 'untracked task work\n');
    await fs.writeFile(path.join(root, 'file.txt'), 'pending shared main\n');
    git('-C', root, 'add', 'file.txt');
    const movingIndex = git('-C', root, 'diff', '--cached');
    const moving = editor(root);
    moving.extensions = { getExtension: () => ({ async activate() {} }) };
    moving.commands.getCommands = async () => ['sweetiebot.codex.prepareWorkspaceHandoff'];
    const ordinaryExecute = moving.commands.executeCommand;
    moving.commands.executeCommand = async function (id, ...args) {
      if (id === 'sweetiebot.codex.prepareWorkspaceHandoff') return { threadId: 'fixture', relative: '', wasActive: true };
      return ordinaryExecute.call(this, id, ...args);
    };
    // Exercise the warm fast path with staged and untracked edits and an
    // active Codex thread, not merely an empty worktree.
    await maintain(root, { base: baseDirectory, count: 1 });
    const warmSlots = async () => (await fs.readdir(path.join(baseDirectory, 'repo')))
      .filter(name => name.startsWith('.prepared-'));
    assert.equal((await warmSlots()).length, 1);
    await routeBranch(moving, { rootUri: { fsPath: root } }, { ...options, branch: 'moving-task', create: true });
    assert.equal((await warmSlots()).length, 0, 'New Branch adopts the prepared checkout');
    const moved = await openedRoot({ target: moving.commands.calls.at(-1)[1].fsPath });
    assert.equal(await fs.readFile(path.join(moved, 'file.txt'), 'utf8'), 'pending shared main\n');
    assert.equal(await fs.readFile(path.join(moved, 'draft.txt'), 'utf8'), 'untracked task work\n');
    assert.equal(git('-C', moved, 'diff', '--cached'), movingIndex, 'Keep the user\'s existing staging');
    assert.equal(git('-C', root, 'status', '--porcelain'), '', 'Transferred changes leave main clean');
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), 'committed main\n');
    assert.equal(await fs.stat(path.join(root, 'draft.txt')).then(() => true, () => false), false);

    assert(moving.commands.calls.some(call => call[0] === 'sweetiebot.codexHandoff.save'));

    // Saved workspaces switch folders without reopening the workbench.
    moving.workspace.workspaceFile = { scheme: 'file', fsPath: first.target };
    moving.commands.calls.length = 0;
    let folderUpdate;
    moving.workspace.updateWorkspaceFolders = (...args) => {
      folderUpdate = args;
      assert(moving.commands.calls.some(call => call[0] === 'sweetiebot.codexHandoff.save'),
        'Save the same-chat handoff before an extension-host restart');
      return true;
    };
    const topicOwner = createWindowOwner();
    await topicOwner.activate([topic], topicWorkspace);
    try {
      await assert.rejects(routeBranch(moving, { rootUri: { fsPath: root } }, { ...options, branch: 'topic' }),
        { code: 'SWEETIEBOT_WORKTREE_OWNED' });
      assert.equal(folderUpdate, undefined);
      assert.deepEqual(moving.commands.calls, [], 'The existing chat and saved workspace are untouched');
    } finally {
      await topicOwner.release();
    }
    await routeBranch(moving, { rootUri: { fsPath: root } }, { ...options, branch: 'topic' });
    assert.deepEqual(folderUpdate, [0, 1, { uri: { fsPath: topic }, name: 'Repo' }]);
    // A later root can switch without removing the first root or restarting
    // the host solely because unrelated roots were included in the splice.
    const multi = editor(root);
    const other = path.join(temporary, 'other');
    const trailing = path.join(temporary, 'trailing');
    await fs.mkdir(other);
    await fs.mkdir(trailing);
    multi.workspace.workspaceFile = { scheme: 'file', fsPath: first.target };
    multi.workspace.workspaceFolders.unshift({ uri: { scheme: 'file', fsPath: other }, name: 'Other' });
    multi.workspace.workspaceFolders.push({ uri: { scheme: 'file', fsPath: trailing }, name: 'Trailing' });
    let multiUpdate;
    multi.workspace.updateWorkspaceFolders = (...args) => { multiUpdate = args; return true; };
    assert.equal(await routeBranch(multi, { rootUri: { fsPath: root } }, { ...options, branch: 'topic' }), true);
    assert.deepEqual(multiUpdate, [1, 1, { uri: { fsPath: topic }, name: 'Repo' }]);
    assert(moving.commands.calls.some(call => call[0] === 'sweetiebot.codexHandoff.save'),
      'Preserve the Codex handoff in the initiating window');
    assert(!moving.commands.calls.some(call => ['vscode.openFolder', 'workbench.action.closeWindow'].includes(call[0])),
      'Do not open a second window or close the initiating one');

    // A failed window reuse must not close the source window or change its workspace.
    folderUpdate = undefined;
    const failedFocus = editor(root);
    failedFocus.commands.executeCommand = async function (...args) {
      this.calls.push(args);
      if (args[0] === 'vscode.openFolder') throw new Error('Cannot focus existing window');
    };
    await assert.rejects(routeBranch(failedFocus, { rootUri: { fsPath: root } },
      { ...options, branch: 'topic' }), /Cannot focus existing window/);
    assert.deepEqual(failedFocus.commands.calls.map(call => call[0]), ['vscode.openFolder']);
    assert.equal(folderUpdate, undefined);

    // When the owner is gone, keep this window and its Codex handoff.
    moving.commands.calls.length = 0;
    await routeBranch(moving, { rootUri: { fsPath: root } }, { ...options, branch: 'topic' });
    assert.deepEqual(folderUpdate, [0, 1, { uri: { fsPath: topic }, name: 'Repo' }]);
    assert(!moving.commands.calls.some(call => call[0] === 'vscode.openFolder'),
      'A released owner permits reopening the existing worktree');
    assert(!moving.commands.calls.some(call => call[0] === 'workbench.action.closeWindow'),
      'Keep the initiating window when no live topic window exists');
    const saved = moving.commands.calls.find(call => call[0] === 'sweetiebot.codexHandoff.save')[1];
    assert.equal(saved.workspace, first.target, 'Keep the existing workspace identity');
    assert.equal(saved.plan.destination, topic);

    // Returning to main keeps the same workspace and chat, too.
    moving.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: topic }, name: 'Repo' }];
    moving.commands.calls.length = 0;
    assert.equal(await routeBranch(moving, { rootUri: { fsPath: topic } },
      { ...options, branch: 'main', forceNewWindow: true }), true);
    assert.deepEqual(folderUpdate, [0, 1, { uri: { fsPath: root }, name: 'Repo' }]);
    assert(!moving.commands.calls.some(call => call[0] === 'vscode.openFolder'),
      'Returning to main must keep the existing workbench');
    const homeHandoff = moving.commands.calls.find(call => call[0] === 'sweetiebot.codexHandoff.save')[1];
    assert.equal(homeHandoff.workspace, first.target);
    assert.equal(homeHandoff.plan.destination, root);
    assert.equal(await fs.readFile(path.join(topic, 'file.txt'), 'utf8'), 'private topic edit\n');
    assert.equal(git('-C', topic, 'branch', '--show-current'), 'topic');

    // Returning home reuses the initiating window even with a live main owner.
    const mainSession = path.join(first.directory, '.sweetiebot-session-2345-test.json');
    await fs.writeFile(mainSession,
      JSON.stringify({ pid: process.pid + 1, roots: [root], workspaceFile: first.target }));
    const mainSwitcher = editor(topic);
    assert.equal(await routeBranch(mainSwitcher, { rootUri: { fsPath: topic } },
      { ...options, branch: 'main' }), true);
    assert.deepEqual(mainSwitcher.commands.calls.map(call => call[0]), ['vscode.openFolder']);
    assert.equal(await openedRoot({ target: mainSwitcher.commands.calls[0][1].fsPath }), root);
    assert.deepEqual(mainSwitcher.commands.calls[0][2], { forceReuseWindow: true });
    await fs.rm(mainSession);
    moving.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: root }, name: 'Repo' }];

    await fs.writeFile(path.join(root, 'draft.txt'), 'untracked task work\n');
    moving.commands.calls.length = 0;
    await routeBranch(moving, { rootUri: { fsPath: root } },
      { ...options, branch: 'smooth-task', create: true });
    const smooth = folderUpdate[2].uri.fsPath;
    assert.equal(git('-C', smooth, 'branch', '--show-current'), 'smooth-task');
    assert.equal(git('-C', root, 'branch', '--show-current'), 'main');
    assert.equal(await fs.readFile(path.join(smooth, 'draft.txt'), 'utf8'), 'untracked task work\n');
    assert.equal(git('-C', root, 'status', '--porcelain'), '', 'A saved workspace also moves pending files off main');
    assert(!moving.commands.calls.some(call => call[0] === 'vscode.openFolder'),
      'Creating a branch also keeps the existing workbench');

    // A new branch from an existing topic must also use a new worktree.
    moving.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: moved }, name: 'Repo' }];
    const topicIndex = git('-C', moved, 'diff', '--cached');
    moving.commands.calls.length = 0;
    await routeBranch(moving, { rootUri: { fsPath: moved } },
      { ...options, branch: 'from-topic', create: true, start: 'refs/heads/main' });
    const fromTopic = folderUpdate[2].uri.fsPath;
    assert.equal(git('-C', fromTopic, 'branch', '--show-current'), 'from-topic');
    assert.equal(git('-C', fromTopic, 'rev-parse', 'HEAD'), git('-C', root, 'rev-parse', 'main'));
    assert.equal(git('-C', moved, 'branch', '--show-current'), 'moving-task');
    // An unowned linked checkout is reopened without checking out its ref again.
    const topicSwitcher = editor(topic);
    assert.equal(await routeBranch(topicSwitcher, { rootUri: { fsPath: topic } },
      { ...options, branch: 'moving-task' }), true);
    assert.equal(await openedRoot({ target: topicSwitcher.commands.calls.at(-1)[1].fsPath }), moved);
    assert.equal(git('-C', root, 'branch', '--show-current'), 'main');
    assert.equal(await fs.readFile(path.join(fromTopic, 'draft.txt'), 'utf8'), 'untracked task work\n');
    assert.equal(git('-C', fromTopic, 'diff', '--cached'), topicIndex);
    assert.equal(git('-C', moved, 'status', '--porcelain'), '', 'Topic-to-topic handoff also moves pending edits');

    assert(!moving.commands.calls.some(call => call[0] === 'vscode.openFolder'));
    // Topic-only committed files can carry pending edits to main without
    // copying the topic's other commits or automatically staging those files.
    git('-C', moved, 'switch', '-c', 'topic-only-files');
    await fs.writeFile(path.join(moved, 'topic-only.txt'), 'topic preimage\n');
    await fs.writeFile(path.join(moved, 'unrelated-topic.txt'), 'leave behind\n');
    git('-C', moved, 'add', 'topic-only.txt', 'unrelated-topic.txt');
    git('-C', moved, 'commit', '-m', 'Topic fixture');
    await fs.appendFile(path.join(moved, 'topic-only.txt'), 'pending edit\n');
    const missingEditor = editor(moved);
    await routeBranch(missingEditor, { rootUri: { fsPath: moved } },
      { ...options, branch: 'missing-preimage', create: true, start: 'main' });
    const missing = await openedRoot({ target: missingEditor.commands.calls.at(-1)[1].fsPath });
    assert.equal(await fs.readFile(path.join(missing, 'topic-only.txt'), 'utf8'), 'topic preimage\npending edit\n');
    assert.equal(git('-C', missing, 'diff', '--cached'), '');
    assert.equal(git('-C', missing, 'rev-parse', 'HEAD'), git('-C', root, 'rev-parse', 'main'));
    await assert.rejects(fs.stat(path.join(missing, 'unrelated-topic.txt')), { code: 'ENOENT' });
    assert.equal(git('-C', moved, 'status', '--porcelain'), '');
    git('-C', moved, 'switch', 'moving-task');

    const forkScript = path.join(temporary, 'fork_fixture.py');
    await fs.writeFile(forkScript, [
      'import subprocess, sys',
      'head = subprocess.check_output(["git", "symbolic-ref", "HEAD"], text=True).strip()',
      'assert head == sys.argv[4], "Expected the job owner HEAD under the helper lock"',
      'subprocess.run(["git", "worktree", "add", "-b", sys.argv[3], "--", sys.argv[5], sys.argv[2]], check=True)'
    ].join('\n'));
    await routeBranch(moving, { rootUri: { fsPath: moved } }, {
      ...options, branch: 'pending-from-topic', create: true, forkScript,
      source: 'refs/heads/main', expectedHead: 'refs/heads/moving-task'
    });
    assert.equal(git('-C', folderUpdate[2].uri.fsPath, 'branch', '--show-current'), 'pending-from-topic');
    await assert.rejects(routeBranch(moving, { rootUri: { fsPath: moved } }, {
      ...options, branch: 'stale-from-topic', create: true, forkScript,
      source: 'refs/heads/main', expectedHead: 'refs/heads/stale'
    }), /active branch changed/);
    assert.equal(git('-C', root, 'branch', '--show-current'), 'main');
    moving.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: root }, name: 'Repo' }];

    moving.commands.calls.length = 0;
    moving.workspace.updateWorkspaceFolders = () => false;
    await assert.rejects(routeBranch(moving, { rootUri: { fsPath: root } },
      { ...options, branch: 'topic' }), /could not update/);
    assert(moving.commands.calls.some(call => call[0] === 'sweetiebot.codexHandoff.clear'));
    assert(moving.commands.calls.some(call => call[0] === 'sweetiebot.codex.resumeWorkspaceHandoff' && call[1].destination === root),
      'A rejected folder update resumes the chat in its original checkout');

    const legacy = path.join(baseDirectory, 'legacy', 'repo');
    await fs.mkdir(path.dirname(legacy), { recursive: true });
    git('clone', '--local', root, legacy);
    // Clones do not inherit local author identity; avoid runner defaults.
    git('-C', legacy, 'config', 'user.name', 'Test');
    git('-C', legacy, 'config', 'user.email', 'test@example.invalid');
    git('-C', legacy, 'remote', 'set-url', 'origin', 'git@github.com:owner/repo.git');
    assert.equal(await reconnectManagedMain(editor(legacy), options), true, 'Clean legacy main reconnects to the original');
    await fs.writeFile(path.join(legacy, 'file.txt'), 'separate old edits\n');
    await assert.rejects(reconnectManagedMain(editor(legacy), options), /separate pending edits/);
    assert.equal(await fs.readFile(path.join(legacy, 'file.txt'), 'utf8'), 'separate old edits\n');
    git('-C', legacy, 'add', 'file.txt');
    git('-C', legacy, 'commit', '-m', 'Unpublished legacy-only commit');
    // A legacy clone can own linked worktrees too. Selecting an occupied
    // branch must navigate to its existing checkout, not Git checkout again.
    const legacyTopic = path.join(temporary, 'legacy-linked-topic');
    git('-C', legacy, 'worktree', 'add', '-b', 'legacy-topic', legacyTopic);
    await fs.writeFile(path.join(legacyTopic, 'only-here.txt'), 'pending topic file\n');
    const legacySwitcher = editor(legacy);
    assert.equal(await routeBranch(legacySwitcher, { rootUri: { fsPath: legacy } },
      { ...options, branch: 'legacy-topic' }), true);
    assert.equal(await openedRoot({ target: legacySwitcher.commands.calls.at(-1)[1].fsPath }),
      legacyTopic, 'Legacy clone reuses the worktree in its own Git database');
    assert.equal(git('-C', legacy, 'branch', '--show-current'), 'main');
    assert.equal(await fs.readFile(path.join(legacyTopic, 'only-here.txt'), 'utf8'),
      'pending topic file\n', 'Existing untracked files remain in that worktree');
    await assert.rejects(reconnectManagedMain(editor(legacy), options), /separate commits/,
      'A legacy clone cannot be reconnected just because its own main contains its commit');
    assert.equal(await reconnectManagedMain(editor(topic), options), false, 'Topic windows stay disconnected');
    git('-C', root, 'switch', '-c', 'external-topic');
    await fs.writeFile(path.join(root, 'file.txt'), 'original topic edits\n');
    git('-C', root, 'add', 'file.txt');
    await fs.writeFile(path.join(root, 'file.txt'), 'additional unstaged topic edits\n');
    const originalStatus = git('-C', root, 'status', '--porcelain');
    const originalIndex = git('-C', root, 'diff', '--cached');
    await assert.rejects(mainRoot(root, options),
      error => error.code === 'SWEETIEBOT_ORIGINAL_ON_TOPIC');
    const homeWithoutMain = editor(root);
    const [firstMain, secondMain] = await Promise.all([
      openIndependentWorkspace(editor(root), options),
      openIndependentWorkspace(editor(root), options),
      routeBranch(homeWithoutMain, { rootUri: { fsPath: root } }, { ...options, branch: 'main' })
    ]);
    const oldMain = await openedRoot(firstMain);
    assert.equal(await openedRoot(secondMain), oldMain, 'Concurrent new windows share one main checkout');
    assert.equal(await openedRoot({ target: homeWithoutMain.commands.calls.at(-1)[1].fsPath }), oldMain,
      'Home also works when main was free');
    assert.equal(git('-C', root, 'worktree', 'list', '--porcelain').split('\n')
      .filter(line => line === 'branch refs/heads/main').length, 1);
    assert.notEqual(oldMain, root);
    await fs.writeFile(path.join(oldMain, 'pending.txt'), 'keep pending main edits');
    const home = editor(root);
    home.workspace.workspaceFile = { scheme: 'file', fsPath: first.target };
    let homeFolders;
    home.workspace.updateWorkspaceFolders = (_start, _count, ...folders) => {
      homeFolders = folders;
      return true;
    };
    assert.equal(await routeBranch(home, { rootUri: { fsPath: root } }, { ...options, branch: 'main' }), true);
    assert.deepEqual(homeFolders, [{ uri: { fsPath: oldMain }, name: 'Repo' }],
      'Home uses the existing main checkout in the current window');
    assert.equal(await openedRoot(await openIndependentWorkspace(editor(root), options)), oldMain);
    assert.equal(await reconnectManagedMain(editor(oldMain), options), false,
      'Background reconnection leaves the existing main window in place');
    assert.equal(git('-C', oldMain, 'branch', '--show-current'), 'main');
    assert.equal(await fs.readFile(path.join(oldMain, 'pending.txt'), 'utf8'), 'keep pending main edits');
    assert.equal(git('-C', root, 'branch', '--show-current'), 'external-topic');
    assert.equal(git('-C', root, 'status', '--porcelain'), originalStatus);
    assert.equal(git('-C', root, 'diff', '--cached'), originalIndex);
    assert.equal(await fs.readFile(path.join(root, 'file.txt'), 'utf8'), 'additional unstaged topic edits\n');
    const linkedMain = root;
    const originalTopicEditor = editor(root);
    assert.equal(await routeBranch(originalTopicEditor, { rootUri: { fsPath: root } }, {
      ...options, branch: 'new-from-original-topic', create: true, start: 'refs/heads/main'
    }), true, 'New Branch works when the original checkout is still on a topic');
    const newFromOriginal = await openedRoot({ target: originalTopicEditor.commands.calls.at(-1)[1].fsPath });
    assert.equal(git('-C', newFromOriginal, 'branch', '--show-current'), 'new-from-original-topic');
    assert.equal(git('-C', newFromOriginal, 'rev-parse', 'HEAD'), git('-C', root, 'rev-parse', 'main'));
    assert.equal(git('-C', root, 'branch', '--show-current'), 'external-topic');
    assert.equal(git('-C', root, 'status', '--porcelain'), '');
    assert.equal(git('-C', root, 'diff', '--cached'), '');
    assert.equal(git('-C', newFromOriginal, 'status', '--porcelain'), originalStatus);
    assert.equal(git('-C', newFromOriginal, 'diff', '--cached'), originalIndex);
    // Deleting from the source folder can detach it at the fetched upstream
    // tip while the checked-out local main still points to an older commit.
    git('-C', root, 'switch', '--detach', 'topic-only-files');
    const privateHead = git('-C', root, 'rev-parse', 'HEAD');
    const detachedHome = editor(root);
    assert.equal(await routeBranch(detachedHome, { rootUri: { fsPath: root } },
      { ...options, branch: 'main' }), true);
    assert.equal(await openedRoot({ target: detachedHome.commands.calls.at(-1)[1].fsPath }), oldMain);
    assert.equal(git('-C', root, 'rev-parse', 'HEAD'), privateHead);
    assert.equal(git('-C', root, 'branch', '--show-current'), '');
    // Reclaim an old managed main without changing files, commits, or staging.
    git('-C', root, 'switch', '--detach', 'main');
    assert.equal(await originalRepository(oldMain, options), root);
    await assert.rejects(mainRoot(oldMain, options), /pending edits/);
    assert.equal(git('-C', oldMain, 'branch', '--show-current'), 'main');
    assert.equal(git('-C', root, 'branch', '--show-current'), '');
    await fs.unlink(path.join(oldMain, 'pending.txt'));
    // Nonconflicting original edits may remain in place, including staging.
    await fs.writeFile(path.join(root, 'original-draft.txt'), 'source draft');
    git('-C', root, 'add', 'original-draft.txt');
    const sourceIndex = git('-C', root, 'diff', '--cached', '--binary');
    const mainHead = git('-C', oldMain, 'rev-parse', 'HEAD');
    assert.equal(await mainRoot(oldMain, options), root);
    assert.equal(git('-C', root, 'branch', '--show-current'), 'main');
    assert.equal(git('-C', root, 'diff', '--cached', '--binary'), sourceIndex);
    assert.equal(git('-C', oldMain, 'branch', '--show-current'), '');
    assert.equal(git('-C', oldMain, 'rev-parse', 'HEAD'), mainHead);
    assert.equal(await reconnectManagedMain(editor(oldMain), options), true,
      'Saved windows reconnect after main ownership moves to the source folder');
    const sourceMainOne = await openIndependentWorkspace(editor(root), options);
    const sourceMainTwo = await openIndependentWorkspace(editor(oldMain), options);
    assert.notEqual(sourceMainOne.target, sourceMainTwo.target);
    assert.equal(await openedRoot(sourceMainOne), root);
    assert.equal(await openedRoot(sourceMainTwo), root);
    // An explicit later detach invalidates the migration receipt.
    const migratedHead = path.join(git('-C', oldMain, 'rev-parse', '--absolute-git-dir'), 'HEAD');
    const migratedStamp = await fs.stat(migratedHead);
    await fs.utimes(migratedHead, migratedStamp.atime, new Date(migratedStamp.mtimeMs + 5000));
    assert.equal(await reconnectManagedMain(editor(oldMain), options), false);

    // Reproduce an older install whose primary Git directory is managed,
    // while the real source folder is a detached linked checkout.
    const managedPrimary = path.join(baseDirectory, 'second-repo', 'legacy-primary', 'second-repo');
    const canonical = path.join(githubDirectory, 'owner', 'second-repo');
    await fs.mkdir(managedPrimary, {recursive: true});
    git('init', '-b', 'main', managedPrimary);
    git('-C', managedPrimary, 'config', 'user.name', 'Test');
    git('-C', managedPrimary, 'config', 'user.email', 'test@example.invalid');
    git('-C', managedPrimary, 'remote', 'add', 'origin', 'https://github.com/owner/second-repo.git');
    await fs.writeFile(path.join(managedPrimary, 'file.txt'), 'first version\n');
    git('-C', managedPrimary, 'add', 'file.txt');
    git('-C', managedPrimary, 'commit', '-m', 'Synthetic base');
    git('-C', managedPrimary, 'worktree', 'add', '--detach', canonical);
    await fs.writeFile(path.join(managedPrimary, 'file.txt'), 'main version\n');
    git('-C', managedPrimary, 'add', 'file.txt');
    git('-C', managedPrimary, 'commit', '-m', 'Synthetic main advance');
    assert.equal(await originalRepository(managedPrimary, options), canonical,
      'A managed Git common directory must not hide the original source folder');
    await fs.writeFile(path.join(canonical, 'file.txt'), 'private original edit\n');
    const beforeRefusal = git('-C', canonical, 'status', '--porcelain');
    await assert.rejects(mainRoot(managedPrimary, options));
    assert.equal(git('-C', managedPrimary, 'branch', '--show-current'), 'main',
      'A refused canonical checkout restores the previous main owner');
    assert.equal(git('-C', canonical, 'branch', '--show-current'), '');
    assert.equal(git('-C', canonical, 'status', '--porcelain'), beforeRefusal);
    assert.equal(await fs.readFile(path.join(canonical, 'file.txt'), 'utf8'), 'private original edit\n');
    git('-C', canonical, 'restore', '--worktree', 'file.txt');
    assert.equal(await mainRoot(managedPrimary, options), canonical);
    assert.equal(git('-C', canonical, 'branch', '--show-current'), 'main');
    assert.equal(git('-C', managedPrimary, 'branch', '--show-current'), '');
    assert.equal(await openedRoot(await openIndependentWorkspace(editor(managedPrimary), options)), canonical);

    // Only an explicit completed deletion can reroute other detached windows.
    const retired = path.join(baseDirectory, 'retired');
    git('-C', root, 'worktree', 'add', '-b', 'to-delete', retired, 'main');
    git('-C', retired, 'checkout', '--detach', 'main');
    assert.equal(await reconnectDeletedBranch(editor(retired), options), false,
      'An ordinary detached checkout stays where the user put it');
    await recordDeletedBranchReturn({rootUri: {fsPath: retired}}, 'to-delete', 'main');
    assert.equal(await reconnectDeletedBranch(editor(retired), options), false, 'A surviving local branch blocks routing');
    git('-C', retired, 'branch', '-D', 'to-delete');
    await recordDeletedBranchReturn({rootUri: {fsPath: retired}}, 'to-delete', 'main');
    assert.equal(await reconnectDeletedBranch(editor(retired), {...options, ignorePid: process.pid}), false,
      'The initiating window uses its existing command route exactly once');
    const secondWindow = editor(retired);
    assert.equal(await reconnectDeletedBranch(secondWindow, options), true);
    assert.equal(await openedRoot({target: secondWindow.commands.calls.at(-1)[1].fsPath}), linkedMain);
    await fs.writeFile(path.join(retired, 'draft.txt'), 'keep this draft');
    assert.equal(await reconnectDeletedBranch(editor(retired), options), false, 'Other windows with new edits stay put');
    await fs.unlink(path.join(retired, 'draft.txt'));
    const headFile = path.join(git('-C', retired, 'rev-parse', '--absolute-git-dir'), 'HEAD');
    const stamp = await fs.stat(headFile);
    await fs.utimes(headFile, stamp.atime, new Date(stamp.mtimeMs + 5000));
    assert.equal(await reconnectDeletedBranch(editor(retired), options), false,
      'A later explicit checkout must not follow a stale deletion receipt');
    console.log('Shared main windows, deletion return, isolated topics, reconnection and legacy preservation passed.');
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
