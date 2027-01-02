// Nudges: the owner's projects say what is waiting on the owner, and this bot
// asks about it twice a day (docs/DECISIONS.md 25). Owner only: a guest never
// sees a nudge and nothing a guest sends reaches here.
//
// The projects write to a small database of their own (nudges.sql, bound as
// NUDGES) and collect the answers from it. This file sends the nudges, takes
// the taps and replies, and saves what was said against that one job. It never
// acts on an answer: the project does, under its own rules.
//
// Without a NUDGES binding the feature is off.

import { esc } from "./mail.js";
import * as tg from "./telegram.js";
import { getSetting, setSetting } from "./settings.js";

export const MAX_AT_ONCE = 5;
export const WAIT_SECONDS = 48 * 3600;
export const ASK_AFTER = 3; // nudges with no answer before asking to drop it
const LATE_MINUTES = 60; // a run delayed longer than this skips that time
const MAX_TEXT = 2000;
const MAX_VOICE_SECONDS = 600;
const WHISPER = "@cf/openai/whisper-large-v3-turbo";

export const HELP_NUDGES = `

👋 Nudges: what your projects are waiting on you for.
Reply to one by text or voice note, and I save it for that project.
Send "Project name: your idea" and I save it as a new idea.
/nudges: what is waiting, and when nudges come
nudges 8am 7pm, or nudges London: change the times or time zone`;

const one = (env, sql, ...args) => env.NUDGES.prepare(sql).bind(...args).first();
const all = async (env, sql, ...args) => (await env.NUDGES.prepare(sql).bind(...args).all()).results;
const run = (env, sql, ...args) => env.NUDGES.prepare(sql).bind(...args).run();

// ---------- the clock ----------

const PLACES = {
  thailand: "Asia/Bangkok", phuket: "Asia/Bangkok", "koh samui": "Asia/Bangkok", "chiang mai": "Asia/Bangkok",
  uk: "Europe/London", england: "Europe/London", scotland: "Europe/London", wales: "Europe/London", britain: "Europe/London",
  spain: "Europe/Madrid", barcelona: "Europe/Madrid", france: "Europe/Paris", italy: "Europe/Rome", germany: "Europe/Berlin",
  portugal: "Europe/Lisbon", greece: "Europe/Athens", ireland: "Europe/Dublin", netherlands: "Europe/Amsterdam", switzerland: "Europe/Zurich",
  denmark: "Europe/Copenhagen", sweden: "Europe/Stockholm", norway: "Europe/Oslo", turkey: "Europe/Istanbul",
  uae: "Asia/Dubai", "abu dhabi": "Asia/Dubai", bali: "Asia/Makassar", vietnam: "Asia/Ho_Chi_Minh", hanoi: "Asia/Ho_Chi_Minh",
  cambodia: "Asia/Phnom_Penh", malaysia: "Asia/Kuala_Lumpur", japan: "Asia/Tokyo", korea: "Asia/Seoul", india: "Asia/Kolkata",
  "sri lanka": "Asia/Colombo", "hong kong": "Asia/Hong_Kong", china: "Asia/Shanghai", "new zealand": "Pacific/Auckland",
  "south africa": "Africa/Johannesburg", "cape town": "Africa/Johannesburg", egypt: "Africa/Cairo", morocco: "Africa/Casablanca",
  "san francisco": "America/Los_Angeles", california: "America/Los_Angeles", florida: "America/New_York", miami: "America/New_York",
  boston: "America/New_York", washington: "America/New_York", utc: "UTC", gmt: "UTC",
};

// "Spain", "Spain time", "Europe/Madrid" or "madrid" -> an IANA zone, or null.
export function findZone(raw) {
  const s = String(raw || "").toLowerCase().replace(/\btime( ?zone)?\b|\bnow\b|[.!?,]/g, " ").replace(/^\s*the\s+/, "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (Object.hasOwn(PLACES, s)) return PLACES[s];
  const id = s.replace(/ /g, "_");
  const zones = Intl.supportedValuesOf("timeZone");
  return zones.find((z) => z.toLowerCase() === id) || zones.find((z) => z.toLowerCase().split("/").pop() === id) || null;
}

// { date: "2026-01-31", minutes: since midnight, weekday: 0 for Sunday } there.
export function localClock(tz, ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
  );
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: new Date(`${date}T12:00:00Z`).getUTCDay() };
}

const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// The moment a local day starts, in ms. Two passes settle a clock change.
export function startOfDay(tz, date) {
  const want = Date.parse(`${date}T00:00:00Z`);
  let ms = want;
  for (let i = 0; i < 2; i++) {
    const c = localClock(tz, ms);
    ms += want - (Date.parse(`${c.date}T00:00:00Z`) + c.minutes * 60000);
  }
  return ms;
}

