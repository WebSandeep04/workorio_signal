import fs from "fs";

const CLIENTS_FILE = "clients.json";

function loadClients() {
  if (!fs.existsSync(CLIENTS_FILE)) return { contacts: [] };
  try {
    return JSON.parse(fs.readFileSync(CLIENTS_FILE, "utf-8"));
  } catch {
    return { contacts: [] };
  }
}

function saveClients(data) {
  fs.writeFileSync(CLIENTS_FILE, JSON.stringify(data, null, 2), "utf-8");
}

export function getClients() {
  return loadClients().contacts;
}

// Deliberately flat storage (no separate "companies" entity) — company
// is just a text field on each contact. Grouping by company for display,
// and autocomplete suggestions when adding a new contact, both happen in
// the frontend by reading this same list, not through a second linked
// structure. Keeps this at "who do I map a task's requester to" rather
// than growing into a real CRM.
export function addClient(name, phone, company) {
  const data = loadClients();
  const trimmedName = String(name || "").trim();
  if (!trimmedName) throw new Error("Name can't be empty.");
  const id = "client_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  data.contacts.push({
    id,
    name: trimmedName,
    phone: String(phone || "").trim() || null,
    company: String(company || "").trim() || null,
  });
  saveClients(data);
  return data.contacts;
}

export function updateClient(id, { name, phone, company } = {}) {
  const data = loadClients();
  const contact = data.contacts.find((c) => c.id === id);
  if (!contact) throw new Error("Client contact not found.");
  if (name !== undefined) contact.name = String(name).trim();
  if (phone !== undefined) contact.phone = String(phone).trim() || null;
  if (company !== undefined) contact.company = String(company).trim() || null;
  saveClients(data);
  return contact;
}

export function deleteClient(id) {
  const data = loadClients();
  data.contacts = data.contacts.filter((c) => c.id !== id);
  saveClients(data);
  return data.contacts;
}

// Same purpose as findStaffByPhone — curating a consistent name over a
// raw WhatsApp display name, but for the "who's asking" side rather than
// "who's assigned."
export function findClientByPhone(phone) {
  if (!phone) return null;
  return loadClients().contacts.find((c) => c.phone === phone) || null;
}

// Distinct, non-empty company names — the autocomplete source when
// adding a new contact, so "ABC Corp" and "ABC corp" don't quietly
// fragment into two different-looking groups just from inconsistent typing.
export function getClientCompanies() {
  const names = getClients()
    .map((c) => c.company)
    .filter(Boolean);
  return Array.from(new Set(names)).sort();
}
