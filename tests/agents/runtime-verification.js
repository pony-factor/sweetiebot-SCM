"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { reviewedInventory, verifyRuntimeInventory } = require("../../extension/agents/runtime-verification");
const root = path.resolve("fixture-storage");
const base = path.join(root, "agent-runtimes", "antigravity");
const sha = "a".repeat(64), other = "b".repeat(64);
const policy = { provider: "antigravity", platform: "linux", arch: "arm64", version: "1.2.3",
  files: [{ path: "agy", size: 3, sha256: sha }, { path: "lib/data", size: 1, sha256: other }] };
const dir = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
const file = (size, nlink = 1) => ({ size, nlink, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false });
const entries = new Map([[root, dir], [path.join(root, "agent-runtimes"), dir], [base, dir],
  [path.join(base, "agy"), file(3)], [path.join(base, "lib"), dir], [path.join(base, "lib/data"), file(1)]]);
let reads = 0;
const io = {
  lstatSync(name) { if (!entries.has(name)) throw Object.assign(Error("missing"), { code: "ENOENT" }); return entries.get(name); },
  readdirSync(name) { return [...entries.keys()].filter(p => path.dirname(p) === name).map(p => path.basename(p)); }
};
const options = { provider: "antigravity", root, platform: "linux", arch: "arm64", policy, io,
  hashFile(name) { reads++; return name === path.join(base, "agy") ? sha : other; } };
assert.equal(verifyRuntimeInventory({ ...options, policy: null }).status, "not-reviewed");
assert.equal(verifyRuntimeInventory({ ...options, arch: "x64" }).status, "not-reviewed");
assert.equal(verifyRuntimeInventory({ ...options, root: "relative" }).status, "not-configured");
assert.equal(reads, 0);
assert.deepEqual(verifyRuntimeInventory(options), { status: "inventory-verified", version: "1.2.3", files: 2 });
assert.equal(reads, 2);
for (const invalid of ["../escape", "/absolute", "lib/../agy", "lib\\data", "lib//data"]) {
  assert.equal(reviewedInventory("antigravity", "linux", "arm64", { ...policy, files: [...policy.files, { path: invalid, size: 1, sha256: sha }] }), null);
}
assert.equal(reviewedInventory("antigravity", "linux", "arm64", { ...policy, version: "^1.2.3" }), null);
assert.equal(reviewedInventory("antigravity", "linux", "arm64", { ...policy, files: [...policy.files, { path: "AGY", size: 3, sha256: sha }] }), null);
assert.equal(verifyRuntimeInventory({ ...options, hashFile: () => other }).status, "integrity-mismatch");
entries.set(path.join(base, "agy"), file(4));
assert.equal(verifyRuntimeInventory(options).status, "integrity-mismatch");
entries.set(path.join(base, "agy"), file(3, 2));
assert.equal(verifyRuntimeInventory(options).status, "inventory-mismatch");
entries.set(path.join(base, "agy"), { ...file(3), isSymbolicLink: () => true });
assert.equal(verifyRuntimeInventory(options).status, "unverified");
entries.set(path.join(base, "agy"), file(3));
entries.set(path.join(base, "extra"), file(3));
assert.equal(verifyRuntimeInventory(options).status, "inventory-mismatch");
entries.delete(path.join(base, "extra"));
entries.delete(path.join(base, "lib/data"));
assert.equal(verifyRuntimeInventory(options).status, "inventory-mismatch");
entries.set(path.join(base, "lib/data"), file(1));
assert.equal(verifyRuntimeInventory(options).status, "inventory-verified");
