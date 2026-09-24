// Free, rule-based task detection — no AI, no API calls, no cost.
//
// Multi-signal scoring engine: instead of one binary "is this a task"
// decision, several independent detectors each contribute (or subtract)
// points, and the total score decides whether a message is a Confirmed
// Task, a Possible Task (needs human review), or ignored. This is still
// pure pattern-matching, not language understanding — it will miss subtle
// or implied tasks and occasionally over-flag. The Possible Tasks queue
// exists specifically so uncertain messages stay visible for review
// instead of being silently discarded.
import { getSettings } from "./settings.js";

// ---------------------------------------------------------------------
// Phrase lists per detector category
// ---------------------------------------------------------------------

const REQUEST_PHRASES = [
  "please",
  "kindly",
  "can you",
  "could you",
  "would you",
  "pls ",
  // Hinglish
  "zara dekh",
  "zara check",
  "ek kaam karo",
  "ek kaam karna",
  "please karo",
  "please bhej",
  "please kar do",
];

const OBLIGATION_PHRASES = [
  "need to",
  "needs to",
  "have to",
  "must ",
  "make sure",
  "ensure",
  "don't forget",
  "dont forget",
  "remember to",
  "should ",
  // Hinglish
  "karna hai",
  "karna padega",
  "krna h",
  "krna hai",
  "bhejna hai",
  "dena hai",
  "lena hai",
  "batana hai",
  "check karna hai",
  "karke bhejo",
  "kar dena",
];

const FOLLOWUP_PHRASES = [
  "follow up",
  "followup",
  "get back",
  "revert",
  "update me",
  "let me know",
  "confirm",
  "share the",
  "send me",
  "send across",
  "circle back",
  // Hinglish
  "follow up karo",
  "update do",
  "bata dena",
  "confirm karo",
  "revert karo",
  "reply karo",
  "batao",
];

// Pure time/date references — deliberately does NOT include urgency words
// (urgent, asap, jaldi) anymore; those live in URGENCY_PHRASES below with
// their own, much lower, weight. Conflating "by Friday" (a real deadline)
// with "urgent" (an intensity word with no actual date) was scoring them
// identically before, which isn't right. Bare day words (not just "by
// tomorrow" but "tomorrow" alone) are included too, since in a SCORED
// system a weak lone signal like that can't single-handedly cross into
// "confirmed" — it just legitimately adds weight when combined with a
// commitment or request, which is exactly the point of scoring over a
// flat yes/no match.
const DEADLINE_PHRASES = [
  "by eod",
  "by cob",
  "deadline",
  "due by",
  "due on",
  "before ",
  "by tomorrow",
  "by today",
  "by monday",
  "by tuesday",
  "by wednesday",
  "by thursday",
  "by friday",
  "by saturday",
  "by sunday",
  "today",
  "tomorrow",
  "eod",
  "cob",
  // Hinglish
  "kal tak",
  "aaj tak",
  "is hafte",
  "shaam tak",
  "subah tak",
  "kal",
  "aaj",
  "parso",
];

const URGENCY_PHRASES = [
  "urgent",
  "asap",
  "immediately",
  "right away",
  "client waiting",
  "management waiting",
  // Hinglish
  "jaldi",
  "jald",
  "turant",
  "abhi karo",
  "aaj hi",
];

// Self-commitments — "I'll handle it" carries no request/obligation phrase
// at all, so without this category these were a total blind spot before.
const COMMITMENT_PHRASES = [
  "i'll send",
  "i will send",
  "i'll check",
  "i will check",
  "i'll do it",
  "i will do it",
  "i'll handle",
  "i will handle",
  "will do",
  "will send",
  "will check",
  "will handle",
  // Hinglish
  "main bhej dunga",
  "main bhej dungi",
  "bhej dunga",
  "bhej dungi",
  "kar lunga",
  "kar lungi",
  "kar doonga",
  "kar doongi",
  "karunga",
  "karungi",
  "kar dunga",
  "kar dungi",
  "follow up kar lunga",
  "check kar lunga",
];

