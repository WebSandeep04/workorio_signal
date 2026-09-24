import fs from "fs";
import { detectTaskSignal, resolveSimpleDueDate, toIsoDate } from "./taskDetector.js";
import { detectCustomTags, detectKeywordMention } from "./tagDetector.js";
import { getSettings } from "./settings.js";
import { sendWebhookIfConfigured } from "./webhook.js";
import { findPossibleDuplicate } from "./duplicateDetector.js";

const DB_FILE = "messages.json";
const FLAGGED_FILE = "flagged.json";

// Raw chat log — safe to rotate freely now, since anything flagged lives
// independently in flagged.json below and is never affected by this cap.
const MAX_MESSAGES = 50000;

const WRITE_DEBOUNCE_MS = 2000;

// ---------------------------------------------------------------------
// Raw message log (chat history) — its own cache + debounced writer.
// ---------------------------------------------------------------------
let cachedData = null;
let pendingWriteTimeout = null;

function loadData() {
  if (cachedData) return cachedData;
  if (!fs.existsSync(DB_FILE)) {
    cachedData = { messages: [], nextId: 1 };
    return cachedData;
  }
  try {
    cachedData = JSON.parse(fs.readFileSync(DB_FILE, "utf-8"));
  } catch {
    cachedData = { messages: [], nextId: 1 };
  }
  return cachedData;
}

function flushNow() {
  pendingWriteTimeout = null;
  if (!cachedData) return;
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(cachedData), "utf-8");
  } catch (err) {
    console.error("Failed to save messages.json:", err.message);
  }
}

function saveDataDebounced(data) {
  cachedData = data;
  if (pendingWriteTimeout) return;
  pendingWriteTimeout = setTimeout(flushNow, WRITE_DEBOUNCE_MS);
}

function saveDataImmediate(data) {
  cachedData = data;
  if (pendingWriteTimeout) clearTimeout(pendingWriteTimeout);
  flushNow();
}

// Now just a plain rolling window — no special-casing needed here anymore,
// since tasks/mentions/tags no longer depend on the raw log surviving.
function trimMessages(messages) {
  if (messages.length <= MAX_MESSAGES) return messages;
  return messages.slice(messages.length - MAX_MESSAGES);
}

// ---------------------------------------------------------------------
// Flagged store (tasks, mentions, custom tags) — completely independent
// of the raw message log. A flagged item is a full standalone copy taken
// at the moment it's detected, not a reference into messages.json. It is
// NEVER pruned by the raw log's rotation, and has no cap of its own —
// flagged volume is a small fraction of total message volume, so this
// isn't expected to become a size concern.
// ---------------------------------------------------------------------
let cachedFlagged = null;
let pendingFlaggedWriteTimeout = null;

function loadFlagged() {
  if (cachedFlagged) return cachedFlagged;
  if (!fs.existsSync(FLAGGED_FILE)) {
    cachedFlagged = { items: [] };
    return cachedFlagged;
  }
  try {
    cachedFlagged = JSON.parse(fs.readFileSync(FLAGGED_FILE, "utf-8"));
  } catch {
    cachedFlagged = { items: [] };
  }
  return cachedFlagged;
}

function flushFlaggedNow() {
  pendingFlaggedWriteTimeout = null;
  if (!cachedFlagged) return;
  try {
    fs.writeFileSync(FLAGGED_FILE, JSON.stringify(cachedFlagged), "utf-8");
  } catch (err) {
    console.error("Failed to save flagged.json:", err.message);
  }
}

function saveFlaggedDebounced(data) {
  cachedFlagged = data;
  if (pendingFlaggedWriteTimeout) return;
  pendingFlaggedWriteTimeout = setTimeout(flushFlaggedNow, WRITE_DEBOUNCE_MS);
}

function saveFlaggedImmediate(data) {
  cachedFlagged = data;
  if (pendingFlaggedWriteTimeout) clearTimeout(pendingFlaggedWriteTimeout);
  flushFlaggedNow();
}

// Call on graceful shutdown so nothing debounced in either store is lost.
export function flushPendingSave() {
  if (pendingWriteTimeout) clearTimeout(pendingWriteTimeout);
  flushNow();
  if (pendingFlaggedWriteTimeout) clearTimeout(pendingFlaggedWriteTimeout);
  flushFlaggedNow();
}

// Used exclusively by restore — forces the next read of either file to
// come fresh from disk instead of returning what's already in memory.
// Without this, a restored messages.json/flagged.json would sit
// correctly on disk but the running app would keep using its old,
// already-loaded copy — and could even overwrite the restore with that
// stale copy on the next routine save.
export function resetCache() {
  cachedData = null;
  cachedFlagged = null;
}

