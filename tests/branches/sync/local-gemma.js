const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { prepareChatGPTSyncPreview } = require('../../../extension/merge/sync-chatgpt');
const { reviewSyncConflicts } = require('../../../extension/merge/sync-review');
const { applyPreview } = require('../../../extension/merge/lindsey-conflicts');
const { confirmSync } = require('../../../extension/merge/sync-confirmation');
const { inventoryFromSnapshots, verifyChangeInventory } = require('../../../extension/merge/sync-audit');
const { localProposalSchema, planLocalConflictRuns, requestLocalConflictReview } = require('../../../extension/merge/sync-local-gemma');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gemma-sync-fixture-'));
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'gemma-sync-output-'));
const git = (...args) => cp.execFileSync('git', args, {
  cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
}).trim();
const guide = 'guide.mdx';
const paths = ['preferences.txt', guide, ...Array.from({ length: 15 }, (_, index) => 'p' + index)];
const frontmatter = '---\ntitle: Resolve these preferences\n---\n\n';
const oldParagraph = 'This older explanation was useful when the example still depended on the previous workflow, which has now been retired.';
const file = (data, keepOldParagraph = true) => paths.forEach(name => {
  const suffix = name === guide && keepOldParagraph ? '\n' + oldParagraph + '\n' : '';
  fs.writeFileSync(path.join(work, name), (name === guide ? frontmatter : '') + data + '\n' + suffix);
});

