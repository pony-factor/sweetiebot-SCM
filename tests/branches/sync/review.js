'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  githubRepository, findSyncPullRequest, reviewSyncConflicts, reportBody, collectSyncEvidence,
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
    const prepare = () => {};
    assert.deepEqual(await reviewSyncConflicts(vscode, repository, lindsey, {
      connect: async (host, checkout, targetRepo) => {
        assert.equal(host, vscode);
        assert.equal(checkout, root);
        assert.equal(targetRepo, 'owner/publishing-fork');
        return prepare;
      }
    }), { lindsey: prepare });
    await assert.rejects(reviewSyncConflicts(vscode, repository, { ...review, head: before }),
      /revisions or working files changed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('Human sync preflight and verified report publication passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