// ---------------------------------------------------------------------
// Writing a new message
// ---------------------------------------------------------------------
export function saveMessage({
  account_id,
  account_label,
  chat_jid,
  chat_name,
  is_group,
  sender,
  sender_phone = null,
  message_text,
  media_type,
  created_at,
  is_task_like = false,
  classification = null, // "confirmed" | "possible" | null
  confidence_score = null,
  detection_signals = [],
  matched_signals = [],
  possible_due_date = null,
  due_date_iso = null, // "YYYY-MM-DD" when the due date is a real, comparable calendar date — see taskDetector.js's resolveSimpleDueDate
  custom_tags = [],
  is_mentioned = false,
  mention_type = null, // "tag" (real @mention) | "keyword" (watch name) | "both" | null
  assignee_name = null,
  assignee_phone = null,
}) {
  const data = loadData();
  const newMsg = {
    id: data.nextId++,
    account_id,
    account_label,
    chat_jid,
    chat_name,
    is_group,
    sender,
    sender_phone,
    message_text,
    media_type,
    created_at: created_at || new Date().toISOString(),
    is_task_like,
    classification,
    confidence_score,
    detection_signals,
    matched_signals,
    possible_due_date,
    due_date_iso,
    task_status: is_task_like ? "open" : null, // "open" | "done" | "dismissed"
    task_note: null,
    closed_at: null,
    custom_tags,
    is_mentioned,
    mention_type,
    assignee_name: assignee_name || sender,
    assignee_phone: assignee_phone || sender_phone,
    // AI Task Detection fields — all null/default for anything the free
    // system creates on its own; only ever populated by aiTaskDetector.js.
    ai_status: null, // null | "detected" (AI created it fresh) | "enriched" (free system caught it, AI added understanding)
    ai_summary: null, // AI's clean-language rewrite — message_text always keeps the original raw text untouched, viewable via "Show original"
    requested_by_name: null,
    requested_by_phone: null,
    ai_followup_count: 0,
    ai_last_activity_at: null,
    looks_done_pending: false, // AI thinks this might be done — never auto-closes, just prompts for confirmation
    looks_done_note: null,
    ai_feedback: null, // "up" | "down" | null — a saved record only; nothing reads this automatically, see setAiFeedback()
    ai_feedback_reason: null,
    ai_feedback_at: null,
  };
  data.messages.push(newMsg);
  data.messages = trimMessages(data.messages);
  saveDataDebounced(data);

  // If this message tripped any detector, persist a standalone copy into
  // the flagged store too — independent from here on, using the same id
  // (ids are assigned once, from a monotonic counter, and stay unique for
  // the life of the data even after the raw copy eventually rotates out).
  if (newMsg.is_task_like || newMsg.is_mentioned || newMsg.custom_tags.length) {
    const flagged = loadFlagged();
    const flaggedCopy = { ...newMsg };
    if (flaggedCopy.is_task_like) checkAndTagDuplicate(flaggedCopy, flagged.items);
    flagged.items.push(flaggedCopy);
    saveFlaggedDebounced(flagged);
  }

  return newMsg;
}

// ---------------------------------------------------------------------
// Raw chat log reads (for the Chats view) — unaffected by flagging
// ---------------------------------------------------------------------
export function getMessages({ account_id, chat_name, limit = 200 } = {}) {
  const data = loadData();
  let msgs = data.messages;
  if (account_id) msgs = msgs.filter((m) => m.account_id === account_id);
  if (chat_name) msgs = msgs.filter((m) => m.chat_name === chat_name);
  return msgs
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit);
}

// For the AI guidance preview specifically — a handful of the most
// recent real messages, regardless of chat, to test a draft prompt
// against something genuine rather than only synthetic examples.
export function getRecentMessagesAcrossAllChats(limit = 8) {
  return getMessages({ limit });
}

// For AI Task Detection: every distinct chat that's had at least one
// message since a given timestamp — this is how a scheduled run decides
// which chats actually need a look, rather than checking all ~100
// regardless of activity.
export function getDistinctChatsSince(sinceIso) {
  const data = loadData();
  const seen = new Map();
  for (const m of data.messages) {
    if (new Date(m.created_at) < new Date(sinceIso)) continue;
    if (!seen.has(m.chat_jid)) {
      seen.set(m.chat_jid, { chat_jid: m.chat_jid, chat_name: m.chat_name, account_id: m.account_id, account_label: m.account_label });
    }
  }
  return Array.from(seen.values());
}

// Raw messages for one chat within a time window, oldest-first (natural
// reading order) — used to build an AI run's NEW_MESSAGES and
// CONTEXT_MESSAGES sections.
export function getRawMessagesInRange(chatJid, sinceIso, untilIso) {
  const data = loadData();
  return data.messages
    .filter((m) => m.chat_jid === chatJid && new Date(m.created_at) >= new Date(sinceIso) && new Date(m.created_at) <= new Date(untilIso))
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
}

export function getChatList({ account_id } = {}) {
  const data = loadData();
  let msgs = data.messages;
  if (account_id) msgs = msgs.filter((m) => m.account_id === account_id);

  const byChat = new Map();
  for (const m of msgs) {
    const key = `${m.account_id}||${m.chat_name}`;
    const existing = byChat.get(key);
    if (!existing) {
      byChat.set(key, {
        chat_name: m.chat_name,
        account_id: m.account_id,
        account_label: m.account_label,
        is_group: m.is_group,
        message_count: 1,
        last_message_at: m.created_at,
      });
    } else {
      existing.message_count += 1;
      if (m.created_at > existing.last_message_at) {
        existing.last_message_at = m.created_at;
      }
    }
  }

  return Array.from(byChat.values()).sort(
    (a, b) => new Date(b.last_message_at) - new Date(a.last_message_at)
  );
}

// ---------------------------------------------------------------------
// Flagged store reads/writes (Tasks / Mentions / Tags / Flagged views) —
// all now source from flagged.json, never from the rotating raw log.
// ---------------------------------------------------------------------
// Backward-compatible with data saved before classification existed:
// anything flagged under the old binary system had no concept of
// "possible" at all, so treat a missing classification as "confirmed" —
// that's what it effectively was.
function effectiveClassification(m) {
  return m.classification || "confirmed";
}

