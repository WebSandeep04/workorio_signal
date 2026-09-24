import fs from "fs";

const CONTACTS_FILE = "contacts.json";

let cache = null;

function load() {
  if (cache) return cache;
  if (!fs.existsSync(CONTACTS_FILE)) {
    cache = {};
    return cache;
  }
  try {
    cache = JSON.parse(fs.readFileSync(CONTACTS_FILE, "utf-8"));
  } catch {
    cache = {};
  }
  return cache;
}

let pendingWrite = null;
function scheduleSave() {
  if (pendingWrite) return;
  pendingWrite = setTimeout(() => {
    pendingWrite = null;
    try {
      fs.writeFileSync(CONTACTS_FILE, JSON.stringify(cache), "utf-8");
    } catch (err) {
      console.error("Failed to save contacts.json:", err.message);
    }
  }, 2000);
}

// Strips a WhatsApp JID down to a plain phone number string (digits only),
// stripping any ":deviceId" suffix. Returns null for non-phone JIDs
// (group JIDs, etc).
export function phoneFromJid(jid) {
  if (!jid) return null;
  const str = String(jid);
  if (str.endsWith("@g.us") || str.endsWith("@newsletter") || str.endsWith("@broadcast")) return null;
  
  // Extract digits from the beginning of the string.
  // This matches "919876543210@s.whatsapp.net", "919876543210", "919876543210:45@c.us" etc.
  const match = str.match(/^(\d+)/);
  return match ? match[1] : str; // Return the full string if we can't extract digits!
}

// Called whenever a message arrives with a known pushName, so future
// mentions of that same JID (e.g. as a task assignee) can resolve to a
// friendly name instead of just a bare phone number.
export function rememberContactName(jid, name) {
  if (!jid || !name) return;
  const phone = phoneFromJid(jid);
  if (!phone) return;
  const c = load();
  if (c[phone] !== name) {
    c[phone] = name;
    scheduleSave();
  }
}

export function getContactName(jid) {
  const phone = phoneFromJid(jid);
  if (!phone) return null;
  return load()[phone] || null;
}

// Used exclusively by restore — see db.js's resetCache for the full explanation.
export function resetCache() {
  cache = null;
}
