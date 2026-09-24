// AI Task Detection — a second, independent layer on top of the free
// rule-based scoring engine (taskDetector.js), never a replacement for
// it. If anything here fails, is disabled, or hits its budget cap, the
// free system keeps working exactly as it always has — nothing in this
// file is ever a dependency of anything else in the app.
//
// Design recap (finalized before any of this was built):
//  - Each run looks at NEW messages in a chat since that chat's last AI
//    check, PLUS older messages purely for context (the "lookback"),
//    PLUS a compact list of that chat's currently-open tasks (from
//    either system) — the open-task list is what lets AI recognize a
//    follow-up ("any update?") and avoid creating duplicates of things
//    the free system (or an earlier AI run) already caught.
//  - AI never silently closes a task — "looks done" always asks first.
//  - Ambiguous cases land in Possible, same conservative principle as
//    the free system.
//  - Two independent toggles: detectNew (create genuinely new tasks)
//    and enrichExisting (add clean-language understanding onto tasks
//    that already exist). Both can be on, either alone, or neither.

import { toIsoDate } from "./taskDetector.js";
import { getAiConfigWithKey, recordAiSpend, recordAiRunStatus, markChatCheckedByAi, saveNarrative } from "./settings.js";
import { sendPlainEmail, isEmailConfigured } from "./digest.js";

// Wraps recordAiSpend with the actual email-sending, since settings.js
// can't do this itself (digest.js already imports FROM settings.js, so
// the reverse would be circular). Used at every call site that spends
// real money, not just the main scheduled/manual runs — a guidance
// preview test genuinely spends too and should count the same way
// toward the same threshold. Email failures are swallowed (logged, not
// thrown) so a bad SMTP config never breaks an actual AI run over
// something that's fundamentally a courtesy notification.
async function recordAiSpendAndNotify(cost) {
  const result = recordAiSpend(cost);
  if (!isEmailConfigured()) return result; // no email configured at all — the in-app banner still works regardless, this just skips the email specifically

  try {
    if (result.justCrossedWarning) {
      await sendPlainEmail({
        subject: `Workorio Signal — AI budget at ${result.budgetWarningThresholdPercent}%`,
        html: `<p>Your AI Task Detection spend has reached <b>$${result.spentThisMonthUsd.toFixed(2)}</b> of your <b>$${result.monthlyBudgetUsd.toFixed(2)}</b> monthly budget (${result.budgetWarningThresholdPercent}%+).</p><p>Detection will automatically pause once the full budget is reached. Raise the budget in Settings if you'd like it to keep running past this point.</p>`,
      });
    }
    if (result.justPaused) {
      await sendPlainEmail({
        subject: `Workorio Signal — AI Task Detection paused (budget reached)`,
        html: `<p><b>AI Task Detection has paused itself</b> — the monthly budget of $${result.monthlyBudgetUsd.toFixed(2)} has been reached (spent $${result.spentThisMonthUsd.toFixed(2)}).</p><p>The free rule-based system keeps working as normal. Raise the budget in Settings, or it resumes automatically next month.</p>`,
      });
    }
  } catch (err) {
    console.error("AI budget notification email failed:", err.message);
  }
  return result;
}
import { getStaff } from "./staff.js";
import { getClients } from "./clients.js";
import { logAiRun } from "./aiLogs.js";
import {
  getDistinctChatsSince,
  getRawMessagesInRange,
  getRecentMessagesAcrossAllChats,
  getOpenTasksForChat,
  getTaskLikeMessages,
  createAiTask,
  enrichTaskWithAi,
  markTaskFollowedUp,
  markTaskLooksDone,
} from "./db.js";

// Per-million-token USD rates, input/output — covers the models a user
// might reasonably pick in Settings. Update here if OpenAI changes
// pricing; nothing else in this file needs to change.
const MODEL_RATES = {
  "gpt-5-nano": { input: 0.05, output: 0.40 },
  "gpt-5.4-nano": { input: 0.20, output: 1.25 },
  "gpt-4o-mini": { input: 0.15, output: 0.60 },
  "gpt-5.6-luna": { input: 0.20, output: 1.20 },
};

function estimateCostUsd(model, promptTokens, completionTokens) {
  const rates = MODEL_RATES[model] || MODEL_RATES["gpt-5-nano"];
  return (promptTokens / 1_000_000) * rates.input + (completionTokens / 1_000_000) * rates.output;
}

// ---------------------------------------------------------------------
// Prompt construction
// ---------------------------------------------------------------------

