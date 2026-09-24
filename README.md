# Workorio Signal — WhatsApp Multi-Number Viewer

Connect multiple WhatsApp numbers and watch all their groups and 1:1 chats
live, in one password-protected dashboard. No AI, no per-message API
cost — just the "read and display" layer, plus free rule-based task
flagging. Runs locally on your laptop or on your own hosting/server.

## Setup

```bash
npm install
npm start
```

Open **http://localhost:3000**. With no numbers linked yet, you'll see a
prompt to add your first one — click **"+ Add number"**, and a QR code
appears right there on the page. Scan it from that phone:
**WhatsApp → Settings → Linked Devices → Link a Device**.

Once connected, the dashboard switches to the chat view automatically and
messages start appearing as they arrive.

You'll be asked to log in first — see **Password protection** below for
where that password comes from.

## Password protection (for public/shared hosting)

Every page and API route requires login. On first run, if you haven't set
a password, one is generated automatically and printed in the console —
also saved to `password.txt` in the project folder, which you can open and
edit any time to change it.

For a real deployment, set it explicitly instead via an environment
variable (most hosting panels have a place for this):
```
DASHBOARD_PASSWORD=your-chosen-password
```
This takes priority over `password.txt` if both are present.

**Important caveats, read before publishing anywhere public:**
- This protects the app with one shared password — there's no per-user
  accounts and no 2FA. Every one of the app's ~36 API routes was
  individually tested and confirmed to require login. Login is
  rate-limited (8 attempts per 15 minutes per IP, every attempt logged
  with timestamp and IP), a separate general limit covers the rest of
  the API (300 requests/minute per IP — generous enough that normal use
  never comes close, but a real backstop against a stuck tab or runaway
  script), standard security headers are set via helmet, session cookies
  are `SameSite=Lax` (CSRF hardening — confirmed present in the actual
  response header) and `HttpOnly`, and request bodies are capped at
  500KB. Real hardening, verified directly rather than assumed — but
  still one shared password with no 2FA, so treat it as solid protection
  for a personal/small-team tool, not bank-grade security.
- **Message content is untrusted input, and is treated that way.**
  Anyone in a WhatsApp group this app watches can send arbitrary text —
  tested directly with real script-executing payloads (`<img
  onerror=...>`, the kind that *does* fire through `innerHTML`, unlike
  inert `<script>` tags) across every field sourced from WhatsApp data
  (message text, sender, chat name, custom tags, assignee names) plus
  every user-entered field (staff names, custom tag labels). None of it
  executed — confirmed both programmatically and by screenshot showing
  the raw markup rendered as harmless visible text.
- **Use HTTPS.** If your host doesn't serve this over HTTPS, the password
  and your WhatsApp messages travel in plain text over the network. Most
  hosts offer free HTTPS (Let's Encrypt, Cloudflare, or built into the
  platform) — turn it on before you consider this "open."
