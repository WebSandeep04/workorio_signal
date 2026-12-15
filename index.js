import express from "express";
import { ZipArchive } from "archiver";
import session from "express-session";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import {
  initSavedAccounts,
  listAccounts,
  createAccount,
  logoutAccount,
  removeAccount,
  setAccountLabel,
} from "./accounts.js";
import { getMessages, getChatList, getTaskLikeMessages, updateTaskStatus, getMentionedMessages, getTaggedMessages, getAnalytics, getAllFlaggedMessages, rescanAllMessages, flushPendingSave, manuallyFlagAsTask, updateTaskAssignee, confirmPossibleTask, getReviewQueueMessages, getCounts, updateTaskDueDate, clearDuplicateFlag, dismissReviewItem, confirmLooksDone, setAiFeedback, getAiFeedbackRecords, flushOldMessages, flushOldClosedTasks, flushOldOpenTasks, resetCache as resetDbCache } from "./db.js";
import { resetCache as resetContactsCache } from "./contacts.js";
import { resetCache as resetAiLogsCache } from "./aiLogs.js";
import { resetCache as resetIntegrationLogsCache } from "./integrationLogs.js";
import multer from "multer";
import unzipper from "unzipper";
import { getStaff, addStaffMember, updateStaffMember, deleteStaffMember } from "./staff.js";
import { getClients, getClientCompanies, addClient, updateClient, deleteClient } from "./clients.js";
import { buildFinalTaskPayload, sendTestWebhook } from "./webhook.js";
import { logIntegrationEvent, getIntegrationLogs } from "./integrationLogs.js";
import { getSettings, setWatchNames, addCustomTag, updateCustomTag, deleteCustomTag, setWebhookUrl, setAllMessagesWebhookUrl, setDigestConfig, setDetectionThresholds, setAiApiKey, clearAiApiKey, setAiConfig, setForceCheckCooldown, getAiConfigWithKey, setFreeDetectionEnabled, generateApiKey, clearApiKey, getRawApiKey, generateWebhookSecret, clearWebhookSecret, setApiIpAllowlist, setRetention } from "./settings.js";
import { sendDigestNow, scheduleDigestChecks } from "./digest.js";
import { runAiCheck, scheduleAiChecks, previewGuidance, getNextScheduledCheck, testApiKey, generateNarrative } from "./aiTaskDetector.js";
import { getAiLogs, getAiLogsSummary } from "./aiLogs.js";
import { BUILD_NUMBER, BUILD_DATE } from "./version.js";

// -------- Crash safety --------
process.on("uncaughtException", (err) => {
  console.error("⚠️  Uncaught exception (continuing):", err);
});
process.on("unhandledRejection", (err) => {
  console.error("⚠️  Unhandled rejection (continuing):", err);
});

// Make sure a debounced (not-yet-written) message save isn't lost on a
// normal stop — Ctrl+C or a hosting platform's graceful restart.
function shutdown() {
  console.log("Shutting down — flushing any pending saves...");
  flushPendingSave();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// -------- Password + session setup --------
// Priority: DASHBOARD_PASSWORD env var (set this via your hosting panel for
// a real deployment) > password.txt in this folder > auto-generated on
// first run (written to password.txt and printed once, here, in the logs).
function loadPassword() {
  if (process.env.DASHBOARD_PASSWORD) return process.env.DASHBOARD_PASSWORD;

  const FILE = "password.txt";
  if (fs.existsSync(FILE)) {
    const pw = fs.readFileSync(FILE, "utf-8").trim();
    if (pw) return pw;
  }

  const generated = crypto.randomBytes(6).toString("hex");
  fs.writeFileSync(FILE, generated, "utf-8");
  console.log("\n🔐 No password configured — generated one for you:");
  console.log(`   ${generated}`);
  console.log("   (saved to password.txt — open that file any time to view or change it)\n");
  return generated;
}

// A persisted session secret means restarting the app doesn't invalidate
// the signing key — though the in-memory session store still means
// everyone needs to log in again after a restart either way (fine for a
// personal single-user tool; see README for the full explanation).
function loadOrCreateSessionSecret() {
  const FILE = "session-secret.txt";
  if (fs.existsSync(FILE)) return fs.readFileSync(FILE, "utf-8").trim();
  const secret = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(FILE, secret, "utf-8");
  return secret;
}

const DASHBOARD_PASSWORD = loadPassword();
const SESSION_SECRET = loadOrCreateSessionSecret();

function passwordMatches(input) {
  const a = Buffer.from(String(input || ""));
  const b = Buffer.from(DASHBOARD_PASSWORD);
  if (a.length !== b.length) return false; // timingSafeEqual requires equal length
  return crypto.timingSafeEqual(a, b);
}

const app = express();
app.set("trust proxy", 1); // needed for secure cookies to work behind most hosting reverse proxies

// Standard protective headers (clickjacking, MIME-sniffing, etc.).
// Content-Security-Policy is deliberately left off: this whole dashboard
// is one self-contained HTML file with inline <script>/<style> and no
// external resources — helmet's default CSP blocks inline content by
// default, which would break the entire app. Everything else helmet sets
// still applies normally.
app.use(helmet({ contentSecurityPolicy: false }));

app.use(express.json({ limit: "500kb" })); // explicit rather than relying on Express's implicit default — bounds any single request's payload
app.use(
  session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: "auto", // sends the cookie securely automatically once served over HTTPS
      sameSite: "lax", // real CSRF hardening: a malicious external site can't ride your logged-in session to make state-changing requests here
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days — was 30; shorter window on business data
    },
  })
);

