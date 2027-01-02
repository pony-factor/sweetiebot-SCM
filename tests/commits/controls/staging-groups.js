'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { commitGroup, snapshot, stageForEmptyGroups, firstNonemptyGroup, retainAssignments, orderedEntries, shiftStage } = require('../../../extension/commits/staging-groups');

test('Increase Stage is an inline plus only on Sweetiebot stage 1 and 2 rows', () => {
  const contributes = require('../../../extension/package.json').contributes;
  const command = contributes.commands.find(item => item.command === 'sweetiebot.moveStagingGroup');
  assert.equal(command.title, 'Increase Stage');
  assert.equal(command.icon, '$(add)');
  const [action] = contributes.menus['scm/resourceState/context']
    .filter(item => item.command === command.command);
  assert.equal(action.group, 'inline@1');
  const [provider, group] = action.when.split(' && ');
  assert.equal(provider, '(scmProvider == sweetiebot.stagingGroups || scmProvider == git)');
  assert.equal(group, 'scmResourceGroup =~ /^stage[12]$/');
  const stagedGroup = new RegExp(group.split('/')[1]);
  assert.deepEqual(['stage1', 'stage2', 'stage3', 'index', 'workingTree'].filter(id => stagedGroup.test(id)),
    ['stage1', 'stage2']);
});

test('Git toolbar actions keep their order and stay off the staging-groups header', () => {
  const { menus } = require('../../../extension/package.json').contributes;
  const expected = [
    ['launchDevelopment', 'navigation@74', 'scmProvider == git && !isWeb && isWorkspaceTrusted'],
    ['openExperimentWorkspace', 'navigation@75', 'scmProvider == git && !isWeb'],
    ['respondToAiReview', 'navigation@80', 'scmProvider == git && !isWeb'],
    ['spellcheckFilenames', 'navigation@90', 'scmProvider == git']
  ];
  for (const [name, group, when] of expected) {
    assert.deepEqual(menus['scm/title'].filter(item => item.command === `sweetiebot.${name}`),
      [{ command: `sweetiebot.${name}`, when, group }]);
  }
});

