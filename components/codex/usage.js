"use strict";

const { spawnWindowsAwake } = require("./awake-command");

const label = value => typeof value === "string" && !/[\x00-\x1f\x7f]/.test(value) ? value.slice(0, 120) : "";
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function projectAccount(result) {
  const account = result?.account;
  const type = ["chatgpt", "apiKey", "amazonBedrock", "gcp"].includes(account?.type) ? account.type : null;
  return {
    type,
    plan: type === "chatgpt" ? label(account.planType) : "",
    workspace: type === "chatgpt" ? label(account.workspaceName) : "",
    requiresAuth: result?.requiresOpenaiAuth === true
  };
}

function projectWindow(value) {
  if (!value || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) return null;
  return { usedPercent: value.usedPercent, minutes: integer(value.windowDurationMins), resetsAt: integer(value.resetsAt) };
}

function projectLimits(result, now = Date.now()) {
  const entries = result?.rateLimitsByLimitId;
  const buckets = entries && typeof entries === "object" && !Array.isArray(entries)
    ? Object.entries(entries).slice(0, 20) : [];
  if (!buckets.length && result?.rateLimits) buckets.push(["", result.rateLimits]);
  return {
    observedAt: now,
    ordinaryAllowed: typeof result?.ordinaryUsageAllowed === "boolean" ? result.ordinaryUsageAllowed : null,
    buckets: buckets.map(([key, value]) => ({
      id: label(value?.limitId) || label(key),
      name: label(value?.limitName) || label(value?.normalModelSlug) || label(key) || "Account",
      primary: projectWindow(value?.primary),
      secondary: projectWindow(value?.secondary)
    })).filter(bucket => bucket.primary || bucket.secondary)
  };
}

function projectTokenUsage(value) {
  const total = integer(value?.total?.totalTokens);
  const last = integer(value?.last?.totalTokens);
  const contextWindow = integer(value?.modelContextWindow);
  return total === null && last === null && contextWindow === null ? null : { total, last, contextWindow };
}

// Bounded macOS assertion, renewed only while the owning host reports work.
// Inject platform, spawn, and timers for tests; no shell or user input.
function createTurnKeepAwake({ platform = process.platform, pid = process.pid,
  spawn = require("node:child_process").spawn, schedule = setTimeout, cancel = clearTimeout } = {}) {
  let active = false, disposed = false, child, timer;
  function stop() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
    const previous = child;
    child = undefined;
    try { previous?.kill(); } catch { /* The assertion is time bounded. */ }
  }
  function refresh() {
    if (disposed || !active || !["darwin", "win32"].includes(platform)) { stop(); return; }
    if (timer !== undefined) return;
    try {
      const spawned = platform === "win32" ? spawnWindowsAwake(spawn) :
        spawn("/usr/bin/caffeinate", ["-d", "-i", "-u", "-t", "30", "-w", String(pid)], { stdio: "ignore" });
      child = spawned;
      const ended = () => { if (child === spawned) child = undefined; };
      spawned.on("error", ended);
      spawned.on("exit", ended);
    } catch { /* Retry at the next bounded renewal. */ }
    timer = schedule(() => { stop(); refresh(); }, 20000);
    timer?.unref?.();
  }
  return {
    update(value) { active = value === true; refresh(); },
    dispose() { disposed = true; active = false; stop(); }
  };
}

module.exports = { projectAccount, projectLimits, projectTokenUsage, createTurnKeepAwake };