// Checks a newly-task-like record against other currently-open tasks in
// the same chat, and mutates it in place with duplicate info if a likely
// match is found. Never blocks or merges anything — just surfaces it for
// review on the card. `existingFlaggedItems` is whatever's already in the
// flagged store (excluding this record, if it's already in there).
function checkAndTagDuplicate(record, existingFlaggedItems) {
  if (!record.is_task_like) return;
  const candidates = existingFlaggedItems.filter(
    (f) => f.is_task_like && f.task_status === "open" && f.chat_jid === record.chat_jid && f.id !== record.id
  );
  const dup = findPossibleDuplicate(record.message_text, candidates);
  if (dup) {
    record.possible_duplicate_of = dup.task.id;
    record.possible_duplicate_similarity = Math.round(dup.similarity * 100);
    record.possible_duplicate_text = dup.task.message_text;
  }
}

export function getTaskLikeMessages({
  account_id,
  status = "open",
  classification = "confirmed",
  dueToday = false,
  dueTomorrow = false,
  aiTouched = false,
  limit = 300,
} = {}) {
  const flagged = loadFlagged();
  let items = flagged.items.filter((m) => m.is_task_like);
  if (account_id) items = items.filter((m) => m.account_id === account_id);
  if (status && status !== "all") items = items.filter((m) => m.task_status === status);
  if (classification && classification !== "all") {
    items = items.filter((m) => effectiveClassification(m) === classification);
  }
  if (dueToday) {
    // "Due Today" means: due today, overdue (any earlier date), OR has no
    // due date at all — the last case surfaces undated open tasks here
    // specifically so they get reviewed and given a real date, rather
    // than silently sitting unassigned forever. A future-dated task is
    // correctly excluded — it isn't due yet.
    const todayIso = toIsoDate(new Date());
    items = items.filter((m) => !m.due_date_iso || m.due_date_iso <= todayIso);
  }
  if (dueTomorrow) {
    // Deliberately an EXACT match only — no overdue/undated bleed-through
    // like Due Today. The point of this one is a clean "what's newly
    // coming up" preview, not another catch-all; folding in overdue/
    // undated items would just make it nearly identical to Due Today.
    const tomorrowIso = toIsoDate(new Date(Date.now() + 86400000));
    items = items.filter((m) => m.due_date_iso === tomorrowIso);
  }
  if (aiTouched) {
    // Anything AI has been involved with in any way — detected fresh,
    // enriched an existing task, matched a follow-up, or flagged as
    // possibly done. Lets you review specifically what the AI layer has
    // done, the same way Possible/Mentions/Tags let you review what the
    // free system caught.
    items = items.filter((m) => m.ai_status || m.ai_followup_count > 0 || m.looks_done_pending);
  }
  return items
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit);
}

// Promotes a Possible Task to Confirmed after human review — the spec's
// required "controlled handoff" gate: nothing skips this step
// automatically. Leaves task_status untouched (already "open").
export function confirmPossibleTask(messageId) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => m.id === Number(messageId));
  if (!msg) throw new Error("Task not found.");
  msg.classification = "confirmed";
  saveFlaggedImmediate(flagged);
  sendWebhookIfConfigured("flagged", msg, { source: "confirmed_from_possible" });
  return msg;
}

export function updateTaskStatus(messageId, status, note) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => m.id === Number(messageId));
  if (!msg) throw new Error("Task not found.");
  msg.task_status = status;
  if (status === "done" || status === "dismissed") {
    if (note) msg.task_note = note;
    msg.closed_at = new Date().toISOString();
  } else if (status === "open") {
    msg.closed_at = null;
  }
  saveFlaggedImmediate(flagged);
  sendWebhookIfConfigured("status_changed", msg, { source: "status_update" });
  return msg;
}

// Manual override for who a task is assigned to — for when auto-detection
// (a real WhatsApp @mention, falling back to the sender) picks wrong or
// can't tell, or you want to assign it to someone not even in the chat.
export function updateTaskAssignee(messageId, name, phone) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => m.id === Number(messageId));
  if (!msg) throw new Error("Task not found.");
  const trimmedName = String(name || "").trim();
  if (!trimmedName) throw new Error("Assignee name can't be empty.");
  msg.assignee_name = trimmedName;
  msg.assignee_phone = String(phone || "").trim() || null;
  saveFlaggedImmediate(flagged);
  sendWebhookIfConfigured("assignee_changed", msg, { source: "manual" });
  return msg;
}

// Manual due-date override — either correcting an auto-matched phrase
// (which is just matched text, not a real date, e.g. "tomorrow") into a
// specific date, or setting one from scratch when nothing was detected at
// all. Passing an empty value clears it.
export function updateTaskDueDate(messageId, dueDate, dueDateIso) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => m.id === Number(messageId));
  if (!msg) throw new Error("Task not found.");
  msg.possible_due_date = String(dueDate || "").trim() || null;
  // A manually-picked date is always a real, comparable calendar date —
  // basic sanity check on the format before trusting it.
  msg.due_date_iso = /^\d{4}-\d{2}-\d{2}$/.test(dueDateIso || "") ? dueDateIso : null;
  saveFlaggedImmediate(flagged);
  sendWebhookIfConfigured("due_date_changed", msg, { source: "manual" });
  return msg;
}

