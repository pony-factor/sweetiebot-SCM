"use strict";
const assert = require("node:assert/strict");
const { createRuntimeSetup } = require("../../extension/agents/runtime-setup");
async function main() {
  let cwd = "/work", answer, confirms = 0, inspections = 0, verifies = 0, reports = [];
  const options = {
    workspace: () => cwd, root: "/fixture", platform: "linux", arch: "arm64",
    confirm: async () => { confirms++; return typeof answer === "function" ? answer() : answer; },
    report: async (message, options) => reports.push([message, options.detail]),
    inspect: () => { inspections++; return "present-unverified"; },
    verify: () => { verifies++; return { status: "inventory-verified" }; }
  };
  const review = createRuntimeSetup(options);
  assert.equal(confirms, 0);
  assert.equal((await review("unknown")).status, "unavailable");
  assert.equal((await review("claude")).status, "cancelled");
  assert.equal(inspections, 0);
  answer = "Review runtime setup";
  assert.equal((await review("claude")).status, "not-reviewed");
  assert.equal(inspections, 1);
  assert.equal(verifies, 0);
  assert.match(reports[0][1], /0\.3\.346/);
  assert.match(reports[0][1], /remains disabled/);
  answer = () => { cwd = "/other"; return "Review runtime setup"; };
  assert.equal((await review("antigravity")).status, "cancelled");
  assert.equal(inspections, 1);
  cwd = null;
  assert.equal((await review("claude")).status, "unavailable");
  cwd = "/work";
  let resolve;
  answer = () => new Promise(done => { resolve = done; });
  const pending = review("claude");
  assert.equal((await review("antigravity")).status, "unavailable");
  resolve(undefined);
  assert.equal((await pending).status, "cancelled");
  answer = "Review runtime setup";
  const approved = createRuntimeSetup({ ...options, policyFor: () => ({ fixture: true }) });
  assert.equal((await approved("antigravity")).status, "inventory-verified");
  assert.equal(verifies, 1);
  assert.match(reports.at(-1)[1], /remains disabled/);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
