import fs from "fs";
import crypto from "crypto";

const SETTINGS_FILE = "settings.json";

function defaultDigest() {
  return {
    enabled: false,
    frequency: "daily", // "daily" | "weekly"
    hours: [9], // IST hours (0-23) to send at — supports multiple times/day
    toEmail: "",
    smtpHost: "",
    smtpPort: 587,
    smtpUser: "",
    smtpPass: "",
    lastSentAt: null, // most recent send overall, for the "Last sent" display
    lastSentKeys: {}, // per-hour-slot occurrence key, keyed by hour — prevents double-sending that specific slot without blocking the others
  };
}

// Migrates the old single "hour" field (pre-multi-time-of-day support)
// into the new "hours" array, so existing installs don't lose their
// configured send time on upgrade.
function migrateDigest(raw) {
  const merged = { ...defaultDigest(), ...(raw || {}) };
  if (!Array.isArray(merged.hours) || !merged.hours.length) {
    merged.hours = raw && raw.hour != null ? [Number(raw.hour)] : [9];
  }
  return merged;
}

// New extra passes added after this app was already in use elsewhere
// won't appear for an existing installation on their own — the saved
// extraPasses array already exists and fully replaces the default one
// in the shallow merge above, arrays don't merge element-by-element.
// This appends any pass id introduced since, by id, so an existing
// schedule gains the new passes without losing any of its own
// customization to the ones already there. Runs on every load, so it's
// a no-op once a given id has been added once (or removed deliberately
// — a removed id is only ever re-added if it never existed before at all).
function migrateAiConfig(aiConfig) {
  const newPassesToIntroduce = [
    { id: "office_open", label: "Office-open sweep", enabled: true, hour: 10, minute: 0, lookbackHours: 12 },
    { id: "post_office_open", label: "Post-office-open sweep", enabled: true, hour: 10, minute: 30, lookbackHours: 1 },
  ];
  const existingIds = new Set((aiConfig.extraPasses || []).map((p) => p.id));
  const toAdd = newPassesToIntroduce.filter((p) => !existingIds.has(p.id));
  if (toAdd.length) {
    aiConfig.extraPasses = [...aiConfig.extraPasses, ...toAdd];
  }
  return aiConfig;
}

