"use strict";

const { randomUUID } = require("node:crypto");
const { createSessionLifecycle } = require("../agents/contract");

// The existing host verifies the account and thread/worktree before constructing
// this bridge. Codex does not expose a stable verified account ID in its current
// projection. Scope to this authenticated connection only; never persist it or
// use it as evidence of account identity across reconnects.
function createCodexLifecycle(cwd, threadId, makeId = randomUUID) {
  const identity = { provider: "codex", accountScope: makeId(), cwd, sessionId: threadId };
  const lifecycle = createSessionLifecycle(identity, { streamText: true, cancel: true });
  let requestId = null, turnId = null, sequence = 0;
  const matches = id => typeof id === "string" && id === turnId && requestId !== null;
  const receive = (type, payload) => lifecycle.receive({
    identity, requestId, sequence: ++sequence, type, ...payload
  });

  return Object.freeze({
    reserve() {
      const id = makeId();
      if (!lifecycle.reserve(id)) return false;
      requestId = id;
      turnId = null;
      sequence = 0;
      return true;
    },
    admit(id) {
      if (typeof id !== "string" || !id || turnId !== null || !requestId ||
          lifecycle.admit(requestId, identity) === null) return false;
      turnId = id;
      return true;
    },
    text(id, delta) {
      if (!matches(id) || typeof delta !== "string") return false;
      // Wire deltas can exceed the shared event size bound. Preserve the
      // existing renderer behavior by normalizing in bounded pieces.
      for (let offset = 0; offset < delta.length; offset += 100000) {
        if (!receive("text", { text: delta.slice(offset, offset + 100000) })) return false;
      }
      return true;
    },
    complete(id, status) {
      if (!matches(id) || !receive("terminal", { status })) return false;
      requestId = null;
      turnId = null;
      return true;
    },
    cancel(id) {
      return matches(id) && lifecycle.requestCancel(requestId, identity);
    },
    disconnect() { lifecycle.disconnect(); },
    state() { return lifecycle.snapshot().state; }
  });
}

module.exports = { createCodexLifecycle };
