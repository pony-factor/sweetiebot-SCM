'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  finishSpellcheckPreview, saveSpellcheckEdit, undoSpellcheckChange, closeSpellcheckPopup, takeSpellcheckPopup, parseNotice, coauthor, spellcheckMessage, takeNotice, showNotice, registerPostCommitSpellcheckNotice
} = require('../../../extension/commits/spellcheck/post-commit-notice');
const { renderSpellcheckDiff, parseUnifiedDiff, highlightChange, spellcheckChangeSpans } = require('../../../extension/commits/spellcheck/diff');

const head = 'a'.repeat(40);
const notice = JSON.stringify({ version: 1, head, paths: ['notes/report.md'] });

test('reads only valid, repo-relative Markdown notice data', () => {
  assert.deepEqual(parseNotice(notice), { head, paths: ['notes/report.md'] });
  assert.deepEqual(parseNotice(JSON.stringify({version: 1, head, paths: ['a.md'], model: 'qwen:3b'})),
    {head, paths: ['a.md'], model: 'qwen:3b'});
  assert.equal(parseNotice(JSON.stringify({version: 1, head, paths: ['a.md'], model: 'bad\ntrailer'})), null);
  assert.deepEqual(parseNotice(JSON.stringify({version: 1, head, paths: ['a.md'], requestedAtMs: 12345})),
    {head, paths: ['a.md'], requestedAtMs: 12345});
  for (const requestedAtMs of [0, -1, '12345', 1.5, Infinity]) {
    assert.equal(parseNotice(JSON.stringify({version: 1, head, paths: ['a.md'], requestedAtMs})), null);
  }
  assert.equal(parseNotice('not json'), null);
  assert.equal(parseNotice(JSON.stringify({ version: 1, head, paths: ['../../outside.md'] })), null);
  assert.equal(parseNotice(JSON.stringify({ version: 1, head, paths: ['secret.txt'] })), null);
  assert.equal(parseNotice(JSON.stringify({ version: 1, head: 'invalid', paths: ['a.md'] })), null);
});

test('uses only a configured GitHub noreply bot identity for co-authorship', () => {
  const email = '123456+ollama-bot@users.noreply.github.com';
  assert.equal(coauthor(email), 'Co-authored-by: Spellchecker <' + email + '>');
  assert.equal(coauthor(''), '');
  assert.equal(coauthor('ollama@example.com'), '');
  assert.equal(coauthor(email, 'Injected\nTrailer'), '');
  assert.match(spellcheckMessage(['a.md', 'b.mdx'], email), /^🤖 Spellcheck Changes/);
  assert.match(spellcheckMessage(['a.md'], email), /\n\nCo-authored-by: Spellchecker <123456\+ollama-bot@users\.noreply\.github\.com>$/);
  assert.equal(spellcheckMessage(['a.md'], undefined, 'qwen:3b'),
    '🤖 Spellcheck Changes\n\nCo-authored-by: Spellchecker (Ollama qwen:3b) <326443430+codex-pony[bot]@users.noreply.github.com>');
});

function fixture({ currentHead = head, changed = true, draft = '', noticeContent = notice, mtimeMs = 0 } = {}) {
  const files = new Map([['/repo/.git/sweetiebot-spellcheck-ready.json', noticeContent]]);
  const movements = [];
  const io = {
    async rename(source, destination) {
      if (!files.has(source)) { const error = new Error('missing'); error.code = 'ENOENT'; throw error; }
      files.set(destination, files.get(source));
      files.delete(source);
      movements.push(destination);
    },
    async lstat(file) { return { isFile: () => true, size: files.get(file).length, mtimeMs }; },
    async readFile(file) { return files.get(file); },
    async unlink(file) { files.delete(file); }
  };
  const repo = {
    rootUri: { fsPath: '/repo' },
    inputBox: { value: draft },
    state: { workingTreeChanges: changed ? [{uri: {fsPath: '/repo/notes/report.md'}}] : [], indexChanges: [] },
    async status() {},
  };
  const git = async (_cwd, args) => {
    if (args.includes('--absolute-git-dir')) return '/repo/.git';
    if (args.includes('HEAD')) return currentHead;
    if (args.some(arg => arg.endsWith('spellcheck-coauthor-email'))) return '123456+ollama-bot@users.noreply.github.com';
    throw new Error('no git value');
  };
  return { repo, io, git, files, movements };
}

test('claims one-time notice only when matching commit and unstaged edits exist', async () => {
  const fixtureA = fixture();
  const claimed = await takeNotice(fixtureA.repo, { fs: fixtureA.io, git: fixtureA.git });
  assert.deepEqual(claimed, { head, paths: ['notes/report.md'], root: '/repo' });
  assert.equal(fixtureA.files.size, 0);
  assert.equal(await takeNotice(fixtureA.repo, { fs: fixtureA.io, git: fixtureA.git }), null);
  const stale = fixture({ currentHead: 'b'.repeat(40) });
  assert.equal(await takeNotice(stale.repo, { fs: stale.io, git: stale.git }), null);
  const reverted = fixture({ changed: false });
  assert.equal(await takeNotice(reverted.repo, { fs: reverted.io, git: reverted.git }), null);
});