// AI Task Detection — a second, independent layer on top of the free
// rule-based scoring engine, never a replacement for it. Off by default;
// with it off, zero API calls happen and the app behaves exactly as it
// always has. See aiTaskDetector.js for the actual detection logic.
function defaultAiConfig() {
  return {
    enabled: false, // master switch
    detectNew: true, // sub-toggle: allowed to create brand-new tasks AI finds
    enrichExisting: true, // sub-toggle: allowed to add clean-language understanding onto tasks that already exist
    promptGuidance: "", // additive-only free text appended to the coded system prompt, never replacing it — see aiTaskDetector.js's buildPrompt(). Empty means the prompt is byte-for-byte identical to having no guidance at all.
    apiKey: "", // stored server-side only — never sent back to the frontend in full, see getAiConfigMasked()
    model: "gpt-5-nano",
    monthlyBudgetUsd: 3,
    spentThisMonthUsd: 0,
    spendMonthKey: null, // "2026-09" — detects month rollover so spend resets automatically
    paused: false, // true once the budget cap is hit this month; resets automatically next month
    pausedReason: null,
    budgetWarningThresholdPercent: 80, // an early heads-up before the hard pause, not instead of it
    budgetWarningSent: false, // this month's warning email already sent — prevents re-sending on every single AI run after crossing the threshold
    budgetPausedEmailSent: false, // same idea, for the "actually paused" email — separate flag since it's a separate, later moment
    budgetWarningActive: false, // for the in-app banner — true from the moment the threshold is crossed until month rollover, independent of whether the email itself succeeded
    narrativeEnabled: false, // separate toggle from the digest's own on/off — an AI-written grouped summary, shown in the digest email and a standalone page
    narrativeText: null,
    narrativeGeneratedAt: null, // only ever updated at three triggers now: a real digest send, a manual refresh, or (if enabled) the independent schedule below — never anything else
    narrativeScheduleEnabled: false, // off by default — a real, if small, recurring cost once turned on, so this stays deliberately opt-in rather than becoming a new default background job
    narrativeScheduleHours: 12, // how often, in hours, when the above is enabled — deliberately low-frequency by default (this is a periodic gut-check, not a live dashboard)
    narrativeReadMessages: false, // off by default — task-list-only remains the baseline behavior; this widens generation to also read recent raw messages, a meaningfully bigger and more expensive call
    narrativeMessageScopeHours: 48, // how far back to read, when narrativeReadMessages is on — only from chats that already have at least one open task, never every chat regardless of relevance
    usdToInrRate: 93, // configurable — used only to show an INR figure alongside USD cost displays; the real budget/spend tracking stays in USD throughout, since that's the currency OpenAI actually bills in
    officeHoursStartHour: 10,
    officeHoursEndHour: 19, // last hourly run; a separate 7:30 closing sweep covers the tail end
    daytimeFrequencyMinutes: 60,
    daytimeLookbackHours: 3,
    offDayFrequencyMinutes: 240,
    offDayLookbackHours: 6,
    officeDays: [1, 2, 3, 4, 5, 6], // 0=Sun..6=Sat; default Mon-Sat, Sunday runs the lighter off-day schedule
    extraPasses: [
      { id: "pre_office", label: "Pre-office sweep", enabled: true, hour: 9, minute: 45, lookbackHours: 12 },
      { id: "office_open", label: "Office-open sweep", enabled: true, hour: 10, minute: 0, lookbackHours: 12 },
      { id: "post_office_open", label: "Post-office-open sweep", enabled: true, hour: 10, minute: 30, lookbackHours: 1 },
      { id: "closing", label: "Closing sweep", enabled: true, hour: 19, minute: 30, lookbackHours: 1 },
      { id: "late_evening", label: "Late-evening pass", enabled: true, hour: 22, minute: 0, lookbackHours: 3 },
      { id: "overnight", label: "Overnight pass", enabled: true, hour: 2, minute: 0, lookbackHours: 6 },
    ],
    lastRuns: {}, // keyed by slot id -> { at, status: "ok"|"error", message, tasksCreated, tasksEnriched, followupsMatched }
    lastCheckedPerChat: {}, // chat_jid -> ISO timestamp of the newest message that chat's last AI run actually covered
    forceCheckCooldownUntil: null,
  };
}

function defaultThresholds() {
  return { confirmed: 30, possible: 15 };
}

// All three off by default (null = never flush). Deliberately three
// separate toggles, not one — messages, closed tasks, and open tasks
// carry very different risk if flushed carelessly. Open tasks
// specifically default to off even when the others are enabled, since
// losing track of something still unresolved is a meaningfully bigger
// deal than losing old chat context or an already-closed task.
function defaultRetention() {
  return {
    messageDays: null,
    closedTaskDays: null,
    openTaskDays: null,
  };
}

function loadSettings() {
  if (!fs.existsSync(SETTINGS_FILE)) {
    return {
      watchNames: [],
      customTags: [],
      webhookUrl: "",
      allMessagesWebhookUrl: "",
      digest: defaultDigest(),
      detectionThresholds: defaultThresholds(),
      aiConfig: defaultAiConfig(),
      freeDetectionEnabled: true,
      apiKey: null,
      webhookSecret: null,
      apiIpAllowlist: [],
      retention: defaultRetention(),
    };
  }
  try {
    const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
    return {
      watchNames: data.watchNames || [],
      customTags: data.customTags || [],
      webhookUrl: data.webhookUrl || "",
      allMessagesWebhookUrl: data.allMessagesWebhookUrl || "",
      digest: migrateDigest(data.digest),
      detectionThresholds: { ...defaultThresholds(), ...(data.detectionThresholds || {}) },
      aiConfig: migrateAiConfig({ ...defaultAiConfig(), ...(data.aiConfig || {}) }),
      freeDetectionEnabled: data.freeDetectionEnabled !== false, // default true — absent/undefined means on, matching every install before this setting existed
      apiKey: data.apiKey || null, // machine-to-machine access for a narrow, read-only allow-list of routes (see index.js) — never used for anything a session can already do that this shouldn't be able to
      webhookSecret: data.webhookSecret || null, // signs every outgoing webhook call so the receiver can verify it genuinely came from Signal — see webhook.js
      apiIpAllowlist: data.apiIpAllowlist || [], // empty = no restriction. Only ever checked for API-key-authenticated requests, never for a logged-in admin's own session — restricting the dashboard itself by IP was never the ask and risks an accidental lockout.
      retention: { ...defaultRetention(), ...(data.retention || {}) },
    };
  } catch {
    return {
      watchNames: [],
      customTags: [],
      webhookUrl: "",
      allMessagesWebhookUrl: "",
      digest: defaultDigest(),
      detectionThresholds: defaultThresholds(),
      aiConfig: defaultAiConfig(),
      freeDetectionEnabled: true,
      apiKey: null,
      webhookSecret: null,
      apiIpAllowlist: [],
      retention: defaultRetention(),
    };
  }
}

