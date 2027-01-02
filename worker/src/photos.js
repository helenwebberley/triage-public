// Photos and videos the owner sends either bot go into another of the owner's
// apps, and the bot then asks where they were taken (docs/DECISIONS.md 28).
// Owner only: a guest's photo never reaches here.
//
// The other app is reached by a service binding (PHOTOS) with four methods:
//   add({ id, type, size, caption }, stream), places(), place(ids, place), remove(ids)
// Without that binding the feature is off. Nothing but a note of which photos
// came together is kept here, for a week.
//
// Telegram delivers every photo of an album as its own message, all at once. So
// each joins an open batch, and the last one to finish asks about them all.

import { esc } from "./mail.js";
import * as tg from "./telegram.js";

const MAX_BYTES = 20 * 1024 * 1024; // the most Telegram lets a bot fetch
const QUIET_MS = 4000; // how long to wait for the rest of an album
const STUCK_MS = 2 * 60 * 1000;
const TYPED_MS = 10 * 60 * 1000; // a place typed without Reply counts for this long
const KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_CHOICES = 6;
const MAX_PLACE = 80;

const now = () => Date.now();
const all = async (env, sql, ...args) => (await env.DB.prepare(sql).bind(...args).all()).results;
const one = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).first();
const run = (env, sql, ...args) => env.DB.prepare(sql).bind(...args).run();
const app = (env) => `<b>${esc(env.PHOTOS_NAME || "your photo app")}</b>`;

// The photo or video in a message, or null.
export function mediaIn(m) {
  const doc = m?.document && /^(image|video)\//.test(m.document.mime_type || "") ? m.document : null;
  const f = m?.photo?.at(-1) || m?.video || doc;
  if (!f) return null;
  return {
    id: `tg-${f.file_unique_id}`, // the same for the same file, so sending one twice adds it once
    fileId: f.file_id,
    type: m.photo ? "image/jpeg" : String(f.mime_type || "video/mp4").toLowerCase(),
    size: f.file_size || 0,
    caption: String(m.caption || "").trim(),
    own: !m.forward_origin, // the caption is the owner's words, not those of whoever took it
  };
}

export const countOf = (rows) => {
  const videos = rows.filter((r) => r.type.startsWith("video/")).length;
  const photos = rows.length - videos;
  const n = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
  return [photos && n(photos, "photo"), videos && n(videos, "video")].filter(Boolean).join(" and ");
};