const dayName = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "") && !Number.isNaN(Date.parse(`${d}T12:00:00Z`));

// "9am and 6.30pm" -> { times: ["09:00", "18:30"] }. bare: a number with
// neither am, pm nor minutes, which could mean either half of the day.
export function parseTimes(raw) {
  const times = new Set();
  let bare = false;
  for (const [, h, m, half] of String(raw).toLowerCase().matchAll(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.?|p\.m\.?)?(?![\w:])/g)) {
    let hour = Number(h);
    const min = Number(m || 0);
    if (!half && m === undefined) { bare = true; continue; }
    if (min > 59 || hour > 23 || (half && (hour < 1 || hour > 12))) { bare = true; continue; }
    if (half) hour = (hour % 12) + (half[0] === "p" ? 12 : 0);
    times.add(`${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`);
  }
  return { times: [...times].sort(), bare };
}

const spokenTime = (t) => {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}${h < 12 ? "am" : "pm"}`;
};
const spokenTimes = (times) => times.map(spokenTime).join(" and ");
const spokenZone = (tz) => `${tz.split("/").pop().replace(/_/g, " ")} time`;

// The moment of the nudge time that has just come round, or null. last is when
// nudges last went (or the times were last changed), so none goes twice.
export function dueSlot({ times, tz, last }, ms) {
  const { minutes } = localClock(tz, ms);
  for (const t of times) {
    const [h, m] = t.split(":").map(Number);
    const late = (minutes - (h * 60 + m) + 1440) % 1440;
    const slot = Math.floor(ms / 60000) * 60000 - late * 60000;
    if (late < LATE_MINUTES && slot > last) return slot;
  }
  return null;
}

async function schedule(env) {
  return {
    times: ((await getSetting(env, "nudge_times")) || env.NUDGE_TIMES || "09:00,18:00").split(","),
    tz: (await getSetting(env, "nudge_tz")) || env.NUDGE_TZ || "Europe/London",
    off: (await getSetting(env, "nudge_off")) === "1",
    last: Number(await getSetting(env, "nudge_last_ms")) || 0,
  };
}

// ---------- which jobs, in what order ----------

// Up to five, most urgent first: a deadline (soonest first), then urgent, then
// the longest wait. A deadline does not wait 48 hours. Once the owner has been
// asked about dropping a job it stays quiet, except once on its deadline day.
export function pick(jobs, tz, ms) {
  const today = localClock(tz, ms).date;
  const sec = ms / 1000;
  const due = (j) => (validDate(j.deadline) ? j.deadline : null);
  return jobs
    .filter((j) => {
      if (j.status !== "waiting" || j.test || (j.snooze_until && j.snooze_until > sec)) return false;
      if (j.asked_drop) return due(j) === today && localClock(tz, (j.last_nudge || 0) * 1000).date !== today;
      return !!due(j) || sec - j.waiting_since >= WAIT_SECONDS;
    })
    .sort((a, b) => (due(a) || "9999").localeCompare(due(b) || "9999") || b.urgent - a.urgent || a.waiting_since - b.waiting_since)
    .slice(0, MAX_AT_ONCE);
}

// ---------- what must never be in a chat ----------

const luhn = (digits) => [...digits].reverse().reduce((sum, d, i) => {
  const n = Number(d) * (i % 2 ? 2 : 1);
  return sum + (n > 9 ? n - 9 : n);
}, 0) % 10 === 0;

// Passwords, keys and bank details. Used on nudges and on what the owner says.
export function looksSecret(text) {
  const s = String(text || "");
  if (/\b(pass(word|code|phrase)|pin|secret|api key|token|cvv|cvc)\b\s*(number|code)?\s*(is|:|=)\s*(?!(needed|wrong|missing|not|expired|set|in|on|ready|working|broken|being|still|too|now|the|to|a|for|correct|fine|saved)\b)\S+/i.test(s)) return true;
  if (/\b(log ?in|user ?name)\b[^\n]{1,60}?(\/|\bpassword\b)\s*\S*\d/i.test(s) || /\b(wi-?fi|door|alarm|safe|gate|entry)\s+(code|key|password)\s*(is|:|=)\s*\S*\d/i.test(s)) return true;
  if (/\b(sk|pk|rk)[-_](live|test|ant|proj)[-_]\w+|\bgh[pousr]_\w{20,}|\bgithub_pat_\w+|\bAKIA[A-Z0-9]{12,}|\bxox[abprs]-\w+|\bdp\.(st|pt|ct)\.\w+|\b\d{8,10}:[\w-]{30,}|\beyJ[\w-]{10,}\.[\w-]{10,}|-----BEGIN/.test(s)) return true;
  if (/\b\d{2}[- ]\d{2}[- ]\d{2}\b[\s\S]{0,40}\b\d{8}\b|\b(account|acct|a\/c)\b\D{0,20}\b\d{8}\b/i.test(s)) return true;
  if (/\b[A-Z]{2}\d{2} ?[A-Z0-9]{4} ?[A-Z0-9]{4} ?[A-Z0-9]{2,4}/.test(s)) return true;
  return [...s.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)].some((m) => luhn(m[0].replace(/\D/g, "")));
}

const HEALTH = /\b(diagnos\w*|prescri\w*|medication|medicines?|dosage|blood (test|pressure|result)s?|test results?|biopsy|scan results?|symptoms?|surgery|hospital|patients?|hormones?|HRT|antidepressants?|cancer|pregnan\w*|therapist|mental health|medical (record|history|report)s?|nhs number)\b/i;

// The projects are told to leave these out. This is the net under them: the
// nudge still arrives, but only says that something is waiting.
export const tooPrivate = (text) => looksSecret(text) || HEALTH.test(String(text || ""));

// ---------- the message ----------

export function waited(seconds) {
  const hours = Math.floor(seconds / 3600);
  if (hours < 1) return "less than an hour";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${Math.floor(hours / 24)} days`;
}

