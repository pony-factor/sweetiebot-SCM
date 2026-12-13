"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");

const MAX_TEXT = 100000;
const MAX_DIFF = 1000000;
const MAX_ATTACHMENT = 5 * 1024 * 1024;
const MAX_ATTACHMENTS = 4;

function bounded(value, max = MAX_TEXT) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function normalizeModels(data) {
  return (Array.isArray(data) ? data : []).slice(0, 200).filter(m =>
    m && typeof m.model === "string" && m.model.length <= 256 && !m.hidden).map(m => ({
    model: m.model,
    label: bounded(m.displayName, 120) || m.model,
    efforts: (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
      .map(e => e?.reasoningEffort).filter(e => typeof e === "string" && /^[a-zA-Z0-9_-]{1,40}$/.test(e)),
    defaultEffort: bounded(m.defaultReasoningEffort, 40),
    image: !Array.isArray(m.inputModalities) || m.inputModalities.includes("image")
  }));
}

function projectItem(item, turnId) {
  if (!item || typeof item.id !== "string") return null;
  if (item.type === "agentMessage") return { role: "Codex", id: item.id, turnId, text: bounded(item.text) };
  if (item.type === "userMessage") {
    return { role: "You", id: item.id, turnId, text: (Array.isArray(item.content) ? item.content : [])
      .map(part => part?.type === "text" ? bounded(part.text) : "[Attachment]").join("\n").slice(0, MAX_TEXT) };
  }
  const status = bounded(item.status, 40) || "inProgress";
  let text, files = [];
  switch (item.type) {
    case "commandExecution":
      text = bounded(item.command, 2000) + (item.aggregatedOutput ? "\n" + bounded(item.aggregatedOutput, 20000) : "");
      break;
    case "fileChange":
      files = (Array.isArray(item.changes) ? item.changes : []).slice(0, 100)
        .filter(change => typeof change?.path === "string" && change.path.length <= 4096)
        .map(change => ({ path: change.path, diff: bounded(change.diff, MAX_DIFF) }));
      text = files.map(file => file.path).join("\n") || "File changes";
      break;
    case "mcpToolCall": {
      const appName = bounded(item.appContext?.appName, 120);
      const actionName = bounded(item.appContext?.actionName, 120);
      text = [[bounded(item.server, 120), bounded(item.tool, 120)].filter(Boolean).join(" / ") || "MCP tool", appName, actionName].filter(Boolean).join(" · ");
      break;
    }
    case "collabToolCall": {
      const child = bounded(item.newThreadId || item.receiverThreadId, 256);
      text = [bounded(item.tool, 120) || "Subagent", bounded(item.agentStatus, 40), child ? "Thread " + child : ""].filter(Boolean).join(" · ");
      break;
    }
    case "collabAgentToolCall": {
      const states = item.agentsStates && typeof item.agentsStates === "object" ? item.agentsStates : {};
      const ids = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : Object.keys(states);
      const agents = [...new Set(ids.filter(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id)))].slice(0, 8).map(threadId => {
        const state = states[threadId];
        const agentStatus = ["pendingInit", "running", "interrupted", "completed", "errored", "shutdown", "notFound"].includes(state?.status)
          ? state.status : status;
        return { threadId, status: agentStatus, result: "", loading: false };
      });
      return {
        role: "Tool", kind: "collabAgentToolCall", id: item.id, turnId, status,
        text: [bounded(item.tool, 120) || "Subagent", status, agents.length + " agent(s)"].join(" · "),
        agents
      };
    }
    case "subAgentActivity": {
      const child = typeof item.agentThreadId === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(item.agentThreadId) ? item.agentThreadId : "";
      return {
        role: "Tool", kind: "subAgentActivity", id: item.id, turnId, status: "completed",
        text: ["Subagent", bounded(item.kind, 80), child ? "Thread " + child : ""].filter(Boolean).join(" · ")
      };
    }
    case "dynamicToolCall": text = bounded(item.tool, 120) || "Tool call"; break;
    case "webSearch": text = bounded(item.query, 2000) || "Web search"; break;
    case "plan": return { role: "Codex", id: item.id, turnId, text: bounded(item.text) };
    case "reasoning": {
      // Only the explicitly public summary, never the raw reasoning content.
      const summary = (Array.isArray(item.summary) ? item.summary : []).slice(0, 32).filter(part => typeof part === "string");
      return summary.length ? { role: "Tool", kind: "reasoningSummary", id: item.id, turnId, status: "completed", text: bounded(summary.join("\n\n")) } : null;
    }
    default: return null; // Never expose hidden reasoning or arbitrary raw tool arguments.
  }
  return { role: "Tool", id: item.id, turnId, kind: item.type, status, text, files, ...(item.type === "commandExecution" && typeof item.command === "string" && item.command.length <= 10000 ? { approvalCommand: item.command } : {}) };
}

