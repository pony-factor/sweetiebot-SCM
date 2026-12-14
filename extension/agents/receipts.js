"use strict";

const { sessionIdentity, sessionKey } = require("./contract");
const PREFIX = "sweetiebot.agents.receipt.v1:";
const TERMINAL = ["completed", "failed", "interrupted"];
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);
// Same-host serialization only. A production host must also establish
// exclusive cross-process ownership and durable storage.
const locks = new WeakMap();

function createReceiptStore({ storage, authorized }) {
  if (!storage || typeof storage.get !== "function" || typeof storage.update !== "function" ||
      typeof authorized !== "function") throw Error("Receipt storage and verified ownership required");
  if (!locks.has(storage)) locks.set(storage, { pending: new Set(), poisoned: new Set() });
  const { pending, poisoned } = locks.get(storage);
  const scope = raw => {
    const identity = sessionIdentity(raw);
    // Stable opaque non-secret account ID, canonical worktree, verified by host.
    return identity && validId(identity.accountScope) && authorized(identity) === true ? identity : null;
  };
  const keyFor = identity => PREFIX + sessionKey(identity);
  const project = (value, identity) => {
    if (!value || value.version !== 1 || sessionKey(value.identity) !== sessionKey(identity) ||
        !validId(value.requestId) || !["reserved", ...TERMINAL].includes(value.status)) return null;
    return { version: 1, identity, requestId: value.requestId, status: value.status };
  };
  function read(raw) {
    const identity = scope(raw);
    if (!identity) return { status: "unavailable" };
    const key = keyFor(identity);
    if (pending.has(key) || poisoned.has(key)) return { status: "uncertain" };
    try {
      const value = storage.get(key);
      if (value === undefined) return { status: "empty" };
      const receipt = project(value, identity);
      if (!receipt) return { status: "uncertain" };
      return { requestId: receipt.requestId, status: receipt.status === "reserved" ? "uncertain" : receipt.status };
    } catch { return { status: "uncertain" }; }
  }
  async function change(raw, requestId, status) {
    const identity = scope(raw);
    if (!identity || !validId(requestId)) return false;
    const key = keyFor(identity);
    if (pending.has(key) || poisoned.has(key)) return false;
    pending.add(key);
    try {
      const value = storage.get(key);
      if (status === "reserved") {
        // Single-use external sessions never overwrite a prior receipt.
        if (value !== undefined) return false;
      } else {
        const prior = project(value, identity);
        if (!prior || prior.requestId !== requestId || prior.status !== "reserved") return false;
      }
      if (authorized(identity) !== true) return false;
      await storage.update(key, { version: 1, identity, requestId, status });
      const saved = project(storage.get(key), identity);
      if (!saved || saved.requestId !== requestId || saved.status !== status) {
        poisoned.add(key);
        return false;
      }
      return authorized(identity) === true;
    } catch {
      // An unsuccessful update may have reached disk. Never replay here.
      poisoned.add(key);
      return false;
    } finally { pending.delete(key); }
  }
  return Object.freeze({
    read,
    reserve: (identity, requestId) => change(identity, requestId, "reserved"),
    complete(identity, requestId, status) {
      return TERMINAL.includes(status) ? change(identity, requestId, status) : Promise.resolve(false);
    }
  });
}

module.exports = { createReceiptStore };
