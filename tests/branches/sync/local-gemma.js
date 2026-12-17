const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gemma-sync-fixture-'));
const git = (...args) => cp.execFileSync('git', ['-C', work, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const file = (data) => fs.writeFileSync(path.join(work, 'preferences.txt'), data + '\n');
const { prepareChatGPTSyncPreview } = require('../../../extension/merge/sync-chatgpt');
const { reviewSyncConflicts } = require('../../../extension/merge/sync-review');
(async () => {
  git('init', '-q', '-b', 'main');
  git('config', 'user.email','fixture@example.invalid');
  git('config','user.name','Fixture');
  file('{"mode":"default","report":false}');
  git('add','.'); git('commit','-qm','Base');
  git('switch','-qc','topic');
  file('{"mode":"local","report":false}');
  git('commit','-qam','Use local mode');
  const head = git('rev-parse','HEAD');
  git('switch','-q','main');
  file('{"mode":"default","report":true}');
  git('commit','-qam','Enable reporting');
  const target = git('rev-parse','HEAD');
  git('switch','-q','topic');
  const repository = { rootUri: { fsPath: work }, state: { HEAD: { name: 'topic' } }, status: async () => {} };
  const vscode = {
    workspace: { getConfiguration: () => ({ get: (key,fallback) => key === 'syncConflictProvider' ? 'local-gemma' : fallback }) },
    commands: { executeCommand: name => assert.fail('No browser / UI action during preview: '+name) },
    ProgressLocation: { Notification: 1 },
    window: { showQuickPick: items => {
      const choice = items.find(i=>i.id==='lindsey');
      assert.match(choice.label, /Local Gemma/);
      return choice;
    }, withProgress: async (options, run) => {
      assert.match(options.title,/Local Gemma/);
      return run({ report: p=>console.log(p.message) },{isCancellationRequested:false,onCancellationRequested:()=>({dispose(){}})});
    }},
  };
  const details = { branch:'topic', head, target, defaultBranch:'main', remote:'origin',
    targetRef:'refs/heads/main', strategy:'merge', publishingRepository:'fixture/project' };
  const blob = '{"mode":"local","report":true}\n';
  const requests = [];
  let rejectIndependent = false;
  let unavailable = false;
  const requestLocal = async prompt => {
    requests.push(prompt);
    if (unavailable) throw Error('No local model; no fallback');
    const last = JSON.parse(prompt.split('\n\n').at(-1));
    return { version: 1, repository: 'fixture/project', results: [{
      headSha: head, baseSha: target,
      resolutionHunks: [{ path: 'preferences.txt', hunks: [{ index: 0, choice: 'custom', resolved: blob }] }],
      decisions: [{ path: 'preferences.txt', groupTitle: '🛠️ Preserve preferences', groupDescription: 'Combine changes.',
        title: '🛠️ Preserve preferences', description: 'Keep local mode and enable reporting.' }],
      changeAudit: [],
      ...(last.reviewOf ? { reviewOf: rejectIndependent ? 'wrong' : last.reviewOf,
        reviewedChangeIds: last.reviewedChangeIds } : {}),
    }] };
  };
  const choice = await reviewSyncConflicts(vscode, repository, details, {
    prepareInChatGPT: (...args) => prepareChatGPTSyncPreview(...args.slice(0, -1), { ...args.at(-1), requestLocal }),
    launchPullRequestRepair: () => assert.fail('Local choice must not launch a Web or Codex task')
  });
  assert.equal(typeof choice.lindsey, 'function');
  const output = fs.mkdtempSync(path.join(os.tmpdir(),'gemma-sync-output-'));
  await assert.rejects(choice.lindsey(work, output), /MERGE_HEAD|active merge/);
  assert.equal(requests.length, 0);
  try { git('merge','--no-commit','--no-ff',target); assert.fail('Expected fixture conflict'); }
  catch (e) { assert.match(String(e.stdout), /CONFLICT/); }
  const before = fs.readFileSync(path.join(work,'preferences.txt'),'utf8');
  unavailable = true;
  await assert.rejects(choice.lindsey(work, output), /No local model/);
  assert.equal(fs.readdirSync(output).length, 0);
  unavailable = false;
  rejectIndependent = true;
  await assert.rejects(choice.lindsey(work, output), /independent review/);
  assert.equal(fs.readdirSync(output).length, 0);
  rejectIndependent = false;
  const manifest = await choice.lindsey(work, output);
  assert.equal(manifest.provider,'local-gemma');
  assert.equal(manifest.auditFailure, undefined, JSON.stringify(manifest.auditFailure));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output,manifest.files[0].candidate),'utf8')), {mode:'local',report:true});
  assert.equal(fs.readFileSync(path.join(work,'preferences.txt'),'utf8'), before);
  assert.equal(git('rev-parse','HEAD'),head);
  assert.match(git('ls-files','-u'), /preferences.txt/);
  const { confirmSync } = require('../../../extension/merge/sync-confirmation');
  let onMessage;
  const panel = {
    webview: { onDidReceiveMessage: fn => { onMessage = fn; return { dispose() {} }; } },
    onDidDispose: () => ({ dispose() {} }),
    dispose() {},
  };
  const accepted = await confirmSync({ window: { createWebviewPanel: () => panel } }, 1,
    manifest.files, manifest.decisions, async () => {
      assert.match(panel.webview.html, /Lindsey · Local Gemma/);
      assert.match(panel.webview.html, /Apply to working tree \(no push\)/);
      await onMessage({action:'cancel'});
    }, undefined, manifest.nonVerbatim, manifest.auditFailure, {provider:'local-gemma', workingTreeOnly:true});
  assert.equal(accepted, false);
  assert.equal(fs.readFileSync(path.join(work, 'preferences.txt'), 'utf8'), before);
  fs.rmSync(work, {recursive:true,force:true});
  fs.rmSync(output, {recursive:true,force:true});
  console.log('Ordinary Lindsey sync: local provider, two passes, fail-closed audit, inline cancel; no worktree writes.');
})().catch(e=>{ console.error(e); process.exitCode=1; });