// "Keep — not a duplicate": clears a possible-duplicate flag without
// dismissing the task itself, for when the free word-overlap check was
// wrong and these two really are separate tasks.
export function clearDuplicateFlag(messageId) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => m.id === Number(messageId));
  if (!msg) throw new Error("Task not found.");
  msg.possible_duplicate_of = null;
  msg.possible_duplicate_similarity = null;
  msg.possible_duplicate_text = null;
  saveFlaggedImmediate(flagged);
  return msg;
}

// Lets a person manually mark ANY message from the Chats view as a task,
// for when the free rule-based detector misses one — the whole point of
// having a human able to override it. Idempotent: marking an
// already-flagged message again just returns its existing record rather
// than duplicating it. Only works on messages still present in the raw
// log — one that's already rotated out of messages.json can't be
// recovered to flag (its text is gone), which is the same inherent limit
// re-scan has.
export function manuallyFlagAsTask(messageId, dueDate, dueDateIso, note) {
  const data = loadData();
  const msg = data.messages.find((m) => m.id === Number(messageId));
  if (!msg) {
    throw new Error("Message not found — it may have rolled off the recent chat log.");
  }
  const validIso = /^\d{4}-\d{2}-\d{2}$/.test(dueDateIso || "") ? dueDateIso : null;
  const trimmedNote = String(note || "").trim() || null;

  let wasNewlyFlagged = false;

  if (!msg.is_task_like) {
    msg.is_task_like = true;
    msg.classification = "confirmed"; // a human manually flagging it is certain, not "possible"
    msg.confidence_score = null;
    msg.detection_signals = [{ category: "manual", label: "Manually added", points: null }];
    msg.task_status = "open";
    msg.matched_signals = ["manually added"];
    msg.possible_due_date = dueDate || msg.possible_due_date || null;
    msg.due_date_iso = validIso;
    msg.task_note = trimmedNote;
    saveDataImmediate(data);
    wasNewlyFlagged = true;
  }

  const flagged = loadFlagged();
  const existing = flagged.items.find((f) => f.id === msg.id);
  let result;
  if (existing) {
    if (!existing.is_task_like) {
      existing.is_task_like = true;
      existing.classification = "confirmed";
      existing.confidence_score = null;
      existing.detection_signals = [{ category: "manual", label: "Manually added", points: null }];
      existing.task_status = "open";
      existing.matched_signals = ["manually added"];
      existing.possible_due_date = dueDate || existing.possible_due_date || null;
      existing.due_date_iso = validIso;
      existing.task_note = trimmedNote;
      checkAndTagDuplicate(existing, flagged.items);
      saveFlaggedImmediate(flagged);
      wasNewlyFlagged = true;
    }
    result = existing;
  } else {
    const copy = { ...msg };
    checkAndTagDuplicate(copy, flagged.items);
    flagged.items.push(copy);
    saveFlaggedImmediate(flagged);
    wasNewlyFlagged = true;
    result = copy;
  }

  if (wasNewlyFlagged) {
    sendWebhookIfConfigured("flagged", result, { source: "manual" });
  }

  return result;
}

export function getMentionedMessages({ account_id, limit = 300 } = {}) {
  const flagged = loadFlagged();
  let items = flagged.items.filter((m) => m.is_mentioned);
  if (account_id) items = items.filter((m) => m.account_id === account_id);
  return items
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit);
}

export function getTaggedMessages({ account_id, tag, limit = 300 } = {}) {
  const flagged = loadFlagged();
  let items = flagged.items.filter((m) => m.custom_tags && m.custom_tags.length > 0);
  if (account_id) items = items.filter((m) => m.account_id === account_id);
  if (tag) items = items.filter((m) => m.custom_tags.includes(tag));
  return items
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit);
}

// Unified "everything flagged" view.
export function getAllFlaggedMessages({ account_id, type = "all", limit = 300 } = {}) {
  const flagged = loadFlagged();
  let items = flagged.items;
  if (account_id) items = items.filter((m) => m.account_id === account_id);
  if (type === "task") items = items.filter((m) => m.is_task_like);
  else if (type === "mention") items = items.filter((m) => m.is_mentioned);
  else if (type === "tag") items = items.filter((m) => m.custom_tags && m.custom_tags.length);
  return items
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit);
}

// ---------------------------------------------------------------------
// Review queue — Possible tasks + Mentions + Tags combined, deliberately
// EXCLUDING confirmed tasks (those live solely in the dedicated Tasks
// view). A confirmed task that also carries a mention or tag still shows
// up here under those filters, since "still relevant to review as a
// mention/tag" is independent of its task-confirmation status.
// ---------------------------------------------------------------------
// Once something becomes a confirmed task, it "moves" fully into Tasks —
// it should no longer clutter Possible/Mentions/Tags too, even if it also
// happens to carry a mention or a custom tag. review_dismissed lets a
// PURE mention/tag/possible item (never confirmed as a task) be discarded
// directly from these filters without needing to first mark it as a task
// and then dismiss it.
function isReviewItem(m) {
  if (m.review_dismissed) return false;
  if (m.is_task_like && effectiveClassification(m) === "confirmed") return false;
  const isPossibleTask = m.is_task_like && effectiveClassification(m) === "possible" && m.task_status === "open";
  const hasTag = m.custom_tags && m.custom_tags.length > 0;
  return isPossibleTask || m.is_mentioned || hasTag;
}