// Backup rate limiting on login specifically, independent of whatever
// Cloudflare (or any other front-end) does — so this protection doesn't
// depend on a particular hosting/CDN plan tier. 8 attempts per 15 minutes
// per IP is enough headroom for a genuine typo or two, tight enough to
// meaningfully slow down password guessing.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts. Try again in a few minutes." },
});

// A separate, much more generous limit across every API route generally
// — not aimed at a real login attacker (that's the stricter limiter
// above), but a safety net against a stuck browser tab hammering the
// API in a loop, a runaway script, or a compromised session being
// abused, none of which a true DDoS-scale defense (that's Cloudflare's
// job, sitting in front of this) is designed to catch. 300 requests/min
// per IP is far above what normal polling-based usage ever needs — the
// dashboard's own background refresh is roughly 1 request every 3
// seconds per open tab.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Slow down and try again shortly." },
});
app.use("/api/", apiLimiter);

// -------- Public routes (no login required) --------
app.get("/login.html", (req, res) => {
  res.sendFile(path.join(process.cwd(), "dashboard", "login.html"));
});

// PWA files — manifest, service worker, and icons. These must stay public:
// browsers fetch them automatically while deciding whether to offer
// "Add to Home Screen", often before any login has happened, and if
// requireAuth caught them first it would silently redirect these to
// login.html instead of serving real JSON/JS/images — breaking install
// entirely (and, for the service worker specifically, registering it
// against the login page's HTML rather than the real script). None of
// these files contain any account data — just app metadata and icons.
const PWA_ASSETS = ["manifest.json", "sw.js", "icon-192.png", "icon-512.png", "icon-512-maskable.png"];
for (const file of PWA_ASSETS) {
  app.get(`/${file}`, (req, res) => {
    res.sendFile(path.join(process.cwd(), "dashboard", file));
  });
}

app.post("/api/login", loginLimiter, (req, res) => {
  const ip = req.ip || "unknown";
  if (passwordMatches(req.body?.password)) {
    req.session.authenticated = true;
    console.log(`[login] successful login from ${ip} at ${new Date().toISOString()}`);
    return res.json({ ok: true });
  }
  console.log(`[login] FAILED login attempt from ${ip} at ${new Date().toISOString()}`);
  return res.status(401).json({ error: "Incorrect password." });
});

// Public on purpose — needs to be visible on the login page too, before
// anyone's authenticated, so "which build is running" is answerable at
// a glance without needing to log in first.
app.get("/api/version", (req, res) => {
  res.json({ number: BUILD_NUMBER, date: BUILD_DATE });
});

// -------- Everything below requires login --------
function apiKeyMatches(providedKey, realKey) {
  if (!providedKey || !realKey) return false;
  const a = Buffer.from(providedKey);
  const b = Buffer.from(realKey);
  if (a.length !== b.length) return false; // timingSafeEqual requires equal length
  return crypto.timingSafeEqual(a, b);
}