async function fixture(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sweetiebot-stage-test-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const write = (name, contents) => fs.writeFile(path.join(root, name), contents);
  try {
    git('init', '-q');
    git('config', 'user.name', 'Sweetiebot test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.autocrlf', 'false');
    await write('first.txt', 'base first\n');
    await write('second.txt', 'base second\n');
    await write('old.txt', 'renamed contents\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    await run({ root, git, write });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('collapsed folder actions are offered only for eligible Sweetiebot stages', () => {
  const { menus } = require('../../../extension/package.json').contributes;
  assert.deepEqual(menus['scm/resourceFolder/context'], [
    { command: 'sweetiebot.moveStagingFolder',
      when: '(scmProvider == sweetiebot.stagingGroups || scmProvider == git) && scmResourceGroup =~ /^stage[12]$/',
      group: 'inline@1' },
    { command: 'sweetiebot.demoteStagingFolder',
      when: '(scmProvider == sweetiebot.stagingGroups || scmProvider == git) && scmResourceGroup =~ /^stage[23]$/',
      group: 'inline@2' },
    { command: 'sweetiebot.unstageGroupedFiles',
      when: '(scmProvider == sweetiebot.stagingGroups || scmProvider == git) && scmResourceGroup == stage1',
      group: 'inline@2' }
  ]);
});

test('collapsed folders move their selected staged descendants and leave the index unchanged', () =>
  fixture(async ({ root, git, write }) => {
    await fs.mkdir(path.join(root, 'a', 'deep', 'more'), { recursive: true });
    await fs.mkdir(path.join(root, 'b', 'deep'), { recursive: true });
    await write('a/deep/more/single.txt', 'single staged\n');
    await write('b/deep/file2.txt', 'file two staged\n');
    await write('b/deep/file10.txt', 'file ten staged\n');
    await write('first.txt', 'outside staged\n');
    git('add', '.');
    await write('b/deep/file2.txt', 'file two unstaged\n');
    await write('b/deep/untracked.txt', 'never stage\n');
    const initial = await snapshot(root);
    const selection = prefix => initial.entries
      .filter(entry => entry.paths.at(-1).startsWith(prefix)).map(entry => entry.key);
    const index = path.join(root, '.git', 'index');
    const before = await fs.readFile(index);
    const first = selection('a/');
    assert.equal(orderedEntries(initial.entries, new Map())[0].key, first[0]);
    const one = shiftStage(initial.entries, new Map(), first, 1);
    assert.deepEqual([...one], [[first[0], 2]]);
    const sub = selection('b/');
    const two = shiftStage(initial.entries, one, sub, 1);
    assert.deepEqual([...two].sort(), [...first, ...sub].sort().map(key => [key, 2]));
    const three = shiftStage(initial.entries, two, sub, 1);
    assert.ok(sub.every(key => three.get(key) === 3));
    assert.throws(() => shiftStage(initial.entries, three, [first[0], ...sub], 1), /three-stage limit/);
    assert.deepEqual([...shiftStage(initial.entries, three, sub, -1)].sort(), [...two].sort());
    assert.deepEqual(await fs.readFile(index), before);
    assert.equal(git('diff', '--name-only'), 'b/deep/file2.txt');
    assert.equal(git('ls-files', '--others', '--exclude-standard'), 'b/deep/untracked.txt');
  }));

test('three groups preserve other staged blobs and later unstaged edits', () => fixture(async ({root, git, write}) => {
  await write('first.txt', 'staged first\n');
  await write('second.txt', 'staged second\n');
  await write('binary.bin', Buffer.from([0, 1, 255]));
  git('add', '.');
  await write('first.txt', 'unstaged first\n');
  const index = path.join(root, '.git', 'index');
  const before = await fs.readFile(index);
  const initial = await snapshot(root);
  await commitGroup(root, initial, ['first.txt'], 'first group');
  assert.deepEqual(await fs.readFile(index), before);
  assert.equal(git('show', 'HEAD:first.txt'), 'staged first');
  assert.equal(await fs.readFile(path.join(root, 'first.txt'), 'utf8'), 'unstaged first\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'binary.bin\nsecond.txt');
  await commitGroup(root, await snapshot(root), ['binary.bin'], 'second group');
  await commitGroup(root, await snapshot(root), ['second.txt'], 'third group');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(git('diff', '--name-only'), 'first.txt');
}));

test('renames stay together and stale snapshots or a locked index are rejected', () => fixture(async ({root, git, write}) => {
  git('mv', 'old.txt', 'new.txt');
  const original = await snapshot(root);
  assert.deepEqual(original.entries[0].paths, ['old.txt', 'new.txt']);
  await assert.rejects(commitGroup(root, original, ['old.txt'], 'partial'), /both sides/);
  await write('first.txt', 'changed\n');
  git('add', 'first.txt');
  await assert.rejects(commitGroup(root, original, ['old.txt', 'new.txt'], 'stale'), /changed/);
  const current = await snapshot(root);
  const lock = path.join(root, '.git', 'index.lock');
  await fs.writeFile(lock, 'external lock');
  await assert.rejects(commitGroup(root, current, ['old.txt', 'new.txt'], 'locked'), /busy/);
  assert.equal(await fs.readFile(lock, 'utf8'), 'external lock');
  await fs.unlink(lock);
  await commitGroup(root, current, ['old.txt', 'new.txt'], 'rename');
  assert.equal(git('diff', '--cached', '--name-only'), 'first.txt');
  assert.equal(git('show', 'HEAD:new.txt'), 'renamed contents');
}));

test('an in-progress merge cannot be committed as an ordinary group', () => fixture(async ({root, git, write}) => {
  await write('first.txt', 'changed\n');
  git('add', 'first.txt');
  await fs.writeFile(path.join(root, '.git', 'MERGE_HEAD'), git('rev-parse', 'HEAD') + '\n');
  await assert.rejects(commitGroup(root, await snapshot(root), ['first.txt'], 'merge'), /current Git operation/);
  assert.equal(git('diff', '--cached', '--name-only'), 'first.txt');
}));

test('shortcut chooses the first nonempty group in display order', () => {
  const entries = [{ key: 'third' }, { key: 'second' }, { key: 'first' }];
  const assignments = new Map([['third', 3], ['second', 2]]);
  assert.equal(firstNonemptyGroup(entries, assignments), 1);
  assert.equal(firstNonemptyGroup(entries.slice(0, 2), assignments), 2);
  assert.equal(firstNonemptyGroup(entries.slice(0, 1), assignments), 3);
  assert.equal(firstNonemptyGroup([], assignments), undefined);
});

const stackEntries = (...keys) => keys.map(key => ({ key, paths: [key] }));
const stages = (entries, assignments) => entries.map(entry => assignments.get(entry.key) || 1);

test('the only staged file can move 1 → 2 → 3 and back without renumbering', () => {
  const entries = stackEntries('a');
  const two = shiftStage(entries, new Map(), ['a']);
  const three = shiftStage(entries, two, ['a']);
  assert.deepEqual(stages(entries, two), [2]);
  assert.deepEqual(stages(entries, three), [3]);
  assert.equal(firstNonemptyGroup(entries, three), 3);
  assert.throws(() => shiftStage(entries, three, ['a']), /three-stage limit/);
  assert.deepEqual(stages(entries, shiftStage(entries, three, ['a'], -1)), [2]);
});

test('moving the first row leaves all other stage assignments alone', () => {
  const entries = stackEntries('a', 'b', 'c', 'd');
  const initial = new Map([['b', 2], ['c', 2], ['d', 3]]);
  assert.deepEqual(stages(entries, shiftStage(entries, initial, ['a'])), [2, 2, 2, 3]);
  const one = shiftStage(entries, initial, ['b']);
  assert.deepEqual(stages(entries, one), [1, 3, 2, 3]);
  const moved = shiftStage(entries, one, ['c']);
  assert.deepEqual(stages(entries, moved), [1, 3, 3, 3]);
  assert.deepEqual(stages(entries, shiftStage(entries, moved, ['b'], -1)), [1, 2, 3, 3]);
});

test('committing or unstaging prunes stale entries but preserves remaining stage numbers', () => {
  const entries = stackEntries('b', 'c', 'd');
  const saved = new Map([['old', 2], ['b', 2], ['c', 3], ['d', 3]]);
  const retained = retainAssignments(entries, saved);
  assert.deepEqual(stages(entries, retained), [2, 3, 3]);
  assert.equal(retained.has('old'), false);
  assert.deepEqual([...retainAssignments([], saved)], []);
  assert.deepEqual(orderedEntries(entries, retained).map(entry => entry.key), ['b', 'c', 'd']);
  assert.equal(firstNonemptyGroup(entries, retained), 2);
});

test('native stage rows expose one-step controls and keep revert in the context menu', () => {
  const { menus, commands } = require('../../../extension/package.json').contributes;
  const actions = menus['scm/resourceState/context'];
  for (const name of ['demoteStagingGroup', 'unstageGroupedFiles']) {
    assert.match(actions.find(item => item.command === 'sweetiebot.' + name).group, /^inline/);
  }
  assert.match(actions.find(item => item.command === 'sweetiebot.revertGroupedFiles').group, /^navigation/);
  assert.ok(!commands.some(item => /^sweetiebot\.commitStagingGroup/.test(item.command)));
  assert.ok(!(menus['scm/resourceGroup/context'] || []).some(item => /commitStagingGroup/.test(item.command)));
});

test('multi-selection advances just the selected files and never partly crosses the ceiling', () => {
  const entries = stackEntries('a', 'b', 'c', 'd');
  const initial = new Map([['c', 2], ['d', 3]]);
  assert.throws(() => shiftStage(entries, initial, ['b', 'd']), /three-stage limit/);
  assert.deepEqual(stages(entries, initial), [1, 1, 2, 3]);
  const moved = shiftStage(entries, initial, ['b', 'c']);
  assert.deepEqual(stages(entries, moved), [1, 2, 3, 3]);
  assert.throws(() => shiftStage(entries, moved, ['a'], -1), /first stage/);
});

test('standalone bridge shares the real stage model, rejects stale views and commits only one stage locally', () =>
  fixture(async ({ root, git, write }) => {
    const { registerStagingGroups } = require('../../../extension/commits/staging-groups');
    await write('first.txt', 'first staged\n');
    await write('second.txt', 'second staged\n');
    await write('third.txt', 'third staged\n');
    git('add', '.');
    await write('second.txt', 'second unstaged\n');
    const rootUri = { fsPath: root, scheme: 'file', toString: () => 'file://' + root };
    const disposable = () => ({ dispose() {} });
    const repo = { rootUri, inputBox: { value: 'native draft' },
      state: { onDidChange: disposable }, status: async () => {} };
    const groups = [];
    const commands = new Map();
    const storage = new Map();
    let enabled = true;
    let standalone = true, changeConfig, visibleProviders = 0;
    let requests = 0;
    const diffs = [];
    let confirmRevert = false;
    let raceRevert = false;
    const uriFor = (file, scheme = 'file') => ({
      file, scheme, toString: () => scheme + ':' + file,
      with: ({ scheme: next }) => uriFor(file, next)
    });
    const vscode = {
      extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => ({
        repositories: [repo], onDidOpenRepository: disposable, onDidCloseRepository: disposable,
        toGitUri: (uri, ref) => ({ ...uri, ref, scheme: 'git' })
      }) }) }) },
      scm: { createSourceControl: () => {
        visibleProviders++;
        return { inputBox: {}, dispose() { visibleProviders--; },
          createResourceGroup(id) { const group = { id }; groups.push(group); return group; } };
      } },
      window: { showErrorMessage(message) { throw Error(message); },
        async showWarningMessage(message, options, choice) {
          assert.match(message, /second.txt/);
          assert.equal(options.modal, true);
          if (raceRevert) await write('second.txt', 'edited during confirmation\n');
          return confirmRevert ? choice : undefined;
        } },
      workspace: { getConfiguration: () => ({ get: () => enabled }),
        registerTextDocumentContentProvider(_scheme, provider) {
          assert.equal(provider.provideTextDocumentContent(), '');
          return disposable();
        },
        onDidChangeConfiguration(handler) { changeConfig = handler; return disposable(); } },
      Uri: { joinPath: (base, ...parts) => uriFor(parts.join('/')) },
      commands: {
        registerCommand(name, handler) { commands.set(name, handler); return disposable(); },
        async executeCommand(name, uri, options) {
          if (name === 'vscode.diff') {
            diffs.push([uri, options]);
            return;
          }
          assert.equal(name, 'sweetiebot.queueCommit');
          assert.equal(uri, rootUri);
          assert.equal(options.push, false);
          assert.equal(options.followPushCheckbox, false);
          assert.equal(options.expectedBranch, git('branch', '--show-current'));
          assert.deepEqual(options.groupSelection, {
            paths: ['second.txt'], parent: git('rev-parse', 'HEAD'), fullTree: git('write-tree')
          });
          requests++;
          await commitGroup(root, await snapshot(root), options.groupSelection.paths, options.message);
          return { queued: true };
        }
      }
    };
    const context = { subscriptions: [], workspaceState: {
      get: (key, fallback) => storage.get(key) || fallback,
      async update(key, value) { storage.set(key, value); }
    } };
    await registerStagingGroups(vscode, context, { standaloneEnabled: () => standalone });
    const configuration = { affectsConfiguration: name => name === 'sweetiebot.experimentalStandaloneScm' };
    assert.equal(visibleProviders, 0);
    const model = request => commands.get('sweetiebot.stagingGroupsModel')(rootUri, request);
    const one = await model();
    await model({ type: 'move', token: one.token, key: 'second.txt', direction: 1 });
    await assert.rejects(model({ type: 'commit', token: one.token, number: 1, message: 'stale' }), /changed/);
    const two = await model();
    standalone = false;
    changeConfig(configuration);
    assert.equal(visibleProviders, 1);
    assert.deepEqual(await model(), two);
    assert.deepEqual(groups.map(group => group.resourceStates.length), [2, 1, 0]);
    const move = commands.get('sweetiebot.moveStagingGroup');
    // A header can provide a separate group object with only visible rows.
    const header = { id: groups[0].id, resourceStates: groups[0].resourceStates.slice(0, 1) };
    await write('old.txt', 'new edit');
    await move(header);
    assert.deepEqual(groups.map(group => group.resourceStates.length), [1, 3, 0]);
    assert.equal(git('show', ':old.txt'), 'new edit');
    assert.equal(git('show', ':second.txt'), 'second staged');
    await commands.get('sweetiebot.unstageGroupedFiles')(groups[0]);
    await write('old.txt', 'renamed contents\n');
    await assert.rejects(move(header), /group changed/);
    await commands.get('sweetiebot.demoteStagingGroup')(groups[1].resourceStates.filter(
      resource => !resource.resourceUri.toString().endsWith('second.txt')));
    assert.deepEqual(await model(), two);
    const action = groups[1].resourceStates[0].command;
    assert.equal(action.command, 'sweetiebot.openStagedGroupDiff');
    await commands.get(action.command)(...action.arguments);
    assert.deepEqual(diffs[0].map(uri => [uri.file, uri.ref]), [
      ['second.txt', git('rev-parse', 'HEAD')], ['second.txt', '']
    ]);
    assert.equal(git('show', ':second.txt'), 'second staged');
    await model({ type: 'diff', token: two.token, key: 'third.txt' });
    assert.equal(diffs[1][0].scheme, 'sweetiebot-empty-staged-diff');
    assert.equal(diffs[1][1].ref, '');
    await assert.rejects(model({ type: 'diff', token: one.token, key: 'first.txt' }), /changed/);
    assert.equal(diffs.length, 2);
    const second = groups[1].resourceStates[0];
    await commands.get('sweetiebot.revertGroupedFiles')(second);
    assert.equal(git('diff', '--name-only'), 'second.txt');
    confirmRevert = true;
    raceRevert = true;
    await assert.rejects(commands.get('sweetiebot.revertGroupedFiles')(second), /changed/);
    assert.equal((await fs.readFile(path.join(root, 'second.txt'), 'utf8')).trim(), 'edited during confirmation');
    raceRevert = false;
    await commands.get('sweetiebot.revertGroupedFiles')(second);
    assert.equal(git('diff', '--name-only'), '');
    assert.equal(git('show', ':second.txt'), 'second staged');
    await write('second.txt', 'second unstaged\n');
    standalone = true;
    changeConfig(configuration);
    assert.equal(visibleProviders, 0);
    await model({ type: 'move', token: two.token, key: 'second.txt', direction: 1 });
    const three = await model();
    assert.deepEqual(three.entries.map(entry => [entry.key, entry.number]), [
      ['first.txt', 1], ['third.txt', 1], ['second.txt', 3]
    ]);
    assert.equal(three.entries[0].promote, true);
    assert.equal(three.entries[2].promote, false);
    await write('new.txt', 'untracked');
    await model({ type: 'move', token: three.token, number: 1, direction: 1 });
    const advanced = await model();
    assert.deepEqual(advanced.entries.map(entry => entry.number), [1, 2, 2, 3]);
    assert.equal(advanced.entries[0].key, 'new.txt');
    assert.equal(git('show', ':new.txt'), 'untracked');
    assert.equal(git('show', ':second.txt'), 'second staged');
    await model({ type: 'commit', token: advanced.token, number: 3, message: 'only stage three' });
    assert.equal(requests, 1);
    assert.equal(git('show', 'HEAD:second.txt'), 'second staged');
    await model({ type: 'unstage', token: (await model()).token, number: 1 });
    assert.equal(git('diff', '--cached', '--name-only'), 'first.txt\nthird.txt');
    assert.equal(git('diff', '--name-only'), 'second.txt');
    assert.equal(repo.inputBox.value, 'native draft');
    const afterCommit = await model();
    await model({ type: 'unstage', token: afterCommit.token, key: 'first.txt' });
    assert.equal(git('diff', '--cached', '--name-only'), 'third.txt');
    assert.equal(git('diff', '--name-only'), 'first.txt\nsecond.txt');
    await model({ type: 'move', token: (await model()).token, number: 2, direction: -1 });
    await model({ type: 'unstage', token: (await model()).token, number: 1 });
    assert.equal(git('diff', '--cached', '--name-only'), '');
    assert.equal((await fs.readFile(path.join(root, 'third.txt'), 'utf8')).trim(), 'third staged');
    enabled = false;
    await assert.rejects(model(), /unavailable/);
  }));

