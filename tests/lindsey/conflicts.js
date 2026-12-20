'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const {
  lindseyScript, safeRelative, inspectPreview, applyPreview, generatePreview, offerConflictRecoveryOptions
} = require('../../extension/merge/lindsey-conflicts');
const { prepareChatGPTSyncPreview, runSyncReviewPool } = require('../../extension/merge/sync-chatgpt');

{
  const { deflateSync } = require('node:zlib');
  const { createHash } = require('node:crypto');
  const { auditTokens, createLocalApiEvidence } = require('../../extension/merge/local-api-evidence');
  const { MAX_PROMPT_BYTES, promptBytes } = require('../../extension/merge/handoff');
  // High-entropy generated metadata, not a repeated-character toy fixture.
  const data = Array.from({ length: 1500 }, (_, i) => createHash('sha256').update(String(i)).digest('hex'));
  const encode = description => deflateSync(JSON.stringify({ description, data })).toString('base64');
  const base = encode('base'), topic = encode('topic');
  const source = value => '---\napi: ' + value + '\n---\n';
  const inventory = { files: [{ path: 'generated.api.mdx',
    base: { text: source(base) }, topic: { text: source(topic) }, incoming: { text: source(base) },
    changes: [{ before: base, after: topic }] }] };
  const local = createLocalApiEvidence(inventory);
  assert.equal(MAX_PROMPT_BYTES, 88 * 1024);
  assert(promptBytes(JSON.stringify(inventory)) > MAX_PROMPT_BYTES);
  const compact = local.compact(inventory);
  assert(promptBytes(JSON.stringify({ compact, metadata: local.metadata })) < MAX_PROMPT_BYTES);
  assert.deepEqual(local.metadata[0].topicChanges, [{ path: ['description'], before: 'base', after: 'topic' }]);
  assert.deepEqual(local.metadata[0].incomingChanges, []);
  const reference = local.metadata[0].ours;
  assert(compact.files[0].topic.text.includes(reference));
  assert(!JSON.stringify(compact).includes(topic));
  const tokenize = text => [...text];
  assert.deepEqual(auditTokens(source(topic), tokenize), [...'---\napi: ', topic, ...'\n---\n']);
  const proposal = { results: [{ resolutionHunks: [{ path: 'generated.api.mdx',
    hunks: [{ index: 0, choice: 'custom', resolved: source(reference) }] }],
    changeAudit: [{ evidence: reference }] }] };
  const restored = local.restoreProposal(proposal);
  assert.equal(restored.results[0].resolutionHunks[0].hunks[0].resolved, source(topic));
  assert.equal(restored.results[0].changeAudit[0].evidence, topic);
  assert.equal(proposal.results[0].resolutionHunks[0].hunks[0].resolved, source(reference));
  const invented = '[[LINDSEY_API:' + '0'.repeat(64) + ']]';
  assert.throws(() => local.restoreProposal({ results: [{ changeAudit: [{ evidence: invented }] }] }), /Unknown local API reference/);
}

const { syncWorkerLayout } = require('../../extension/merge/sync-layout');

async function testSyncReviewPool() {
  const runs = Array.from({ length: 7 }, (_, index) => index);
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const gates = new Map(), started = [], slots = [];
  let active = 0, peak = 0, stopped = false;
  const review = async (run, index, slot) => {
    assert.equal(run, index);
    started.push(index);
    slots.push(slot);
    peak = Math.max(peak, ++active);
    try {
      await new Promise(resolve => gates.set(index, resolve));
      return 'review-' + index;
    } finally { active--; }
  };
  const fail = error => { throw error; };
  const pending = runSyncReviewPool(runs, review, () => stopped, fail);
  assert.deepEqual(started, [0, 1, 2, 3], 'Four runs start without waiting for a review');
  gates.get(2)();
  await turn();
  assert.deepEqual(started, [0, 1, 2, 3, 4], 'A completed review frees one slot');
  gates.get(4)();
  await turn();
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
  gates.get(5)();
  await turn();
  assert.deepEqual(started, runs);
  assert.deepEqual(slots, [0, 1, 2, 3, 2, 2, 2], 'Queued runs reuse the slot that finished its review');
  for (const index of [6, 3, 1, 0]) gates.get(index)();
  assert.deepEqual(await pending, runs.map(index => 'review-' + index), 'Keep original run order');
  assert.equal(peak, 4);
  assert.equal(active, 0);

  started.length = 0;
  gates.clear();
  const cancelled = runSyncReviewPool(runs, review, () => stopped, fail);
  assert.deepEqual(started, [0, 1, 2, 3]);
  stopped = true;
  for (const resolve of gates.values()) resolve();
  await cancelled;
  assert.deepEqual(started, [0, 1, 2, 3], 'Cancellation must not start queued reviews');
  assert.equal(active, 0);
}