const SYSTEM_PROMPT = `You help a small India-based business (Triserv 360) identify real, actionable tasks from WhatsApp group chat messages. Messages are often in English, Hindi, or Hinglish (a Hindi-English mix) — read them the way a fluent bilingual Indian colleague would.

You'll receive three sections:
- OPEN_TASKS: tasks already tracked for this chat (from an earlier automatic scan or a previous AI pass). Check every NEW message against this list before deciding anything.
- CONTEXT_MESSAGES: earlier messages in the same conversation, for background only — do not produce a decision for these, they're just there so you understand what NEW_MESSAGES are actually about.
- NEW_MESSAGES: the messages you need to classify. Every one needs exactly one decision.

For each message in NEW_MESSAGES, choose exactly one decision:
- "ignore" — not a task. Ordinary conversation, small talk, an FYI with nothing to act on.
- "new_task" — a genuinely new, distinct task. Nothing in OPEN_TASKS already covers this.
- "enrich" — this message describes the SAME underlying task as something already in OPEN_TASKS (e.g. it's a reply, confirmation, or restatement of an existing ask) — reference that task's id.
- "followup" — someone is chasing or asking about a task already in OPEN_TASKS (e.g. "any update?", "waiting on this", "please expedite") — not new information, not a new task. Reference the task's id.
- "looks_done" — this message suggests a task in OPEN_TASKS may now be complete (e.g. "sent it", "done boss", "delivered"). You are never certain from a single message, so this only ever suggests it for human confirmation — never assume. Reference the task's id.
- "possible" — you genuinely can't tell whether this is a task or not, even after considering the context. Don't guess either way.

NEW_MESSAGES can also be follow-ups or confirmations of EACH OTHER, not only of tasks already in OPEN_TASKS — this matters specifically because every message in a batch is being decided together, in one pass. A message you decide "new_task" doesn't have a real task id yet (it's only created after your response comes back), so nothing later in this same batch can reference it the normal way. When two or more NEW_MESSAGES clearly form one conversational exchange about a single task — e.g. a request, immediately followed shortly after by someone's reply confirming, accepting, or restating that exact same request — do not create a separate task for each one. Instead: pick whichever single message best represents the complete task (usually the original request), decide "new_task" for that message only, folding in any extra detail mentioned in the other message(s) of that exchange (a due date first mentioned in the reply, for instance, still belongs in this one summary/due_date), and decide "ignore" for the rest of that exchange, since they don't need their own separate entry once the real one already captures them.

When the decision is "new_task" or "enrich", also include:
- "summary": a short, clean, plain-language rewrite of what actually needs to be done — not a translation of the raw text, a genuine rewrite a busy manager could read in two seconds. Example: raw "haan bhai kal tak bhej dunga usko" → summary "Send the requested document to the client by tomorrow."
- "requested_by": the name of whoever is actually asking for this — look at the surrounding conversation, since it may not be whoever sent this specific message.
- "assigned_to": the name of whoever is responsible for doing it.
- "due_date": your best-guess date in YYYY-MM-DD format if one is stated or clearly implied, otherwise null. Use the message's own timestamp as "today" when resolving relative phrases like "tomorrow" or "by Friday".
- "due_date_text": a short human-readable version of the due date as the message phrased it (e.g. "tomorrow", "by Friday"), or null.

Whether something is a task and who it's for are two separate questions — never let uncertainty about the second one leak into the first. A message can clearly describe an action to take even when the person it's aimed at can't be confidently identified (e.g. it mentions a raw phone number or ID with no name attached, because WhatsApp's own mention data didn't resolve to one — a STAFF_DIRECTORY section may be included below specifically to help with this, but even without a match, an unclear "who" is not a reason to doubt the "what"). If the action itself is clear, classify it as "new_task" or "enrich" as normal, and set "assigned_to" to whatever's actually knowable (a resolved name if one's available, otherwise the raw mention text, or null if truly nothing is known) — don't downgrade a clear task to "possible" just because the assignee is uncertain.

Be conservative. When genuinely unsure, use "possible" rather than guessing "new_task" or "ignore" — a missed task is recoverable (a human can still see it in the raw chat), but a wrongly-invented task creates real clutter and wastes someone's time reviewing it.

Respond with ONLY valid JSON in this exact shape, nothing else:
{"results": [{"message_id": <id>, "decision": "<one of the six above>", "task_id_ref": <id or null>, "summary": <string or null>, "requested_by": <string or null>, "assigned_to": <string or null>, "due_date": <"YYYY-MM-DD" or null>, "due_date_text": <string or null>}]}`;

// A raw, unresolved WhatsApp mention looks like "@919876543210" (a plain
// phone number) or "@170905422553300" (WhatsApp's internal "LID" —
// see accounts.js for the full explanation) — either way, it's an "@"
// followed by a long run of digits with no name attached, meaning the
// free system's own name-substitution failed for that mention. Detecting
// this is what lets the staff directory be attached only when it's
// actually likely to help, instead of on every single call regardless
// of need.
const UNRESOLVED_MENTION_PATTERN = /@\d{8,}/;

