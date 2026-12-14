"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createReceiptStore } = require("../../extension/agents/receipts");
const { sessionKey } = require("../../extension/agents/contract");

const claude = { provider: "claude", accountScope: "fixture-account", cwd: "/fixture/claude", sessionId: "same" };
const antigravity = { ...claude, provider: "antigravity", cwd: "/fixture/antigravity" };
const authorized = identity => [claude, antigravity].some(scope => sessionKey(scope) === sessionKey(identity));

// Test-only filesystem storage. The sequential process restart tests neither
// concurrent writers nor power-loss durability and is not a production host.
function store(directory) {
  const file = path.join(directory, "receipts.json");
  const read = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  return createReceiptStore({ authorized, storage: {
    get: key => read()[key],
    async update(key, value) {
      const records = read();
      records[key] = value;
      fs.writeFileSync(file + ".tmp", JSON.stringify(records), { mode: 0o600 });
      fs.renameSync(file + ".tmp", file);
    }
  } });
}

async function main() {
  if (process.argv[2] === "--read") {
    const receipts = store(process.argv[3]);
    assert.deepEqual(receipts.read(claude), { requestId: "request", status: "uncertain" });
    assert.deepEqual(receipts.read(antigravity), { requestId: "second", status: "completed" });
    for (const identity of [claude, antigravity]) {
      assert.equal(await receipts.reserve(identity, "request"), false);
      assert.equal(await receipts.reserve(identity, "another"), false);
      assert.equal(receipts.read({ ...identity, accountScope: "different" }).status, "unavailable");
      assert.equal(receipts.read({ ...identity, cwd: "/different" }).status, "unavailable");
    }
    assert.equal(await receipts.complete(antigravity, "request", "failed"), false);
    assert.equal(await receipts.reserveNext(claude, "next", "request"), false);
    assert.equal(await receipts.reserveNext(antigravity, "next", "request"), false);
    assert.equal(await receipts.reserveNext(antigravity, "request", "second"), false);
    assert.equal(await receipts.reserveNext(antigravity, "second", "second"), false);
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sweetiebot-receipts-"));
  try {
    const receipts = store(directory);
    assert.equal(await receipts.reserve({ ...claude, credential: "fixture-secret" }, "request"), true);
    assert.equal(await receipts.reserve(antigravity, "request"), true);
    assert.equal(await receipts.complete(antigravity, "request", "completed"), true);
    assert.equal(await receipts.reserveNext(antigravity, "second", "request"), true);
    assert.equal(await receipts.complete(antigravity, "second", "completed"), true);
    const before = fs.readFileSync(path.join(directory, "receipts.json"), "utf8");
    assert.equal(before.includes("fixture-secret"), false);
    const child = spawnSync(process.execPath, [__filename, "--read", directory], { encoding: "utf8", timeout: 10000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(fs.readFileSync(path.join(directory, "receipts.json"), "utf8"), before);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
