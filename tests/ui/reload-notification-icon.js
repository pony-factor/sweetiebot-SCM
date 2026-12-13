'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const message = 'Sweetiebot update ready';
// The signed installer is generated from the canonical workbench assets.
const roots = ['assets/workbench'];

for (const directory of roots) {
  const javascript = fs.readFileSync(path.join(root, directory, 'picker.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, directory, 'picker.css'), 'utf8');
  const notificationStyles = css.slice(css.indexOf("/* Give Sweetiebot's repair"), css.indexOf("/* Native :active feedback"));
  assert(notificationStyles.length > 0, 'Notification style block must exist');
  assert(!/[^\x00-\x7f]/.test(notificationStyles), 'Injected notification glyphs must be ASCII-safe');
  for (const glyph of ["🤖","✨","💬","🫧","🦄","⛓️‍💥","🎉","⏳","🔄"]) {
    const escaped = Array.from(glyph, character => '\\' + character.codePointAt(0).toString(16).toUpperCase().padStart(6, '0')).join('');
    assert(notificationStyles.includes(`content: '${escaped}';`), `Missing CSS escape for ${glyph}`);
  }
  assert(javascript.includes("row.classList.toggle('scm-toolkit-reload-ready',"), `Missing reload marker in ${directory}`);
  assert(javascript.includes(`text === '${message}'`), `Reload marker should match only the repair notice in ${directory}`);
  assert.match(css, /\.notification-list-item\.scm-toolkit-reload-ready \.notification-list-item-icon\.codicon-info::before\s*\{\s*content: '\\01F916';/);
  assert.match(css, /\.notification-list-item\.scm-toolkit-reload-ready \.notification-list-item-icon\.codicon-info::before,/);
  assert.match(css, /\.notification-list-item\.scm-toolkit-lindsey-notice \.notification-list-item-icon\.codicon-info::before,[\s\S]*?content: '\\01F916';/);
  assert.match(css, /\.notification-list-item\.scm-toolkit-pr-merged \.notification-list-item-icon\.codicon-info::before\s*\{\s*content: '\\01F389';/);
  assert.match(css, /\.notification-list-item\.scm-toolkit-pr-queued \.notification-list-item-icon\.codicon-info::before\s*\{\s*content: '\\0023F3';/);
  assert.match(css, /\.notification-list-item\.scm-toolkit-branch-synced \.notification-list-item-icon\.codicon-info::before\s*\{\s*content: '\\01F504';/);
  assert.match(css, /\.notification-list-item\.scm-toolkit-branch-synced \.notification-list-item-icon\.codicon-info::before,/);
  assert(javascript.includes(": `Synced '${branch}' with '${currentDefaultBranch}'.`"),
    'Branch sync notice must quote both branches');

  const start = javascript.indexOf('// Notification rows are reused, so update the marker whenever their message changes.');
  assert(start >= 0, `Missing notification observer in ${directory}`);
  let currentMessage = message;
  let observeMutations;
  const classes = new Set();
  const row = {
    nodeType: 1,
    closest() { return this; },
    querySelector() { return { textContent: currentMessage }; },
    classList: {
      toggle(name, enabled) {
        if (enabled) classes.add(name);
        else classes.delete(name);
      }
    }
  };
  vm.runInNewContext(javascript.slice(start), {
    Node: { ELEMENT_NODE: 1 },
    document: { querySelectorAll() { return [row]; } },
    MutationObserver: class {
      constructor(callback) { observeMutations = callback; }
      observe() {}
    }
  });
  assert(classes.has('scm-toolkit-reload-ready'), `Robot icon class not added in ${directory}`);
  currentMessage = 'Commit message generation is in progress. Your changes will be pushed as soon as it completes.';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-push-waiting'), 'Early pushes use the robot notification marker');
  assert.match(css, /\.notification-list-item\.scm-toolkit-push-waiting \.notification-list-item-icon\.codicon-info::before,[\s\S]*?content: '\\01F916';/);
  currentMessage = 'Merging: #653 · GitHub checks refreshed';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-lindsey-notice'), 'Merge progress uses the robot icon');
  currentMessage = 'Applying PR fix: #654 · Integrating with the current base';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-lindsey-notice'), 'PR repairs use the robot icon');
  currentMessage = 'Verifying and squash-merging selected PRs';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-lindsey-notice'), 'Bulk merge progress uses the robot icon');
  currentMessage = 'Bulk merge: 1 merged, 0 queued, 0 blocked or unverified.';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-lindsey-notice'), 'Bulk merge summary uses the robot icon');
  currentMessage = 'Preparing Lindsey merge queue: Checking independent work for PR #206';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-preparing-lindsey'), 'Queue preparation uses the unicorn icon');
  assert.match(css, /\.notification-list-item\.scm-toolkit-preparing-lindsey \.notification-list-item-icon\.codicon-info::before\s*\{\s*content: '\\01F984';/);
  currentMessage = 'PR #12 merged into main.';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-pr-merged'), `Merge icon class not added in ${directory}`);
  assert(!classes.has('scm-toolkit-reload-ready'), `Reused notification retained robot icon in ${directory}`);
  assert(!classes.has('scm-toolkit-push-waiting'), 'Unrelated notifications clear the push marker');
  currentMessage = 'PR #12 queued for merge.';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-pr-queued'), `Queue icon class not added in ${directory}`);
  assert(!classes.has('scm-toolkit-pr-merged'), `Reused notification retained merge icon in ${directory}`);
  currentMessage = "Synced 'cinnamon-sugar' with 'main'.";
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(classes.has('scm-toolkit-branch-synced'), `Sync icon class not added in ${directory}`);
  assert(!classes.has('scm-toolkit-pr-queued'), `Reused notification retained queued icon in ${directory}`);
  currentMessage = 'Synced cinnamon-sugar with main (single commit).';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(!classes.has('scm-toolkit-branch-synced'), `Legacy sync text retained sync icon in ${directory}`);
  currentMessage = 'Unrelated information notification.';
  observeMutations([{ target: row, addedNodes: [] }]);
  assert(!classes.has('scm-toolkit-reload-ready'), `Reused notification retained robot icon in ${directory}`);
  assert(!classes.has('scm-toolkit-lindsey-notice'), 'Reused notification retained Lindsey icon');
  assert(!classes.has('scm-toolkit-preparing-lindsey'), 'Reused notification retained queue-preparation icon');
  assert(!classes.has('scm-toolkit-pr-queued'), `Reused notification retained queue icon in ${directory}`);
  assert(!classes.has('scm-toolkit-pr-merged'), `Reused notification retained merge icon in ${directory}`);
  assert(!classes.has('scm-toolkit-branch-synced'), `Reused notification retained sync icon in ${directory}`);
}

const refresh = fs.readFileSync(path.join(root, 'extension/codex/refresh.js'), 'utf8');
assert(refresh.includes("output.appendLine('Reloading this window to apply Sweetiebot updates.')"),
  'Automatic repair should retain its reload diagnostic message');
assert(!refresh.includes('🤖'), 'Robot belongs in the notification glyph, not its message');
console.log('Sweetie Bot reload notification robot icon checks passed.');