// Read-only, task-fetching routes only — deliberately narrow. An API
// key should never be able to do anything a leaked session cookie
// couldn't already do, but scoping it this tightly means a leaked key
// specifically can't touch settings, staff/client directories, AI
// config, or anything else — only ever read tasks.
const API_KEY_ALLOWED_PATHS = new Set(["/api/tasks", "/api/counts"]);

function requireAuth(req, res, next) {
  if (req.session?.authenticated) return next();

  if (API_KEY_ALLOWED_PATHS.has(req.path)) {
    const authHeader = req.get("Authorization") || "";
    const providedKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
    if (apiKeyMatches(providedKey, getRawApiKey())) {
      const allowlist = getSettings().apiIpAllowlist;
      // Empty allowlist = no restriction, the default. Only checked for
      // API-key requests — a logged-in admin's own session is never
      // subject to this, so there's no risk of an accidental self-lockout.
      if (!allowlist.length || allowlist.includes(req.ip)) {
        logIntegrationEvent({ type: "api", event: req.path, status: "ok" });
        return next();
      }
      logIntegrationEvent({ type: "api", event: req.path, status: "failed", detail: `IP ${req.ip} not on allowlist` });
      return res.status(403).json({ error: "This IP address is not on the allowlist." });
    }
  }

  if (req.path.startsWith("/api/")) {
    return res.status(401).json({ error: "Not logged in." });
  }
  return res.redirect("/login.html");
}
app.use(requireAuth);

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.use(express.static("dashboard"));

// -------- Accounts --------
app.get("/api/accounts", (req, res) => {
  res.json(listAccounts());
});

