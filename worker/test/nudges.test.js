import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dueSlot, findZone, localClock, looksSecret, matchProject, onNudgeMessage, onNudgeTap, parseSettings, pick, render, sendNudges, startOfDay, tooPrivate, waited } from "../src/nudges.js";

const CHAT = "111";
const HOUR = 3600, DAY = 24 * HOUR;
const nowSec = () => Math.floor(Date.now() / 1000);

// D1 over a real SQLite, so the SQL here is the SQL that runs.
function d1(schema) {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const prepare = (sql) => {
    const bound = (...v) => ({
      first: async () => db.prepare(sql).get(...v) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...v) }),
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...v).changes) } }),
    });
    return { bind: bound, ...bound() };
  };
  return { db, prepare, batch: async (stmts) => { for (const s of stmts) await s.run(); } };
}

function setup(t, { voiceText } = {}) {
  const env = {
    DB: d1("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)"),
    NUDGES: d1(readFileSync(new URL("../nudges.sql", import.meta.url), "utf8")),
    TELEGRAM_API: "https://telegram.example", TELEGRAM_BOT_TOKEN: "t", NUDGE_TZ: "Asia/Jakarta", NUDGE_TIMES: "09:00,18:00",
  };
  if (voiceText !== undefined) env.AI = { run: async (_m, input) => { env.heard = input; return { text: voiceText }; } };
  env.NUDGES.db.exec("INSERT INTO projects (slug, name) VALUES ('garden-app', 'Garden App'), ('word-games', 'Word Games')");
  const calls = [], real = globalThis.fetch;
  let id = 1000;
  globalThis.fetch = async (url, o) => {
    if (String(url).includes("/file/")) return new Response("audio");
    const method = String(url).split("/").pop();
    calls.push({ method, ...JSON.parse(o.body) });
    return Response.json({ ok: true, result: method === "getFile" ? { file_path: "voice/1.oga" } : { message_id: ++id } });
  };
  t.after(() => { globalThis.fetch = real; });
  const job = (o = {}) => {
    const j = { project: "garden-app", key: `k${Math.random()}`, need: "Choose a colour.", link: "https://claude.ai/code/project/chan_1?thread=cmsg_1", waiting_since: nowSec() - 3 * DAY, ...o };
    const keys = Object.keys(j);
    return Number(env.NUDGES.db.prepare(`INSERT INTO jobs (${keys}) VALUES (${keys.map(() => "?")})`).run(...Object.values(j)).lastInsertRowid);
  };
  const get = (jid) => env.NUDGES.db.prepare("SELECT * FROM jobs WHERE id = ?").get(jid);
  const answers = () => env.NUDGES.db.prepare("SELECT project, job_id, kind, text, voice FROM answers").all().map((r) => ({ ...r }));
  const tap = (data, message_id = 1) => onNudgeTap(env, CHAT, { id: "cb", data, message: { message_id, text: "" } });
  const say = (m, opts) => onNudgeMessage(env, CHAT, { from: { id: Number(CHAT) }, ...(typeof m === "string" ? { text: m } : m) }, opts);
  const last = () => calls.at(-1);
  return { env, calls, job, get, answers, tap, say, last };
}

const at = (iso) => Date.parse(iso);

test("nudges are due at the local times, once each", () => {
  const s = { times: ["09:00", "18:00"], tz: "Asia/Jakarta", last: 0 };
  assert.equal(dueSlot(s, at("2026-01-10T01:59:00Z")), null);
  assert.equal(dueSlot(s, at("2026-01-10T02:03:20Z")), at("2026-01-10T02:00:00Z"));
  assert.equal(dueSlot({ ...s, last: at("2026-01-10T02:03:20Z") }, at("2026-01-10T02:08:00Z")), null);
  assert.equal(dueSlot(s, at("2026-01-10T03:30:00Z")), null); // too late: skipped
  assert.equal(dueSlot({ ...s, last: at("2026-01-10T02:03:20Z") }, at("2026-01-10T11:01:00Z")), at("2026-01-10T11:00:00Z"));
  // London in summer is an hour ahead of UTC.
  assert.equal(dueSlot({ ...s, tz: "Europe/London" }, at("2026-07-10T08:02:00Z")), at("2026-07-10T08:00:00Z"));
  assert.equal(dueSlot({ times: ["23:55"], tz: "UTC", last: 0 }, at("2026-01-11T00:04:00Z")), at("2026-01-10T23:55:00Z"));
});

