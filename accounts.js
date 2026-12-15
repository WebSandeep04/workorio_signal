import {
  makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  normalizeMessageContent,
  isJidGroup,
  isJidNewsletter,
  isJidBroadcast,
  isJidStatusBroadcast,
  isLidUser,
  areJidsSameUser,
  proto,
} from "@whiskeysockets/baileys";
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
  if (acc?.abandonTimer) clearTimeout(acc.abandonTimer);
  if (acc?.reconnectTimer) clearTimeout(acc.reconnectTimer);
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
  const acc = accounts.get(id);
  if (!acc || acc.confirmed) return;
  if (acc.abandonTimer) clearTimeout(acc.abandonTimer);
  acc.abandonTimer = setTimeout(() => {
    const current = accounts.get(id);
    if (current && !current.confirmed) {
      console.log(`[${id}] Add-number attempt never completed — cleaning up.`);
      removeAccount(id);
    }
  }, ABANDON_CLEANUP_MS);
}

let cachedWaVersion = null;
let cachedWaVersionAt = 0;
const VERSION_CACHE_TTL_MS = 60 * 60 * 1000;

async function resolveWhatsAppVersion() {
  if (cachedWaVersion && Date.now() - cachedWaVersionAt < VERSION_CACHE_TTL_MS) {
    return cachedWaVersion;
  }
  try {
    const waWeb = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(5000) });
    if (waWeb?.version && waWeb.isLatest) {
      cachedWaVersion = waWeb.version;
      cachedWaVersionAt = Date.now();
      return waWeb.version;
    }
  } catch {
    /* fall through to Baileys version lookup */
  }
  try {
    const latest = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(5000) });
    if (latest?.version) {
      cachedWaVersion = latest.version;
      cachedWaVersionAt = Date.now();
      return latest.version;
    }
  } catch {
    /* fall back to cached or undefined (Baileys default) */
  }
  return cachedWaVersion || undefined;
}

