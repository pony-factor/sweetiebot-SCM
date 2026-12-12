"use strict";

// Local extension-host boundary. Do not forward arbitrary RPC methods, command
// names, transcripts, credentials, or permission overrides from callers.
const PREFIX = "sweetiebot.celestai.";
const validThreadId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);

function registerConversationAdapter(vscode, context, backend) {
  const allowed = options => {
    const cwd = backend.workspace();
    return Boolean(cwd && options && typeof options === "object" && options.cwd === cwd);
  };
  const invalid = () => ({ status: "unavailable", reason: "Expected the exact trusted local workspace in this window." });
  const register = (name, handler) => {
    context.subscriptions.push(vscode.commands.registerCommand(PREFIX + name, async options => {
      if (!allowed(options)) return invalid();
      return handler(options);
    }));
  };
  register("sessions", () => ({ status: "ok", sessions: backend.sessions() }));
  register("open", options => {
    if (options.threadId !== undefined && !validThreadId(options.threadId)) return { status: "invalid" };
    return backend.open(options.threadId);
  });
  register("send", options => {
    if (typeof options.threadId !== "string" || !options.threadId ||
        typeof options.text !== "string" || !options.text.trim() || options.text.length > 100000) return { status: "invalid" };
    return backend.send(options.threadId, options.text);
  });
  register("cancel", options => {
    if (typeof options.threadId !== "string" || typeof options.turnId !== "string" || !options.threadId || !options.turnId) return { status: "invalid" };
    return backend.cancel(options.threadId, options.turnId);
  });
}

module.exports = { registerConversationAdapter, validThreadId };