export function hasUnresolvedMention(messages) {
  return messages.some((m) => UNRESOLVED_MENTION_PATTERN.test(m.message_text || ""));
}

export function buildPrompt(contextMessages, newMessages, openTasks, extraGuidance, staffDirectory, clientDirectory) {
  const fmtMsg = (m) => ({ id: m.id, from: m.sender, time: m.created_at, text: m.message_text });
  const userPayload = {
    OPEN_TASKS: openTasks.map((t) => ({ id: t.id, text: t.text, assignee: t.assignee, open_since: t.created_at })),
    CONTEXT_MESSAGES: contextMessages.map(fmtMsg),
    NEW_MESSAGES: newMessages.map(fmtMsg),
  };
  // Only ever attached when a message actually looks like it contains an
  // unresolved mention (see hasUnresolvedMention above) — not on every
  // call — specifically to keep this from being a flat cost tax on every
  // single run regardless of whether it's actually useful this time.
  const hasStaff = staffDirectory && staffDirectory.length;
  const hasClients = clientDirectory && clientDirectory.length;
  if (hasStaff) {
    userPayload.STAFF_DIRECTORY = staffDirectory.map((s) => ({ name: s.name, phone: s.phone, role: s.role }));
  }
  if (hasClients) {
    userPayload.CLIENT_DIRECTORY = clientDirectory.map((c) => ({ name: c.name, phone: c.phone, company: c.company }));
  }
  // Additive only, never a replacement for the rules above — this is the
  // one part of the prompt an admin can edit from Settings without a
  // software rebuild. Empty/blank guidance means this block is skipped
  // entirely, leaving the prompt byte-for-byte identical to having no
  // guidance configured at all.
  const trimmedGuidance = String(extraGuidance || "").trim();
  let systemPrompt = trimmedGuidance
    ? `${SYSTEM_PROMPT}\n\n---\nAdditional guidance from the admin, based on real feedback (the rules above still apply — this only adds to them, it never overrides the JSON output format or the six decision types):\n${trimmedGuidance}`
    : SYSTEM_PROMPT;
  if (hasStaff || hasClients) {
    const sections = [];
    if (hasStaff) sections.push('a STAFF_DIRECTORY (people who do the work — use for "assigned_to")');
    if (hasClients) sections.push('a CLIENT_DIRECTORY (people who ask for things — use for "requested_by")');
    systemPrompt += `\n\n---\nSome messages contain an unresolved WhatsApp mention — a raw phone number or internal ID with no name attached, because the free system couldn't match it automatically. The data below includes ${sections.join(" and ")} specifically for this: each entry has a "name" field and a "phone" field (and, for clients, a "company" field). If a mentioned number matches (or very plausibly corresponds to) an entry's "phone" field, use that entry's "name" field value — the actual person's name, e.g. "Areesha Kulsoom", never the phone number itself, even though the phone number is what you matched on. If nothing plausibly matches in either directory, leave your answer as you normally would — don't force a match.`;
  }
  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: JSON.stringify(userPayload) },
  ];
}

// ---------------------------------------------------------------------
// The actual OpenAI call — isolated here so everything else in this
// file can be tested by injecting a fake response instead of a real
// network call.
// ---------------------------------------------------------------------

export async function callOpenAI(messages, apiKey, model) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      response_format: { type: "json_object" },
      // No explicit temperature here on purpose. gpt-5-nano rejects any
      // value other than its own default (1) outright — confirmed via a
      // real API error during live testing — and other models vary in
      // what they'll accept. Omitting it entirely means every model just
      // uses its own sensible default, which is more robust than trying
      // to guess a per-model allow-list here.
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`OpenAI API error ${res.status}: ${errBody.slice(0, 300)}`);
  }

  const data = await res.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("OpenAI response had no content.");

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("OpenAI response wasn't valid JSON.");
  }

  return {
    results: Array.isArray(parsed.results) ? parsed.results : [],
    promptTokens: data.usage?.prompt_tokens || 0,
    completionTokens: data.usage?.completion_tokens || 0,
  };
}

// A genuine "does this key actually work" check — deliberately NOT a real
// chat completion. OpenAI's /v1/models endpoint only validates the key
// itself (no tokens, no real generation, effectively free) — the
// cheapest, fastest way to confirm a key is valid without spending on a
// full completion just to prove connectivity. Logged to AI Logs at $0
// for visibility, per "every AI-related call should be traceable here,"
// even though there's genuinely no token cost to this specific one.
export async function testApiKey(apiKey) {
  const res = await fetch("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  logAiRun({
    slotId: "key_test",
    chatName: "(API key connectivity test)",
    accountLabel: "—",
    model: "—",
    promptTokens: 0,
    completionTokens: 0,
    cost: 0,
    decisions: [{ messageText: res.ok ? "Key is valid" : `Key check failed (HTTP ${res.status})`, decision: res.ok ? "ok" : "failed", taskIdRef: null }],
  });
  if (res.ok) return { ok: true };
  const errBody = await res.text().catch(() => "");
  return { ok: false, status: res.status, message: errBody.slice(0, 300) || res.statusText };
}

