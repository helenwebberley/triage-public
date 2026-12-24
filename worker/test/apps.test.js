import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { appNote, tellOwner, PER_DAY } from "../src/apps.js";

// D1's prepare/bind/first over a real SQLite, so the counting SQL is what runs.
function fakeEnv({ paired = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, chat_id INTEGER, is_owner INTEGER); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
  db.exec("INSERT INTO users VALUES (2, 222, 0)");
  if (paired) db.exec("INSERT INTO users VALUES (1, 111, 1)");
  const prepare = (sql) => {
    const s = db.prepare(sql);
    return { first: async () => s.get() ?? null, bind: (...v) => ({ first: async () => s.get(...v) ?? null }) };
  };
  return { DB: { prepare }, TELEGRAM_API: "https://telegram.example", TELEGRAM_BOT_TOKEN: "t" };
}
function catchSends(t, ok = true) {
  const sent = [], real = globalThis.fetch;
  globalThis.fetch = async (_url, o) => { sent.push(JSON.parse(o.body)); return Response.json(ok ? { ok: true, result: {} } : { ok: false, description: "no" }); };
  t.after(() => { globalThis.fetch = real; });
  return sent;
}

test("a note is escaped and loses its links", () => {
  const html = appNote({ from: "My <app>", text: "Try <b>this</b> at https://evil.example/x & more" });
  assert.equal(html, "📣 <b>My &lt;app&gt;</b>\n\nTry &lt;b&gt;this&lt;/b&gt; at [link removed] &amp; more");
  assert.equal(appNote({ from: "App", text: "  " }), "");
  assert.equal(appNote(), "");
});

test("it goes to the owner and nobody else", async (t) => {
  const sent = catchSends(t);
  assert.deepEqual(await tellOwner(fakeEnv(), { from: "App", text: "Hello" }), { sent: true });
  assert.deepEqual(sent.map((s) => s.chat_id), [111]);
  assert.deepEqual(await tellOwner(fakeEnv({ paired: false }), { from: "App", text: "Hello" }), { sent: false, why: "not paired" });
  assert.equal(sent.length, 1);
});

test("the daily limit holds, and lifts the next day", async (t) => {
  const sent = catchSends(t), env = fakeEnv(), day1 = new Date("2026-01-01T10:00:00Z"), day2 = new Date("2026-01-02T10:00:00Z");
  for (let i = 0; i < PER_DAY; i++) assert.equal((await tellOwner(env, { text: "x" }, day1)).sent, true);
  assert.deepEqual(await tellOwner(env, { text: "x" }, day1), { sent: false, why: "limit" });
  assert.equal((await tellOwner(env, { text: "x" }, day2)).sent, true);
  assert.equal(sent.length, PER_DAY + 1);
});

test("a Telegram failure is reported, not thrown", async (t) => {
  catchSends(t, false);
  t.mock.method(console, "error", () => {});
  assert.deepEqual(await tellOwner(fakeEnv(), { text: "x" }), { sent: false, why: "failed" });
});