export function getReviewQueueMessages({ account_id, type = "all", limit = 300 } = {}) {
  const flagged = loadFlagged();
  let items = flagged.items.filter(isReviewItem);
  if (account_id) items = items.filter((m) => m.account_id === account_id);
  if (type === "possible") {
    items = items.filter((m) => m.is_task_like && effectiveClassification(m) === "possible" && m.task_status === "open");
  } else if (type === "mention") {
    items = items.filter((m) => m.is_mentioned);
  } else if (type === "tag") {
    items = items.filter((m) => m.custom_tags && m.custom_tags.length);
  }
  return items
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit);
}

// A pure mention/tag/possible item (not yet, and possibly never, a
// confirmed task) can be discarded straight from Possible/Mentions/Tags —
// distinct from "Not a task" on an actual task, since these were never
// tasks to begin with. Doesn't touch is_task_like/task_status at all.
export function dismissReviewItem(messageId) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => m.id === Number(messageId));
  if (!msg) throw new Error("Message not found.");
  if (msg.is_task_like) throw new Error('This is already a task — use "Not a task" instead.');
  msg.review_dismissed = true;
  saveFlaggedImmediate(flagged);
  return msg;
}

// ---------------------------------------------------------------------
// AI Task Detection — the outcomes an AI run can produce. Deliberately
// separate from the free scoring engine's own functions above; the free
// system's behavior is never touched by any of this. See
// aiTaskDetector.js for the decision logic that calls these.
// ---------------------------------------------------------------------

// Compact context for an AI run — just enough for it to recognize a
// follow-up or avoid creating a duplicate of something that already
// exists, not a full data dump. Scoped to one chat, matching the
// finalized design (no cross-chat correlation).
export function getOpenTasksForChat(chatJid) {
  const flagged = loadFlagged();
  return flagged.items
    .filter((m) => m.is_task_like && m.task_status === "open" && m.chat_jid === chatJid)
    .map((m) => ({
      id: m.id,
      text: m.ai_summary || m.message_text,
      assignee: m.assignee_name,
      created_at: m.created_at,
      ai_status: m.ai_status,
    }));
}

// A genuinely new task AI found that the free system missed entirely.
// Promotes the ACTUAL existing raw message (found by the real numeric id
// AI referenced) into a task — the same underlying operation as a human
// clicking "Mark as task" — rather than inventing a separate ID scheme.
// This matters: every other task action (Mark done, Assign, Due date,
// etc.) assumes a real numeric id from the same sequence as everything
// else, and this keeps AI-created tasks fully compatible with all of it
// with no special-casing needed anywhere else in the app.
export function createAiTask(messageId, { ai_summary, requested_by_name, requested_by_phone, assignee_name, due_date_text, due_date_iso }) {
  const data = loadData();
  const msg = data.messages.find((m) => m.id === Number(messageId));
  if (!msg) throw new Error("Message not found — it may have rolled off the recent chat log.");

  const validIso = /^\d{4}-\d{2}-\d{2}$/.test(due_date_iso || "") ? due_date_iso : null;

  if (!msg.is_task_like) {
    msg.is_task_like = true;
    msg.classification = "confirmed";
    msg.confidence_score = null;
    msg.detection_signals = [{ category: "ai", label: "AI-detected", points: null }];
    msg.task_status = "open";
    msg.matched_signals = ["ai-detected"];
    msg.possible_due_date = due_date_text || msg.possible_due_date || null;
    msg.due_date_iso = validIso;
  }
  msg.ai_status = "detected";
  msg.ai_summary = ai_summary || null;
  msg.requested_by_name = requested_by_name || null;
  msg.requested_by_phone = requested_by_phone || null;
  if (assignee_name) msg.assignee_name = assignee_name;
  msg.ai_last_activity_at = new Date().toISOString();
  saveDataImmediate(data);

  const flagged = loadFlagged();
  const existing = flagged.items.find((f) => f.id === msg.id);
  let result;
  if (existing) {
    Object.assign(existing, {
      is_task_like: true,
      classification: "confirmed",
      task_status: existing.task_status || "open",
      ai_status: "detected",
      ai_summary: msg.ai_summary,
      requested_by_name: msg.requested_by_name,
      requested_by_phone: msg.requested_by_phone,
      assignee_name: msg.assignee_name,
      possible_due_date: msg.possible_due_date,
      due_date_iso: msg.due_date_iso,
      ai_last_activity_at: msg.ai_last_activity_at,
    });
    checkAndTagDuplicate(existing, flagged.items);
    result = existing;
  } else {
    const copy = { ...msg };
    checkAndTagDuplicate(copy, flagged.items);
    flagged.items.push(copy);
    result = copy;
  }
  saveFlaggedImmediate(flagged);
  sendWebhookIfConfigured("flagged", result, { source: "ai" });
  return result;
}

// A task the free system already caught — AI adds clean-language
// understanding on top, without creating a second, duplicate task.
export function enrichTaskWithAi(taskId, { summary, requestedByName, requestedByPhone, dueDateText, dueDateIso }) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => String(m.id) === String(taskId));
  if (!msg) throw new Error("Task not found.");
  if (summary) msg.ai_summary = summary;
  if (requestedByName) msg.requested_by_name = requestedByName;
  if (requestedByPhone) msg.requested_by_phone = requestedByPhone;
  if (dueDateIso) {
    msg.due_date_iso = dueDateIso;
    msg.possible_due_date = dueDateText || msg.possible_due_date;
  }
  if (!msg.ai_status) msg.ai_status = "enriched"; // an AI-detected task stays "detected" — enrichment only re-labels free-system-born tasks
  msg.ai_last_activity_at = new Date().toISOString();
  saveFlaggedImmediate(flagged);
  return msg;
}

