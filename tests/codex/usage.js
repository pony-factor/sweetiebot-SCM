const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const intervals = [];
const listeners = {};
const components = new Map();
const context = vm.createContext({
    HTMLElement: class {
        constructor() { this.style = {}; this.attributes = {}; this.children = []; }
        append(...elements) { for (const child of elements) { child.parentElement = this; this.children.push(child); } }
        hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
        getAttribute(name) { return this.attributes[name] ?? null; }
        setAttribute(name, value) { this.attributes[name] = String(value); }
        removeAttribute(name) { delete this.attributes[name]; }
    },
    customElements: {
        get(name) { return components.get(name); },
        define(name, element) { components.set(name, element); },
    },
    setInterval(fn, delay) {
        intervals.push({ fn, delay });
        return intervals.length;
    },
    window: {
        addEventListener(type, fn) { listeners[`window:${type}`] = fn; },
    },
    document: {
        hidden: false,
        createElement(name) {
            const Element = components.get(name);
            return Element ? new Element() : {
                textContent: "", style: {}, attrs: {},
                setAttribute(key, value) { this.attrs[key] = String(value); },
                getAttribute(key) { return this.attrs[key] ?? null; },
            };
        },
        addEventListener(type, fn) { listeners[`document:${type}`] = fn; },
    },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../assets/codex/usage.js'), 'utf8'), context);
const remaining = context.scmToolkitRemainingUsage;
const bucket = (minutes, used) => ({ limit_window_seconds: minutes * 60, used_percent: used });
const usage = (primary, secondary) => ({ rate_limit: { primary_window: primary, secondary_window: secondary } });

// A reset must restore the five-hour percentage even when weekly usage is higher.
assert.equal(remaining(usage(bucket(300, 100), bucket(10080, 60))), 0);
assert.equal(remaining(usage(bucket(300, 0), bucket(10080, 60))), 100);
assert.equal(remaining(usage(bucket(300, 12), bucket(10080, 62))), 88);
assert.equal(remaining(usage(bucket(300, 12), bucket(10080, 100))), 88);
assert.equal(remaining(usage(bucket(10080, 60), bucket(300, 12))), 88);
assert.equal(remaining(usage(bucket(300, 12.6), null)), 87);
assert.equal(remaining(usage(bucket(300, -5), null)), 100);
assert.equal(remaining(usage(bucket(300, 105), null)), 0);
assert.equal(remaining(usage(null, bucket(10080, 60))), null);
assert.equal(remaining(usage(bucket(300, NaN), bucket(10080, 60))), null);
assert.equal(remaining(usage(bucket(300, '12'), null)), null);
assert.equal(remaining(undefined), null);

const weeklyRemaining = context.scmToolkitWeeklyRemainingUsage;
assert.equal(weeklyRemaining(usage(bucket(300, 90), bucket(10080, 25))), 75);
assert.equal(weeklyRemaining(usage(bucket(10080, 25), bucket(300, 0))), 75);
assert.equal(weeklyRemaining(usage(bucket(300, 0), null)), null);
assert.equal(weeklyRemaining(undefined), null);

const modelLimits = {
    rate_limit: null,
    rate_limit_name: 'gpt-6.2-sol',
    additional_rate_limits: [
        { limit_name: 'gpt-6.2-sol', rate_limit: {
            primary_window: bucket(300, 7), secondary_window: bucket(10080, 29),
        } },
        { limit_name: 'gpt-6.2-astra', rate_limit: {
            primary_window: bucket(300, 30), secondary_window: bucket(10080, 40),
        } },
    ],
};
assert.equal(remaining(modelLimits, 'gpt-6.2-sol'), 93);
assert.equal(weeklyRemaining(modelLimits, 'gpt-6.2-sol'), 71);
assert.equal(remaining(modelLimits, 'gpt-6.2-astra'), 70);
assert.equal(weeklyRemaining(modelLimits, 'gpt-6.2-astra'), 60);
assert.equal(remaining(modelLimits), 93);

const piePercent = context.scmToolkitUsagePiePercent;
assert.equal(piePercent(100), 100);
assert.equal(piePercent(42.4), 42);
assert.equal(piePercent(-5), 0);
assert.equal(piePercent(105), 100);
assert.equal(piePercent('not-a-number'), null);
assert.equal(piePercent(null), null);
assert.equal(piePercent(''), null);

// Default local mode uses the native setter; cloud opt-in preserves props.
const localProps = context.scmToolkitLocalComposerProps;
let selected;
const props = {composerMode:'cloud',setComposerMode:mode => selected=mode};
const controlled = localProps(props, effect => effect());
assert.equal(selected, 'local');
assert.equal(controlled.composerMode, 'local');
controlled.setComposerMode('cloud');
assert.equal(selected, 'local');
controlled.setComposerMode('worktree');
assert.equal(selected, 'worktree');
context.scmToolkitCloudTasks = true;
assert.equal(localProps(props, effect => effect()), props);
context.scmToolkitCloudTasks = false;

// Reset pies reflect time until renewal, never the remaining message allowance.
const resetTimePercent = context.scmToolkitResetTimePercent;
const now = 1_800_000_000_000;
assert.equal(resetTimePercent((now + 150 * 60000) / 1000, 300, now), 50);
assert.equal(resetTimePercent((now + 10080 * 60000) / 1000, 10080, now), 100);
assert.equal(resetTimePercent((now - 60000) / 1000, 300, now), 0);
assert.equal(resetTimePercent((now + 60000) / 1000, 0, now), null);
assert.equal(resetTimePercent(null, 300, now), null);

// The user's VS Code JSON theme accent applies only at ten percent or below.
const UsagePie = components.get('scm-toolkit-usage-pie');
const indicator = new UsagePie();
indicator.connectedCallback();
for (const [percent, color] of [
    [100, 'currentColor'],
    [11, 'currentColor'],
    [10, 'var(--vscode-button-hoverBackground, var(--vscode-focusBorder, #ffb900))'],
    [1, 'var(--vscode-button-hoverBackground, var(--vscode-focusBorder, #ffb900))'],
    [50, 'currentColor'],
]) {
    indicator.setAttribute('percent', percent);
    indicator.update();
    assert.ok(indicator.style.background.includes(`, ${color} `), `${percent}% foreground`);
    assert.equal(indicator.getAttribute('aria-label'), `${percent}% Codex usage remaining`);
}
// An exhausted allowance remains a hollow pie with a centered warning mark.
indicator.setAttribute('percent', 0);
indicator.update();
assert.equal(indicator.style.background, 'transparent');
assert.equal(indicator.style.border, '1px solid var(--vscode-button-hoverBackground, var(--vscode-focusBorder, #ffb900))');
assert.equal(indicator.style.display, 'inline-grid');
assert.equal(indicator.style.placeItems, 'center');
assert.equal(indicator.textContent, '!');
assert.equal(indicator.getAttribute('aria-label'), 'Rate limited — 0% Codex usage remaining');
assert.equal(indicator.getAttribute('title'), 'Rate limited');
indicator.setAttribute('percent', 50);
indicator.update();
assert.equal(indicator.style.display, 'inline-block');
assert.equal(indicator.style.border, '');
assert.equal(indicator.textContent, '');
// Reset-time pies must not display the rate-limit warning at zero.
indicator.setAttribute('kind', 'reset');
indicator.setAttribute('percent', 0);
indicator.update();
assert.equal(indicator.textContent, '');
assert.match(indicator.style.background, /^conic-gradient/);
assert.equal(indicator.getAttribute('aria-label'), '0% of Codex reset interval remaining');
indicator.setAttribute('percent', 50);
indicator.update();
assert.equal(indicator.getAttribute('aria-label'), '50% of Codex reset interval remaining');
indicator.removeAttribute('kind');
indicator.setAttribute('percent', 'unavailable');
indicator.update();
assert.equal(indicator.style.background, 'transparent');
// Usage and attachments remain separate controls. An exhausted usage meter
// keeps the pie visible instead of substituting a rate-limit text label.
const Meter = components.get('scm-toolkit-usage-meter');
const meter = new Meter();
meter.closest = () => null;
meter.connectedCallback();
meter.setAttribute('percent', 42);
meter.update();
assert.equal(meter.pie.style.display, 'inline-block');
assert.equal(meter.limitLabel, undefined);
meter.setAttribute('percent', 0);
meter.update();
assert.equal(meter.pie.style.display, 'inline-grid');
assert.equal(meter.limitLabel, undefined);
meter.pie.update();
assert.equal(meter.pie.textContent, '!');
assert.equal(meter.pie.getAttribute('aria-label'), 'Rate limited — 0% Codex usage remaining');
meter.setAttribute('percent', 75);
meter.update();
assert.equal(meter.pie.style.display, 'inline-block');
assert.equal(meter.limitLabel, undefined);
meter.pie.update();
assert.equal(meter.pie.textContent, '');
// The weekly limit takes precedence even when the five-hour allowance is full.
meter.setAttribute('percent', 100);
meter.setAttribute('weekly-percent', 0);
meter.update();
meter.pie.update();
assert.equal(meter.pie.getAttribute('percent'), '0');
assert.equal(meter.pie.getAttribute('kind'), 'weekly');
assert.equal(meter.pie.style.display, 'inline-grid');
assert.equal(meter.pie.textContent, '!');
assert.equal(meter.pie.getAttribute('aria-label'), 'Rate limited — 0% weekly Codex usage remaining');
// Renewing the weekly allowance restores the five-hour percentage and green pie.
meter.setAttribute('weekly-percent', 50);
meter.update();
meter.pie.update();
assert.equal(meter.pie.getAttribute('percent'), '100');
assert.equal(meter.pie.style.display, 'inline-block');
assert.equal(meter.pie.textContent, '');
assert.equal(meter.pie.getAttribute('aria-label'), '100% Codex usage remaining');
// When the five-hour limit is exhausted instead, the usual warning remains.
meter.setAttribute('percent', 0);
meter.update();
meter.pie.update();
assert.equal(meter.pie.textContent, '!');
assert.equal(meter.pie.getAttribute('aria-label'), 'Rate limited — 0% Codex usage remaining');
// A known empty weekly allowance still warns if five-hour data is unavailable.
meter.setAttribute('percent', 'unavailable');
meter.setAttribute('weekly-percent', 0);
meter.update();
meter.pie.update();
assert.equal(meter.pie.getAttribute('percent'), '0');
assert.equal(meter.pie.textContent, '!');
const usageSource = fs.readFileSync(path.join(__dirname, '../../assets/codex/usage.js'), 'utf8');
assert.ok(usageSource.includes('scm-toolkit-usage-meter[weekly-percent="0"]'));
assert.doesNotMatch(usageSource, /scm-toolkit-usage-add-button|scm-toolkit-usage-replaced|attachToAddButton/);
assert.doesNotMatch(usageSource, /button\[aria-label="Add files and more"\]/);
const MenuReset = components.get('scm-toolkit-menu-reset');
const resetMenu = new MenuReset();
resetMenu.setAttribute('window-minutes', '300');
resetMenu.setAttribute('reset-at', (Date.now() + 150 * 60000) / 1000);
resetMenu.setAttribute('show-pie', 'true');
resetMenu.update();
assert.equal(resetMenu.children.length, 2);
assert.equal(resetMenu.children[0].getAttribute('kind'), 'reset');
assert.equal(Number(resetMenu.children[0].getAttribute('percent')), 50);
assert.match(resetMenu.children[1].textContent, /2h 30m/);
resetMenu.update();
assert.equal(resetMenu.children.length, 2, 'Updating the countdown reuses the same pie');
const keepFresh = context.scmToolkitKeepUsageFresh;
let firstRefreshes = 0;
let latestRefreshes = 0;
keepFresh(() => { firstRefreshes += 1; });
keepFresh(() => { latestRefreshes += 1; });
assert.equal(intervals.length, 1);
assert.equal(intervals[0].delay, 15000);

// Re-renders update the callback without starting another poller.
intervals[0].fn();
assert.equal(firstRefreshes, 0);
assert.equal(latestRefreshes, 1);

// Switching back to another VS Code window refreshes immediately.
listeners['window:focus']();
assert.equal(latestRefreshes, 2);
context.document.hidden = true;
listeners['document:visibilitychange']();
assert.equal(latestRefreshes, 2);
context.document.hidden = false;
listeners['document:visibilitychange']();
assert.equal(latestRefreshes, 3);

const relativeReset = context.scmToolkitRelativeUsageReset;
assert.equal(relativeReset((1_800_000_000_000 + 105 * 60_000) / 1000, 300, 1_800_000_000_000), '1h 45m');
assert.equal(relativeReset((1_800_000_000_000 + 1) / 1000, 300, 1_800_000_000_000), '1m');
assert.equal(relativeReset((1_800_000_000_000 + 2 * 86400000) / 1000, 10080, 1_800_000_000_000), '2 days');

const relativeLabel = context.scmToolkitRelativeUsageResetLabel;
const lateEvening = new Date(2026, 9, 3, 23, 39).getTime();
assert.equal(relativeLabel('Resets 1:24 AM', lateEvening), 'Resets in 1h 45m');
const octoberSeventh = new Date(2026, 9, 7, 3, 30).getTime();
assert.equal(relativeLabel('Resets Oct 9', octoberSeventh), 'Resets in 2 days');
assert.equal(relativeLabel('Resets Oct 7', octoberSeventh), 'Resets today');
assert.equal(relativeLabel('Not a reset', octoberSeventh), null);

const nativeLimitLabels = [
    { textContent: 'Your rate limit resets in 0m.', children: [] },
    { textContent: "You've hit your usage limit. Try again in 0m.", children: [] },
    { textContent: 'Rendered in 0m', children: [] },
];
context.scmToolkitCorrectLastMinuteUsageLabels({
    querySelectorAll() { return nativeLimitLabels; },
});
assert.equal(nativeLimitLabels[0].textContent, 'Your rate limit resets in 1m.');
assert.equal(nativeLimitLabels[1].textContent, "You've hit your usage limit. Try again in 1m.");
assert.equal(nativeLimitLabels[2].textContent, 'Rendered in 0m');

const resetRows = [
    { textContent: 'Resets 1:24 AM', children: [] },
    { textContent: 'Resets Oct 9', children: [] },
];
const usageDialog = {
    textContent: 'Usage 5 hour usage limit Resets 1:24 AM Weekly usage limit Resets Oct 9',
    querySelectorAll() { return resetRows; },
};
context.scmToolkitApplyUsageDialogRelativeTimes({
    querySelectorAll() { return [usageDialog]; },
}, lateEvening);
assert.equal(resetRows[0].textContent, 'Resets in 1h 45m');
// The weekly row is also rewritten from its absolute calendar date.
assert.match(resetRows[1].textContent, /^Resets in \d+ days?$/);

context.scmToolkitHideUsageResetTimes = true;
resetRows[0].textContent = 'Resets 1:24 AM';
resetRows[1].textContent = 'Resets Oct 9';
context.scmToolkitApplyUsageDialogRelativeTimes({
    querySelectorAll() { return [usageDialog]; },
}, lateEvening);
assert.equal(resetRows[0].textContent, '');
assert.equal(resetRows[1].textContent, '');

// Mutation refreshes inspect new/changed labels, preserving the periodic full
// refresh without rescanning historic messages on every composer keystroke.
let usageMutationCallback;
let fullTextScans = 0;
const observedDocument = {
    createElement: () => ({textContent: ''}),
    head: {append() {}},
    querySelectorAll(selector) {
        if (selector === '*') fullTextScans++;
        return [];
    },
};
const observerContext = vm.createContext({...context,
    document: observedDocument,
    scmToolkitHideUsageResetTimes: false,
    MutationObserver: class {
        constructor(callback) { usageMutationCallback = callback; }
        observe() {}
    },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../assets/codex/usage.js'), 'utf8'), observerContext);
assert.equal(fullTextScans, 1);
const changedLabel = {nodeType: 1, children: [], textContent: 'Your rate limit resets in 0m.',
    querySelectorAll: () => [], closest: () => null};
usageMutationCallback([{type: 'childList', target: observedDocument, addedNodes: [changedLabel]}]);
assert.equal(changedLabel.textContent, 'Your rate limit resets in 1m.');
assert.equal(fullTextScans, 1);
changedLabel.textContent = 'Your rate limit resets in 0m.';
usageMutationCallback([{type: 'characterData', target: {parentElement: changedLabel}}]);
assert.equal(changedLabel.textContent, 'Your rate limit resets in 1m.');
assert.equal(fullTextScans, 1);

console.log('Codex five-hour usage and reset regression checks passed.');