// Negation/cancellation — suppresses a false task ("please don't send it
// yet" should not become a task on the word "please"). Short, ambiguous
// tokens here (mat, no) are matched with word boundaries, not substring,
// so "mat" doesn't false-fire inside "matlab" — see matchesSafely() below.
const NEGATIVE_PHRASES = [
  "don't",
  "do not",
  "dont ",
  "not required",
  "no need",
  "not needed",
  "already sent",
  "already done",
  "already completed",
  "already shared",
  "cancelled",
  "cancel this",
  "ignore this",
  "no longer needed",
  // Hinglish
  "mat",
  "nahi chahiye",
  "mat bhejo",
  "abhi mat",
  "zarurat nahi",
  "mat karo",
  "rehne do",
];

const ACTION_VERBS = [
  "send",
  "share",
  "call",
  "check",
  "review",
  "approve",
  "finalize",
  "prepare",
  "complete",
  "submit",
  "upload",
  "schedule",
  "book",
  "arrange",
  "confirm",
  "update",
  "fix",
  "resolve",
  "close",
  "pay",
  "collect",
  "verify",
  "draft",
  "sign",
  "print",
  "email",
  "forward",
  // Hinglish (only counted when they OPEN the message, same rule as English —
  // this avoids flagging every message that merely contains a common word
  // like "karo" or "kar" mid-sentence)
  "bhejo",
  "bhej",
  "dekho",
  "dekh",
  "karo",
  "batao",
  "bata",
  "bulao",
  "milo",
];

const DATE_REGEX =
  /\b(today|tomorrow|tonight|eod|cob|monday|tuesday|wednesday|thursday|friday|saturday|sunday|kal|parso|subah|shaam|hafte|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{1,2}\s?(am|pm))\b/i;

const ACK_WORDS = new Set([
  "ok",
  "okay",
  "done",
  "thanks",
  "thank you",
  "noted",
  "yes",
  "no",
  "sure",
  "got it",
  "haan",
  "theek hai",
  "ok sir",
  "ok done",
  "hi",
  "hello",
  "good morning",
  "good night",
  // Hinglish
  "thik hai",
  "theek h",
  "acha",
  "accha",
  "sahi hai",
  "ho gaya",
  "ho gya",
  "kar diya",
  "kar diya hai",
  "ji haan",
  "ji",
]);

// Any phrase in this set that ends up matched contributes a one-time
// "Hinglish pattern" bonus signal, on top of whatever category it belongs to.
const HINGLISH_MARKERS = new Set([
  "zara dekh", "zara check", "ek kaam karo", "ek kaam karna", "please karo", "please bhej", "please kar do",
  "karna hai", "karna padega", "krna h", "krna hai", "bhejna hai", "dena hai", "lena hai", "batana hai",
  "check karna hai", "karke bhejo", "kar dena",
  "follow up karo", "update do", "bata dena", "confirm karo", "revert karo", "reply karo", "batao",
  "kal tak", "aaj tak", "is hafte", "shaam tak", "subah tak",
  "jaldi", "jald", "turant", "abhi karo", "aaj hi",
  "main bhej dunga", "main bhej dungi", "bhej dunga", "bhej dungi", "kar lunga", "kar lungi",
  "kar doonga", "kar doongi", "karunga", "karungi", "kar dunga", "kar dungi",
  "follow up kar lunga", "check kar lunga",
  "mat", "nahi chahiye", "mat bhejo", "abhi mat", "zarurat nahi", "mat karo", "rehne do",
  "bhejo", "bhej", "dekho", "dekh", "karo", "bata", "bulao", "milo",
]);

const WEIGHTS = {
  action: 20,
  request: 15,
  deadline: 20,
  commitment: 15,
  urgency: 5,
  hinglish: 10,
  businessObject: 10,
  person: 20,
  negative: -35,
};

