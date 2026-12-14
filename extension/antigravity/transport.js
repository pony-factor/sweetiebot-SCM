"use strict";

// ACP v1 only. The injected runtime owns bounded JSON-RPC I/O and termination.
// It must be verified independently before live use; no subprocess is started here.
const initializeParams = () => ({
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "sweetiebot", version: "0.1.0" }
});
const validSessionId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);
const validInitialize = (response, runtime) => response?.protocolVersion === 1 &&
  response.agentInfo?.name === "antigravity-acp" &&
  response.agentInfo?.version === runtime.agentVersion;
const sessionParams = cwd => ({ cwd, mcpServers: [] });
const promptParams = (sessionId, text) => ({ sessionId, prompt: [{ type: "text", text }] });
const deniedPermission = () => ({ outcome: { outcome: "cancelled" } });

function textUpdate(params, sessionId) {
  if (params?.sessionId !== sessionId) throw Error("Unexpected ACP session");
  const update = params.update;
  if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" &&
      typeof update.content.text === "string" && update.content.text.length <= 100000)
    return update.content.text;
  // Metadata is deliberately not exposed or used to enable capabilities.
  if (["available_commands_update", "current_mode_update", "config_option_update",
    "session_info_update", "agent_thought_chunk", "user_message_chunk"].includes(update?.sessionUpdate)) return null;
  throw Error("Unsupported ACP activity");
}

module.exports = { initializeParams, validSessionId, validInitialize, sessionParams,
  promptParams, deniedPermission, textUpdate };
