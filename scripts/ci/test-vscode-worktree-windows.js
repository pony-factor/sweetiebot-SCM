'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { once } = require('node:events');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');

const source = path.resolve(__dirname, '../..');
const executable = process.argv[2];
const newBranchOnly = process.argv.includes('--new-branch-only');
const children = new Set();

async function run() {
  assert(executable && path.isAbsolute(executable), 'Pass the absolute path to the VS Code executable');
  const scratch = process.argv.slice(3).find(argument => argument !== '--new-branch-only') || '/tmp';
  const temporaryPath = await fs.mkdtemp(path.join(scratch, 'sb-vscode-'));
  const temporary = await fs.realpath(temporaryPath);
  // A short alias keeps macOS IPC socket paths within their length limit.
  let profile = path.join(temporaryPath, 'profile');
  const shared = path.join(temporaryPath, 'shared');
  const extensions = path.join(temporary, 'extensions');
  const fixture = path.join(extensions, 'sweetiebot.window-probe-1.0.0');
  const main = path.join(temporary, 'main');
  const topic = path.join(temporary, 'topic');
  const alias = path.join(temporary, 'topic-alias');
  const workspace = name => path.join(temporary, name + '.code-workspace');
  const probeFile = (name, suffix) => path.join(temporary, name + '.' + suffix + '.json');
  const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let startupFailure;
  const log = await fs.open(path.join(temporary, 'workbench.log'), 'wx');
  async function waitFor(name, suffix, predicate = () => true) {
    const deadline = Date.now() + 90000;
    let result;
    while (Date.now() < deadline) {
      if (startupFailure) throw startupFailure;
      result = await fs.readFile(probeFile(name, suffix), 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (result && predicate(result)) return result;
      await pause(150);
    }
    assert.fail('Timed out waiting for ' + name + '.' + suffix + ': ' + JSON.stringify(result));
  }
  function open(name) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.VSCODE_IPC_HOOK_CLI;
    const child = spawn(executable, ['--new-window', '--user-data-dir', profile, '--shared-data-dir', shared,
      '--extensions-dir', extensions, '--disable-workspace-trust',
      '--skip-welcome', '--skip-release-notes',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : []), workspace(name)], {
      env,
      stdio: ['ignore', log.fd, log.fd], detached: true
    });
    child.on('error', error => { startupFailure = error; });
    child.on('exit', (code, signal) => {
      if (code || signal) startupFailure = new Error(`VS Code window ${name} exited (${code ?? signal})`);
    });
    children.add(child);
    return child;
  }
  async function prepareProfile() {
    await fs.mkdir(path.join(profile, 'User'), { recursive: true });
    await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
      'update.mode': 'none', 'telemetry.telemetryLevel': 'off', 'extensions.autoCheckUpdates': false,
      'workbench.startupEditor': 'none'
    }));
  }
  async function stopChild(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(6000) });
    try { process.kill(-child.pid, 'SIGTERM'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    try { await exited; }
    catch {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      if (child.exitCode === null && child.signalCode === null)
        await once(child, 'exit', { signal: AbortSignal.timeout(6000) });
    }
  }
  async function send(name, action) {
    await fs.writeFile(probeFile(name, 'request.tmp'), JSON.stringify({ action }));
    await fs.rename(probeFile(name, 'request.tmp'), probeFile(name, 'request'));
  }
  async function request(name, action) {
    await fs.rm(probeFile(name, 'response'), { force: true });
    await send(name, action);
    return waitFor(name, 'response', result => result.action === action);
  }
  async function verifyNewBranchRestart(previous) {
    await fs.writeFile(path.join(main, 'notes.txt'), 'staged content\n');
    git('-C', main, 'add', 'notes.txt');
    await fs.appendFile(path.join(main, 'notes.txt'), 'unstaged content\n');
    await fs.writeFile(path.join(main, 'new.txt'), 'untracked content\n');
    const pending = git('-C', main, 'status', '--porcelain').toString();
    assert.equal(pending, 'MM notes.txt\n?? new.txt\n');
    await send('first', 'create-branch');
    const moved = await waitFor('first', 'activation', result => result.roots[0] !== main);
    assert.equal(moved.error, undefined);
    assert.notEqual(moved.pid, previous.pid, 'New Branch must exercise a fresh extension host');
    const [destination] = moved.roots;
    assert.equal(git('-C', destination, 'branch', '--show-current').toString().trim(), 'moved-edits');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && git('-C', main, 'status', '--porcelain').length) await pause(150);
    assert.equal(git('-C', main, 'status', '--porcelain').toString(), '',
      'The receiving extension host must clean main after a restart');
    assert.equal(git('-C', main, 'branch', '--show-current').toString().trim(), 'main');
    assert.equal(await fs.readFile(path.join(main, 'notes.txt'), 'utf8'), 'original\n');
    await assert.rejects(fs.access(path.join(main, 'new.txt')), { code: 'ENOENT' });
    assert.equal(git('-C', destination, 'status', '--porcelain').toString(), pending);
    assert.equal(git('-C', destination, 'show', ':notes.txt').toString(), 'staged content\n');
    assert.equal(await fs.readFile(path.join(destination, 'notes.txt'), 'utf8'), 'staged content\nunstaged content\n');
    assert.equal(await fs.readFile(path.join(destination, 'new.txt'), 'utf8'), 'untracked content\n');
  }
  try {
    git('init', '-b', 'main', main);
    await fs.writeFile(path.join(main, 'notes.txt'), 'original\n');
    git('-C', main, 'add', 'notes.txt');
    git('-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial');
    git('-C', main, 'worktree', 'add', '-b', 'topic', topic);
    await fs.symlink(topic, alias);
    await prepareProfile();
    await fs.mkdir(fixture, { recursive: true });
    await fs.writeFile(path.join(fixture, 'package.json'), JSON.stringify({
      name: 'window-probe', publisher: 'sweetiebot', version: '1.0.0', main: 'index.js',
      engines: { vscode: '^1.106.0' }, activationEvents: ['*']
    }));
    await fs.writeFile(path.join(fixture, 'index.js'), `
      const fs = require('node:fs/promises');
      const path = require('node:path');
      const vscode = require('vscode');
      const folder = ${JSON.stringify(temporary)};
      let stop, timer, routeBranch;
      exports.activate = async context => {
        if (!vscode.workspace.workspaceFile) return;
        const name = path.basename(vscode.workspace.workspaceFile.fsPath, '.code-workspace');
        const file = suffix => path.join(folder, name + '.' + suffix + '.json');
        const publish = async (suffix, data) => {
          await fs.writeFile(file(suffix + '.tmp'), JSON.stringify({ pid: process.pid,
            roots: vscode.workspace.workspaceFolders.map(f => f.uri.fsPath), ...data }));
          await fs.rename(file(suffix + '.tmp'), file(suffix));
        };
        try {
          const trust = require(${JSON.stringify(path.join(source, 'extension/branches/workspace/trust'))});
          trust.independentWorkspaceParent = () => path.join(folder, 'managed');
          const { registerWindowOwnership } = require(${JSON.stringify(path.join(source, 'extension/branches/workspace/ownership'))});
          const { routeBranch: route, registerSharedMain } = require(${JSON.stringify(path.join(source, 'extension/branches/shared-main'))});
          routeBranch = route;
          stop = await registerWindowOwnership(vscode, context);
          registerSharedMain(vscode, context);
        } catch (error) {
          console.error(error);
          await publish('activation', { error: error.code || error.message });
          return;
        }
        await publish('activation', {});
        timer = setInterval(async () => {
          const request = await fs.readFile(file('request'), 'utf8').catch(() => null);
          if (!request) return;
          await fs.unlink(file('request'));
          const { action } = JSON.parse(request);
          try {
            if (action.startsWith('open-window:')) {
              const target = action.slice('open-window:'.length);
              if (!['second', 'alias'].includes(target)) throw new Error('Unknown probe workspace');
              await vscode.commands.executeCommand('vscode.openFolder',
                vscode.Uri.file(path.join(folder, target + '.code-workspace')), { forceNewWindow: true });
              return;
            }
            if (action === 'reload') {
              await vscode.commands.executeCommand('workbench.action.reloadWindow');
              return;
            }
            const repository = { rootUri: vscode.workspace.workspaceFolders[0].uri };
            if (action === 'refuse-with-edits') {
              const document = await vscode.workspace.openTextDocument(path.join(repository.rootUri.fsPath, 'notes.txt'));
              const editor = await vscode.window.showTextDocument(document);
              if (!await editor.edit(edit => edit.insert(new vscode.Position(0, 0), 'unsaved buffer')))
                throw new Error('Could not edit the fixture buffer');
              let error;
              try { await routeBranch(vscode, repository, { branch: 'topic', platform: 'linux' }); }
              catch (failure) { error = failure.code || failure.message; }
              await publish('response', { action, error, dirty: document.isDirty, text: document.getText() });
              await vscode.commands.executeCommand('workbench.action.files.revert');
              return;
            }
            const baseDirectory = path.join(folder, 'managed');
            const target = action === 'create-branch'
              ? { branch: 'moved-edits', create: true, start: 'main' }
              : { branch: action };
            await routeBranch(vscode, repository, { ...target, baseDirectory });
            await publish('response', { action });
          } catch (error) { await publish('response', { action, error: error.code || error.message }); }
        }, 200);
        context.subscriptions.push({ dispose() { clearInterval(timer); } });
      };
      exports.deactivate = async () => { clearInterval(timer); await stop?.(); };
    `);
    for (const [name, root] of [['first', main], ['second', main], ['alias', alias]]) {
      await fs.writeFile(workspace(name), JSON.stringify({ folders: [{ path: path.relative(temporary, root) }] }));
    }

    const firstChild = open('first');
    let first;
    try {
      first = await waitFor('first', 'activation');
    } catch (error) {
      // Hosted macOS can fail to restore the first workbench window. Retry
      // only bootstrap with a fresh profile, never an ownership assertion.
      if (process.platform !== 'darwin' || !error.message.startsWith('Timed out waiting for first.activation:')) throw error;
      console.warn(error.message + '; retrying initial workbench launch with a fresh profile');
      await stopChild(firstChild);
      startupFailure = undefined;
      await fs.rm(probeFile('first', 'activation'), { force: true });
      profile = path.join(temporaryPath, 'profile-retry');
      await prepareProfile();
      open('first');
      first = await waitFor('first', 'activation');
    }
    assert.deepEqual(first.roots, [main]);
    assert.equal(first.error, undefined);
    if (newBranchOnly) {
      await verifyNewBranchRestart(first);
      console.log('Passed real VS Code New Branch restart check');
      return;
    }
    // Open additional windows through the running workbench, not a detached CLI
    // invocation whose delivery can depend on platform-specific app routing.
    await send('first', 'open-window:second');
    const second = await waitFor('second', 'activation');
    assert.deepEqual(second.roots, [main]);
    assert.equal(second.error, undefined);
    assert.notEqual(first.pid, second.pid, 'shared main runs in independent extension hosts');

    // A successful first-root update may restart before command completion.
    // Require the destination host itself to report ownership.
    await send('first', 'topic');
    const owner = await waitFor('first', 'activation', result => result.roots[0] === topic);
    assert.equal(owner.error, undefined);
    assert.notEqual(owner.pid, second.pid);
    await fs.writeFile(path.join(main, 'notes.txt'), 'staged content\n');
    git('-C', main, 'add', 'notes.txt');
    const refusal = await request('second', 'refuse-with-edits');
    assert.equal(refusal.error, 'SWEETIEBOT_WORKTREE_OWNED');
    assert.deepEqual(refusal.roots, [main]);
    assert.equal(refusal.dirty, true);
    assert.equal(refusal.text, 'unsaved bufferstaged content\n');
    assert.equal(await fs.readFile(path.join(main, 'notes.txt'), 'utf8'), 'staged content\n');
    assert.equal(git('-C', main, 'show', ':notes.txt').toString(), 'staged content\n');
    await send('first', 'open-window:alias');
    const duplicate = await waitFor('alias', 'activation');
    assert.equal(duplicate.error, 'SWEETIEBOT_WORKTREE_OWNED');
    assert.notEqual(duplicate.pid, owner.pid);

    await send('first', 'reload');
    const restarted = await waitFor('first', 'activation', result => result.pid !== owner.pid);
    assert.equal(restarted.error, undefined);
    assert.deepEqual(restarted.roots, [topic]);

    await send('first', 'main');
    const back = await waitFor('first', 'activation', result => result.roots[0] === main);
    assert.equal(back.error, undefined);
    assert.notEqual(back.pid, second.pid);
    // Wait for the second window itself to report successful activation on topic.
    await send('second', 'topic');
    const reopened = await waitFor('second', 'activation', result => result.roots[0] === topic);
    assert.equal(reopened.error, undefined);
    await verifyNewBranchRestart(back);
    if (startupFailure) throw startupFailure;
    console.log('Passed real VS Code multi-window ownership and New Branch restart checks');
  } catch (error) {
    const output = await fs.readFile(path.join(temporary, 'workbench.log'), 'utf8').catch(() => '');
    if (output) console.error(output.split('\n').slice(-80).join('\n'));
    throw error;
  } finally {
    await Promise.all([...children].map(stopChild));
    await log.close();
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