test('never reopens a prior-session spellcheck notice, including late background results', async () => {
  const old = fixture({mtimeMs: 1000});
  assert.equal(await takeNotice(old.repo, {fs: old.io, git: old.git, sessionStartedAt: 2000}), null);
  assert.equal(old.files.size, 0, 'stale notices are consumed without deleting Markdown edits');

  // The worker was started during the old session but only finished writing
  // its notice after the new VS Code window launched.
  const late = fixture({mtimeMs: 3000,
    noticeContent: JSON.stringify({version: 1, head, paths: ['notes/report.md'], requestedAtMs: 1000})});
  assert.equal(await takeNotice(late.repo, {fs: late.io, git: late.git, sessionStartedAt: 2000}), null);
  assert.equal(late.files.size, 0);

  const current = fixture({mtimeMs: 3000,
    noticeContent: JSON.stringify({version: 1, head, paths: ['notes/report.md'], requestedAtMs: 2500})});
  assert.deepEqual(await takeNotice(current.repo, {fs: current.io, git: current.git, sessionStartedAt: 2000}),
    {head, paths: ['notes/report.md'], requestedAtMs: 2500, root: '/repo'});

  const legacyCurrent = fixture({mtimeMs: 2500});
  assert.deepEqual(await takeNotice(legacyCurrent.repo,
    {fs: legacyCurrent.io, git: legacyCurrent.git, sessionStartedAt: 2000}),
    {head, paths: ['notes/report.md'], root: '/repo'});
});

test('reload discards an open spellcheck popup and late results from the previous VS Code session', async () => {
  const requestedAt = timestamp => JSON.stringify({
    version: 1, head, paths: ['notes/report.md'], requestedAtMs: timestamp
  });
  const f = fixture({noticeContent: requestedAt(1100), mtimeMs: 2500});
  const noticePath = '/repo/.git/sweetiebot-spellcheck-ready.json';
  const commands = new Map();
  let rescan;
  let diffReads = 0;
  let activeContext;
  let visiblePopup;
  const vscode = {
    commands: {
      registerCommand(name, callback) {
        commands.set(name, callback);
        return {dispose() { commands.delete(name); }};
      }
    },
    extensions: {
      getExtension(id) {
        assert.equal(id, 'vscode.git');
        return {activate: async () => ({getAPI() {
          return {
            repositories: [f.repo],
            onDidOpenRepository(callback) {
              rescan = callback;
              return {dispose() { if (rescan === callback) rescan = undefined; }};
            }
          };
        }})};
      }
    }
  };
  const flush = async () => {
    // The real scanner processes the notice asynchronously after Git activates.
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  };
  async function activate(startedAt) {
    const context = {subscriptions: []};
    const realNow = Date.now;
    Date.now = () => startedAt;
    try {
      await registerPostCommitSpellcheckNotice(vscode, context, {
        fs: f.io, git: f.git, diff: async () => { diffReads++; return patch; }
      });
    } finally {
      Date.now = realNow;
    }
    activeContext = context;
    await flush();
  }
  function openPopup() {
    visiblePopup = commands.get('sweetiebot.takeSpellcheckPopup')();
    return visiblePopup;
  }
  function reloadWindow() {
    // A VS Code reload disposes registered commands, pending popup sessions,
    // and repository pollers before a fresh extension host is activated.
    for (const subscription of [...activeContext.subscriptions].reverse()) subscription.dispose();
    visiblePopup = undefined;
    activeContext = undefined;
  }

  try {
    await activate(1000);
    const first = openPopup();
    assert.equal(first?.title, 'Spellcheck Changes', 'A current-session spellcheck opens a real review payload');
    assert.match(first.html, /notes\/report\.md/);
    assert.equal(diffReads, 1);
    assert.equal(f.files.size, 0, 'The notice is claimed on first presentation');

    reloadWindow();
    assert.equal(visiblePopup, undefined, 'Reload closes the visible modal');
    assert.equal(takeSpellcheckPopup(), undefined, 'The old extension cannot replay a queued modal');
    await assert.rejects(
      finishSpellcheckPreview(vscode, first.sessionId, 'revert', ''),
      /no longer available/,
      'Disposed reviews cannot accept or revert edits after reload'
    );

    // The worker began in the first session, but writes its notice only
    // after the second VS Code activation. Its file timestamp looks new.
    f.files.set(noticePath, requestedAt(1100));
    await activate(2000);
    assert.equal(openPopup(), undefined, 'Old worker results cannot reopen Spellcheck Changes');
    assert.equal(diffReads, 1, 'Stale results never even reach diff rendering');
    assert.equal(f.files.size, 0, 'The stale notice is consumed, not replayed');
    assert.equal(f.repo.state.workingTreeChanges.length, 1, "The user's unstaged correction survives reload");

    // A genuinely new spellcheck in the reloaded session still works.
    f.files.set(noticePath, requestedAt(2100));
    assert.equal(typeof rescan, 'function');
    rescan();
    await flush();
    assert.equal(openPopup()?.title, 'Spellcheck Changes');
    assert.equal(diffReads, 2, 'A new-session notice still opens its own review');
  } finally {
    if (activeContext) reloadWindow();
  }
});

test('refuses to read a symlinked or oversized metadata notice', async () => {
  for (const metadata of [
    {isFile: () => false, size: 100},
    {isFile: () => true, size: 20000},
  ]) {
    const f = fixture();
    f.io.lstat = async () => metadata;
    f.io.readFile = () => { throw new Error('Should not read unsafe notice content'); };
    assert.equal(await takeNotice(f.repo, { fs: f.io, git: f.git }), null);
    assert.equal(f.files.size, 0);
  }
});

