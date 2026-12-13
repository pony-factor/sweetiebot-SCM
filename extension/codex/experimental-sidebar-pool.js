"use strict";

// Protocol baseline reviewed against the official rust-v0.177.3 schema.
// Unknown versions must use the existing isolated transport until reviewed.
const SUPPORTED_VERSION = "0.177.3";
const validThread = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);
const globalMethods = new Set(["account/read", "config/read", "configRequirements/read", "model/list", "thread/list", "skills/list", "skills/config/write", "plugin/list", "plugin/installed", "config/mcpServer/reload"]);
const threadMethods = new Set(["thread/read", "thread/resume", "thread/turns/list", "turn/start", "turn/interrupt", "mcpServerStatus/list", "mcpServer/oauth/login", "app/list", "app/installed", "app/read"]);
const supported = result => typeof result?.userAgent === "string" &&
  /(?:^|[ /])0\.177\.3(?:$|[\s;)])/.test(result.userAgent) &&
  ["unix", "windows"].includes(result.platformFamily) &&
  typeof result.platformOs === "string";

function createWorkspacePool(makeServer) {
  const pools = new Map();

  function acquire(cwd, onEvent, onExit) {
    let pool = pools.get(cwd);
    if (pool?.stopping || pool?.server.closed) throw Error("Previous shared App Server is still shutting down; reconnect after it exits.");
    if (!pool) {
      pool = { cwd, leases: new Set(), owners: new Map(), agentOwners: new Map(), approvals: new Map(), seenApprovals: new Set(), retired: new Map(), stopping: false };
      const current = pool;
      const finish = (lease, reason) => {
        if (lease.closed) return;
        lease.closed = true;
        lease.onExit(reason);
      };
      pool.finish = finish;
      pool.shutdown = reason => {
        if (pool.stopping) return;
        pool.stopping = true;
        pool.server.close(reason);
      };
      pool.server = makeServer(cwd, message => {
        if (current.stopping) return;
        const { method, params = {}, id } = message;
        if (method === "account/updated") {
          // The host invalidates all tabs; deliver the global event only once.
          if (params.reason === "workspaceRoutingReady") return;
          const first = [...current.leases].find(lease => !lease.closed);
          if (first) first.onEvent(message);
          current.shutdown("Codex account changed; reconnect");
          return;
        }
        if (id === undefined && method === "account/rateLimits/updated") {
          for (const lease of current.leases) if (!lease.closed && lease.ready) lease.onEvent(message);
          return;
        }
        if (id === undefined && !params.threadId && ["skills/changed", "app/list/updated", "mcpServer/startupStatus/updated"].includes(method)) {
          for (const lease of current.leases) if (!lease.closed && lease.ready) lease.onEvent(message);
          return;
        }
        const threadId = params.threadId;
        const ownerLease = current.owners.get(threadId);
        const agentLease = current.agentOwners.get(threadId);
        const lease = ownerLease || agentLease;
        if (ownerLease && ["item/started", "item/completed"].includes(method) && params.item?.type === "collabAgentToolCall") {
          const receiverIds = Array.isArray(params.item.receiverThreadIds) ? params.item.receiverThreadIds : [];
          for (const childId of receiverIds.slice(0, 8)) {
            if (!validThread(childId) || childId === ownerLease.threadId) continue;
            const prior = current.agentOwners.get(childId);
            if (prior && prior !== ownerLease) { current.shutdown("Conflicting shared subagent ownership"); return; }
            current.agentOwners.set(childId, ownerLease);
            ownerLease.agentThreads.add(childId);
          }
        }
        if (method === "thread/closed") {
          const retired = current.retired.get(threadId);
          if (retired) { current.retired.delete(threadId); retired.resolve(); }
          if (ownerLease && !ownerLease.closed) current.shutdown("An owned Codex thread closed; reconnect");
          else if (agentLease) {
            current.agentOwners.delete(threadId);
            agentLease.agentThreads.delete(threadId);
            agentLease.verifiedAgentThreads.delete(threadId);
          }
          return;
        }
        if (agentLease && !ownerLease) {
          if (id !== undefined) {
            if (method === "mcpServer/elicitation/request") current.server.respondRequest(id, { action: "decline", content: null, _meta: null });
            else if (method === "item/tool/requestUserInput") current.server.respondRequest(id, { answers: {} });
            else if (method === "item/permissions/requestApproval") current.server.respondRequest(id, { permissions: {}, scope: "turn" });
            else current.server.respond(id, "decline");
          }
          return;
        }
        if (id !== undefined) {
          // Request IDs belong to the physical connection, not a tab.
          if (!(typeof id === "string" && id.length > 0 && id.length <= 256 || Number.isSafeInteger(id))) { current.shutdown("Invalid shared approval identity"); return; }
          if (current.seenApprovals.has(id)) return;
          if (current.seenApprovals.size >= 4096) { current.shutdown("Shared approval request limit reached"); return; }
          current.seenApprovals.add(id);
          if (!lease || lease.closed || !lease.ready) {
            if (method === "mcpServer/elicitation/request") current.server.respondRequest(id, { action: "decline", content: null, _meta: null });
            else if (method === "item/tool/requestUserInput") current.server.respondRequest(id, { answers: {} });
            else if (method === "item/permissions/requestApproval") current.server.respondRequest(id, { permissions: {}, scope: "turn" });
            else current.server.respond(id, "decline");
            return;
          }
          current.approvals.set(id, lease);
        }
        if (!lease || lease.closed) return;
        if (method === "serverRequest/resolved") {
          if (current.approvals.get(params.requestId) !== lease) return;
          current.approvals.delete(params.requestId);
        }
        if (method === "turn/completed") {
          if (lease.turnId && params.turn?.id === lease.turnId) lease.turnId = null;
          else if (lease.starting && validThread(params.turn?.id)) lease.earlyCompletion = params.turn.id;
        }
        lease.onEvent(message);
      }, reason => {
        current.stopping = true;
        void Promise.resolve(current.server.terminated).then(() => {
          if (pools.get(cwd) === current) pools.delete(cwd);
        });
        for (const lease of current.leases) {
          finish(lease, reason);
          Promise.resolve(current.server.terminated).then(lease.resolve);
        }
        for (const retired of current.retired.values()) Promise.resolve(current.server.terminated).then(retired.resolve);
        current.leases.clear();
        current.owners.clear();
        current.agentOwners.clear();
        current.approvals.clear();
        current.seenApprovals.clear();
        current.retired.clear();
      });
      pools.set(cwd, pool);
      pool.initialized = Promise.resolve().then(async () => {
        const result = await current.server.initialize();
        if (!supported(result)) {
          current.shutdown("Unsupported shared App Server protocol; disable shared mode or use the official Codex pane.");
          throw Error("Shared mode requires reviewed Codex " + SUPPORTED_VERSION + " protocol metadata.");
        }
      });
      // Every lease awaits this same promise; suppress an unhandled rejection if disposed first.
      void pool.initialized.catch(() => {});
    }
    const current = pool;
    let resolve;
    const terminated = new Promise(done => { resolve = done; });
    const lease = { onEvent, onExit, resolve, terminated, closed: false, ready: false, threadId: null, agentThreads: new Set(), verifiedAgentThreads: new Set(), subscribed: false, pending: 0, turnId: null, starting: false };
    current.leases.add(lease);

    const assertOpen = () => {
      if (lease.closed || current.stopping || current.server.closed) throw Error("Shared App Server is disconnected");
    };
    const bind = id => {
      if (!validThread(id) || (lease.threadId && lease.threadId !== id) ||
          (current.owners.has(id) && current.owners.get(id) !== lease) || current.retired.has(id)) {
        current.shutdown("Conflicting shared thread identity");
        throw Error("Conflicting shared thread identity");
      }
      lease.threadId = id;
      current.owners.set(id, lease);
    };

    return {
      get closed() { return lease.closed || current.stopping || current.server.closed; },
      terminated,
      async initialize() { await current.initialized; assertOpen(); lease.ready = true; },
      async request(method, params = {}) {
        assertOpen();
        if (!lease.ready) throw Error("Shared App Server not initialized");
        if (method === "thread/start") {
          if (lease.threadId || params.cwd !== cwd) throw Error("Invalid shared thread start");
        } else if (method === "thread/read" && lease.threadId && params.threadId !== lease.threadId) {
          if (!validThread(params.threadId) || !lease.agentThreads.has(params.threadId)) throw Error("Unverified shared subagent target");
        } else if (method === "thread/read" || method === "thread/resume") {
          if (!validThread(params.threadId) || (method === "thread/resume" && params.cwd !== cwd)) throw Error("Invalid shared thread target");
          bind(params.threadId);
        } else if (method === "account/rateLimits/read") {
          if (!lease.threadId || !lease.subscribed || params.threadId !== lease.threadId) throw Error("Foreign shared usage target");
        } else if (threadMethods.has(method)) {
          const verifiedAgentRead = method === "thread/read" && params.threadId !== lease.threadId && lease.agentThreads.has(params.threadId);
          const verifiedAgentTurns = method === "thread/turns/list" && params.threadId !== lease.threadId && lease.verifiedAgentThreads.has(params.threadId);
          if (!lease.threadId || (params.threadId !== lease.threadId && !verifiedAgentRead && !verifiedAgentTurns)) throw Error("Foreign shared thread target");
        } else if (!globalMethods.has(method) || (params.cwd !== undefined && params.cwd !== cwd)) throw Error("Unsupported shared App Server operation");
        if (["skills/list", "plugin/list", "plugin/installed"].includes(method) && (!Array.isArray(params.cwds) || params.cwds.length !== 1 || params.cwds[0] !== cwd)) throw Error("Foreign shared integration-discovery workspace");
        if (method === "app/read" && (!Array.isArray(params.appIds) || params.appIds.length > 100 || params.appIds.some(id => typeof id !== "string" || id.length > 256))) throw Error("Invalid shared connector lookup");
        if (method === "skills/config/write" && (typeof params.path !== "string" || !params.path || params.path.length > 4096 || typeof params.enabled !== "boolean")) throw Error("Invalid shared skill configuration update");
        if (method === "turn/start") {
          if (lease.starting || lease.turnId) throw Error("Shared thread already has an active turn");
          lease.starting = true;
        }
        if (method === "turn/interrupt" && (!lease.turnId || params.turnId !== lease.turnId)) throw Error("Foreign shared turn target");
        lease.pending++;
        try {
          // The reviewed protocol supports per-thread idle unload configuration.
          // It affects lifecycle only; never override the caller\u0027s sandbox or approval policy.
          const wire = method === "thread/start" || method === "thread/resume"
            ? { ...params, config: { ...params.config, thread_unload_delay_secs: 0 } } : params;
          const result = await current.server.request(method, wire);
          assertOpen();
          if (method === "thread/read" && params.threadId !== lease.threadId) {
            const child = result?.thread;
            if (child?.id !== params.threadId || child.parentThreadId !== lease.threadId || child.cwd !== cwd) {
              current.shutdown("Shared subagent thread ownership could not be verified");
              throw Error("Unexpected shared subagent thread identity");
            }
            lease.verifiedAgentThreads.add(params.threadId);
          }
          if (method === "thread/start" || method === "thread/resume") {
            bind(result?.thread?.id);
            lease.subscribed = true;
            if (result.thread.cwd !== cwd || result.thread.status?.type === "active" || result.thread.turns?.some(turn => turn.status === "inProgress")) {
              current.shutdown("Unexpected shared thread workspace or activity");
              throw Error("Unexpected shared thread workspace or activity");
            }
          }
          if (method === "turn/start") {
            if (!validThread(result?.turn?.id)) { current.shutdown("Invalid shared turn identity"); throw Error("Invalid shared turn identity"); }
            lease.turnId = result.turn.id;
            // Completion can precede the request response; only clear on exact match.
            if (lease.earlyCompletion === lease.turnId) lease.turnId = null;
          }
          return result;
        } catch (error) {
          // Mutating request failures have uncertain server state; never retry or reuse it.
          if (["thread/start", "thread/resume", "turn/start", "turn/interrupt"].includes(method)) current.shutdown("Shared App Server request failed; reconnect before retrying");
          throw error;
        } finally {
          lease.pending--;
          if (method === "turn/start") { lease.starting = false; lease.earlyCompletion = null; }
        }
      },
      respond(id, decision) {
        assertOpen();
        if (current.approvals.get(id) !== lease) return;
        current.approvals.delete(id);
        current.server.respond(id, decision);
      },
      respondRequest(id, result) {
        assertOpen();
        if (current.approvals.get(id) !== lease) return;
        current.approvals.delete(id);
        current.server.respondRequest(id, result);
      },
      registerAgentThread(id) {
        assertOpen();
        if (!validThread(id) || id === lease.threadId) throw Error("Invalid shared subagent thread identity");
        const prior = current.agentOwners.get(id);
        if (prior && prior !== lease) throw Error("Subagent thread belongs to another shared conversation");
        current.agentOwners.set(id, lease);
        lease.agentThreads.add(id);
        lease.verifiedAgentThreads.delete(id);
      },
      close(reason = "Disconnected") {
        if (lease.closed) return;
        if (lease.pending || lease.starting || lease.turnId || [...current.approvals.values()].includes(lease)) {
          current.shutdown(reason);
          return;
        }
        current.finish(lease, reason);
        current.leases.delete(lease);
        if (lease.threadId) current.owners.delete(lease.threadId);
        for (const childId of lease.agentThreads) if (current.agentOwners.get(childId) === lease) current.agentOwners.delete(childId);
        lease.agentThreads.clear();
        lease.verifiedAgentThreads.clear();
        if (!current.leases.size) {
          Promise.resolve(current.server.terminated).then(resolve);
          current.shutdown(reason);
          return;
        }
        if (!lease.threadId || !lease.subscribed) { resolve(); return; }
        // Unsubscribe does not imply unload. Keep the ownership receipt until
        // thread/closed or physical exit, including on older/unknown responses.
        current.retired.set(lease.threadId, { resolve });
        void current.server.request("thread/unsubscribe", { threadId: lease.threadId }).then(result => {
          if (result?.status === "notLoaded") { current.retired.delete(lease.threadId); resolve(); }
          else if (result?.status !== "unsubscribed" && result?.status !== "notSubscribed") current.shutdown("Shared thread detach could not be verified");
        }, () => current.shutdown("Shared thread detach failed; reconnect"));
      }
    };
  }
  return { acquire, closeAll() { for (const pool of pools.values()) pool.shutdown("Shared workspace disconnected"); } };
}

module.exports = { createWorkspacePool, supported, SUPPORTED_VERSION };