function dueLine(deadline, tz, ms) {
  if (!validDate(deadline)) return "";
  const today = localClock(tz, ms).date;
  if (deadline < today) return `Was due ${dayName(deadline)}`;
  if (deadline === today) return "Due today";
  return deadline === addDays(today, 1) ? "Due tomorrow" : `Due ${dayName(deadline)}`;
}

const isThread = (url) => /^https:\/\/claude\.ai\/[^\s]+$/.test(url || "");

export function render(job, name, tz, ms) {
  const hidden = tooPrivate(job.need);
  const need = hidden ? "Something here needs you. The details look private, so open the project to see them." : String(job.need).slice(0, 600);
  const due = dueLine(job.deadline, tz, ms);
  const asking = !job.test && job.nudges >= ASK_AFTER && !job.asked_drop;
  const lines = [
    `${job.test ? "🧪 Test nudge · " : "👋 "}<b>${esc(name)}</b>`,
    "",
    esc(need),
    "",
    `<i>${due ? `${due} · ` : ""}Waiting ${waited(ms / 1000 - job.waiting_since)}</i>`,
  ];
  if (job.yes_in_project) lines.push("<i>This one needs your yes in the project itself.</i>");
  if (asking) lines.push("", `<b>I have asked ${ASK_AFTER} times. Do you want to drop it?</b>`, "If you do not answer, I will stop asking.");
  const b = (text, act) => ({ text, callback_data: `nd:${act}:${job.id}` });
  const rows = asking
    ? [[b("Drop it", "x"), b("Keep asking", "k")], [b("Done", "d"), b("Next week", "w")]]
    : [[b("Done", "d"), b("Tomorrow", "t")], [b("Next week", "w"), b("Drop it", "x")]];
  if (isThread(job.link)) rows.unshift([{ text: "Open the thread", url: job.link }]);
  return { html: lines.join("\n"), rows, asking };
}

// ---------- sending ----------

async function sendJob(env, chatId, job, tz, ms, count) {
  const { html, rows, asking } = render(job, job.name, tz, ms);
  const m = await tg.send(env, chatId, html, rows);
  await env.NUDGES.batch([
    env.NUDGES.prepare("INSERT OR REPLACE INTO sent (message_id, job_id) VALUES (?, ?)").bind(m.message_id, job.id),
    env.NUDGES.prepare(`UPDATE jobs SET nudges = nudges + ${count || job.test ? 1 : 0}, asked_drop = MAX(asked_drop, ?), last_nudge = ? WHERE id = ?`).bind(asking && count ? 1 : 0, Math.floor(ms / 1000), job.id),
  ]);
}

const OPEN_JOBS = "SELECT j.*, p.name FROM jobs j JOIN projects p ON p.slug = j.project WHERE j.status = 'waiting'";

// Called on every cron run, for the owner. Returns how many went.
export async function sendNudges(env, chatId, ms = Date.now(), { force = false, count = true } = {}) {
  if (!env.NUDGES) return 0;
  const s = await schedule(env);
  const jobs = await all(env, OPEN_JOBS);
  const batch = jobs.filter((j) => j.test && !j.nudges);
  if (force || (!s.off && dueSlot(s, ms))) {
    // Claimed before sending: a failure half way must not repeat the rest
    // every five minutes. What was missed goes at the next time.
    if (!force) await setSetting(env, "nudge_last_ms", ms);
    batch.push(...pick(jobs, s.tz, ms));
  }
  let n = 0;
  for (const job of batch) {
    try {
      await sendJob(env, chatId, job, s.tz, ms, count);
      n++;
    } catch (e) {
      console.error("nudge", job.id, e.message);
    }
  }
  return n;
}