const patch = [
  'diff --git a/notes/report.md b/notes/report.md',
  'index 123..456 100644',
  '--- a/notes/report.md',
  '+++ b/notes/report.md',
  '@@ -1,3 +1,3 @@',
  ' unchanged context',
  '-This is teh <script>alert(1)</script> line.',
  '+This is the <script>alert(1)</script> line.',
  ' after context',
  'diff --git a/notes/second.mdx b/notes/second.mdx',
  '--- a/notes/second.mdx',
  '+++ b/notes/second.mdx',
  '@@ -9 +9 @@',
  '-Anotehr errror',
  '+Another error',
  ''
].join('\n');

test('renders every file and changed line as an escaped, theme-based inline diff', () => {
  const files = parseUnifiedDiff(patch);
  assert.deepEqual(files.map(file => file.name), ['notes/report.md', 'notes/second.mdx']);
  assert.deepEqual(files[0].rows.filter(row => row.kind === 'add').map(row => row.newNumber), [2]);
  const html = renderSpellcheckDiff(patch);
  assert.match(html, /--vscode-diffEditor-insertedTextBackground/);
  assert.match(html, /--vscode-diffEditor-removedTextBackground/);
  assert.match(html, /notes\/report\.md/);
  assert.match(html, /notes\/second\.mdx/);
  assert.match(html, /changed-token/);
  const visibleText = html.replace(/<\/?span[^>]*>/g, '');
  assert.match(visibleText, /Anotehr errror/);
  assert.match(visibleText, /Another error/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /Keep edits|Discard.*button|Markdown files have/);
  assert.match(html, /<h1>Spellcheck Changes<\/h1>/);
  assert.doesNotMatch(html, /All proposed edits/);
});

test('spellcheck review queues a popup without opening an editor or modifying a draft', async () => {
  const f = fixture({ draft: 'Do not modify this draft' });
  const invocations = [];
  await showNotice({}, f.repo, { paths: ['notes/report.md', 'notes/second.mdx'], root: '/repo' }, async (root, argv) => {
    invocations.push({ root, argv });
    return patch;
  });
  assert.equal(f.repo.inputBox.value, 'Do not modify this draft');
  const popup = takeSpellcheckPopup();
  assert.equal(popup.title, 'Spellcheck Changes');
  assert.match(popup.html.replace(/<\/?span[^>]*>/g, ''), /Another error/);
  assert.equal(takeSpellcheckPopup(), undefined);
  assert.deepEqual(invocations[0], {
    root: '/repo',
    argv: ['diff', '--no-ext-diff', '--no-color', '--unified=3', '--', 'notes/report.md', 'notes/second.mdx']
  });
});