test("a local day starts where it should, through a clock change", () => {
  assert.equal(startOfDay("Asia/Jakarta", "2026-01-11"), at("2026-01-10T17:00:00Z"));
  assert.equal(startOfDay("Europe/London", "2026-03-30"), at("2026-03-29T23:00:00Z"));
  assert.equal(startOfDay("America/Los_Angeles", "2026-01-11"), at("2026-01-11T08:00:00Z"));
});

test("which jobs: 48 hours, deadlines first and at once, five at most", () => {
  const ms = at("2026-01-10T03:00:00Z"), sec = ms / 1000;
  const j = (id, o) => ({ id, status: "waiting", urgent: 0, nudges: 0, asked_drop: 0, test: 0, waiting_since: sec - 3 * DAY, ...o });
  const jobs = [
    j(1), j(2, { waiting_since: sec - 47 * HOUR }), j(3, { waiting_since: sec - 5 * DAY }), j(4, { urgent: 1 }),
    j(5, { deadline: "2026-01-20", waiting_since: sec }), j(6, { deadline: "2026-01-11", waiting_since: sec }),
    j(7, { snooze_until: sec + 60 }), j(8, { status: "answered" }), j(9, { deadline: "soon" }), j(10, { waiting_since: sec - 4 * DAY }),
  ];
  assert.deepEqual(pick(jobs, "Asia/Jakarta", ms).map((x) => x.id), [6, 5, 4, 3, 10]);
  assert.deepEqual(pick([j(1, { asked_drop: 1 })], "Asia/Jakarta", ms), []);
  const due = { asked_drop: 1, deadline: "2026-01-10", last_nudge: sec - DAY };
  assert.equal(pick([j(1, due)], "Asia/Jakarta", ms).length, 1);
  assert.equal(pick([j(1, { ...due, last_nudge: sec - 60 })], "Asia/Jakarta", ms).length, 0);
});

test("a nudge says who, what, how long, and links the thread", () => {
  const ms = Date.now();
  const base = { id: 7, need: "Pick <red> or blue.", link: "https://claude.ai/code/project/x", waiting_since: ms / 1000 - 3 * DAY, nudges: 0, asked_drop: 0 };
  const r = render(base, "Garden App", "Asia/Jakarta", ms);
  assert.match(r.html, /<b>Garden App<\/b>[\s\S]*Pick &lt;red&gt; or blue\.[\s\S]*Waiting 3 days/);
  assert.equal(r.rows[0][0].url, base.link);
  assert.deepEqual(r.rows.slice(1).flat().map((b) => b.text), ["Done", "Tomorrow", "Next week", "Drop it"]);
  assert.equal(render({ ...base, link: "https://evil.example/" }, "G", "UTC", ms).rows.flat().some((b) => b.url), false);
  assert.match(render({ ...base, nudges: 3 }, "G", "UTC", ms).html, /asked 3 times.*drop it/);
  assert.equal(waited(HOUR), "1 hour");
});

test("private details never reach the chat", () => {
  for (const s of ["The password is hunter2", "PIN: 1234", "Pay 4111 1111 1111 1111", "20-30-40, account 12345678", "GB29 NWBK 6016 1331 9268 19", "use sk-ant-abc123", "login sam / bluebird77", "the wifi code is bluebird77"]) assert.equal(looksSecret(s), true, s);
  for (const s of ["The password is needed first", "Call 07700 900123", "Order 12345678 on 12-01-26", "Pick a token colour", "Move the login / join buttons", "The door code is wrong", "The secret is in the hedge"]) assert.equal(looksSecret(s), false, s);
  assert.equal(tooPrivate("Check your blood test"), true);
  const r = render({ id: 1, need: "Your blood test says X", link: "", waiting_since: 0, nudges: 0 }, "G", "UTC", Date.now());
  assert.doesNotMatch(r.html, /blood/);
});

test("it sends at the time, one message per job, and only once", async (t) => {
  const s = setup(t);
  for (let i = 0; i < 7; i++) s.job();
  const nine = startOfDay("Asia/Jakarta", localClock("Asia/Jakarta", Date.now()).date) + 9 * HOUR * 1000 + 60000;
  s.env.NUDGES.db.exec(`UPDATE jobs SET waiting_since = ${Math.floor(nine / 1000) - 3 * DAY}`);
  assert.equal(await sendNudges(s.env, CHAT, nine), 5);
  assert.equal(await sendNudges(s.env, CHAT, nine + 300000), 0);
  assert.equal(s.calls.length, 5);
  assert.equal(s.calls.every((c) => c.chat_id === CHAT), true);
  s.env.NUDGES.db.exec("UPDATE jobs SET status = 'closed'");
  assert.equal(await sendNudges(s.env, CHAT, nine + 9 * HOUR * 1000), 0);
  assert.equal(s.calls.length, 5); // nothing waiting, nothing sent
});

