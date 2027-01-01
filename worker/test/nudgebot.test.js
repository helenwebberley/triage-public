import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { finishNudgeBot, nudgeBotName, nudgeEnv, onManagedBot, onNudgeBotUpdate } from "../src/nudgebot.js";
import { sendNudges } from "../src/nudges.js";
import { tellOwner } from "../src/apps.js";

const OWNER = { chat_id: "111", is_owner: 1 };
const MADE = { user: { id: 111 }, bot: { id: 77, username: "garden_nudges_bot" } };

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

function setup(t, { fail = () => false } = {}) {
  const env = {
    DB: d1("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE users (id INTEGER PRIMARY KEY, chat_id TEXT, is_owner INTEGER); INSERT INTO users VALUES (1, '111', 1)"),
    NUDGES: d1(readFileSync(new URL("../nudges.sql", import.meta.url), "utf8")),
    TELEGRAM_API: "https://telegram.example", TELEGRAM_BOT_TOKEN: "first", TELEGRAM_WEBHOOK_SECRET: "hook",
    PUBLIC_URL: "https://triage.example", TOKEN_KEY: Buffer.alloc(32, 7).toString("base64"),
  };
  env.NUDGES.db.exec("INSERT INTO projects (slug, name) VALUES ('garden-app', 'Garden App'); INSERT INTO jobs (project, key, need, link, test, nudges) VALUES ('garden-app', 'nudges-test', 'A test.', 'https://claude.ai/x', 1, 1); INSERT INTO sent VALUES (5, 1)");
  const calls = [], real = globalThis.fetch;
  let id = 0;
  globalThis.fetch = async (url, o) => {
    const [, bot, method] = String(url).match(/\/bot([^/]+)\/(\w+)$/);
    calls.push({ bot, method, ...JSON.parse(o.body) });
    if (fail(method)) return Response.json({ ok: false, description: "no" });
    return Response.json({ ok: true, result: method === "getManagedBotToken" ? "second" : { message_id: ++id } });
  };
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "error", () => {});
  const say = (text, chat = 111, more = {}) => onNudgeBotUpdate(env, OWNER, { message: { text, chat: { id: chat, type: "private" }, from: { id: chat }, ...more } });
  return { env, calls, say };
}

test("made by the owner: the token is fetched, sealed and never shown", async (t) => {
  const { env, calls } = setup(t);
  await onManagedBot(env, OWNER, MADE);
  assert.deepEqual(calls.map((c) => `${c.bot} ${c.method}`), ["first getManagedBotToken", "second setWebhook", "second setMyCommands", "first sendMessage"]);
  assert.equal(calls[1].url, "https://triage.example/telegram/nudges");
  const kept = env.DB.db.prepare("SELECT value FROM settings WHERE key = 'nudge_bot'").get().value;
  assert.ok(!kept.includes("second"));
  assert.ok(!JSON.stringify(calls.at(-1)).includes("second"));
  assert.equal(await nudgeBotName(env), null, "not used until the owner presses Start");
  assert.equal(await nudgeEnv(env), env);
});

test("a bot made by a stranger is ignored; the owner's second replaces the first", async (t) => {
  const { env, calls } = setup(t);
  await onManagedBot(env, OWNER, { ...MADE, user: { id: 999 } });
  assert.equal(calls.length, 0);
  await onManagedBot(env, OWNER, MADE);
  const before = calls.length;
  await onManagedBot(env, OWNER, { user: { id: 111 }, bot: { id: 78, username: "other_bot" } });
  assert.deepEqual(calls.slice(before).map((c) => c.method), ["deleteWebhook", "getManagedBotToken", "setWebhook", "setMyCommands", "sendMessage"]);
  assert.match(calls.at(-1).text, /ready/);
});

test("Start moves nudges, tests and app notes to the new chat", async (t) => {
  const { env, calls, say } = setup(t);
  await onManagedBot(env, OWNER, MADE);
  await say("/start", 999);
  assert.equal(await nudgeBotName(env), null, "a stranger's Start does nothing");
  await say("/start go");
  assert.equal(await nudgeBotName(env), "garden_nudges_bot");
  calls.length = 0;
  assert.equal(await sendNudges(await nudgeEnv(env), "111"), 1);
  assert.equal(calls[0].bot, "second");
  await say("green please", 111, { reply_to_message: { message_id: env.NUDGES.db.prepare("SELECT message_id FROM sent").get().message_id } });
  assert.deepEqual({ ...env.NUDGES.db.prepare("SELECT project, kind, text FROM answers").get() }, { project: "garden-app", kind: "reply", text: "green please" });
  assert.ok(calls.every((c) => c.bot === "second"));
  await tellOwner(env, { from: "App", text: "Hello" });
  assert.equal(calls.at(-1).bot, "second");
  const n = calls.length;
  await say("Garden App: add a pond", 999);
  assert.equal(calls.length, n, "a stranger gets silence");
});

test("a failed set-up says so once and is tried again", async (t) => {
  let down = true;
  const { env, calls } = setup(t, { fail: (m) => down && m === "getManagedBotToken" });
  await onManagedBot(env, OWNER, MADE);
  await finishNudgeBot(env, OWNER);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
  down = false;
  await finishNudgeBot(env, OWNER);
  assert.match(calls.at(-1).text, /ready/);
  const n = calls.length;
  await finishNudgeBot(env, OWNER);
  assert.equal(calls.length, n);
});

test("a Start that lands while it is being set up still counts", async (t) => {
  const { env, calls, say } = setup(t);
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    const r = await real(url, o);
    if (String(url).endsWith("botsecond/setMyCommands")) await say("/start");
    return r;
  };
  await onManagedBot(env, OWNER, MADE);
  assert.equal(await nudgeBotName(env), "garden_nudges_bot");
  assert.match(calls.at(-1).text, /test nudge will arrive/);
});