test('multiple spelling changes preserve unchanged characters between and within words', () => {
  const [before, after] = highlightChange('A speling error and an errror.', 'A spelling error and an error.');
  assert.equal(before, 'A speling error and an e<span class="changed-token">r</span>rror.');
  assert.equal(after, 'A spel<span class="changed-token">l</span>ing error and an error.');
  assert.deepEqual(highlightChange('😀 <bad>', '😀 <bed>'), [
    '😀 &lt;b<span class="changed-token">a</span>d&gt;',
    '😀 &lt;b<span class="changed-token">e</span>d&gt;'
  ]);
  const html = renderSpellcheckDiff(patch);
  assert.match(html, /minmax\(0,1fr\)/);
  assert.match(html, /white-space:pre-wrap;overflow-wrap:anywhere/);
  assert.doesNotMatch(html, /width:max-content|minmax\(max-content/);
});


test('spellcheck change spans isolate separate typos in a shared line', () => {
  const before = 'A speling error and an errror.';
  const after = 'A spelling error and an error.';
  const spans = spellcheckChangeSpans(before, after);
  assert.deepEqual(spans.map(({before, after}) => [before, after]),
    [['speling', 'spelling'], ['errror', 'error']]);
  for (const span of spans) {
    assert.equal(after.slice(span.start, span.end), span.after);
  }
  assert.equal(spellcheckChangeSpans('unchanged', 'unchanged').length, 0);
  assert.deepEqual(spellcheckChangeSpans('same-name', 'same–name')
    .map(({before, after}) => [before, after]), [['-', '–']]);
});

test('adjacent changed words share one highlight and one Undo, with unchanged words as boundaries', () => {
  const before = 'The speling errror has anothr issue.';
  const after = 'The spelling error has another issue.';
  const spans = spellcheckChangeSpans(before, after);
  assert.deepEqual(spans.map(({before, after}) => [before, after]), [
    ['speling errror', 'spelling error'],
    ['anothr', 'another']
  ]);
  assert.equal(after.slice(spans[0].start, spans[0].end), 'spelling error');
  assert.deepEqual(spellcheckChangeSpans('bad wrds here', 'good words here')
    .map(({before, after}) => [before, after]), [['bad wrds', 'good words']]);
});

test('individual Undo restores only the selected correction and invalidates stale buttons', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spellcheck-undo-'));
  const target = path.join(root, 'note.md');
  const baseline = 'A speling error and an errror.';
  let content = 'unchanged\nA spelling error and an error.\nending\n';
  const line = () => content.split('\n')[1];
  const readDiff = async () => line() === baseline ? '' : [
    'diff --git a/note.md b/note.md',
    '--- a/note.md',
    '+++ b/note.md',
    '@@ -1,3 +1,3 @@',
    ' unchanged',
    '-' + baseline,
    '+' + line(),
    ' ending',
    ''
  ].join('\n');
  const document = {
    uri: {fsPath: target}, isDirty: false, eol: 1,
    get lineCount() { return content.split('\n').length; },
    lineAt(number) { return {text: content.split('\n')[number], range: {line: number}}; },
    async save() { await fs.writeFile(target, content); return true; }
  };
  const vscode = {
    EndOfLine: {CRLF: 2},
    Uri: {file: fsPath => ({fsPath})},
    WorkspaceEdit: class {replace(uri, range, text) { this.change = {uri, range, text}; }},
    workspace: {
      async openTextDocument() { return document; },
      async applyEdit(edit) {
        const lines = content.split('\n');
        lines[edit.change.range.line] = edit.change.text;
        content = lines.join('\n');
        return true;
      }
    }
  };
  const repository = {inputBox: {value: ''}};
  let preview;
  try {
    await fs.writeFile(target, content);
    await showNotice(vscode, repository, {root, paths: ['note.md']}, readDiff);
    preview = takeSpellcheckPopup();
    const add = preview.files[0].rows.find(row => row.kind === 'add');
    assert.equal(add.changes.length, 2);
    assert.equal(add.originalText, baseline, 'whole-line revert retains both original typos');
    const firstId = add.changes[0].changeId;
    document.isDirty = true;
    await assert.rejects(undoSpellcheckChange(vscode, preview.sessionId, firstId), /existing editor changes/);
    document.isDirty = false;
    const afterFirst = await undoSpellcheckChange(vscode, preview.sessionId, firstId);
    assert.equal(line(), 'A speling error and an error.');
    assert.equal(afterFirst.files[0].rows.find(row => row.kind === 'add').changes.length, 1);
    assert.equal(afterFirst.files[0].rows.find(row => row.kind === 'add').originalText, baseline);
    await assert.rejects(undoSpellcheckChange(vscode, preview.sessionId, firstId), /no longer available/);
    const lastId = afterFirst.files[0].rows.find(row => row.kind === 'add').changes[0].changeId;
    const afterLast = await undoSpellcheckChange(vscode, preview.sessionId, lastId);
    assert.equal(line(), baseline);
    assert.deepEqual(afterLast.files, []);
    assert.equal(await fs.readFile(target, 'utf8'), 'unchanged\n' + baseline + '\nending\n');
    await closeSpellcheckPopup(preview.sessionId, 'An optional description');
    assert.equal(repository.inputBox.value, '');
  } finally {
    if (preview) closeSpellcheckPopup(preview.sessionId);
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('reverted spellcheck edits do not open an empty review window', async () => {
  const f = fixture();
  await showNotice({
    window: { createWebviewPanel() { throw new Error('unexpected panel'); } }
  }, f.repo, { paths: ['notes/report.md'], root: '/repo' }, async () => '');
  assert.equal(f.repo.inputBox.value, '');
});

test('descriptive titles appear in the proposed commit message without changing the SCM draft', async () => {
  const title = 'Spellcheck Instinet trading and citations';
  const data = {version: 1, head, paths: ['notes/report.md'], model: 'qwen:3b', title};
  assert.equal(parseNotice(JSON.stringify(data)).title, title);
  assert.equal(parseNotice(JSON.stringify({...data, title: 'Spellcheck too short'})), null);
  assert.equal(parseNotice(JSON.stringify({...data, title: title + '\nInjected'})), null);
  const f = fixture();
  const vscode = {};
  await showNotice(vscode, f.repo, {...data, root: '/repo'}, async () => patch, f.git);
  const popup = takeSpellcheckPopup();
  assert.equal(popup.title, 'Spellcheck Changes');
  assert.match(popup.html, /<h1>Spellcheck Changes<\/h1>/);
  assert.equal(f.repo.inputBox.value, '');
  assert.equal(popup.message, '');
  assert.equal(popup.trailer, undefined); // Metadata stays private to the review session.
  f.repo.inputBox.value = '';
  await showNotice(vscode, f.repo, {...data, root: '/repo'}, async () => patch, async () => {
    f.repo.inputBox.value = 'Draft entered while reading config';
    return '';
  });
  assert.equal(f.repo.inputBox.value, 'Draft entered while reading config');
  takeSpellcheckPopup();
});


test('dismissing spellcheck review prefills an empty SCM draft with the remaining corrections’ coauthor', async () => {
  const f = fixture();
  const data = {head, root: '/repo', paths: ['notes/report.md'], model: 'qwen:3b'};
  const trailer = 'Co-authored-by: Spellchecker (Ollama qwen:3b) <123456+ollama-bot@users.noreply.github.com>';
  let remaining = patch;
  const show = async () => {
    await showNotice({}, f.repo, data, async () => remaining, f.git);
    return takeSpellcheckPopup();
  };
  const preview = await show();
  assert.equal(f.repo.inputBox.value, '');
  await closeSpellcheckPopup(preview.sessionId, preview.message);
  assert.equal(f.repo.inputBox.value, '🤖 Spellcheck Changes\n\n' + trailer);

  f.repo.inputBox.value = '';
  const editedMessage = '🖊️ Fix typos in citations\n\nPreserve this edited body.';
  const edited = await show();
  await closeSpellcheckPopup(edited.sessionId, editedMessage);
  assert.equal(f.repo.inputBox.value, editedMessage + '\n\n' + trailer);

  f.repo.inputBox.value = 'My unrelated commit message';
  await closeSpellcheckPopup((await show()).sessionId, '');
  assert.equal(f.repo.inputBox.value, 'My unrelated commit message');

  f.repo.inputBox.value = '';
  await closeSpellcheckPopup((await show()).sessionId);
  assert.equal(f.repo.inputBox.value, '');

  const reverted = await show();
  remaining = '';
  await closeSpellcheckPopup(reverted.sessionId, editedMessage);
  assert.equal(f.repo.inputBox.value, '');
});

test('in-place edits save only the intended unstaged line and reject stale or unsaved content', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spellcheck-edit-'));
  const target = path.join(root, 'a.md');
  let content = 'unchanged\r\nspelling\r\nend\r\n';
  const diff = 'diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1,3 +1,3 @@\n unchanged\n-speling\n+spelling\n end\n';
  let saves = 0;
  const document = {
    uri: {fsPath: target}, isDirty: false, eol: 2,
    get lineCount() { return content.split('\r\n').length; },
    lineAt(line) { return {text: content.split('\r\n')[line], range: {line}}; },
    async save() { saves++; await fs.writeFile(target, content); return true; }
  };
  const vscode = {EndOfLine: {CRLF: 2}, Uri: {file: fsPath => ({fsPath})},
    WorkspaceEdit: class {replace(uri, range, text) { this.change = {uri, range, text}; }},
    workspace: {
      async openTextDocument(uri) { assert.equal(uri.fsPath, target); return document; },
      async applyEdit(edit) {
        const lines = content.split('\r\n');
        lines[edit.change.range.line] = edit.change.text;
        content = lines.join('\r\n');
        return true;
      }
    }
  };
  let preview;
  try {
    await fs.writeFile(target, content);
    await showNotice(vscode, {inputBox: {value: 'Existing draft'}}, {root, paths: ['a.md']}, async () => diff);
    preview = takeSpellcheckPopup();
    const row = preview.files[0].rows.find(row => row.kind === 'add');
    assert(row.editId);
    assert.equal(preview.files[0].rows.find(row => row.kind === 'remove').editId, undefined);
    document.isDirty = true;
    await assert.rejects(saveSpellcheckEdit(vscode, preview.sessionId, row.editId, 'new'), /existing editor changes/);
    document.isDirty = false;
    content = content.replace('spelling', 'external change');
    await assert.rejects(saveSpellcheckEdit(vscode, preview.sessionId, row.editId, 'new'), /line changed/);
    content = content.replace('external change', 'spelling');
    const updated = await saveSpellcheckEdit(vscode, preview.sessionId, row.editId, 'edited\nsecond line');
    assert.equal(await fs.readFile(target, 'utf8'), 'unchanged\r\nedited\r\nsecond line\r\nend\r\n');
    assert.equal(saves, 1);
    assert.equal(updated.sessionId, preview.sessionId);
    await assert.rejects(saveSpellcheckEdit(vscode, preview.sessionId, row.editId, 'stale'), /no longer available/);
    closeSpellcheckPopup(preview.sessionId);
    await assert.rejects(saveSpellcheckEdit(vscode, preview.sessionId, updated.files[0].rows.find(row => row.kind === 'add').editId, 'closed'), /no longer available/);
  } finally {
    if (preview) closeSpellcheckPopup(preview.sessionId);
    await fs.rm(root, {recursive: true, force: true});
  }
});


test('Accept stages reviewed files before normal title generation and appends coauthor after the title', async () => {
  for (const action of ['accept', 'revert']) {
    const f = fixture({draft: 'Keep my unrelated draft'});
    let refreshed = 0;
    f.repo.status = async () => { refreshed++; };
    const readDiff = async (_root, args) => args.includes('--cached') ? '' : patch;
    await showNotice({}, f.repo, {head, root: '/repo', paths: ['notes/report.md'], title: 'Spellcheck trading citations and notes'}, readDiff, f.git);
    const preview = takeSpellcheckPopup();
    assert.equal(preview.message, '');
    const message = '🖊️ Correct the revised spelling\n\nExact edited body.\n';
    const mutations = [];
    const vscode = {Uri: {file: fsPath => ({fsPath})}, workspace: {textDocuments: []}};
    const generate = async (root, paths) => {
      mutations.push({generatedFrom: root, paths});
      return {title: '🖊️ Correct trading citations', description: 'Fix spelling without changing figures.'};
    };
    assert.deepEqual(await finishSpellcheckPreview(vscode, preview.sessionId, action, message, async (root, args) => {
      mutations.push({root, args});
    }, async () => {}, generate), {action});
    assert.deepEqual(mutations, action === 'accept'
      ? [
          {root: '/repo', args: ['--literal-pathspecs', 'add', '--', 'notes/report.md']},
          {generatedFrom: '/repo', paths: ['notes/report.md']},
          {root: '/repo', args: ['--literal-pathspecs', 'commit', '--only', '--cleanup=verbatim',
            '--message', '🖊️ Correct trading citations',
            '--message', 'Fix spelling without changing figures.\n\n' + message.trim(),
            '--message', 'Co-authored-by: Spellchecker <123456+ollama-bot@users.noreply.github.com>',
            '--', 'notes/report.md']},
        ]
      : [{root: '/repo', args: ['--literal-pathspecs', 'restore', '--worktree', '--', 'notes/report.md']}]);
    assert.equal(f.repo.inputBox.value, 'Keep my unrelated draft');
    assert.equal(refreshed, 1);
    await assert.rejects(finishSpellcheckPreview(vscode, preview.sessionId, action, message), /no longer available/);
  }
});

test('Accept and Revert reject changed previews, dirty editors, and staged changes without mutating Git', async () => {
  for (const problem of ['external', 'head', 'dirty', 'staged', 'invalid description']) {
    const f = fixture();
    let active = false;
    const readDiff = async (_root, args) => args.includes('--cached')
      ? (problem === 'staged' ? 'staged patch' : '')
      : (active && problem === 'external' ? 'changed patch' : patch);
    const readGit = async (root, args) => active && problem === 'head' && args.includes('HEAD') ? 'b'.repeat(40) : f.git(root, args);
    await showNotice({}, f.repo, {head, root: '/repo', paths: ['notes/report.md']}, readDiff, readGit);
    const preview = takeSpellcheckPopup();
    active = true;
    const vscode = {Uri: {file: fsPath => ({fsPath})}, workspace: {textDocuments: problem === 'dirty'
      ? [{uri: {fsPath: '/repo/notes/report.md'}, isDirty: true}] : []}};
    let mutated = false;
    await assert.rejects(finishSpellcheckPreview(vscode, preview.sessionId, 'accept', problem === 'invalid description' ? '\0' : preview.message,
      async () => { mutated = true; }), /changed|Save the existing|staged changes|description is invalid/);
    if (['external', 'head', 'dirty'].includes(problem)) {
      await assert.rejects(finishSpellcheckPreview(vscode, preview.sessionId, 'revert', '', async () => { mutated = true; }));
    }
    assert.equal(mutated, false);
    assert.equal(f.repo.inputBox.value, '');
    closeSpellcheckPopup(preview.sessionId);
  }
});

test('failed Accept preserves concurrent staged edits, branch switches, and new commits', async () => {
  for (const change of ['index', 'branch', 'head']) {
    const f = fixture();
    let staged = '', changed = false;
    const readDiff = async (_root, args) => args.includes('--cached') ? staged : patch;
    const readGit = async (root, args) => {
      if (args[0] === 'symbolic-ref') return changed && change === 'branch' ? 'refs/heads/other' : 'refs/heads/topic';
      if (args[0] === 'rev-parse') return changed && change === 'head' ? 'b'.repeat(40) : head;
      return f.git(root, args);
    };
    await showNotice({}, f.repo, {head, root: '/repo', paths: ['notes/report.md']}, readDiff, readGit);
    const preview = takeSpellcheckPopup();
    const actions = [];
    try {
      await assert.rejects(finishSpellcheckPreview(
        {Uri: {file: fsPath => ({fsPath})}, workspace: {textDocuments: []}},
        preview.sessionId, 'accept', '', async (_root, args) => {
          actions.push(args[1]);
          if (args[1] === 'add') staged = patch;
        }, async () => {}, async () => {
          changed = true;
          if (change === 'index') staged = 'Concurrent staged work';
          throw new Error('Fixture title failed');
        }), /Fixture title failed.*could not be unstaged safely/);
      assert.deepEqual(actions, ['add']);
      assert.equal(staged, change === 'index' ? 'Concurrent staged work' : patch);
    } finally { closeSpellcheckPopup(preview.sessionId); }
  }
});

test('Accept honors the Commit and push checkbox, while Revert never pushes', async () => {
  for (const enabled of [false, true]) {
    for (const action of ['accept', 'revert']) {
      const f = fixture({draft: 'Preserve my draft'});
      const pushes = [];
      const commands = [];
      f.repo.push = async () => { throw new Error('Must use the SCM push command'); };
      const readDiff = async (_root, args) => args.includes('--cached') ? '' : patch;
      const readGit = async (root, args) => args[0] === 'symbolic-ref'
        ? 'refs/heads/cherry-jubilee' : f.git(root, args);
      await showNotice({}, f.repo, {head, root: '/repo', paths: ['notes/report.md']}, readDiff, readGit);
      const preview = takeSpellcheckPopup();
      const vscode = {
        commands: {async executeCommand(command, uri) {
          assert.equal(command, 'git.push');
          assert.equal(uri.fsPath, '/repo');
          pushes.push('pushed');
        }},
        Uri: {file: fsPath => ({fsPath})},
        workspace: {
          textDocuments: [],
          getConfiguration(section, resource) {
            assert.equal(section, 'git');
            assert.equal(resource.fsPath, '/repo');
            return {get: name => {
              assert.equal(name, 'postCommitCommand');
              return enabled ? 'push' : 'none';
            }};
          }
        },
      };
      const result = await finishSpellcheckPreview(vscode, preview.sessionId, action, preview.message,
        async (_root, args) => { commands.push(args); }, async () => {},
        async () => ({title: '🖊️ Fix cited typos', description: ''}));
      assert.equal(commands.length, action === 'accept' ? 2 : 1);
      assert.equal(pushes.length, enabled && action === 'accept' ? 1 : 0);
      assert.equal(result.pushed, enabled && action === 'accept' ? true : undefined);
      assert.equal(f.repo.inputBox.value, 'Preserve my draft');
    }
  }
});

test('Failed push preserves the accepted commit and reports the failure without retrying Accept', async () => {
  for (const switchBranch of [false, true]) {
    const f = fixture();
    let committed = false;
    let pushed = false;
    const messages = [];
    f.repo.push = async () => { throw new Error('Must use the SCM push command'); };
    const readGit = async (root, args) => args[0] === 'symbolic-ref'
      ? (committed && switchBranch ? 'refs/heads/other' : 'refs/heads/cherry-jubilee')
      : f.git(root, args);
    await showNotice({}, f.repo, {head, root: '/repo', paths: ['notes/report.md']},
      async (_root, args) => args.includes('--cached') ? '' : patch, readGit);
    const preview = takeSpellcheckPopup();
    const vscode = {
      Uri: {file: fsPath => ({fsPath})},
      workspace: {textDocuments: [], getConfiguration: () => ({get: () => 'push'})},
      commands: {async executeCommand(command) {
        assert.equal(command, 'git.push');
        pushed = true;
        throw new Error('upstream rejected');
      }},
      window: {showErrorMessage(message) { messages.push(message); }}
    };
    const result = await finishSpellcheckPreview(vscode, preview.sessionId, 'accept', preview.message,
      async (_root, args) => { if (args[1] === 'commit') committed = true; },
      async () => {}, async () => ({title: '🖊️ Fix cited typos', description: ''}));
    assert.equal(committed, true);
    assert.equal(pushed, !switchBranch);
    assert.equal(result.pushed, false);
    assert.match(messages[0], /committed locally, but could not be pushed/);
    assert.match(messages[0], switchBranch ? /active branch changed/ : /upstream rejected/);
    await assert.rejects(finishSpellcheckPreview(vscode, preview.sessionId, 'accept', preview.message), /no longer available/);
  }
});


test('Accept reruns normalization before committing; a failed check keeps the preview retryable', async () => {
  const f = fixture();
  await showNotice({}, f.repo, {head, root: '/repo', paths: ['notes/report.md']},
    async (_root, args) => args.includes('--cached') ? '' : patch, f.git);
  const preview = takeSpellcheckPopup();
  const vscode = {Uri: {file: fsPath => ({fsPath})}, workspace: {textDocuments: []}};
  const calls = [];
  const commit = async (_root, args) => { calls.push(args[1]); };
  await assert.rejects(finishSpellcheckPreview(vscode, preview.sessionId, 'accept', preview.message,
    commit, async () => { throw new Error('newline check failed'); }), /newline check failed/);
  assert.deepEqual(calls, []);
  await finishSpellcheckPreview(vscode, preview.sessionId, 'accept', preview.message, commit,
    async (root, paths) => {
      assert.equal(root, '/repo');
      assert.deepEqual(paths, ['notes/report.md']);
      calls.push('normalize');
    }, async () => {
      calls.push('generate title');
      return {title: '🖊️ Fix spelling', description: ''};
    });
  assert.deepEqual(calls, ['normalize', 'add', 'generate title', 'commit']);
});


test('normal titled spellcheck commit contains only reviewed staged files and preserves unrelated staged work', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const {execFileSync} = require('node:child_process');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spellcheck-staged-title-'));
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', env: {...process.env, GIT_CONFIG_NOSYSTEM: '1'}
  }).trim();
  let preview;
  try {
    git('init', '--quiet');
    git('config', 'user.name', 'Test Committer');
    git('config', 'user.email', 'committer@example.test');
    git('config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(root, 'report.md'), 'A speling issue.\n');
    await fs.writeFile(path.join(root, 'unrelated.txt'), 'Original content.\n');
    git('add', '--', 'report.md', 'unrelated.txt');
    git('commit', '--quiet', '-m', 'Base');
    await fs.writeFile(path.join(root, 'report.md'), 'A spelling issue.\n');
    await fs.writeFile(path.join(root, 'unrelated.txt'), 'Unrelated staged work.\n');
    git('add', '--', 'unrelated.txt');
    const baseline = git('rev-parse', 'HEAD');
    const read = async (_root, args) => git(...args);
    await showNotice({}, {inputBox: {value: ''}, async status() {}}, {
      head: baseline, root, paths: ['report.md'], model: 'qwen:3b'
    }, read, read);
    preview = takeSpellcheckPopup();
    assert.equal(preview.title, 'Spellcheck Changes');
    let generated = 0;
    const run = async (_root, args) => git(...args);
    const title = async (_root, files) => {
      generated++;
      assert.deepEqual(files, ['report.md']);
      assert.match(git('diff', '--cached', '--', 'report.md'), /\+A spelling issue\./);
      assert.deepEqual(git('diff', '--cached', '--name-only').split('\n').sort(),
        ['report.md', 'unrelated.txt']);
      return {title: '🖊️ Correct Markdown spelling', description: 'Fix the reviewed spelling error.'};
    };
    const vscode = {Uri: {file: fsPath => ({fsPath})}, workspace: {textDocuments: []}};
    for (const failure of ['title', 'commit']) {
      const failingRun = async (root, args) => {
        if (failure === 'commit' && args[1] === 'commit') throw new Error('Fixture commit failed');
        return run(root, args);
      };
      await assert.rejects(finishSpellcheckPreview(vscode, preview.sessionId, 'accept', '', failingRun,
        async () => {
          // Exercise a normalization that changes the patch before a failure.
          await fs.writeFile(path.join(root, 'report.md'), 'A spelling issue.\n\n');
        }, async () => {
          if (failure === 'title') throw new Error('Fixture title failed');
          return title(root, ['report.md']);
        }), /Fixture (title|commit) failed/);
      assert.equal(git('diff', '--cached', '--name-only'), 'unrelated.txt');
      assert.match(git('diff', '--', 'report.md'), /\+A spelling issue\./);
      assert.equal(git('rev-parse', 'HEAD'), baseline);
    }
    generated = 0;
    await finishSpellcheckPreview({Uri: {file: fsPath => ({fsPath})}, workspace: {textDocuments: []}},
      preview.sessionId, 'accept', '', run, async () => {}, title);
    assert.equal(generated, 1);
    assert.equal(git('show', '--pretty=format:', '--name-only', 'HEAD'), 'report.md');
    assert.equal(git('diff', '--cached', '--name-only'), 'unrelated.txt');
    assert.equal(git('diff', '--', 'report.md'), '');
    const message = git('log', '-1', '--pretty=%B');
    assert.match(message, /^🖊️ Correct Markdown spelling\n\nFix the reviewed spelling error\.\n\nCo-authored-by: Spellchecker \(Ollama qwen:3b\) <326443430\+codex-pony\[bot\]@users\.noreply\.github\.com>$/);
  } finally {
    if (preview) closeSpellcheckPopup(preview.sessionId);
    await fs.rm(root, {recursive: true, force: true});
  }
});