test('nested stage groups use folder-first numeric tree order within each group', () => {
  const entries = stackEntries('a.txt', 'z/file10.js', 'z/file2.js',
    'z/nested/a.js', 'a/file.js', 'z/a.txt');
  const expected = ['a/file.js', 'z/nested/a.js', 'z/a.txt',
    'z/file2.js', 'z/file10.js', 'a.txt'];
  assert.deepEqual(orderedEntries(entries, new Map()).map(entry => entry.key), expected);
  const next = shiftStage(entries, new Map(), ['a/file.js']);
  assert.deepEqual(orderedEntries(entries, next).map(entry => entry.key),
    [...expected.slice(1), 'a/file.js']);
  assert.deepEqual([...next], [['a/file.js', 2]]);

  const rename = { key: 'old.txt\0z/nested/new.txt', paths: ['old.txt', 'z/nested/new.txt'] };
  const renamedEntries = [entries[0], rename];
  assert.equal(orderedEntries(renamedEntries, new Map())[0], rename);
});

test('the native staging bridge replaces only index presentation and preserves Git state', async () => {
  const vm = require('node:vm');
  const source = await fs.readFile(path.join(__dirname, '../../../scripts/installation/native-staging.js'), 'utf8');
  const create = vm.runInNewContext('(' + source + ')');
  const created = [];
  const scm = { createResourceGroup: (id, label) => {
    const group = { id, label, resourceStates: [], hideWhenEmpty: false };
    created.push(group);
    return group;
  } };
  const index = scm.createResourceGroup('index', 'Staged Changes');
  const a = { resourceUri: 'file:///a' };
  const b = { resourceUri: 'file:///b' };
  const c = { resourceUri: 'file:///c' };
  index.resourceStates = [a, b, c];
  const model = { indexGroup: index };
  const key = Symbol.for('sweetiebot.nativeStaging.v1');
  create(model, index, scm, 'indexGroup', key);
  const working = scm.createResourceGroup('workingTree', 'Changes');
  const bridge = model[key];
  bridge.render([[a], [b], [c]]);
  assert.deepEqual(created.filter(group => !group.hideWhenEmpty || group.resourceStates.length)
    .map(group => group.label), ['Staged 3', 'Staged 2', 'Staged 1', 'Changes']);
  assert.deepEqual(model.indexGroup.resourceStates, [a, b, c]);
  assert.equal(index.resourceStates.length, 0);
  assert.equal(working.resourceStates.length, 0);
  model.indexGroup.resourceStates = [a, b];
  assert.deepEqual(index.resourceStates, [a, b]);
  assert.equal(bridge.groups.every(group => !group.resourceStates.length), true);
  bridge.render([[a], [b], []]);
  assert.equal(index.resourceStates.length, 0);
  bridge.render();
  assert.deepEqual(index.resourceStates, [a, b]);
  assert.equal(index.hideWhenEmpty, false);
});