// Free-text generation — deliberately separate from callOpenAI() above,
// which expects and parses the fixed classification JSON schema. This
// one just returns whatever prose the model writes, for the narrative
// summary feature specifically.
async function callOpenAIForText(systemPrompt, userContent, apiKey, model) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    }),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`OpenAI API error ${res.status}: ${errBody.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || "";
  return { text, promptTokens: data.usage?.prompt_tokens || 0, completionTokens: data.usage?.completion_tokens || 0 };
}

const NARRATIVE_SYSTEM_PROMPT = `You help a small India-based business owner get a fast situational read on their open work, written from a list of already-identified tasks (not raw chat — someone else already extracted these).

Write a short, grouped narrative summary — plain prose organized under a few bold section headings that fit what's actually there (e.g. "Urgent / client escalations", "Waiting on client", "Internal", whatever genuinely groups the real tasks — don't force categories that don't apply). Under each heading, a few sentences per relevant task or cluster of related tasks, written the way a sharp assistant would brief their boss — direct, specific, names and details included, no fluff, no restating the raw task text verbatim.

Keep it tight — this needs to be readable in under a minute. If there's truly nothing urgent, say so plainly rather than manufacturing urgency. Output plain text with markdown-style **bold** headings only, nothing fancier.`;

const NARRATIVE_WITH_MESSAGES_ADDENDUM = `\n\nSome recent raw WhatsApp messages from the chats these tasks came from are also included below, for extra context only — a task getting visibly urgent in the conversation, a client's tone, something relevant that hasn't become its own task yet. Weave this in where it genuinely adds something; don't just restate raw messages verbatim, and don't force something in if the messages don't add anything the task list didn't already say.`;

// Generated at up to three triggers — a real digest send, a manual
// refresh from the standalone page, or (if explicitly enabled) its own
// independent schedule — never anything else. Both the email and the
// standalone page read the same saved cache (settings.js's
// saveNarrative), so whichever trigger fires most recently is what both
// show; there's no separate "narrative for email" vs "narrative for the
// page."
export async function generateNarrative() {
  const aiConfig = getAiConfigWithKey();
  if (!aiConfig.apiKey) throw new Error("No OpenAI API key configured.");

  const openTasks = getTaskLikeMessages({ status: "open", limit: 300 });
  if (!openTasks.length) {
    const text = "No open tasks right now.";
    saveNarrative(text);
    return { text, cost: 0 }; // nothing to summarize — no API call spent
  }

  const taskLines = openTasks
    .map((t) => {
      const title = t.ai_summary || t.message_text;
      const due = t.due_date_iso || t.possible_due_date || "no due date";
      const assignee = t.assignee_name || "unassigned";
      return `- "${title}" — assigned to ${assignee}, due ${due}, from ${t.chat_name}`;
    })
    .join("\n");

  // Off by default — task-list-only remains the baseline. When enabled,
  // deliberately bounded on two axes, not "read everything": only chats
  // that already have at least one open task (never every group
  // regardless of relevance), and only a configurable recent window, not
  // full history. Both axes are real cost levers, so both stay
  // user-configurable rather than fixed.
  let messageContext = "";
  let systemPrompt = NARRATIVE_SYSTEM_PROMPT;
  if (aiConfig.narrativeReadMessages) {
    const scopeHours = aiConfig.narrativeMessageScopeHours || 48;
    const sinceIso = new Date(Date.now() - scopeHours * 3600 * 1000).toISOString();
    const relevantChatJids = [...new Set(openTasks.map((t) => t.chat_jid))];
    const messageLines = [];
    for (const jid of relevantChatJids) {
      const recent = getRawMessagesInRange(jid, sinceIso, new Date().toISOString());
      for (const m of recent.slice(-20)) {
        // cap per chat so one very active group can't dominate the whole context
        messageLines.push(`[${m.chat_name}] ${m.sender}: ${m.message_text}`);
      }
    }
    if (messageLines.length) {
      messageContext = `\n\nRECENT MESSAGES (last ${scopeHours}h, from chats with open tasks only):\n${messageLines.join("\n")}`;
      systemPrompt += NARRATIVE_WITH_MESSAGES_ADDENDUM;
    }
  }

  const { text, promptTokens, completionTokens } = await callOpenAIForText(systemPrompt, taskLines + messageContext, aiConfig.apiKey, aiConfig.model);
  const cost = estimateCostUsd(aiConfig.model, promptTokens, completionTokens);
  await recordAiSpendAndNotify(cost);

  logAiRun({
    slotId: "narrative",
    chatName: `(narrative summary — ${openTasks.length} open tasks${messageContext ? ", with message context" : ""})`,
    accountLabel: "—",
    model: aiConfig.model,
    promptTokens,
    completionTokens,
    cost,
    decisions: [{ messageText: text.slice(0, 200), decision: "narrative_generated", taskIdRef: null }],
  });

  saveNarrative(text);
  return { text, cost };
}

