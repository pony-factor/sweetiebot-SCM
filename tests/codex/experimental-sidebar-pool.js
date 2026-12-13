"use strict";

const assert = require("node:assert/strict");
const { createWorkspacePool, supported } = require("../../extension/codex/experimental-sidebar-pool");

const metadata = { userAgent: "codex_cli_rs/0.177.3 (test)", platformFamily: "unix", platformOs: "linux" };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function main() {
  assert.equal(supported(metadata), true);
  for (const value of [{}, { ...metadata, userAgent: "codex_cli_rs/0.178.0" }, { ...metadata, userAgent: "codex_cli_rs/0.177.30" }]) assert.equal(supported(value), false);

  const processes = [];
  let handshake = metadata;
  const factory = (cwd, onEvent, onExit) => {
    let finishExit;
    const server = {
      cwd, closed: false, calls: [], answers: [], initializes: 0, onEvent,
      terminated: new Promise(resolve => { finishExit = resolve; }),
      finishExit,
      async initialize() { this.initializes++; return handshake; },
      async request(method, params) {
        this.calls.push({ method, params });
        if (method === "thread/start" || method === "thread/resume") return { thread: { id: params.threadId || "thread-" + this.calls.length, cwd, status: { type: "idle" } } };
        if (method === "turn/start") return new Promise(resolve => { this.completeStart = resolve; });
        if (method === "thread/unsubscribe") return { status: "unsubscribed" };
        return {};
      },
      respond(id, decision) { this.answers.push({ id, decision }); },
      close(reason) { if (!this.closed) { this.closed = true; onExit(reason); } }
    };
    processes.push(server);
    return server;
  };
  const pool = createWorkspacePool(factory);
  const eventsA = [], eventsB = [], exits = [];
  const a = pool.acquire("/work", event => eventsA.push(event), reason => exits.push(reason));
  const b = pool.acquire("/work", event => eventsB.push(event), reason => exits.push(reason));
  await Promise.all([a.initialize(), b.initialize()]);
  assert.equal(processes.length, 1);
  const server = processes[0];
  assert.equal(server.initializes, 1);
  const start = await a.request("thread/start", { cwd: "/work", sandbox: "read-only", approvalPolicy: "never" });
  const id = start.thread.id;
  await b.request("thread/read", { threadId: "thread-b" });
  await b.request("thread/resume", { cwd: "/work", threadId: "thread-b", sandbox: "read-only" });
  assert.equal(server.calls[0].params.config.thread_unload_delay_secs, 0);
  assert.equal(server.calls[0].params.sandbox, "read-only");
  await assert.rejects(a.request("turn/start", { threadId: "thread-b" }), /Foreign/);
  await assert.rejects(a.request("account/logout", {}), /Unsupported/);

  const turn = a.request("turn/start", { threadId: id });
  await assert.rejects(a.request("turn/start", { threadId: id }), /active turn/);
  server.onEvent({ method: "item/agentMessage/delta", params: { threadId: "thread-b", turnId: "other" } });
  assert.equal(eventsA.length, 0);
  assert.equal(eventsB.length, 1);
  server.onEvent({ method: "item/commandExecution/requestApproval", id: 11, params: { threadId: id } });
  b.respond(11, "accept");
  assert.equal(server.answers.length, 0);
  a.respond(11, "decline");
  server.onEvent({ method: "item/commandExecution/requestApproval", id: 11, params: { threadId: "thread-b" } });
  assert.equal(eventsB.length, 1);
  assert.deepEqual(server.answers, [{ id: 11, decision: "decline" }]);
  server.onEvent({ method: "turn/completed", params: { threadId: id, turn: { id: "turn-a" } } });
  server.completeStart({ turn: { id: "turn-a" } });
  await turn;

  let released = false;
  void a.terminated.then(() => { released = true; });
  a.close();
  await flush();
  assert.equal(a.closed, true);
  assert.equal(b.closed, false);
  assert.equal(server.closed, false);
  assert.equal(released, false);
  assert.equal(server.calls.at(-1).method, "thread/unsubscribe");
  server.onEvent({ method: "thread/closed", params: { threadId: id } });
  await flush();
  assert.equal(released, true);
  const c = pool.acquire("/work", () => {}, reason => exits.push(reason));
  await c.initialize();
  await c.request("thread/resume", { cwd: "/work", threadId: id });
  assert.equal(processes.length, 1);
  b.close();
  c.close();
  assert.equal(server.closed, true);
  assert.throws(() => pool.acquire("/work", () => {}, () => {}), /shutting down/);
  server.finishExit();
  await Promise.all([b.terminated, c.terminated]);
  await flush();

  handshake = { ...metadata, userAgent: "codex_cli_rs/0.178.0" };
  const unsupported = pool.acquire("/work", () => {}, () => {});
  await assert.rejects(unsupported.initialize(), /reviewed Codex/);
  assert.equal(processes[1].closed, true);
  assert.equal(processes[1].calls.length, 0);
  processes[1].finishExit();
  await unsupported.terminated;

  handshake = metadata;
  const d = pool.acquire("/work", () => {}, reason => exits.push(reason));
  const e = pool.acquire("/work", () => {}, reason => exits.push(reason));
  const other = pool.acquire("/other", () => {}, () => {});
  await Promise.all([d.initialize(), e.initialize(), other.initialize()]);
  const active = processes[2];
  await d.request("thread/resume", { cwd: "/work", threadId: "thread-d" });
  const pending = d.request("turn/start", { threadId: "thread-d" });
  d.close("uncertain delivery");
  active.completeStart({ turn: { id: "uncertain" } });
  await assert.rejects(pending, /disconnected/);
  assert.equal(e.closed, true);
  assert.equal(other.closed, false);
  active.finishExit();
  await Promise.all([d.terminated, e.terminated]);
  pool.closeAll();
  processes[3].finishExit();
  await other.terminated;
  console.log("Shared App Server lifecycle regression checks passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