function saveSettings(settings) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), "utf-8");
}

// The raw API key must never be sent to the browser once set — this is
// the one place that decides what "the frontend's view of settings"
// looks like. Everywhere in the app that serves settings to the
// dashboard goes through this, not the raw loadSettings() result.
function maskAiConfig(aiConfig) {
  const { apiKey, ...rest } = aiConfig;
  return {
    ...rest,
    apiKeySet: !!apiKey,
    apiKeyPreview: apiKey ? `sk-...${apiKey.slice(-4)}` : null,
  };
}

export function getSettings() {
  const settings = loadSettings();
  return {
    ...settings,
    aiConfig: maskAiConfig(settings.aiConfig),
    // Same masking principle as the OpenAI key — the raw value is never
    // sent back to the browser once saved, only whether one exists and
    // a short preview to confirm which key is currently active.
    apiKey: undefined,
    apiKeySet: !!settings.apiKey,
    apiKeyPreview: settings.apiKey ? `${settings.apiKey.slice(0, 8)}...${settings.apiKey.slice(-4)}` : null,
    webhookSecret: undefined,
    webhookSecretSet: !!settings.webhookSecret,
    webhookSecretPreview: settings.webhookSecret ? `${settings.webhookSecret.slice(0, 8)}...${settings.webhookSecret.slice(-4)}` : null,
  };
}

// Server-side only — used exclusively by the auth middleware to check an
// incoming Bearer token. Never exposed through any API route.
export function getRawApiKey() {
  return loadSettings().apiKey;
}

// Generates a fresh, cryptographically random key and returns the FULL
// value exactly once, at the moment of creation — the one deliberate
// exception to "never send the raw value to the browser," since there's
// no other way for the admin to actually copy it into Workorio (or
// wherever) in the first place. Every read after this one is masked via
// getSettings() above, the same as the OpenAI key.
export function generateApiKey() {
  const settings = loadSettings();
  const key = "wsig_" + crypto.randomBytes(32).toString("hex");
  settings.apiKey = key;
  saveSettings(settings);
  return key;
}

export function clearApiKey() {
  const settings = loadSettings();
  settings.apiKey = null;
  saveSettings(settings);
}

// Server-side only — used exclusively by webhook.js to sign outgoing
// requests. Never exposed through any API route.
export function getRawWebhookSecret() {
  return loadSettings().webhookSecret;
}

export function generateWebhookSecret() {
  const settings = loadSettings();
  const secret = "whsec_" + crypto.randomBytes(32).toString("hex");
  settings.webhookSecret = secret;
  saveSettings(settings);
  return secret;
}

export function clearWebhookSecret() {
  const settings = loadSettings();
  settings.webhookSecret = null;
  saveSettings(settings);
}

// Server-side only — used exclusively by aiTaskDetector.js to actually
// call OpenAI. Never exposed through any API route.
export function getAiConfigWithKey() {
  return loadSettings().aiConfig;
}

export function setWatchNames(names) {
  const settings = loadSettings();
  settings.watchNames = [...new Set((names || []).map((n) => String(n).trim()).filter(Boolean))];
  saveSettings(settings);
  return settings;
}

