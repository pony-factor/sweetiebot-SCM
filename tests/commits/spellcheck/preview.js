'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

async function run() {
  let nextSubject = '🐜 Fix commit title';
  let expectedInput = '';
  let expectedArgs = ['/extension/ai-commit.py', '--manual-spellcheck-subject'];
  let choice = 'Apply correction';
  let spawnCount = 0;
  const children = [];
  const commands = new Map();
  const notices = [];

  const spawn = (executable, args, options) => {
    spawnCount++;
    assert.equal(executable, '/resolved/python3');
    assert.deepEqual(Array.from(args), expectedArgs);
    assert.equal(options.cwd, '/repo');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = child.stderr.setEncoding = () => {};
    child.kill = () => { child.killed = true; };
    child.stdin = new EventEmitter();
    child.stdin.end = value => {
      assert.equal(value, expectedInput);
      child.stdout.emit('data', JSON.stringify({ subject: nextSubject }));
      child.emit('close', 0);
    };
    children.push(child);
    return child;
  };

  const sandbox = vm.createContext({
    module: { exports: {} },
    process,
    setTimeout: () => 1,
    clearTimeout: () => {},
    require(name) {
      if (name === 'child_process') return { spawn };
      if (name === '../../ui/python-runtime') {
        return {
          resolvePythonExecutable: () => '/resolved/python3',
          pythonLaunchError: error => error
        };
      }
      throw new Error('Unexpected require: ' + name);
    }
  });
  vm.runInContext(
    fs.readFileSync(require.resolve('../../../extension/commits/spellcheck/preview.js'), 'utf8'),
    sandbox
  );

  const vscode = {
    Uri: {
      from: uri => uri,
      joinPath: (_, file) => ({ fsPath: '/extension/' + file })
    },
    commands: {
      registerCommand(id, callback) {
        commands.set(id, callback);
        return {};
      }
    },
    window: {
      async showInformationMessage(...args) {
        notices.push(args);
        return args.includes('Apply correction') ? choice : undefined;
      }
    }
  };
  sandbox.module.exports.registerSpellcheckPreviewCommand(vscode, {
    extensionUri: {},
    extensionPath: '/extension',
    subscriptions: []
  });
  const preview = commands.get('sweetiebot.previewCommitSpellcheck');
  const uri = { scheme: 'file', fsPath: '/repo' };

  const original = '🐜 Fxi commit titel\n\nBody stays exact.';
  expectedInput = '🐜 Fxi commit titel';
  choice = 'Apply correction';
  assert.equal(
    await preview(uri, original),
    '🐜 Fix commit title\n\nBody stays exact.'
  );
  assert.match(notices.at(-1)[1].detail, /Original:/);
  assert.match(notices.at(-1)[1].detail, /Suggested:/);

  choice = 'Keep original';
  assert.equal(await preview(uri, original), original);

  nextSubject = expectedInput;
  assert.equal(await preview(uri, original), original);
  assert.match(notices.at(-1)[0], /no spelling changes/i);

  const beforeCodex = spawnCount;
  const codex = '🐜 Fxi commit titel\n\nCo-authored-by: Codex <noreply@openai.com>';
  assert.equal(await preview(uri, codex), codex);
  assert.equal(spawnCount, beforeCodex);
  assert.match(notices.at(-1)[0], /Codex-attributed/);

  const codexWeb = '🐜 Fxi commit titel\n\nCo-authored-by: Codex Web <noreply@openai.com>';
  assert.equal(await preview(uri, codexWeb), codexWeb);
  assert.equal(spawnCount, beforeCodex);
  assert.match(notices.at(-1)[0], /Codex-attributed/);

  assert.equal(sandbox.module.exports.hasCodexCoauthor(codex), true);
  assert.equal(sandbox.module.exports.hasCodexCoauthor(codexWeb), true);
  assert.equal(
    sandbox.module.exports.hasCodexCoauthor('🐜 Fxi commit titel\n\nCo-authored-by: Person <person@example.com>'),
    false
  );

  // Automatic draft checks produce a correction without interrupting the user.
  expectedArgs = ['/extension/ai-commit.py', '--spellcheck-subject'];
  nextSubject = '🐜 Fix commit title';
  notices.length = 0;
  assert.equal(
    await preview(uri, original, { automatic: true }),
    '🐜 Fix commit title\n\nBody stays exact.'
  );
  assert.equal(notices.length, 0);
  nextSubject = expectedInput;
  assert.equal(await preview(uri, original, { automatic: true }), original);
  assert.equal(notices.length, 0);
  nextSubject = '🐜 Fix commit title';
  assert.equal(await preview(uri, codexWeb, { automatic: true }), codexWeb);
  assert.equal(notices.length, 0);

  // The independent emoji toggle works when spellcheck is disabled, without
  // requiring an additional model call or opening a confirmation dialog.
  const emojiOnly = 'Fix a regression\n\nKeep this body exactly.';
  expectedInput = 'Fix a regression';
  expectedArgs = ['/extension/ai-commit.py', '--professional-emoji'];
  nextSubject = '🐛 Fix a regression';
  assert.equal(
    await preview(uri, emojiOnly, { automatic: true, spellcheck: false, professionalEmoji: true }),
    '🐛 Fix a regression\n\nKeep this body exactly.'
  );
  assert.equal(notices.length, 0);

  // When both toggles are on, they share the same Python process / Ollama pass.
  expectedInput = 'Fxi a regression';
  expectedArgs = ['/extension/ai-commit.py', '--spellcheck-subject', '--professional-emoji'];
  nextSubject = '🐛 Fix a regression';
  assert.equal(
    await preview(uri, 'Fxi a regression', { automatic: true, professionalEmoji: true }),
    '🐛 Fix a regression'
  );
  const beforeExcluded = spawnCount;
  assert.equal(
    await preview(uri, 'Fxi a regression\n\nCo-authored-by: Codex Web <noreply@openai.com>',
      { automatic: true, professionalEmoji: true }),
    'Fxi a regression\n\nCo-authored-by: Codex Web <noreply@openai.com>'
  );
  assert.equal(spawnCount, beforeExcluded);
  assert.equal(notices.length, 0);

  // Review mode prompts instead of applying while idle.
  expectedInput = 'Fxi a regression';
  expectedArgs = ['/extension/ai-commit.py', '--spellcheck-subject'];
  nextSubject = 'Fix a regression';
  choice = 'Keep original';
  const originalReview = 'Fxi a regression\n\nBody unchanged';
  const reviewOptions = { automatic: true, review: true };
  const noticeCount = notices.length;
  assert.equal(await preview(uri, originalReview, reviewOptions), originalReview);
  assert.equal(notices.length, noticeCount + 1);
  assert.match(notices.at(-1)[1].detail, /Original:/);
  choice = 'Apply correction';
  assert.equal(
    await preview(uri, originalReview, reviewOptions), 'Fix a regression\n\nBody unchanged'
  );
  expectedInput = '🐞 Fix a regression';
  nextSubject = expectedInput;
  assert.equal(await preview(uri, '🐞 Fix a regression', { automatic: true, review: true }),
    '🐞 Fix a regression');
  console.log('Commit spellcheck preview checks passed.');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
