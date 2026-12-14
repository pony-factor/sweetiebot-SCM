"use strict";

const { sessionIdentity, sessionKey } = require("./contract");
const PREFIX = "sweetiebot.agents.receipt.v1:";
const TERMINAL = ["completed", "failed", "interrupted"];
const MAX_TURNS = 4096;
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
  // Retain every admitted request ID. Only an explicitly reconciled,
  // successfully completed predecessor can authorize a new reservation.
  // The same storage key prevents an older v1-only reader from replaying v2.
  const project = (value, identity) => {
    if (!value || sessionKey(value.identity) !== sessionKey(identity)) return null;
    const turns = value.version === 1 ? [{ requestId: value.requestId, status: value.status }] :
      value.version === 2 ? value.turns : null;
    if (!Array.isArray(turns) || !turns.length || turns.length > MAX_TURNS) return null;
    const seen = new Set(), result = [];
    for (const [index, turn] of turns.entries()) {
      if (!turn || !validId(turn.requestId) || seen.has(turn.requestId) ||
          !["reserved", ...TERMINAL].includes(turn.status) ||
          (index < turns.length - 1 && turn.status !== "completed")) return null;
      seen.add(turn.requestId);
      result.push({ requestId: turn.requestId, status: turn.status });
    }
    return result;
  };
  function read(raw) {
    const identity = scope(raw);
    if (!identity) return { status: "unavailable" };
    const key = keyFor(identity);
    if (pending.has(key) || poisoned.has(key)) return { status: "uncertain" };
    try {
      const value = storage.get(key);
      if (value === undefined) return { status: "empty" };
      const receipt = project(value, identity)?.at(-1);
      if (!receipt) return { status: "uncertain" };
      return { requestId: receipt.requestId, status: receipt.status === "reserved" ? "uncertain" : receipt.status };
    } catch { return { status: "uncertain" }; }
  }
  async function change(raw, requestId, status, predecessor) {
    const identity = scope(raw);
    if (!identity || !validId(requestId)) return false;
    const key = keyFor(identity);
    if (pending.has(key) || poisoned.has(key)) return false;
    pending.add(key);
    try {
      const value = storage.get(key);
      let turns = value === undefined ? [] : project(value, identity);
      if (!turns) return false;
      const prior = turns.at(-1);
      if (status === "reserved") {
        if (predecessor === undefined) {
          // The existing single-turn API remains single-use.
          if (turns.length) return false;
        } else if (!validId(predecessor) || prior?.requestId !== predecessor ||
            prior.status !== "completed" || turns.length >= MAX_TURNS ||
            turns.some(turn => turn.requestId === requestId)) return false;
        turns.push({ requestId, status });
      } else {
        if (!prior || prior.requestId !== requestId || prior.status !== "reserved") return false;
        turns[turns.length - 1] = { requestId, status };
      }
      if (authorized(identity) !== true) return false;
      const record = turns.length === 1 ? { version: 1, identity, requestId, status } :
        { version: 2, identity, turns };
      await storage.update(key, record);
      const saved = project(storage.get(key), identity);
      if (!saved || JSON.stringify(saved) !== JSON.stringify(turns)) {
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
    // Only the reviewed host may call this after separately verifying that
    // the provider session still belongs to this account and worktree.
    reserveNext(identity, requestId, completedRequestId) {
      return validId(completedRequestId) ? change(identity, requestId, "reserved", completedRequestId) : Promise.resolve(false);
    },
    complete(identity, requestId, status) {
      return TERMINAL.includes(status) ? change(identity, requestId, status) : Promise.resolve(false);
    }
  });
}

module.exports = { createReceiptStore };
