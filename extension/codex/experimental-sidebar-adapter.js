"use strict";

// Local extension-host boundary. Do not forward arbitrary RPC methods, command
// names, transcripts, credentials, or permission overrides from callers.
const { createRoute, routeRequest } = require("./experimental-sidebar-routing");
const PREFIX = "sweetiebot.celestai.";
const validThreadId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);

function registerConversationAdapter(vscode, context, backend, transport = { createRoute, routeRequest }) {
  const routes = new Map();
  const revoke = id => { routes.get(id)?.close?.(); routes.delete(id); };
  const revokeAll = () => { for (const id of routes.keys()) revoke(id); };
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
  register("createRoute", async options => {
    const id = options.threadId;
    if (!validThreadId(id) || !backend.canRoute(id)) return { status: "unavailable" };
    const target = backend.sessions().find(session => session.threadId === id);
    if (!target) return { status: "unavailable" };
    const prior = routes.get(id);
    if (prior && !prior.closed) return { status: "already-enabled" };
    const reservation = {};
    routes.set(id, reservation);
    try {
      const answer = await vscode.window.showWarningMessage("Allow direct read-only prompts to this CelestAI thread from another local window for one hour?", { modal: true, detail: "Workspace: " + options.cwd + "\nThread: " + id + "\nOnly share the returned capability with your trusted dispatcher. Prompts can cause Codex to read files and run sandboxed commands. The route cannot grant write access, export transcripts, or directly invoke RPCs." }, "Allow local route");
      if (answer !== "Allow local route" || routes.get(id) !== reservation || !allowed(options) || !backend.canRoute(id)) return { status: "unavailable" };
      const route = await transport.createRoute({ cwd: options.cwd, threadId: id }, {
        available: () => allowed(options) && routes.has(id) && backend.canRoute(id),
        status: () => ({ status: "ok", session: backend.sessions().find(s => s.threadId === id) }),
        send: text => backend.send(id, text)
      });
      if (routes.get(id) !== reservation || !allowed(options) || !backend.canRoute(id)) { route.close(); return { status: "unavailable" }; }
      routes.set(id, route);
      return { status: "ok", route: route.handle };
    } catch { return { status: "unavailable" }; }
    finally { if (routes.get(id) === reservation) routes.delete(id); }
  });
  register("revokeRoute", options => { revoke(options.threadId); return { status: "ok" }; });
  for (const [name, type] of [["sendRoute", "send"], ["routeStatus", "status"]]) {
    context.subscriptions.push(vscode.commands.registerCommand(PREFIX + name, options => {
      if (!vscode.workspace.isTrusted || vscode.env.remoteName || !options || typeof options !== "object") return invalid();
      return transport.routeRequest(options.route, type, options.text);
    }));
  }
  register("cancel", options => {
    if (typeof options.threadId !== "string" || typeof options.turnId !== "string" || !options.threadId || !options.turnId) return { status: "invalid" };
    return backend.cancel(options.threadId, options.turnId);
  });
  context.subscriptions.push({ dispose: revokeAll });
  return { revoke, revokeAll };
}

module.exports = { registerConversationAdapter, validThreadId };