- Sessions are stored in memory, so **restarting the app logs everyone
  out** (you'll need the password again). Fine for a personal tool.
- Change the auto-generated password if you don't fully trust
  `password.txt`'s permissions on shared hosting — some shared hosts make
  files readable across accounts on the same server.
- **DDoS specifically is a network-layer concern, not something app code
  can solve** — if you're behind Cloudflare (or similar) with the proxy
  enabled, that's the correct, effective layer for it, not this app.
  What the changes above add is defense against smaller-scale abuse
  (password guessing, a compromised session, a runaway script) — a
  genuinely different threat from a volumetric DDoS.

**On the hosting itself:** this needs a persistent, always-running Node.js
process — not typical PHP/static shared hosting. Cheap cPanel-style hosts
sometimes support this via a "Setup Node.js App" feature (check it keeps
the process alive continuously, not just per-request), but a small
always-on VPS or a Node-friendly platform (Railway, Render, Fly.io, a
basic DigitalOcean droplet) tends to be far more reliable for something
that needs to hold an always-open connection to WhatsApp.

## Task detection (free, no AI) — multi-signal scoring

Turned on by default, with a master switch in ⚙️ Settings ("Enable free
rule-based detection") that turns off task scoring, Mentions, and Custom
Tags all together — for anyone who wants the AI layer to be the *only*
thing doing detection. Messages still get stored as plain chat history
either way (the Chats view and the AI layer both keep working), they
just never get auto-classified by this free engine while it's off.
Manual "Mark as task" and the AI layer are unaffected regardless; re-scan
history is disabled while this is off, since there'd be nothing for it
to apply.

Every message is scored locally against several independent detectors, not
just a single phrase match:

| Signal | Examples | Weight |
|---|---|---|
| Action verb (opens the message) | send, check, bhej, karo | +20 |
| Deadline | by Friday, tomorrow, kal tak | +20 |
| Known person mentioned | real @mention, or a staff directory name in plain text | +20 |
| Request | please, can you, kar do | +15 |
| Commitment | I'll send, will check, kar lunga | +15 |
| Business object | your custom tags (Invoice, GST, etc.) | +10 |
| Hinglish pattern bonus | any matched phrase from the Hinglish lists | +10 |
| Urgency | urgent, asap, jaldi | +5 |
| Negative / cancellation | don't, mat, already sent, cancelled | −35 |

The total score decides where a message lands:

- **📌 Confirmed tasks** — score ≥ the Confirmed threshold (default 30).
  Behaves exactly as before: Mark done / Not a task / Reopen / Assign.
- **❓ Possible tasks** — score ≥ the Possible threshold (default 15) but
  below Confirmed. Nothing here is silently discarded — review each one
  and either **Confirm as task** (promotes it into Confirmed) or **Not a
  task** (dismiss).
- Below the Possible threshold — not flagged, same as always.

**One page, no navigating between screens.** The Tasks tile's filter row
covers everything: **Open · ❓ Possible · 🔔 Mentions · 🏷️ Tags · Done ·
Dismissed · All tasks** — click any of them to instantly re-filter the
same page. A mention or tag that isn't a task yet shows a **"🚩 Mark as
task"** button right there, so nothing needs a separate destination to
review or act on.

**Why flagged?** — every confirmed or possible task has a "Why flagged?"
link showing the exact signals that fired and their points, so nothing is
a black box. Thresholds are configurable under ⚙️ Settings if real usage
suggests they need adjusting — the defaults came from testing against
real example messages, not a guess, but every WhatsApp group talks
differently.

Be clear-eyed about what this is: pattern matching, not understanding. It
catches a lot of real tasks and skips plain chit-chat well, but it will
still occasionally miscall something — that's exactly why the Possible
queue exists instead of a single binary yes/no.

## Editable due dates

Every open task card has a **"📅 Due date"** button. Two uses:
- **Correct** an auto-detected date — the detector only ever matches
  *text* ("tomorrow", "kal tak"), not a real calendar date, so this lets
  you pin it down precisely.
- **Add one from scratch** when nothing was detected at all.

Opens a small modal with a native date picker, pre-filled with whatever's
currently set. "Clear due date" removes it entirely. The same picker also
opens when marking a message as a task for the first time (from Chats or
from Possible/Mentions/Tags) — no more typing a date as free text.

A few simple phrases ("today"/"aaj", "tomorrow"/"kal", including inside a
longer phrase like "kal tak") get auto-resolved into a real, comparable
date at detection time — anchored to when the message actually arrived,
not the moment you're viewing it. Vaguer phrases ("by Friday", "this
week", "eod") are deliberately left as just the matched text rather than
guessed at.

**📅 Due Today filter** — on the Tasks page, shows every open task due
today, overdue (any earlier date), or with **no due date set at all**.
That last part is deliberate: an undated task doesn't quietly stay
invisible — it surfaces here specifically so you can give it a real date
on the spot with the Due date button already on the card. A task due in
the future is correctly excluded, since it isn't due yet.

**📆 Due Tomorrow filter** — a clean preview of what's newly coming up,
for checking before you leave the office. Deliberately an *exact* match
only (unlike Due Today) — no overdue or undated tasks mixed in, since the
point of this one is a distinct "what's next" glance rather than another
catch-all that would mostly just repeat what Due Today already showed.

All "today"/"tomorrow" logic (auto-detected dates, Due Today, Due
Tomorrow, and the Analytics "messages per day" chart) is anchored to
India time (IST) specifically — not the server's own system clock, which
may default to UTC on many hosts regardless of where you actually are.

## Duplicate prevention (free, no AI)

Before a new task is created — whether from live detection, "Mark as
task," or a re-scan — it's checked against other currently **open** tasks
in the **same chat**, using free local word-overlap matching (no AI, no
cost). If something looks like a likely repeat (close wording, within the
last 7 days), the new task gets an amber warning banner instead of
silently becoming a disconnected second entry:

> ⚠️ Possible duplicate (60% similar) of: "Please send the invoice by tomorrow"

You get the final call — **"Dismiss as duplicate"** closes the new one as
a duplicate, or **"Keep — not a duplicate"** clears the flag if the match
was wrong and these are genuinely two separate tasks. Nothing is ever
auto-merged or auto-blocked; this only ever surfaces a suggestion for you
to confirm.

Be clear-eyed about this one too: it catches close rewordings and near-exact
repeats well, but won't catch a duplicate phrased completely differently —
same "pattern matching, not understanding" honesty as everything else here.

Each confirmed task can be marked **Done**, **Not a task** (dismiss), or
reopened later. Filter by Open / Done / Dismissed / All at the top of the
panel.

**Missed one?** Every message in the Chats view has a "🚩 Mark as task"
button — since the free detector will inevitably miss some real tasks,
this lets you catch anything it didn't, on the spot. It'll ask for an
optional due date, then show up in Tasks exactly like an
auto-detected one, tagged "manually added" instead of matched keywords.

## Custom tags, mentions & analytics (all free, no AI)

Three more views in the left rail, all local keyword-matching or simple
counting — no API calls, no cost:

- **🔔 Mentions** — catches two things: real WhatsApp @mentions of you
  (detected automatically the moment you connect a number, no setup) and
  any message containing a "watch name" you configure (useful for text
  mentions that aren't a real WhatsApp @tag, e.g. someone just typing your
  name).
- **🏷️ Tags** — your own keyword rules. Add a label (e.g. "Invoice") and a
  list of keywords (e.g. "invoice, gst, payment due") under Settings, and
  any matching message gets flagged here.
- **📊 Analytics** — message volume per day (last 14 days), top chats, and
  top senders, computed from what's already stored. No AI, just counting.

Set up watch names and custom tags under **⚙️ Settings** in the rail.
Both apply going forward only — messages already stored before you add a
rule won't be retroactively re-scanned.

## Closure notes

Marking a task Done or Not a task prompts for an optional note (e.g.
"sent invoice, confirmed received" or "just chit-chat, not a real task").
Leave the prompt blank to skip. Notes show up under the message once
closed, so you have a record of how — not just that — it was resolved.

## Export & integrations (free — no AI, no cost)

- **Webhook** — under ⚙️ Settings, set a webhook URL and it gets POSTed a
  JSON event every time a task, mention, or tag's state changes — not just
  on first detection. Covers every source: a live auto-detected flag, a
  manual "Mark as task" click, a task found via "Re-scan history", an
  AI-detected task, and any status change (done/dismissed/reopened).
  Each payload includes `event` (`"flagged"` | `"status_changed"` |
  `"assignee_changed"` | `"due_date_changed"`), `is_task`/`is_mentioned`/
  `tags`, and a `task` object that's a **single, fully reconciled view**
  of the task — `title` (the AI's clean summary when available, falling
  back to the raw message), `requested_by`/`assigned_to` (name + phone),
  `due_date` (both the resolved ISO date and the original phrase),
  `source` (`"ai"` | `"free_enriched_by_ai"` | `"manual"` | `"free"`),
  and every other relevant field — the exact same shape a polling
  consumer gets back from `/api/tasks` (see below), so it doesn't matter
  whether an external system like Workorio integrates via push or pull,
  both surfaces agree on one complete answer instead of the webhook being
  a thinner version of the same task.
  Works with any free receiver — Zapier's free tier, Make.com's free tier,
  a self-hosted n8n, a Google Sheets Apps Script webhook, or a direct
  endpoint of your own are all common no-cost options. This is the same
  idea as Periskope's paid "Custom APIs & Webhooks" feature, just free and
  simpler here since it only pushes data out — it doesn't receive commands
  back.
- **`GET /api/tasks`** — every task object now also includes a `final`
  field containing that same reconciled shape, alongside all of the
  existing raw fields (which the dashboard's own UI continues to use
  unchanged).
- **API key for machine-to-machine access** — under ⚙️ Settings → "API
  access," generate a dedicated key for a server like Workorio to fetch
  tasks directly, without a logged-in browser session. Deliberately
  narrow: the key only works on `GET /api/tasks` and `GET /api/counts` —
  it cannot touch settings, staff/client directories, or anything else,
  so a leaked key has a genuinely limited blast radius, unlike a leaked
  session cookie. Send it as `Authorization: Bearer <key>`. The full key
  is shown exactly once, at the moment it's generated — masked on every
  view after that, the same principle as the OpenAI key. Revoke or
  regenerate anytime; anything using the old key stops working
  immediately.
- **Webhook signing (optional)** — under ⚙️ Settings → "Webhook
  signing," generate a secret and every outgoing webhook call is signed
  with HMAC-SHA256 over the raw request body, sent as an
  `X-Signal-Signature: sha256=<hex>` header. The same approach Stripe,
  GitHub, and most webhook providers use: a receiver recomputes the same
  HMAC using the shared secret and confirms it matches before trusting
  the payload, proving both that the request genuinely came from this
  Signal instance and that the body wasn't altered in transit. Entirely
  optional — the webhook keeps working unsigned if you skip this; it
  only adds something to verify against. Same reveal-once, masked-after
  lifecycle as the API key.
- **IP allowlist for the API key** — under ⚙️ Settings → "IP allowlist,"
  an optional second layer on top of the key itself: even a leaked key
  alone wouldn't be enough without also calling from an approved
  address. Empty (the default) means no restriction. Only ever checked
  for API-key requests — never for your own logged-in session, so this
  can't lock you out of the dashboard.
- **Webhook / API activity log** — under ⚙️ Settings, the last 100
  actual webhook attempts and API-key calls, with success/failure and
  why (e.g. a timeout, a non-2xx response from your receiver). This is
  what actually answers "is Workorio receiving these" without digging
  through server logs.
- **Webhook retry + idempotency** — a failed webhook call (a transient
  outage or network blip on the receiver's end) now automatically
  retries at 1, 5, and 15 minutes before giving up, all logged clearly.
  Every event carries a stable `event_id` — the *same* id on every retry
  of that same event — so a receiver can safely tell "I've already
  processed this" apart from a genuinely new event, even if both the
  original attempt and a retry eventually succeed.
- **"Send test webhook" button** — next to the webhook URL field,
  mirrors "Send test digest now": fires one real, clearly-fake sample
  event (`event: "test"`) so you can confirm the URL and receiver work
  without waiting for a real task.
- **AI budget warning — email + banner** — once spend crosses a
  configurable threshold (default 80%) of the monthly cap, an email goes
  out (reusing the digest's own SMTP setup — no separate email config
  needed) and a banner appears in Settings, both independent of the
  existing hard-pause behavior at 100%. A separate email also goes out
  the moment it actually pauses. Each fires once per month, not on every
  AI run after crossing the line.

## Auto-flush old data

Three independent, off-by-default settings under ⚙️ Settings —
messages, closed tasks, and open tasks each have their own toggle and
day count, since they carry very different risk if flushed carelessly.
Downloading a backup (see above) before turning any of these on is
genuinely worth doing. Closed tasks are flushed based on how long ago
they were *closed*, not when they were originally created, so an old
task that only just got resolved isn't immediately swept away. Open
tasks are a separate, explicitly distinct toggle from closed ones —
intended for setups (like using Workorio as the actual source of truth)
where an open task lingering in Signal past a certain point genuinely
is safe to drop, not a sign something's been missed.

## Flicker fix on Settings and all its sub-pages

Found and fixed the root cause: Settings did a full, unconditional
`innerHTML` rewrite on every 3-second poll (unlike every other page,
which already skips the rewrite when nothing changed), and the category
back-button bar was being freshly re-created on top of that each time.
Fixed by folding the back-bar into the same string used for the
existing dedup check everywhere else in the app. The identical
unprotected pattern was also found and fixed in the Staff and Client
directory sub-pages, not just the one reported.

## Missed-schedule fix + two new passes

Extra fixed passes (pre-office sweep, closing sweep, etc.) required an
*exact* minute match — a restart or brief hiccup right at the scheduled
minute meant that pass was silently skipped for the rest of the day,
with no retry. Now checks "reached or passed today, not yet run today,"
so a missed minute gets caught up on the very next tick instead of
being lost — the same per-day tracking already in place prevents this
from ever firing twice. Two new passes added — **Office-open sweep**
(10:00) and **Post-office-open sweep** (10:30) — via a real migration
that adds them to an existing schedule without touching anything already
configured there.

## AI cost bifurcation + INR

AI Logs and the budget display now break spend down by **Task
Detection** vs **Narrative Summary**, alongside the total — using the
same underlying log entries, just categorized. A configurable ₹-per-$1
rate (default 93, editable in AI Task Detection settings) shows an INR
figure alongside every USD cost display; the real spend/budget tracking
itself stays in USD throughout, since that's what OpenAI actually bills.

## Fresh-install bug fix (found after Build 18 shipped)

The two new schedule passes (Office-open 10:00, Post-office-open 10:30)
were only added to the *migration* path — which only runs when an
*existing* settings file gets upgraded — never to the actual default
schedule a brand-new install starts from. A genuinely fresh install
(including a full clean reinstall) got the old 4-pass schedule, missing
both new ones. Fixed by adding both directly to the base default
schedule too, so both a fresh install and an existing upgrade now
correctly end up with all 6 passes. Verified both paths directly: a
simulated fresh install now shows 6 passes with the two new ones
present, and a simulated existing 4-pass config still gets the same 2
added on top without disturbing anything already there.

## Dependency vulnerabilities resolved

`nodemailer` (6→9) and `multer` (1→2) upgraded — both major version
jumps, each re-tested against this app's actual real usage afterward
(a full digest send with a mocked-network-only test proving the real
library's transporter/sendMail behavior is unaffected; a full real file
upload through `/api/restore` proving the actual middleware still
works end-to-end). `qs` (a transitive Express dependency, not something
this app depends on directly) forced to the latest patched version via
an `overrides` entry in package.json, eliminating the vulnerable pin
without needing Express itself to update first. `npm audit` confirms
zero vulnerabilities at every severity level.

## Settings restructured into categories

Settings opens to a short 6-row menu (Detection, AI Task Detection,
Directories, Integrations, Digest & Situation Summary, Data & Backup)
instead of one long scroll — each opens its own focused page, same
drill-down pattern as Staff/Client Directory. Nothing about the
underlying settings changed, only how they're organized.

## AI-written narrative summary

Now genuinely independent of the email digest — works whether or not
digest is enabled, with its own dedicated settings block (not nested
under digest anymore). Reached from the Tasks page ("📝 View situation
summary"), not buried in Settings. Two further options, both off by
default:
- **Its own schedule** — a third trigger alongside a real digest send
  and a manual refresh, checked periodically and only acted on once the
  configured interval has genuinely elapsed. A real, if small, recurring
  cost once turned on, so it stays opt-in.
- **Recent-message context** — normally reads only the clean task list;
  this optionally also reads recent raw messages, but only from chats
  that already have at least one open task, within a configurable
  window — never every group regardless of relevance. A meaningfully
  bigger, more expensive call than the default, so this stays opt-in too.

A grouped, plain-English read on your open tasks — "Urgent / client
escalations," "Waiting on client," etc. — written from the same clean
task summaries already extracted, not raw chat. Two surfaces, one shared
result:

- **In the digest email**, above the plain task list (which stays
  unchanged) — toggle under Settings → Email digest, independent of the
  digest's own on/off switch.
- **A standalone page** ("📝 View situation summary," linked from the
  digest settings — not a main nav item) showing the same cached result
  with a manual "🔄 Refresh now" button.

Both read the exact same cache — regenerated **only** at two moments: a
real digest send, or a manual refresh. Never on an independent timer, so
opening the page or leaving the digest enabled never costs anything on
its own. Zero tasks open means zero API call, not just a cheap one. Every
generation is logged in AI Logs with real token counts and cost, same as
every other AI call.

## Test API key

Next to the OpenAI key in Settings, a "🧪 Test key" button — uses
OpenAI's `/v1/models` endpoint specifically, not a real completion, so
confirming a key works costs effectively nothing. Logged in AI Logs at
$0 for visibility, consistent with every AI-related call being traceable
there.

## A real message-type gap, found and fixed

A file sent *with a caption* (e.g. a poster image attached as a document,
with instructions written underneath it) uses a distinct WhatsApp
envelope — `documentWithCaptionMessage` — where the real document and its
caption sit one level deeper than a plain document message. This wasn't
recognized at all before, so the whole message (caption included, even
when it was a real instruction naming specific people) fell through to
"[unsupported message]" instead of being read. Now unwrapped and handled
the same as any other document, caption included.

## Catching more, missing less (free)

Four additions aimed specifically at reducing missed tasks, at no extra cost:

- **Hinglish task phrases** — the task detector now also recognizes common
  Hinglish patterns ("kal tak", "karna hai", "bhej do", "follow up karo",
  and more), not just English ones. Extend the phrase lists in
  `taskDetector.js` further if your team's usage reveals more patterns
  worth adding.
- **Re-scan history** — under ⚙️ Settings (or the shortcut on Tasks),
  re-applies your current rules to every already-stored message. Additive
  only: never undoes a status you've already set, never removes an
  existing tag — only adds newly-matching flags. Useful right after adding
  a custom tag or watch name, or after this app is updated with a broader
  phrase list.
- **Stale task highlighting** — an open task still unresolved after 3 days
  gets a red left border and a "⏳ X days open" badge, so aging items
  don't quietly sink out of view.
- **Email digest** — under ⚙️ Settings, configure your own email account's
  SMTP (Gmail, Outlook, etc. — free at this volume; for Gmail use an
  [App Password](https://myaccount.google.com/apppasswords), not your
  real password) and get an email listing every open task, sent to as
  many recipients as you like (comma-separated). Supports **multiple
  send times per day** — e.g. a 9am and a 6pm digest — each tracked
  independently so sending one never skips another. All times are IST,
  regardless of what timezone the server itself runs in. A "Send test
  digest now" button lets you check it works before waiting for the
  schedule.


## Task ownership: sender, assignee, and phone numbers

Every message now captures the sender's phone number alongside their
display name. Tasks also carry an **assignee** — the person the task
actually belongs to, which isn't always who sent the message ("Ravi,
please send the invoice" is sent by whoever's asking, owned by Ravi):

- If the task message contains a real WhatsApp @mention, the mentioned
  person becomes the assignee — their name (if previously seen talking in
  any chat) and phone number, pulled directly from WhatsApp's own data.
- With no mention, the assignee defaults to the sender — most tasks are
  self-owned ("I'll send this by Friday").
- Every task card has a **"👤 Assign"** button to manually set or correct
  the assignee — including to someone not even in the chat.

### Staff directory

Under ⚙️ Settings, maintain a list of your team (name, phone, role). Two
things this unlocks:

- Clicking **"👤 Assign"** on any task shows this list as one-click picks,
  instead of typing a name and phone from scratch every time.
- Auto-detected assignees get sharper: if a mentioned person's phone
  number matches someone in your staff directory, their name from that
  list is used — a curated, consistent name rather than whatever that
  person happened to set as their WhatsApp display name.

This is what makes the eventual Workorio connection meaningful: the
webhook payload includes both `sender_phone` and `assignee_phone`, so
whichever system sends a task summary back out (Workorio, via WhatsApp's
official API) knows exactly who to send it to — not just a name string.

## Additional AI guidance + preview testing

Under Settings → AI Task Detection, a free-text box lets you add
plain-language instructions on top of the built-in AI rules — e.g. "when
someone just asks a question, don't assume it's automatically a task."
**This is purely additive: leave it blank and behavior is byte-for-byte
identical to not having this feature at all.** It's appended to the end
of the coded prompt, never replacing or overriding the core rules
(the six decision types, the JSON output format, etc.), and takes effect
on the very next AI check — no software rebuild needed. Useful for
folding in whatever pattern you've noticed from the 👍/👎 feedback above,
without needing a new build every time.

**Test before saving.** A "🧪 Run test" button runs a real (small,
billed) comparison — the exact text currently in the guidance box, tried
against either a couple of real recent messages or your own typed
examples, shown side by side with what today's actual saved behavior
would do. This never touches any real task or chat data, and never saves
anything by itself — testing and saving are two separate, deliberate
actions, so a half-finished or badly-worded draft can't accidentally go
live.

## AI Logs page

A new "AI Logs" nav item (between Stats and Settings) shows a detailed,
per-run record of everything the AI layer has actually done — separate
from the lightweight "Last run status" summary already in Settings.
Each entry shows the exact timestamp, chat, model, prompt/completion
token counts, cost, and every decision made for that call — specific
enough to cross-check directly against OpenAI's own Usage portal, or to
trace a task back to the exact run that created it. **Kept for 45 days**,
purged automatically after that.

The Tasks page also now shows a small **"🤖 Last AI check"** line right
at the top — no more needing to dig into Settings just to see whether
AI detection is actually running and when it last did.

## Staff directory shared with AI (only when it looks like it's needed)

If AI Task Detection is on, a message containing what looks like an
unresolved WhatsApp mention (a raw phone number or internal ID with no
name attached — usually because the free system's own mention
resolution failed) causes the staff directory to be attached to that
specific AI call, so it can try matching the number itself. This is
**never sent on every call** — only when a message actually looks like
it needs it — specifically to avoid a flat cost increase on every single
run regardless of whether it's useful that time.

A second, best-effort fallback also now exists in the free mention
resolver itself (`accounts.js`): when the group's own metadata can't
pair someone's WhatsApp "LID" with their real phone number, each known
staff member's number is checked directly against WhatsApp as a second
attempt. Both approaches are still bounded by the same underlying
constraint — what WhatsApp is willing to reveal depends on the other
person's own privacy settings — so neither is guaranteed to resolve
every case.

## Staff directory drill-down page

Settings now shows a compact "Staff directory (N) → tap to manage" row
instead of the full list inline — tapping it opens a dedicated page for
adding, viewing, editing, and removing staff. Keeps the main Settings
page lean regardless of how many staff get added, without taking a slot
in the main navigation.

## Next AI check, alongside Last AI check

The Tasks page now shows both — e.g. "🤖 Last AI check: 2 hours ago ✅ ·
🕐 Next check: in 45 mins". The prediction is computed by literally
reusing the same scheduler function that decides real behavior
(`getSlotsDueNow`), stepping forward minute-by-minute until it finds a
match — never a separate parallel calculation, so it can't drift out of
sync with the schedule no matter how it's edited.

## AI Logs heartbeat

A scheduled or manual run that finds genuinely nothing to do anywhere
now logs one lightweight entry ("✅ Checked — nothing new to process
this run") instead of leaving no trace at all — this is what makes a
quiet run distinguishable from a silently broken one. Logged once per
*run*, not once per chat, so a normal day's worth of quiet runs across
~100 groups doesn't flood the page with per-chat noise.

## AI feedback drill-down page

The 👍/👎 feedback section on AI Logs is now a compact summary
("Feedback (N) → tap to view") instead of a growing inline list — as
feedback accumulates over real usage, it no longer pushes the run log
further down the page. Tapping it opens a dedicated sub-page (same
drill-down pattern as Staff/Client Directory) with a filter for
👎 Wrong / 👍 Right / All, plus the reason breakdown for wrong ones.

## Session expiry now redirects cleanly

If your login session ends while the dashboard is already open (most
commonly: the server restarted, which wipes all sessions since they only
ever live in memory) it used to leave a confusing, half-broken-looking
screen — tasks and WhatsApp status silently going blank, with no
indication why, until some unrelated click happened to surface a login
prompt. Every background poll now recognizes a 401 immediately and
redirects straight to the login page the moment it happens, instead of
individual call sites quietly swallowing the failure.

## Backup & Restore

Settings → Backup → "⬇️ Download backup" bundles every stored task,
message, setting, and directory entry (messages, flagged/tasks,
settings, staff, clients, contacts, accounts, AI logs, the webhook/API
activity log, and the login credentials) into one timestamped zip file.
Deliberately excludes `auth_info/` (your WhatsApp session) — restoring
that while the original connection might still be active elsewhere
risks WhatsApp treating it as a conflict and forcing a logout, so
re-link via QR after any restore instead of trying to preserve that
specific piece.

**Restore** (Settings → Restore) is a real in-app upload — pick a
previously downloaded backup zip and it's applied without needing to
stop the server first. Every module that keeps data cached in memory
(messages, tasks, contacts, AI logs, integration logs) is explicitly
forced to forget its cache and re-read fresh from disk as part of the
restore, specifically so the running app can't keep serving — or worse,
overwrite the restore with — its old in-memory copy. `accounts.json` is
never restored even if present in the uploaded zip, for the same
live-connection-conflict reason as above; re-link via QR afterward
regardless. The dashboard password and session secret are restored to
disk correctly but only take effect on the next restart, same as they
always have (both are read once at startup, not on every request).
**This overwrites current data with the backup's snapshot — anything
created since that backup was taken is lost** — worth taking a fresh
backup of the current state first if unsure.

## Client directory

The counterpart to Staff, curating who's actually **asking** for
something (used for "requested by") rather than who's doing the work
(Staff's "assigned to"). Same pattern throughout: a phone-number lookup
that lets the free system show a curated name instead of a raw WhatsApp
display name or an unresolved mention, conditional AI attachment
(shared with the AI layer only on messages that already look like they
contain an unresolved mention — never a flat cost on every call), and
its own Settings drill-down page ("Client directory (N) → tap to
manage"). Deliberately kept flat and simple — just name, phone, and an
optional company field, not a real CRM: contacts are visually **grouped
by company** on the page, but there's no separate linked "companies"
list underneath, and adding a contact suggests already-existing company
names (a real HTML autocomplete dropdown) so "ABC Corp" and "ABC corp"
don't quietly fragment into two different-looking groups from
inconsistent typing.

## AI feedback (👍/👎)

Any AI-touched task shows a small "AI got this right?" row with thumbs
up/down. **This is a saved record only — it does not automatically
change AI behavior in any way.** GPT-5 nano (or any model called through
an API) has no memory between calls; marking something wrong doesn't
retrain it or adjust the prompt on its own. What it does give you: a
concrete, reviewable history of what's going wrong and why (thumbs-down
prompts for a specific reason — wrong assignee, wrong due date, wrong
summary, etc.), so a real pattern can be spotted and the AI prompt
manually improved later, deliberately, rather than guessing at what
needs fixing. Clicking an already-selected rating again clears it back
to neutral.

## Install as an app (PWA)

On Android/Chrome, open the dashboard and use "Add to Home Screen" (or
Chrome may prompt automatically) — you get a real home-screen icon that
opens full-screen, no browser address bar, feels like a native app.

Same URL either way — nothing extra to host or maintain separately. Two
new files (`manifest.json`, `sw.js`) plus a few icon PNGs, and both are
deliberately public (bypass the login check) since browsers fetch them
automatically while deciding whether to offer install, often before
you've logged in. Neither contains any account data — just app metadata
and icons.

**Deliberately does *not* cache your data for offline use.** This is a
live dashboard — task lists and messages that were correct five minutes
ago can easily be wrong now, and a business tool showing confidently
wrong data is worse than one that just doesn't work without a
connection. The service worker only caches the static icon files; the
app shell and every `/api/` call always go straight to the network,
same as browsing the site normally.

## AI Task Detection (optional, paid — OpenAI)

**Same-batch duplicate fix:** when a request and its reply/confirmation
both arrive close together, they can land in the same AI check — the
prompt now explicitly tells the model that messages within one batch
can be follow-ups or confirmations of *each other*, not just of
already-existing OPEN_TASKS, and to fold them into a single task rather
than creating one for each. Verified against a real example: "please
check our quotation format, it's blurred" immediately followed by
"yes sir, will make it live tomorrow" — previously produced two
separate tasks; now correctly produces one, with the due date from the
reply folded into it.

A second, independent layer on top of everything above — never a
replacement. Off by default: with it off, zero API calls happen and the
app behaves exactly as described everywhere else in this document.

Configured entirely under ⚙️ Settings — your own OpenAI API key (never
sent anywhere except OpenAI, never exposed back to the browser once
saved), a model choice, and a monthly budget cap that auto-pauses the
feature the moment it's reached rather than silently overspending.

**Two independent toggles**, both on by default once enabled:
- **🤖 Detect new tasks** — finds genuinely new tasks the free system
  missed
- **✨ Enrich existing tasks** — adds a clean-language summary, who
  actually asked for it, and a better-parsed due date onto a task the
  free system (or an earlier AI run) already caught, without creating a
  duplicate

Either can be turned off independently — e.g. keep enrichment for
readability while turning off new-task creation if you'd rather AI never
invent something on its own.

**Every run checks new messages against your chat's currently-open
tasks first** — this is what lets it recognize "any update?" as a
follow-up on an existing task (bumping a **🔄 Followed up** count rather
than creating a new one) instead of just scoring each message in
isolation.

**Never auto-closes anything.** A message that looks like a task might
be done ("sent it just now") always surfaces a **"✅ Looks done —
confirm?"** prompt on the task card — Confirm or Not yet, your call
either way.

**Fully editable schedule** — office hours window, daytime check
frequency, separate lighter cadence for off-days, and four named fixed
passes (pre-office, closing, late-evening, overnight), each individually
toggleable with its own time and lookback window. Changes take effect on
the very next check, no restart needed. A **"🤖 Run AI Check Now"**
button on the Tasks page triggers an on-demand check anytime, with a
short cooldown to prevent accidental repeat runs.

AI-touched tasks show a distinct badge (**🤖 AI-detected** or **✨
Enriched**), and the clean AI summary is what you see first — the
original raw message is always one click away via "Show original
message," never hidden.

## Multiple numbers

Click **"+ Add number"** again (the dashed `+` tile at the bottom of the
left rail) any time to link another WhatsApp number the same way. Each
linked number gets its own tab in that rail, with a colored dot showing its
live status:
- 🟢 green = connected
- 🟠 orange = connecting / waiting for a QR scan
- 🔴 red = disconnected or logged out (it will auto-reconnect on its own
  unless you specifically logged it out)

Click a number's tab to see only that number's chats, or click **"All"** to
see every connected number's chats together, each one tagged with which
number it came from.

## Ending a session

Select a number's tab, then click **"Log out this number"** at the bottom
of the sidebar. This properly unlinks that specific number from WhatsApp
(so it disappears from Linked Devices on that phone too), and a fresh QR
becomes available for it a couple seconds later if you want to re-link.

## Staying online / not missing messages

**Stopping and restarting the app** (Ctrl+C, then `npm start` again later)
is fully covered for every linked number — as long as you haven't logged
one out, WhatsApp queues messages sent to its chats while it's offline and
delivers them the moment it reconnects, the same way it does for a phone
that was briefly off. No extra setup needed.

**Logging out (or scanning a fresh QR)** for a number starts a brand new
session for just that number — there's no way to retroactively pull
messages from before that new link. That's a limitation of WhatsApp's own
protocol, not something around which this app can work.

This build also guards against:
- **Reconnect backoff** — each number waits a few seconds before retrying
  after a drop, instead of hammering WhatsApp's servers.
- **Crash safety** — an unexpected error won't silently kill the whole
  process (which would stop every connected number, not just one); it's
  logged and everything keeps running.

The one gap that's never covered: if your **laptop itself** is off or the
app isn't running at all, nothing captures during that window on your end —
though WhatsApp's own server-side queuing (above) still means those
messages arrive as soon as you're back online, so long as nothing got
logged out.

## Storage & performance

**Two completely independent stores now:**

- `messages.json` — the raw chat log, for browsing chat history in the
  Chats view. Capped at 50,000 messages as a rolling window; oldest gets
  trimmed first.
- `flagged.json` — every task, mention, and tagged message, as a full
  standalone copy taken the moment it's detected. **Not a reference into
  the raw log — a real independent copy**, with no cap. The raw message
  can rotate out of `messages.json` entirely and the flagged copy is
  completely unaffected; this was tested directly by flooding the raw log
  well past its cap and confirming the original message physically left
  `messages.json` while its task entry remained fully intact in
  `flagged.json`, status and all.

Writes are debounced on both stores: a burst of incoming messages
collapses into one disk write every ~2 seconds instead of one per message,
which matters at 100-group scale. Explicit actions you take (marking a
task done, running a rescan) still save immediately. Stopping the app
normally (Ctrl+C) flushes any pending writes on both stores first, so
nothing in the last couple seconds gets lost on a clean shutdown.

**Re-scan history** now works within this split too: it reads text from
whatever's currently in the raw log (so it can only find matches in
messages that haven't yet rotated out — that's an inherent limit, not
something storage-cap tuning fixes) but writes anything newly found into
the independent flagged store, same as a live detection would.

## Notes

- Prefer spare/secondary numbers where you can — this connects like
  WhatsApp Web, which isn't Meta's official Business API, so it's best not
  to run this against a primary personal number for a business tool.
- Each number's login session lives in `auth_info/<id>/` — don't delete
  these manually or you'll need to re-scan that number's QR code. The list
  of linked numbers itself is tracked in `accounts.json`.
- All messages across all numbers are stored in one local `messages.json`
  file, tagged by which number they came from.
- This is intentionally the simplest possible layer: read and display. When
  you're ready to add task/action-item detection on top, that's a separate
  Claude-API-powered version — ask and it can be layered on without
  changing anything here, since messages are already flowing and saved.
