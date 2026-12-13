"use strict";
const assert = require("node:assert/strict");
const { projectAccount, projectLimits, projectTokenUsage, createTurnKeepAwake } = require("../../extension/codex/experimental-sidebar-usage");

assert.deepEqual(projectAccount({ account: { type: "chatgpt", planType: "plus", workspaceName: "Personal", email: "private@example.invalid" }, userId: "secret", requiresOpenaiAuth: true }), { type: "chatgpt", plan: "plus", workspace: "Personal", requiresAuth: true });
assert.deepEqual(projectAccount({ account: { type: "apiKey", key: "secret" }, requiresOpenaiAuth: false }), { type: "apiKey", plan: "", workspace: "", requiresAuth: false });
assert.deepEqual(projectAccount({}), { type: null, plan: "", workspace: "", requiresAuth: false });
const limits = projectLimits({ accountId: "secret", ordinaryUsageAllowed: false, rateLimitsByLimitId: {
  codex: { limitName: "Codex", primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: 2000000000 }, secondary: { usedPercent: 25, windowDurationMins: 10080 } },
  alias: { normalModelSlug: "model-alias", primary: { usedPercent: 0 }, secondary: { usedPercent: 200 } }
}}, 1000);
assert.deepEqual(limits, { observedAt: 1000, ordinaryAllowed: false, buckets: [
  { id: "codex", name: "Codex", primary: { usedPercent: 90, minutes: 300, resetsAt: 2000000000 }, secondary: { usedPercent: 25, minutes: 10080, resetsAt: null } },
  { id: "alias", name: "model-alias", primary: { usedPercent: 0, minutes: null, resetsAt: null }, secondary: null }
] });
assert.equal(projectLimits({ rateLimits: { primary: { usedPercent: 0 } } }).ordinaryAllowed, null);
assert.deepEqual(projectTokenUsage({ total: { totalTokens: 400 }, last: { totalTokens: 20 }, modelContextWindow: 1000 }), { total: 400, last: 20, contextWindow: 1000 });
assert.equal(projectTokenUsage({ total: { totalTokens: -1 }, last: { totalTokens: "20" } }), null);

let launches = 0, kills = 0, sequence = 0;
const timers = new Map();
const options = {
  platform: "darwin", pid: 123,
  spawn(file, args, opts) {
    assert.equal(file, "/usr/bin/caffeinate");
    assert.deepEqual(args, ["-d", "-i", "-u", "-t", "30", "-w", "123"]);
    assert.deepEqual(opts, { stdio: "ignore" });
    launches++;
    return { on() {}, kill() { kills++; } };
  },
  schedule(fn, delay) { assert.equal(delay, 20000); timers.set(++sequence, fn); return sequence; },
  cancel(id) { timers.delete(id); }
};
const awake = createTurnKeepAwake(options);
awake.update(false);
assert.equal(launches, 0);
awake.update(true);
awake.update(true);
assert.equal(launches, 1);
assert.equal(timers.size, 1);
timers.values().next().value();
assert.equal(launches, 2);
assert.equal(kills, 1);
awake.update(false);
assert.equal(kills, 2);
assert.equal(timers.size, 0);
awake.update(true);
awake.dispose();
awake.update(true);
assert.equal(launches, 3);
assert.equal(kills, 3);
assert.equal(timers.size, 0);
const other = createTurnKeepAwake({ ...options, platform: "linux" });
other.update(true);
assert.equal(launches, 3);
console.log("Standalone account, usage, and wake assertion checks passed");
