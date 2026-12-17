"use strict";

// Self-contained factory serialized into the nonce-protected webview. The host
// supplies narrowly scoped actions; rendering never interprets provider HTML.
function createConversationRenderer(document, markdown) {
  const byId = id => document.getElementById(id);
  function renderSessions(tabs, selected, select) {
    const filter = byId("filter").value.trim().toLowerCase();
    const list = byId("tabs");
    const focused = document.activeElement?.dataset?.sessionKey;
    const top = list.scrollTop;
    const visible = tabs.filter(tab => [tab.providerLabel, tab.label].filter(Boolean).join(" ").toLowerCase().includes(filter));
    list.replaceChildren(...visible.map(tab => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "session";
      button.dataset.sessionKey = tab.key;
      button.setAttribute("aria-pressed", String(tab.key === selected));
      const label = document.createElement("span");
      label.className = "session-label";
      label.textContent = tab.providerLabel ? tab.providerLabel + " · " + tab.label : tab.label;
      label.title = label.textContent;
      const status = document.createElement("span");
      status.className = "session-state";
      const completion = { completed: "Finished", failed: "Failed", interrupted: "Stopped" }[tab.completion?.status];
      status.textContent = tab.busy || tab.starting ? "Working" : tab.reconnectable ? "Offline" : completion || (tab.canSend ? "Ready" : "Idle");
      if (tab.approvalCount) status.textContent = "Request (" + tab.approvalCount + ")";
      if (tab.queue?.length) status.textContent += " · " + tab.queue.length + (tab.queuePaused ? " paused" : " queued");
      if (tab.recovery) status.textContent = "Review" + (tab.queue?.length ? " · " + tab.queue.length : "");
      button.append(label, status);
      button.onclick = () => select(tab.key);
      return button;
    }));
    if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = tabs.length ? "No matching sessions." : "No conversations yet.";
      list.append(empty);
    }
    if (focused) [...list.children].find(el => el.dataset.sessionKey === focused)?.focus({ preventScroll: true });
    list.scrollTop = top;
  }

  function renderMessage(message, key, index, prior, expanded, options) {
    const item = prior?.node || document.createElement("article");
    item.className = message.role === "You" ? "message you" : message.role === "Tool" ? "message tool" : "message";
    const assistant = message.role === "Assistant" || message.role === "Codex";
    const actions = { copy: options.copy };
    if (assistant && options.openFile) actions.openFile = options.openFile;
    const role = document.createElement("div");
    role.className = "message-role";
    role.textContent = message.role === "Tool" ? (message.kind === "reasoningSummary" ? "Reasoning summary" : message.kind === "turnPlan" ? "Plan" : message.kind || "Tool") + " · " + (message.status || "") : assistant ? options.providerLabel || message.role : message.role;
    const body = document.createElement(message.role === "Tool" && !["reasoningSummary","turnPlan"].includes(message.kind) ? "pre" : "div");
    body.className = "message-text";
    if (assistant || message.kind === "reasoningSummary") { body.className += " markdown"; markdown(document, body, message.text, actions); }
    else if (message.kind === "turnPlan") {
      if (message.text) { const p = document.createElement("p"); p.textContent = message.text; body.append(p); }
      for (const step of message.steps || []) {
        const row = document.createElement("div"); row.className = "plan-step";
        const check = document.createElement("input"); check.type = "checkbox"; check.disabled = true; check.checked = step.status === "completed"; check.setAttribute("aria-label", step.status);
        const label = document.createElement("span"); label.textContent = step.step + (step.status === "inProgress" ? " (in progress)" : "");
        row.append(check, label); body.append(row);
      }
    } else body.textContent = message.text;
    const copy = document.createElement("button"); copy.type = "button"; copy.textContent = "Copy"; copy.onclick = () => actions.copy(message.text);
    const content = [role, body, copy];
    for (const [agentIndex, agent] of (message.agents || []).entries()) {
      const row = document.createElement("div"); row.className = "subagent-result";
      const heading = document.createElement("strong");
      heading.textContent = "Agent " + (agentIndex + 1) + " · " + (agent.status || "unknown");
      const thread = document.createElement("span"); thread.className = "muted";
      thread.textContent = "Thread " + agent.threadId;
      const result = document.createElement("pre"); result.className = "message-text";
      result.textContent = agent.loading ? "Loading subagent result…" : agent.result || agent.error || "Waiting for the agent to finish.";
      row.append(heading, thread, result);
      content.push(row);
    }
    for (const path of options.openArtifact ? message.files || [] : []) {
      const row = document.createElement("div"); row.className = "file-actions";
      for (const diff of [false, true]) {
        const button = document.createElement("button"); button.type = "button";
        button.textContent = diff ? "Git diff" : "Open " + path;
        button.onclick = () => options.openArtifact(path, diff);
        row.append(button);
      }
      content.push(row);
    }
    if (message.role === "Tool") {
      const details = document.createElement("details"), summary = document.createElement("summary");
      summary.textContent = role.textContent;
      const stateKey = JSON.stringify([key, index, message.turnId, message.id]);
      details.open = prior?.details?.open ?? expanded.get(stateKey) ?? (message.kind === "turnPlan" || message.status === "inProgress");
      details.ontoggle = () => { expanded.set(stateKey, details.open); if (expanded.size > 1000) expanded.delete(expanded.keys().next().value); };
      details.append(summary, ...content); item.replaceChildren(details);
      return { node: item, details };
    }
    item.replaceChildren(...content);
    return { node: item };
  }

  return { renderSessions, renderMessage };
}

module.exports = { createConversationRenderer };
