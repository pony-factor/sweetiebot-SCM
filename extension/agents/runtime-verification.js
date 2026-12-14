"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const MAX_FILES = 20000, MAX_BYTES = 1024 * 1024 * 1024;
const safePart = part => /^[A-Za-z0-9@._+-]{1,200}$/.test(part) && part !== "." && part !== "..";
const safeRelative = name => typeof name === "string" && name.length <= 1024 &&
  name.split("/").every(safePart);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const exactVersion = value => typeof value === "string" && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(value);

// The policy is supplied by reviewed host code, never by the staged runtime,
// workspace, webview, local package.json, or a user-generated manifest.
function reviewedInventory(provider, platform, arch, policy) {
  if (!["claude", "antigravity"].includes(provider) ||
      !policy || policy.provider !== provider || policy.platform !== platform ||
      policy.arch !== arch || !exactVersion(policy.version) ||
      !Array.isArray(policy.files) || !policy.files.length || policy.files.length > MAX_FILES)
    return null;
  const entry = provider === "claude" ?
    "node_modules/@anthropic-ai/claude-agent-sdk/package.json" :
    platform === "win32" ? "agy.exe" : "agy";
  const expected = new Map(), folded = new Set();
  let bytes = 0;
  for (const file of policy.files) {
    if (!safeRelative(file?.path) || !digest(file.sha256) || !Number.isSafeInteger(file.size) ||
        file.size < 0 || file.size > MAX_BYTES || expected.has(file.path) ||
        folded.has(file.path.toLowerCase()) || (bytes += file.size) > MAX_BYTES) return null;
    expected.set(file.path, { size: file.size, sha256: file.sha256 });
    folded.add(file.path.toLowerCase());
  }
  if (!expected.has(entry)) return null;
  return { expected, version: policy.version };
}

// Hash only a regular file matching the already inspected identity and size.
// The result is a point-in-time inventory check, not an execution authorization.
function hashRegular(file, inspected, io = fs) {
  const fd = io.openSync(file, io.constants.O_RDONLY | (io.constants.O_NOFOLLOW || 0) |
    (io.constants.O_NONBLOCK || 0));
  try {
    const same = stat => stat.isFile() && stat.nlink === 1 && stat.dev === inspected.dev &&
      stat.ino === inspected.ino && stat.size === inspected.size &&
      stat.mtimeMs === inspected.mtimeMs && stat.ctimeMs === inspected.ctimeMs;
    if (!same(io.fstatSync(fd))) throw Error("File changed");
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(65536);
    let remaining = inspected.size;
    while (remaining > 0) {
      const read = io.readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (!read) throw Error("Short read");
      hash.update(buffer.subarray(0, read));
      remaining -= read;
    }
    if (io.readSync(fd, buffer, 0, 1, null) !== 0 || !same(io.fstatSync(fd))) throw Error("File changed");
    return hash.digest("hex");
  } finally { io.closeSync(fd); }
}

// Invoke only from an explicit maintenance operation, not startup or picker
// rendering. No loader or process launch uses this result.
function verifyRuntimeInventory({ provider, root, policy, platform = process.platform,
  arch = process.arch, io = fs, hashFile = hashRegular } = {}) {
  const reviewed = reviewedInventory(provider, platform, arch, policy);
  if (!reviewed) return { status: "not-reviewed" };
  if (typeof root !== "string" || !path.isAbsolute(root)) return { status: "not-configured" };
  const { expected, version } = reviewed;
  const permittedDirs = new Set([""]);
  for (const name of expected.keys()) {
    const parts = name.split("/");
    for (let index = 1; index < parts.length; index++) permittedDirs.add(parts.slice(0, index).join("/"));
  }
  const seen = new Set(), stack = [{ relative: "", directory: path.join(root, "agent-runtimes", provider) }];
  const directory = file => { const info = io.lstatSync(file); return info.isDirectory() && !info.isSymbolicLink(); };
  try {
    if (!directory(root) || !directory(path.join(root, "agent-runtimes"))) return { status: "unverified" };
    while (stack.length) {
      const { relative, directory: current } = stack.pop();
      if (!directory(current)) return { status: "unverified" };
      const entries = io.readdirSync(current);
      if (entries.length > MAX_FILES) return { status: "unverified" };
      for (const name of entries) {
        if (!safePart(name)) return { status: "unverified" };
        const rel = relative ? relative + "/" + name : name;
        const file = path.join(current, name);
        const info = io.lstatSync(file);
        if (info.isSymbolicLink()) return { status: "unverified" };
        if (info.isDirectory() && permittedDirs.has(rel) && !expected.has(rel)) {
          stack.push({ relative: rel, directory: file });
        } else if (info.isFile() && info.nlink === 1 && expected.has(rel) && !seen.has(rel)) {
          const pin = expected.get(rel);
          if (info.size !== pin.size || hashFile(file, info, io) !== pin.sha256) return { status: "integrity-mismatch" };
          seen.add(rel);
        } else return { status: "inventory-mismatch" };
      }
    }
    if (seen.size !== expected.size) return { status: "inventory-mismatch" };
    return { status: "inventory-verified", version, files: seen.size };
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "unverified" };
  }
}

module.exports = { reviewedInventory, verifyRuntimeInventory };
