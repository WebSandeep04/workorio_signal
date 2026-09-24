// AI run/detection logs — a detailed record of what each AI run actually
// did, separate from the lightweight "Last run status" summary already
// shown in Settings. Built specifically so real usage can be
// cross-checked against OpenAI's own Usage portal (exact timestamps,
// token counts, model, cost) and so a specific task's origin can be
// traced back to the exact run and decision that produced it.
//
// Retention: 45 days, purged automatically on every write — this is a
// detail log, not a permanent record, and is expected to accumulate
// much faster than the flagged-task store.

import fs from "fs";

const LOG_FILE = "ai-logs.json";
const RETENTION_DAYS = 45;

let cachedData = null;

function loadData() {
  if (cachedData) return cachedData;
  if (!fs.existsSync(LOG_FILE)) {
    cachedData = { entries: [], nextId: 1 };
    return cachedData;
  }
  try {
    cachedData = JSON.parse(fs.readFileSync(LOG_FILE, "utf-8"));
  } catch {
    cachedData = { entries: [], nextId: 1 };
  }
  return cachedData;
}

function saveData(data) {
  cachedData = data;
  fs.writeFileSync(LOG_FILE, JSON.stringify(data), "utf-8");
}

function purgeOld(data) {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 3600 * 1000;
  data.entries = data.entries.filter((e) => new Date(e.at).getTime() >= cutoff);
  return data;
}

// One entry per chat processed within a run (a "manual" or scheduled run
// can touch several chats — each gets its own log entry, since token/cost
// figures are naturally per-call, per-chat, not per whole run).
export function logAiRun({ slotId, chatName, accountLabel, model, promptTokens, completionTokens, cost, decisions }) {
  const data = loadData();
  const entry = {
    id: data.nextId++,
    at: new Date().toISOString(),
    slotId,
    chatName,
    accountLabel,
    model,
    promptTokens,
    completionTokens,
    cost,
    // Kept short and specific on purpose — enough to trace back to the
    // real task/message, not a full transcript dump.
    decisions: (decisions || []).map((d) => ({
      messageText: String(d.messageText || "").slice(0, 200),
      decision: d.decision,
      taskIdRef: d.taskIdRef ?? null,
    })),
  };
  data.entries.push(entry);
  purgeOld(data);
  saveData(data);
  return entry;
}

// Newest first, optionally capped — this can grow to hold 45 days of
// activity, so the API layer should always page or limit rather than
// return everything unconditionally.
export function getAiLogs({ limit = 200, before = null } = {}) {
  const data = loadData();
  let entries = data.entries.slice().sort((a, b) => new Date(b.at) - new Date(a.at));
  if (before) entries = entries.filter((e) => new Date(e.at) < new Date(before));
  return entries.slice(0, limit);
}

// Every slotId this app ever logs an AI run under, classified once here
// so the breakdown stays correct even as new slot ids get added
// elsewhere — a slot not explicitly listed falls into "other" rather
// than silently being mis-bucketed into one of the two real categories.
function classifySlot(slotId) {
  if (slotId === "narrative") return "narrative";
  if (slotId === "key_test") return "other";
  return "taskDetection"; // daytime, offday, manual, guidance_preview, and any extra-pass id
}

export function getAiLogsSummary() {
  const data = loadData();
  const totalCost = data.entries.reduce((sum, e) => sum + (e.cost || 0), 0);
  const byCategory = { taskDetection: 0, narrative: 0, other: 0 };
  for (const e of data.entries) {
    byCategory[classifySlot(e.slotId)] += e.cost || 0;
  }
  return {
    totalEntries: data.entries.length,
    totalCost,
    taskDetectionCost: byCategory.taskDetection,
    narrativeCost: byCategory.narrative,
    otherCost: byCategory.other,
    oldestEntry: data.entries.length ? data.entries.reduce((min, e) => (e.at < min ? e.at : min), data.entries[0].at) : null,
    retentionDays: RETENTION_DAYS,
  };
}

// Used exclusively by restore — see db.js's resetCache for the full explanation.
export function resetCache() {
  cachedData = null;
}
