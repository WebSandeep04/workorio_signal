import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import pino from "pino";
import fs from "fs";
import path from "path";
import { saveMessage } from "./db.js";
import { detectTaskSignal, resolveSimpleDueDate } from "./taskDetector.js";
import { getSettings } from "./settings.js";
import { detectCustomTags, detectKeywordMention, normalizeJid, extractMentionedJids } from "./tagDetector.js";
import { sendWebhookIfConfigured } from "./webhook.js";
import { saveMessageToMySQL } from "./mysqlConnector.js";
import { phoneFromJid, rememberContactName, getContactName } from "./contacts.js";
import { findStaffByPhone, getStaff } from "./staff.js";
import { findClientByPhone } from "./clients.js";

const ACCOUNTS_FILE = "accounts.json";
const AUTH_DIR = "auth_info";
const ABANDON_CLEANUP_MS = 3 * 60 * 1000; // unscanned QR gets cleaned up after 3 min

// In-memory registry of live accounts: id -> {
//   sock, status, qrDataUrl, label, labelIsCustom, phoneNumber, confirmed
// }
// status: "connecting" | "qr" | "connected" | "disconnected" | "logged_out"
// confirmed: true once this account has connected at least once — only
// confirmed accounts are meant to be shown as permanent tabs in the UI.
const accounts = new Map();

function loadAccountList() {
  if (!fs.existsSync(ACCOUNTS_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf-8"));
  } catch {
    return [];
  }
}

function saveAccountList(list) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(list, null, 2), "utf-8");
}

function persistAccount(id, fields) {
  const list = loadAccountList();
  const idx = list.findIndex((a) => a.id === id);
  if (idx >= 0) list[idx] = { ...list[idx], ...fields };
  else list.push({ id, ...fields });
  saveAccountList(list);
}

function removeFromAccountList(id) {
  saveAccountList(loadAccountList().filter((a) => a.id !== id));
}

function authDirFor(id) {
  return path.join(AUTH_DIR, id);
}

function newAccountId() {
  return "acc_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function listAccounts() {
  return Array.from(accounts.entries()).map(([id, acc]) => ({
    id,
    label: acc.label || id,
    phoneNumber: acc.phoneNumber,
    status: acc.status,
    qr: acc.qrDataUrl,
    confirmed: !!acc.confirmed,
  }));
}

// Reconnect every account that was previously linked, on server startup.
export async function initSavedAccounts() {
  for (const entry of loadAccountList()) {
    await startAccountSocket(entry.id, {
      label: entry.label,
      labelIsCustom: !!entry.labelIsCustom,
      phoneNumber: entry.phoneNumber,
      confirmed: true, // it's in the saved list, so it connected before
    });
  }
}

export async function createAccount() {
  const id = newAccountId();
  await startAccountSocket(id, {});
  return id;
}

export async function logoutAccount(id) {
  const acc = accounts.get(id);
  if (!acc?.sock) throw new Error("Account is not connected.");
  await acc.sock.logout(); // triggers the "close" handler below, which cleans up
}

