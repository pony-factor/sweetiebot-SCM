"use strict";

const MAX_QUEUE = 10;
const MAX_QUEUE_TEXT = 200000;
const validText = text => typeof text === "string" && Boolean(text.trim()) && text.length <= 100000;
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);

function restoreQueue(entries) {
  const queue = [];
  let total = 0;
  for (const entry of Array.isArray(entries) ? entries.slice(0, MAX_QUEUE) : []) {
    if (!validId(entry?.id) || !validText(entry.text) || queue.some(e => e.id === entry.id)) continue;
    total += entry.text.length;
    if (total > MAX_QUEUE_TEXT) break;
    queue.push({ id: entry.id, text: entry.text });
  }
  return queue;
}

function restoreRecovery(value) {
  if (!value || typeof value !== "object") return null;
  return { turnId: validId(value.turnId) ? value.turnId : null, uncertain: true };
}

function restoreCompletion(value) {
  if (!validId(value?.turnId) || !["completed", "failed", "interrupted", "unknown"].includes(value.status) || !Number.isFinite(value.completedAt)) return null;
  return { turnId: value.turnId, status: value.status, completedAt: value.completedAt };
}

function canEnqueue(queue, text) {
  return validText(text) && queue.length < MAX_QUEUE && queue.reduce((sum, item) => sum + item.text.length, 0) + text.length <= MAX_QUEUE_TEXT;
}

function snapshot(tab) {
  return {
    id: tab.threadId,
    label: tab.label,
    queue: restoreQueue(tab.queue),
    recovery: restoreRecovery(tab.recovery),
    completion: restoreCompletion(tab.lastCompletion)
  };
}

module.exports = { MAX_QUEUE, validText, restoreQueue, restoreRecovery, restoreCompletion, canEnqueue, snapshot };