test('Smart Commit on an empty index stages only tracked edits in tracked mode', () => fixture(async ({ root, git, write }) => {
  await write('first.txt', 'tracked edit\n');
  await write('untracked.txt', 'excluded\n');
  const result = await stageForEmptyGroups(root, await snapshot(root), true);
  assert.deepEqual(result.entries.map(entry => entry.paths), [['first.txt']]);
  assert.equal(git('status', '--porcelain'), 'M  first.txt\n?? untracked.txt');
}));

test('Smart Commit in all mode stages literal candidate names, including untracked files', () => fixture(async ({ root, write }) => {
  await write('first.txt', 'tracked edit\n');
  await write('[literal].txt', 'included\n');
  const result = await stageForEmptyGroups(root, await snapshot(root), false);
  assert.deepEqual(result.entries.flatMap(entry => entry.paths).sort(), ['[literal].txt', 'first.txt']);
}));

test('Smart Commit is a no-op with no eligible changes and refuses a stale or populated index', () => fixture(async ({ root, git, write }) => {
  const empty = await snapshot(root);
  assert.equal(await stageForEmptyGroups(root, empty, false), null);
  await write('untracked.txt', 'exclude in tracked mode\n');
  assert.equal(await stageForEmptyGroups(root, empty, true), null);
  await write('first.txt', 'external staged edit\n');
  git('add', 'first.txt');
  await assert.rejects(stageForEmptyGroups(root, empty, false), /staged changes changed/);
  await assert.rejects(stageForEmptyGroups(root, await snapshot(root), false), /staged changes changed/);
  assert.equal(git('status', '--porcelain'), 'M  first.txt\n?? untracked.txt');
}));

