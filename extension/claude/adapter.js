"use strict";

const { randomUUID } = require("node:crypto");
const { createSessionLifecycle, sessionIdentity, sessionKey } = require("../agents/contract");
const { textOnlyOptions, validInit, singlePrompt } = require("./transport");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_OUTPUT = 250000;

// This adapter deliberately has no default runtime loader. The extension
// host must supply a reviewed, isolated SDK worker and a native consent check.
// SDK option checks and init metadata cannot establish OS isolation or prove
// that managed hooks did not run during startup. No production host registers
// this adapter until that preflight is implemented and independently verified.
function createClaudeAdapter({ prepareRuntime, authorized, onEvent, receipts, makeId = randomUUID } = {}) {
  let active = null, closed = false;
  const available = () => !closed && typeof prepareRuntime === "function" &&
    typeof authorized === "function" && typeof onEvent === "function" &&
    typeof receipts?.read === "function" && typeof receipts?.reserve === "function" && typeof receipts?.complete === "function";
  const discover = () => ({
    provider: "claude", available: false,
    reason: "Live Claude SDK runtime, version, and isolation have not been verified.",
    capabilities: { streamText: true, cancel: true, resume: false, models: false,
      effort: false, attachments: false, approvals: false, usage: false }
  });

  async function submit(scope, requestId, text, model) {
    const identity = sessionIdentity(scope);
    if (!available() || active || identity?.provider !== "claude" || !UUID.test(identity.sessionId) ||
        typeof requestId !== "string" || !UUID.test(requestId) || typeof text !== "string" ||
        !text.trim() || text.length > 100000 || authorized(identity) !== true) return { status: "not-admitted" };
    if (model !== undefined && (typeof model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,255}$/.test(model)))
      return { status: "not-admitted" };
    if (receipts.read(identity).status !== "empty") return { status: "not-admitted" };
    const lifecycle = createSessionLifecycle(identity, { streamText: true, cancel: true });
    if (!lifecycle.reserve(requestId)) return { status: "not-admitted" };
    const entry = active = { identity, requestId, lifecycle, controller: new AbortController() };
    let runtime, stream, sequence = 0, chars = 0, initialized = false, terminal = null, started = false;
    const current = () => active === entry && !closed && authorized(identity) === true;
    const emit = (type, payload) => {
      if (!current()) throw Error("Claude ownership changed");
      const event = lifecycle.receive({ identity, requestId, sequence: ++sequence, type, ...payload });
      if (!event) throw Error("Claude event correlation failed");
      onEvent(event);
    };
    try {
      // The trusted host must establish the credential, pinned SDK/CLI,
      // isolated cwd, and effective policy before returning this handle.
      runtime = await prepareRuntime(identity);
      if (!current() || entry.controller.signal.aborted || !runtime ||
          runtime.accountScope !== identity.accountScope ||
          typeof runtime.query !== "function" || typeof runtime.dispose !== "function" ||
          typeof runtime.cwd !== "string" || runtime.cwd === identity.cwd ||
          typeof runtime.cliVersion !== "string" || !runtime.cliVersion ||
          typeof runtime.env?.ANTHROPIC_API_KEY !== "string" || !runtime.env.ANTHROPIC_API_KEY) {
        lifecycle.reject(requestId, identity);
        return { status: "not-admitted" };
      }
      // The reviewed host supplies account-scoped SDK model discovery.
      if (model !== undefined) {
        if (typeof runtime.supportedModels !== "function") return { status: "not-admitted" };
        const models = await runtime.supportedModels();
        if (!current() || entry.controller.signal.aborted || !Array.isArray(models) || models.length > 256 ||
            models.filter(item => item?.value === model).length !== 1) return { status: "not-admitted" };
      }
      // Reserve one query and one input message. Never forward a raw SDK
      // option object, provider transcript, command, or attachment from UI.
      if (!await receipts.reserve(identity, requestId) || !current() || entry.controller.signal.aborted)
        return { status: "not-admitted" };
      started = true;
      stream = runtime.query({ prompt: singlePrompt(text, requestId),
        options: textOnlyOptions(runtime, identity.sessionId, entry.controller, model) });
      for await (const message of stream) {
        if (!current()) throw Error("Claude ownership changed");
        if (terminal) throw Error("Unexpected message after Claude result");
        if (!initialized) {
          if (!validInit(message, runtime, identity.sessionId, model)) throw Error("Unverified Claude initialization");
          initialized = true;
          if (lifecycle.admit(requestId, identity) === null) throw Error("Claude admission failed");
          continue;
        }
        if (message?.session_id !== identity.sessionId || message.parent_tool_use_id != null)
          throw Error("Unexpected Claude session");
        if (message.type === "stream_event") {
          const event = message.event;
          if (event?.type === "content_block_start" && !["text", "thinking", "redacted_thinking"].includes(event.content_block?.type))
            throw Error("Unexpected Claude tool activity");
          if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
            const delta = event.delta.text;
            if (typeof delta !== "string" || delta.length > 100000 || (chars += delta.length) > MAX_OUTPUT)
              throw Error("Claude output limit exceeded");
            if (delta) emit("text", { text: delta });
          }
        } else if (message.type === "assistant") {
          if (!Array.isArray(message.message?.content) || message.message.content.some(block =>
              !["text", "thinking", "redacted_thinking"].includes(block?.type)))
            throw Error("Unexpected Claude assistant content");
          // Streaming is authoritative. Do not duplicate full assistant text.
        } else if (message.type === "result") {
          if (message.subtype === "success" && message.is_error === false &&
              Array.isArray(message.permission_denials) && message.permission_denials.length === 0 &&
              !message.deferred_tool_use && !message.local_command && (message.queued_turn_count ?? 0) === 0) {
            if (!chars && typeof message.result === "string" && message.result.length <= 100000 && message.result)
              emit("text", { text: message.result });
            terminal = "completed";
          } else {
            // An SDK error or abort receipt does not prove the query stopped.
            throw Error("Claude result requires reconciliation");
          }
        } else if (message.type !== "user") {
          throw Error("Unrecognized Claude event");
        }
      }
      // Wait for the iterator to finish and the worker to dispose before
      // marking completion. A cancel acknowledgment is never terminal.
      if (!terminal || !current()) throw Error("Claude terminal state unavailable");
      await runtime.dispose();
      runtime = null;
      if (!current() || !await receipts.complete(identity, requestId, terminal) || !current())
        throw Error("Claude terminal receipt unavailable");
      emit("terminal", { status: terminal });
      closed = true; // No transcript persistence or resume in this adapter.
      return { status: "completed", requestId };
    } catch {
      entry.controller.abort();
      if (started) {
        lifecycle.deliveryUncertain(requestId, identity);
        closed = true;
        return { status: "uncertain", requestId };
      }
      lifecycle.reject(requestId, identity);
      return { status: "not-admitted" };
    } finally {
      if (runtime) {
        try { await runtime.dispose(); } catch { closed = true; }
      }
      if (active === entry) active = null;
    }
  }

  return Object.freeze({
    discover,
    submit,
    cancel(scope, requestId) {
      const entry = active;
      if (!entry || closed || authorized(entry.identity) !== true || requestId !== entry.requestId ||
          sessionKey(scope) !== sessionKey(entry.identity) || !entry.lifecycle.requestCancel(requestId, scope)) return { status: "not-admitted" };
      entry.controller.abort();
      return { status: "requested" };
    },
    close() {
      closed = true;
      active?.controller.abort();
    }
  });
}

module.exports = { createClaudeAdapter };