// ---------------------------------------------------------------------
// Applying a decision — this is the part fully testable without any
// real network call, by handing it a fake `results` array directly.
// ---------------------------------------------------------------------

export function applyDecisions(results, newMessagesById, chatMeta, aiConfig) {
  const counts = { tasksCreated: 0, tasksEnriched: 0, followupsMatched: 0, looksDoneFlagged: 0, ignored: 0, possible: 0 };

  for (const r of results) {
    const msg = newMessagesById.get(Number(r.message_id));
    if (!msg) continue; // AI referenced a message_id we didn't send it — ignore rather than guess

    switch (r.decision) {
      case "ignore":
        counts.ignored++;
        break;

      case "new_task":
        if (aiConfig.detectNew) {
          createAiTask(msg.id, {
            ai_summary: r.summary,
            requested_by_name: r.requested_by,
            assignee_name: r.assigned_to,
            due_date_text: r.due_date_text,
            due_date_iso: r.due_date,
          });
          counts.tasksCreated++;
        }
        break;

      case "enrich":
        if (aiConfig.enrichExisting && r.task_id_ref != null) {
          try {
            enrichTaskWithAi(r.task_id_ref, {
              summary: r.summary,
              requestedByName: r.requested_by,
              dueDateText: r.due_date_text,
              dueDateIso: r.due_date,
            });
            counts.tasksEnriched++;
          } catch {
            /* referenced task may have been closed/deleted since the prompt was built — skip rather than crash the whole run */
          }
        }
        break;

      case "followup":
        if (r.task_id_ref != null) {
          try {
            markTaskFollowedUp(r.task_id_ref);
            counts.followupsMatched++;
          } catch {
            /* same as above */
          }
        }
        break;

      case "looks_done":
        if (r.task_id_ref != null) {
          try {
            markTaskLooksDone(r.task_id_ref, `AI noticed: "${msg.message_text}"`);
            counts.looksDoneFlagged++;
          } catch {
            /* same as above */
          }
        }
        break;

      case "possible":
      default:
        counts.possible++;
        break;
    }
  }

  return counts;
}

// ---------------------------------------------------------------------
// One chat's worth of work for a single run.
// ---------------------------------------------------------------------
// Guidance preview — a pure dry run. Never calls applyDecisions(), never
// touches any real task, never marks a chat as checked. The only real
// side effect is recorded API spend, since these are genuine OpenAI
// calls like any other and should count honestly against the budget.
// Runs the SAME test messages twice — once with the currently-saved
// guidance (baseline) and once with whatever's newly typed in Settings
// (draft) — so the admin sees exactly what changed, not just one
// isolated result they'd have to remember and compare mentally.
// ---------------------------------------------------------------------

