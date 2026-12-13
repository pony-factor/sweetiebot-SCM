"use strict";

const assert = require("node:assert/strict");
const {
  normalizeMcpServers, normalizeSkills, normalizeApps, normalizePlugins, normalizeIntegrations,
  publicIntegrations, requiresMcpAuthentication, safeAuthorizationUrl, buildTurnInput
} = require("../../extension/codex/experimental-sidebar-integrations");
const { projectItem } = require("../../extension/codex/experimental-sidebar-features");
const { createWorkspacePool } = require("../../extension/codex/experimental-sidebar-pool");

function testMcpProjection() {
  const servers = normalizeMcpServers({ data: [{
    name: "github", authStatus: "notLoggedIn",
    runtimeStatus: { status: "failed", failureReason: "reauthenticationRequired" },
    httpUrl: "https://mcp.example.invalid/?token=must-not-escape",
    tools: { search: {}, list_issues: {} }
  }] });
  assert.equal(servers.length, 1);
  assert.equal(servers[0].requiresAuthentication, true);
  assert.equal(servers[0].toolCount, 2);
  assert.equal(requiresMcpAuthentication(servers[0]), true);
  assert.equal(JSON.stringify(servers).includes("must-not-escape"), false);
}

function testSkillProjectionAndInvocation() {
  const skills = normalizeSkills({ data: [{
    cwd: "/workspace",
    skills: [
      { name: "skill-creator", path: "/home/user/.codex/skills/skill-creator/SKILL.md", description: "Create skills", enabled: true },
      { name: "disabled-skill", path: "/home/user/.codex/skills/disabled/SKILL.md", enabled: false },
      { name: "../invalid", path: "/tmp/invalid", enabled: true }
    ]
  }, { cwd: "/another-workspace", skills: [{ name: "foreign", path: "/tmp/foreign", enabled: true }] }] }, "/workspace");
  assert.equal(skills.length, 2);
  assert.equal(skills[0].name, "skill-creator");
  assert.equal(skills[0].enabled, true);
  assert.equal(skills[1].enabled, false);
  const input = buildTurnInput("Review this change", [{ type: "text", text: "Attached context" }], skills[0]);
  assert.equal(input[0].text, "$skill-creator Review this change");
  assert.deepEqual(input[1], { type: "skill", name: "skill-creator", path: skills[0].path });
  assert.equal(input[2].text, "Attached context");
  assert.equal(buildTurnInput("Plain text", [], skills[1])[0].text, "Plain text");
}

function testConnectorPermissions() {
  const apps = normalizeApps(
    { data: [{ id: "github", name: "GitHub", description: "Repository connector", isAccessible: true, isEnabled: true }] },
    { apps: [{ id: "github", enabled: true, callable: false }] },
    { apps: [{ id: "github", pluginDisplayNames: ["GitHub Tools"], toolSummaries: [
      { name: "search", title: "Search", description: "Search issues", isEnabled: true, isReadOnly: true },
      { name: "delete", isEnabled: false, isReadOnly: false, disabledReason: "Blocked by policy" }
    ] }] }
  );
  assert.equal(apps[0].accessible, true);
  assert.equal(apps[0].enabled, true);
  assert.equal(apps[0].callable, false);
  assert.equal(apps[0].tools[0].isReadOnly, true);
  assert.equal(apps[0].tools[1].disabledReason, "Blocked by policy");
  const pluginSnapshot = normalizePlugins({ marketplaces: [{ name: "Local", plugins: [{
    id: "local/review", name: "review", source: { type: "local", path: "/private/plugin" },
    installed: false, enabled: false, availability: "AVAILABLE", installPolicy: "USER",
    interface: { displayName: "Review Plugin", shortDescription: "Review pull requests", developerName: "Team", category: "Development" }, keywords: ["review"]
  }] }] }, { marketplaces: [{ name: "Local", plugins: [{ id: "local/review", installed: true, enabled: true }] }] });
  assert.equal(pluginSnapshot.plugins[0].installed, true);
  assert.equal(pluginSnapshot.plugins[0].enabled, true);
  assert.equal(pluginSnapshot.plugins[0].displayName, "Review Plugin");
  assert.equal(JSON.stringify(pluginSnapshot).includes("/private/plugin"), false);
  const snapshot = normalizeIntegrations({
    mcpResult: { data: [] }, skillsResult: { data: [] },
    appsResult: { data: [{ id: "github", name: "GitHub", isAccessible: true, isEnabled: true }] },
    installedResult: { apps: [{ id: "github", enabled: true, callable: true }] },
    appDetailsResult: { apps: [{ id: "github", pluginDisplayNames: [], toolSummaries: [] }] },
    pluginsResult: { marketplaces: [] }, installedPluginsResult: { marketplaces: [] },
    instructionSources: ["/workspace/AGENTS.md", "/workspace/AGENTS.md"], cwd: "/workspace"
  });
  const visible = publicIntegrations(snapshot);
  assert.deepEqual(visible.instructionSources, ["/workspace/AGENTS.md"]);
  assert.equal(JSON.stringify(visible).includes("path"), false);
}

