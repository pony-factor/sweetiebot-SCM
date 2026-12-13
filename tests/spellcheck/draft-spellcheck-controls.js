'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function main() {
  const src = fs.readFileSync(require.resolve('../../assets/workbench/picker.js'), 'utf8');
  const first = src.indexOf('function scmToolkitWatchDraftSpellcheck(');
  const last = src.indexOf('\nfunction scmToolkitCreateControls(', first);
  assert(first >= 0 && last > first);
  // Placing preview in the bar must expose it without enabling idle checks.
  const layoutSource = fs.readFileSync(require.resolve('../../assets/workbench/message-bar.js'), 'utf8');
  let captured;
  const layoutContext = vm.createContext({
    scmToolkitCreateControls(...args) {
      captured = args[6];
      return { bind() {} };
    }
  });
  vm.runInContext(layoutSource, layoutContext);
  vm.runInContext('scmToolkitApplyMessageBarLayout = () => undefined;', layoutContext);
  for (const visible of [true, false]) {
    layoutContext.scmToolkitCreateControls({}, null, null, null, null, null, {
      spellcheckManualCommit: false,
      messageBarLayout: { before: [], after: visible ? ['spellcheck'] : [] }
    });
    assert.equal(captured.spellcheckPreviewButton, visible);
    assert.equal(captured.spellcheckManualCommit, false);
  }
  let id = 0;
  const timers = new Map();
  const listeners = new Set();
  const sandbox = vm.createContext({
    console,
    setTimeout(fn, delay) {
      const token = ++id;
      timers.set(token, {fn, delay});
      return token;
    },
    clearTimeout(token) { timers.delete(token); }
  });
  vm.runInContext(src.slice(first, last), sandbox);
  const watch = sandbox.scmToolkitWatchDraftSpellcheck;
  const input = {
    value: 'Fix a typo',
    onDidChange(fn) {
      listeners.add(fn);
      return {dispose() { listeners.delete(fn); }};
    },
    setValue(value, _announce) {
      this.value = value;
      for (const listener of listeners) listener();
    }
  };
  const runTimers = async () => {
    const pending = [...timers.values()];
    timers.clear();
    for (const entry of pending) await entry.fn();
  };
  const calls = [];
  const command = {
    async executeCommand(name, uri, message, options) {
      calls.push({name, uri, message, options});
      return '🐛 ' + message;
    }
  };
  const subscription = watch(
    input, {scheme: 'file', fsPath: '/repo'}, command, () => false,
    {spellcheck: false, professionalEmoji: true, review: false, delaySeconds: 2.4}
  );
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 2400, 'Custom idle interval is honored');
  await runTimers();
  assert.equal(input.value, '🐛 Fix a typo', 'Emoji-only mode uses the existing draft path');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.spellcheck, false);
  assert.equal(calls[0].options.professionalEmoji, true);
  assert.equal(calls[0].options.review, false);
  assert.equal(timers.size, 0, 'Applying the correction does not spin another check');
  const previous = calls.length;
  input.setValue('🐛 Fix a typo', false);
  assert.equal(timers.size, 0, 'Identical titles are not checked repeatedly');

  let resolvePending;
  command.executeCommand = (...args) => {
    calls.push(args);
    return new Promise(resolve => { resolvePending = resolve; });
  };
  input.setValue('Repair the button');
  assert.equal(timers.size, 1);
  const running = runTimers();
  await Promise.resolve();
  input.setValue('Newer user-written title');
  resolvePending('🖌️ Repair the button');
  await running;
  for (let index = 0; index < 5; index++) await Promise.resolve();
  assert.equal(input.value, 'Newer user-written title', 'A stale model result never overwrites typing');
  assert.equal(timers.size, 1, 'The newest title is queued for checking');
  subscription.dispose();
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(calls.length, previous + 1);
  // Only an observed Copilot toolbar generation gets the Ludicrous exemption.
  const willRun = new Set(), didRun = new Set();
  const subscribe = set => fn => {
    set.add(fn);
    return {dispose() { set.delete(fn); }};
  };
  const runner = {onWillRun: subscribe(willRun), onDidRun: subscribe(didRun)};
  const copilot = {id: 'github.copilot.git.generateCommitMessage'};
  let ludicrous = true;
  const observed = [];
  const preview = {async executeCommand(_name, _uri, message, options) {
    observed.push({message, options});
    return options.professionalEmoji && !message.startsWith('🐛 ') ? '🐛 ' + message : message;
  }};
  input.value = '';
  const generated = watch(input, {}, preview, () => false, {
    spellcheck: true, professionalEmoji: true, review: true,
    actionRunner: runner, ludicrousMode: () => ludicrous
  });
  const generate = async (message, action = copilot) => {
    for (const fn of willRun) fn({action});
    input.setValue(message);
    if (action === copilot) assert.equal(timers.size, 0, 'Wait for Copilot to finish');
    for (const fn of didRun) fn({action});
    await runTimers();
  };
  await generate('Fix teh button');
  assert.equal(input.value, '🐛 Fix teh button');
  assert.equal(observed[0].options.spellcheck, false);
  assert.equal(observed[0].options.review, false);
  assert.equal(observed[0].options.professionalEmoji, true);
  input.setValue('🐛 Fix teh other button');
  await runTimers();
  assert.equal(observed[1].options.spellcheck, true, 'Manual title edits restore spellcheck');
  assert.equal(observed[1].options.review, true);
  await generate('Update teh panel', {id: 'other.generator'});
  assert.equal(observed[2].options.spellcheck, true, 'Other actions are not exempt');
  ludicrous = false;
  await generate('Repair teh panel');
  assert.equal(observed[3].options.spellcheck, true, 'Normal mode is unchanged');
  generated.dispose();
  assert.equal(willRun.size, 0);
  assert.equal(didRun.size, 0);
  input.value = '';
  ludicrous = true;
  const noEmoji = watch(input, {}, preview, () => false, {
    spellcheck: true, professionalEmoji: false, actionRunner: runner,
    ludicrousMode: () => ludicrous
  });
  await generate('Keep teh original title');
  assert.equal(observed.length, 4, 'No inference is needed when emoji generation is disabled');
  assert.equal(input.value, 'Keep teh original title');
  noEmoji.dispose();
  console.log('Draft spellchecking: adjustable delay, independent emoji, Copilot exemption, staleness and cleanup passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