// Joins the open batch for this chat, or starts one. Both statements run together,
// so photos that arrive at the same moment cannot start one each.
async function join(env, bot, f) {
  const [, added] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO photo_batches (started_ms, bot) SELECT ?1, ?2
       WHERE NOT EXISTS (SELECT 1 FROM photo_batches WHERE bot = ?2 AND asked = 0 AND started_ms > ?3)`,
    ).bind(now(), bot, now() - STUCK_MS),
    env.DB.prepare(
      `INSERT INTO photos (batch, id, type, state, caption) SELECT max(id), ?2, ?3, 'coming', ?4 FROM photo_batches WHERE bot = ?1 AND asked = 0
       ON CONFLICT (batch, id) DO UPDATE SET state = 'coming' RETURNING batch`,
    ).bind(bot, f.id, f.type, f.own ? f.caption.slice(0, MAX_PLACE) : ""),
  ]);
  return added.results[0].batch;
}

async function pass(env, f) {
  if (!/^(image\/(jpeg|png|webp|gif)|video\/(mp4|quicktime|webm))$/.test(f.type)) return "that kind of file will not show in the app. Send it as a photo, not as a file";
  const big = "over 20 MB, which is the most Telegram lets me fetch. Add it in the app instead";
  if (f.size > MAX_BYTES) return big;
  try {
    const file = await tg.openFile(env, f.fileId);
    const size = Number(file.headers.get("content-length")) || f.size;
    await env.PHOTOS.add({ id: f.id, type: f.type, size, caption: f.caption }, file.body);
    return null;
  } catch (e) {
    console.error("photo", e.message);
    return /too big/i.test(e.message) ? big : "something went wrong. Please send it again";
  }
}

// Returns true when the message was a photo or video and has been dealt with.
// A photo sent as a reply is an answer to something else, so it is left alone.
// bot: "main" or "nudges", as message numbers mean nothing outside their own chat.
export async function onPhoto(env, chatId, bot, m, { quiet = QUIET_MS } = {}) {
  const f = env.PHOTOS && !m?.reply_to_message ? mediaIn(m) : null;
  if (!f) return false;
  const batch = await join(env, bot, f);
  const why = await pass(env, f);
  await run(env, "UPDATE photos SET state = ?, why = ? WHERE batch = ? AND id = ?", why ? "failed" : "saved", why, batch, f.id);
  await new Promise((done) => setTimeout(done, quiet));
  await askOnce(env, chatId, batch);
  return true;
}

async function askOnce(env, chatId, batch) {
  const took = await run(
    env,
    "UPDATE photo_batches SET asked = 1 WHERE id = ?1 AND asked = 0 AND NOT EXISTS (SELECT 1 FROM photos WHERE batch = ?1 AND state = 'coming')",
    batch,
  );
  if (took.meta.changes) await ask(env, chatId, batch);
}

const photosOf = (env, batch) => all(env, "SELECT * FROM photos WHERE batch = ?", batch);
const savedIn = async (env, batch) => (await photosOf(env, batch)).filter((r) => r.state === "saved");

async function ask(env, chatId, batch) {
  const rows = await photosOf(env, batch);
  const saved = rows.filter((r) => r.state === "saved");
  const failed = rows.filter((r) => r.state !== "saved");
  const lines = [];
  if (saved.length) lines.push(`📸 ${countOf(saved)} added to ${app(env)}.`);
  for (const why of new Set(failed.map((r) => r.why || "something went wrong. Please send it again"))) {
    lines.push(`⚠️ ${countOf(failed.filter((r) => (r.why || why) === why))} not added: ${esc(why)}.`);
  }
  let options = [];
  if (saved.length) {
    const offered = await env.PHOTOS.places().catch((e) => (console.error("places", e.message), []));
    // A caption the owner typed is most likely the place, so it is offered first.
    options = [...new Set([...saved.map((r) => r.caption).filter(Boolean), ...offered])].slice(0, MAX_CHOICES);
    lines.push("", `<b>Where ${saved.length === 1 ? "was it" : "were they"} taken?</b>`);
  }
  const sent = await tg.send(env, chatId, lines.join("\n"), saved.length ? choices(batch, options) : undefined);
  await run(env, "UPDATE photo_batches SET options = ?, message_id = ?, asked_ms = ?, text = ? WHERE id = ?", JSON.stringify(options), sent.message_id, now(), saved.length ? lines.slice(0, -2).join("\n") : "", batch);
}

const button = (text, what, batch) => ({ text, callback_data: `ph:${what}:${batch}` });
const choices = (batch, options) => [
  ...options.map((p, i) => [button(`📍 ${p}`, i, batch)]),
  [button("Somewhere else", "o", batch), button("Don't add them", "x", batch)],
];
const settled = (env, batch) => [
  ...(env.PHOTOS_URL ? [[{ text: "See them in the app", url: env.PHOTOS_URL }]] : []),
  [button("Change the place", "c", batch), button("Remove them", "x", batch)],
];

const batchById = (env, id) => one(env, "SELECT * FROM photo_batches WHERE id = ? AND message_id IS NOT NULL", id);

async function setPlace(env, chatId, b, place) {
  const ids = (await savedIn(env, b.id)).map((r) => r.id);
  if (!ids.length) return false;
  await env.PHOTOS.place(ids, place);
  await run(env, "UPDATE photo_batches SET place = ? WHERE id = ?", place, b.id);
  await tg.edit(env, chatId, b.message_id, `${b.text}\n📍 ${esc(place)}`, settled(env, b.id));
  return true;
}

export async function onPhotoTap(env, chatId, cb) {
  const [, what, rawId] = cb.data.split(":");
  const b = env.PHOTOS && (await batchById(env, Number(rawId)));
  const gone = "Too long ago to change here. You can change it in the app.";
  if (!b) return tg.answer(env, cb.id, gone);
  const options = JSON.parse(b.options || "[]");
  const show = (html, rows) => tg.edit(env, chatId, b.message_id, html, rows);
  const question = `${b.text}\n\n<b>Where was this?</b>`;

  if (what === "o") {
    const prompt = await tg.send(env, chatId, "Type the place, such as the course or the town.", null, { reply: "Course or town" });
    await run(env, "UPDATE photo_batches SET prompt_id = ?, asked_ms = ? WHERE id = ?", prompt.message_id, now(), b.id);
    return tg.answer(env, cb.id, "Type it below");
  }
  if (what === "c") {
    await show(question, choices(b.id, options));
    return tg.answer(env, cb.id, "Pick one");
  }
  const saved = await savedIn(env, b.id);
  if (!saved.length) return tg.answer(env, cb.id, "Already removed");
  if (what === "x") {
    await show(`Remove ${countOf(saved)} from ${app(env)}? They stay here in Telegram.`, [[button("Yes, remove", "y", b.id), button("Keep", "k", b.id)]]);
    return tg.answer(env, cb.id, "Are you sure?");
  }
  if (what === "k") {
    await (b.place ? show(`${b.text}\n📍 ${esc(b.place)}`, settled(env, b.id)) : show(question, choices(b.id, options)));
    return tg.answer(env, cb.id, "Kept");
  }
  if (what === "y") {
    await env.PHOTOS.remove(saved.map((r) => r.id));
    await run(env, "DELETE FROM photos WHERE batch = ?", b.id);
    await show(`🗑 ${countOf(saved)} removed from ${app(env)}.`, []);
    return tg.answer(env, cb.id, "Removed");
  }
  const place = /^\d+$/.test(what) ? options[Number(what)] : null;
  if (!place) return tg.answer(env, cb.id, "Not sure what that was");
  await setPlace(env, chatId, b, place);
  return tg.answer(env, cb.id, "Saved");
}

// A place typed in answer to the question. With Telegram's Reply it is certain.
// Without it, a few words soon after the question count, unless taken is true:
// the caller knows they mean something else.
const SMALL_TALK = /^(ok(ay)?|thanks?( you)?|thx|great|lovely|yes|no|nope|cool|done|stop|cancel|undo|help|hello|hi|hey|status|menu|drop it|tomorrow|next week|never ?mind|good (morning|evening|night))$/i;
export async function onPlaceTyped(env, chatId, bot, m, { taken = () => false } = {}) {
  const text = (m?.text || "").trim();
  if (!env.PHOTOS || !text || text.startsWith("/") || m.forward_origin) return false;
  const to = m.reply_to_message?.message_id;
  const b = to
    ? await one(env, "SELECT * FROM photo_batches WHERE bot = ?1 AND (message_id = ?2 OR prompt_id = ?2)", bot, to)
    : await one(env, "SELECT * FROM photo_batches WHERE bot = ? AND text <> '' AND message_id IS NOT NULL AND place IS NULL AND asked_ms > ? ORDER BY id DESC LIMIT 1", bot, now() - TYPED_MS);
  if (!b) return false;
  if (!to && (text.length > 40 || /[:?\n]/.test(text) || SMALL_TALK.test(text.replace(/[.!\s]+$/, "")) || (await taken(text)))) return false;
  if (text.length > MAX_PLACE) {
    await tg.send(env, chatId, `That is too long for a place. ${MAX_PLACE} letters is the most.`);
    return true;
  }
  const ok = await setPlace(env, chatId, b, text);
  await tg.send(env, chatId, ok ? `📍 Saved: <b>${esc(text)}</b>.` : "Those photos have already been removed.");
  return true;
}

// On every cron run: asks about a batch that was cut off half way, and tidies up.
export async function finishPhotos(env, chatId, bot) {
  if (!env.PHOTOS) return;
  await run(env, "UPDATE photos SET state = 'failed' WHERE state = 'coming' AND batch IN (SELECT id FROM photo_batches WHERE started_ms < ?)", now() - STUCK_MS);
  for (const b of await all(env, "SELECT id FROM photo_batches WHERE message_id IS NULL AND started_ms < ?", now() - STUCK_MS)) {
    await run(env, "UPDATE photo_batches SET asked = 1, bot = ? WHERE id = ?", bot, b.id);
    await ask(env, chatId, b.id);
  }
  const old = now() - KEEP_MS;
  await run(env, "DELETE FROM photos WHERE batch IN (SELECT id FROM photo_batches WHERE started_ms < ?)", old);
  await run(env, "DELETE FROM photo_batches WHERE started_ms < ?", old);
}