// A client/staff message that reads as chasing an existing task ("any
// update?") rather than a new task or a completion. Bumps visibility
// without creating anything or touching status.
export function markTaskFollowedUp(taskId) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => String(m.id) === String(taskId));
  if (!msg) throw new Error("Task not found.");
  msg.ai_followup_count = (msg.ai_followup_count || 0) + 1;
  msg.ai_last_activity_at = new Date().toISOString();
  saveFlaggedImmediate(flagged);
  return msg;
}

// AI thinks a task might be complete ("sent it just now") — this NEVER
// auto-closes anything, only raises a flag for a human to confirm with
// one click, same never-silently-decide principle as everything else
// in this app.
export function markTaskLooksDone(taskId, note) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => String(m.id) === String(taskId));
  if (!msg) throw new Error("Task not found.");
  msg.looks_done_pending = true;
  msg.looks_done_note = note || null;
  saveFlaggedImmediate(flagged);
  return msg;
}

// Resolves the "Looks done — confirm?" prompt either way.
export function confirmLooksDone(taskId, isDone) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => String(m.id) === String(taskId));
  if (!msg) throw new Error("Task not found.");
  msg.looks_done_pending = false;
  msg.looks_done_note = null;
  if (isDone) {
    msg.task_status = "done";
    msg.closed_at = new Date().toISOString();
    sendWebhookIfConfigured("status_changed", msg, { source: "ai_confirmed" });
  }
  saveFlaggedImmediate(flagged);
  return msg;
}

// Feedback on an AI decision — "up" or "down", with an optional reason on
// "down". This is deliberately just a saved record, not a mechanism that
// changes AI behavior on its own: nothing reads or acts on this
// automatically. It exists purely as evidence to review later — spot a
// recurring pattern across "down" reasons, and manually adjust the AI
// prompt accordingly. Clicking the same rating again clears it back to
// neutral (a toggle, not a one-way action).
const AI_FEEDBACK_REASONS = ["wrong_decision", "wrong_assignee", "wrong_due_date", "wrong_summary", "should_be_duplicate", "missed_something", "other"];

export function setAiFeedback(taskId, rating, reason) {
  const flagged = loadFlagged();
  const msg = flagged.items.find((m) => String(m.id) === String(taskId));
  if (!msg) throw new Error("Task not found.");
  if (rating !== "up" && rating !== "down" && rating !== null) {
    throw new Error('Rating must be "up", "down", or null (to clear).');
  }
  if (rating === msg.ai_feedback) {
    // Clicking the already-selected rating again clears it — a toggle,
    // not a one-way lock-in.
    msg.ai_feedback = null;
    msg.ai_feedback_reason = null;
    msg.ai_feedback_at = null;
  } else {
    msg.ai_feedback = rating;
    msg.ai_feedback_reason = rating === "down" && AI_FEEDBACK_REASONS.includes(reason) ? reason : null;
    msg.ai_feedback_at = rating ? new Date().toISOString() : null;
  }
  saveFlaggedImmediate(flagged);
  return msg;
}

// For the AI Logs page's feedback section — every task ever rated,
// regardless of current status (a task can be rated wrong even after
// being closed), so real patterns are visible over time rather than
// only what's currently open. Grouped-by-reason counts are what turn
// "the AI seems to get things wrong sometimes" into something concrete
// enough to actually act on.
export function getAiFeedbackRecords({ rating = "down" } = {}) {
  const flagged = loadFlagged();
  const records = flagged.items
    .filter((m) => (rating === "all" ? m.ai_feedback === "up" || m.ai_feedback === "down" : m.ai_feedback === rating))
    .map((m) => ({
      id: m.id,
      rating: m.ai_feedback,
      messageText: m.ai_summary || m.message_text,
      reason: m.ai_feedback_reason,
      at: m.ai_feedback_at,
      taskStatus: m.task_status,
      chatName: m.chat_name,
      accountLabel: m.account_label,
    }))
    .sort((a, b) => new Date(b.at) - new Date(a.at));

  const byReason = {};
  for (const r of records) {
    if (r.rating !== "down") continue; // the reason breakdown is only meaningful for "wrong" feedback — thumbs-up doesn't carry a reason at all
    const key = r.reason || "no_reason_given";
    byReason[key] = (byReason[key] || 0) + 1;
  }

  const upCount = records.filter((r) => r.rating === "up").length;
  const downCount = records.filter((r) => r.rating === "down").length;

  return { records, byReason, total: records.length, upCount, downCount };
}

