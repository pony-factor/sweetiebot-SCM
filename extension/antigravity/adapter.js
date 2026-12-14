"use strict";

const { createSessionLifecycle, sessionIdentity, sessionKey } = require("../agents/contract");
const { initializeParams, validSessionId, validInitialize, sessionParams,
  promptParams, modelOption, deniedPermission, textUpdate } = require("./transport");

// Offline-testable ACP v1 bridge. A production host must supply a verified
// isolated, text-only runtime, authenticated account scope, bounded transport
// deadlines, and native opt-in. Client capability flags cannot prevent a CLI
// from using its own tools or inherited configuration. No live loader exists.
function createAntigravityAdapter({ prepareRuntime, authorized, onEvent, receipts } = {}) {
  let active = null, closed = false;
  const capabilities = Object.freeze({ streamText: true, cancel: true, resume: false,
    models: false, effort: false, attachments: false, approvals: false, usage: false });
  const available = () => !closed && typeof prepareRuntime === "function" &&
    typeof authorized === "function" && typeof onEvent === "function" &&
    typeof receipts?.read === "function" && typeof receipts?.reserve === "function" && typeof receipts?.complete === "function";
  const discover = () => ({ provider: "antigravity", available: false, capabilities,
    reason: "Isolated official ACP runtime, account, and effective policy remain unverified." });

  async function submit(scope, requestId, text, model) {
    const identity = sessionIdentity(scope);
    if (!available() || active || identity?.provider !== "antigravity" ||
        !validSessionId(requestId) || typeof text !== "string" ||
        !text.trim() || text.length > 100000 || authorized(identity) !== true)
      return { status: "not-admitted" };
    if (model !== undefined && (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,255}$/.test(model)))
      return { status: "not-admitted" };
    if (receipts.read(identity).status !== "empty") return { status: "not-admitted" };
    const lifecycle = createSessionLifecycle(identity, capabilities);
    if (!lifecycle.reserve(requestId)) return { status: "not-admitted" };
    const entry = active = { identity, requestId, lifecycle, runtime: null,
      serverSession: null, fault: false, phase: "setup", cancelled: false };
    let runtime, sent = false, sequence = 0, chars = 0;
    const current = () => active === entry && !closed && authorized(identity) === true;
    const emit = (type, payload) => {
      if (!current() || entry.fault) throw Error("ACP ownership changed");
      const event = lifecycle.receive({ identity, requestId, sequence: ++sequence, type, ...payload });
      if (!event) throw Error("ACP event correlation failed");
      onEvent(event);
    };
    // Never grant a permission, implement a filesystem/terminal method, or
    // accept arbitrary RPC methods from a provider. Inbound activity outside
    // the expected session/phase invalidates the whole single-use connection.
    const handlers = {
      request(method, params) {
        entry.fault = true;
        if (method === "session/request_permission") return deniedPermission();
        throw Error("Unsupported ACP client request");
      },
      notification(method, params) {
        try {
          if (!current() || entry.fault || method !== "session/update" ||
              entry.phase !== "prompt" || !entry.serverSession) throw Error("Unexpected ACP notification");
          const delta = textUpdate(params, entry.serverSession);
          if (delta) {
            chars += delta.length;
            if (chars > 250000) throw Error("ACP output limit exceeded");
            emit("text", { text: delta });
          }
        } catch { entry.fault = true; }
      }
    };
    const ensureCurrent = () => {
      if (!current() || entry.fault) throw Error("ACP runtime invalidated");
    };
    try {
      runtime = await prepareRuntime(identity, handlers);
      entry.runtime = runtime;
      ensureCurrent();
      if (!runtime || runtime.accountScope !== identity.accountScope ||
          typeof runtime.cwd !== "string" || runtime.cwd === identity.cwd ||
          typeof runtime.agentVersion !== "string" || !/^[0-9A-Za-z.+_-]{1,128}$/.test(runtime.agentVersion) ||
          typeof runtime.request !== "function" || typeof runtime.notify !== "function" ||
          typeof runtime.dispose !== "function") return { status: "not-admitted" };
      const initialized = await runtime.request("initialize", initializeParams());
      ensureCurrent();
      if (!validInitialize(initialized, runtime)) return { status: "not-admitted" };
      let session;
      try { session = await runtime.request("session/new", sessionParams(runtime.cwd)); }
      catch (error) {
        ensureCurrent();
        // Explicit native sign-in is a separate operation; never auto-retry.
        if (error?.code === -32000) return { status: "authentication-required" };
        throw error;
      }
      ensureCurrent();
      if (!validSessionId(session?.sessionId)) return { status: "not-admitted" };
      entry.serverSession = session.sessionId;
      if (model !== undefined) {
        const option = modelOption(session, model);
        if (!option) return { status: "not-admitted" };
        if (option.current !== model) {
          const configured = await runtime.request("session/set_config_option", {
            sessionId: entry.serverSession, configId: option.id, value: model
          });
          ensureCurrent();
          const confirmed = modelOption(configured, model);
          if (!confirmed || confirmed.id !== option.id || confirmed.current !== model) return { status: "not-admitted" };
        }
      }
      if (lifecycle.admit(requestId, identity) === null) throw Error("ACP admission failed");
      if (!await receipts.reserve(identity, requestId)) return { status: "not-admitted" };
      ensureCurrent();
      entry.phase = "prompt";
      sent = true;
      const result = await runtime.request("session/prompt", promptParams(entry.serverSession, text));
      entry.phase = "ending";
      ensureCurrent();
      const status = result?.stopReason === "end_turn" && !entry.cancelled ? "completed" :
        result?.stopReason === "cancelled" && entry.cancelled ? "interrupted" : null;
      if (!status) throw Error("Unverified ACP terminal outcome");
      await runtime.dispose();
      runtime = null;
      ensureCurrent();
      if (!await receipts.complete(identity, requestId, status)) throw Error("ACP terminal receipt unavailable");
      ensureCurrent();
      emit("terminal", { status });
      closed = true; // No resume or reusable wire session in this stage.
      return { status, requestId };
    } catch {
      if (sent) {
        lifecycle.deliveryUncertain(requestId, identity);
        return { status: "uncertain", requestId };
      }
      return { status: "not-admitted" };
    } finally {
      // A prepared runtime is single use, including failed setup. Disposal
      // must close the transport and confirm worker termination.
      closed = true;
      if (runtime) {
        try { await runtime.dispose(); } catch { /* Never resume or replay. */ }
      }
      if (active === entry) active = null;
    }
  }

  return Object.freeze({
    discover,
    submit,
    cancel(scope, requestId) {
      const entry = active;
      if (!entry || entry.phase !== "prompt" || entry.fault || closed ||
          requestId !== entry.requestId || sessionKey(scope) !== sessionKey(entry.identity) ||
          authorized(entry.identity) !== true || !entry.lifecycle.requestCancel(requestId, scope))
        return { status: "not-admitted" };
      entry.cancelled = true;
      try {
        // ACP v1 cancellation is a notification, not a terminal receipt.
        entry.runtime.notify("session/cancel", { sessionId: entry.serverSession });
        return { status: "requested" };
      } catch {
        entry.fault = true;
        return { status: "uncertain" };
      }
    },
    close() {
      closed = true;
      if (active) active.fault = true;
      // Runtime operations must have bounded deadlines; close never implies
      // successful cancellation or confirmed process termination.
    }
  });
}

module.exports = { createAntigravityAdapter };
