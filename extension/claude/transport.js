"use strict";

// Official @anthropic-ai/claude-agent-sdk query() options for a text-only,
// single-turn session. These settings are defense in depth, not a sandbox.
// A reviewed isolated runtime must be supplied by the extension host before
// any SDK process or prompt can be started. Never inherit workspace settings.
function textOnlyOptions(runtime, sessionId, controller, model) {
  return {
    cwd: runtime.cwd,
    env: runtime.env,
    sessionId,
    ...(model === undefined ? {} : { model }),
    abortController: controller,
    settingSources: [],
    tools: [],
    allowedTools: [],
    disallowedTools: ["*"],
    mcpServers: {},
    strictMcpConfig: true,
    plugins: [],
    skills: [],
    additionalDirectories: [],
    permissionMode: "dontAsk",
    persistSession: false,
    includePartialMessages: true,
    verbatimPrompts: true,
    maxTurns: 1,
    canUseTool: async () => ({ behavior: "deny", message: "Tools are disabled in Sweetiebot text-only sessions." }),
    hooks: { PreToolUse: [{ hooks: [async () => ({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Tools are disabled." }
    })] }] }
  };
}

const empty = value => Array.isArray(value) && value.length === 0;
function validInit(message, runtime, sessionId, model) {
  return message?.type === "system" && message.subtype === "init" &&
    message.session_id === sessionId && message.cwd === runtime.cwd &&
    message.apiKeySource === "ANTHROPIC_API_KEY" &&
    message.permissionMode === "dontAsk" && message.claude_code_version === runtime.cliVersion &&
    typeof message.model === "string" && message.model.length > 0 && message.model.length <= 256 &&
    (model === undefined || message.model === model) &&
    empty(message.tools) && empty(message.mcp_servers) && empty(message.plugins) && empty(message.skills) &&
    (!message.agents || empty(message.agents)) && (!message.plugin_errors || empty(message.plugin_errors));
}

async function* singlePrompt(text, requestId) {
  yield { type: "user", uuid: requestId, message: { role: "user", content: text },
    parent_tool_use_id: null, client_composed: true };
}

module.exports = { textOnlyOptions, validInit, singlePrompt };