// Lightweight counts for the rail's notification badges and the filter-
// button labels — built from the exact same isReviewItem rule as the
// lists themselves, so the numbers never drift out of sync with what's
// actually shown (e.g. a confirmed task never counted here either).
export function getCounts({ account_id } = {}) {
  const flagged = loadFlagged();
  let items = flagged.items;
  if (account_id) items = items.filter((m) => m.account_id === account_id);

  const openTasks = items.filter(
    (m) => m.is_task_like && effectiveClassification(m) === "confirmed" && m.task_status === "open"
  ).length;

  const todayIso = toIsoDate(new Date());
  const dueToday = items.filter(
    (m) =>
      m.is_task_like &&
      effectiveClassification(m) === "confirmed" &&
      m.task_status === "open" &&
      (!m.due_date_iso || m.due_date_iso <= todayIso)
  ).length;

  const tomorrowIso = toIsoDate(new Date(Date.now() + 86400000));
  const dueTomorrow = items.filter(
    (m) =>
      m.is_task_like &&
      effectiveClassification(m) === "confirmed" &&
      m.task_status === "open" &&
      m.due_date_iso === tomorrowIso
  ).length;

  const reviewItems = items.filter(isReviewItem);
  const possible = reviewItems.filter((m) => m.is_task_like && effectiveClassification(m) === "possible").length;
  const mentions = reviewItems.filter((m) => m.is_mentioned).length;
  const tags = reviewItems.filter((m) => m.custom_tags && m.custom_tags.length).length;
  const aiTouched = items.filter(
    (m) => m.is_task_like && effectiveClassification(m) === "confirmed" && (m.ai_status || m.ai_followup_count > 0 || m.looks_done_pending)
  ).length;

  return { openTasks, dueToday, dueTomorrow, possible, mentions, tags, aiTouched, reviewTotal: reviewItems.length };
}