// Removes an account from the dashboard WITHOUT going through WhatsApp's
// logout flow — useful for stuck/abandoned entries or a socket that isn't
// responding. The number will still show as a Linked Device on the phone
// unless it's also logged out from there (or via logoutAccount()).
export async function removeAccount(id) {
  const acc = accounts.get(id);
  if (acc?.sock) {
    try {
      acc.sock.end(undefined);
    } catch {
      /* ignore */
    }
  }
  accounts.delete(id);
  removeFromAccountList(id);
  try {
    fs.rmSync(authDirFor(id), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

export function setAccountLabel(id, label) {
  const acc = accounts.get(id);
  if (!acc) throw new Error("Account not found.");
  const trimmed = (label || "").trim();
  if (!trimmed) throw new Error("Label can't be empty.");
  acc.label = trimmed;
  acc.labelIsCustom = true;
  if (acc.confirmed) {
    persistAccount(id, { phoneNumber: acc.phoneNumber, label: trimmed, labelIsCustom: true });
  }
}

function scheduleAbandonCleanup(id) {
  setTimeout(() => {
    const acc = accounts.get(id);
    if (acc && !acc.confirmed) {
      console.log(`[${id}] Add-number attempt never completed — cleaning up.`);
      removeAccount(id);
    }
  }, ABANDON_CLEANUP_MS);
}

async function startAccountSocket(id, opts = {}) {
  const {
    label: knownLabel,
    labelIsCustom = false,
    phoneNumber: knownPhone = null,
    confirmed = false,
  } = opts;

  const { state, saveCreds } = await useMultiFileAuthState(authDirFor(id));
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
  });

  accounts.set(id, {
    sock,
    status: "connecting",
    qrDataUrl: null,
    label: knownLabel || "New number",
    labelIsCustom,
    phoneNumber: knownPhone,
    confirmed,
  });

  if (!confirmed) scheduleAbandonCleanup(id);

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    const acc = accounts.get(id);
    if (!acc) return;

    if (qr) {
      acc.status = "qr";
      try {
        acc.qrDataUrl = await QRCode.toDataURL(qr);
      } catch (err) {
        console.error(`[${id}] Failed to render QR:`, err.message);
      }
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      if (lastDisconnect?.error) {
        console.error(`[${acc.label || id}] Connection closed (status ${statusCode ?? "unknown"}):`, lastDisconnect.error.message);
      }
      acc.qrDataUrl = null;

      if (isLoggedOut) {
        acc.status = "logged_out";
        console.log(`[${acc.label}] Logged out. Clearing session and generating a fresh QR...`);
        try {
          fs.rmSync(authDirFor(id), { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        removeFromAccountList(id);
        setTimeout(() => startAccountSocket(id, {}), 2000);
      } else {
        // Any other close — including the completely normal reconnect
        // Baileys does internally right after a QR gets scanned, as part
        // of finishing the pairing handshake with the freshly-received
        // credentials. This used to only reconnect if the account was
        // already "confirmed", which broke pairing outright: a brand-new
        // number isn't confirmed until the connection reaches "open", so
        // that exact in-progress reconnect was being treated as
        // abandonment and never retried. Always reconnect here regardless
        // of confirmed status — a genuinely abandoned (never-scanned) QR
        // attempt is still caught independently by the 3-minute
        // abandonment-cleanup timer scheduled when the account was
        // created, so this handler doesn't need to guess.
        acc.status = "disconnected";
        setTimeout(
          () =>
            startAccountSocket(id, {
              label: acc.label,
              labelIsCustom: acc.labelIsCustom,
              phoneNumber: acc.phoneNumber,
              confirmed: acc.confirmed,
            }),
          3000
        );
      }
    } else if (connection === "open") {
      const phoneNumber = sock.user?.id?.split(":")[0] || sock.user?.id || id;
      acc.status = "connected";
      acc.qrDataUrl = null;
      acc.confirmed = true;
      acc.phoneNumber = phoneNumber;
      if (!acc.labelIsCustom) acc.label = phoneNumber;
      persistAccount(id, { phoneNumber, label: acc.label, labelIsCustom: acc.labelIsCustom });
      console.log(`[${acc.label}] ✅ Connected. Watching for messages...`);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      try {
        await handleMessage(id, sock, msg);
      } catch (err) {
        console.error(`[${id}] Error handling message:`, err);
      }
    }
  });

  return sock;
}

// Person detector (spec section 5D): finds a known staff member's name in
// plain text even without a real @mention — e.g. "Ravi please check this"
// with no actual WhatsApp tag. Matches on first name only (how people
// actually refer to each other casually) with word boundaries, so "Ravi"
// doesn't accidentally match inside "Ravindra" or similar. Skips very
// short names (<3 chars) since those are too ambiguous to match safely.
function findMentionedStaffByName(text, staffList) {
  if (!text || !staffList?.length) return null;
  const lower = text.toLowerCase();
  for (const s of staffList) {
    if (!s.name) continue;
    const firstName = s.name.trim().split(/\s+/)[0].toLowerCase();
    if (firstName.length < 3) continue;
    const re = new RegExp(`\\b${firstName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    if (re.test(lower)) return s;
  }
  return null;
}

function extractText(msg) {
  const m = msg.message || {};
  if (m.conversation) return { text: m.conversation, mediaType: null };
  if (m.extendedTextMessage?.text) return { text: m.extendedTextMessage.text, mediaType: null };
  if (m.imageMessage) return { text: m.imageMessage.caption || "", mediaType: "image" };
  if (m.videoMessage) return { text: m.videoMessage.caption || "", mediaType: "video" };
  if (m.documentMessage) return { text: m.documentMessage.caption || "", mediaType: "document/pdf" };
  // A distinct WhatsApp envelope for "file sent with a caption" — the
  // real document sits one level deeper (message.documentWithCaptionMessage
  // .message.documentMessage) rather than carrying its own top-level
  // caption field the way a plain documentMessage does. Missing this
  // meant the caption text — sometimes a real instruction naming
  // specific people, not just a filename — was silently invisible to
  // both the free system and the AI layer, with the message falling all
  // the way through to "[unsupported message]" instead of even being
  // recognized as a document.
  if (m.documentWithCaptionMessage?.message?.documentMessage) {
    return { text: m.documentWithCaptionMessage.message.documentMessage.caption || "", mediaType: "document/pdf" };
  }
  if (m.audioMessage) return { text: "", mediaType: "audio/voice note" };
  if (m.stickerMessage) return { text: "", mediaType: "sticker" };
  return { text: "", mediaType: null };
}

async function handleMessage(accountId, sock, msg) {
  if (msg.key.fromMe) return;

  const remoteJid = msg.key.remoteJid || "";

  // WhatsApp Channels (one-way broadcast posts, JIDs ending "@newsletter")
  // and legacy broadcast lists ("@broadcast") aren't real conversations —
  // there's no actual sender to assign a task to, and channel content is
  // typically promotional/marketing noise, not something this app is
  // meant to track. Skip capturing them entirely.
  if (remoteJid.endsWith("@newsletter") || remoteJid.endsWith("@broadcast")) return;

  const isGroup = remoteJid.endsWith("@g.us");

  let { text: messageText, mediaType } = extractText(msg);
  const senderJid = isGroup ? msg.key.participant : remoteJid;

  // Fetch group metadata once and reuse it for both the chat name and LID
  // resolution below, rather than fetching it twice.
  let chatName = remoteJid;
  let groupMeta = null;
  try {
    if (isGroup) {
      groupMeta = await sock.groupMetadata(remoteJid);
      chatName = groupMeta.subject;
    }
  } catch {
    /* fall back to JID */
  }

  // WhatsApp has been rolling out "LID" (Linked ID) identifiers — an
  // opaque internal number, NOT a phone number — used in place of a real
  // phone-number JID for some contacts, including in @mentions. This is a
  // known, still-evolving, only-partially-solved part of the WhatsApp/
  // Baileys protocol as of 2026 (see WhiskeySockets/Baileys #2414, #1505).
  // The group's own participant list is the most reliable source
  // currently available for resolving one: Baileys sometimes pairs a
  // participant's `lid` with their real `phoneNumber` there (though not
  // always — it depends on that person's Phone Number Privacy setting).
  const lidPhoneMap = new Map();
  for (const p of groupMeta?.participants || []) {
    if (p.lid && p.phoneNumber) {
      const phone = String(p.phoneNumber).replace(/[^\d]/g, "");
      if (phone) lidPhoneMap.set(normalizeJid(p.lid), phone);
    }
  }

  async function resolveMentionPhone(jid) {
    if (!jid.endsWith("@lid")) return phoneFromJid(jid);
    const nJid = normalizeJid(jid);
    if (lidPhoneMap.has(nJid)) return lidPhoneMap.get(nJid);

    // Fallback for when the group's own metadata didn't have this
    // person's phone/LID pairing (see the comment above — this happens,
    // and depends on the other person's own WhatsApp privacy settings).
    // As a best-effort second attempt, ask WhatsApp directly about each
    // known staff member's phone number and see if the LID it reports
    // back matches this mention. This is still bounded by the exact same
    // privacy-setting dependency as the approach above — it may resolve
    // some cases the group-metadata check misses, but there's no
    // guarantee, and it hasn't been verified against a live WhatsApp
    // connection (no such connection is available in development). Any
    // failure here is swallowed — an unresolved mention is left exactly
    // as before this fallback existed, never guessed at.
    try {
      for (const s of getStaff()) {
        const digits = String(s.phone || "").replace(/[^\d]/g, "");
        if (!digits) continue;
        const [result] = (await sock.onWhatsApp(digits)) || [];
        const resultLid = result?.lid ? normalizeJid(result.lid) : null;
        if (resultLid && resultLid === jid) return digits;
      }
    } catch {
      /* best-effort only — fall through to unresolved, same as before */
    }
    // DEBUG: Return the raw JID instead of null, so we can see exactly what
    // WhatsApp is sending us in the database if it can't be resolved!
    return jid;
  }

  const senderPhone = await resolveMentionPhone(senderJid);
  // Prefer a curated name (staff, then client) over WhatsApp's own raw
  // display name where available — same principle already applied to
  // mentioned/assigned people, now also applied to whoever's actually
  // sending the message (mainly benefits "requested_by" downstream,
  // since that's usually inferred from who said what).
  const sender = findStaffByPhone(senderPhone)?.name || findClientByPhone(senderPhone)?.name || msg.pushName || senderJid || "Unknown";

  if (!isGroup && chatName === remoteJid) {
    chatName = sender;
  }

  // Build up a name cache as messages arrive, so a mentioned person can
  // later be shown by name instead of just a bare phone number, even if
  // they've never sent a message in THIS chat before.
  if (msg.pushName && senderJid) rememberContactName(senderJid, msg.pushName);

  // WhatsApp's real @mentions store the literal message text as
  // "@<phone number>" (or "@<LID>") — there's no name in the text itself;
  // the name only ever exists on the sender's own phone, resolved from
  // their local contacts. Substitute in a friendly name here (staff
  // directory first, then anyone who's sent a message before, same
  // priority as assignee resolution below) so the message reads naturally
  // instead of showing raw digits. Best-effort: an unresolvable mention
  // (nobody known, or a LID Baileys couldn't map for this specific
  // person) is left as the original number rather than guessed at.
  const mentionedJids = extractMentionedJids(msg.message).map(normalizeJid);
  if (messageText && mentionedJids.length) {
    for (const jid of mentionedJids) {
      const phone = await resolveMentionPhone(jid);
      if (!phone) continue;
      const name = findStaffByPhone(phone)?.name || getContactName(jid) || getContactName(`${phone}@s.whatsapp.net`);
      if (name) {
        // The raw text embeds whichever identifier the sender's phone
        // actually used (could be the phone number OR the raw LID digits)
        // — try both so the substitution finds it either way.
        const rawIdInText = jid.replace(/@.*/, "");
        messageText = messageText.split(`@${phone}`).join(`@${name}`).split(`@${rawIdInText}`).join(`@${name}`);
      }
    }
  }

  const displayText = messageText || (mediaType ? `[${mediaType}]` : "[unsupported message]");
  const acc = accounts.get(accountId);

  console.log(`[${acc?.label || accountId}] [${chatName}] ${sender}: ${displayText}`);

  const timestampSeconds = msg.messageTimestamp
    ? Number(msg.messageTimestamp)
    : Math.floor(Date.now() / 1000);

  // Free custom tags + mention detection (real WhatsApp @mentions AND
  // your own configured watch names) — see tagDetector.js and settings.js.
  // All gated by freeDetectionEnabled: when off, the message still gets
  // stored below as plain raw chat history (AI still reads it fine), it
  // just never gets auto-classified, tagged, or matched as a mention by
  // the free engine.
  const settings = getSettings();
  const freeDetectionOn = settings.freeDetectionEnabled !== false;
  const customTagsMatched = freeDetectionOn && messageText ? detectCustomTags(messageText, settings.customTags) : [];
  const keywordMentions = freeDetectionOn && messageText ? detectKeywordMention(messageText, settings.watchNames) : [];
  const ownJid = normalizeJid(sock.user?.id || "");
  const isRealMention = freeDetectionOn && !!ownJid && mentionedJids.includes(ownJid);
  const isMentioned = isRealMention || keywordMentions.length > 0;
  let mentionType = null;
  if (isRealMention && keywordMentions.length) mentionType = "both";
  else if (isRealMention) mentionType = "tag";
  else if (keywordMentions.length) mentionType = "keyword";

  // Task assignee — the person the task actually belongs to, not
  // necessarily who sent the message ("Ravi, please send the invoice" is
  // sent by whoever's asking, but owned by Ravi). A real WhatsApp
  // @mention is the strongest signal; failing that, a plain-text match
  // against the staff directory ("Ravi please check this", no @tag at
  // all) still catches it — this doubles as the scoring engine's Person
  // detector (spec section 5D). With neither, default to the sender
  // owning their own task. A phone-number match against the staff
  // directory always takes priority over a raw WhatsApp display name.
  let assigneeName = (senderPhone && findStaffByPhone(senderPhone)?.name) || sender;
  let assigneePhone = senderPhone;
  let personSignalMatched = false;
  let personSignalLabel = null;

  if (mentionedJids.length) {
    const taggedJid = mentionedJids[0];
    const taggedPhone = await resolveMentionPhone(taggedJid);
    if (taggedPhone) {
      assigneePhone = taggedPhone;
      assigneeName = findStaffByPhone(taggedPhone)?.name || getContactName(taggedJid) || taggedPhone;
      personSignalMatched = true;
      personSignalLabel = assigneeName;
    }
  } else if (messageText) {
    const nameMatch = findMentionedStaffByName(messageText, getStaff());
    if (nameMatch) {
      assigneeName = nameMatch.name;
      assigneePhone = nameMatch.phone || assigneePhone;
      personSignalMatched = true;
      personSignalLabel = nameMatch.name;
    }
  }

  // Free, rule-based multi-signal scoring — no AI, no cost. Business-object
  // and person signals are contributed here (computed above) rather than
  // duplicated inside taskDetector.js, since the custom-tags feature and
  // staff directory already ARE those dictionaries. See taskDetector.js
  // for the full scoring breakdown and its known limitations. Gated by
  // freeDetectionEnabled same as above — off means every message scores
  // as "ignored" here, same as taskSignal's own no-text fallback below.
  const taskSignal =
    freeDetectionOn && messageText
      ? detectTaskSignal(messageText, {
          businessObjectLabel: customTagsMatched.length ? customTagsMatched[0] : null,
          personMentioned: personSignalMatched,
          personLabel: personSignalLabel,
        })
      : { score: 0, signals: [], classification: "ignored", isLikelyTask: false, matchedSignals: [], possibleDueDate: null };

  const messageCreatedAt = new Date(timestampSeconds * 1000).toISOString();

  const savedMsg = saveMessage({
    account_id: accountId,
    account_label: acc?.label || accountId,
    chat_jid: remoteJid,
    chat_name: chatName,
    is_group: isGroup ? 1 : 0,
    sender,
    sender_phone: senderPhone,
    message_text: displayText,
    media_type: mediaType,
    created_at: messageCreatedAt,
    is_task_like: taskSignal.classification === "confirmed" || taskSignal.classification === "possible",
    classification: taskSignal.classification === "ignored" ? null : taskSignal.classification,
    confidence_score: taskSignal.score,
    detection_signals: taskSignal.signals || [],
    matched_signals: taskSignal.matchedSignals || [],
    possible_due_date: taskSignal.possibleDueDate || null,
    due_date_iso: resolveSimpleDueDate(taskSignal.possibleDueDate, messageCreatedAt),
    custom_tags: customTagsMatched,
    is_mentioned: isMentioned,
    mention_type: mentionType,
    assignee_name: assigneeName,
    assignee_phone: assigneePhone,
  });

  if (savedMsg.is_task_like || savedMsg.is_mentioned || savedMsg.custom_tags.length) {
    sendWebhookIfConfigured("flagged", savedMsg, { source: "auto" }); // fire-and-forget, errors logged inside
  }

  // Send to MySQL only if there's actual text (skip bare media files)
  if (messageText) {
    try {
      fs.appendFileSync('debug.txt', JSON.stringify({ 
        time: new Date().toISOString(),
        remoteJid, 
        senderJid,
        senderPhone,
        resolvedSenderPhone: savedMsg.sender_phone, 
        isGroup 
      }) + '\n');
    } catch(e) {}
    saveMessageToMySQL({
      sender: savedMsg.sender,
      sender_phone: savedMsg.sender_phone,
      chat: savedMsg.chat_name,
      text: savedMsg.message_text,
      timestamp: savedMsg.created_at,
    });
  }
}
