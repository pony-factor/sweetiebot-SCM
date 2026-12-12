"use strict";

// Owner-side task receipts are separate from transcripts and queue text.
// They never establish that a coding task or GitHub merge succeeded.
const MAX_RECORDS = 512;
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);
const phases = new Set(["reserved", "admitted", "uncertain", "not-admitted", "terminal", "reviewed"]);
const terminal = new Set(["completed", "failed", "interrupted", "unknown"]);
const blocking = new Set(["reserved", "admitted", "uncertain"]);
const validRecord = r => r && validId(r.requestId) && validId(r.threadId) && phases.has(r.phase) &&
  (r.turnId === null || validId(r.turnId)) && Number.isFinite(r.createdAt) &&
  (r.completion === null || terminal.has(r.completion)) &&
  typeof r.invalidated === "boolean";
const safeReceipt = r => ({
  requestId: r.requestId, threadId: r.threadId, turnId: r.turnId,
  phase: r.phase, completion: r.completion, createdAt: r.createdAt
});

function createDispatchLedger(state, backend) {
  let tail = Promise.resolve();
  const inFlight = new Set();
  const earlyCompletions = new Map();
  const key = (cwd, threadId) => "experimentalCodex.dispatch:" + JSON.stringify([cwd, threadId]);
  let generation = 0;
  const serialize = fn => {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  };
  const read = (cwd, threadId) => {
    const saved = state?.get(key(cwd, threadId));
    if (saved === undefined) return [];
    if (!Array.isArray(saved) || saved.length > MAX_RECORDS || !saved.every(r => validRecord(r) && r.threadId === threadId) ||
        new Set(saved.map(r => r.requestId)).size !== saved.length) throw Error("Invalid dispatch receipt journal");
    return saved.map(r => ({ ...r }));
  };
  const write = async (cwd, threadId, records) => {
    if (typeof state?.update !== "function") throw Error("Dispatch storage unavailable");
    await state.update(key(cwd, threadId), records);
  };
  const matches = (r, target) => r.requestId === target.requestId && r.threadId === target.threadId;
  const validTarget = target => target && typeof target.cwd === "string" && target.cwd &&
    validId(target.threadId) && validId(target.requestId);
  const copyTarget = target => ({ cwd: target?.cwd, threadId: target?.threadId, requestId: target?.requestId });
  const allowed = target => validTarget(target) && backend.workspace() === target.cwd;
  const session = target => backend.sessions().find(s => s.threadId === target.threadId && s.cwd === target.cwd);
  const ready = target => {
    const s = session(target);
    return allowed(target) && backend.canRoute(target.threadId) && s?.activity === "ready" &&
      !s.writeMode && !s.recoveryRequired && s.queuedCount === 0;
  };
  const flightKey = target => JSON.stringify([target.cwd, target.threadId, target.requestId]);
  function reconcile(record, completion) {
    if (!record.invalidated && record.phase === "admitted" && record.turnId &&
        completion?.turnId === record.turnId && terminal.has(completion.status)) {
      record.phase = "terminal";
      record.completion = completion.status;
      return true;
    }
    return false;
  }

  async function dispatch(target, text) {
    target = copyTarget(target);
    if (!allowed(target) || typeof text !== "string" || !text.trim() || text.length > 100000) return { status: "invalid" };
    const id = flightKey(target);
    const epoch = generation;
    let reservation;
    try {
      const result = await serialize(async () => {
        if (!allowed(target) || epoch !== generation) return { status: "unavailable" };
        const records = read(target.cwd, target.threadId);
        const previous = records.find(r => r.requestId === target.requestId);
        if (previous) return matches(previous, target) ? { status: "existing", receipt: safeReceipt(previous) } : { status: "conflict" };
        if (!ready(target)) return { status: "not-admitted" };
        if (records.length >= MAX_RECORDS) return { status: "journal-full" };
        if (records.some(r => r.threadId === target.threadId && blocking.has(r.phase))) return { status: "review-required" };
        reservation = { requestId: target.requestId, threadId: target.threadId, turnId: null, phase: "reserved", completion: null, createdAt: Date.now(), invalidated: false };
        records.push(reservation);
        await write(target.cwd, target.threadId, records);
        inFlight.add(id);
        return null;
      });
      if (result) return result;
    } catch { return { status: "storage-unavailable" }; }

    let result;
    try {
      // Recheck after the durable reservation; the host owns final admission.
      result = epoch === generation && ready(target) ? await backend.send(target.threadId, text) : { status: "not-admitted" };
    } catch { result = { status: "uncertain" }; }
    try {
      return await serialize(async () => {
        const records = read(target.cwd, target.threadId);
        const record = records.find(r => matches(r, target));
        if (!record || record.phase !== "reserved" || record.invalidated) return { status: "uncertain" };
        if (epoch !== generation && result?.status === "admitted") result = { status: "uncertain" };
        if (result?.status === "admitted" && result.threadId === target.threadId && validId(result.turnId)) {
          record.phase = "admitted";
          record.turnId = result.turnId;
          if (allowed(target)) {
            reconcile(record, earlyCompletions.get(id)?.get(record.turnId));
            reconcile(record, session(target)?.lastCompletion);
          }
        } else if (["not-admitted", "not-found"].includes(result?.status)) record.phase = "not-admitted";
        else record.phase = "uncertain";
        await write(target.cwd, target.threadId, records);
        return { status: record.phase, receipt: safeReceipt(record) };
      });
    } catch { return { status: "uncertain" }; }
    finally { inFlight.delete(id); earlyCompletions.delete(id); }
  }

  async function status(target) {
    target = copyTarget(target);
    if (!allowed(target)) return { status: "unavailable" };
    try {
      return await serialize(async () => {
        if (!allowed(target)) return { status: "unavailable" };
        const records = read(target.cwd, target.threadId);
        const record = records.find(r => matches(r, target));
        if (!record) return { status: "not-found" };
        let changed = false;
        if (record.phase === "reserved" && !inFlight.has(flightKey(target))) {
          record.phase = "uncertain";
          changed = true;
        }
        changed = reconcile(record, session(target)?.lastCompletion) || changed;
        if (changed) await write(target.cwd, target.threadId, records);
        return { status: record.phase, receipt: safeReceipt(record) };
      });
    } catch { return { status: "storage-unavailable" }; }
  }

  async function observe(cwd, threadId, completion) {
    if (backend.workspace() !== cwd || !validId(threadId) || !validId(completion?.turnId)) return;
    try {
      await serialize(async () => {
        if (backend.workspace() !== cwd) return;
        const records = read(cwd, threadId);
        let changed = false;
        for (const record of records) {
          const id = flightKey({ cwd, threadId, requestId: record.requestId });
          if (record.phase === "reserved" && inFlight.has(id) && terminal.has(completion.status)) {
            let candidates = earlyCompletions.get(id);
            if (!candidates) earlyCompletions.set(id, candidates = new Map());
            if (candidates.size < 8) candidates.set(completion.turnId, { turnId: completion.turnId, status: completion.status });
          }
          changed = reconcile(record, completion) || changed;
        }
        if (changed) await write(cwd, threadId, records);
      });
    } catch { /* A later status query may reconcile the same confirmed turn. */ }
  }

  async function invalidate(cwd, threadIds) {
    generation++;
    earlyCompletions.clear();
    if (!cwd) return;
    for (const threadId of new Set(threadIds.filter(validId))) {
      try {
        await serialize(async () => {
          const records = read(cwd, threadId);
          let changed = false;
          for (const record of records) if (blocking.has(record.phase)) {
            record.phase = "uncertain";
            record.invalidated = true;
            changed = true;
          }
          if (changed) await write(cwd, threadId, records);
        });
      } catch { /* A failed journal remains fail-closed for duplicate requests. */ }
    }
  }

  async function review(target) {
    target = copyTarget(target);
    if (!ready(target)) return { status: "not-admitted" };
    try {
      return await serialize(async () => {
        if (!ready(target) || inFlight.has(flightKey(target))) return { status: "not-admitted" };
        const records = read(target.cwd, target.threadId);
        const record = records.find(r => matches(r, target));
        if (!record || !blocking.has(record.phase)) return { status: "not-found" };
        record.phase = "reviewed";
        record.invalidated = true;
        await write(target.cwd, target.threadId, records);
        return { status: "reviewed", receipt: safeReceipt(record) };
      });
    } catch { return { status: "storage-unavailable" }; }
  }

  return { dispatch, status, observe, invalidate, review, suspend() { generation++; earlyCompletions.clear(); } };
}

module.exports = { createDispatchLedger };
