'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflows = path.join(__dirname, '../..', '.github', 'workflows');
const workflow = fs.readFileSync(path.join(workflows, 'check.yml'), 'utf8');
const codexCompatibility = fs.readFileSync(path.join(workflows, 'codex-queue-compatibility.yml'), 'utf8');

assert.doesNotMatch(workflow, /^  push:\s*$/m, 'Merges to main must not repeat the PR suite');
assert.match(workflow, /^  pull_request:\s*$/m, 'Pull request updates must run Checks');
assert.match(workflow, /^  workflow_dispatch:\s*$/m, 'Maintainers must be able to run Checks manually');

const matches = [...workflow.matchAll(/^concurrency:\s*$/gm)];
assert.equal(matches.length, 1, 'Checks must have one top-level concurrency block');
const concurrency = workflow.slice(matches[0].index).split(/^permissions:\s*$/m)[0];
const group = concurrency.match(/^  group: (.+)$/m)?.[1];
assert.equal(
  group,
  "${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('manual-{0}', github.run_id) }}",
  'PR runs must share a per-PR group, while manual runs remain independent'
);
const cancellation = concurrency.match(/^  cancel-in-progress: (.+)$/m)?.[1];
assert.equal(cancellation, "${{ github.event_name == 'pull_request' }}", 'Only older PR checks can be cancelled');

assert.doesNotMatch(workflow, /^  codex-queue-release-compatibility:\s*$/m, 'External Codex release checks must not run for every PR');
assert.match(codexCompatibility, /^  workflow_call:\s*$/m, 'Release compatibility must remain callable');
assert.match(codexCompatibility, /^  workflow_dispatch:\s*$/m, 'Release compatibility must remain manually runnable');
assert.match(codexCompatibility, /^  pull_request:\s*$/m, 'Every PR must report an adapter scope decision');
assert.match(codexCompatibility, /^  adapter-scope:\s*$/m);
const release = codexCompatibility.split(/^  current-release:\s*$/m)[1];
assert.ok(release, 'The native release job must remain available');
assert.match(release, /^    needs: adapter-scope$/m);
assert.match(release, /^    if: needs\.adapter-scope\.outputs\.relevant == 'true'$/m);
assert.match(release, /channel: \[stable, pre-release\]/);
assert.match(release, /Require compatibility with the real unmodified release bundles/);
assert.match(workflow, /- group: codex-app-server\n\s+label: Standalone Codex App Server/);

const { execFileSync, spawnSync } = require('node:child_process');
const os = require('node:os');
const scope = codexCompatibility.split(/^  adapter-scope:\s*$/m)[1].split(/^  current-release:\s*$/m)[0];
const script = scope.split(/^        run: \|\s*$/m)[1]
  .split('\n').filter(line => line.trim()).map(line => {
    assert.ok(line.startsWith('          '), 'Unexpected scope script indentation');
    return line.slice(10);
  }).join('\n');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-ci-scope-'));