(async () => {
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  file('{"mode":"default","report":false}');
  fs.writeFileSync(path.join(work, 'dependency.md'), 'Original dependency.\n');
  fs.writeFileSync(path.join(work, 'medium.md'), 'Original background.\n');
  fs.writeFileSync(path.join(work, 'unrelated.md'), 'Original notes.\n');
  git('add', '.');
  git('commit', '-qm', 'Base');
  git('switch', '-qc', 'topic');
  file('{"mode":"local","report":false}');
  git('commit', '-qam', 'Use local mode');
  const head = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  file('{"mode":"default","report":true}', false);
  fs.writeFileSync(path.join(work, 'dependency.md'), 'Updated dependency.\n');
  fs.writeFileSync(path.join(work, 'medium.md'), 'Evidence line from this dependency.\n'.repeat(1350));
  fs.writeFileSync(path.join(work, 'unrelated.md'), 'A large independent documentation change.\n'.repeat(2300));
  git('commit', '-qam', 'Enable reporting');
  const target = git('rev-parse', 'HEAD');
  git('switch', '-q', 'topic');
  const repository = { rootUri: { fsPath: work }, state: { HEAD: { name: 'topic' } }, status: async () => {} };
  let cancelReview;
  let cancelAfterFirstBatch = false;
  const vscode = {
    commands: { executeCommand: name => assert.fail('Unexpected UI action: ' + name) },
    ProgressLocation: { Notification: 1 },
    window: {
      showQuickPick: items => {
        assert.match(items.find(item => item.id === 'lindsey').label, /Resolve.*Lindsey/);
        const [choice] = items;
        assert.equal(choice.id, 'gemma');
        assert.match(choice.description, /Ollama.*gemma4:26b.*Default/);
        assert.equal(choice.label, 'Gemma');
        return choice;
      },
      withProgress: async (options, run) => {
        assert.match(options.title, /Local Gemma/);
        return run({ report: () => {
          if (cancelAfterFirstBatch) cancelReview();
        } }, { isCancellationRequested: false, onCancellationRequested: callback => {
          cancelReview = callback;
          return { dispose() { cancelReview = undefined; } };
        } });
      }
    }
  };
  const details = { branch: 'topic', head, target, defaultBranch: 'main', remote: 'origin',
    targetRef: 'refs/heads/main', strategy: 'merge', publishingRepository: 'fixture/project' };
  const blob = '{"mode":"local","report":true}\n';
  const requests = [];
  let mode = 'success';
  let requestDependency = false;
  let requestMedium = false;
  let capNextResponse = false;
  const requestLocal = async (prompt, signal) => {
    const evidence = prompt.split('\n\n').flatMap(part => {
      try { return [JSON.parse(part)]; }
      catch { return []; }
    });
    const [input] = evidence;
    const audit = evidence.find(item => item.reviewOf);
    const patches = evidence.find(Array.isArray);
    requests.push({ input, audit, patches });
    assert.doesNotMatch(prompt, /A large independent documentation change/);
    if (mode === 'unavailable') throw Error('No local model; no fallback');
    if (mode === 'invalid-context' || requestDependency) {
      requestDependency = false;
      return { version: 1, repository: 'fixture/project', results: [],
        contextPaths: [mode === 'invalid-context' ? '../outside' : 'dependency.md'] };
    }
    if (audit && requestMedium) {
      requestMedium = false;
      return { version: 1, repository: 'fixture/project', results: [], contextPaths: ['medium.md'] };
    }
    if (audit && capNextResponse) {
      capNextResponse = false;
      throw Object.assign(Error('response limit'), { code: 'SWEETIEBOT_GEMMA_OUTPUT_LIMIT' });
    }
    if (mode === 'cancel-inference') {
      cancelReview();
      assert.equal(signal.aborted, true);
      throw Error('inference aborted');
    }
    return { version: 1, repository: 'fixture/project', results: [{
      headSha: head, baseSha: target,
      resolutionHunks: input.files.map(({ path }) => ({
        path, hunks: [{ index: 0, choice: 'custom',
          resolved: path !== guide ? blob : mode === 'duplicate' ? frontmatter + blob
            : mode === 'obsolete' ? blob + '\n' + oldParagraph + '\n' : blob }]
      })),
      decisions: input.files.map(({ path }) => ({
        path, groupTitle: '🛠️ Preserve preferences', groupDescription: 'Combine changes.',
        title: '🛠️ Preserve preferences', description: 'Keep local mode and enable reporting.' })),
      changeAudit: [],
      ...(audit ? { reviewOf: mode === 'invalid-audit' ? 'wrong' : audit.reviewOf,
        reviewedChangeIds: audit.reviewedChangeIds } : {}),
    }] };
  };
  const choice = await reviewSyncConflicts(vscode, repository, details, {
    prepareInChatGPT: (...args) => prepareChatGPTSyncPreview(...args.slice(0, -1), { ...args.at(-1), requestLocal }),
    launchPullRequestRepair: () => assert.fail('Unexpected Web or Codex task')
  });
  assert.equal(typeof choice.lindsey, 'function');
  await assert.rejects(choice.lindsey(work, output), /MERGE_HEAD|active merge/);
  assert.equal(requests.length, 0);
  assert.throws(() => git('merge', '--no-commit', '--no-ff', target),
    error => error.status === 1 && /CONFLICT/.test(error.stdout));
  const before = fs.readFileSync(path.join(work, 'preferences.txt'), 'utf8');
  const index = git('ls-files', '--stage');
  for (const [failure, message] of [
    ['unavailable', /No local model/],
    ['invalid-audit', /independent review/],
    ['invalid-context', /could not verify the required conflict context/],
    ['duplicate', /duplicates document frontmatter/],
    ['obsolete', /restores an unchanged ancestor paragraph/],
  ]) {
    mode = failure;
    await assert.rejects(choice.lindsey(work, output), message);
    assert.deepEqual(fs.readdirSync(output), [], failure);
  }
  mode = 'cancel-inference';
  assert.equal(await choice.lindsey(work, output), undefined);
  assert.deepEqual(fs.readdirSync(output), []);
  mode = 'success';
  cancelAfterFirstBatch = true;
  requests.length = 0;
  assert.equal(await choice.lindsey(work, output), undefined);
  assert.equal(requests.length, 2, 'cancellation stops between batches');
  assert.deepEqual(fs.readdirSync(output), []);
  cancelAfterFirstBatch = false;
  requestDependency = true;
  requests.length = 0;
  const manifest = await choice.lindsey(work, output);
  assert.equal(manifest.provider, 'local-gemma');
  assert.ok(requests.length >= 5 && requests.length % 2 === 1, 'two passes per batch and one dependency lookup');
  assert.match(requests[1].patches[0].incoming, /\+Updated dependency/);
  assert.deepEqual(requests[1].patches, requests[2].patches);
  const primaryRequests = requests.filter(({ audit }) => !audit).slice(1);
  assert.deepEqual(primaryRequests.flatMap(({ input }) => input.files.map(file => file.path)).sort(), paths.slice().sort());
  assert.ok(primaryRequests[0].input.branchEvidence.incoming['.'].includes('unrelated.md'));
  assert.deepEqual(manifest.files.map(file => file.path).sort(), paths.slice().sort());
  assert.equal(manifest.auditFailure, undefined);
  assert.deepEqual(manifest.localContext.additionalPaths, ['dependency.md']);
  assert.equal(manifest.localContext.changedPathCount, paths.length + 3);
  const candidate = path.join(output, manifest.files.find(file => file.path === 'preferences.txt').candidate);
  const approved = fs.readFileSync(candidate, 'utf8');
  assert.deepEqual(JSON.parse(approved), { mode: 'local', report: true });
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('ls-files', '--stage'), index);
  assert.equal(fs.readFileSync(path.join(work, 'preferences.txt'), 'utf8'), before);

  const replannedOutput = path.join(output, 'replan');
  fs.mkdirSync(replannedOutput);
  requestMedium = true;
  requests.length = 0;
  const replanned = await choice.lindsey(work, replannedOutput);
  assert.deepEqual(replanned.localContext.additionalPaths, ['medium.md']);
  assert.deepEqual(replanned.files.map(file => file.path).sort(), paths.slice().sort());
  const replannedFirstPasses = requests.filter(({ patches, audit }) =>
    !audit && patches?.some(entry => entry.path === 'medium.md'));
  assert.ok(replannedFirstPasses.length > 1, 'split batches retain the dependency requested during their original audit');
  assert.equal(git('ls-files', '--stage'), index);

  const limitedOutput = path.join(output, 'output-limit');
  fs.mkdirSync(limitedOutput);
  capNextResponse = true;
  requests.length = 0;
  const afterResponseLimit = await choice.lindsey(work, limitedOutput);
  assert.deepEqual(afterResponseLimit.files.map(file => file.path).sort(), paths.slice().sort());
  assert.ok(requests.length >= 8, 'an oversized reply retries with smaller groups');
  assert.equal(git('ls-files', '--stage'), index);

  const largeRun = names => ({ names, prompt: 'x'.repeat(names.length * 16000) });
  assert.deepEqual(planLocalConflictRuns([['first', 'related'], ['independent']], largeRun).map(run => run.names),
    [['first', 'related'], ['independent']]);
  assert.throws(() => planLocalConflictRuns([['a', 'b', 'c', 'd']], largeRun), /does not fit the Gemma model context/);
  await assert.rejects(requestLocalConflictReview('x'.repeat(65536), undefined, {
    request: () => assert.fail('Oversized input must not reach inference')
  }), /does not fit the Gemma model context/);
  await assert.rejects(requestLocalConflictReview('prompt', undefined, {
    request: async () => ({ done: true, done_reason: 'length', message: { content: '{}' } })
  }), { code: 'SWEETIEBOT_GEMMA_OUTPUT_LIMIT' });
  await requestLocalConflictReview('synthetic', undefined, {
    model: 'gemma4:31b',
    request: async (_endpoint, route, payload) => {
      assert.equal(route, '/api/chat');
      assert.equal(payload.model, 'gemma4:31b');
      return { done: true, message: { content: '{}' } };
    }
  });
  await assert.rejects(requestLocalConflictReview('synthetic', undefined, {
    model: 'gemma4:cloud', request: () => assert.fail('Cloud must not reach inference')
  }), /supported local Gemma/);
  const snapshot = text => ({ mode: '100644', type: 'blob', text });
  const addition = 'Retain this added paragraph.';
  const intro = 'This is the introduction.\n\n';
  const middle = Array.from({ length: 30 }, (_, index) =>
    'Detailed background section ' + index + ' provides information for the reader.\n\n').join('');
  const end = 'A final section.\n';
  const baseDoc = snapshot(intro + middle + end);
  const topicDoc = snapshot(intro + middle + addition + '\n\n' + end);
  const inventory = await inventoryFromSnapshots([{ path: guide, base: baseDoc, topic: topicDoc, incoming: baseDoc }]);
  const change = inventory.files[0].changes.find(item => item.side === 'topic' && item.after.includes(addition));
  const movedDoc = snapshot(intro + addition + '\n\n' + middle + end);
  const finalFiles = new Map([[guide, movedDoc]]);
  const adaptation = { id: change.id, disposition: 'adapted', reason: 'Move the complete addition to the introduction.' };
  await assert.rejects(verifyChangeInventory(work, inventory, finalFiles), /unaccounted change/);
  await assert.rejects(verifyChangeInventory(work, inventory, finalFiles, [{ ...adaptation, evidence: 'Retain' }]),
    /unaccounted change/);
  const verified = await verifyChangeInventory(work, inventory, finalFiles, [{ ...adaptation, evidence: addition }]);
  assert.equal(verified.nonVerbatim[0].id, change.id);
  await assert.rejects(verifyChangeInventory(work, inventory,
    new Map([[guide, snapshot(intro + addition + '\n\n' + addition + '\n\n' + middle + end)]]),
    [{ ...adaptation, evidence: addition }]), /unaccounted change/);

  const schema = localProposalSchema({ repository: 'fixture/project', head, target, paths: [guide] });
  const hunks = schema.properties.results.items.properties.resolutionHunks.items.properties.hunks.items.anyOf;
  assert.ok(hunks[0].required.includes('reason'));
  assert.equal(hunks[0].additionalProperties, false);
  assert.equal(hunks[0].properties.resolved, undefined);
  assert.ok(hunks[2].required.includes('resolved'));

  let onMessage;
  const panel = { webview: { onDidReceiveMessage: callback => {
    onMessage = callback;
    return { dispose() {} };
  } }, onDidDispose: () => ({ dispose() {} }), dispose() {} };
  const accepted = await confirmSync({ window: { createWebviewPanel: () => panel } }, 1,
    manifest.files, manifest.decisions, async () => {
      assert.match(panel.webview.html, /Lindsey · Local Gemma/);
      assert.match(panel.webview.html, /Apply to working tree \(no push\)/);
      await onMessage({ action: 'cancel' });
    }, undefined, manifest.nonVerbatim, manifest.auditFailure, { provider: 'local-gemma', workingTreeOnly: true });
  assert.equal(accepted, false);
  assert.equal(fs.readFileSync(path.join(work, 'preferences.txt'), 'utf8'), before);
  fs.writeFileSync(candidate, '{"mode":"unexpected","report":false}\n');
  await assert.rejects(applyPreview(repository, output, manifest), /audited Gemma proposal changed/);
  assert.equal(fs.readFileSync(path.join(work, 'preferences.txt'), 'utf8'), before);
  fs.writeFileSync(candidate, approved);
  assert.equal(await applyPreview(repository, output, manifest), paths.length);
  assert.equal(fs.readFileSync(path.join(work, 'preferences.txt'), 'utf8'), approved);
  assert.equal(git('ls-files', '--stage'), index);
  assert.equal(git('rev-parse', 'HEAD'), head);
  console.log('Local Gemma sync: bounded batches, exact dependency evidence, audited candidates and cancellation.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const directory of [work, output]) fs.rmSync(directory, { recursive: true, force: true });
});