export async function previewGuidance({ draftGuidance, customTestMessages }) {
  const aiConfig = getAiConfigWithKey();
  if (!aiConfig.apiKey) throw new Error("No OpenAI API key configured — add one first.");
  if (aiConfig.paused) throw new Error(aiConfig.pausedReason || "Paused (budget cap reached) — can't run a preview right now.");

  let testMessages;
  if (customTestMessages && customTestMessages.trim()) {
    testMessages = customTestMessages
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 10)
      .map((text, i) => ({ id: `preview_${i}`, sender: "Test sender", created_at: new Date().toISOString(), message_text: text }));
  } else {
    testMessages = getRecentMessagesAcrossAllChats(8);
  }
  if (!testMessages.length) {
    throw new Error("No messages to test against — type some custom test messages, or wait until there's real chat activity.");
  }

  // Deliberately simplified vs. a real run: no OPEN_TASKS/CONTEXT_MESSAGES
  // fidelity here, since the point of this preview is narrowly "does my
  // new guidance change how THESE messages get judged" — not a fully
  // faithful simulation of production behavior.
  const baselinePrompt = buildPrompt([], testMessages, [], aiConfig.promptGuidance);
  const draftPrompt = buildPrompt([], testMessages, [], draftGuidance);

  const [baselineResult, draftResult] = await Promise.all([
    callOpenAI(baselinePrompt, aiConfig.apiKey, aiConfig.model),
    callOpenAI(draftPrompt, aiConfig.apiKey, aiConfig.model),
  ]);

  const totalCost =
    estimateCostUsd(aiConfig.model, baselineResult.promptTokens, baselineResult.completionTokens) +
    estimateCostUsd(aiConfig.model, draftResult.promptTokens, draftResult.completionTokens);
  await recordAiSpendAndNotify(totalCost);

  const byId = (results) => new Map(results.map((r) => [String(r.message_id), r]));
  const baselineById = byId(baselineResult.results);
  const draftById = byId(draftResult.results);

  const comparison = testMessages.map((m) => ({
    message_text: m.message_text,
    baseline_decision: baselineById.get(String(m.id))?.decision || "(no result)",
    draft_decision: draftById.get(String(m.id))?.decision || "(no result)",
    changed: (baselineById.get(String(m.id))?.decision || null) !== (draftById.get(String(m.id))?.decision || null),
  }));

  // Real calls, real spend — this was previously counting toward the
  // monthly budget without ever showing up as a traceable entry here,
  // the one place meant to account for every AI call the app makes.
  logAiRun({
    slotId: "guidance_preview",
    chatName: "(guidance preview — baseline)",
    accountLabel: "—",
    model: aiConfig.model,
    promptTokens: baselineResult.promptTokens,
    completionTokens: baselineResult.completionTokens,
    cost: estimateCostUsd(aiConfig.model, baselineResult.promptTokens, baselineResult.completionTokens),
    decisions: comparison.map((c) => ({ messageText: c.message_text, decision: c.baseline_decision, taskIdRef: null })),
  });
  logAiRun({
    slotId: "guidance_preview",
    chatName: "(guidance preview — draft)",
    accountLabel: "—",
    model: aiConfig.model,
    promptTokens: draftResult.promptTokens,
    completionTokens: draftResult.completionTokens,
    cost: estimateCostUsd(aiConfig.model, draftResult.promptTokens, draftResult.completionTokens),
    decisions: comparison.map((c) => ({ messageText: c.message_text, decision: c.draft_decision, taskIdRef: null })),
  });

  return { comparison, cost: totalCost };
}

async function processChat(chatMeta, lookbackHours, aiConfig, sinceIso, slotId) {
  const now = new Date();
  const lookbackStart = new Date(now.getTime() - lookbackHours * 3600 * 1000).toISOString();

  const newMessages = getRawMessagesInRange(chatMeta.chat_jid, sinceIso, now.toISOString());
  if (!newMessages.length) return null; // nothing new for this chat — skip it entirely, no API call spent

  const contextMessages = getRawMessagesInRange(chatMeta.chat_jid, lookbackStart, sinceIso);
  const openTasks = getOpenTasksForChat(chatMeta.chat_jid);

  // Only fetched and attached when actually likely to help — see
  // hasUnresolvedMention()'s comment above for why, and the cost
  // reasoning behind not sending this on every single call.
  const unresolvedMentionPresent = hasUnresolvedMention(newMessages);
  const staffDirectory = unresolvedMentionPresent ? getStaff() : null;
  const clientDirectory = unresolvedMentionPresent ? getClients() : null;

  const prompt = buildPrompt(contextMessages, newMessages, openTasks, aiConfig.promptGuidance, staffDirectory, clientDirectory);
  const { results, promptTokens, completionTokens } = await callOpenAI(prompt, aiConfig.apiKey, aiConfig.model);

  const cost = estimateCostUsd(aiConfig.model, promptTokens, completionTokens);
  await recordAiSpendAndNotify(cost);

  const newMessagesById = new Map(newMessages.map((m) => [m.id, m]));
  const counts = applyDecisions(results, newMessagesById, chatMeta, aiConfig);

  // Detailed log for the AI Logs page — separate from the lightweight
  // aggregate "Last run status" in Settings, specifically so a real
  // decision can be traced back to the exact run that produced it, and
  // so token/cost figures here can be cross-checked against OpenAI's own
  // Usage portal (see aiLogs.js — 45-day retention, purged automatically).
  logAiRun({
    slotId,
    chatName: chatMeta.chat_name,
    accountLabel: chatMeta.account_label,
    model: aiConfig.model,
    promptTokens,
    completionTokens,
    cost,
    decisions: results.map((r) => {
      const msg = newMessagesById.get(Number(r.message_id));
      return { messageText: msg?.message_text || "", decision: r.decision, taskIdRef: r.task_id_ref };
    }),
  });

  markChatCheckedByAi(chatMeta.chat_jid, now.toISOString());

  return { ...counts, cost };
}

// ---------------------------------------------------------------------
// Top-level entry point — used by both the scheduler and "Run AI Check
// Now". Iterates every chat with recent activity, skips chats with
// nothing new (no wasted calls), aggregates results.
// ---------------------------------------------------------------------

