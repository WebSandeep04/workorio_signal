// Free, local, rule-based — no AI, no API calls.

export function detectCustomTags(text, customTags) {
  if (!text || !customTags?.length) return [];
  const lower = text.toLowerCase();
  const matched = [];
  for (const tag of customTags) {
    if (tag.keywords.some((kw) => lower.includes(kw.toLowerCase()))) {
      matched.push(tag.label);
    }
  }
  return matched;
}

export function detectKeywordMention(text, watchNames) {
  if (!text || !watchNames?.length) return [];
  const lower = text.toLowerCase();
  return watchNames.filter((name) => lower.includes(name.toLowerCase()));
}

// WhatsApp JIDs sometimes carry a ":deviceId" suffix (e.g. "9198765@s...:12@s...")
// that needs stripping before comparing two JIDs for equality.
export function normalizeJid(jid) {
  return (jid || "").replace(/:\d+@/, "@");
}

// Real WhatsApp @mentions live in contextInfo.mentionedJid, which can sit
// under a few different message types depending on whether the mention was
// in plain text, a caption, etc.
export function extractMentionedJids(messageContent) {
  const m = messageContent || {};
  const contextInfo =
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    null;
  return contextInfo?.mentionedJid || [];
}