// These are deliberately NOT the spec's originally-suggested 80/50 — those
// were untested guesses, and real testing against actual example messages
// (see the test run in project notes) showed 80/50 would have UNDER-flagged
// compared to the old binary detector: "Please send the invoice by
// tomorrow" — an unambiguous, clear task — only scores 35 under this
// weight set. 30/15 was calibrated so that combinations equivalent to what
// the old system already caught land at Confirmed, while single weak
// signals land in Possible for review instead of being silently dropped.
// Configurable in Settings if real usage suggests otherwise.
const DEFAULT_THRESHOLDS = { confirmed: 30, possible: 15 };

// Best-effort: resolves the simplest, unambiguous relative-date phrases
// ("today"/"aaj", "tomorrow"/"kal" — including when embedded in a longer
// deadline phrase like "kal tak"/"aaj tak", since those legitimately
// contain the same word) into a real calendar date, anchored to when the
// MESSAGE ITSELF arrived — not just the phrase in isolation, since
// "today" on a message from 3 days ago meant that day, not right now.
// Genuinely vaguer phrases with no such anchor word ("by Friday", "this
// week", "eod", "shaam tak") are deliberately left unresolved rather than
// guessed at — they'd need real date-parsing to do properly, which this
// intentionally isn't.
export function resolveSimpleDueDate(phraseText, referenceDate) {
  if (!phraseText) return null;
  const p = phraseText.toLowerCase();
  const ref = new Date(referenceDate);
  if (isNaN(ref.getTime())) return null;
  if (/\btoday\b/.test(p) || /\baaj\b/.test(p)) {
    return toIsoDate(ref);
  }
  if (/\btomorrow\b/.test(p) || /\bkal\b/.test(p)) {
    const d = new Date(ref);
    d.setDate(d.getDate() + 1);
    return toIsoDate(d);
  }
  return null;
}

// This business operates entirely in India, so "today"/"tomorrow" are
// anchored to India time specifically — not the server's own system
// timezone (which may be misconfigured, defaulted to UTC by the host, or
// simply unknown) and not raw UTC (.toISOString() alone is ALWAYS UTC,
// regardless of server config — using it directly here would misjudge the
// calendar date for roughly the first 5.5 hours of every IST day, since
// IST is UTC+5:30). This only affects date-boundary logic like this; full
// timestamps (created_at, etc.) elsewhere are still stored in UTC as
// normal — that's correct practice and unrelated to this specific issue.
export function toIsoDate(d) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d); // YYYY-MM-DD, IST calendar date
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Short, ambiguous single-word phrases (like "mat", 3 letters) are matched
// with word boundaries to avoid false-firing inside unrelated words (e.g.
// "matlab" contains "mat" as a substring but isn't a negation). Longer or
// multi-word phrases are specific enough that a plain substring check is
// safe and matches the rest of this file's existing behavior.
function matchesSafely(lower, phrase) {
  const trimmed = phrase.trim();
  if (!trimmed.includes(" ") && trimmed.length <= 5) {
    return new RegExp(`\\b${escapeRegex(trimmed)}\\b`, "i").test(lower);
  }
  return lower.includes(phrase);
}

function matchCategory(lower, list) {
  const matched = [];
  for (const p of list) {
    if (matchesSafely(lower, p)) matched.push(p.trim());
  }
  return matched;
}