async function startAccountSocket(id, opts = {}) {
  const {
    label: knownLabel,
    labelIsCustom = false,
    phoneNumber: knownPhone = null,
    confirmed = false,
    pairing = false,
  } = opts;

  const existing = accounts.get(id);
  const accEntry = existing || {
    sock: null,
    status: pairing ? "pairing" : "connecting",
    qrDataUrl: null,
    label: knownLabel || "New number",
    labelIsCustom,
    phoneNumber: knownPhone,
    confirmed,
    pairing,
    abandonTimer: null,
    reconnectTimer: null,
    credsSavePromise: Promise.resolve(),
  };
  accEntry.status = pairing ? "pairing" : "connecting";
  accEntry.qrDataUrl = null;
  accEntry.pairing = pairing;
  accEntry.reconnectTimer = null;
  accounts.set(id, accEntry);

  if (!confirmed && !accEntry.abandonTimer) scheduleAbandonCleanup(id);

  const { state, saveCreds } = await useMultiFileAuthState(authDirFor(id));
  if (!accounts.has(id)) return null; // cancelled/removed while loading auth state

  const version = await resolveWhatsAppVersion();
  if (!accounts.has(id)) return null; // cancelled/removed while resolving version

  const baileyLogger = pino({ level: "warn" });
  const groupMetadataCache = new Map(); // jid -> { data, fetchedAt }
  const GROUP_CACHE_TTL_MS = 5 * 60 * 1000;
  const lidResolutionCache = new Map(); // normalizedLid -> { phone: string|null, checkedAt: number }
  const LID_MISS_CACHE_TTL_MS = 15 * 60 * 1000;
  const recentMessages = new Map(); // `${remoteJid}:${id}` -> proto.IMessage
  const seenMessageIds = new Set(); // dedups notify/append upserts

  function rememberRawMessage(msg) {
    const keyId = msg?.key?.id;
    const jid = msg?.key?.remoteJid;
    if (!keyId || !jid || !msg?.message) return;
    recentMessages.set(`${jid}:${keyId}`, msg.message);
    if (recentMessages.size > 500) {
      const oldestKey = recentMessages.keys().next().value;
      recentMessages.delete(oldestKey);
    }
  }

  async function getCachedGroupMetadata(jid) {
    if (!jid) return undefined;
    const entry = groupMetadataCache.get(jid);
    if (entry && Date.now() - entry.fetchedAt < GROUP_CACHE_TTL_MS) {
      return entry.data;
    }
    return undefined;
  }

  const sockConfig = {
    browser: Browsers.macOS("Chrome"),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, baileyLogger),
    },
    logger: baileyLogger,
    keepAliveIntervalMs: 20000,
    retryRequestDelayMs: 250,
    syncFullHistory: false,
    // Skip FULL and RECENT history sync so initial connection doesn't sit in
    // AwaitingInitialSync / ev.buffer() for 20-30s holding live messages, while
    // keeping INITIAL_BOOTSTRAP / PUSH_NAME / NON_BLOCKING_DATA for LID mappings.
    shouldSyncHistoryMessage: ({ syncType }) =>
      syncType !== proto.HistorySync.HistorySyncType.FULL &&
      syncType !== proto.HistorySync.HistorySyncType.RECENT,
    markOnlineOnConnect: true,
    cachedGroupMetadata: getCachedGroupMetadata,
    getMessage: async (key) => {
      if (!key?.remoteJid || !key?.id) return undefined;
      return recentMessages.get(`${key.remoteJid}:${key.id}`);
    },
  };
  if (version) sockConfig.version = version;

  const sock = makeWASocket(sockConfig);
  accEntry.sock = sock;
  accEntry.groupMetadataCache = groupMetadataCache;
  accEntry.lidResolutionCache = lidResolutionCache;
  accEntry.lidMissTtlMs = LID_MISS_CACHE_TTL_MS;
  accEntry.rememberRawMessage = rememberRawMessage;

  sock.ev.on("creds.update", () => {
    // Chain credential writes so a 515 restart waits until creds.json is flushed
    accEntry.credsSavePromise = accEntry.credsSavePromise
      .then(() => saveCreds())
      .catch((err) => console.error(`[${id}] Failed to save creds:`, err.message));
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr, isNewLogin } = update;
    const acc = accounts.get(id);
    if (!acc || acc.sock !== sock) return;

    if (isNewLogin) {
      // QR was scanned and pairing succeeded; Baileys will restart the socket (515) next.
      acc.pairing = true;
      acc.status = "pairing";
      acc.qrDataUrl = null;
      scheduleAbandonCleanup(id); // give the post-scan handshake a fresh window
    }

    if (qr) {
      acc.pairing = false;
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
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;
      if (lastDisconnect?.error) {
        console.error(`[${acc.label || id}] Connection closed (status ${statusCode ?? "unknown"}):`, lastDisconnect.error.message);
      }
      acc.qrDataUrl = null;

      await acc.credsSavePromise;
      if (!accounts.has(id) || acc.sock !== sock) return;

      if (isLoggedOut) {
        acc.pairing = false;
        acc.status = "logged_out";
        console.log(`[${acc.label}] Logged out. Clearing session and generating a fresh QR...`);
        try {
          fs.rmSync(authDirFor(id), { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        removeFromAccountList(id);
        acc.reconnectTimer = setTimeout(() => {
          if (!accounts.has(id)) return;
          startAccountSocket(id, {}).catch((err) => console.error(`[${id}] Reconnect after logout failed:`, err));
        }, 2000);
      } else {
        // Reconnect quickly on WhatsApp's expected post-QR 515 restartRequired,
        // and with 3s backoff on unexpected disconnects. Retry automatically if
        // a transient error happens before the new socket connects.
        acc.status = isRestartRequired && acc.pairing ? "pairing" : "disconnected";
        const delayMs = isRestartRequired ? 400 : 3000;
        const scheduleReconnect = (waitMs) => {
          acc.reconnectTimer = setTimeout(() => {
            if (!accounts.has(id)) return;
            startAccountSocket(id, {
              label: acc.label,
              labelIsCustom: acc.labelIsCustom,
              phoneNumber: acc.phoneNumber,
              confirmed: acc.confirmed,
              pairing: acc.pairing,
            }).catch((err) => {
              console.error(`[${id}] Reconnect failed, retrying in 5s:`, err.message);
              if (accounts.has(id)) scheduleReconnect(5000);
            });
          }, waitMs);
        };
        scheduleReconnect(delayMs);
      }
    } else if (connection === "open") {
      if (acc.abandonTimer) {
        clearTimeout(acc.abandonTimer);
        acc.abandonTimer = null;
      }
      const phoneNumber = sock.user?.id?.split(":")[0] || sock.user?.id || id;
      acc.status = "connected";
      acc.pairing = false;
      acc.qrDataUrl = null;
      acc.confirmed = true;
      acc.phoneNumber = phoneNumber;
      if (!acc.labelIsCustom) acc.label = phoneNumber;
      persistAccount(id, { phoneNumber, label: acc.label, labelIsCustom: acc.labelIsCustom });
      console.log(`[${acc.label}] ✅ Connected. Watching for messages...`);
    }
  });

  sock.ev.on("groups.upsert", (groups) => {
    for (const g of groups || []) {
      if (g?.id) groupMetadataCache.set(g.id, { data: g, fetchedAt: Date.now() });
    }
  });

  sock.ev.on("groups.update", (updates) => {
    for (const u of updates || []) {
      const entry = u.id ? groupMetadataCache.get(u.id) : null;
      if (entry?.data && u.subject) entry.data.subject = u.subject;
    }
  });

  sock.ev.on("messaging-history.set", ({ contacts }) => {
    for (const c of contacts || []) {
      const displayName = c.name || c.notify || c.verifiedName;
      if (!displayName) continue;
      if (c.phoneNumber) rememberContactName(c.phoneNumber, displayName);
      if (c.id && !isLidUser(c.id)) rememberContactName(c.id, displayName);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;
    // Group by chat so messages within the same chat preserve order, while
    // different chats don't wait behind a slow groupMetadata/USync call.
    const byChat = new Map();
    for (const msg of messages || []) {
      const msgId = msg?.key?.id;
      if (msgId) {
        if (seenMessageIds.has(msgId)) continue;
        seenMessageIds.add(msgId);
        if (seenMessageIds.size > 5000) {
          const oldest = seenMessageIds.values().next().value;
          seenMessageIds.delete(oldest);
        }
      }
      const chatKey = msg?.key?.remoteJid || "__unknown__";
      if (!byChat.has(chatKey)) byChat.set(chatKey, []);
      byChat.get(chatKey).push(msg);
    }

    await Promise.all(
      Array.from(byChat.values()).map(async (chatMsgs) => {
        for (const msg of chatMsgs) {
          try {
            await handleMessage(id, sock, msg);
          } catch (err) {
            console.error(`[${id}] Error handling message:`, err);
          }
        }
      })
    );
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
  if (!msg?.message) return { text: "", mediaType: null, skip: true };
  const unwrapped = msg.message.deviceSentMessage?.message || msg.message;
  let m = normalizeMessageContent(unwrapped) || unwrapped;
  if (m.protocolMessage?.editedMessage) {
    m = normalizeMessageContent(m.protocolMessage.editedMessage) || m.protocolMessage.editedMessage;
  }
  if (!m) return { text: "", mediaType: null, skip: true };

  if (m.conversation) return { text: m.conversation, mediaType: null, skip: false };
  if (m.extendedTextMessage?.text) return { text: m.extendedTextMessage.text, mediaType: null, skip: false };
  if (m.imageMessage) return { text: m.imageMessage.caption || "", mediaType: "image", skip: false };
  if (m.videoMessage) return { text: m.videoMessage.caption || "", mediaType: "video", skip: false };
  if (m.ptvMessage) return { text: m.ptvMessage.caption || "", mediaType: "video note", skip: false };
  if (m.documentMessage) return { text: m.documentMessage.caption || "", mediaType: "document/pdf", skip: false };
  if (m.audioMessage) return { text: "", mediaType: "audio/voice note", skip: false };
  if (m.stickerMessage) return { text: "", mediaType: "sticker", skip: false };
  if (m.pollCreationMessage?.name) return { text: m.pollCreationMessage.name, mediaType: "poll", skip: false };
  if (m.pollCreationMessageV3?.name) return { text: m.pollCreationMessageV3.name, mediaType: "poll", skip: false };
  if (m.buttonsResponseMessage?.selectedDisplayText) return { text: m.buttonsResponseMessage.selectedDisplayText, mediaType: null, skip: false };
  if (m.listResponseMessage?.title) return { text: m.listResponseMessage.title, mediaType: null, skip: false };
  if (m.templateButtonReplyMessage?.selectedDisplayText) return { text: m.templateButtonReplyMessage.selectedDisplayText, mediaType: null, skip: false };
  if (m.interactiveMessage?.body?.text) return { text: m.interactiveMessage.body.text, mediaType: null, skip: false };
  if (m.contactMessage?.displayName) return { text: m.contactMessage.displayName, mediaType: "contact", skip: false };
  if (m.locationMessage) return { text: m.locationMessage.name || m.locationMessage.address || "", mediaType: "location", skip: false };

  // Pure protocol / key-distribution / reaction packets aren't chat messages
  if (m.protocolMessage || m.senderKeyDistributionMessage || m.reactionMessage) {
    return { text: "", mediaType: null, skip: true };
  }
  return { text: "", mediaType: null, skip: false };
}

async function handleMessage(accountId, sock, msg) {
  const acc = accounts.get(accountId);
  acc?.rememberRawMessage?.(msg);

  const remoteJid = msg.key?.remoteJid || "";
  if (!remoteJid) return;

  // WhatsApp Channels (one-way broadcast posts, JIDs ending "@newsletter")
  // and broadcast/status feeds aren't real conversations — skip them.
  if (isJidNewsletter(remoteJid) || isJidBroadcast(remoteJid) || isJidStatusBroadcast(remoteJid)) return;

  const { text: extractedText, mediaType, skip } = extractText(msg);
  if (skip) return;
  let messageText = extractedText;

  const isFromMe = !!msg.key?.fromMe;
  const ownJid = normalizeJid(sock.user?.id || "");
  const ownLid = normalizeJid(sock.user?.lid || "");
  const normRemoteJid = normalizeJid(remoteJid);
  const isSelfChat =
    (!!ownJid && areJidsSameUser(normRemoteJid, ownJid)) ||
    (!!ownLid && areJidsSameUser(normRemoteJid, ownLid));

  const isGroup = isJidGroup(remoteJid);
  const senderJid = isFromMe
    ? (sock.user?.id || msg.key.participant || remoteJid)
    : (isGroup ? (msg.key.participant || remoteJid) : remoteJid);
  const senderAltJid = isFromMe
    ? (sock.user?.lid || msg.key.participantAlt || null)
    : (isGroup ? msg.key.participantAlt : msg.key.remoteJidAlt);

  // Fetch group metadata (cached for 5 min, bounded to 4s) for chat name and LID resolution.
  let chatName = remoteJid;
  let groupMeta = null;
  if (isGroup) {
    const cached = acc?.groupMetadataCache?.get(remoteJid);
    if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      groupMeta = cached.data;
    } else {
      try {
        groupMeta = await Promise.race([
          sock.groupMetadata(remoteJid),
          new Promise((_, reject) => setTimeout(() => reject(new Error("groupMetadata timeout")), 4000)),
        ]);
        acc?.groupMetadataCache?.set(remoteJid, { data: groupMeta, fetchedAt: Date.now() });
      } catch {
        groupMeta = cached?.data || null; // fall back to stale cache or JID without stalling
      }
    }
    chatName = groupMeta?.subject || remoteJid;
  }

  // WhatsApp uses "LID" (Linked ID) identifiers in place of phone-number
  // JIDs for many contacts and @mentions. Baileys 7.x provides alt JIDs
  // (remoteJidAlt / participantAlt), group participant phoneNumber fields,
  // and signalRepository.lidMapping.getPNForLID().
  const lidPhoneMap = new Map();
  for (const p of groupMeta?.participants || []) {
    if (p.lid && p.phoneNumber) {
      const phone = String(p.phoneNumber).replace(/[^\d]/g, "");
      if (phone) lidPhoneMap.set(normalizeJid(p.lid), phone);
    }
  }

  async function resolveMentionPhone(jid, altJid = null) {
    if (altJid && !isLidUser(altJid)) {
      const altPhone = phoneFromJid(altJid);
      if (altPhone) return altPhone;
    }
    if (!jid) return null;
    if (!isLidUser(jid)) return phoneFromJid(jid);

    const nJid = normalizeJid(jid);
    if (lidPhoneMap.has(nJid)) return lidPhoneMap.get(nJid);

    const cachedLid = acc?.lidResolutionCache?.get(nJid);
    if (cachedLid) {
      if (cachedLid.phone) return cachedLid.phone;
      if (Date.now() - cachedLid.checkedAt < (acc?.lidMissTtlMs || 15 * 60 * 1000)) {
        return jid;
      }
    }

    try {
      const mappedPn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid);
      if (mappedPn) {
        const mappedPhone = phoneFromJid(mappedPn);
        if (mappedPhone) {
          acc?.lidResolutionCache?.set(nJid, { phone: mappedPhone, checkedAt: Date.now() });
          return mappedPhone;
        }
      }
    } catch {
      /* ignore */
    }

    // Batch-check all staff numbers in a single USync call (bounded to 4s)
    // and cache the result so repeated messages don't stall the pipeline.
    try {
      const staffDigits = [...new Set(getStaff().map((s) => String(s.phone || "").replace(/[^\d]/g, "")).filter(Boolean))];
      if (staffDigits.length) {
        const results = await Promise.race([
          sock.onWhatsApp(...staffDigits),
          new Promise((_, reject) => setTimeout(() => reject(new Error("onWhatsApp timeout")), 4000)),
        ]);
        for (const r of results || []) {
          const resultLid = r?.lid ? normalizeJid(r.lid) : null;
          const resultDigits = phoneFromJid(r?.jid);
          if (resultLid && resultDigits) {
            acc?.lidResolutionCache?.set(resultLid, { phone: resultDigits, checkedAt: Date.now() });
          }
          if (resultLid && resultLid === nJid && resultDigits) return resultDigits;
        }
      }
    } catch {
      /* best-effort only — fall through to unresolved */
    }
    acc?.lidResolutionCache?.set(nJid, { phone: null, checkedAt: Date.now() });
    return jid;
  }

  const senderPhone = await resolveMentionPhone(senderJid, senderAltJid);
  // Prefer a curated name (staff, then client) over WhatsApp's own raw
  // display name where available — same principle already applied to
  // mentioned/assigned people, now also applied to whoever's actually
  // sending the message (mainly benefits "requested_by" downstream,
  // since that's usually inferred from who said what).
  const sender =
    findStaffByPhone(senderPhone)?.name ||
    findClientByPhone(senderPhone)?.name ||
    (isFromMe ? (sock.user?.name || "You") : msg.pushName) ||
    senderJid ||
    "Unknown";

  if (!isGroup && chatName === remoteJid) {
    if (isSelfChat) {
      chatName = `${sender} (You)`;
    } else if (isFromMe) {
      const peerPhone = await resolveMentionPhone(remoteJid, msg.key.remoteJidAlt);
      chatName =
        findStaffByPhone(peerPhone)?.name ||
        findClientByPhone(peerPhone)?.name ||
        getContactName(remoteJid) ||
        (msg.key.remoteJidAlt ? getContactName(msg.key.remoteJidAlt) : null) ||
        peerPhone ||
        remoteJid;
    } else {
      chatName = sender;
    }
  }

  // Build up a name cache as messages arrive, so a mentioned person can
  // later be shown by name instead of just a bare phone number, even if
  // they've never sent a message in THIS chat before.
  if (!isFromMe && msg.pushName && senderJid) rememberContactName(senderJid, msg.pushName);
  if (!isFromMe && msg.pushName && senderAltJid) rememberContactName(senderAltJid, msg.pushName);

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
  const checkMentions = !isFromMe || isSelfChat;
  const keywordMentions = freeDetectionOn && checkMentions && messageText ? detectKeywordMention(messageText, settings.watchNames) : [];
  const isRealMention =
    freeDetectionOn &&
    checkMentions &&
    ((!!ownJid && mentionedJids.includes(ownJid)) || (!!ownLid && mentionedJids.includes(ownLid)));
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
