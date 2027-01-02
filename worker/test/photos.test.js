import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { countOf, finishPhotos, mediaIn, onPhoto, onPhotoTap, onPlaceTyped } from "../src/photos.js";

function d1(schema) {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const prepare = (sql) => {
    // D1's ?1 can be used twice; node:sqlite wants the same by position.
    const go = (v) => { const s = db.prepare(sql); const rows = /^\s*SELECT|RETURNING/i.test(sql) ? s.all(...v) : null; return { results: rows, meta: { changes: rows ? rows.length : Number(s.run(...v).changes) } }; };
    const bound = (...v) => ({ now: () => go(v), first: async () => go(v).results[0] ?? null, all: async () => go(v), run: async () => go(v) });
    return { bind: bound, ...bound() };
  };
  return { db, prepare, batch: async (stmts) => stmts.map((s) => s.now()) };
}

function setup(t, { files = {} } = {}) {
  const added = new Map(), calls = [];
  const env = {
    DB: d1(readFileSync(new URL("../migrations/0009_photos.sql", import.meta.url), "utf8")),
    TELEGRAM_API: "https://telegram.example", TELEGRAM_BOT_TOKEN: "tok", PHOTOS_NAME: "Garden App", PHOTOS_URL: "https://garden.example/",
    PHOTOS: {
      add: async (about, body) => { added.set(about.id, { ...about, bytes: (await new Response(body).arrayBuffer()).byteLength, place: "" }); },
      places: async () => ["The Pond", "The Shed"],
      place: async (ids, place) => { for (const i of ids) added.get(i).place = place; },
      remove: async (ids) => { for (const i of ids) added.delete(i); },
    },
  };
  let id = 100;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    if (/\/file\/bot/.test(url)) return new Response("12345", { status: files.status || 200, headers: { "content-length": "5" } });
    const method = String(url).split("/").pop(), b = JSON.parse(o.body);
    calls.push({ method, ...b });
    return Response.json({ ok: true, result: method === "getFile" ? { file_path: "photos/a.jpg" } : { message_id: ++id } });
  };
  t.after(() => { globalThis.fetch = real; });
  t.mock.method(console, "error", () => {});
  const photo = (n, more = {}) => onPhoto(env, "111", "nudges", { photo: [{ file_id: "s", file_unique_id: `s${n}` }, { file_id: "b", file_unique_id: `u${n}`, file_size: 5 }], ...more }, { quiet: 20 });
  const tap = (what) => onPhotoTap(env, "111", { id: "c", data: `ph:${what}:1`, message: { message_id: 101 } });
  return { env, added, calls, photo, tap, said: () => calls.filter((c) => /^(send|edit)Message/.test(c.method)) };
}

test("an album is added and asked about once; a tap sets the place on all of it", async (t) => {
  const { added, photo, tap, said } = setup(t);
  await Promise.all([1, 2, 3].map((n) => photo(n, { forward_origin: {}, caption: n === 1 ? "What a view" : undefined })));
  assert.equal(added.size, 3);
  assert.equal(added.get("tg-u1").caption, "What a view");
  assert.equal(said().length, 1);
  assert.match(said()[0].text, /3 photos added to <b>Garden App<\/b>[\s\S]*Where were they taken/);
  const buttons = said()[0].reply_markup.inline_keyboard.flat().map((b) => b.text);
  assert.deepEqual(buttons, ["📍 The Pond", "📍 The Shed", "Somewhere else", "Don't add them"], "a forwarded caption is not offered as a place");
  await tap(1);
  assert.deepEqual([...added.values()].map((p) => p.place), ["The Shed", "The Shed", "The Shed"]);
  assert.match(said().at(-1).text, /📍 The Shed/);
});

test("the owner's own caption is offered first", async (t) => {
  const { photo, tap, added, said } = setup(t);
  await photo(1, { caption: "The Orchard" });
  assert.equal(said()[0].reply_markup.inline_keyboard[0][0].text, "📍 The Orchard");
  await tap(0);
  assert.equal(added.get("tg-u1").place, "The Orchard");
});