function testSafeOAuthUrl() {
  assert.equal(safeAuthorizationUrl("https://login.example.invalid/authorize"), "https://login.example.invalid/authorize");
  assert.equal(safeAuthorizationUrl("http://localhost:3000/authorize"), "http://localhost:3000/authorize");
  assert.equal(safeAuthorizationUrl("http://login.example.invalid/authorize"), null);
  assert.equal(safeAuthorizationUrl("https://login.example.invalid:999999/authorize"), null);
  assert.equal(safeAuthorizationUrl("https://login.example.invalid@localhost/authorize"), null);
  assert.equal(safeAuthorizationUrl("javascript:alert(1)"), null);
  assert.equal(safeAuthorizationUrl("data:text/html,hi"), null);
  assert.equal(safeAuthorizationUrl("https://user:pass@example.invalid/"), null);
}

function testToolAndSubagentProjection() {
  const mcp = projectItem({
    id: "mcp-1", type: "mcpToolCall", server: "github", tool: "search",
    status: "completed", arguments: { token: "private" },
    appContext: { appName: "GitHub", actionName: "Search", linkId: "private-link" }
  }, "turn-1");
  assert.match(mcp.text, /GitHub/);
  assert.equal(JSON.stringify(mcp).includes("private"), false);
  const subagent = projectItem({
    id: "agent-1", type: "collabToolCall", tool: "spawn_agent",
    status: "completed", newThreadId: "child-thread", agentStatus: "completed",
    prompt: "Do not display this private prompt"
  }, "turn-1");
  assert.match(subagent.text, /child-thread/);
  assert.equal(JSON.stringify(subagent).includes("private prompt"), false);
  const currentSubagent = projectItem({
    id: "agent-call", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
    senderThreadId: "parent-thread", receiverThreadIds: ["child-thread"],
    agentsStates: { "child-thread": { status: "completed", message: "finished" } },
    prompt: "Never expose the child task prompt"
  }, "turn-2");
  assert.equal(currentSubagent.kind, "collabAgentToolCall");
  assert.deepEqual(currentSubagent.agents, [{ threadId: "child-thread", status: "completed", result: "", loading: false }]);
  assert.equal(JSON.stringify(currentSubagent).includes("child task prompt"), false);
}