// ---------- buttons ----------

const jobById = (env, id) => one(env, "SELECT j.*, p.name FROM jobs j JOIN projects p ON p.slug = j.project WHERE j.id = ?", id);
const projects = (env) => all(env, "SELECT id, slug, name FROM projects ORDER BY name");

const UNDO = (id) => [[{ text: "Undo", callback_data: `nd:u:${id}` }]];

// Done, Drop it, Keep asking, Tomorrow or Next week, tapped or typed.
// Returns { line, toast, rows }: what to say and any buttons to leave.
async function act(env, job, what) {
  const id = job.id;
  const already = { done: "Already marked done.", dropped: "Already dropped." }[job.status] || "Already dealt with.";
  if (job.status !== "waiting") {
    const open = await one(env, "SELECT 1 FROM answers WHERE job_id = ? AND kind IN ('done', 'dropped') AND taken_at IS NULL", id);
    return { line: already, toast: already, rows: open ? UNDO(id) : [] };
  }
  if (what === "d" || what === "x") {
    const status = what === "d" ? "done" : "dropped";
    // One tap counts once, however fast the second comes.
    const took = await run(env, "UPDATE jobs SET status = ?, nudges = 0, asked_drop = 0 WHERE id = ? AND status = 'waiting'", status, id);
    if (took.meta.changes) await run(env, "INSERT INTO answers (project, job_id, kind) VALUES (?, ?, ?)", job.project, id, status);
    const word = what === "d" ? "Done" : "Dropped";
    return { line: `${what === "d" ? "✅" : "🗑"} ${word}. The project will see that at its next check.`, toast: word, rows: UNDO(id) };
  }
  if (what === "k") {
    await run(env, "UPDATE jobs SET nudges = 0, asked_drop = 0 WHERE id = ?", id);
    return { line: "👍 I will keep asking.", toast: "OK", rows: [] };
  }
  const { tz } = await schedule(env);
  const c = localClock(tz, Date.now());
  if (job.test) return { line: `⏰ That button works. A real nudge would come back ${what === "t" ? "tomorrow" : "on Monday"}.`, toast: "OK", rows: render(job, job.name, tz, Date.now()).rows };
  let day = addDays(c.date, what === "t" ? 1 : (8 - c.weekday) % 7 || 7); // tomorrow, or next Monday
  let why = "";
  if (validDate(job.deadline) && job.deadline > c.date && job.deadline < day) {
    day = job.deadline;
    why = ", the day it is due";
  }
  await run(env, "UPDATE jobs SET snooze_until = ?, nudges = 0, asked_drop = 0 WHERE id = ?", Math.floor(startOfDay(tz, day) / 1000), id);
  return { line: `⏰ I will ask again on ${dayName(day)}${why}.`, toast: "OK", rows: [] };
}

// nd:<action>:<job>, and ni:<project, 0 or c>:<idea> for a choice of project.
export async function onNudgeTap(env, chatId, cb) {
  const [kind, what, rawId] = cb.data.split(":");
  const id = Number(rawId);
  const msgId = cb.message.message_id;
  if (kind === "ni") return pickProject(env, chatId, cb, what, id);

  const job = await jobById(env, id);
  if (!job) return tg.answer(env, cb.id, "That job has gone");
  if (what === "u") {
    // Undo works until the project has collected it.
    if (job.status === "waiting") return tg.answer(env, cb.id, "Already undone");
    const gone = await run(env, "DELETE FROM answers WHERE job_id = ? AND kind IN ('done', 'dropped') AND taken_at IS NULL", id);
    if (!gone.meta.changes) return tg.answer(env, cb.id, "Too late to undo: the project has already picked it up");
    await run(env, "UPDATE jobs SET status = 'waiting', nudges = test WHERE id = ? AND status IN ('done', 'dropped')", id);
    const { tz } = await schedule(env);
    const again = render({ ...job, nudges: 0, asked_drop: 0 }, job.name, tz, Date.now());
    await tg.edit(env, chatId, msgId, again.html, again.rows);
    return tg.answer(env, cb.id, "Undone");
  }
  if (!"dxktw".includes(what)) return tg.answer(env, cb.id, "Not sure what that was");
  const { line, toast, rows } = await act(env, job, what);
  const need = tooPrivate(job.need) ? "The details are in the project." : String(job.need).slice(0, 600);
  await tg.edit(env, chatId, msgId, `<b>${esc(job.name)}</b>\n\n${esc(need)}\n\n<b>${line}</b>`, rows);
  return tg.answer(env, cb.id, toast);
}

// ---------- replies and ideas ----------