test('Accept queues reviewed corrections behind pending titles and survives a title-only head replacement', async () => {
  const f = fixture();
  const tree = 'c'.repeat(40);
  let current = head;
  const readGit = async (root, args) => {
    if (args[0] === 'symbolic-ref') return 'refs/heads/topic';
    if (args[0] === 'rev-parse') return args[1].endsWith('^{tree}') ? tree : current;
    return f.git(root, args);
  };
  await showNotice({}, f.repo, {head, root:'/repo', paths:['notes/report.md']},
    async (_root, args) => args.includes('--cached') ? '' : patch, readGit);
  const preview = takeSpellcheckPopup();
  current = 'b'.repeat(40);
  const calls = [];
  const vscode = {Uri:{file:fsPath=>({fsPath})}, workspace:{textDocuments:[]}, commands:{
    getCommands:async()=>['sweetiebot.queueCommit'],
    executeCommand:async(command,uri,options)=>{calls.push({command,uri,options});return {queued:true};}
  }};
  const mutations=[];
  const result = await finishSpellcheckPreview(vscode,preview.sessionId,'accept','Keep my description',
    async (_root,args)=>mutations.push(args[1]),async()=>{},async()=>{throw Error('Must not wait for a title');});
  assert.deepEqual(result,{action:'accept',queued:true});
  assert.deepEqual(mutations,['add']);
  assert.equal(calls[0].command,'sweetiebot.queueCommit');
  assert.deepEqual(calls[0].options.paths,['notes/report.md']);
  assert.equal(calls[0].options.description,'Keep my description');
  assert.equal(calls[0].options.skipSpellcheck,true);
});

