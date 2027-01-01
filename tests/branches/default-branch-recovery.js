const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../../assets/workbench/picker.js'), 'utf8');
const start = source.indexOf('            const resolveBase = async (missingAttempts = 0) => {');
const end = source.indexOf('            void resolveBase();', start) + '            void resolveBase();'.length;
const script = source.slice(start, end).replace('void resolveBase();', 'resolveBase();');
(async () => {
 for (const first of [null, undefined, new Error('extension not ready')]) {
  let attempts = 0, retry, delay, refresh = 0, errors = 0;
  const context = { commands: { executeCommand: async () => { if (++attempts === 1) { if (first instanceof Error) throw first; return first; } return 'main'; } }, provider: { rootUri: {} }, settings: { remote: 'origin' }, repositoryResolveToken: 1, resolutionToken: 1, notifications: { error: () => errors++ }, setTimeout: (callback, ms) => { retry = callback; delay = ms; }, refreshBranchControls: () => refresh++, widget: { layout() {} } };
  vm.createContext(context);
  await vm.runInContext(script, context);
  assert.equal(errors, first === null ? 0 : 1); assert.equal(refresh, 0); assert.ok(retry);
  assert.equal(delay, first === null ? 250 : 15000);
  if (first === null) {
    context.commands.executeCommand = async () => null;
    for (const expected of [500, 1000, 2000, 15000, 15000]) {
      await retry();
      assert.equal(delay, expected);
      assert.equal(errors, expected === 15000 ? 1 : 0);
    }
    context.commands.executeCommand = async () => { attempts++; return 'main'; };
  }
  await retry(); assert.equal(context.currentDefaultBranch, 'main'); assert.equal(refresh, 1);
  context.repositoryResolveToken = 2;
  await retry(); assert.equal(refresh, 1, 'ignore stale repository result');
  assert.equal(attempts, 2, 'skip lookup after switching repositories');
 }
 console.log('Default branch recovery: empty result, rejection, retry, and stale result passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