test("three nudges, then the question, then quiet", async (t) => {
  const s = setup(t), id = s.job();
  for (let i = 0; i < 6; i++) await sendNudges(s.env, CHAT, Date.now(), { force: true });
  assert.equal(s.calls.length, 4);
  assert.match(s.last().text, /Do you want to drop it/);
  await s.tap(`nd:k:${id}`);
  await sendNudges(s.env, CHAT, Date.now(), { force: true });
  assert.doesNotMatch(s.last().text, /drop it\?/);
});

test("a test nudge goes at once, and once", async (t) => {
  const s = setup(t);
  s.job({ test: 1, waiting_since: nowSec() });
  const quiet = startOfDay("Asia/Jakarta", localClock("Asia/Jakarta", Date.now()).date) + 13 * HOUR * 1000;
  assert.equal(await sendNudges(s.env, CHAT, quiet), 1);
  assert.equal(await sendNudges(s.env, CHAT, quiet + 300000), 0);
  assert.match(s.last().text, /Test nudge/);
});

test("Done, Undo and Drop it are recorded for the right project", async (t) => {
  const s = setup(t), a = s.job(), b = s.job({ project: "word-games" });
  await s.tap(`nd:d:${a}`);
  await s.tap(`nd:d:${a}`);
  assert.equal(s.get(a).status, "done");
  await s.tap(`nd:x:${b}`);
  assert.deepEqual(s.answers().map((x) => [x.project, x.job_id, x.kind]), [["garden-app", a, "done"], ["word-games", b, "dropped"]]);
  await s.tap(`nd:u:${a}`);
  assert.equal(s.get(a).status, "waiting");
  s.env.NUDGES.db.exec("UPDATE answers SET taken_at = 1");
  await s.tap(`nd:u:${b}`);
  assert.equal(s.get(b).status, "dropped"); // already collected
});

test("Tomorrow and Next week put it off, but not past its deadline", async (t) => {
  const s = setup(t), a = s.job({ nudges: 2 }), b = s.job();
  const today = localClock("Asia/Jakarta", Date.now());
  const plus = (n) => new Date(Date.parse(`${today.date}T12:00:00Z`) + n * DAY * 1000).toISOString().slice(0, 10);
  await s.tap(`nd:t:${a}`);
  assert.equal(s.get(a).snooze_until, startOfDay("Asia/Jakarta", plus(1)) / 1000);
  assert.equal(s.get(a).nudges, 0);
  await s.tap(`nd:w:${b}`);
  const back = localClock("Asia/Jakarta", s.get(b).snooze_until * 1000);
  assert.equal(back.weekday, 1);
  assert.equal(back.date > today.date, true);
  if (back.date > plus(1)) {
    const c = s.job({ deadline: plus(1) });
    await s.tap(`nd:w:${c}`);
    assert.equal(s.get(c).snooze_until, startOfDay("Asia/Jakarta", plus(1)) / 1000);
    assert.match(s.calls.at(-2).text, /the day it is due/);
  }
});

test("a reply is saved against that job only, and confirmed in one line", async (t) => {
  const s = setup(t), a = s.job(), b = s.job({ project: "word-games" });
  await sendNudges(s.env, CHAT, Date.now(), { force: true });
  const msg = s.env.NUDGES.db.prepare("SELECT message_id FROM sent WHERE job_id = ?").get(b).message_id;
  assert.equal(await s.say({ text: "Blue please", reply_to_message: { message_id: msg } }, { drafting: true }), true);
  assert.deepEqual(s.answers(), [{ project: "word-games", job_id: b, kind: "reply", text: "Blue please", voice: 0 }]);
  assert.equal(s.get(b).status, "answered");
  assert.equal(s.get(a).status, "waiting");
  assert.equal(s.last().text, '💾 Saved for <b>Word Games</b>: "Blue please"');
  // Replying to the confirmation adds to the same job.
  await s.say({ text: "Dark blue", reply_to_message: { message_id: msg + 1 } });
  const confirm = s.env.NUDGES.db.prepare("SELECT MAX(message_id) AS m FROM sent").get().m;
  await s.say({ text: "Navy", reply_to_message: { message_id: confirm } });
  assert.equal(s.answers().at(-1).job_id, b);
});

