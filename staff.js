import fs from "fs";

const STAFF_FILE = "staff.json";

function loadStaff() {
  if (!fs.existsSync(STAFF_FILE)) return { members: [] };
  try {
    return JSON.parse(fs.readFileSync(STAFF_FILE, "utf-8"));
  } catch {
    return { members: [] };
  }
}

function saveStaff(data) {
  fs.writeFileSync(STAFF_FILE, JSON.stringify(data, null, 2), "utf-8");
}

export function getStaff() {
  return loadStaff().members;
}

export function addStaffMember(name, phone, role) {
  const data = loadStaff();
  const trimmedName = String(name || "").trim();
  if (!trimmedName) throw new Error("Name can't be empty.");
  const id = "staff_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  data.members.push({
    id,
    name: trimmedName,
    phone: String(phone || "").trim() || null,
    role: String(role || "").trim() || null,
  });
  saveStaff(data);
  return data.members;
}

export function updateStaffMember(id, { name, phone, role } = {}) {
  const data = loadStaff();
  const member = data.members.find((m) => m.id === id);
  if (!member) throw new Error("Staff member not found.");
  if (name !== undefined) member.name = String(name).trim();
  if (phone !== undefined) member.phone = String(phone).trim() || null;
  if (role !== undefined) member.role = String(role).trim() || null;
  saveStaff(data);
  return member;
}

export function deleteStaffMember(id) {
  const data = loadStaff();
  data.members = data.members.filter((m) => m.id !== id);
  saveStaff(data);
  return data.members;
}

// Looks up a staff member by phone number — used to prefer a curated,
// consistent name over whatever a person's raw WhatsApp display name is.
export function findStaffByPhone(phone) {
  if (!phone) return null;
  return loadStaff().members.find((m) => m.phone === phone) || null;
}