// externalSignals lets the caller (accounts.js, which has access to
// custom-tag matches and staff/@mention data this pure function doesn't)
// contribute the Business-object and Person detectors from section 5 of
// the spec, without duplicating that logic or a second keyword dictionary
// here — the existing custom-tags feature already IS the business-object
// dictionary.
export function detectTaskSignal(text, externalSignals = {}) {
  if (!text || typeof text !== "string") {
    return emptyResult();
  }

  const lower = text.toLowerCase().trim();
  const isAck = ACK_WORDS.has(lower.replace(/[.!]/g, ""));
  if (isAck) {
    return emptyResult();
  }

  const signals = [];
  let score = 0;

  // Action — only counts when it opens the message (see comment on ACTION_VERBS)
  const firstWord = lower.split(/\s+/)[0]?.replace(/[^a-z]/g, "");
  const actionMatched = ACTION_VERBS.includes(firstWord) ? [firstWord] : [];
  if (actionMatched.length) {
    score += WEIGHTS.action;
    signals.push({ category: "action", label: actionMatched[0], points: WEIGHTS.action });
  }

  const requestMatched = matchCategory(lower, [...REQUEST_PHRASES, ...OBLIGATION_PHRASES, ...FOLLOWUP_PHRASES]);
  if (requestMatched.length) {
    score += WEIGHTS.request;
    signals.push({ category: "request", label: requestMatched[0], points: WEIGHTS.request });
  }

  const deadlineMatched = matchCategory(lower, DEADLINE_PHRASES);
  if (deadlineMatched.length) {
    score += WEIGHTS.deadline;
    signals.push({ category: "deadline", label: deadlineMatched[0], points: WEIGHTS.deadline });
  }

  const urgencyMatched = matchCategory(lower, URGENCY_PHRASES);
  if (urgencyMatched.length) {
    score += WEIGHTS.urgency;
    signals.push({ category: "urgency", label: urgencyMatched[0], points: WEIGHTS.urgency });
  }

  const commitmentMatched = matchCategory(lower, COMMITMENT_PHRASES);
  if (commitmentMatched.length) {
    score += WEIGHTS.commitment;
    signals.push({ category: "commitment", label: commitmentMatched[0], points: WEIGHTS.commitment });
  }

  const negativeMatched = NEGATIVE_PHRASES.filter((p) => matchesSafely(lower, p));
  if (negativeMatched.length) {
    score += WEIGHTS.negative;
    signals.push({ category: "negative", label: negativeMatched[0], points: WEIGHTS.negative });
  }

  const allPositiveMatches = [
    ...actionMatched,
    ...requestMatched,
    ...deadlineMatched,
    ...urgencyMatched,
    ...commitmentMatched,
  ];
  const hasHinglish = allPositiveMatches.some((m) => HINGLISH_MARKERS.has(m));
  if (hasHinglish) {
    score += WEIGHTS.hinglish;
    signals.push({ category: "hinglish", label: "Hinglish pattern", points: WEIGHTS.hinglish });
  }

  if (externalSignals.businessObjectLabel) {
    score += WEIGHTS.businessObject;
    signals.push({
      category: "businessObject",
      label: externalSignals.businessObjectLabel,
      points: WEIGHTS.businessObject,
    });
  }

  if (externalSignals.personMentioned) {
    score += WEIGHTS.person;
    signals.push({
      category: "person",
      label: externalSignals.personLabel || "known person mentioned",
      points: WEIGHTS.person,
    });
  }

  const dateMatch = lower.match(DATE_REGEX);
  const possibleDueDate = dateMatch ? dateMatch[0] : deadlineMatched[0] || null;

  const thresholds = getThresholds();
  let classification = "ignored";
  if (score >= thresholds.confirmed) classification = "confirmed";
  else if (score >= thresholds.possible) classification = "possible";

  const matchedSignals = [...new Set(allPositiveMatches)];
  if (negativeMatched.length) matchedSignals.push(...negativeMatched.map((m) => `NOT: ${m}`));

  return {
    score,
    signals,
    classification,
    isLikelyTask: classification !== "ignored", // kept for backward compatibility
    matchedSignals,
    possibleDueDate,
  };
}

function emptyResult() {
  return { score: 0, signals: [], classification: "ignored", isLikelyTask: false, matchedSignals: [], possibleDueDate: null };
}

function getThresholds() {
  try {
    const settings = getSettings();
    const t = settings.detectionThresholds;
    if (t && typeof t.confirmed === "number" && typeof t.possible === "number") return t;
  } catch {
    /* settings.js not available in this context (e.g. a unit test) — use defaults */
  }
  return DEFAULT_THRESHOLDS;
}
