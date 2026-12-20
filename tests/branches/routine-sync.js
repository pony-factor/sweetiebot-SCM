'use strict';

// Ordinary syncs must be reproducible Git merges with no AI-authored prose.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { syncBranch } = require('../../extension/branches/actions');
const { syncPublisher } = require('../../extension/branches/sync-main');

const MESSAGE = '🔄 Sync brach to main';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweetiebot-routine-sync-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Human Author');
  git('config', 'user.email', 'human@example.invalid');
  fs.writeFileSync(path.join(root, 'shared.txt'), 'common\n');
  fs.writeFileSync(path.join(root, 'old.txt'), 'older documentation\n');
  git('add', '.'); git('commit', '-m', 'Initial');
  git('branch', 'topic');
  fs.writeFileSync(path.join(root, 'main.txt'), 'existing main work\n');
  git('add', '.'); git('commit', '-m', 'Human upstream work');
  git('switch', 'topic');
  fs.writeFileSync(path.join(root, 'topic.txt'), 'existing topic work\n');
  git('add', '.'); git('commit', '-m', 'Human topic work');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'main'));
  const repository = {
    rootUri: { fsPath: root },
    inputBox: { value: 'Human draft' },
    state: { HEAD: { name: 'topic' }, mergeChanges: [] },
    async fetch() {},
    async status() {
      this.state.mergeChanges = git('ls-files', '-u') ? [{}] : [];
      this.state.HEAD = { name: git('branch', '--show-current') };
    }
  };
  const options = { branch: 'topic', defaultBranch: 'main', remote: 'origin', createPublisher: async () => null };
  return { root, git, repository, options };
}