test('Smart Commit leaves an externally locked index and working changes untouched', () => fixture(async ({ root, git, write }) => {
  const expected = await snapshot(root);
  await write('first.txt', 'fixture change\n');
  const lock = path.join(root, '.git', 'index.lock');
  await fs.writeFile(lock, 'owned by another Git operation');
  await assert.rejects(stageForEmptyGroups(root, expected, false), /Git is busy/);
  assert.equal(await fs.readFile(lock, 'utf8'), 'owned by another Git operation');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(git('diff', '--name-only'), 'first.txt');
}));

test('F10 group provider scopes Smart Commit, keeps existing stage precedence, and aborts an index race', async t => {
  const { registerStagingGroups } = require('../../../extension/commits/staging-groups');
  for (const [mode, expected] of [
    ['all-default', ['first.txt', 'untracked.txt']], ['tracked', ['first.txt']],
    ['disabled', []], ['populated', ['second.txt']], ['raced', []],
  ]) {
    await t.test(mode, () => fixture(async ({ root, git, write }) => {
      await write('first.txt', 'unstaged candidate\n');
      await write('untracked.txt', 'untracked candidate\n');
      if (mode === 'populated') {
        await write('second.txt', 'previously staged\n');
        git('add', 'second.txt');
      }
      const rootUri = { fsPath: root, scheme: 'file', toString: () => 'file://' + root };
      const disposable = () => ({ dispose() {} });
      let refreshes = 0;
      const repo = {
        rootUri, inputBox: { value: 'Keep this draft' },
        state: { onDidChange: disposable, indexChanges: [] },
        async status() {
          if (++refreshes === 2 && mode === 'raced') {
            await write('old.txt', 'external change during handoff\n');
            git('add', 'old.txt');
          }
        }
      };
      const calls = [], warnings = [], information = [], commands = new Map();
      const vscode = {
        extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => ({
          repositories: [repo], onDidOpenRepository: disposable, onDidCloseRepository: disposable
        }) }) }) },
        workspace: {
          getConfiguration: () => ({ get(key, fallback) {
            if (key === 'stagingGroups') return true;
            if (key === 'enableSmartCommit') return mode !== 'disabled';
            if (key === 'smartCommitChanges' && mode === 'tracked') return 'tracked';
            return fallback;
          } }),
          registerTextDocumentContentProvider: disposable, onDidChangeConfiguration: disposable,
        },
        Uri: { joinPath: (_root, ...segments) => ({ toString: () => segments.join('/') }) },
        window: {
          showErrorMessage: message => warnings.push(message),
          showInformationMessage: message => information.push(message)
        },
        commands: {
          registerCommand(name, run) { commands.set(name, run); return disposable(); },
          async executeCommand(name, uri, options) {
            assert.equal(name, 'sweetiebot.queueCommit');
            assert.equal(uri, rootUri);
            assert.equal(options.followPushCheckbox, true);
            assert.equal(options.groupSelection.parent, git('rev-parse', 'HEAD'));
            assert.equal(options.groupSelection.fullTree, git('write-tree'));
            calls.push(options.groupSelection.paths);
            return { cancelled: true };
          }
        }
      };
      const ctx = { subscriptions: [], workspaceState: { get: (_key, fallback) => fallback, update: async () => {} } };
      await registerStagingGroups(vscode, ctx, { standaloneEnabled: () => true });
      await commands.get('sweetiebot.commitFirstStagingGroup')(rootUri);
      assert.deepEqual(calls, expected.length ? [expected] : []);
      assert.equal(repo.inputBox.value, 'Keep this draft');
      assert.equal(information.length, Number(mode === 'disabled'));
      assert.equal(warnings.length, Number(mode === 'raced'));
      if (mode === 'raced') {
        assert.match(warnings[0], /nothing was queued/i);
        assert.deepEqual(git('diff', '--cached', '--name-only').split('\n'), ['first.txt', 'old.txt', 'untracked.txt']);
      } else {
        assert.deepEqual(git('diff', '--cached', '--name-only').split('\n').filter(Boolean), expected);
      }
      assert.equal(await fs.access(path.join(root, '.git', 'index.lock')).then(() => true, () => false), false);
      for (const subscription of ctx.subscriptions) subscription.dispose();
    }));
  }
});
