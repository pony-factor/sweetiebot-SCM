"use strict";

// A provider adapter must verify the account and canonical worktree before
// constructing this identity. This module does not authenticate a provider.
const PROVIDER_IDS = Object.freeze(["codex", "claude", "antigravity"]);

function validId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x20\x7f]/.test(value);
}

function sessionIdentity(value) {
  if (!value || !PROVIDER_IDS.includes(value.provider) || !validId(value.accountScope) ||
      !validId(value.sessionId) || typeof value.cwd !== "string" || value.cwd.length > 4096 ||
      !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value.cwd) || /[\x00-\x1f\x7f]/.test(value.cwd)) return null;
  return Object.freeze({ provider: value.provider, accountScope: value.accountScope, cwd: value.cwd, sessionId: value.sessionId });
}

function sessionKey(value) {
  const identity = sessionIdentity(value);
  return identity ? JSON.stringify([identity.provider, identity.accountScope, identity.cwd, identity.sessionId]) : null;
}

function normalizeCapabilities(value) {
  return Object.freeze(Object.fromEntries(["streamText", "cancel", "resume", "models", "effort", "attachments", "approvals", "usage"].map(key => [key, value?.[key] === true])));
}

function normalizeEvent(value) {
  if (!value || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || !validId(value.requestId)) return null;
  const identity = sessionIdentity(value.identity);
  if (!identity) return null;
  const base = { identity, requestId: value.requestId, sequence: value.sequence, type: value.type };
  if (value.type === "text" && typeof value.text === "string" && value.text.length <= 100000)
    return Object.freeze({ ...base, text: value.text });
  if (value.type === "terminal" && ["completed", "failed", "interrupted"].includes(value.status))
    return Object.freeze({ ...base, status: value.status });
  return null;
}

function createSessionLifecycle(verifiedIdentity, advertised) {
  const identity = sessionIdentity(verifiedIdentity), key = sessionKey(identity);
  if (!identity) throw Error("Verified provider session identity required");
  const capabilities = normalizeCapabilities(advertised);
  const used = new Set();
  let state = "idle", active = null, completion = null;
  const current = (requestId, scope) => active?.id === requestId && sessionKey(scope) === key;
  const snapshot = () => Object.freeze({ identity, capabilities, state, requestId: active?.id || null, completion });
  function uncertain() {
    state = active ? "uncertain" : "disconnected";
    if (active) active.early = [];
  }
  function apply(event) {
    if (event.type === "terminal") {
      completion = Object.freeze({ requestId: event.requestId, status: event.status });
      active = null;
      state = "idle";
    }
    return event;
  }
  return Object.freeze({
    snapshot,
    reserve(requestId) {
      if (state !== "idle" || !validId(requestId) || used.has(requestId) || used.size >= 4096) return false;
      used.add(requestId);
      active = { id: requestId, sequence: 0, early: [], chars: 0, terminal: false };
      state = "submitting";
      return true;
    },
    admit(requestId, scope) {
      if (state !== "submitting" || !current(requestId, scope)) return null;
      state = "running";
      const early = active.early;
      active.early = [];
      for (const event of early) apply(event);
      return early;
    },
    reject(requestId, scope) {
      if (state !== "submitting" || !current(requestId, scope)) return false;
      if (active.sequence) { uncertain(); return false; }
      active = null;
      state = "idle";
      return true;
    },
    receive(raw) {
      const event = normalizeEvent(raw);
      if (!event || !["submitting", "running", "canceling"].includes(state) ||
          !current(event.requestId, event.identity) || active.terminal || event.sequence <= active.sequence ||
          (event.type === "text" && !capabilities.streamText)) return null;
      // Adapters assign contiguous sequence numbers after normalizing their wire events.
      // A gap is not safe to skip: the missing event might be terminal.
      if (event.sequence !== active.sequence + 1) { uncertain(); return null; }
      active.sequence = event.sequence;
      active.terminal = event.type === "terminal";
      if (state !== "submitting") return apply(event);
      active.chars += event.type === "text" ? event.text.length : 0;
      if (active.early.length >= 256 || active.chars > 250000) { uncertain(); return null; }
      active.early.push(event);
      return null;
    },
    requestCancel(requestId, scope) {
      if (!capabilities.cancel || state !== "running" || !current(requestId, scope)) return false;
      state = "canceling";
      return true;
    },
    deliveryUncertain(requestId, scope) {
      if (!current(requestId, scope) || !["submitting", "running", "canceling"].includes(state)) return false;
      uncertain();
      return true;
    },
    disconnect() {
      uncertain();
    }
  });
}

module.exports = { PROVIDER_IDS, sessionIdentity, sessionKey, normalizeCapabilities, normalizeEvent, createSessionLifecycle };