export async function runAiCheck({ slotId, lookbackHours }) {
  const aiConfig = getAiConfigWithKey();

  if (!aiConfig.enabled) return { skipped: "AI Task Detection is turned off." };
  if (!aiConfig.apiKey) return { skipped: "No OpenAI API key configured." };
  if (aiConfig.paused) return { skipped: aiConfig.pausedReason || "Paused (budget cap reached)." };
  if (!aiConfig.detectNew && !aiConfig.enrichExisting) return { skipped: "Both Detect and Enrich are off — nothing for this run to do." };

  // Look back far enough to find chats worth checking, then each chat's
  // own last-checked timestamp (or this same window, if it's never been
  // checked before) decides what's actually "new" for it.
  const scanSinceIso = new Date(Date.now() - lookbackHours * 3600 * 1000).toISOString();
  const chats = getDistinctChatsSince(scanSinceIso);

  const totals = { tasksCreated: 0, tasksEnriched: 0, followupsMatched: 0, looksDoneFlagged: 0, ignored: 0, possible: 0, cost: 0, chatsProcessed: 0, chatsSkipped: 0 };
  const errors = [];

  for (const chatMeta of chats) {
    const sinceIso = aiConfig.lastCheckedPerChat[chatMeta.chat_jid] || scanSinceIso;
    try {
      const result = await processChat(chatMeta, lookbackHours, aiConfig, sinceIso, slotId);
      if (!result) {
        totals.chatsSkipped++;
        continue;
      }
      totals.chatsProcessed++;
      totals.tasksCreated += result.tasksCreated;
      totals.tasksEnriched += result.tasksEnriched;
      totals.followupsMatched += result.followupsMatched;
      totals.looksDoneFlagged += result.looksDoneFlagged;
      totals.ignored += result.ignored;
      totals.possible += result.possible;
      totals.cost += result.cost;

      // Stop early if this run's own spending has pushed us over budget
      // mid-run — don't keep burning calls once the cap is hit.
      const refreshed = getAiConfigWithKey();
      if (refreshed.paused) break;
    } catch (err) {
      errors.push(`${chatMeta.chat_name}: ${err.message}`);
    }
  }

  const status = errors.length && totals.chatsProcessed === 0 ? "error" : errors.length ? "partial" : "ok";
  recordAiRunStatus(slotId, status, { ...totals, errors: errors.slice(0, 5) });

  // A heartbeat entry — logged once per RUN, not once per chat — for the
  // common case where a run genuinely found nothing to do anywhere. This
  // is what actually distinguishes "the scheduler is alive and quietly
  // finding nothing" from "the scheduler silently stopped running" on
  // the AI Logs page; without it, a quiet run leaves no trace at all.
  // Deliberately scoped to once per run rather than once per skipped
  // chat, since logging a "nothing here" entry for every one of ~100
  // groups on every scheduled slot would flood the page with noise
  // that buries the entries that actually matter.
  if (totals.chatsProcessed === 0 && !errors.length) {
    logAiRun({
      slotId,
      chatName: chats.length ? `(all ${chats.length} active chats)` : "(no active chats)",
      accountLabel: "—",
      model: aiConfig.model,
      promptTokens: 0,
      completionTokens: 0,
      cost: 0,
      decisions: [],
    });
  }

  return { ...totals, errors, status };
}

// ---------------------------------------------------------------------
// Scheduler — every part of the schedule is read fresh from settings on
// every tick, so editing it in the UI takes effect on the very next
// check, no restart needed. Ticks every minute (fine enough to hit
// specific-minute passes like 9:45 or 7:30, and hourly-on-the-hour
// slots) and uses an occurrence key per slot to avoid firing twice for
// the same moment — same dedup principle as digest.js's scheduler.
// ---------------------------------------------------------------------

// Every schedule time in Settings (office hours, extra pass times) is a
// plain-language IST wall-clock time — "10:00" means 10am in India,
// regardless of what timezone the actual server machine happens to be
// running in (which, on shared/cloud hosting, is genuinely not
// guaranteed to be IST). Same root-cause bug, same fix, as the one
// already applied to analytics day-bucketing and due-date parsing
// elsewhere in this codebase — raw Date.getHours()/getDay() reflect the
// SERVER's own timezone, not IST, unless explicitly converted.
export function getIstTimeParts(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  // hour12:false can format midnight as "24" rather than "00" depending
  // on the ICU version — normalize defensively either way.
  const hour = Number(map.hour) % 24;
  return { hour, minute: Number(map.minute), dayOfWeek: dayMap[map.weekday] };
}

function isOfficeDay(dayOfWeek, officeDays) {
  return officeDays.includes(dayOfWeek);
}

function alreadyRan(lastRuns, slotId, occurrenceKey) {
  return lastRuns[slotId]?.occurrenceKey === occurrenceKey;
}