async function run() {
  for (const strategy of ['merge', 'squash']) {
    const { root, git, repository, options } = setup();
    try {
      // Remove the independent topic commit so only main has advanced.
      git('reset', '--hard', 'HEAD^');
      const tip = git('rev-parse', 'origin/main');
      const published = [];
      const publish = async (branch, sha) => published.push([branch, sha]);
      publish.commit = async () => assert.fail('Fast-forward must not create a sync commit');
      const syncOptions = { ...options, strategy, createPublisher: async () => publish };
      assert.equal(await syncBranch(repository, syncOptions), 'topic');
      assert.equal(git('rev-parse', 'HEAD'), tip);
      assert.equal(git('rev-list', '--count', 'origin/main..HEAD'), '0');
      assert.equal(git('branch', '--show-current'), 'topic');
      assert.equal(repository.inputBox.value, 'Human draft');
      assert.deepEqual(published, [['topic', tip]]);
      await syncBranch(repository, syncOptions);
      assert.equal(git('rev-parse', 'HEAD'), tip, 'Repeated sync remains a no-op');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  // Exercise actual Git commits through the App writer, mocking only network
  // authorization/publication and the external conflict proposal service.
  for (const strategy of ['merge', 'squash']) {
    for (const scenario of ['clean', 'no-installation', 'no-installation-browser', 'transport-error', 'conflict', 'browser', 'cancel', 'edited', 'index-changed']) {
      const { root, git, repository, options } = setup();
      try {
        const missingApp = scenario.startsWith('no-installation');
        const browser = scenario.endsWith('browser');
        const conflicts = !['clean', 'no-installation', 'transport-error'].includes(scenario);
        if (conflicts) {
          git('switch', 'main');
          fs.writeFileSync(path.join(root, 'shared.txt'), 'main change\n');
          if (browser) {
            fs.writeFileSync(path.join(root, 'keep.txt'), 'main variant\n');
            fs.unlinkSync(path.join(root, 'old.txt'));
          }
          git('add', '.'); git('commit', '-m', 'Conflicting main edit');
          git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'main'));
          git('switch', 'topic');
          fs.writeFileSync(path.join(root, 'shared.txt'), 'topic change\n');
          if (browser) {
            fs.writeFileSync(path.join(root, 'keep.txt'), 'topic variant\n');
            fs.appendFileSync(path.join(root, 'old.txt'), 'topic edit\n');
          }
          git('add', '.'); git('commit', '-m', 'Conflicting topic edit');
        }
        const before = git('rev-parse', 'HEAD');
        const main = git('rev-parse', 'main');
        let pushed = 0, proposed = 0;
        const createPublisher = () => syncPublisher(root, 'origin', {
          enabled: () => true,
          identity: async () => {
            assert(!missingApp, 'Local attribution needs no App identity lookup');
            return { name: 'lindsey-fixture[bot]', email: '123+lindsey-fixture[bot]@users.noreply.github.com' };
          },
          transport: () => ({ gitToken: async () => {
            if (scenario === 'transport-error') throw Error('GitHub transport unavailable');
            if (missingApp) throw Object.assign(Error('Installation missing'), { code: 'SWEETIEBOT_APP_REPOSITORY_ACCESS' });
            return 'fixture-token';
          } }),
          run: async (command, args, opts) => {
            if (args[0] === 'remote') return { stdout: 'https://github.com/owner/repo.git' };
            if (args.includes('push')) {
              assert.equal(args[1], '--push');
              assert(args[0].endsWith('/push-protection.py'));
              args = args.slice(3);
              pushed++;
              assert(args.includes(git('rev-parse', 'HEAD') + ':refs/heads/topic'));
              if (missingApp) {
                assert.deepEqual(args, ['push', 'origin', git('rev-parse', 'HEAD') + ':refs/heads/topic']);
                assert.equal(opts.env.GH_TOKEN, process.env.GH_TOKEN);
              } else assert.equal(opts.env.GH_TOKEN, 'fixture-token');
              return { stdout: '' };
            }
            return exec(command, args, opts);
          }
        });
        const preparePreview = () => { throw Error('Preview generation is mocked by resolveConflicts'); };
        const result = syncBranch(repository, { ...options, strategy, createPublisher,
          reviewConflicts: async (_, details) => {
            assert.equal(details.publishingRepository, 'owner/repo');
            return { lindsey: preparePreview, browser: browser || scenario === 'cancel' };
          },
          resolveConflicts: async (checkout, preview) => {
            assert.equal(checkout, repository);
            assert.equal(preview, preparePreview, 'The approved resolver is forwarded to conflict resolution');
            proposed++;
            assert(git('ls-files', '-u'), 'Resolver receives the actual conflicting index');
            if (scenario === 'cancel') {
              assert.equal(repository.inputBox.value, 'Human draft');
              return undefined;
            }
            const contents = 'main change\ntopic change\n';
            fs.writeFileSync(path.join(root, 'shared.txt'), contents);
            if (scenario === 'edited') fs.appendFileSync(path.join(root, 'shared.txt'), 'later edit\n');
            if (scenario === 'index-changed') {
              fs.writeFileSync(path.join(root, 'unreviewed'), 'keep separate\n');
              git('add', 'unreviewed');
            }
            const files = [{ path: 'shared.txt', sha256: createHash('sha256').update(contents).digest('hex') }];
            if (!browser) return { files };
            const kept = 'topic variant\n';
            fs.writeFileSync(path.join(root, 'keep.txt'), kept);
            files.push({ path: 'keep.txt', sha256: createHash('sha256').update(kept).digest('hex') });
            fs.unlinkSync(path.join(root, 'old.txt'));
            files.push({ path: 'old.txt', deleted: true });
            return { files, decisions: [
              { path: 'shared.txt', title: '🛠️ Preserve both edits to the shared file',
                description: 'Keep the independent main and topic lines.' },
              { path: 'keep.txt', title: '🛠️ Keep the topic variant',
                description: 'The branch already contains the selected behavior.' },
              { path: 'old.txt', title: '🛠️ Remove obsolete documentation',
                description: 'The approved resolution removes the obsolete path.' }
            ] };
          }
        });
        if (scenario === 'no-installation-browser') {
          await assert.rejects(result, /needs verified App access/);
        } else if (scenario === 'transport-error') {
          await assert.rejects(result, /GitHub transport unavailable/);
        } else if (['edited', 'index-changed'].includes(scenario)) {
          await assert.rejects(result, /changed/);
        } else {
          assert.equal(await result, scenario === 'cancel' ? false : 'topic');
        }
        const success = ['clean', 'no-installation', 'conflict', 'browser'].includes(scenario);
        assert.equal(pushed, success ? 1 : 0);
        assert.equal(proposed, conflicts ? 1 : 0);
        assert.equal(git('rev-parse', 'main'), main, 'Synchronization never rewrites main');
        assert.equal(git('show', '-s', '--format=%an', before), 'Human Author', 'Existing authors remain intact');
        assert.equal(git('config', 'user.name'), 'Human Author', 'App identity does not change user config');
        if (!success) {
          assert.equal(git('rev-parse', 'HEAD'), before, 'Cancelled or stale proposals cannot create a commit');
          if (scenario === 'cancel') assert.equal(repository.inputBox.value, 'Human draft');
          continue;
        }
        const name = missingApp ? 'Human Author' : 'lindsey-fixture[bot]';
        const email = missingApp ? 'human@example.invalid' : '123+lindsey-fixture[bot]@users.noreply.github.com';
        assert.equal(git('show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce'), [name, email, name, email].join('\x00'));
        if (missingApp) assert(!fs.existsSync(path.join(root, '.git', 'sweetiebot-sync-reports')));
        if (browser) {
          assert.equal(git('rev-parse', 'HEAD~3'), before);
          assert.equal(git('show', '-s', '--format=%s', 'HEAD'), '🔄 Sync branch to main');
          assert.equal(git('show', '-s', '--format=%B', 'HEAD~2'),
            '🛠️ Preserve both edits to the shared file\n\nKeep the independent main and topic lines.');
          assert.equal(git('diff', '--name-only', 'HEAD~3', 'HEAD~2'), 'shared.txt');
          assert.equal(git('diff', '--name-status', 'HEAD~2', 'HEAD^'), 'D\told.txt');
          assert.equal(git('diff', '--name-only', 'HEAD^', 'HEAD'), 'main.txt');
          assert.equal(git('show', '-s', '--format=%an', 'HEAD^'), 'lindsey-fixture[bot]');
        } else assert.equal(git('rev-parse', 'HEAD^'), before);
        assert.equal(git('status', '--porcelain'), '');
        assert.equal(git('show', '-s', '--format=%P').split(' ').length, strategy === 'merge' ? 2 : 1);
        assert.deepEqual(git('log', '-1', '--format=%B').split('\n').filter(line => line.startsWith('Co-authored-by:')),
          missingApp ? ['Co-authored-by: Lindsey Pony <346700433+sync@users.noreply.github.com>'] : []);
        if (scenario === 'conflict') {
          assert.match(git('log', '-1', '--format=%B'), /Resolve conflicts/);
          assert.equal(fs.readFileSync(path.join(root, 'shared.txt'), 'utf8'), 'main change\ntopic change\n');
          assert(!fs.existsSync(path.join(root, '.git', 'sweetiebot-sync-reports')), 'Resolved conflicts are not reported as an automatic merge');
        }
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  }
  for (const strategy of ['merge', 'squash']) {
    const setupData = setup();
    const { root, git, repository, options } = setupData;
    try {
      const oldTip = git('rev-parse', 'HEAD');
      assert.equal(await syncBranch(repository, { ...options, strategy }), 'topic');
      assert.notEqual(git('rev-parse', 'HEAD'), oldTip);
      assert.equal(git('log', '-1', '--format=%B').trim(), MESSAGE,
        'Routine syncs must not invent an assistant co-author');
      assert.equal(git('show', '-s', '--format=%an', 'HEAD'), 'Human Author');
      assert.equal(git('status', '--porcelain'), '');
      assert.equal(fs.readFileSync(path.join(root, 'main.txt'), 'utf8'), 'existing main work\n');
      assert.equal(fs.readFileSync(path.join(root, 'topic.txt'), 'utf8'), 'existing topic work\n');
      assert.equal(repository.inputBox.value, 'Human draft');
      const parents = git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
      assert.equal(parents.length, strategy === 'merge' ? 3 : 2, 'Merge preserves two parents');
      const tip = git('rev-parse', 'HEAD');
      await syncBranch(repository, { ...options, strategy });
      assert.equal(git('rev-parse', 'HEAD'), tip, 'Already incorporated sync is a no-op');

      fs.writeFileSync(path.join(root, 'draft.txt'), 'Unreviewed local edit\n');
      await assert.rejects(syncBranch(repository, { ...options, strategy }), /Commit or stash/);
      assert.equal(git('rev-parse', 'HEAD'), tip);
      assert.equal(fs.readFileSync(path.join(root, 'draft.txt'), 'utf8'), 'Unreviewed local edit\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  {
    const { root, git, repository, options } = setup();
    try {
      await syncBranch(repository, { ...options, strategy: 'squash' });
      const squashTip = git('rev-parse', 'HEAD');
      const tree = git('rev-parse', 'HEAD^{tree}');
      assert.equal(git('diff', '--name-only', 'origin/main...HEAD'), 'main.txt\ntopic.txt');
      await syncBranch(repository, options);
      const syncTip = git('rev-parse', 'HEAD');
      assert.equal(git('rev-parse', 'HEAD^1'), squashTip);
      assert.equal(git('rev-parse', 'HEAD^2'), git('rev-parse', 'origin/main'));
      assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
      assert.equal(git('diff', '--name-only', 'origin/main...HEAD'), 'topic.txt');
      await syncBranch(repository, options);
      assert.equal(git('rev-parse', 'HEAD'), syncTip);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  // Conflicts must not be committed automatically under a routine sync title.
  const { root, git, repository, options } = setup();
  try {
    git('switch', 'main');
    fs.writeFileSync(path.join(root, 'shared.txt'), 'main change\n');
    git('add', '.'); git('commit', '-m', 'Conflicting main edit');
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'main'));
    git('switch', 'topic');
    fs.writeFileSync(path.join(root, 'shared.txt'), 'topic change\n');
    git('add', '.'); git('commit', '-m', 'Conflicting topic edit');
    const oldTip = git('rev-parse', 'HEAD');
    await assert.rejects(syncBranch(repository, { ...options, strategy: 'merge' }));
    assert.equal(git('rev-parse', 'HEAD'), oldTip, 'Conflict cannot create a sync commit');
    assert(git('ls-files', '-u'), 'Conflict remains available for human review');
    assert.equal(repository.inputBox.value, '🔄 Sync brach to main');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log('Routine sync commit and human review guards passed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
