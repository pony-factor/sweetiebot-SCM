'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { collectChangeInventory, verifyChangeInventory, tokenEdits } = require('../../../extension/merge/sync-audit');
const { discoverReferenceMigrations, verifyReferenceMigrations, compatibleChanges,
  keyedMigrationEvidence, applyKeyedJsonEdits } = require('../../../extension/merge/semantic-sync');
const {
  githubRepository, resolveSyncPullRequest, findSyncPullRequest, reviewSyncConflicts, reportBody, collectSyncEvidence,
  queueSyncReport, publishSyncReports
} = require('../../../extension/merge/sync-review');

async function run() {
  assert.equal(githubRepository('git@github.com:pony-factor/sweetiebot-SCM.git'),
    'pony-factor/sweetiebot-SCM');
  assert.equal(githubRepository('https://github.com/pony-factor/test.git'), 'pony-factor/test');
  assert.equal(githubRepository('https://example.com/attacker/repo'), null);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweetiebot-sync-review-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  try {
    git('init', '-b', 'main');
    git('config', 'user.name', 'Human Author');
    git('config', 'user.email', 'human@example.invalid');
    git('remote', 'add', 'origin', 'https://github.com/pony-factor/test.git');
    fs.writeFileSync(path.join(root, 'original'), 'first\n');
    git('add', '.'); git('commit', '-m', 'Initial');
    const ancestor = git('rev-parse', 'HEAD');
    git('branch', 'topic');
    fs.writeFileSync(path.join(root, 'upstream'), 'main content\n');
    git('add', '.'); git('commit', '-m', 'Human upstream commit');
    const target = git('rev-parse', 'main');
    git('switch', 'topic');
    fs.writeFileSync(path.join(root, 'topic'), 'topic content\n');
    git('add', '.'); git('commit', '-m', 'Human topic commit');
    const before = git('rev-parse', 'HEAD');
    const cleanEvidence = await collectSyncEvidence(root, { headSha: before, baseSha: target });
    assert.equal(cleanEvidence.status, 'clean');
    assert.equal(cleanEvidence.mergeBaseSha, ancestor);
    assert.deepEqual(cleanEvidence.conflictPaths, []);
    git('switch', '-c', 'evidence-incoming', ancestor);
    fs.writeFileSync(path.join(root, 'original'), 'incoming change\n');
    git('commit', '-am', 'Incoming conflict');
    const incoming = git('rev-parse', 'HEAD');
    git('switch', '-c', 'evidence-topic', ancestor);
    fs.writeFileSync(path.join(root, 'original'), 'topic change\n');
    git('commit', '-am', 'Topic conflict');
    const evidenceHead = git('rev-parse', 'HEAD');
    const evidence = await collectSyncEvidence(root, { headSha: evidenceHead, baseSha: incoming });
    assert.equal(evidence.status, 'conflicts');
    assert.equal(evidence.mergeBaseSha, ancestor);
    assert.deepEqual(evidence.conflictPaths, ['original']);
    assert.match(evidence.ancestorToHead.text, /\+topic change/);
    assert.match(evidence.ancestorToIncoming.text, /\+incoming change/);
    assert.equal(git('rev-parse', 'HEAD'), evidenceHead);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal((await collectSyncEvidence(root, { headSha: '0'.repeat(40), baseSha: incoming })).status, 'unavailable');
    // Regression: two branches edit different tokens of the same Markdown line.
    // The old resolver accepted a clean-looking paragraph with the obsolete URL.
    git('switch', '-c', 'audit-base', ancestor);
    const reference = 'reference.mdx';
    const original = 'The source of truth should always be the XDR defined in the protocol. LedgerKey is defined in [Stellar-ledger-entries.x](https://github.com/stellar/stellar-xdr/blob/v25.0/Stellar-ledger-entries.x#L588). There are 10 types.\n';
    const topicText = original.replace('LedgerKey is', 'LedgerKeys are').replace(' There are 10 types.', '');
    const incomingText = original.replace('v25.0', 'v30.0');
    fs.writeFileSync(path.join(root, reference), original);
    git('add', reference); git('commit', '-m', 'XDR audit baseline');
    const auditBase = git('rev-parse', 'HEAD');
    git('switch', '-c', 'audit-topic');
    fs.writeFileSync(path.join(root, reference), topicText);
    // A change beyond the old 10 kB transport cap must remain visible.
    fs.writeFileSync(path.join(root, 'long-diff.txt'), 'x'.repeat(14000) + ' END-OF-TOPIC\n');
    git('add', '.'); git('commit', '-m', 'Rewrite ledger explanation');
    const auditHead = git('rev-parse', 'HEAD');
    git('switch', '-c', 'audit-incoming', auditBase);
    fs.writeFileSync(path.join(root, reference), incomingText);
    git('commit', '-am', 'Refresh XDR URL');
    const auditIncoming = git('rev-parse', 'HEAD');
    const fullEvidence = await collectSyncEvidence(root, { headSha: auditHead, baseSha: auditIncoming });
    assert.equal(fullEvidence.ancestorToHead.truncated, false);
    assert.match(fullEvidence.ancestorToHead.text, /END-OF-TOPIC/);
    assert(fullEvidence.changeInventory.files.some(file => file.path === reference));
    const inventory = await collectChangeInventory(root, { head: auditHead, incoming: auditIncoming, paths: [reference] });
    fs.writeFileSync(path.join(root, reference), topicText);
    git('add', reference);
    const staleTree = git('write-tree');
    const missing = inventory.files[0].changes.find(change => change.side === 'incoming' && change.after === 'v30');
    assert(missing, 'Inventory isolates the version token from the surrounding prose');
    await assert.rejects(verifyChangeInventory(root, inventory, staleTree), error =>
      error.auditFindings.some(change => change.id === missing.id && /Independent edit was omitted/.test(change.reason)));
    await assert.rejects(verifyChangeInventory(root, inventory, staleTree, [{
      id: missing.id, disposition: 'superseded', reason: 'Keep the topic text.'
    }]), /unaccounted change/, 'A stale compatible token cannot be excused by a generic decision');
    fs.writeFileSync(path.join(root, reference), topicText.replace('v25.0', 'v30.0'));
    git('add', reference);
    assert.equal((await verifyChangeInventory(root, inventory, git('write-tree'))).explained, 0);
    assert.deepEqual(await tokenEdits('abc\r\n', 'abc\n'), [{
      start: 1, end: 2, newStart: 1, newEnd: 2, before: '\r\n', after: '\n'
    }]);
    git('reset', '--hard', auditIncoming);
    // A clean textual integration must not hide a redirected dependency.
    git('switch', '-c', 'semantic-base', ancestor);
    const write = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value) + '\n');
    const beforeRows = [{ source: '/header', destination: '/old#header' }];
    write('docs.json', { redirects: { $ref: 'redirects.json' } });
    write('redirects.json', beforeRows);
    git('add', '.'); git('commit', '-m', 'Old configuration');
    const semanticBase = git('rev-parse', 'HEAD');
    git('switch', '-c', 'semantic-topic');
    const topicRows = [{ source: '/header', destination: '/new/headers' }];
    write('redirects.json', topicRows);
    git('commit', '-am', 'Topic updates historical destination');
    const semanticHead = git('rev-parse', 'HEAD');
    git('switch', '-c', 'semantic-incoming', semanticBase);
    fs.mkdirSync(path.join(root, 'config'));
    write('docs.json', { redirects: { $ref: 'config/redirects.json' } });
    const incomingRows = [...beforeRows, { source: '/unrelated', destination: '/new' }];
    write('config/redirects.json', incomingRows);
    git('add', '.'); git('commit', '-m', 'Incoming config migration');
    const semanticIncoming = git('rev-parse', 'HEAD');
    const migrations = await discoverReferenceMigrations(git, semanticHead, semanticIncoming);
    assert.equal(migrations.length, 1);
    assert.equal(migrations[0].source, 'redirects.json');
    assert.equal(migrations[0].destination, 'config/redirects.json');
    const autoTree = git('merge-tree', '--write-tree', semanticHead, semanticIncoming);
    await assert.rejects(verifyReferenceMigrations(git, migrations, semanticHead, semanticIncoming, autoTree), /lost compatible changes/);
    git('merge', '--no-commit', '--no-ff', semanticHead);
    write('config/redirects.json', [...topicRows, incomingRows[1]]);
    git('add', 'config/redirects.json');
    await verifyReferenceMigrations(git, migrations, semanticHead, semanticIncoming, git('write-tree'));
    assert.deepEqual(compatibleChanges(beforeRows, topicRows, incomingRows, topicRows), ['/unrelated']);
    const compact = keyedMigrationEvidence(null, topicRows, incomingRows);
    assert.deepEqual(compact.rows.map(row => row.source), ['/header', '/unrelated']);
    const edited = applyKeyedJsonEdits(JSON.stringify(incomingRows, null, 2) + '\n',
      [{ operation: 'upsert', source: '/header', row: topicRows[0] }]);
    assert.deepEqual(JSON.parse(edited), [...topicRows, incomingRows[1]]);
    assert.throws(() => applyKeyedJsonEdits(edited,
      [{ operation: 'upsert', source: '/header', row: { source: '/different' } }]), /identity/);
    assert.throws(() => applyKeyedJsonEdits(edited,
      [{ operation: 'remove', source: '/missing' }]), /must exist/);
    assert.equal(keyedMigrationEvidence(null, [topicRows[0], topicRows[0]], incomingRows), undefined);
    git('merge', '--abort');

    // Independently added configs have no common JSON baseline.
    git('switch', '-c', 'semantic-new-topic', ancestor);
    write('docs.json', { redirects: { $ref: 'redirects.json' } });
    write('redirects.json', topicRows);
    git('add', '.'); git('commit', '-m', 'New topic configuration');
    const newHead = git('rev-parse', 'HEAD');
    git('switch', '-c', 'semantic-new-incoming', ancestor);
    fs.mkdirSync(path.join(root, 'config'));
    write('docs.json', { redirects: { $ref: 'config/redirects.json' } });
    write('config/redirects.json', incomingRows);
    git('add', '.'); git('commit', '-m', 'New incoming configuration');
    const newIncoming = git('rev-parse', 'HEAD');
    const noBaseline = await discoverReferenceMigrations(git, newHead, newIncoming);
    assert.equal(noBaseline.length, 1);
    assert.equal(noBaseline[0].comparableAncestor, false);
    assert.deepEqual(await discoverReferenceMigrations(git, newIncoming, newIncoming), []);
    git('switch', 'topic');
    git('update-ref', 'refs/remotes/origin/main', target);
    git('merge', '--no-ff', '--no-edit', 'main');
    const sha = git('rev-parse', 'HEAD');
    const record = { branch: 'topic', defaultBranch: 'main', remote: 'origin',
      before, target, sha, strategy: 'merge' };
    assert.equal(await queueSyncReport(root, record), true);
    const directory = path.join(git('rev-parse', '--absolute-git-dir'), 'sweetiebot-sync-reports');
    const journal = path.join(directory, sha + '.json');
    assert(fs.existsSync(journal), 'report is durable until remote publication');

    let posted = 0;
    let remoteSha = before;
    const comments = [];
    const api = async (endpoint, method, body) => {
      if (endpoint.includes('/git/ref/heads/')) return { object: { sha: remoteSha } };
      if (method === 'POST') { posted++; comments.push({ body }); return { id: posted }; }
      if (endpoint.endsWith('/comments?per_page=100')) return comments;
      throw Error('Unexpected endpoint ' + endpoint);
    };
    assert.equal(await publishSyncReports(root, { api }), 0);
    assert.equal(posted, 0, 'Never comment before GitHub confirms publication');
    remoteSha = sha;
    assert.equal(await publishSyncReports(root, { api }), 1);
    assert.equal(posted, 1);

    assert.equal(await queueSyncReport(root, record), true);
    let appPosts = 0;
    assert.equal(await publishSyncReports(root, { enabled: () => true, transport: repo => {
      assert.equal(repo, record.repo || 'pony-factor/test');
      return { api: async (endpoint, method, fields) => {
        if (method === 'POST') {
          appPosts++;
          assert.deepEqual(fields.slice(0, 1), ['-f']);
          assert.match(fields[1], /^body=\*\*Sweetiebot routine sync report/);
          return {};
        }
        return endpoint.includes('/git/ref/') ? { object: { sha } } : [];
      } };
    } }), 1);
    assert.equal(appPosts, 1, 'Configured sync comments use the Lindsey transport');
    assert.equal(await queueSyncReport(root, record), true);
    assert.equal(await publishSyncReports(root, { enabled: () => true,
      transport: () => { throw Error('App unavailable'); } }), 0);
    assert(fs.existsSync(journal), 'Unavailable App retains the report without user fallback');
    fs.unlinkSync(journal);
    assert(!fs.existsSync(journal), 'successful delivery clears pending journal');
    assert.match(comments[0].body, /inherited from upstream/);
    assert.match(comments[0].body, /sweetiebot-sync-report:/);
    assert.equal(await publishSyncReports(root, { api }), 0);
    assert.equal(posted, 1, 'repeat polls cannot duplicate comments');
    assert.match(reportBody({ ...record, files: ['upstream'] }), /upstream/);

    // A previously published comment is also deduplicated after an interrupted
    // publisher fails to clear its local journal.
    assert.equal(await queueSyncReport(root, record), true);
    assert.equal(await publishSyncReports(root, { api }), 1);
    assert.equal(posted, 1);

    let choices = ['inspect', 'own'];
    const opened = [];
    const repository = {
      rootUri: { fsPath: root }, state: { HEAD: { name: 'topic' } },
      inputBox: { value: 'Draft' },
      async status() { this.state.HEAD.name = git('branch', '--show-current'); }
    };
    const vscode = {
      window: {
        async showQuickPick(items) {
          const choice = choices.shift();
          return items.find(item => item.id === choice);
        },
        async showInputBox({ value }) { assert.match(value, /Prepare topic/); return '🛠️ Human edit'; },
        async showTextDocument(document) { opened.push(document); }
      },
      workspace: { async openTextDocument(options) { return options; } },
      commands: { async executeCommand(command) { assert.equal(command, 'workbench.view.scm'); } }
    };
    const review = { branch: 'topic', defaultBranch: 'main', remote: 'origin',
      head: sha, target, strategy: 'merge' };
    assert.equal(await reviewSyncConflicts(vscode, repository, review), false);
    assert.equal(opened.length, 1, 'review opens a diff-text snapshot');
    assert.equal(repository.inputBox.value, '🛠️ Human edit');
    assert.equal(git('rev-parse', 'HEAD'), sha, 'review never creates a commit');
    choices = ['cancel'];
    assert.equal(await reviewSyncConflicts(vscode, repository, review), false);
    choices = ['resolve'];
    assert.equal(await reviewSyncConflicts(vscode, repository, review), true);
    const lindsey = { ...review, publishingRepository: 'owner/publishing-fork' };
    choices = ['lindsey'];
    vscode.window.showWarningMessage = async () => {
      assert.fail('Selecting Lindsey starts conflict repair without another confirmation');
    };
    const fallback = {
      connect: async () => { throw Error('Resolver unavailable'); },
      prepareInChatGPT: async (host, targetRepo, details, checkout, output) => {
        assert.equal(host, vscode);
        assert.equal(targetRepo, lindsey.publishingRepository);
        assert.equal(details, lindsey);
        assert.equal(checkout, root);
        return output;
      }
    };
    const browser = await reviewSyncConflicts(vscode, repository, lindsey, fallback);
    assert.equal(git('status', '--porcelain'), '', 'Choosing the fallback leaves the topic checkout clean');
    assert.equal(browser.browser, true);
    assert.equal(await browser.lindsey(root, 'preview'), 'preview');
    const repoName = lindsey.publishingRepository;
    const pr = { number: 290, title: 'Integration fixture', state: 'open',
      html_url: 'https://github.com/' + repoName + '/pull/290',
      head: { ref: 'topic', sha, repo: { full_name: repoName } },
      base: { ref: 'main', sha: before, repo: { full_name: repoName } } };
    const selection = await findSyncPullRequest(lindsey, async endpoint => {
      if (endpoint === 'repos/' + repoName + '/branches/main') return { commit: { sha: target } };
      assert.match(endpoint, /pulls\?state=open&head=owner%3Atopic&base=main/);
      return [pr, { ...pr, draft: true }, { ...pr, head: { ...pr.head, sha: before } }];
    });
    assert.equal(selection.pullRequests[0].number, pr.number);
    assert.equal(await findSyncPullRequest(lindsey, async endpoint =>
      endpoint.includes('/pulls?') ? [pr] : { commit: { sha: before } }), undefined);
    assert.equal(await findSyncPullRequest(lindsey, async () => [pr, pr]), undefined);
    const releasePr = { ...pr, number: 291, base: { ...pr.base, ref: 'release' },
      html_url: pr.html_url.replace('/290', '/291') };
    const forkPr = { ...releasePr, number: 44, base: { ref: 'stable', repo: { full_name: 'upstream/base' } },
      html_url: 'https://github.com/upstream/base/pull/44' };
    const resolveApi = async endpoint => {
      if (endpoint.endsWith('/pulls/291')) return releasePr;
      if (endpoint.startsWith('repos/' + repoName + '/pulls?')) return [pr, releasePr];
      if (endpoint.startsWith('repos/upstream/base/pulls?')) return [forkPr];
      assert.match(endpoint, /\/branches\/(?:main|release|stable)$/);
      return {commit:{sha:target}};
    };
    const resolveGit = async (_root,args) => {
      if (args[0] === 'check-ref-format') return '';
      if (args[1] === 'get-url') return args.at(-1) === 'upstream'
        ? 'https://github.com/upstream/base.git' : 'https://github.com/' + repoName + '.git';
      assert.deepEqual(args,['remote']);
      return 'origin\nupstream';
    };
    const syncTarget = await resolveSyncPullRequest(repository, { branch: 'topic', remote: 'origin',
      selected: {number:291,repository:repoName} }, { api: resolveApi, readGit: resolveGit });
    assert.equal(syncTarget.branch,'release');
    assert.equal(syncTarget.pr.number,291);
    assert.equal(syncTarget.sha,target);
    assert.equal(await resolveSyncPullRequest(repository,{branch:'topic',remote:'origin'},
      { api:resolveApi,readGit:resolveGit,choose:async()=>undefined }),null);
    assert.equal(await resolveSyncPullRequest(repository,{branch:'topic',remote:'origin'},
      { api:async()=>[],readGit:resolveGit }),undefined);
    const forkTarget = await resolveSyncPullRequest(repository, {branch:'topic',remote:'origin'}, {
      api:resolveApi,readGit:resolveGit,choose:async found => found.find(item=>item.pr.number === 44)
    });
    assert.equal(forkTarget.name,'upstream/base');
    assert.equal(forkTarget.branch,'stable');
    assert.equal(forkTarget.remote,'upstream');
    const releaseSelection = await findSyncPullRequest({...lindsey,defaultBranch:'release',selectedPR:syncTarget},
      async endpoint => endpoint.includes('/pulls?') ? [releasePr] : {commit:{sha:target}});
    assert.equal(releaseSelection.pullRequests[0].base,'release');
    choices = ['lindsey'];
    let launched = 0;
    assert.equal(await reviewSyncConflicts(vscode, repository, lindsey, {
      ...fallback, findPullRequest: async () => selection,
      launchPullRequestRepair: async (uri, selected, sync) => {
        launched++;
        assert.equal(uri.fsPath, root);
        assert.equal(selected, selection);
        assert.equal(sync, lindsey);
      }
    }), false);
    assert.equal(launched, 1);
    assert.equal(git('status', '--porcelain'), '', 'The PR repair owns a separate integration and leaves the local checkout ready');
    choices = ['lindsey'];
    const missingApp = { ...lindsey, usesApp: false };
    const localReview = await reviewSyncConflicts(vscode, repository, missingApp, {
      connect: async () => assert.fail('No installation for the Lindsey resolver'),
      findPullRequest: () => assert.fail('PR repair requires the App'),
      launchPullRequestRepair: async () => assert.fail('PR repair requires the App'),
      prepareInChatGPT: async (_host, _repo, details) => details
    });
    assert.equal(localReview.browser, true);
    assert.equal(await localReview.lindsey(root, 'preview'), missingApp);
    choices = ['lindsey'];
    const largeSync = { ...lindsey, batchConflictReview: true };
    const batchedReview = await reviewSyncConflicts(vscode, repository, largeSync, {
      connect: async () => assert.fail('Large sync must use the batched preview'),
      findPullRequest: async () => assert.fail('A PR would receive the whole sync in one request'),
      launchPullRequestRepair: async () => assert.fail('Large sync must stay in the local review'),
      prepareInChatGPT: async (_host, _repo, details) => details
    });
    assert.equal(batchedReview.browser, true);
    assert.equal(await batchedReview.lindsey(root, 'preview'), largeSync);
    choices = ['lindsey'];
    const audited = await reviewSyncConflicts(vscode, repository, lindsey, {
      connect: async () => assert.fail('Branch sync must not bypass the exhaustive browser review'),
      prepareInChatGPT: async (_host, _repo, details) => details
    });
    assert.equal(audited.browser, true);
    assert.equal(await audited.lindsey(root, 'preview'), lindsey);
    await assert.rejects(reviewSyncConflicts(vscode, repository, { ...review, head: before }),
      /revisions or working files changed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('Human sync preflight and verified report publication passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
