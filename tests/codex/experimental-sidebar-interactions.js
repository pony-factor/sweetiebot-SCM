"use strict";

const assert = require("node:assert/strict");
const { normalizeUserInputQuestions, normalizeMcpElicitation, normalizeMcpElicitationUrl, normalizeRequestedPermissions, projectSubagentResult } = require("../../extension/codex/experimental-sidebar-interactions");

function testUserInputQuestions() {
  const questions = normalizeUserInputQuestions({ questions: [
    { id: "scope", header: "Scope", question: "Choose a scope", isOther: true, isSecret: false, options: [{ label: "Read-only", description: "No writes" }] },
    { id: "token", header: "Token", question: "Enter a token", isOther: false, isSecret: true, options: null }
  ] });
  assert.equal(questions.length, 2);
  assert.equal(questions[0].options[0].label, "Read-only");
  assert.equal(questions[1].isSecret, true);
  assert.equal(normalizeUserInputQuestions({ questions: [{ id: "bad", question: "", options: null }] }), null);
  assert.equal(normalizeUserInputQuestions({ questions: [{ id: "same", question: "A" }, { id: "same", question: "B" }] }), null);
}

function testMcpElicitationForms() {
  const form = normalizeMcpElicitation({
    mode: "form", serverName: "github", message: "Choose repository settings",
    requestedSchema: { type: "object", required: ["repository", "priority"], properties: {
      repository: { type: "string", title: "Repository", minLength: 1, maxLength: 100 },
      priority: { type: "integer", minimum: 1, maximum: 5, default: 3 },
      includeDrafts: { type: "boolean", default: false },
      visibility: { type: "string", oneOf: [{ const: "private", title: "Private" }, { const: "public", title: "Public" }] },
      topics: { type: "array", items: { type: "string", enum: ["docs", "code"] }, minItems: 0, maxItems: 2, default: ["docs"] }
    } }
  });
  assert.equal(form.serverName, "github");
  assert.deepEqual(form.fields.map(field => field.type), ["string", "integer", "boolean", "enum", "multiEnum"]);
  assert.deepEqual(form.fields[4].defaultValue, ["docs"]);
  assert.equal(normalizeMcpElicitation({ mode: "url", serverName: "github", url: "https://example.invalid", elicitationId: "id" }), null);
  assert.deepEqual(normalizeMcpElicitationUrl({ mode: "url", serverName: "github", environmentId: null, message: "Continue sign-in", url: "https://example.invalid/oauth", elicitationId: "request_1" }), {
    serverName: "github", environmentId: "", message: "Continue sign-in", url: "https://example.invalid/oauth", elicitationId: "request_1"
  });
  assert.equal(normalizeMcpElicitationUrl({ mode: "url", serverName: "github", message: "Continue", url: "javascript:alert(1)", elicitationId: "" }), null);
  assert.equal(normalizeMcpElicitation({ mode: "openai/form", requestedSchema: {} }), null);
  assert.equal(normalizeMcpElicitation({ mode: "form", requestedSchema: { type: "object", properties: { unsafe: { type: "object" } } } }), null);
}


function testRequestedPermissionProfiles() {
  const profile = normalizeRequestedPermissions({
    network: { enabled: true },
    fileSystem: {
      read: ["/workspace/notes"],
      write: null,
      globScanMaxDepth: 4,
      entries: [
        { path: { type: "glob_pattern", pattern: "*.md" }, access: "read" },
        { path: { type: "special", value: { kind: "project_roots", subpath: "src" } }, access: "write" }
      ]
    }
  });
  assert.deepEqual(profile.permissions, {
    network: { enabled: true },
    fileSystem: {
      read: ["/workspace/notes"],
      write: null,
      globScanMaxDepth: 4,
      entries: [
        { path: { type: "glob_pattern", pattern: "*.md" }, access: "read" },
        { path: { type: "special", value: { kind: "project_roots", subpath: "src" } }, access: "write" }
      ]
    }
  });
  assert.ok(profile.summary.some(line => line.includes("Network access: enabled")));
  assert.ok(profile.summary.some(line => line.includes("glob *.md")));
  assert.ok(profile.summary.some(line => line.includes(":workspace_roots/src")));
  assert.equal(normalizeRequestedPermissions({ network: { enabled: false }, fileSystem: { read: [], write: [] } }), null);
  assert.equal(normalizeRequestedPermissions({ network: { enabled: "yes" } }), null);
  assert.equal(normalizeRequestedPermissions({ fileSystem: { read: ["/safe"], write: [], entries: [{ path: { type: "path", path: "/tmp" }, access: "execute" }] } }), null);
  assert.equal(normalizeRequestedPermissions({ fileSystem: { read: ["/bad\npath"], write: [] } }), null);
}

function testSubagentResultOwnership() {
  const thread = {
    id: "child-thread", parentThreadId: "parent-thread", cwd: "/workspace",
    turns: [{ status: "completed", items: [
      { type: "agentMessage", phase: "commentary", text: "Working..." },
      { type: "agentMessage", phase: "final_answer", text: "Verified child result" }
    ] }]
  };
  assert.equal(projectSubagentResult(thread, "parent-thread", "child-thread", "/workspace"), "Verified child result");
  assert.equal(projectSubagentResult({ ...thread, parentThreadId: "other-parent" }, "parent-thread", "child-thread", "/workspace"), null);
  assert.equal(projectSubagentResult({ ...thread, cwd: "/outside" }, "parent-thread", "child-thread", "/workspace"), null);
}

testUserInputQuestions();
testMcpElicitationForms();
testRequestedPermissionProfiles();
testSubagentResultOwnership();
process.stdout.write("Codex interactive request and subagent projection regressions passed.\n");
