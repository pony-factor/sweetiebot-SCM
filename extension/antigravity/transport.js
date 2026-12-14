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
// Only use an unambiguous advertised model selector.
function modelOption(response, value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,255}$/.test(value) ||
      !Array.isArray(response?.configOptions) || response.configOptions.length > 256) return null;
  const models = response.configOptions.filter(item => item?.category === "model");
  if (models.length !== 1) return null;
  const option = models[0];
  if (option.type !== "select" || !validSessionId(option.id) ||
      response.configOptions.filter(item => item?.id === option.id).length !== 1 ||
      !Array.isArray(option.options) || option.options.length > 256 ||
      option.options.filter(item => item?.value === value).length !== 1) return null;
  return { id: option.id, current: option.currentValue };
}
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
  promptParams, modelOption, deniedPermission, textUpdate };
