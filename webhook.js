import { getSettings, getRawWebhookSecret } from "./settings.js";
import crypto from "crypto";
import { logIntegrationEvent } from "./integrationLogs.js";

// A short, capped backoff — this only needs to ride out a brief outage or
// network blip on the receiver's end, not become a durable queue. Kept
// entirely in memory (setTimeout-based, like the rest of this app's
// scheduling) rather than persisted to disk: if the server restarts
// mid-retry, that one retry is lost, which is an acceptable tradeoff
// given how short this whole window already is (goes back to normal
// operation on the next real event either way).
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000]; // 1 min, then 5, then 15

// Free, optional integration point — no AI, no third-party service
// required. Covers every event that changes a flagged item's state, from
// wherever it originates:
//   - event "flagged" — something newly became a task/mention/tag, with
//     meta.source telling you how: "auto" (live detection), "manual" (the
//     "Mark as task" button), or "rescan" (re-scan history).
//   - event "status_changed" — a task moved between open/done/dismissed.
// Works with free tools like Zapier, Make.com, n8n, a Google Sheets
// webhook receiver, or a direct endpoint of your own once you have one.
// Fire-and-forget: errors are logged, never interrupt the caller.
// A single, reconciled view of a task with everything an external
// consumer (like Workorio) would need — used identically by the webhook
// and the API, so both surfaces agree on exactly the same shape rather
// than the webhook being a thinner, stale-looking version of the same
// task. Signal does the reconciliation itself (which text is "the real
// one," who to call the requester) rather than making the receiving
// system guess between overlapping raw fields.
export function buildFinalTaskPayload(task) {
  const isManual = (task.detection_signals || []).some((s) => s.category === "manual");
  const source = task.ai_status === "detected" ? "ai" : task.ai_status === "enriched" ? "free_enriched_by_ai" : isManual ? "manual" : "free";

  return {
    task_id: task.id,
    title: task.ai_summary || task.message_text,
    original_message: task.message_text,
    status: task.task_status || null, // "open" | "done" | "dismissed"
    classification: task.classification || null, // "confirmed" | "possible"
    source, // "ai" | "free_enriched_by_ai" | "manual" | "free"
    requested_by: {
      name: task.requested_by_name || task.sender || null,
      phone: task.requested_by_phone || task.sender_phone || null,
    },
    assigned_to: {
      name: task.assignee_name || null,
      phone: task.assignee_phone || null,
    },
    due_date: {
      iso: task.due_date_iso || null, // real calendar date when resolvable — see taskDetector.js's resolveSimpleDueDate for what does/doesn't resolve
      text: task.possible_due_date || null, // the phrase as originally written, always present when any deadline signal fired, even when it couldn't resolve to a real date
    },
    tags: task.custom_tags || [],
    is_mentioned: !!task.is_mentioned,
    chat: {
      name: task.chat_name,
      account_label: task.account_label,
    },
    note: task.task_note || null,
    ai_followup_count: task.ai_followup_count || 0,
    looks_done_pending: !!task.looks_done_pending,
    ai_feedback: task.ai_feedback || null, // "up" | "down" | null — included so a receiving system could learn from corrections too, not just this app's own AI Logs page
    created_at: task.created_at,
    closed_at: task.closed_at || null,
  };
}

export async function sendWebhookIfConfigured(eventType, message, meta = {}) {
  const settings = getSettings();
  if (!settings.webhookUrl) return;

  const payload = {
    event: eventType, // "flagged" | "status_changed" | "assignee_changed" | "due_date_changed"
    // A unique ID per logical event, not per HTTP attempt — a retry of
    // the SAME event reuses this SAME id. This is what lets a receiver
    // safely tell "this is a retry of something I already processed"
    // apart from "this is a genuinely new event," even if both the
    // original attempt and a retry happen to eventually succeed.
    event_id: crypto.randomUUID(),
    ...meta,
    is_task: !!message.is_task_like,
    is_mentioned: !!message.is_mentioned,
    tags: message.custom_tags || [],
    // Always the same reconciled shape, whether this is a confirmed task
    // or just a mention/tag that hasn't become one — fields like
    // "status" and "classification" simply read null for the latter,
    // which accurately reflects that it isn't a task yet.
    task: buildFinalTaskPayload(message),
  };
  const body = JSON.stringify(payload);

  const headers = { "Content-Type": "application/json" };
  // Optional — only signs if a secret has been generated in Settings.
  // Lets a receiving system (e.g. Workorio) verify a request genuinely
  // came from this Signal instance and wasn't spoofed by anyone who
  // simply discovered the webhook URL, and that the body wasn't
  // tampered with in transit. Standard HMAC-SHA256-over-the-raw-body
  // pattern (the same approach Stripe, GitHub, and most webhook
  // providers use) — the receiver recomputes the same HMAC using the
  // shared secret and confirms it matches this header, using a
  // constant-time comparison, before trusting the payload. Signed once,
  // over this exact body — every retry of this same event reuses this
  // exact same signature, since the body never changes between attempts.
  const rawSecret = getRawWebhookSecret();
  if (rawSecret) {
    const signature = crypto.createHmac("sha256", rawSecret).update(body).digest("hex");
    headers["X-Signal-Signature"] = `sha256=${signature}`;
  }

  attemptWebhookDelivery(settings.webhookUrl, body, headers, eventType, 0);
}