async function testSharedIntegrationMethodScopes() {
  const calls = [], responses = [];
  let exit, finish, emit;
  const terminated = new Promise(resolve => { finish = resolve; });
  const server = {
    closed: false, terminated,
    async initialize() { return { userAgent: "codex_cli_rs/0.177.3 (test)", platformFamily: "unix", platformOs: "linux" }; },
    async request(method, params) {
      calls.push({ method, params });
      if (method === "thread/start") return { thread: { id: "thread-integration", cwd: "/workspace", status: { type: "idle" } } };
      if (method === "thread/read") return { thread: { id: params.threadId, parentThreadId: "thread-integration", cwd: "/workspace", historyMode: "paginated", turns: [] } };
      if (method === "thread/turns/list") return { data: [], nextCursor: null, backwardsCursor: null };
      return {};
    },
    respond() {},
    respondRequest(id, result) { responses.push({ id, result }); },
    close(reason) { if (!this.closed) { this.closed = true; exit?.(reason); finish(); } }
  };
  const pool = createWorkspacePool((cwd, onEvent, onExit) => { exit = onExit; emit = onEvent; return server; });
  const lease = pool.acquire("/workspace", () => {}, () => {});
  await lease.initialize();
  await lease.request("thread/start", { cwd: "/workspace" });
  const threadId = "thread-integration";
  emit({ method: "item/completed", params: { threadId, turnId: "turn-1", item: {
    id: "agent-call", type: "collabAgentToolCall", receiverThreadIds: ["child-thread"]
  } } });
  emit({ id: "child-permission", method: "item/permissions/requestApproval", params: { threadId: "child-thread", turnId: "child-turn" } });
  emit({ id: "foreign-permission", method: "item/permissions/requestApproval", params: { threadId: "foreign-child", turnId: "foreign-turn" } });
  assert.deepEqual(responses, [
    { id: "child-permission", result: { permissions: {}, scope: "turn" } },
    { id: "foreign-permission", result: { permissions: {}, scope: "turn" } }
  ]);
  await lease.request("thread/read", { threadId: "child-thread" });
  await lease.request("thread/turns/list", { threadId: "child-thread", limit: 50, sortDirection: "desc", itemsView: "full" });
  await assert.rejects(lease.request("thread/turns/list", { threadId: "foreign-child", limit: 50, sortDirection: "desc", itemsView: "full" }));
  lease.registerAgentThread("history-child");
  await lease.request("thread/read", { threadId: "history-child" });
  await lease.request("thread/turns/list", { threadId: "history-child", limit: 50, sortDirection: "desc", itemsView: "full" });
  await lease.request("mcpServerStatus/list", { threadId, limit: 100, detail: "toolsAndAuthOnly" });
  await lease.request("mcpServer/oauth/login", { threadId, name: "github" });
  await lease.request("app/list", { threadId, cursor: null, limit: 100 });
  await lease.request("app/installed", { threadId });
  await lease.request("skills/list", { cwds: ["/workspace"], forceReload: true });
  await lease.request("app/read", { appIds: ["github"], includeTools: true, threadId });
  await lease.request("plugin/list", { cwds: ["/workspace"], forceRefetch: true });
  await lease.request("plugin/installed", { cwds: ["/workspace"] });
  await lease.request("skills/config/write", { path: "/home/user/SKILL.md", enabled: true });
  await lease.request("config/mcpServer/reload", {});
  await assert.rejects(lease.request("skills/list", { cwds: ["/outside"] }));
  await assert.rejects(lease.request("plugin/list", { cwds: ["/outside"] }));
  await assert.rejects(lease.request("mcpServerStatus/list", { threadId: "foreign-thread" }));
  assert.deepEqual(calls.map(call => call.method), [
    "thread/start", "thread/read", "thread/turns/list", "thread/read", "thread/turns/list", "mcpServerStatus/list", "mcpServer/oauth/login", "app/list",
    "app/installed", "skills/list", "app/read", "plugin/list", "plugin/installed", "skills/config/write", "config/mcpServer/reload"
  ]);
  lease.close();
  await terminated;
}

async function main() {
  testMcpProjection();
  testSkillProjectionAndInvocation();
  testConnectorPermissions();
  testSafeOAuthUrl();
  testToolAndSubagentProjection();
  await testSharedIntegrationMethodScopes();
  process.stdout.write("Codex integration regressions passed.\n");
}

main().catch(error => { process.stderr.write(String(error.stack || error) + "\n"); process.exitCode = 1; });