const quote = (text) => `"${esc(text.length > 200 ? `${text.slice(0, 200)}…` : text)}"`;
const SECRET_REPLY = "⚠️ Not saved: that looks like a password, key or bank detail. Please delete it from this chat, and put it where it belongs instead.";

// What was typed, or what was said. Returns null after explaining itself.
async function wordsOf(env, chatId, m) {
  if (m.text) return { text: m.text.trim().slice(0, MAX_TEXT), voice: 0 };
  const no = async (why) => {
    await tg.send(env, chatId, `Not saved: ${why}`);
    return null;
  };
  if (!m.voice) return no("I can only take text or a voice note.");
  if (!env.AI) return no("I cannot listen to voice notes here. Please type it instead.");
  if (m.voice.duration > MAX_VOICE_SECONDS) return no("that voice note is over ten minutes. Please send a shorter one.");
  try {
    const audio = Buffer.from(await tg.download(env, m.voice.file_id)).toString("base64");
    const names = (await projects(env)).map((p) => p.name).join(", ");
    const res = await env.AI.run(WHISPER, { audio, language: "en", vad_filter: true, initial_prompt: `Project names: ${names}.` });
    const text = String(res?.text || "").trim().slice(0, MAX_TEXT);
    return text ? { text, voice: 1 } : no("I could not hear any words in that. Try again, or type it.");
  } catch (e) {
    console.error("voice", e.message);
    return no("I could not make out that voice note. Please type it instead.");
  }
}