test('Accept tolerates nonconflicting consecutive commits to the same file', async () => {
  const secondHead = 'b'.repeat(40);
  const originalTree = 'c'.repeat(40);
  const updatedTree = 'd'.repeat(40);
  const shiftedPatch = patch.replace('@@ -1,3 +1,3 @@', '@@ -7,3 +7,3 @@')
    .replace(' unchanged context', ' new context after intervening commit');
  for (const scenario of [
    {name: 'same reviewed patch', updatedPatch: patch, shouldAccept: true},
    {name: 'shifted lines and context', updatedPatch: shiftedPatch, shouldAccept: true},
    {name: 'changed correction', updatedPatch: shiftedPatch.replace('+This is the', '+This is a'), shouldAccept: false},
    {name: 'new unstaged correction', updatedPatch: shiftedPatch.replace(' after context', '+New edit'), shouldAccept: false},
    {name: 'diverged history', updatedPatch: shiftedPatch, diverged: true, shouldAccept: false},
    {name: 'branch switched', updatedPatch: shiftedPatch, branchChanged: true, shouldAccept: false},
    {name: 'worktree changed without commit', updatedPatch: shiftedPatch, noCommit: true, shouldAccept: false},
    {name: 'title-only replacement with new unstaged edits', updatedPatch: shiftedPatch, sameTree: true, shouldAccept: false}
  ]) {
    const f = fixture();
    let advanced = false;
    const readGit = async (_root, args) => {
      if (args[0] === 'symbolic-ref') return advanced && scenario.branchChanged
        ? 'refs/heads/other' : 'refs/heads/topic';
      if (args[0] === 'rev-parse') {
        if (args[1] === 'HEAD') return advanced && !scenario.noCommit ? secondHead : head;
        if (args[1] === 'HEAD^{tree}') return advanced && !scenario.sameTree ? updatedTree : originalTree;
        return originalTree;
      }
      if (args[0] === 'merge-base') {
        assert.deepEqual(args, ['merge-base', '--is-ancestor', head, secondHead]);
        if (scenario.diverged) throw new Error('Not an ancestor');
        return '';
      }
      return f.git(_root, args);
    };
    const readDiff = async (_root, args) => args.includes('--cached')
      ? '' : advanced ? scenario.updatedPatch : patch;
    await showNotice({}, f.repo, {head, tree: originalTree, root: '/repo', paths: ['notes/report.md']},
      readDiff, readGit);
    const preview = takeSpellcheckPopup();
    advanced = true;
    const mutations = [];
    const vscode = {Uri: {file: fsPath => ({fsPath})}, workspace: {textDocuments: []}};
    const finish = () => finishSpellcheckPreview(vscode, preview.sessionId, 'accept', '',
      async (_root, args) => { mutations.push(args[1]); }, async () => {},
      async () => ({title: '🐞 Fix spelling in reviewed prose', description: ''}));
    try {
      if (scenario.shouldAccept) {
        assert.deepEqual(await finish(), {action: 'accept'}, scenario.name);
        assert.deepEqual(mutations, ['add', 'commit'], scenario.name);
      } else {
        await assert.rejects(finish(), /changed|Reopen the spelling preview/, scenario.name);
        assert.equal(mutations.length, 0, scenario.name);
      }
    } finally { closeSpellcheckPopup(preview.sessionId); }
  }
});
