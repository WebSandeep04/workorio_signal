// A record of actual integration activity — webhook attempts and
// API-key-authenticated calls — separate from AI Logs (which is a much
// higher-volume, different kind of record). The point of this one is
// narrow and specific: answering "is Workorio actually receiving these,
// or silently failing" without digging through server logs.

import fs from "fs";

const LOG_FILE = "integration-logs.json";
const RETENTION_DAYS = 45; // same window as AI Logs, for consistency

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

export function logIntegrationEvent({ type, event, status, detail }) {
  const data = loadData();
  data.entries.push({
    id: data.nextId++,
    at: new Date().toISOString(),
    type, // "webhook" | "api"
    event, // for webhook: "flagged" | "status_changed" | etc; for api: the route hit, e.g. "/api/tasks"
    status, // "ok" | "failed"
    detail: detail || null, // error message on failure, or something short and useful on success
  });
  purgeOld(data);
  saveData(data);
}

export function getIntegrationLogs({ limit = 100 } = {}) {
  const data = loadData();
  return data.entries.slice().sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, limit);
}

// Used exclusively by restore — see db.js's resetCache for the full explanation.
export function resetCache() {
  cachedData = null;
}
