'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Evaluate the workbench source without requiring a VS Code UI.
const source = fs.readFileSync(path.join(__dirname, '../../../assets/workbench/branch-strip.js'), 'utf8');
const context = vm.createContext({});
vm.runInContext(source, context);
const filter = context.scmToolkitFilterBranchStrip;
const sortRecent = context.scmToolkitSortBranchStrip;
const sameSnapshot = context.scmToolkitBranchStripSameSnapshot;
const prLabel = context.scmToolkitBranchStripPrLabel;
const placement = context.scmToolkitBranchStripPlacement;
const trigger = { left: 206, top: 592, bottom: 618, width: 90 };
const bottomMenu = placement(trigger, 1124, 814, 900);
assert.equal(bottomMenu.left, trigger.left, 'Align with the actual button, not its SCM host');
assert.equal(bottomMenu.height, 360, 'Long branch lists scroll inside a compact dropdown');
assert.equal(bottomMenu.top + bottomMenu.height, trigger.top - 4,
    'An upward menu ends directly above the button');
assert(bottomMenu.top > 200, 'Do not fill the viewport up to its top edge');
const shortMenu = placement(trigger, 1124, 814, 100);
assert.equal(shortMenu.top, trigger.bottom + 4, 'Prefer below when the list fits');
assert.equal(shortMenu.height, 100, 'Short lists use their content height');
const narrowMenu = placement({ left: 250, top: 50, bottom: 76, width: 60 }, 320, 240, 900);
assert(narrowMenu.left >= 8 && narrowMenu.left + narrowMenu.width <= 312);
assert(narrowMenu.top >= 8 && narrowMenu.top + narrowMenu.height <= 232);
assert.equal(typeof filter, 'function');
assert.equal(typeof sortRecent, 'function');
assert.equal(typeof sameSnapshot, 'function');
assert.equal(prLabel({ number: 648 }), '#648');
assert.equal(prLabel({ number: 297 }), '#297');
assert.equal(prLabel(), 'PR');

// Repeated remote refreshes must not replace identical PR rows and make their
// pills flicker, but real PR, origin, or status changes must repaint the list.
const verified = {
    branches: [{ name: 'feature', local: true, origin: true, hasPr: true,
        pr: { number: 648, state: 'OPEN' }, featured: false }],
    featuredCount: 0, prStatus: 'available', remoteStatus: 'available'
};
assert.equal(sameSnapshot(verified.branches, 0, 'available', 'available', verified), true);
assert.equal(sameSnapshot(verified.branches, 0, 'available', 'available',
    { ...verified, branches: verified.branches.map(item => ({ ...item,
        pr: { number: 649, state: 'OPEN' } })) }), false,
'Changed PR number must repaint');
assert.equal(sameSnapshot(verified.branches, 0, 'available', 'available',
    { ...verified, branches: verified.branches.map(item => ({ ...item, origin: false })) }), false,
'Deleted remote must remove its cloud badge');
assert.equal(sameSnapshot(verified.branches, 0, 'available', 'available',
    { ...verified, prStatus: 'unavailable' }), false,
'Unverified PR status must update');
assert.equal(sameSnapshot(verified.branches, 0, 'available', 'available',
    { ...verified, branches: [] }), false,
'Removed branch must not remain in the view');

const branches = [
    { name: 'main' },
    { name: 'feature/green' },
    { name: 'feature/Blue' },
    { name: 'fix/blue-edge' },
    { name: 'blue-maintenance' },
    { name: 'feature/a+b' }
];
const originalNames = branches.map(item => item.name);
const matches = filter(branches, 3, '  BLUE  ');
assert.deepEqual(Array.from(matches.branches, item => item.name),
    ['feature/Blue', 'fix/blue-edge', 'blue-maintenance']);
assert.equal(matches.featuredCount, 1, 'Count only matching featured branches');
assert.deepEqual(Array.from(filter(branches, 3, '+').branches, item => item.name),
    ['feature/a+b'], 'Treat search text as literal substring');
const qualifiedBranches = [
    ...branches, { name: 'agent/refresh-operations-list-style', local: false, origin: true }
];
for (const query of ['agent/refresh-operations-list-style',
    '  john-stellar:agent/refresh-operations-list-style  ']) {
    assert.deepEqual(Array.from(filter(qualifiedBranches, 3, query).branches),
        [qualifiedBranches.at(-1)], 'Search by branch name with or without a GitHub owner prefix');
}
// A paste may select one exact Git ref, even when fuzzy filtering returns more.
const pastedMatch = context.scmToolkitPastedBranchMatch;
const pasteBranches = [
    ...qualifiedBranches, { name: 'feature/Blue-extra' }, { name: 'feature/blue' }
];
assert.equal(pastedMatch(pasteBranches, 'feature/Blue'), branches[2]);
assert.equal(pastedMatch(pasteBranches, '  john-stellar:feature/Blue  '), branches[2]);
assert.equal(pastedMatch(pasteBranches, 'john-stellar:agent/refresh-operations-list-style'),
    qualifiedBranches.at(-1), 'Remote-only names also support qualified pastes');
assert.equal(pastedMatch(pasteBranches, 'feature/blue').name, 'feature/blue');
for (const query of ['Blue', 'feature/BLUE', 'feature/green-extra', '', 'john-stellar:',
    'https://github.com/john-stellar/feature/Blue']) {
    assert.equal(pastedMatch(pasteBranches, query), undefined, 'Never auto-select a partial or invalid ref');
}
assert.equal(pastedMatch([...pasteBranches, branches[2]], 'feature/Blue'), undefined,
    'Require exactly one exact match');
assert.equal(filter(branches, 3, 'john-stellar:').branches.length, 0);
assert.equal(filter(branches, 3, 'https://github.com/john-stellar/feature/Blue').branches.length, 0);
assert.equal(filter(branches, 3, 'missing').branches.length, 0);
assert.equal(filter(branches, 3, 'missing').featuredCount, 0);
const all = filter(branches, 3, '');
assert.equal(all.branches, branches, 'Clearing search restores the cached list');
assert.equal(all.featuredCount, 3);
assert.deepEqual(branches.map(item => item.name), originalNames, 'Filtering never mutates the cache');
const visits = { 'feature/green': 500, 'main': 1000, 'feature/Blue': 200 };
const byRecent = sortRecent([
    { name: 'feature/Blue', modified: 20000 },
    { name: 'feature/green', modified: 2 },
    { name: 'main', modified: 1 },
    { name: 'new-unvisited', modified: 30000 }
], visits);
assert.deepEqual(Array.from(byRecent, item => item.name),
    ['main', 'feature/green', 'feature/Blue', 'new-unvisited'],
    'Use recency before commit dates, then keep unvisited branches in commit order');
assert.equal(byRecent[0].name, 'main');
console.log('branch strip type-to-filter and recent-order tests passed');