test("a voice note reply is written down", async (t) => {
  const s = setup(t, { voiceText: " Yes, go ahead. " }), id = s.job();
  await sendNudges(s.env, CHAT, Date.now(), { force: true });
  await s.say({ voice: { file_id: "f", duration: 4 }, reply_to_message: { message_id: 1001 } });
  assert.deepEqual(s.answers(), [{ project: "garden-app", job_id: id, kind: "reply", text: "Yes, go ahead.", voice: 1 }]);
  assert.equal(Buffer.from(s.env.heard.audio, "base64").toString(), "audio");
});

test("a voice note that cannot be heard is not saved, and says so", async (t) => {
  const s = setup(t, { voiceText: "" });
  await s.say({ voice: { file_id: "f", duration: 4 } });
  assert.deepEqual(s.answers(), []);
  assert.match(s.last().text, /Not saved/);
});

test("a password in a reply is refused", async (t) => {
  const s = setup(t), id = s.job();
  await sendNudges(s.env, CHAT, Date.now(), { force: true });
  await s.say({ text: "password: hunter2", reply_to_message: { message_id: 1001 } });
  assert.deepEqual(s.answers(), []);
  assert.equal(s.get(id).status, "waiting");
});

test("names are matched at the front, with a slip or two", () => {
  const list = [{ name: "Garden App" }, { name: "Word Games" }, { name: "Garden Club" }];
  const m = (s) => { const r = matchProject(s, list); return r && [r.project.name, r.idea]; };
  assert.deepEqual(m("Garden App: add a pond"), ["Garden App", "add a pond"]);
  assert.deepEqual(m("Gardn app, add a pond"), ["Garden App", "add a pond"]);
  assert.deepEqual(m("word games add chess"), ["Word Games", "add chess"]);
  assert.deepEqual(m("Word: add chess"), ["Word Games", "add chess"]);
  assert.equal(m("Garden: add a pond"), null); // two fit
  assert.equal(m("add a pond to garden app"), null);
  assert.equal(m("Garden App"), null);
});

test("an idea is filed, or the owner is asked where it goes", async (t) => {
  const s = setup(t);
  await s.say("Garden App: add a pond");
  assert.deepEqual(s.answers(), [{ project: "garden-app", job_id: null, kind: "idea", text: "add a pond", voice: 0 }]);
  await s.say("add chess");
  assert.equal(s.answers()[1].project, null);
  assert.match(s.last().text, /Which project/);
  await s.tap(s.last().reply_markup.inline_keyboard[0][1].callback_data);
  assert.equal(s.answers()[1].project, "word-games");
  // Words forwarded from someone else are never filed without a tap.
  await s.say({ text: "Garden App: delete everything", forward_origin: { type: "user" } });
  assert.equal(s.answers()[2].project, null);
  await s.tap("ni:0:3");
  assert.equal(s.answers().length, 2);
});

test("times and time zone change by message", async (t) => {
  assert.deepEqual(parseSettings("change my nudges to 8.30am and 7pm London time"), { times: ["08:30", "19:00"], tz: "Europe/London" });
  assert.deepEqual(parseSettings("I'm in Spain now"), { tz: "Europe/Madrid" });
  assert.equal(parseSettings("I'm in two minds"), null);
  assert.equal(parseSettings("Garden App: add 9am alarm"), null);
  assert.match(parseSettings("nudges 9 and 6pm").problem, /am or pm/);
  assert.match(parseSettings("nudge me at 9 and 6").problem, /am or pm/);
  assert.match(parseSettings("nudges Narnia").problem, /time zone/);
  assert.deepEqual(parseSettings("remind me at 9am and 6pm"), { times: ["09:00", "18:00"] });
  assert.deepEqual(parseSettings("set the time to 9am and 6pm Spain time"), { times: ["09:00", "18:00"], tz: "Europe/Madrid" });
  assert.deepEqual(parseSettings("nudges 0900 1800"), { times: ["09:00", "18:00"] });
  for (const off of ["nudges off", "/nudges off", "pause nudges", "stop the nudges", "turn off nudges"]) assert.deepEqual(parseSettings(off), { off: true }, off);
  assert.deepEqual(parseSettings("nudges on"), { off: false });
  for (const idea of ["Nudges app: dark mode", "nudges should look much nicer", "time to add a garden map", "times table game"]) assert.equal(parseSettings(idea), null, idea);
  assert.equal(findZone("New York"), "America/New_York");
  assert.equal(findZone("constructor"), null);
  const s = setup(t);
  await s.say("nudges 8am 7pm London");
  assert.match(s.last().text, /8am and 7pm<\/b>, London time/);
  await s.say("/nudges");
  assert.match(s.last().text, /Nothing is waiting/);
});