try {
  const git = (...args) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (name, content) => {
    const file = path.join(fixture, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const workflowName = '.github/workflows/codex-queue-compatibility.yml';
  write(workflowName, codexCompatibility);
  const base = commit();
  const output = path.join(fixture, 'scope-output');
  const run = (head, expected, event = 'pull_request', baseSha = base) => {
    const result = spawnSync('bash', ['-c', script], {
      cwd: fixture,
      encoding: 'utf8',
      env: { ...process.env, EVENT: event, BASE_SHA: baseSha, HEAD_SHA: head, RUNNER_TEMP: fixture, GITHUB_OUTPUT: output }
    });
    if (expected === null) {
      assert.notEqual(result.status, 0, 'Invalid revisions must not silently skip the native probe');
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(output, 'utf8').trim(), 'relevant=' + expected);
      fs.unlinkSync(output);
    }
    for (const file of fs.readdirSync(fixture)) {
      if (file.startsWith('queue-')) fs.unlinkSync(path.join(fixture, file));
    }
  };
  write('components/codex/sidebar.js', '// standalone');
  write('tests/components/codex/sidebar.js', '// standalone regression');
  const sidebar = commit();
  run(sidebar, 'false');
  for (const name of [
    'scripts/ci/check-codex-queue-compatibility.py',
    'scripts/importaliases.py',
    'scripts/codex/queued-edit.py',
    'scripts/codex/composer.py',
    'assets/codex/queued-edit.js',
    'assets/codex/queued-edit-bridge.js',
    'assets/codex/clipboard-submit.js',
    'assets/codex/send-wing.js',
    'assets/codex/send-interrupt.js',
    'assets/codex/composer/layout.js',
    'assets/codex/placeholders.js',
    'tests/codex/queue-release-compatibility.py',
    'tests/codex/composer.py',
    'tests/codex/clipboard-submit.js',
    'tests/codex/queued-edit.py',
    'tests/codex/queued-edit.js',
    'tests/codex/queue-pause.js',
    'tests/codex/__init__.py',
  ]) {
    git('reset', '--hard', sidebar);
    write(name, 'fixture');
    const native = commit();
    run(native, 'true');
    fs.unlinkSync(path.join(fixture, name));
    run(commit(), 'true', 'pull_request', native);
  }
  git('reset', '--hard', sidebar);
  write(workflowName, codexCompatibility.replace('timeout-minutes: 15', 'timeout-minutes: 16'));
  run(commit(), 'true');
  run(sidebar, 'true', 'schedule');
  run(sidebar, 'true', 'workflow_dispatch');
  run(sidebar, 'true', 'workflow_call');
  run(sidebar, null, 'pull_request', 'invalid-revision');
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
assert.match(codexCompatibility, /^    - cron: ['"]23 10 \* \* \*['"]$/m, 'Release compatibility must run daily');

// Both compatibility runtimes must execute the same existing history tests.
const historyTests = [...workflow.matchAll(/tests\.commits\.background\.history\.BackgroundCommitHistoryTests\.(test_[a-z0-9_]+)/g)].map(match => match[1]);
const uniqueHistoryTests = new Set(historyTests);
const historySource = fs.readFileSync(path.join(__dirname, '../commits/background/history.py'), 'utf8');
assert.equal(historyTests.length, 20, 'Both Python compatibility runs must invoke ten history tests');
assert.equal(uniqueHistoryTests.size, 10, 'The history checks must remain distinct');
for (const method of uniqueHistoryTests) {
  assert.equal(historyTests.filter(name => name === method).length, 2);
  assert.ok(historySource.includes('def ' + method + '('), 'History test is missing: ' + method);
}

const requiredJobs = [
  'python-compatibility',
  'inventory',
  'coreml-bridge',
  'suites',
  'worktree-window-handoff',
  'worktree-shutdown-safety',
  'codex-webview-browser',
  'bot-app-identities',
  'packaged-runtime',
  'macos-functionality',
  'windows-functionality',
  'macos-native-prompt-transport',
  'native-prompt-transport',
];
for (const job of requiredJobs) {
  assert.ok(workflow.includes('  ' + job + ':\n'), 'Required job must exist: ' + job);
}
const windows = workflow.split(/^  windows-functionality:\s*$/m)[1]?.split(/^  [a-z][a-z0-9-]*:\s*$/m)[0];
assert.ok(windows, 'Native Windows checks must exist');
assert.match(windows, /^    runs-on: windows-latest$/m);
assert.doesNotMatch(windows, /GIT_CONFIG_GLOBAL:\s*NUL/, 'Checkout needs a writable isolated Git configuration');
assert.match(windows, /GIT_CONFIG_GLOBAL=.*RUNNER_TEMP.*GITHUB_ENV/);
assert.ok(windows.indexOf('Isolate the writable Git configuration') < windows.indexOf('actions/checkout@v4'),
  'Git configuration must be isolated before checkout');
assert.match(windows, /tests\.installation\.wrappers/);
assert.match(windows, /tests\/commits\/sensitive\/push-protection\.py/);
assert.match(windows, /tests\/branches\/worktree-ownership\.js/);
assert.match(windows, /tests\/search\/inference-ipc\.py WindowsInferenceTests/);
assert.match(windows, /tests\/components\/codex\/routing\.js/);
assert.doesNotMatch(windows, /continue-on-error: true/, 'Windows regressions must fail the required gate');
const gate = workflow.split(/^  required-checks:\s*$/m)[1];
assert.ok(gate, 'The stable required-checks job must exist');
assert.match(gate, /^    name: Required CI checks$/m, 'Branch protection needs a stable check name');
assert.ok(gate.includes('    if: ${{ always() }}'), 'Gate must report failures even if upstream jobs fail');
const dependencies = gate.match(/^    needs:\n((?:      - [a-z][a-z0-9-]*\n)+)/m)?.[1];
assert.ok(dependencies, 'The gate must explicitly depend on the required jobs');
const actualJobs = [...dependencies.matchAll(/^      - ([a-z][a-z0-9-]*)$/gm)].map(match => match[1]);
assert.deepEqual(actualJobs.sort(), [...requiredJobs].sort(), 'All required jobs must feed the gate');
assert.ok(gate.includes('JOB_RESULTS: ${{ toJSON(needs) }}'), 'The gate must inspect every dependency result');
assert.match(gate, /result != "success"/, 'Skipped, cancelled, and failed dependencies must fail the gate');

console.log('PR-only Checks, daily and path-scoped Codex compatibility, and aggregate CI gate regression checks passed.');
