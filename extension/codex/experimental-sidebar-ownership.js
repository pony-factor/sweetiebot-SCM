"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");

// Cooperative ownership across extension hosts sharing the same VS Code
// extension storage. Do not reclaim an abandoned lock automatically: a child
// App Server might outlive its extension host.
async function claimThread(storage, threadId, io = fs) {
  if (!storage || typeof threadId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(threadId)) throw Error("Thread ownership unavailable");
  const root = path.join(storage, "celestai-thread-owners");
  await io.mkdir(root, { recursive: true, mode: 0o700 });
  const digest = createHash("sha256").update(threadId).digest("hex");
  const directory = path.join(root, digest);
  try { await io.mkdir(directory, { mode: 0o700 }); }
  catch (error) {
    if (error.code === "EEXIST") throw Error("Thread is owned by another Sweetiebot connection or has an abandoned ownership record. Close the owning connection first.");
    throw Error("Could not verify exclusive Sweetiebot thread ownership");
  }
  let released = false;
  return async function release() {
    if (released) return;
    released = true;
    await io.rmdir(directory);
  };
}

module.exports = { claimThread };