// ---------------------------------------------------------------------
// Analytics — volume/day/top-chats/top-senders come from the raw log
// (bounded by its rolling window, which is fine for a "last 14 days"
// view); task/mention counts come from the independent flagged store,
// so those stay accurate regardless of raw-log rotation.
// ---------------------------------------------------------------------
export function getAnalytics({ account_id, days = 14 } = {}) {
  const data = loadData();
  let msgs = data.messages;
  if (account_id) msgs = msgs.filter((m) => m.account_id === account_id);

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const recent = msgs.filter((m) => new Date(m.created_at) >= cutoff);

  const perDayMap = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = toIsoDate(d); // IST calendar day, not UTC — see toIsoDate's comment in taskDetector.js
    perDayMap.set(key, 0);
  }
  for (const m of recent) {
    const key = toIsoDate(new Date(m.created_at)); // re-bucket by the message's actual IST day, not a naive slice of its stored UTC timestamp
    if (perDayMap.has(key)) perDayMap.set(key, perDayMap.get(key) + 1);
  }
  const perDay = Array.from(perDayMap.entries()).map(([date, count]) => ({ date, count }));

  const chatCounts = new Map();
  const senderCounts = new Map();
  for (const m of recent) {
    const chatKey = `${m.account_id}||${m.chat_name}`;
    chatCounts.set(chatKey, (chatCounts.get(chatKey) || 0) + 1);
    senderCounts.set(m.sender, (senderCounts.get(m.sender) || 0) + 1);
  }

  const topChats = Array.from(chatCounts.entries())
    .map(([key, count]) => ({ chat_name: key.split("||")[1], count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  const topSenders = Array.from(senderCounts.entries())
    .map(([sender, count]) => ({ sender, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  const distinctChats = new Set(recent.map((m) => `${m.account_id}||${m.chat_name}`));

  const flagged = loadFlagged();
  let flaggedItems = flagged.items;
  if (account_id) flaggedItems = flaggedItems.filter((m) => m.account_id === account_id);

  const taskStats = { open: 0, done: 0, dismissed: 0 };
  for (const m of flaggedItems) {
    if (m.is_task_like && m.task_status && taskStats[m.task_status] !== undefined) {
      taskStats[m.task_status] += 1;
    }
  }

  const mentionCount = flaggedItems.filter(
    (m) => m.is_mentioned && new Date(m.created_at) >= cutoff
  ).length;

  return {
    totalMessages: recent.length,
    totalChats: distinctChats.size,
    perDay,
    topChats,
    topSenders,
    taskStats,
    mentionCount,
  };
}

// ---------------------------------------------------------------------
// Re-scan history — reads text from the raw log (so it can only find
// matches among whatever raw messages currently still exist there; one
// already rotated out of messages.json can't be retroactively recovered
// — that's an inherent limit, not something storage-cap tuning can fix),
// but writes any newly-found flags into the independent flagged store.
// Additive only: never touches an existing flagged item's task_status or
// note, only adds newly-matching flags or merges in a newly-matching tag.
// ---------------------------------------------------------------------
// Auto-flush — three independent operations, each only run when its own
// setting is actually enabled (see settings.js's retention defaults, all
// off by default). Deliberately conservative: closed and open tasks are
// two separate calls with separate cutoffs, since losing track of
// something still unresolved is a meaningfully bigger deal than losing
// old chat context or an already-closed task.
export function flushOldMessages(days) {
  if (!days) return { deleted: 0 };
  const data = loadData();
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const before = data.messages.length;
  data.messages = data.messages.filter((m) => new Date(m.created_at).getTime() >= cutoff);
  const deleted = before - data.messages.length;
  if (deleted) saveDataImmediate(data);
  return { deleted };
}

export function flushOldClosedTasks(days) {
  if (!days) return { deleted: 0 };
  const flagged = loadFlagged();
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const before = flagged.items.length;
  flagged.items = flagged.items.filter((t) => {
    const isClosed = t.task_status === "done" || t.task_status === "dismissed";
    if (!isClosed) return true; // never touched by this function — open tasks are a separate, independent setting
    const referenceTime = t.closed_at ? new Date(t.closed_at).getTime() : new Date(t.created_at).getTime();
    return referenceTime >= cutoff;
  });
  const deleted = before - flagged.items.length;
  if (deleted) saveFlaggedImmediate(flagged);
  return { deleted };
}

export function flushOldOpenTasks(days) {
  if (!days) return { deleted: 0 };
  const flagged = loadFlagged();
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const before = flagged.items.length;
  flagged.items = flagged.items.filter((t) => {
    if (t.task_status !== "open") return true; // never touched by this function — closed tasks are a separate, independent setting
    return new Date(t.created_at).getTime() >= cutoff;
  });
  const deleted = before - flagged.items.length;
  if (deleted) saveFlaggedImmediate(flagged);
  return { deleted };
}

export function rescanAllMessages() {
  const settings = getSettings();
  if (settings.freeDetectionEnabled === false) {
    throw new Error("Free rule-based detection is currently turned off in Settings — there's nothing for a re-scan to apply. Turn it back on first if you want to re-scan history.");
  }
  const data = loadData();
  const flagged = loadFlagged();
  let updatedCount = 0;
  let newTaskCount = 0;
  let newTagCount = 0;
  let newMentionCount = 0;

  const flaggedById = new Map(flagged.items.map((f) => [f.id, f]));

  for (const m of data.messages) {
    if (!m.message_text || m.message_text.startsWith("[")) continue; // skip media placeholders

    const customTagsMatched = detectCustomTags(m.message_text, settings.customTags);
    const keywordMentions = detectKeywordMention(m.message_text, settings.watchNames);
    const mergedTags = customTagsMatched.length
      ? Array.from(new Set([...(m.custom_tags || []), ...customTagsMatched]))
      : m.custom_tags || [];
    const gotNewTag = mergedTags.length !== (m.custom_tags || []).length;
    const newlyMentioned = keywordMentions.length && !m.is_mentioned;

    // Approximate the business-object/person external signals from what's
    // already stored — live @mention data from the original capture isn't
    // available when re-scanning stored text; that's an inherent limit,
    // same as before.
    const taskSignal = detectTaskSignal(m.message_text, {
      businessObjectLabel: mergedTags.length ? mergedTags[0] : null,
      personMentioned: !!m.is_mentioned || !!newlyMentioned,
      personLabel: m.assignee_name || null,
    });

    const newlyTask =
      (taskSignal.classification === "confirmed" || taskSignal.classification === "possible") && !m.is_task_like;

    if (!newlyTask && !newlyMentioned && !gotNewTag) continue;

    // Update the raw copy too, so it stays consistent if ever inspected
    // directly. Only touches task fields when this message WASN'T already
    // a task — an admin's prior decision on an existing task is never
    // revisited here, per the "never overwrite a decision already made" rule.
    if (newlyTask) {
      m.is_task_like = true;
      m.classification = taskSignal.classification;
      m.confidence_score = taskSignal.score;
      m.detection_signals = taskSignal.signals;
      m.task_status = "open";
      m.matched_signals = taskSignal.matchedSignals;
      m.possible_due_date = taskSignal.possibleDueDate;
      m.due_date_iso = resolveSimpleDueDate(taskSignal.possibleDueDate, m.created_at);
      newTaskCount++;
    }
    if (gotNewTag) {
      m.custom_tags = mergedTags;
      newTagCount++;
    }
    if (newlyMentioned) {
      m.is_mentioned = true;
      m.mention_type = m.mention_type === "tag" ? "both" : "keyword";
      newMentionCount++;
    }
    updatedCount++;

    // Reflect it in the independent flagged store: create a fresh entry if
    // this message has never been flagged before, otherwise merge the new
    // signal into its existing flagged record without touching its status/note.
    const existing = flaggedById.get(m.id);
    if (!existing) {
      const copy = { ...m };
      if (newlyTask) checkAndTagDuplicate(copy, flagged.items);
      flagged.items.push(copy);
      flaggedById.set(m.id, copy);
      sendWebhookIfConfigured("flagged", copy, { source: "rescan" });
    } else {
      // This message was already flagged for a different reason before
      // (e.g. a mention) and has now ALSO picked up a new signal (e.g. a
      // task match from an updated phrase list) — merge that in too.
      if (newlyTask) {
        existing.is_task_like = true;
        existing.classification = taskSignal.classification;
        existing.confidence_score = taskSignal.score;
        existing.detection_signals = taskSignal.signals;
        existing.task_status = "open";
        existing.matched_signals = taskSignal.matchedSignals;
        existing.possible_due_date = taskSignal.possibleDueDate;
        existing.due_date_iso = resolveSimpleDueDate(taskSignal.possibleDueDate, existing.created_at);
        checkAndTagDuplicate(existing, flagged.items);
      }
      if (gotNewTag) existing.custom_tags = mergedTags;
      if (newlyMentioned) {
        existing.is_mentioned = true;
        existing.mention_type = existing.mention_type === "tag" ? "both" : "keyword";
      }
      sendWebhookIfConfigured("flagged", existing, { source: "rescan" });
    }
  }

  saveDataImmediate(data);
  saveFlaggedImmediate(flagged);
  return { totalScanned: data.messages.length, updatedCount, newTaskCount, newTagCount, newMentionCount };
}