// A reply that is only the words on a button does what the button does.
const BUTTON_WORDS = [
  [/^(done|all done|i['’]?ve done (it|that)|finished)$/, "d"],
  [/^(drop( it| this)?|forget it)$/, "x"],
  [/^((ask|remind) me )?(again )?tomorrow$/, "t"],
  [/^((ask|remind) me )?(again )?next week$/, "w"],
];
const plain = (text) => String(text).toLowerCase().replace(/[.!?,]+/g, " ").replace(/\bplease\b/g, " ").replace(/\s+/g, " ").trim();

async function saveReply(env, chatId, job, m) {
  const said = await wordsOf(env, chatId, m);
  if (!said) return;
  const button = job.status === "waiting" && BUTTON_WORDS.find(([re]) => re.test(plain(said.text)))?.[1];
  if (button) {
    const { line, rows } = await act(env, job, button);
    const told = await tg.send(env, chatId, `<b>${esc(job.name)}</b>: ${line}`, rows);
    return run(env, "INSERT OR REPLACE INTO sent (message_id, job_id) VALUES (?, ?)", told.message_id, job.id);
  }
  if (looksSecret(said.text)) return tg.send(env, chatId, SECRET_REPLY);
  await env.NUDGES.batch([
    env.NUDGES.prepare("INSERT INTO answers (project, job_id, kind, text, voice) VALUES (?, ?, 'reply', ?, ?)").bind(job.project, job.id, said.text, said.voice),
    // One that needs a yes in the project is still waiting for it after a reply.
    env.NUDGES.prepare("UPDATE jobs SET status = CASE WHEN yes_in_project THEN status ELSE 'answered' END, nudges = 0, asked_drop = 0 WHERE id = ? AND status = 'waiting'").bind(job.id),
  ]);
  const yes = job.yes_in_project ? " It still needs your yes in the project." : "";
  const sent = await tg.send(env, chatId, `💾 Saved for <b>${esc(job.name)}</b>: ${quote(said.text)}${yes}`);
  // Replying to the confirmation adds to the same job.
  await run(env, "INSERT OR REPLACE INTO sent (message_id, job_id) VALUES (?, ?)", sent.message_id, job.id);
}

const squash = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

// "Garden App: add a pond" -> { project, idea }. The name must come first. A
// slip or two is allowed, as a voice note rarely spells a name the same way.
// Two names that fit equally well is not a match: the owner is asked.
export function matchProject(text, list) {
  const words = [...String(text).matchAll(/\S+/g)];
  let best = null, tied = false;
  for (const p of list) {
    const name = squash(p.name);
    if (!name) continue;
    for (let n = 1; n <= Math.min(words.length, 6); n++) {
      const end = words[n - 1].index + words[n - 1][0].length;
      const d = distance(squash(text.slice(0, end)), name);
      if (d > Math.floor(name.length / 5)) continue;
      const idea = text.slice(end).replace(/^[\s:,.;–—-]+/, "").trim();
      if (!idea) continue;
      if (!best || d < best.d || (d === best.d && name.length > best.len)) {
        if (!best || best.project !== p) tied = false;
        best = { project: p, idea, d, len: name.length };
      } else if (d === best.d && best.project !== p && name.length === best.len) tied = true;
    }
  }
  if (best && /^(and|&)\s/i.test(best.idea)) return null; // two projects named: ask
  if (!best) {
    // "Garden: add a pond" when only one name starts that way.
    const [, short, idea] = String(text).match(/^([^:]{3,40}):\s*(\S[\s\S]*)$/) || [];
    const fits = short && squash(short).length > 2 ? list.filter((p) => squash(p.name).startsWith(squash(short))) : [];
    if (fits.length === 1) return { project: fits[0], idea: idea.trim() };
  }
  return best && !tied ? { project: best.project, idea: best.idea } : null;
}

const chooser = (list, ideaId) => {
  const buttons = list.map((p) => ({ text: p.name.slice(0, 40), callback_data: `ni:${p.id}:${ideaId}` }));
  const rows = [];
  while (buttons.length) rows.push(buttons.splice(0, 2));
  return [...rows, [{ text: "Not an idea, forget it", callback_data: `ni:0:${ideaId}` }]];
};

async function saveIdea(env, chatId, m) {
  const list = await projects(env);
  if (!list.length) return tg.send(env, chatId, "No projects have joined Nudges yet, so I have nowhere to save that. /help shows what I can do.");
  const said = await wordsOf(env, chatId, m);
  if (!said) return;
  if (looksSecret(said.text)) return tg.send(env, chatId, SECRET_REPLY);
  // A project's name on its own answers "Which project is this idea for?".
  const named = list.find((p) => distance(squash(said.text), squash(p.name)) <= Math.floor(squash(p.name).length / 5));
  const pending = named && (await one(env, "SELECT * FROM answers WHERE kind = 'idea' AND project IS NULL ORDER BY id DESC LIMIT 1"));
  if (pending) {
    await run(env, "UPDATE answers SET project = ? WHERE id = ?", named.slug, pending.id);
    return tg.send(env, chatId, `💡 New idea saved for <b>${esc(named.name)}</b>: ${quote(pending.text)}`, [[{ text: "Wrong project", callback_data: `ni:c:${pending.id}` }]]);
  }
  // Words forwarded from someone else are never filed without a tap.
  const hit = m.forward_origin ? null : matchProject(said.text, list);
  const saved = await one(env, "INSERT INTO answers (project, kind, text, voice) VALUES (?, 'idea', ?, ?) RETURNING id", hit?.project.slug ?? null, hit?.idea ?? said.text, said.voice);
  if (!hit) return tg.send(env, chatId, `Which project is this idea for?\n\n${quote(said.text)}`, chooser(list, saved.id));
  return tg.send(env, chatId, `💡 New idea saved for <b>${esc(hit.project.name)}</b>: ${quote(hit.idea)}`, [[{ text: "Wrong project", callback_data: `ni:c:${saved.id}` }]]);
}

async function pickProject(env, chatId, cb, choice, ideaId) {
  const msgId = cb.message.message_id;
  const idea = await one(env, "SELECT * FROM answers WHERE id = ? AND kind = 'idea' AND taken_at IS NULL", ideaId);
  if (!idea) return tg.answer(env, cb.id, "Too late to change: it has already been picked up or forgotten");
  if (choice === "c") {
    await run(env, "UPDATE answers SET project = NULL WHERE id = ? AND taken_at IS NULL", ideaId);
    await tg.edit(env, chatId, msgId, `Which project is this idea for?\n\n${quote(idea.text)}`, chooser(await projects(env), ideaId));
    return tg.answer(env, cb.id, "Pick one");
  }
  if (choice === "0") {
    await run(env, "DELETE FROM answers WHERE id = ? AND taken_at IS NULL", ideaId);
    await tg.edit(env, chatId, msgId, "Forgotten. Nothing was saved.");
    return tg.answer(env, cb.id, "Forgotten");
  }
  const p = await one(env, "SELECT * FROM projects WHERE id = ?", Number(choice));
  if (!p) return tg.answer(env, cb.id, "That project has gone");
  await run(env, "UPDATE answers SET project = ? WHERE id = ? AND taken_at IS NULL", p.slug, ideaId);
  await tg.edit(env, chatId, msgId, `💡 New idea saved for <b>${esc(p.name)}</b>: ${quote(idea.text)}`, [[{ text: "Wrong project", callback_data: `ni:c:${ideaId}` }]]);
  return tg.answer(env, cb.id, "Saved");
}

// ---------- changing the times ----------

// The times or place the owner is asking for, or null when the message is not
// about nudge times at all. { times?, tz?, problem? }
export function parseSettings(text) {
  const s = String(text || "").trim();
  const place = s.match(/^(?:i['’]?m|i am|we['’]?re|we are)\s+(?:now\s+|back\s+)*in\s+(.{2,40})$/i)?.[1];
  if (place) {
    const tz = findZone(place);
    return tz ? { tz } : null; // "I'm in two minds" is not a place
  }
  if (!s.startsWith("/") && /[a-z]\s*:/i.test(s)) return null; // "Nudges app: an idea"
  if (/^(?:please\s+)?(?:(?:stop|pause)|(?:turn|switch) off)\s+(?:my |the |sending )*nudges$/i.test(plain(s))) return { off: true };
  const about = s.match(/^(?:\/nudges?\b|(?:please\s+)?(?:(?:change|set|move|send|make|turn|switch|pause|stop)\s+)?(?:my\s+|the\s+)?(?:nudges?|nudge times?|time ?zone|times?)\b(?:\s+me\b)?|remind me\b(?=.*\d))\s*(.*)$/is);
  if (!about) return null;
  const rest = about[1].replace(/^(?:(?:times?|time ?zone|to|at|for|is|are|me|in)\b\s*)+/i, "").replace(/\b(\d{2})(\d{2})\b/g, "$1:$2").trim();
  if (/^(off|stop|pause|paused)$/i.test(plain(rest))) return { off: true };
  if (/^(on|start|resume)$/i.test(plain(rest))) return { off: false };
  const { times, bare } = parseTimes(rest);
  const where = rest
    .replace(/\b\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|a\.m\.?|p\.m\.?)?(?![\w:])/gi, " ")
    .replace(/\b(?:and|at|in|to|the|time ?zone|time|please|every day|daily|from now on)\b|[,&.]/gi, " ")
    .replace(/\s+/g, " ").trim();
  const tz = where ? findZone(where) : null;
  // A sentence that only begins like one of these is an idea, not a setting.
  if (!s.startsWith("/") && !tz && where.split(" ").length > (/time ?zone/i.test(s) ? 4 : 2)) return null;
  if (!s.startsWith("/") && !/nudge|time ?zone/i.test(s) && !times.length && !bare) return null;
  if (bare) return { problem: "Say am or pm for each time, like: nudges 9am 6pm" };
  if (where && !tz) return { problem: `I do not know the time zone for "${where}". Try the nearest big city, like: nudges London` };
  if (times.length > 4) return { problem: "Four times a day is the most I can do." };
  return { ...(times.length ? { times } : {}), ...(tz ? { tz } : {}) };
}

// Whether a few typed words are about nudges or an idea for a project, so that
// they are not taken for something else (src/photos.js).
export const meansNudges = async (env, text) =>
  /^nudges?\b|^what('|’)?s waiting/i.test(text) || !!parseSettings(text) || !!matchProject(text, await projects(env)) || (await projects(env)).some((p) => squash(p.name) === squash(text));

async function onSettings(env, chatId, want) {
  if (want.problem) return tg.send(env, chatId, esc(want.problem));
  if (want.off !== undefined) {
    await setSetting(env, "nudge_off", want.off ? 1 : 0);
    await setSetting(env, "nudge_last_ms", Date.now());
    if (want.off) return tg.send(env, chatId, "⏸ Nudges are paused. Send <b>nudges on</b> to start them again. /nudges still shows what is waiting.");
  }
  if (want.times) await setSetting(env, "nudge_times", want.times.join(","));
  if (want.tz) await setSetting(env, "nudge_tz", want.tz);
  if (want.times || want.tz || want.off === false) {
    // From here on: a time already past today does not go off at once.
    await setSetting(env, "nudge_last_ms", Date.now());
    await setSetting(env, "nudge_off", 0);
    const s = await schedule(env);
    return tg.send(env, chatId, `⏰ Saved. Nudges come at <b>${spokenTimes(s.times)}</b>, ${esc(spokenZone(s.tz))}.`);
  }
  return overview(env, chatId);
}

async function overview(env, chatId) {
  const s = await schedule(env);
  const ms = Date.now();
  const jobs = (await all(env, `${OPEN_JOBS} ORDER BY p.name, j.waiting_since`)).filter((j) => !j.test);
  const lines = [s.off ? "⏸ <b>Nudges</b> are paused. Send <b>nudges on</b> to start them again." : `👋 <b>Nudges</b> come at ${spokenTimes(s.times)}, ${esc(spokenZone(s.tz))}.`, ""];
  if (!jobs.length) lines.push("Nothing is waiting on you.");
  else lines.push(`<b>Waiting on you: ${jobs.length}</b>`);
  for (const j of jobs.slice(0, 20)) {
    const need = tooPrivate(j.need) ? "details are in the project" : String(j.need).slice(0, 120);
    const later = j.snooze_until && j.snooze_until > ms / 1000 ? `, asking again ${dayName(localClock(s.tz, j.snooze_until * 1000).date)}` : "";
    const due = dueLine(j.deadline, s.tz, ms);
    lines.push(`• <b>${esc(j.name)}</b>: ${esc(need)} <i>(${waited(ms / 1000 - j.waiting_since)}${due ? `, ${due.toLowerCase()}` : ""}${later})</i>`);
  }
  if (jobs.length > 20) lines.push(`…and ${jobs.length - 20} more.`);
  lines.push("", "To change them: <b>nudges 8am 7pm</b>, or <b>nudges London</b>.", "To pause them: <b>nudges off</b>. To see what is due now: <b>/nudges now</b>.");
  await tg.send(env, chatId, lines.join("\n"));
  // Ideas still without a project would otherwise be forgotten.
  const loose = await all(env, "SELECT id, text FROM answers WHERE kind = 'idea' AND project IS NULL ORDER BY id DESC LIMIT 3");
  for (const i of loose) await tg.send(env, chatId, `Which project is this idea for?\n\n${quote(i.text)}`, chooser(await projects(env), i.id));
}

// ---------- the way in ----------

// Everything the owner sends that might be for Nudges. Returns true when it
// was dealt with. drafting: an email reply or forward is waiting for typed text.
export async function onNudgeMessage(env, chatId, m, { drafting = false } = {}) {
  if (!env.NUDGES) return false;
  // A private chat has one other person in it. Checked all the same.
  if (m.from && String(m.from.id) !== String(chatId)) return false;
  const text = (m.text || "").trim();

  // A Reply to a nudge comes first, whatever else is going on.
  const to = m.reply_to_message?.message_id;
  if (to && !text.startsWith("/")) {
    const row = await one(env, "SELECT job_id FROM sent WHERE message_id = ?", to);
    const job = row && (await jobById(env, row.job_id));
    if (job) {
      await saveReply(env, chatId, job, m);
      return true;
    }
  }
  if (/^\/nudges?\s+now$/i.test(text)) {
    if (!(await sendNudges(env, chatId, Date.now(), { force: true, count: false }))) await tg.send(env, chatId, "Nothing is due for a nudge now.");
    return true;
  }
  if (/^\/nudges?\b/i.test(text)) {
    await onSettings(env, chatId, parseSettings(text));
    return true;
  }
  if (text.startsWith("/")) return false;
  const small = plain(text);
  if (!drafting && !m.forward_origin) {
    if (/^(what['’]?s|what is) (waiting|outstanding|due|left)( on me| for me)?$|^nudges?$|^where are we$/.test(small)) {
      await overview(env, chatId);
      return true;
    }
    if (/^(help|hello|hi|hey|status|menu)$/.test(small)) return false; // the help text
    if (/^(what can you do|how (do|does|can) (i|this|it|you)\b.*)$/.test(small)) return false;
    if (/^(ok|okay|thanks|thank you|thx|great|yes|no|cool|👍|good (morning|evening|night)|never ?mind)$/.test(small) && !to) {
      await tg.send(env, chatId, "👍 To answer a nudge, use Telegram's Reply on it, so I know which one you mean.");
      return true;
    }
    if (!to && BUTTON_WORDS.some(([re]) => re.test(small))) {
      await tg.send(env, chatId, "Which nudge do you mean? Tap the button under it, or use Telegram's Reply on it and say that again.");
      return true;
    }
    // Times or a place, but not in words parseSettings is sure of.
    if (!to && !parseSettings(text) && !matchProject(text, await projects(env)) && (/^(and |at |\d{1,2}([:.]\d\d)? ?(am|pm) ?)+$/.test(small) || /\b(send|change|move|turn) (them|it|these|nudges|the times?|to)\b/.test(small))) {
      await tg.send(env, chatId, "To change when nudges come, send <b>nudges 8am 7pm</b>, or <b>nudges London</b>. To pause or restart them, send <b>nudges off</b> or <b>nudges on</b>. If that was an idea, start it with the project's name.");
      return true;
    }
    if (/^(stop|pause|undo|cancel)$/.test(small) && !to) {
      await tg.send(env, chatId, "To pause nudges, send <b>nudges off</b>. To undo a Done or Drop it, tap Undo under that nudge.");
      return true;
    }
  }
  if (drafting) {
    if (text || !m.voice) return false; // typed words belong to the email
    await tg.send(env, chatId, "You are part way through an email. Type that first, or send /cancel, then send the voice note again.");
    return true;
  }
  const naming = to && text && (await projects(env)).some((p) => squash(p.name) === squash(text));
  if (to && !naming) {
    await tg.send(env, chatId, "That message is not a nudge, so I have not saved your reply. To send an idea, type it without using Reply. For an email, tap ↩️ Reply under it in Triage.");
    return true;
  }
  if (!text && !m.voice) return false;
  const want = text && !m.forward_origin ? parseSettings(text) : null;
  if (want) await onSettings(env, chatId, want);
  else await saveIdea(env, chatId, m);
  return true;
}
