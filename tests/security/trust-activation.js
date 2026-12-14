'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const manifest = require('../../extension/package.json');
assert.equal(manifest.capabilities.untrustedWorkspaces.supported, 'limited');
assert.equal(manifest.main, './trust-activation.js');

async function fixture(trusted) {
  let grant;
  const calls = { loaded: 0, started: 0, stopped: 0, prompts: 0, registrations: 0, scans: 0, scanRegistrations: 0 };
  const vscode = { workspace: {
    isTrusted: trusted,
    onDidGrantWorkspaceTrust(callback) { grant = callback; return { dispose() {} }; }
  } };
  const sandbox = { module: { exports: {} }, console, setImmediate,
    require(name) {
      if (name === 'vscode') return vscode;
      if (name === './branches/workspace/trust') return {
        registerIndependentWorkspaceTrustCommand() { calls.registrations++; },
        async promptForIndependentWorkspaceTrust() { calls.prompts++; }
      };
      if (name === './workspace-safety') return {
        registerWorkspaceSafetyScan() { calls.scanRegistrations++; },
        async promptForWorkspaceSafetyScan() { if (!vscode.workspace.isTrusted) calls.scans++; }
      };
      assert.equal(name, './extension');
      calls.loaded++;
      return {
        async activate() { calls.started++; },
        async deactivate() { calls.stopped++; }
      };
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../extension/trust-activation'), 'utf8'), sandbox);
  const extension = sandbox.module.exports;
  await extension.activate({ subscriptions: [] });
  await new Promise(resolve => setImmediate(resolve));
  return { calls, extension, vscode, grant: () => grant() };
}

async function testSafetyInventory() {
  const { inventory, promptForWorkspaceSafetyScan, COMMAND } = require('../../extension/workspace-safety');
  const FileType = { File: 1, Directory: 2, SymbolicLink: 64 };
  const read = [];
  const executed = [];
  const root = { name: "project", uri: { scheme: "file", path: "/project" } };
  const vscode = {
    FileType,
    Uri: { joinPath: (uri, name) => ({ ...uri, path: uri.path + "/" + name }) },
    env: {},
    workspace: {
      isTrusted: false,
      workspaceFolders: [root],
      fs: { async readDirectory(uri) {
        read.push(uri.path);
        if (uri.path === "/project") return [
          ["package.json", 1], ["setup.sh", 1], ["notes.txt", 1],
          ["linked", 66], [".git", 2], [".vscode", 2]
        ];
        assert.equal(uri.path, "/project/.vscode");
        return [["tasks.json", 1]];
      } }
    },
    window: { async showWarningMessage(_message, action) { return action; } },
    commands: { async executeCommand(command) { executed.push(command); } }
  };
  const result = await inventory(vscode, [root], { isCancellationRequested: false });
  assert.deepEqual(read, ["/project", "/project/.vscode"]);
  assert.equal(result.findingCount, 4);
  assert.equal(result.gaps, 2);
  assert.equal(result.findings.some(line => line.includes("notes.txt")), false);
  assert.equal((await inventory(vscode, [root], { isCancellationRequested: true })).cancelled, true);
  await promptForWorkspaceSafetyScan(vscode);
  assert.deepEqual(executed, [COMMAND]);
  vscode.workspace.isTrusted = true;
  await promptForWorkspaceSafetyScan(vscode);
  assert.deepEqual(executed, [COMMAND]);
  vscode.workspace.isTrusted = false;
  vscode.window.showWarningMessage = async () => "Not Now";
  await promptForWorkspaceSafetyScan(vscode);
  assert.deepEqual(executed, [COMMAND]);
  vscode.env.remoteName = "ssh-remote";
  vscode.window.showWarningMessage = async () => { throw new Error("Remote prompt"); };
  await promptForWorkspaceSafetyScan(vscode);
}

(async () => {
  const restricted = await fixture(false);
  assert.equal(restricted.calls.registrations, 1);
  assert.equal(restricted.calls.prompts, 1);
  assert.equal(restricted.calls.scanRegistrations, 1);
  assert.equal(restricted.calls.scans, 1);
  assert.equal(restricted.calls.loaded, 0, 'Restricted startup must not even load trusted services');
  await restricted.extension.deactivate();
  assert.equal(restricted.calls.stopped, 0);
  restricted.vscode.workspace.isTrusted = true;
  restricted.grant();
  restricted.grant();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restricted.calls.loaded, 1);
  assert.equal(restricted.calls.started, 1, 'Trust transition starts normal services once');
  await restricted.extension.deactivate();
  assert.equal(restricted.calls.stopped, 1);
  const trusted = await fixture(true);
  assert.equal(trusted.calls.started, 1);
  assert.equal(trusted.calls.scans, 0);
  await testSafetyInventory();
  console.log('Workspace trust activation checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