async function run() {
  await testSyncReviewPool();
  assert.deepEqual(syncWorkerLayout(4), { orientation: 0, groups: [
    { size: 500, groups: [{ size: 500 }, { size: 500 }] },
    { size: 500, groups: [{ size: 500 }, { size: 500 }] }
  ] });
  for (const invalid of ['../../secret', '/tmp/abc', '.git/index', 'a//b', 'a\\b', '']) {
    assert.equal(safeRelative(invalid), false);
  }
  assert.equal(safeRelative('src/file.js'), true);

  const calls = [];
  let selection = 'cancel';
  const vscode = {
    window: { showQuickPick: async items => {
      assert.equal(items[0].id, 'gemma');
      assert.match(items[0].description, /Ollama.*gemma4:26b.*Default/);
      return items.find(item => item.id === selection);
    } },
    commands: { executeCommand: async command => { calls.push(command); } }
  };
  const repo = { state: { mergeChanges: [{ resourceUri: { path: '/tmp/a' } }] } };
  const propose = async () => { calls.push('proposal'); };
  for (const [choice, expected] of [
    ['cancel', []], ['review', ['workbench.view.scm']],
    ['manual', ['workbench.view.scm', 'git.openMergeEditor']],
    ['output', ['git.showOutput']], ['lindsey', ['proposal']]
  ]) {
    selection = choice;
    await offerConflictRecoveryOptions(vscode, repo, propose);
    assert.deepEqual(calls.splice(0), expected);
  }

  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sweetiebot-lindsey-test-'));
  const root = path.join(folder, 'example'), tmp = path.join(folder, 'preview');
  fs.mkdirSync(root); fs.mkdirSync(tmp);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-b', 'topic');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(root, 'file.txt'), 'base\n');
    git('add', 'file.txt'); git('commit', '-m', 'Base');
    const base = git('rev-parse', 'HEAD');
    const original = Buffer.from('<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n');
    fs.writeFileSync(path.join(root, 'file.txt'), original);
    const blob = git('rev-parse', base + ':file.txt');
    const index = '100644 ' + blob + ' 1\tfile.txt\n' +
      '100644 ' + blob + ' 2\tfile.txt\n' +
      '100644 ' + blob + ' 3\tfile.txt\n';
    execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: index });
    const candidate = 'candidate-0.txt';
    fs.writeFileSync(path.join(tmp, candidate), 'merged\n');
    const manifest = {
      version: 1, head: base, branch: 'topic',
      files: [{ path: 'file.txt', candidate,
        originalSha: createHash('sha256').update(original).digest('hex') }]
    };
    const mockRepo = { rootUri: { fsPath: root }, async status() {} };
    assert.equal((await inspectPreview(mockRepo, tmp, manifest)).length, 1);
    assert.equal(await applyPreview(mockRepo, tmp, manifest), 1);
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'merged\n');
    assert.match(git('ls-files', '-u', '--', 'file.txt'), /file.txt/);
    await assert.rejects(applyPreview(mockRepo, tmp, manifest), /changed while Lindsey/);
    await assert.rejects(inspectPreview(mockRepo, tmp,
      { ...manifest, files: [{ ...manifest.files[0], path: '../../bad' }] }), /invalid/);
    fs.writeFileSync(path.join(root, 'file.txt'), original);
    let approve = false, onReview, savedNotes, openedNotes, rejectAudit = false;
    const layout = { orientation: 0, groups: [{ size: 800 }, { size: 200 }] };
    const syncUI = {
      ViewColumn: { One: 1, Two: 2 },
      Uri: { file: value => value, joinPath: path.join, from: value => value },
      workspace: {
        getConfiguration: () => ({ get: (key, fallback) => {
          if (key === 'gptWebMode' || key === 'gptWebThinkingEffort') return fallback;
          assert.equal(key, 'chatgptProjectUrl');
          return 'https://chatgpt.com/g/g-p-fixture/project';
        } }),
        async openTextDocument() { assert.fail('Opening an untitled editor'); },
        fs: { async writeFile(uri, bytes) {
          assert.equal(uri, '/tmp/lindsey-notes.txt');
          savedNotes = bytes.toString();
        } }
      },
      commands: { executeCommand: async (command, ...args) => {
        if (command === 'vscode.setEditorLayout') assert.deepEqual(args[0], layout);
        else {
          assert.equal(command, 'vscode.diff');
          assert.equal(args[3].viewColumn, 1);
        }
      } },
      window: {
        tabGroups: { all: [] },
        async showSaveDialog() { return '/tmp/lindsey-notes.txt'; },
        async showTextDocument(uri, options) { openedNotes = [uri, options.viewColumn]; },
        createWebviewPanel(_type, title, column) {
          assert.equal(title, rejectAudit ? 'Review failed integration audit' : 'Confirm branch sync');
          assert.equal(column, 2);
          const subscription = { dispose() {} };
          return {
            dispose() {},
            onDidDispose() { return subscription; },
            webview: {
              onDidReceiveMessage(receive) {
                setImmediate(async () => {
                  if (!await onReview?.(this.html, receive)) {
                    await receive({ action: approve ? 'apply' : 'cancel' });
                  }
                });
                return subscription;
              }
            }
          };
        }
      }
    };
    const previewOptions = { sync: true, findScript: () => '/fixture/resolve-conflicts.js',
      run: async (_, args, options) => {
        assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1', 'VS Code must run the resolver as Node');
        const output = args[args.indexOf('--output') + 1];
        fs.writeFileSync(path.join(output, candidate), 'merged\n');
        return { stdout: JSON.stringify(manifest) };
      }
    };
    assert.equal(await generatePreview(syncUI, mockRepo, previewOptions), undefined);
    assert.deepEqual(fs.readFileSync(path.join(root, 'file.txt')), original, 'Cancellation preserves the conflict');
    approve = true;
    assert.deepEqual(await generatePreview(syncUI, mockRepo, previewOptions), { files: [{
      path: 'file.txt', sha256: createHash('sha256').update('merged\n').digest('hex')
    }] });
    assert(git('ls-files', '-u'), 'Preview returns reviewed bytes to the sync coordinator before staging');
    fs.writeFileSync(path.join(root, 'file.txt'), original);
    assert.deepEqual(await generatePreview(syncUI, mockRepo, {
      sync: true,
      lindsey: async (checkout, output) => {
        assert.equal(checkout, root);
        fs.writeFileSync(path.join(output, candidate), 'merged\n');
        return manifest;
      },
      run: async () => { assert.fail('App-authenticated sync should not invoke the shared-secret CLI'); }
    }), { files: [{ path: 'file.txt', sha256: createHash('sha256').update('merged\n').digest('hex') }] });

    const untouched = 'unchanged local context\n';
    const diff3 = Buffer.from('<<<<<<< HEAD\nours\n||||||| ancestor\ncommon behavior\n=======\ntheirs\n>>>>>>> main\n');
    fs.writeFileSync(path.join(root, 'file.txt'), untouched + diff3);
    const repository = 'pony-factor/example';
    const target = git('commit-tree', base + '^{tree}', '-p', base, '-m', 'Incoming fixture');
    const details = { branch: 'topic', head: base, target, defaultBranch: 'main' };
    let cancel;
    async function secondPass(firstResponse, proposal) {
      assert.equal(firstResponse.status, 200);
      const first = await firstResponse.json();
      assert.equal(first.syncReviewPending, true, 'First pass cannot release a candidate');
      const callback = new URLSearchParams(new URL(first.continueUrl).hash.slice(1)).get('return_to');
      const { prompt } = await (await fetch(callback + '/prompt')).json();
      assert.match(prompt, /INDEPENDENT SECOND PASS/);
      const evidence = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
      assert.deepEqual(evidence.firstProposal, JSON.parse(JSON.stringify(proposal)));
      const post = result => fetch(callback, { method: 'POST',
        headers: { Origin: new URL(callback).origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, repository, results: [result] }) });
      assert.equal((await post(proposal)).status, 400, 'Replaying first pass cannot bypass independent review');
      const reviewed = { ...proposal, reviewOf: evidence.reviewOf, reviewedChangeIds: evidence.reviewedChangeIds };
      assert.equal((await post({ ...reviewed, reviewOf: '0'.repeat(64) })).status, 400);
      assert.equal((await post({ ...reviewed, reviewedChangeIds: [...reviewed.reviewedChangeIds, 'invented'] })).status, 400);
      if (rejectAudit) {
        const response = await post({ ...reviewed, changeAudit: [] });
        assert.equal(response.status, 409);
        assert.match((await response.json()).error, /Integration audit rejected/);
      } else {
        assert.deepEqual(await (await post(reviewed)).json(), { syncPreview: true });
      }
    }
    const webUI = {
      ...syncUI, ProgressLocation: { Notification: 15 },
      window: { ...syncUI.window, withProgress: async (options, task) => {
        assert.equal(options.cancellable, true);
        return task({}, { onCancellationRequested(callback) {
          cancel = callback;
          return { dispose() {} };
        } });
      } },
      commands: { async executeCommand(command, value, candidatePath) {
      if (command === 'vscode.setEditorLayout') return assert.deepEqual(value, layout);
      if (command === 'workbench.action.focusLastEditorGroup') return;
        if (command === 'vscode.diff') {
          assert.equal(fs.readFileSync(candidatePath, 'utf8'), untouched + 'combined implementation\n');
          return;
        }
        assert.equal(command, 'workbench.action.browser.open');
        const launch = new URL(value.url);
        assert.equal(launch.origin + launch.pathname, 'https://chatgpt.com/g/g-p-fixture/project');
        assert.equal(value.openToSide, false);
        assert(!value.url.includes('file.txt'), 'Conflict text stays out of the navigation URL');
        const callback = new URLSearchParams(launch.hash.slice(1)).get('return_to');
        const { prompt } = await (await fetch(callback + '/prompt')).json();
        assert.match(prompt, /file\.txt/);
        assert(prompt.includes(untouched.trim()), 'The local context accompanies the conflict');
        assert.match(prompt, /"base":"common behavior/);
        const post = result => fetch(callback, {
          method: 'POST', headers: { Origin: new URL(callback).origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: 1, repository, results: [result] })
        });
        const proposal = { headSha: base, baseSha: details.target, resolutionHunks: [
          { path: 'file.txt', hunks: [{ index: 0, choice: 'custom', resolved: 'combined implementation\n' }] }
        ], decisions: [{ path: 'file.txt', title: '🛠️ Keep both changes',
          description: 'Both sides add an independent line.' }] };
        assert.equal((await post({ ...proposal, baseSha: base })).status, 400);
        assert.equal((await post({ ...proposal, resolutionHunks: [] })).status, 400);
        assert.equal((await post({ ...proposal, decisions: [] })).status, 400);
        for (const hunk of [{ index: 0, choice: 'ours' }, { index: 0, choice: 'custom', resolved: 'ours\n' }]) {
          const oneSide = await post({ ...proposal, resolutionHunks: [{ path: 'file.txt', hunks: [hunk] }] });
          assert.equal(oneSide.status, 400);
          assert.match((await oneSide.json()).error, /before choosing one side/);
        }
        await secondPass(await post(proposal), proposal);
      } }
    };
    approve = false;
    const webPreview = () => generatePreview(webUI, mockRepo, { sync: true, lindsey: (checkout, output, setReceipt) =>
      prepareChatGPTSyncPreview(webUI, repository, details, checkout, output, setReceipt) });
    onReview = async (html, receive) => {
      assert.match(html, /Keep both changes/);
      assert.match(html, /Discarded changes/);
      assert.match(html, /No source changes were discarded\./);
      assert.match(html, /Download patch notes/);
      assert.equal(savedNotes, undefined);
      assert.equal(openedNotes, undefined);
      await receive({ action: 'download' });
      assert.match(savedNotes, /Keep both changes/);
      assert.match(savedNotes, /Discarded changes\nNo source changes were discarded\./);
      assert.deepEqual(openedNotes, ['/tmp/lindsey-notes.txt', 2]);
    };
    assert.equal(await webPreview(), undefined);
    onReview = undefined;
    assert.deepEqual(fs.readFileSync(path.join(root, 'file.txt')), Buffer.concat([Buffer.from(untouched), diff3]));
    webUI.commands.executeCommand = async command => {
      if (['vscode.setEditorLayout', 'workbench.action.focusLastEditorGroup'].includes(command)) return;
      assert.equal(command, 'workbench.action.browser.open');
      cancel();
    };
    assert.equal(await webPreview(), undefined);
    assert(git('ls-files', '-u'), 'ChatGPT review does not stage the conflict');
    // The complete ChatGPT handoff, preview, and application must support
    // more than eight conflicted files without staging them.
    const names = ['file.txt', ...Array.from({ length: 8 }, (_, i) => 'file-' + i + '.txt')];
    for (const name of names.slice(1)) {
      fs.writeFileSync(path.join(root, name), untouched + diff3);
      execFileSync('git', ['update-index', '--index-info'], {
        cwd: root, input: index.replaceAll('file.txt', name)
      });
    }
    const reviewed = [];
    let approvalUrl;
    const existingTab = {};
    const workflowTab = {};
    const group = { tabs: [existingTab] };
    let closeCalls = 0;
    webUI.window.tabGroups = {
      all: [group],
      async close(tab, preserveFocus) {
        assert.equal(tab, workflowTab);
        assert.equal(preserveFocus, true);
        assert.equal(reviewed.length, 1, 'The first diff opens before the browser tab closes');
        closeCalls++;
        group.tabs = [existingTab];
      }
    };
    webUI.commands.executeCommand = async (command, value, candidatePath) => {
      if (command === 'vscode.setEditorLayout') return assert.deepEqual(value, layout);
      if (command === 'workbench.action.focusLastEditorGroup') return;
      if (command === 'vscode.diff') {
        reviewed.push(path.basename(value));
        assert.equal(fs.readFileSync(candidatePath, 'utf8'), untouched + 'combined implementation\n');
        return;
      }
      assert.equal(command, 'workbench.action.browser.open');
      group.tabs.push(workflowTab);
      const callback = new URLSearchParams(new URL(value.url).hash.slice(1)).get('return_to');
      approvalUrl = callback + '/approve-sync';
      const { prompt } = await (await fetch(callback + '/prompt')).json();
      const evidence = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
      assert.deepEqual(evidence.files.map(file => file.path).sort(), [...names].sort());
      const proposal = {
        headSha: base, baseSha: details.target,
        resolutionHunks: evidence.files.map(file => ({
          path: file.path, hunks: [{ index: 0, choice: 'custom', resolved: 'combined implementation\n' }]
        })),
        decisions: evidence.files.map(file => ({
          path: file.path, title: '🛠️ Keep both changes', description: 'Both sides add an independent line.'
        }))
      };
      const post = result => fetch(callback, {
        method: 'POST', headers: { Origin: new URL(callback).origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, repository, results: [result] })
      });
      assert.equal((await post({ ...proposal, resolutionHunks: proposal.resolutionHunks.slice(1) })).status, 400);
      assert.equal((await post({ ...proposal, decisions: proposal.decisions.slice(1) })).status, 400);
      await secondPass(await post(proposal), proposal);
    };
    approve = true;
    onReview = async (_html, receive) => {
      for (let index = 1; index < names.length; index++) await receive({ action: 'diff', index });
      const approveReceipt = origin => fetch(approvalUrl, {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}'
      });
      assert.equal((await approveReceipt('https://chatgpt.com')).status, 404);
      const response = await approveReceipt(new URL(approvalUrl).origin);
      assert.equal(response.status, 404, 'The browser cannot approve a sync');
      await receive({ action: 'apply' });
      return true;
    };
    const multiple = await webPreview();
    assert.equal(closeCalls, 1);
    assert.deepEqual(group.tabs, [existingTab]);
    assert.deepEqual(reviewed.sort(), [...names].sort());
    assert.deepEqual(multiple.files.map(file => file.path).sort(), [...names].sort());
    assert.equal(multiple.decisions.length, names.length);
    for (const name of names) {
      assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), untouched + 'combined implementation\n');
      assert(git('ls-files', '-u', '--', name), 'Review must not stage ' + name);
    }
    webUI.window.tabGroups = syncUI.window.tabGroups;
    const survivor = 'edited without a final newline';
    const modified = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root, input: survivor, encoding: 'utf8'
    }).trim();
    const deleteConflicts = [
      { name: 'delete.txt', missingSide: 'theirs', stage: 2, choice: 'theirs' },
      { name: 'keep.txt', missingSide: 'ours', stage: 3, choice: 'theirs' },
      { name: 'empty.txt', missingSide: 'theirs', stage: 2, choice: 'custom', resolved: '' }
    ];
    for (const { name, stage } of deleteConflicts) {
      fs.writeFileSync(path.join(root, name), survivor);
      execFileSync('git', ['update-index', '--index-info'], { cwd: root,
        input: `100644 ${blob} 1\t${name}\n100644 ${modified} ${stage}\t${name}\n` });
    }
    for (const name of names) fs.writeFileSync(path.join(root, name), untouched + diff3);
    webUI.commands.executeCommand = async (command, value, candidatePath, title) => {
      if (['vscode.setEditorLayout', 'workbench.action.focusLastEditorGroup'].includes(command)) return;
      if (command === 'vscode.diff') {
        assert(['delete.txt', 'empty.txt'].includes(path.basename(value)));
        assert.equal(fs.readFileSync(candidatePath, 'utf8'), '');
        if (path.basename(value) === 'delete.txt') assert.match(title, /proposes deleting/);
        return;
      }
      assert.equal(command, 'workbench.action.browser.open');
      const callback = new URLSearchParams(new URL(value.url).hash.slice(1)).get('return_to');
      const { prompt } = await (await fetch(callback + '/prompt')).json();
      const { files, changeInventory } = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
      const resolutionHunks = files.map(({ path: name, hunks, missingSide }) => {
        const conflict = deleteConflicts.find(item => item.name === name);
        if (!conflict) return { path: name, hunks: [{ index: 0, choice: 'custom', resolved: 'combined\n' }] };
        assert.equal(missingSide, conflict.missingSide);
        assert.equal(hunks[0][missingSide], null);
        assert.equal(hunks[0][missingSide === 'ours' ? 'theirs' : 'ours'], survivor);
        assert.equal(hunks[0].base, 'base\n');
        return { path: name, hunks: [{ index: 0, choice: conflict.choice, resolved: conflict.resolved,
          reason: 'The replacement documentation determines whether the edited path survives.' }] };
      });
      const proposal = () => ({
          headSha: base, baseSha: details.target, resolutionHunks,
          changeAudit: changeInventory.files.flatMap(file => file.changes.map(change => ({
            id: change.id, disposition: 'superseded',
            reason: 'The fixture selects the surviving document or explicitly deletes the superseded path. <not markup>'
          }))),
          decisions: files.map(file => ({ path: file.path, title: '🛠️ Reconcile the document changes',
            description: 'Retain the documentation where it belongs and remove superseded paths.' }))
      });
      const post = () => fetch(callback, {
        method: 'POST', headers: { Origin: new URL(callback).origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, repository, results: [proposal()] })
      });
      resolutionHunks.find(file => file.path === 'delete.txt').hunks[0].choice = 'both-theirs-first';
      assert.equal((await post()).status, 400);
      resolutionHunks.find(file => file.path === 'delete.txt').hunks[0].choice = 'theirs';
      await secondPass(await post(), proposal());
    };
    rejectAudit = true;
    onReview = async (html, receive) => {
      assert.match(html, /Unaccounted changes/);
      assert.match(html, /Independent review failed on \d+ unaccounted changes?/);
      assert.match(html, /Topic branch · delete\.txt/);
      assert.match(html, /Topic branch · delete\.txt:1:/);
      assert.match(html, /edited without a final newline/);
      assert.match(html, /The proposal changed or dropped this edit without explaining how it was handled/);
      assert.match(html, /id="apply" type="button" disabled/);
      await receive({ action: 'apply' });
      await receive({ action: 'download' });
      assert.match(savedNotes, /Unaccounted changes/);
      await receive({ action: 'cancel' });
      return true;
    };
    const unresolved = git('ls-files', '-u');
    assert.equal(await webPreview(), undefined);
    assert.equal(git('ls-files', '-u'), unresolved);
    assert.equal(fs.readFileSync(path.join(root, 'delete.txt'), 'utf8'), survivor);
    rejectAudit = false;
    onReview = html => {
      assert.match(html, /Delete file/);
      const section = html.slice(html.indexOf('<h2>Discarded changes</h2>'), html.indexOf('</section>', html.indexOf('<h2>Discarded changes</h2>')));
      assert.match(section, /<ul class="audit-list">/);
      assert.match(section, /Incoming branch · empty\.txt/);
      assert.match(section, /Topic branch · delete\.txt/);
      assert.match(section, /Why: The fixture selects the surviving document/);
      assert.match(section, /&lt;not markup&gt;/);
      assert(!section.includes('<not markup>'));
      assert(!section.includes('Incoming branch · delete.txt'), 'Retained deletion must not be reported as discarded');
      assert(!section.includes('Incoming branch · keep.txt'), 'Retained incoming edit must not be reported as discarded');
      assert(html.indexOf('<h2>Discarded changes</h2>') > html.indexOf('aria-label="Proposed file changes"'));
    };
    approve = false;
    assert.equal(await webPreview(), undefined);
    assert.equal(fs.readFileSync(path.join(root, 'delete.txt'), 'utf8'), survivor);
    approve = true;
    const deletion = await webPreview();
    assert.deepEqual(deletion.files.find(file => file.path === 'delete.txt'), { path: 'delete.txt', deleted: true });
    assert(!fs.existsSync(path.join(root, 'delete.txt')));
    assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), survivor);
    assert.equal(fs.readFileSync(path.join(root, 'empty.txt'), 'utf8'), '');
    for (const { name } of deleteConflicts) assert(git('ls-files', '-u', '--', name));

    // Reproduce a multi-run audited sync with individually transportable files.
    // Source snapshots and token inventories now count toward the prompt budget.
    const generated = Array.from({ length: 12 }, (_, i) => 'generated-' + i + '.mdx');
    const hash = text => execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root, input: text, encoding: 'utf8'
    }).trim();
    const oldDoc = hash('{"generated":"base"}\n'.repeat(80));
    const topicDoc = '📝 {"generated":"topic"}\n'.repeat(80);
    const editedDoc = hash(topicDoc);
    for (const name of generated) {
      fs.writeFileSync(path.join(root, name), topicDoc);
      execFileSync('git', ['update-index', '--index-info'], { cwd: root,
        input: `100644 ${oldDoc} 1\t${name}\n100644 ${editedDoc} 2\t${name}\n` });
    }
    for (const { name } of deleteConflicts) fs.writeFileSync(path.join(root, name), survivor);
    for (const name of names) fs.writeFileSync(path.join(root, name), untouched + diff3);
    const batches = [];
    let abortSecondRun = true;
    let releaseFirst, firstReviewed = false, overlapObserved = false;
    const activeReviews = [];
    const batchOutput = fs.mkdtempSync(path.join(folder, 'batches-'));
    const priorLayout = { orientation: 0, groups: [{ size: 1000 }] };
    let currentLayout = priorLayout, receipt;
    const previousTabGroups = webUI.window.tabGroups;
    webUI.window.tabGroups = {
      all: Array.from({ length: 4 }, (_, slot) => ({ viewColumn: slot + 1, tabs: [] })),
      async close(tab) {
        const group = this.all[tab.slot];
        group.tabs = group.tabs.filter(candidate => candidate !== tab);
      }
    };
    webUI.commands.executeCommand = async (command, value, editor) => {
      if (command === 'vscode.getEditorLayout') return currentLayout;
      if (command === 'vscode.setEditorLayout') {
        if (value === priorLayout || value.groups[0].size === 800) {
          assert(webUI.window.tabGroups.all.every(group => !group.tabs.length), 'Close worker views before leaving the worker layout');
        }
        currentLayout = value;
        return;
      }
      assert.equal(command, '_workbench.open');
      assert.equal(value.scheme, 'vscode-browser');
      assert.notEqual(currentLayout.groups[0].size, 800, 'Worker panes use the full editor area');
      const [slot, { viewState: { url } }] = editor;
      const group = webUI.window.tabGroups.all[slot];
      group.tabs.push({ slot });
      const callback = new URLSearchParams(new URL(url).hash.slice(1)).get('return_to');
      const raw = await (await fetch(callback + '/prompt')).text();
      assert(Buffer.byteLength(raw) <= 88 * 1024);
      const { prompt } = JSON.parse(raw);
      const { files, changeInventory } = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
      batches.push(files.map(file => file.path));
      const runNumber = batches.length;
      assert.deepEqual(fs.readdirSync(batchOutput), [], 'Candidates wait for every run');
      if (runNumber === 2) {
        assert.equal(firstReviewed, false, 'The second browser opens while the first review is pending');
        assert.deepEqual(webUI.window.tabGroups.all.slice(0, 2).map(group => group.tabs.length), [1, 1],
          'Concurrent reviews open in separate editor groups');
        overlapObserved = true;
        if (abortSecondRun) { cancel(); releaseFirst?.(); return; }
      }
      // Browser opening returns immediately; model callbacks happen later.
      // Hold the first run until the second has independently completed.
      const task = (async () => {
        if (runNumber === 1) {
          await new Promise(resolve => { releaseFirst = resolve; });
          if (abortSecondRun) return;
        }
        const result = {
          headSha: base, baseSha: details.target,
          resolutionHunks: files.map(file => ({ path: file.path, hunks: [{
            index: 0, choice: file.missingSide ? file.missingSide : 'custom',
            ...(file.missingSide ? { reason: 'Upstream replaced the generated document.' } : { resolved: 'Combined.\n' })
          }] })),
          changeAudit: changeInventory.files.flatMap(file => file.changes.map(change => ({
            id: change.id, disposition: 'superseded',
            reason: 'The generated fixture explicitly selects deletion of the superseded document.'
          }))),
          decisions: files.map((file, i) => ({ path: file.path, title: '🛠️ Reconcile docs',
            description: 'Preserve the intended document changes.',
            ...(i === 0 ? { groupDescription: 'Reconcile documents in run ' + runNumber + '.' } : {}) }))
        };
        const post = proposal => fetch(callback, {
          method: 'POST', headers: { Origin: new URL(callback).origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: 1, repository, results: [proposal] })
        });
        if (runNumber === 2) {
          const hunks = result.resolutionHunks;
          assert.equal((await post({ ...result, resolutionHunks: [
            { ...hunks[0], path: batches[0][0] }, ...hunks.slice(1)
          ] })).status, 400, 'A run cannot resolve paths assigned to another run');
        }
        await secondPass(await post(result), result);
        if (runNumber === 2) {
          assert.deepEqual(fs.readdirSync(batchOutput), [], 'No candidate is written before the first review completes');
          releaseFirst();
        }
        if (runNumber === 1) firstReviewed = true;
      })();
      activeReviews.push(task);
      void task.catch(() => { cancel(); releaseFirst?.(); });
    };
    const batchPreview = async () => {
      // Fail promptly if launches regress to sequential review execution.
      const timer = setTimeout(() => { cancel(); releaseFirst?.(); }, 5000);
      try {
        const proposal = await prepareChatGPTSyncPreview(webUI, repository, details, root, batchOutput,
          value => { receipt = value; });
        await Promise.all(activeReviews.splice(0));
        return proposal;
      } finally { clearTimeout(timer); }
    };
    assert.equal(await batchPreview(), undefined);
    assert.equal(currentLayout, priorLayout, 'Cancellation restores the previous editor layout');
    assert.equal(overlapObserved, true);
    assert.deepEqual(fs.readdirSync(batchOutput), []);
    abortSecondRun = false;
    overlapObserved = false;
    batches.length = 0;
    const batched = await batchPreview();
    assert.notEqual(currentLayout.groups[0].size, 800);
    assert.deepEqual(await receipt.prepareResults(), { left: 1, right: 2 });
    assert.deepEqual(currentLayout, layout, 'The combined review uses the 80/20 editor split');
    await receipt.dispose();
    webUI.window.tabGroups = previousTabGroups;
    assert.equal(overlapObserved, true);
    assert.equal(firstReviewed, true);
    assert(batches.length > 1);
    const expected = [...names, ...deleteConflicts.map(({ name }) => name), ...generated].sort();
    assert.deepEqual(batches.flat().sort(), expected);
    assert.deepEqual(batched.files.map(file => file.path).sort(), expected);
    assert.equal(batched.decisions.length, expected.length);
    assert.equal(batched.decisions.filter(decision => decision.groupDescription).length, 1);
    assert.match(batched.decisions.find(decision => decision.groupDescription).groupDescription, /run 2/);
    assert.equal(fs.readFileSync(path.join(root, generated[0]), 'utf8'), topicDoc);
    assert(git('ls-files', '-u', '--', generated[0]), 'No partial proposal stages changes');
    // Reproduce Git's rename/rename stage layout, including an absent old
    // path and a binary destination. Only exact locally verified blobs may
    // cross the preview/apply boundary; the model cannot supply binary bytes.
    const image = Buffer.from([137, 80, 78, 71, 0, 255]);
    const imageOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root, input: image, encoding: 'utf8'
    }).trim();
    const structural = [
      { name: 'old.png', stage: 1, choice: 'ours' },
      { name: 'new.png', stage: 2, choice: 'ours' },
      { name: 'other.png', stage: 3, choice: 'ours' }
    ];
    // Isolate structural conflicts after all text-batching assertions.
    for (const name of expected) git('update-index', '--force-remove', '--', name);
    for (const { name, stage } of structural) {
      if (stage !== 1) fs.writeFileSync(path.join(root, name), image);
      execFileSync('git', ['update-index', '--index-info'], { cwd: root,
        input: `100644 ${imageOid} ${stage}\t${name}\n` });
    }
    webUI.commands.executeCommand = async (command, value) => {
      if (['vscode.setEditorLayout', 'workbench.action.focusLastEditorGroup', 'vscode.diff'].includes(command)) return;
      assert.equal(command, 'workbench.action.browser.open');
      const callback = new URLSearchParams(new URL(value.url).hash.slice(1)).get('return_to');
      const { prompt } = await (await fetch(callback + '/prompt')).json();
      assert.match(prompt, /For a stageOids entry/);
      assert.match(prompt, /Choose exactly ours or theirs/);
      const { files, changeInventory } = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
      assert.equal(files.length, 3);
      for (const file of files) {
        const { stage } = structural.find(item => item.name === file.path);
        assert.deepEqual(file.stageOids, Object.fromEntries(
          ['base', 'ours', 'theirs'].map((side, i) => [side, i === stage - 1 ? imageOid : null])));
      }
      const proposal = {
        headSha: base, baseSha: details.target,
        resolutionHunks: files.map(file => ({ path: file.path, hunks: [{
          index: 0, choice: structural.find(item => item.name === file.path).choice,
          reason: 'The renamed image is retained at new.png.'
        }] })),
        changeAudit: changeInventory.files.flatMap(file => file.changes.map(change => ({
          id: change.id, disposition: 'superseded',
          reason: 'Retain the selected image at new.png and remove its competing rename destination.'
        }))),
        decisions: files.map(file => ({ path: file.path, title: '🛠️ Reconcile image renames',
          description: 'Keep the verified image at its selected destination and remove the other paths.' }))
      };
      const post = () => fetch(callback, {
        method: 'POST', headers: { Origin: new URL(callback).origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, repository, results: [proposal] })
      });
      const first = proposal.resolutionHunks[0];
      first.hunks[0].choice = 'custom';
      first.hunks[0].resolved = 'not an image';
      assert.equal((await post()).status, 400);
      first.hunks[0].choice = 'ours';
      delete first.hunks[0].resolved;
      await secondPass(await post(), proposal);
    };
    onReview = undefined;
    approve = true;
    const renamed = await webPreview();
    assert.deepEqual(renamed.files.find(file => file.path === 'old.png'), { path: 'old.png', deleted: true });
    assert.deepEqual(renamed.files.find(file => file.path === 'other.png'), { path: 'other.png', deleted: true });
    assert.deepEqual(fs.readFileSync(path.join(root, 'new.png')), image);
    assert(!fs.existsSync(path.join(root, 'old.png')));
    assert(!fs.existsSync(path.join(root, 'other.png')));
    assert(git('ls-files', '-u', '--', 'new.png'), 'Image review must not stage the conflict');

    const failedPreview = stderr => generatePreview(syncUI, mockRepo, {
      ...previewOptions, run: async () => { throw Object.assign(new Error('Command failed'), { stderr }); }
    });
    await assert.rejects(failedPreview('Set LINDSEY_RESOLVE_SECRET in Sweetiebot’s local environment'),
      error => /service is not configured/.test(error.message) && !error.stderr && !error.cause);
    await assert.rejects(failedPreview('private provider diagnostics'),
      error => /could not prepare conflict proposals/.test(error.message) && !error.message.includes('private provider'));
    assert.throws(() => lindseyScript(root, [], '/nonexistent/lindsey-sync', folder), /not available locally/);
    const checkout = path.join(folder, 'GitHub', 'pony-factor', 'lindsey-sync');
    fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
    const resolver = path.join(checkout, 'scripts', 'resolve-conflicts.js');
    fs.writeFileSync(resolver, '// fixture');
    assert.equal(lindseyScript(root, [], undefined, folder), resolver,
      'Managed worktrees can find the standard Lindsey checkout');
    const explicit = path.join(folder, 'custom-lindsey');
    fs.mkdirSync(path.join(explicit, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(explicit, 'scripts', 'resolve-conflicts.js'), '// fixture');
    assert.equal(lindseyScript(root, [], explicit, folder), path.join(explicit, 'scripts', 'resolve-conflicts.js'),
      'Explicit resolver configuration takes precedence');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
  console.log('Lindsey conflict preview, batching, cancellation, and apply checks passed.');
}
async function isolatedOllama() {
  const { openOllamaConflict } = require('../../extension/merge/blocker-actions');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sweetiebot-ollama-runner-'));
  const source = path.join(parent, 'source');
  fs.mkdirSync(source);
  const workspaces = path.join(parent, 'workspaces');
  const git = (cwd, args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(source, ['init', '-q', '-b', 'main']);
    const file = path.join(source, 'file.txt');
    fs.writeFileSync(file, 'base\n');
    git(source, ['add', 'file.txt']);
    git(source, ['commit', '-qm', 'Base']);
    git(source, ['switch', '-qc', 'topic']);
    fs.writeFileSync(file, 'topic\n');
    git(source, ['commit', '-qam', 'Topic']);
    const headSha = git(source, ['rev-parse', 'HEAD']);
    git(source, ['switch', '-q', 'main']);
    fs.writeFileSync(file, 'incoming\n');
    git(source, ['commit', '-qam', 'Incoming']);
    const baseSha = git(source, ['rev-parse', 'HEAD']);
    const pr = {head: 'topic', base: 'main', headSha, baseSha};
    const commands = [];
    const runGit = async (cwd, args) => {
      commands.push(args[0]);
      if (args[0] === 'remote' && args[1] === 'set-url') return git(cwd, ['remote', 'set-url', 'origin', source]);
      return git(cwd, args);
    };
    const vscode = { Uri: {file: fsPath => ({fsPath})}, window: {showInformationMessage: async () => undefined} };
    let inspected = 0, checkout;
    const preview = async (_api, repo) => {
      checkout = repo.rootUri.fsPath; inspected++;
      assert.notEqual(checkout, source);
      assert.equal(git(checkout, ['rev-parse', 'HEAD']), headSha);
      assert.equal(git(checkout, ['rev-parse', 'MERGE_HEAD']), baseSha);
      assert.match(git(checkout, ['ls-files', '-u']), /file[.]txt/);
      return undefined;
    };
    const options = {git: runGit, baseDirectory: workspaces, preview};
    assert.deepEqual(await openOllamaConflict(vscode, source, 'fixture/project', pr, options), {baseSha, applied: false});
    assert.equal(inspected, 1);
    assert(!fs.existsSync(checkout), 'Cancel removes the isolated checkout');
    await assert.rejects(openOllamaConflict(vscode, source, 'fixture/project',
      {...pr, headSha: 'a'.repeat(40)}, options), /revisions changed/);
    assert.equal(inspected, 1, 'Ref mismatch stops before model review');
    assert.equal(git(source, ['rev-parse', 'HEAD']), baseSha);
    assert.equal(git(source, ['status', '--porcelain']), '');
    assert(!commands.includes('push'));
  } finally { fs.rmSync(parent, {recursive: true, force: true}); }
  console.log('Ollama runner validates both refs, isolates conflicts, and cleans up on cancel.');
}
run().then(isolatedOllama).catch(error => { console.error(error); process.exitCode = 1; });