app.post("/api/accounts", async (req, res) => {
  try {
    const id = await createAccount();
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/accounts/:id/logout", async (req, res) => {
  try {
    await logoutAccount(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/accounts/:id", async (req, res) => {
  try {
    await removeAccount(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/accounts/:id", async (req, res) => {
  try {
    setAccountLabel(req.params.id, req.body?.label);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// -------- Messages / chats --------
app.get("/api/messages", (req, res) => {
  const { account_id, chat_name, limit } = req.query;
  res.json(getMessages({ account_id, chat_name, limit: limit ? Number(limit) : undefined }));
});

app.get("/api/chats", (req, res) => {
  const { account_id } = req.query;
  res.json(getChatList({ account_id }));
});

app.post("/api/messages/:id/flag-as-task", (req, res) => {
  try {
    const item = manuallyFlagAsTask(req.params.id, req.body?.dueDate, req.body?.dueDateIso, req.body?.note);
    res.json({ ok: true, item });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/messages/:id/dismiss-review", (req, res) => {
  try {
    const item = dismissReviewItem(req.params.id);
    res.json({ ok: true, item });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// -------- Free, rule-based task detection --------
app.get("/api/tasks", (req, res) => {
  const { account_id, status, classification, dueToday, dueTomorrow, aiTouched } = req.query;
  const tasks = getTaskLikeMessages({
    account_id,
    status,
    classification,
    dueToday: dueToday === "true",
    dueTomorrow: dueTomorrow === "true",
    aiTouched: aiTouched === "true",
  });
  // "final" is the same reconciled shape the webhook sends — added
  // non-destructively alongside every existing raw field (which
  // Signal's own dashboard already depends on and keeps using
  // unchanged), specifically so an external consumer like Workorio has
  // one complete, already-reconciled object to read regardless of
  // whether it got here by polling or by webhook.
  res.json(tasks.map((t) => ({ ...t, final: buildFinalTaskPayload(t) })));
});

app.post("/api/tasks/:messageId/status", (req, res) => {
  try {
    const msg = updateTaskStatus(req.params.messageId, req.body?.status, req.body?.note);
    res.json({ ok: true, message: msg });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/tasks/:messageId/confirm", (req, res) => {
  try {
    const msg = confirmPossibleTask(req.params.messageId);
    res.json({ ok: true, message: msg });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/tasks/:messageId/assignee", (req, res) => {
  try {
    const msg = updateTaskAssignee(req.params.messageId, req.body?.name, req.body?.phone);
    res.json({ ok: true, message: msg });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/tasks/:messageId/due-date", (req, res) => {
  try {
    const msg = updateTaskDueDate(req.params.messageId, req.body?.dueDate, req.body?.dueDateIso);
    res.json({ ok: true, message: msg });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/tasks/:messageId/clear-duplicate", (req, res) => {
  try {
    const msg = clearDuplicateFlag(req.params.messageId);
    res.json({ ok: true, message: msg });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// -------- Staff directory --------
app.get("/api/staff", (req, res) => {
  res.json(getStaff());
});

app.post("/api/staff", (req, res) => {
  try {
    res.json(addStaffMember(req.body?.name, req.body?.phone, req.body?.role));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/staff/:id", (req, res) => {
  try {
    res.json(updateStaffMember(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/staff/:id", (req, res) => {
  try {
    res.json(deleteStaffMember(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// -------- Client directory --------
app.get("/api/clients", (req, res) => {
  res.json(getClients());
});

app.get("/api/clients/companies", (req, res) => {
  res.json(getClientCompanies());
});

app.post("/api/clients", (req, res) => {
  try {
    res.json(addClient(req.body?.name, req.body?.phone, req.body?.company));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/clients/:id", (req, res) => {
  try {
    res.json(updateClient(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/clients/:id", (req, res) => {
  try {
    res.json(deleteClient(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// -------- Unified "everything flagged" view --------
app.get("/api/flagged", (req, res) => {
  const { account_id, type } = req.query;
  res.json(getAllFlaggedMessages({ account_id, type }));
});

// -------- Review queue: Possible tasks + Mentions + Tags combined --------
app.get("/api/review", (req, res) => {
  const { account_id, type } = req.query;
  res.json(getReviewQueueMessages({ account_id, type }));
});

// -------- Lightweight counts for rail notification badges --------
app.get("/api/counts", (req, res) => {
  const { account_id } = req.query;
  res.json(getCounts({ account_id }));
});

// -------- Mentions --------
app.get("/api/mentions", (req, res) => {
  const { account_id } = req.query;
  res.json(getMentionedMessages({ account_id }));
});

// -------- Custom tags --------
app.get("/api/tagged", (req, res) => {
  const { account_id, tag } = req.query;
  res.json(getTaggedMessages({ account_id, tag }));
});

// -------- Analytics --------
app.get("/api/analytics", (req, res) => {
  const { account_id, days } = req.query;
  res.json(getAnalytics({ account_id, days: days ? Number(days) : undefined }));
});

// -------- Settings (watch names + custom tag rules) --------
app.get("/api/settings", (req, res) => {
  res.json(getSettings());
});

app.put("/api/settings/watch-names", (req, res) => {
  try {
    res.json(setWatchNames(req.body?.names));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/settings/custom-tags", (req, res) => {
  try {
    res.json(addCustomTag(req.body?.label, req.body?.keywords));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/settings/custom-tags/:id", (req, res) => {
  try {
    res.json(updateCustomTag(req.params.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/settings/custom-tags/:id", (req, res) => {
  try {
    res.json(deleteCustomTag(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/settings/webhook", (req, res) => {
  try {
    res.json(setWebhookUrl(req.body?.url));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/settings/all-messages-webhook", (req, res) => {
  try {
    res.json(setAllMessagesWebhookUrl(req.body?.url));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/settings/digest", (req, res) => {
  try {
    res.json(setDigestConfig(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/settings/thresholds", (req, res) => {
  try {
    res.json(setDetectionThresholds(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Master switch for the entire free rule-based system (task scoring,
// mentions, custom tags) — separate from the AI layer's own toggle.
app.put("/api/settings/free-detection", (req, res) => {
  try {
    res.json(setFreeDetectionEnabled(!!req.body?.enabled));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Machine-to-machine API access, for a system like Workorio to poll
// /api/tasks and /api/counts directly rather than needing a logged-in
// browser session. Deliberately requires a genuine logged-in session to
// generate or revoke — the key itself can only ever read tasks, never
// change this or anything else.
app.post("/api/settings/api-key/generate", (req, res) => {
  const fullKey = generateApiKey();
  res.json({ apiKey: fullKey }); // the one and only time the raw value is ever sent to the browser
});

app.delete("/api/settings/api-key", (req, res) => {
  clearApiKey();
  res.json({ ok: true });
});

// Signs every outgoing webhook call — see webhook.js for the actual
// signing logic and what a receiver needs to do to verify it.
app.post("/api/settings/webhook-secret/generate", (req, res) => {
  const fullSecret = generateWebhookSecret();
  res.json({ webhookSecret: fullSecret }); // the one and only time the raw value is ever sent to the browser
});

app.delete("/api/settings/webhook-secret", (req, res) => {
  clearWebhookSecret();
  res.json({ ok: true });
});

// IP allowlist for API-key requests only (never the admin's own session
// — see requireAuth above). Empty array clears the restriction entirely.
app.put("/api/settings/ip-allowlist", (req, res) => {
  res.json(setApiIpAllowlist(req.body?.ips || []));
});

app.get("/api/integration-logs", (req, res) => {
  res.json(getIntegrationLogs());
});

app.put("/api/settings/retention", (req, res) => {
  const { messageDays, closedTaskDays, openTaskDays } = req.body || {};
  res.json(setRetention({ messageDays: messageDays || null, closedTaskDays: closedTaskDays || null, openTaskDays: openTaskDays || null }));
});

// -------- AI Task Detection --------
// A second, independent layer on top of the free scoring engine above —
// see aiTaskDetector.js. Every route here only ever touches AI-specific
// state; nothing about the free system's own routes changes.

app.post("/api/ai/api-key", (req, res) => {
  try {
    res.json(setAiApiKey(req.body?.apiKey));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/ai/api-key", (req, res) => {
  try {
    res.json(clearAiApiKey());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/ai/api-key/test", async (req, res) => {
  const ai = getAiConfigWithKey();
  if (!ai.apiKey) return res.status(400).json({ ok: false, error: "No key saved yet — save one first." });
  try {
    const result = await testApiKey(ai.apiKey);
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// The shared narrative cache — read-only here. Only ever regenerated by
// a real digest send (see digest.js) or the explicit refresh route below.
app.get("/api/ai/narrative", (req, res) => {
  const ai = getAiConfigWithKey();
  res.json({ text: ai.narrativeText, generatedAt: ai.narrativeGeneratedAt, enabled: ai.narrativeEnabled });
});

app.post("/api/ai/narrative/refresh", async (req, res) => {
  try {
    const result = await generateNarrative();
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/ai/config", (req, res) => {
  try {
    res.json(setAiConfig(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/ai/config", (req, res) => {
  const aiConfig = getSettings().aiConfig;
  res.json({ ...aiConfig, nextCheck: getNextScheduledCheck(aiConfig) });
});

// A short cooldown after each manual trigger, independent of the
// scheduled runs — stops an accidental double-tap from burning through
// extra API calls back-to-back.
const FORCE_CHECK_COOLDOWN_MS = 2 * 60 * 1000;

app.post("/api/ai/run-now", async (req, res) => {
  const ai = getAiConfigWithKey();
  if (ai.forceCheckCooldownUntil && new Date(ai.forceCheckCooldownUntil) > new Date()) {
    const secondsLeft = Math.ceil((new Date(ai.forceCheckCooldownUntil) - new Date()) / 1000);
    return res.status(429).json({ error: `Wait ${secondsLeft}s before running again.` });
  }
  setForceCheckCooldown(new Date(Date.now() + FORCE_CHECK_COOLDOWN_MS).toISOString());
  try {
    const result = await runAiCheck({ slotId: "manual", lookbackHours: ai.daytimeLookbackHours || 3 });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Dry-run test of a draft prompt-guidance edit before saving it — never
// touches real task data, only real API spend (tracked honestly like any
// other call).
app.post("/api/ai/preview-prompt", async (req, res) => {
  try {
    const result = await previewGuidance({
      draftGuidance: req.body?.draftGuidance || "",
      customTestMessages: req.body?.customTestMessages || "",
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// AI Logs — a detailed, per-run record separate from the lightweight
// "Last run status" summary, kept 45 days (see aiLogs.js).
app.get("/api/ai/logs", (req, res) => {
  const { limit, before } = req.query;
  res.json(getAiLogs({ limit: limit ? Number(limit) : 200, before: before || null }));
});

app.get("/api/ai/logs/summary", (req, res) => {
  res.json(getAiLogsSummary());
});

app.get("/api/ai/feedback", (req, res) => {
  const rating = ["up", "down", "all"].includes(req.query.rating) ? req.query.rating : "down";
  res.json(getAiFeedbackRecords({ rating }));
});

app.post("/api/tasks/:id/confirm-done", (req, res) => {
  try {
    res.json(confirmLooksDone(req.params.id, !!req.body?.isDone));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Thumbs up/down on an AI decision — a saved record only, reviewed
// manually later to inform prompt changes; nothing here automatically
// changes AI behavior.
app.post("/api/tasks/:id/ai-feedback", (req, res) => {
  try {
    res.json(setAiFeedback(req.params.id, req.body?.rating ?? null, req.body?.reason));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/server-time", (req, res) => {
  const now = new Date();
  res.json({
    iso: now.toISOString(),
    hour: now.getHours(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    localString: now.toString(),
  });
});

app.post("/api/digest/send-now", async (req, res) => {
  try {
    res.json(await sendDigestNow());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/webhook/test", async (req, res) => {
  try {
    res.json(await sendTestWebhook());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// -------- Re-scan history with current rules --------
app.post("/api/rescan", (req, res) => {
  try {
    res.json(rescanAllMessages());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Backup — bundles every data file into one downloadable zip. Restore is
// deliberately NOT a live in-app action: while the server is running, it
// holds these files open and cached in memory, so having it overwrite
// its own data files out from under itself is a real risk not worth
// taking for one extra manual step. To restore: stop the server, extract
// the zip into the app folder, restart. auth_info/ (the WhatsApp
// session) is deliberately excluded — restoring it while the original
// session might still be active elsewhere risks WhatsApp treating it as
// a conflict and forcing a logout. Re-link via QR after a real restore
// instead. Only files that actually exist are included — a fresh
// install with nothing yet still produces a valid (mostly empty) backup.
const BACKUP_FILES = [
  "messages.json",
  "flagged.json",
  "settings.json",
  "staff.json",
  "clients.json",
  "contacts.json",
  "accounts.json",
  "ai-logs.json",
  "integration-logs.json",
  "password.txt",
  "session-secret.txt",
];

app.get("/api/backup", (req, res) => {
  flushPendingSave(); // make sure any debounced-but-not-yet-written data is on disk before we bundle it
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="workorio-signal-backup-${timestamp}.zip"`);

  const archive = new ZipArchive({ zlib: { level: 9 } });
  archive.on("error", (err) => {
    console.error("Backup archive error:", err.message);
    if (!res.headersSent) res.status(500).end();
  });
  archive.pipe(res);

  for (const file of BACKUP_FILES) {
    if (fs.existsSync(file)) archive.file(file, { name: file });
  }
  archive.finalize();
});

// Restore — the in-app counterpart to backup, upload a previously
// downloaded backup zip and have it applied without needing to stop the
// server first (for everything except the WhatsApp session, which is
// still handled separately below).
//
// Deliberately excludes accounts.json / auth_info even if present in the
// uploaded zip: the WhatsApp connection is tied to a live socket, not
// just a file, so restoring it while a real connection might already be
// active risks a mismatch between what the socket thinks is connected
// and what the file now claims. Re-linking via QR after a restore is
// the intended path, exactly as it already is for a manual restore.
//
// Order matters here, and got this exact sequence from a real bug found
// while building it: any pending debounced write (messages.json/
// flagged.json use a short debounce, not an immediate write) MUST be
// flushed and cancelled BEFORE the cache is reset — otherwise that
// pending write later fires using the just-nulled cache and writes the
// literal string "null" over the freshly restored file. Flush first,
// then overwrite files, then reset caches — never the other order.
const RESTORABLE_FILES = new Set([
  "messages.json",
  "flagged.json",
  "settings.json",
  "staff.json",
  "clients.json",
  "contacts.json",
  "ai-logs.json",
  "integration-logs.json",
  "password.txt",
  "session-secret.txt",
]);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

app.post("/api/restore", upload.single("backup"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded." });

  try {
    flushPendingSave(); // see the ordering note above — this must happen before anything else

    const directory = await unzipper.Open.buffer(req.file.buffer);
    const restoredFiles = [];
    const skippedFiles = new Set();

    for (const entry of directory.files) {
      if (entry.type !== "File") continue;
      const baseName = path.basename(entry.path);
      if (!RESTORABLE_FILES.has(baseName)) {
        skippedFiles.add(baseName);
        continue; // silently ignored — including accounts.json or any auth_info/ path, even if somehow present
      }
      const content = await entry.buffer();
      fs.writeFileSync(baseName, content);
      restoredFiles.push(baseName);
    }

    if (!restoredFiles.length) {
      return res.status(400).json({ error: "That doesn't look like a Workorio Signal backup — no recognizable files were found inside it." });
    }

    // Now safe to reset — every file is already written, and any
    // previously-pending write was flushed and cancelled above.
    resetDbCache();
    resetContactsCache();
    resetAiLogsCache();
    resetIntegrationLogsCache();
    // settings.js, staff.js, and clients.js all read fresh from disk on
    // every call already — nothing to reset for those.

    const needsRestartForFullEffect = restoredFiles.includes("password.txt") || restoredFiles.includes("session-secret.txt");

    res.json({
      restoredFiles,
      skippedFiles: [...skippedFiles],
      needsRestartForFullEffect,
    });
  } catch (err) {
    res.status(400).json({ error: "Couldn't read that as a valid backup zip: " + err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`📋 Dashboard running at http://localhost:${PORT}`));

// Auto-flush — checked once a day, deliberately not more often, since
// this only needs to catch up eventually, not react instantly. Each of
// the three operations independently checks its own setting (all off by
// default — see settings.js) and does nothing if that setting is unset.
function scheduleRetentionFlush() {
  const run = () => {
    try {
      const { retention } = getSettings();
      const msgResult = flushOldMessages(retention.messageDays);
      const closedResult = flushOldClosedTasks(retention.closedTaskDays);
      const openResult = flushOldOpenTasks(retention.openTaskDays);
      const total = msgResult.deleted + closedResult.deleted + openResult.deleted;
      if (total) {
        console.log(`🗑️  Auto-flush: ${msgResult.deleted} old messages, ${closedResult.deleted} old closed tasks, ${openResult.deleted} old open tasks removed.`);
      }
    } catch (err) {
      console.error("Auto-flush failed:", err.message);
    }
  };
  run(); // also check once at startup, so a config saved right before a restart doesn't wait a full day
  setInterval(run, 24 * 3600 * 1000);
}

// A third, genuinely independent trigger for the narrative summary,
// alongside a real digest send and a manual refresh — off by default,
// since this is the one trigger that runs regardless of whether anyone's
// about to look, a real (if small) recurring cost once enabled. Checked
// every 30 minutes, not on a timer matching the configured interval
// exactly — fine enough granularity relative to an hours-scale setting,
// and consistent with how every other scheduler in this app works
// (check periodically, compare against real elapsed time, act if due).
function scheduleNarrativeRefresh() {
  const CHECK_INTERVAL_MS = 30 * 60 * 1000;
  const run = async () => {
    try {
      const { aiConfig } = getSettings();
      if (!aiConfig.narrativeEnabled || !aiConfig.narrativeScheduleEnabled) return;
      const hoursSinceLast = aiConfig.narrativeGeneratedAt ? (Date.now() - new Date(aiConfig.narrativeGeneratedAt).getTime()) / 3600000 : Infinity;
      if (hoursSinceLast >= (aiConfig.narrativeScheduleHours || 12)) {
        await generateNarrative();
        console.log("📝 Narrative summary auto-refreshed on its own schedule.");
      }
    } catch (err) {
      console.error("Scheduled narrative refresh failed:", err.message);
    }
  };
  setInterval(run, CHECK_INTERVAL_MS);
  // Deliberately NOT run immediately at startup, unlike retention — a
  // fresh restart shouldn't itself trigger an unexpected AI spend the
  // moment the server comes up; the first check happens on the normal
  // 30-minute cadence instead.
}

initSavedAccounts();
scheduleDigestChecks();
scheduleAiChecks();
scheduleRetentionFlush();
scheduleNarrativeRefresh();