export function addCustomTag(label, keywords) {
  const settings = loadSettings();
  const trimmedLabel = String(label || "").trim();
  const trimmedKeywords = (keywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  if (!trimmedLabel) throw new Error("Tag label can't be empty.");
  if (!trimmedKeywords.length) throw new Error("Add at least one keyword.");
  const id = "tag_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  settings.customTags.push({ id, label: trimmedLabel, keywords: trimmedKeywords });
  saveSettings(settings);
  return settings;
}

export function deleteCustomTag(id) {
  const settings = loadSettings();
  settings.customTags = settings.customTags.filter((t) => t.id !== id);
  saveSettings(settings);
  return settings;
}

// Edits an existing tag rule's label/keywords in place, keeping its id
// stable. Note: any message already tagged keeps whatever label text was
// stored on it at the time — this doesn't retroactively rename historical
// records, same as any other rule change (re-scan history if you want
// older messages to reflect the update going forward).
export function updateCustomTag(id, { label, keywords }) {
  const settings = loadSettings();
  const tag = settings.customTags.find((t) => t.id === id);
  if (!tag) throw new Error("Tag not found.");
  const trimmedLabel = String(label ?? tag.label).trim();
  const trimmedKeywords = (keywords ?? tag.keywords).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  if (!trimmedLabel) throw new Error("Tag label can't be empty.");
  if (!trimmedKeywords.length) throw new Error("Add at least one keyword.");
  tag.label = trimmedLabel;
  tag.keywords = trimmedKeywords;
  saveSettings(settings);
  return settings;
}

export function setWebhookUrl(url) {
  const settings = loadSettings();
  settings.webhookUrl = String(url || "").trim();
  saveSettings(settings);
  return settings;
}

export function setAllMessagesWebhookUrl(url) {
  const settings = loadSettings();
  settings.allMessagesWebhookUrl = String(url || "").trim();
  saveSettings(settings);
  return settings;
}

// Master switch for the ENTIRE free rule-based system — task scoring,
// mentions (real @mentions and watch names), and custom tags. Off means
// none of that runs on incoming messages at all; they're still stored as
// plain raw chat history (needed for the Chats view and as AI's own
// input either way), just never auto-classified by the free engine.
// Manual "Mark as task", the AI layer, and duplicate detection (which
// runs on ANY new task regardless of source) are all untouched by this —
// it only gates the automatic free detection specifically.
export function setFreeDetectionEnabled(enabled) {
  const settings = loadSettings();
  settings.freeDetectionEnabled = !!enabled;
  saveSettings(settings);
  return settings;
}

// Empty array = no restriction — only ever checked for API-key requests
// (see index.js), never for a logged-in admin's own browser session.
export function setApiIpAllowlist(ips) {
  const settings = loadSettings();
  settings.apiIpAllowlist = Array.isArray(ips) ? ips.map((ip) => String(ip).trim()).filter(Boolean) : [];
  saveSettings(settings);
  return settings;
}

export function setRetention(partial) {
  const settings = loadSettings();
  settings.retention = { ...settings.retention, ...partial };
  saveSettings(settings);
  return settings;
}

export function setDigestConfig(partial) {
  const settings = loadSettings();
  settings.digest = { ...settings.digest, ...partial };
  saveSettings(settings);
  return settings;
}

export function markDigestSent(occurrenceKey, hour) {
  const settings = loadSettings();
  settings.digest.lastSentAt = new Date().toISOString();
  if (hour != null) {
    settings.digest.lastSentKeys[hour] = occurrenceKey;
  }
  saveSettings(settings);
}

export function setDetectionThresholds(partial) {
  const settings = loadSettings();
  const merged = { ...settings.detectionThresholds, ...partial };
  const confirmed = Number(merged.confirmed);
  const possible = Number(merged.possible);
  if (!Number.isFinite(confirmed) || !Number.isFinite(possible)) {
    throw new Error("Thresholds must be numbers.");
  }
  if (possible >= confirmed) {
    throw new Error("The Possible threshold must be lower than the Confirmed threshold.");
  }
  settings.detectionThresholds = { confirmed, possible };
  saveSettings(settings);
  return settings;
}

// ---------------------------------------------------------------------
// AI Task Detection config
// ---------------------------------------------------------------------

export function setAiApiKey(key) {
  const settings = loadSettings();
  settings.aiConfig.apiKey = String(key || "").trim();
  saveSettings(settings);
  return maskAiConfig(settings.aiConfig);
}

export function clearAiApiKey() {
  const settings = loadSettings();
  settings.aiConfig.apiKey = "";
  settings.aiConfig.enabled = false; // no key means nothing can run — make that explicit rather than leaving a stale "on" switch
  saveSettings(settings);
  return maskAiConfig(settings.aiConfig);
}

// General config updates — toggles, model, budget, schedule. Deliberately
// does not accept apiKey here; that always goes through setAiApiKey so it
// can never be set to a partially-masked value by accident.
export function setAiConfig(partial) {
  const settings = loadSettings();
  const { apiKey, ...safePartial } = partial || {};
  settings.aiConfig = { ...settings.aiConfig, ...safePartial };

  const budget = Number(settings.aiConfig.monthlyBudgetUsd);
  if (!Number.isFinite(budget) || budget < 0) {
    throw new Error("Monthly budget must be a non-negative number.");
  }
  settings.aiConfig.monthlyBudgetUsd = budget;

  const warnPercent = Number(settings.aiConfig.budgetWarningThresholdPercent);
  settings.aiConfig.budgetWarningThresholdPercent = Number.isFinite(warnPercent) && warnPercent > 0 && warnPercent <= 100 ? warnPercent : 80;

  saveSettings(settings);
  return maskAiConfig(settings.aiConfig);
}

function currentMonthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// Called after every OpenAI call that actually completed (success or
// not — a failed call that still consumed tokens still costs money).
// Handles the month rollover and the auto-pause-on-budget-hit logic in
// one place, so every call site gets this for free. Also detects the
// warning-threshold and hard-pause moments and returns them as flags —
// settings.js can't send the actual email itself (digest.js already
// imports FROM here, so the reverse import would be circular), so the
// caller (aiTaskDetector.js) is responsible for actually sending it when
// these come back true, using digest.js's shared sendPlainEmail helper.
// Saves a freshly generated narrative — the one shared cache used by
// both the digest email and the standalone page, so they never drift
// out of sync with each other; whichever trigger fires most recently
// (a real send, or a manual refresh) is what both surfaces show.
export function saveNarrative(text) {
  const settings = loadSettings();
  settings.aiConfig.narrativeText = text;
  settings.aiConfig.narrativeGeneratedAt = new Date().toISOString();
  saveSettings(settings);
  return maskAiConfig(settings.aiConfig);
}

export function recordAiSpend(usd) {
  const settings = loadSettings();
  const ai = settings.aiConfig;
  const thisMonth = currentMonthKey();
  if (ai.spendMonthKey !== thisMonth) {
    ai.spendMonthKey = thisMonth;
    ai.spentThisMonthUsd = 0;
    ai.paused = false;
    ai.pausedReason = null;
    ai.budgetWarningSent = false;
    ai.budgetPausedEmailSent = false;
    ai.budgetWarningActive = false;
  }
  ai.spentThisMonthUsd = Math.round((ai.spentThisMonthUsd + usd) * 1_000_000) / 1_000_000;

  const percentUsed = ai.monthlyBudgetUsd > 0 ? (ai.spentThisMonthUsd / ai.monthlyBudgetUsd) * 100 : 0;
  let justCrossedWarning = false;
  let justPaused = false;

  if (percentUsed >= ai.budgetWarningThresholdPercent && !ai.budgetWarningSent) {
    ai.budgetWarningSent = true;
    ai.budgetWarningActive = true;
    justCrossedWarning = true;
  }

  if (ai.spentThisMonthUsd >= ai.monthlyBudgetUsd && !ai.paused) {
    ai.paused = true;
    ai.pausedReason = `Monthly budget of $${ai.monthlyBudgetUsd.toFixed(2)} reached (spent $${ai.spentThisMonthUsd.toFixed(2)}). Raise the budget or wait for next month to resume.`;
    if (!ai.budgetPausedEmailSent) {
      ai.budgetPausedEmailSent = true;
      justPaused = true;
    }
  }

  saveSettings(settings);
  return { ...maskAiConfig(ai), justCrossedWarning, justPaused };
}

export function recordAiRunStatus(slotId, status, detail = {}) {
  const settings = loadSettings();
  settings.aiConfig.lastRuns[slotId] = { at: new Date().toISOString(), status, ...detail };
  saveSettings(settings);
}

export function setForceCheckCooldown(untilIso) {
  const settings = loadSettings();
  settings.aiConfig.forceCheckCooldownUntil = untilIso;
  saveSettings(settings);
}

export function markChatCheckedByAi(chatJid, upToIso) {
  const settings = loadSettings();
  settings.aiConfig.lastCheckedPerChat[chatJid] = upToIso;
  saveSettings(settings);
}
