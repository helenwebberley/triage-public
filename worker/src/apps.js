// Notes from the owner's other apps: how one of them tells the owner something
// through this bot, instead of keeping a bot of its own.
//
// There is no web address for it. It is reached only by a Cloudflare service
// binding, which only a Worker in the same account can hold, so there is no
// password to keep and nothing for a stranger to post to. It can do one thing:
// send the owner one short text. It reads nothing and never reaches a guest.
//
// What an app passes on may have been typed by someone else, so it is treated
// like the text of an email: escaped, cut short, and with every link removed.
import { esc } from "./mail.js";
import { scrub } from "./suggest.js";
import { send } from "./telegram.js";
import { nudgeEnv } from "./nudgebot.js";

export const PER_DAY = 40; // for all apps together, so a runaway app cannot flood the chat

// The message as Telegram HTML, or "" when there is nothing to say.
export function appNote({ from, text } = {}) {
  const body = scrub(text);
  if (!body) return "";
  const name = scrub(from).replace(/\s+/g, " ").slice(0, 40) || "Another app";
  return `📣 <b>${esc(name)}</b>\n\n${esc(body)}`;
}

// Returns { sent: true } or { sent: false, why }. Never throws to the caller.
export async function tellOwner(env, note, at = new Date()) {
  const html = appNote(note);
  if (!html) return { sent: false, why: "empty" };
  try {
    const owner = await env.DB.prepare("SELECT chat_id FROM users WHERE is_owner = 1").first();
    if (!owner) return { sent: false, why: "not paired" };
    // One statement, so two notes at once cannot both take the last place.
    const day = at.toISOString().slice(0, 10);
    const took = await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('app_notes', ?1 || ' 1')
       ON CONFLICT(key) DO UPDATE SET value = CASE WHEN substr(value, 1, 10) = ?1
         THEN ?1 || ' ' || (CAST(substr(value, 12) AS INTEGER) + 1) ELSE ?1 || ' 1' END
       WHERE substr(value, 1, 10) <> ?1 OR CAST(substr(value, 12) AS INTEGER) < ?2
       RETURNING value`,
    ).bind(day, PER_DAY).first();
    if (!took) return { sent: false, why: "limit" };
    await send(await nudgeEnv(env), owner.chat_id, html);
    return { sent: true };
  } catch (e) {
    console.error("app note", e.message);
    return { sent: false, why: "failed" };
  }
}
