"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { claimThread } = require("../../extension/codex/experimental-sidebar-ownership");

async function tryOtherProcess(storage, threadId) {
  const program = 'const { claimThread } = require(process.argv[1]); claimThread(process.argv[2], process.argv[3]).then(async release => { await release(); console.log("claimed"); }, error => { console.log(error.message); process.exitCode = 2; });';
  const child = spawn(process.execPath, ["-e", program, require.resolve("../../extension/codex/experimental-sidebar-ownership"), storage, threadId], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => output += chunk);
  child.stderr.on("data", chunk => errors += chunk);
  const [code] = await once(child, "close");
  return { code, output, errors };
}

async function main() {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "celestai-ownership-test-"));
  try {
    const simultaneous = await Promise.allSettled([claimThread(storage, "thread-a"), claimThread(storage, "thread-a")]);
    const owners = simultaneous.filter(result => result.status === "fulfilled");
    assert.equal(owners.length, 1);
    assert.equal(simultaneous.filter(result => result.status === "rejected").length, 1);
    const release = owners[0].value;
    try {
      const conflict = await tryOtherProcess(storage, "thread-a");
      assert.equal(conflict.code, 2, conflict.errors);
      assert.match(conflict.output, /owned by another Sweetiebot connection/);
      const independent = await tryOtherProcess(storage, "thread-b");
      assert.equal(independent.code, 0, independent.errors);
      assert.match(independent.output, /claimed/);
    } finally { await release(); }
    await release();
    const recovered = await tryOtherProcess(storage, "thread-a");
    assert.equal(recovered.code, 0, recovered.errors);
    assert.match(recovered.output, /claimed/);
    await assert.rejects(claimThread(storage, "../outside"), /ownership unavailable/);
  } finally { await fs.rm(storage, { recursive: true, force: true }); }
  console.log("Standalone Codex thread ownership regression checks passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
