"use strict";

// Self-contained per-conversation draft and prompt recall state. Serialized
// alongside the renderer; no provider transport or permission logic lives here.
function createComposerState() {
  const drafts = new Map(), promptPositions = new Map();
  function promptHistory(tab) {
    return (tab?.messages || []).filter(item => item.role === "You" &&
      typeof item.text === "string" && !item.text.includes("[Attachment")).map(item => item.text).slice(-100);
  }
  function recall(key, tab, draft, direction) {
    const history = promptHistory(tab);
    if (!history.length) return null;
    const previous = promptPositions.get(key) || { index: history.length, original: draft };
    const index = Math.max(0, Math.min(history.length, previous.index + direction));
    const text = index === history.length ? previous.original : history[index];
    if (index === history.length) promptPositions.delete(key);
    else promptPositions.set(key, { ...previous, index });
    drafts.set(key, text);
    return text;
  }
  function accept(key, text, savedDraft) {
    promptPositions.delete(key);
    if ((drafts.get(key) ?? savedDraft) !== text) return false;
    drafts.set(key, "");
    return true;
  }
  return { drafts, promptPositions, promptHistory, recall, accept };
}

module.exports = { createComposerState };