async function attemptWebhookDelivery(url, body, headers, eventType, attemptNumber) {
  const attemptLabel = attemptNumber > 0 ? ` (retry ${attemptNumber}/${RETRY_DELAYS_MS.length})` : "";
  try {
    const res = await fetch(url, { method: "POST", headers, body });
    // fetch only throws on a network-level failure — a receiver
    // returning an error status (500, 404, etc.) wouldn't throw at all,
    // so this checks the actual response, not just "did the request go out."
    if (res.ok) {
      logIntegrationEvent({ type: "webhook", event: eventType, status: "ok", detail: `HTTP ${res.status}${attemptLabel}` });
      return;
    }
    scheduleRetryOrGiveUp(url, body, headers, eventType, attemptNumber, `HTTP ${res.status}`);
  } catch (err) {
    scheduleRetryOrGiveUp(url, body, headers, eventType, attemptNumber, err.message);
  }
}

function scheduleRetryOrGiveUp(url, body, headers, eventType, attemptNumber, reason) {
  if (attemptNumber < RETRY_DELAYS_MS.length) {
    const delayMs = RETRY_DELAYS_MS[attemptNumber];
    const delayMinutes = Math.round(delayMs / 60000);
    logIntegrationEvent({
      type: "webhook",
      event: eventType,
      status: "failed",
      detail: `${reason} — retrying in ${delayMinutes} min (attempt ${attemptNumber + 1}/${RETRY_DELAYS_MS.length})`,
    });
    setTimeout(() => attemptWebhookDelivery(url, body, headers, eventType, attemptNumber + 1), delayMs);
  } else {
    console.error("Webhook send failed after all retries:", reason);
    logIntegrationEvent({ type: "webhook", event: eventType, status: "failed", detail: `${reason} — gave up after ${RETRY_DELAYS_MS.length} retries` });
  }
}

export async function sendAllMessageWebhook(msgPayload) {
  const settings = getSettings();
  if (!settings.allMessagesWebhookUrl) return;

  const body = JSON.stringify({
    event: "incoming_message",
    event_id: crypto.randomUUID(),
    message: msgPayload,
  });

  const headers = { "Content-Type": "application/json" };
  const rawSecret = getRawWebhookSecret();
  if (rawSecret) {
    const signature = crypto.createHmac("sha256", rawSecret).update(body).digest("hex");
    headers["X-Signal-Signature"] = `sha256=${signature}`;
  }

  attemptWebhookDelivery(settings.allMessagesWebhookUrl, body, headers, "incoming_message", 0);
}

// A one-off, synchronous test send — deliberately separate from the
// retry-capable path above. The point of a test button is immediate
// feedback ("did this work, right now"), not waiting through up to 21
// minutes of backoff to find out. A single real attempt, real signature
// if configured, against a clearly-fake sample task so it's obvious in
// the receiver's own logs that this was a test, not a real task.
export async function sendTestWebhook() {
  const settings = getSettings();
  if (!settings.webhookUrl) throw new Error("No webhook URL configured yet — set one above first.");

  const fakeTask = {
    id: 0,
    message_text: "This is a test event from Workorio Signal — not a real task.",
    ai_summary: null,
    task_status: "open",
    classification: "confirmed",
    ai_status: null,
    requested_by_name: "Test Sender",
    requested_by_phone: null,
    assignee_name: "Test Assignee",
    assignee_phone: null,
    due_date_iso: null,
    possible_due_date: null,
    custom_tags: [],
    is_mentioned: false,
    chat_name: "Test Chat",
    account_label: "Test Account",
    task_note: null,
    ai_followup_count: 0,
    looks_done_pending: false,
    ai_feedback: null,
    created_at: new Date().toISOString(),
    closed_at: null,
    detection_signals: [],
  };

  const payload = {
    event: "test",
    event_id: crypto.randomUUID(),
    is_task: true,
    is_mentioned: false,
    tags: [],
    task: buildFinalTaskPayload(fakeTask),
  };
  const body = JSON.stringify(payload);

  const headers = { "Content-Type": "application/json" };
  const rawSecret = getRawWebhookSecret();
  if (rawSecret) {
    headers["X-Signal-Signature"] = `sha256=${crypto.createHmac("sha256", rawSecret).update(body).digest("hex")}`;
  }

  try {
    const res = await fetch(settings.webhookUrl, { method: "POST", headers, body });
    if (res.ok) {
      logIntegrationEvent({ type: "webhook", event: "test", status: "ok", detail: `HTTP ${res.status}` });
      return { ok: true, status: res.status };
    }
    logIntegrationEvent({ type: "webhook", event: "test", status: "failed", detail: `HTTP ${res.status}` });
    return { ok: false, status: res.status };
  } catch (err) {
    logIntegrationEvent({ type: "webhook", event: "test", status: "failed", detail: err.message });
    return { ok: false, error: err.message };
  }
}
