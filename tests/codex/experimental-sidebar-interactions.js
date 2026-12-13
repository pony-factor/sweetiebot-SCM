"use strict";

const assert = require("node:assert/strict");
const { normalizeUserInputQuestions, normalizeMcpElicitation, projectSubagentResult } = require("../../extension/codex/experimental-sidebar-interactions");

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
  assert.equal(normalizeMcpElicitation({ mode: "openai/form", requestedSchema: {} }), null);
  assert.equal(normalizeMcpElicitation({ mode: "form", requestedSchema: { type: "object", properties: { unsafe: { type: "object" } } } }), null);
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
testSubagentResultOwnership();
process.stdout.write("Codex interactive request and subagent projection regressions passed.\n");