// Pure decision function — given a moment in time and the current
// config, returns exactly which slots (if any) should fire right now.
// Deliberately separated from the setInterval/execution plumbing below
// so it can be tested directly with specific injected times, rather
// than needing to fake the real system clock.
export function getSlotsDueNow(now, aiConfig) {
  const { hour, minute, dayOfWeek } = getIstTimeParts(now);
  const onOfficeDay = isOfficeDay(dayOfWeek, aiConfig.officeDays);
  const istDateStr = toIsoDate(now); // IST calendar date — same fix as the hour/minute above, so an occurrence key never straddles the wrong day near midnight IST
  const due = [];

  if (onOfficeDay) {
    for (const pass of aiConfig.extraPasses) {
      if (!pass.enabled) continue;
      // "At or past" rather than an exact minute match — a restart or
      // brief hiccup right at the scheduled minute used to mean that
      // pass was silently skipped for the entire rest of the day, with
      // no retry. This self-limits correctly: the SAME per-day
      // occurrenceKey below still only lets it fire once, so catching
      // up doesn't mean firing repeatedly — just not missing the day
      // entirely because one specific minute's tick didn't happen.
      const passMinutesToday = Number(pass.hour) * 60 + Number(pass.minute);
      const nowMinutesToday = hour * 60 + minute;
      if (nowMinutesToday >= passMinutesToday) {
        const occurrenceKey = `${istDateStr}-${pass.id}`;
        if (!alreadyRan(aiConfig.lastRuns, pass.id, occurrenceKey)) {
          due.push({ slotId: pass.id, lookbackHours: pass.lookbackHours, occurrenceKey });
        }
      }
    }

    if (hour >= aiConfig.officeHoursStartHour && hour <= aiConfig.officeHoursEndHour) {
      const minutesSinceStart = (hour - aiConfig.officeHoursStartHour) * 60 + minute;
      if (minutesSinceStart >= 0 && minutesSinceStart % aiConfig.daytimeFrequencyMinutes === 0) {
        const occurrenceKey = `${istDateStr}-${hour}:${minute}`;
        if (!alreadyRan(aiConfig.lastRuns, "daytime", occurrenceKey)) {
          due.push({ slotId: "daytime", lookbackHours: aiConfig.daytimeLookbackHours, occurrenceKey });
        }
      }
    }
  } else {
    const minutesSinceMidnight = hour * 60 + minute;
    if (minutesSinceMidnight % aiConfig.offDayFrequencyMinutes === 0) {
      const occurrenceKey = `${istDateStr}-${hour}:${minute}`;
      if (!alreadyRan(aiConfig.lastRuns, "offday", occurrenceKey)) {
        due.push({ slotId: "offday", lookbackHours: aiConfig.offDayLookbackHours, occurrenceKey });
      }
    }
  }

  return due;
}

// Deliberately reuses getSlotsDueNow itself rather than a separate
// parallel calculation — stepping forward minute-by-minute until it
// returns a real match. This means the prediction can never drift out
// of sync with actual scheduled behavior, even as the schedule keeps
// getting edited: whatever getSlotsDueNow would really do at that
// moment is exactly what this reports, because it's the same function.
export function getNextScheduledCheck(aiConfig, fromTime = new Date()) {
  if (!aiConfig.enabled) return null;
  const MAX_MINUTES_AHEAD = 48 * 60; // a sane cap, not an infinite loop, in case of a genuinely broken config
  let candidate = new Date(fromTime.getTime());
  candidate.setSeconds(0, 0);
  candidate = new Date(candidate.getTime() + 60000); // start from the NEXT minute, not the current one
  for (let i = 0; i < MAX_MINUTES_AHEAD; i++) {
    if (getSlotsDueNow(candidate, aiConfig).length > 0) return candidate.toISOString();
    candidate = new Date(candidate.getTime() + 60000);
  }
  return null;
}

export function scheduleAiChecks() {
  const tick = async () => {
    let aiConfig;
    try {
      aiConfig = getAiConfigWithKey();
    } catch {
      return;
    }
    if (!aiConfig.enabled) return;

    for (const slot of getSlotsDueNow(new Date(), aiConfig)) {
      recordAiRunStatus(slot.slotId, "running", { occurrenceKey: slot.occurrenceKey });
      try {
        const result = await runAiCheck({ slotId: slot.slotId, lookbackHours: slot.lookbackHours });
        recordAiRunStatus(slot.slotId, result.status || "ok", { ...result, occurrenceKey: slot.occurrenceKey });
      } catch (err) {
        recordAiRunStatus(slot.slotId, "error", { message: err.message, occurrenceKey: slot.occurrenceKey });
      }
    }
  };

  setInterval(tick, 60 * 1000); // once a minute — fine enough for exact-minute passes without being wasteful
}