function projectPlan(plan, turnId) {
  if (!Array.isArray(plan?.plan)) return null;
  const steps = plan.plan.slice(0, 100).filter(step => typeof step?.step === "string" && ["pending", "inProgress", "completed"].includes(step.status)).map(step => ({ step: bounded(step.step, 2000), status: step.status }));
  return { role: "Tool", kind: "turnPlan", id: "turn-plan:" + turnId, turnId, status: steps.length && steps.every(step => step.status === "completed") ? "completed" : "inProgress", text: bounded(plan.explanation, 4000), steps };
}

function upsertItem(messages, next) {
  if (!next) return;
  const index = messages.findIndex(item => item.id === next.id && item.turnId === next.turnId && (item.kind === "turnPlan") === (next.kind === "turnPlan"));
  if (index < 0) messages.push(next);
  else messages[index] = next;
}

function parseFileReference(value) {
  if (typeof value !== "string" || value.length > 4096 || !value || /[\s\x00-\x1f]/.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) return null;
  const match = value.match(/^([^#]+?)(?:#L([1-9]\d{0,7})(?:-L[1-9]\d{0,7})?)?$/);
  if (!match) return null;
  let name;
  try { name = decodeURIComponent(match[1]); } catch { return null; }
  if (!name || /[\x00-\x1f]/.test(name) || /^[a-z][a-z0-9+.-]*:/i.test(name) || name.startsWith("//")) return null;
  return { path: name, line: match[2] ? Number(match[2]) : null };
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function workspaceFile(cwd, requested, io = fs) {
  if (typeof requested !== "string" || !requested || requested.length > 4096 || requested.includes("\0")) throw Error("Invalid file path");
  const root = await io.realpath(cwd);
  const candidate = path.resolve(root, requested);
  if (!inside(root, candidate)) throw Error("File is outside the workspace");
  const canonical = await io.realpath(candidate);
  if (!inside(root, canonical)) throw Error("File is outside the workspace");
  const stat = await io.stat(canonical);
  if (!stat.isFile()) throw Error("Not a regular file");
  return { path: canonical, size: stat.size, name: path.basename(canonical) };
}

async function attachmentFor(cwd, requested, io = fs) {
  const file = await workspaceFile(cwd, requested, io);
  if (file.size > MAX_ATTACHMENT) throw Error("Attachment exceeds 5 MiB");
  const ext = path.extname(file.path).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
    // Use bytes, not a mutable path or a remote URL, for the explicit attachment.
    const bytes = await io.readFile(file.path);
    if (bytes.length > MAX_ATTACHMENT) throw Error("Attachment exceeds 5 MiB");
    const mime = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp", ".gif": "gif" }[ext];
    return { name: file.name, input: { type: "image", url: "data:image/" + mime + ";base64," + bytes.toString("base64") } };
  }
  if (file.size > MAX_TEXT) throw Error("Text attachment exceeds 100 KB");
  const bytes = await io.readFile(file.path);
  if (bytes.length > MAX_TEXT || bytes.includes(0)) throw Error("Only bounded text or supported images can be attached");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { name: file.name, input: { type: "text", text: "User-attached file " + file.name + ":\n" + text, text_elements: [] } };
}

module.exports = { MAX_TEXT, MAX_DIFF, MAX_ATTACHMENTS, bounded, normalizeModels, projectItem, projectPlan, upsertItem, workspaceFile, attachmentFor, parseFileReference };
