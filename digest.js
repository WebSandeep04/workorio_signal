import nodemailer from "nodemailer";
import { getSettings, markDigestSent } from "./settings.js";
import { getTaskLikeMessages } from "./db.js";
import { getIstTimeParts } from "./aiTaskDetector.js";
import { toIsoDate } from "./taskDetector.js";

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function buildDigestHtml(tasks) {
  if (!tasks.length) {
    return `<p style="font-family:sans-serif; font-size:14px;">No open tasks right now. 🎉</p>`;
  }
  const rows = tasks
    .map(
      (t) => `
      <tr>
        <td style="padding:8px 12px; border-bottom:1px solid #eee; font-size:13px;">${escapeHtml(t.account_label)} · ${escapeHtml(t.chat_name)}</td>
        <td style="padding:8px 12px; border-bottom:1px solid #eee; font-size:13px;">${escapeHtml(t.sender)}</td>
        <td style="padding:8px 12px; border-bottom:1px solid #eee; font-size:13px;">${escapeHtml(t.message_text)}</td>
        <td style="padding:8px 12px; border-bottom:1px solid #eee; font-size:13px;">${t.possible_due_date ? escapeHtml(t.possible_due_date) : "—"}</td>
      </tr>`
    )
    .join("");

  return `
    <div style="font-family:sans-serif; color:#111;">
      <h2 style="font-size:17px; margin:0 0 4px;">Open tasks — ${tasks.length}</h2>
      <p style="font-size:12.5px; color:#667781; margin:0 0 16px;">Free, rule-based detection from your WhatsApp Viewer dashboard. Review before acting — some may be false positives, and some real tasks may not be listed here.</p>
      <table style="border-collapse:collapse; width:100%; max-width:640px;">
        <thead>
          <tr>
            <th align="left" style="padding:8px 12px; border-bottom:2px solid #333; font-size:12px;">Chat</th>
            <th align="left" style="padding:8px 12px; border-bottom:2px solid #333; font-size:12px;">From</th>
            <th align="left" style="padding:8px 12px; border-bottom:2px solid #333; font-size:12px;">Message</th>
            <th align="left" style="padding:8px 12px; border-bottom:2px solid #333; font-size:12px;">Due</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// Shared by the digest itself and anything else that wants to send an
// email through the same configured SMTP account (currently: the AI
// budget warning) — one place that knows how to actually send mail,
// rather than duplicating transporter setup wherever it's needed.
export function isEmailConfigured() {
  const d = getSettings().digest;
  return !!(d?.smtpHost && d?.smtpUser && d?.smtpPass);
}

export async function sendPlainEmail({ to, subject, html }) {
  const d = getSettings().digest;
  if (!d?.smtpHost || !d?.smtpUser || !d?.smtpPass) {
    throw new Error("Email isn't configured — fill in the SMTP fields under the digest section in Settings first.");
  }
  const transporter = nodemailer.createTransport({
    host: d.smtpHost,
    port: Number(d.smtpPort) || 587,
    secure: Number(d.smtpPort) === 465,
    auth: { user: d.smtpUser, pass: d.smtpPass },
  });
  await transporter.sendMail({ from: d.smtpUser, to: to || d.toEmail, subject, html });
}

export async function sendDigestNow() {
  const settings = getSettings();
  const d = settings.digest;
  if (!d?.toEmail || !d.smtpHost || !d.smtpUser || !d.smtpPass) {
    throw new Error("Digest isn't fully configured — fill in all email fields under Settings.");
  }

  const tasks = getTaskLikeMessages({ status: "open", limit: 500 });

  // A real send is one of only two triggers that ever regenerate the
  // narrative (the other being a manual refresh on the standalone page)
  // — never on an independent schedule. Failures here are swallowed,
  // not thrown: a broken narrative generation should never block the
  // actual digest email from going out with its always-reliable plain
  // task list.
  let narrativeHtml = "";
  if (settings.aiConfig?.narrativeEnabled) {
    try {
      const { generateNarrative } = await import("./aiTaskDetector.js");
      const { text } = await generateNarrative();
      narrativeHtml = `<div style="margin-bottom:24px; padding:16px; background:#f7f5f0; border-radius:8px;">${text
        .split("\n")
        .map((line) => (line.trim() ? `<p style="margin:0 0 8px;">${line.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")}</p>` : ""))
        .join("")}</div>`;
    } catch (err) {
      console.error("Narrative generation failed, sending digest without it:", err.message);
    }
  }

  await sendPlainEmail({
    to: d.toEmail, // supports a comma-separated list of recipients — nodemailer parses this natively
    subject: `WhatsApp Viewer — ${tasks.length} open task${tasks.length === 1 ? "" : "s"}`,
    html: narrativeHtml + buildDigestHtml(tasks),
  });

  markDigestSent(); // manual/test send — updates "last sent" for display only, doesn't touch any scheduled slot's own dedup tracking
  return { sent: true, taskCount: tasks.length };
}

function isoWeekKey(d) {
  const oneJan = new Date(d.getFullYear(), 0, 1);
  const week = Math.ceil(((d - oneJan) / 86400000 + oneJan.getDay() + 1) / 7);
  return `${d.getFullYear()}-W${week}`;
}

// Checks every 5 minutes whether it's time to send. Supports MULTIPLE
// send times per day (settings.digest.hours is an array, e.g. [9, 18] for
// a morning and evening digest) — each hour is tracked independently via
// its own occurrence key, so sending the 9am slot never blocks the 6pm
// one on the same day. All times are IST wall-clock hours, matching the
// AI scheduler's own fix for the same underlying issue: a server's own
// system timezone is not guaranteed to be IST, so raw Date.getHours()/
// getDay() would silently fire at the wrong real-world time depending on
// where the server happens to be hosted. Also checks immediately on
// startup, so a restart landing during a target hour doesn't miss that
// slot waiting for the first tick. Errors (bad SMTP creds, etc.) are
// logged, never crash the app.
export function scheduleDigestChecks() {
  const check = async () => {
    try {
      const settings = getSettings();
      const d = settings.digest;
      if (!d?.enabled) return;

      const now = new Date();
      const { hour, dayOfWeek } = getIstTimeParts(now);
      const configuredHours = Array.isArray(d.hours) && d.hours.length ? d.hours.map(Number) : [9];
      if (!configuredHours.includes(hour)) return;

      if (d.frequency === "weekly" && dayOfWeek !== 1) return; // Monday only, for weekly

      const istDateStr = toIsoDate(now);
      const occurrenceKey = d.frequency === "weekly" ? `${isoWeekKey(now)}-${hour}` : `${istDateStr}-${hour}`;
      if (d.lastSentKeys?.[hour] === occurrenceKey) return; // this specific slot already sent for this occurrence

      await sendDigestNow();
      markDigestSent(occurrenceKey, hour); // sendDigestNow() already called markDigestSent() once for the display timestamp — this second call records the actual slot-specific dedup key
      console.log(`📧 Digest email sent automatically (${hour}:00 IST slot).`);
    } catch (err) {
      console.error("Digest send failed:", err.message);
    }
  };

  check(); // covers the "server restarted right during a target hour" case
  setInterval(check, 5 * 60 * 1000); // 5 min — fine enough to reliably catch each configured hour without excess overhead
}