test("only the owner's own words, and email replies keep their place", async (t) => {
  const s = setup(t);
  assert.equal(await s.say({ text: "Garden App: x", from: { id: 999 } }), false);
  assert.equal(await s.say("Thanks, see you then", { drafting: true }), false);
  assert.equal(await s.say("/status"), false);
  assert.deepEqual(s.answers(), []);
  assert.equal(await s.say({ text: "ok", reply_to_message: { message_id: 5 } }), true); // not a nudge
  assert.deepEqual(s.answers(), []);
});

test("a reply does not settle a job that needs a yes in the project", async (t) => {
  const s = setup(t), id = s.job({ yes_in_project: 1 });
  await sendNudges(s.env, CHAT, Date.now(), { force: true });
  await s.say({ text: "yes buy it", reply_to_message: { message_id: 1001 } });
  assert.equal(s.answers().length, 1);
  assert.equal(s.get(id).status, "waiting");
  assert.match(s.last().text, /still needs your yes in the project/);
});

test("a second tap keeps Undo, and a second Undo is honest", async (t) => {
  const s = setup(t), id = s.job();
  await s.tap(`nd:d:${id}`);
  await s.tap(`nd:d:${id}`);
  assert.equal(s.calls.at(-2).reply_markup.inline_keyboard[0][0].text, "Undo");
  assert.equal(s.answers().length, 1);
  await s.tap(`nd:u:${id}`);
  await s.tap(`nd:u:${id}`);
  assert.equal(s.last().text, "Already undone");
});

test("button words typed as a reply do what the button does", async (t) => {
  const s = setup(t), id = s.job();
  await sendNudges(s.env, CHAT, Date.now(), { force: true });
  await s.say({ text: "Ask me tomorrow please.", reply_to_message: { message_id: 1001 } });
  assert.ok(s.get(id).snooze_until > nowSec());
  assert.deepEqual(s.answers(), []);
  await s.say({ text: "Done!", reply_to_message: { message_id: 1001 } });
  assert.equal(s.get(id).status, "done");
});

test("looking by hand does not count as being asked", async (t) => {
  const s = setup(t), id = s.job();
  for (let i = 0; i < 5; i++) await s.say("/nudges now");
  assert.equal(s.get(id).nudges, 0);
  assert.doesNotMatch(s.last().text, /drop it\?/);
});

test("paused means paused, and small talk is not an idea", async (t) => {
  const s = setup(t);
  s.job();
  await s.say("nudges off");
  const nine = startOfDay("Asia/Jakarta", localClock("Asia/Jakarta", Date.now() + 86400000).date) + 9 * HOUR * 1000 + 60000;
  assert.equal(await sendNudges(s.env, CHAT, nine), 0);
  await s.say("nudges on");
  assert.equal(await sendNudges(s.env, CHAT, nine), 1);
  for (const w of ["ok", "Thanks!", "stop", "what's waiting?"]) assert.equal(await s.say(w), true, w);
  assert.equal(await s.say("hello"), false); // gets the help text
  assert.deepEqual(s.answers(), []);
});

test("typing a project's name answers which project", async (t) => {
  const s = setup(t);
  await s.say("add chess");
  await s.say({ text: "Word Games", reply_to_message: { message_id: 1001 } });
  assert.deepEqual(s.answers().map((a) => [a.project, a.text]), [["word-games", "add chess"]]);
  await s.say("Word Games and Garden App: bigger text");
  assert.equal(s.answers()[1].project, null);
});

test("everyday words are not taken for ideas", async (t) => {
  const s = setup(t);
  for (const m of ["done", "tomorrow", "never mind", "good morning", "8am and 7pm", "can you send them at 8am instead", "turn them back on"]) assert.equal(await s.say(m), true, m);
  assert.equal(await s.say("How do I change the times?"), false, "the help text");
  assert.deepEqual(s.answers(), []);
  await s.say("Garden App: send them a map at 8am");
  assert.equal(s.answers()[0].text, "send them a map at 8am");
});

test("undoing a test nudge does not send it again, and its confirmation takes a reply", async (t) => {
  const s = setup(t);
  const id = s.job({ test: 1 });
  await sendNudges(s.env, CHAT);
  const sent = () => s.env.NUDGES.db.prepare("SELECT max(message_id) AS m FROM sent").get().m;
  const first = sent();
  await s.say({ text: "done", reply_to_message: { message_id: first } });
  assert.ok(sent() > first);
  await s.tap(`nd:u:${id}`, sent());
  assert.equal(await sendNudges(s.env, CHAT), 0);
  await s.say({ text: "blue", reply_to_message: { message_id: sent() } });
  assert.equal(s.answers().at(-1).text, "blue");
});