test("a place can be typed, with Reply or soon after, but other words are left alone", async (t) => {
  const { env, photo, tap, added, calls } = setup(t);
  await photo(1);
  const typed = (text, more, opts) => onPlaceTyped(env, "111", "nudges", { text, ...more }, opts);
  for (const s of ["thanks", "Ok!", "/help", "Garden App: a pond", "where is it?", "x".repeat(41)]) assert.equal(await typed(s), false, s);
  assert.equal(await typed("A walk", {}, { taken: async () => true }), false);
  assert.equal(await typed("The Lake", { forward_origin: {} }), false);
  assert.equal(await onPlaceTyped(env, "111", "main", { text: "The Lake" }), false, "the other chat knows nothing of it");
  assert.equal(await typed("The Lake"), true);
  assert.equal(added.get("tg-u1").place, "The Lake");
  assert.equal(await typed("The Hill"), false, "once placed, only a Reply changes it");
  await tap("o");
  const prompt = calls.at(-2);
  assert.equal(prompt.reply_markup.force_reply, true);
  const { prompt_id } = env.DB.db.prepare("SELECT prompt_id FROM photo_batches").get();
  assert.equal(await typed("The Hill", { reply_to_message: { message_id: prompt_id } }), true);
  assert.equal(added.get("tg-u1").place, "The Hill");
  assert.equal(await typed("yes", { reply_to_message: { message_id: 9 } }), false, "a reply to something else");
});

test("removing takes a second tap, and then nothing more can be done to it", async (t) => {
  const { photo, tap, added, calls } = setup(t);
  await photo(1);
  await tap("x");
  assert.equal(added.size, 1);
  await tap("k");
  assert.equal(added.size, 1);
  await tap("x");
  await tap("y");
  assert.equal(added.size, 0);
  await tap(0);
  assert.equal(calls.at(-1).text, "Already removed");
});

test("what cannot be added is explained, and the rest still goes in", async (t) => {
  const { env, photo, added, said } = setup(t);
  await Promise.all([photo(1), onPhoto(env, "111", "nudges", { video: { file_id: "v", file_unique_id: "v", file_size: 30e6, mime_type: "video/mp4" } }, { quiet: 20 })]);
  assert.equal(added.size, 1);
  assert.match(said()[0].text, /1 photo added[\s\S]*1 video not added: over 20 MB/);
});

test("replies, other messages and a missing app are left alone", async (t) => {
  const { env, photo } = setup(t);
  assert.equal(await photo(1, { reply_to_message: { message_id: 5 } }), false);
  assert.equal(await onPhoto(env, "111", "nudges", { text: "hello" }), false);
  assert.equal(await onPhoto({ ...env, PHOTOS: undefined }, "111", "nudges", { photo: [{ file_unique_id: "a" }] }), false);
  assert.equal(mediaIn({ document: { mime_type: "application/pdf", file_unique_id: "p" } }), null);
});

test("a batch cut off half way is asked about by the next cron run", async (t) => {
  const { env, said, added } = setup(t);
  added.set("tg-a", { place: "" });
  env.DB.db.exec("INSERT INTO photo_batches (id, started_ms, bot) VALUES (1, 1000000000000, 'nudges'); INSERT INTO photos (batch, id, type, state) VALUES (1, 'tg-a', 'image/jpeg', 'saved'), (1, 'tg-b', 'image/jpeg', 'coming')");
  env.DB.db.exec(`UPDATE photo_batches SET started_ms = ${Date.now() - 5 * 60000}`);
  await finishPhotos(env, "111", "nudges");
  await finishPhotos(env, "111", "nudges");
  assert.equal(said().length, 1);
  assert.match(said()[0].text, /1 photo added[\s\S]*1 photo not added/);
});

test("counting", () => {
  assert.equal(countOf([{ type: "image/jpeg" }, { type: "video/mp4" }, { type: "video/mp4" }]), "1 photo and 2 videos");
});
