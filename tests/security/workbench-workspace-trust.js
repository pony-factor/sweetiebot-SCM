'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const sandbox = {};
const source = fs.readFileSync(require.resolve('../../assets/workbench/picker.js'), 'utf8');
vm.runInNewContext(source.slice(0, source.indexOf('function scmToolkitDeferActionButtonUpdate')), sandbox);

(async () => {
  for (const approval of [true, false, undefined]) {
    const requests = [];
    const home = { path: '/Users/Example/', with: value => ({ scheme: 'file', ...value }) };
    const result = await sandbox.scmToolkitRequestIndependentWorkspaceTrust(home, {
      async requestResourcesTrust(request) { requests.push(request); return approval; }
    }, '/attacker-controlled-path');
    assert.equal(result, approval);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].uri.path, '/Users/Example/Library/Application Support/Sweetiebot/Workspaces');
    assert.match(requests[0].message, /ALL existing and future repositories/);
    assert.match(requests[0].message, /Only approve/);
  }
  for (const [localAppData, authority, expected] of [
    ['C:\\Users\\Example Name\\AppData\\Local', '', '/C:/Users/Example Name/AppData/Local/Sweetiebot/Workspaces'],
    ['D:\\Redirected User Data', '', '/D:/Redirected User Data/Sweetiebot/Workspaces'],
    ['D:\\', '', '/D:/Sweetiebot/Workspaces'],
    ['\\\\server\\Local App Data', 'server', '/Local App Data/Sweetiebot/Workspaces'],
    ['', undefined, '/C:/Users/Example Name/AppData/Local/Sweetiebot/Workspaces'],
    ['relative', undefined, '/C:/Users/Example Name/AppData/Local/Sweetiebot/Workspaces'],
    ['D:', undefined, '/C:/Users/Example Name/AppData/Local/Sweetiebot/Workspaces']
  ]) {
    sandbox.vscode = { process: { platform: 'win32', env: { LOCALAPPDATA: localAppData } } };
    const requests = [];
    const home = { path: '/C:/Users/Example Name', with: value => ({ scheme: 'file', ...value }) };
    const result = await sandbox.scmToolkitRequestIndependentWorkspaceTrust(home, {
      async requestResourcesTrust(request) { requests.push(request); return false; }
    }, '/attacker-controlled-path');
    assert.equal(result, false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].uri.path, expected);
    assert.equal(requests[0].uri.authority, authority);
  }
  console.log('Native parent-folder trust request checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
