// The owner's second bot: nudges, replies to them, ideas, notes from other apps
// and the weekly note, so that the first bot is only about email
// (docs/DECISIONS.md 27). Owner only, like everything it carries.
//
// The owner makes it from a t.me/newbot link ("managed bots" in Telegram's Bot
// API). Telegram then tells the first bot, which fetches the new one's token
// itself, so nobody ever sees or copies a key. The token is sealed like a Google
// one. Until the owner presses Start in the new bot, everything stays in the first.

import { esc } from "./mail.js";
import * as tg from "./telegram.js";
import { seal, unseal } from "./seal.js";
import { getSetting, setSetting } from "./settings.js";
import { HELP_NUDGES, meansNudges, onNudgeMessage, onNudgeTap } from "./nudges.js";
import { onPhoto, onPhotoTap, onPlaceTyped } from "./photos.js";

// { id, username, token (sealed, once fetched), ready, on }. ready: its webhook
// is set. on: the owner has pressed Start, so it may write to them.
async function read(env) {
  try {
    return JSON.parse((await getSetting(env, "nudge_bot")) || "null");
  } catch {
    return null;
  }
}
const write = (env, bot) => setSetting(env, "nudge_bot", JSON.stringify(bot));
const as = async (env, bot) => ({ ...env, TELEGRAM_BOT_TOKEN: await unseal(env, bot.token) });

// The environment to send the owner's nudges and notes with: the second bot's
// once it is on, otherwise the first bot's, unchanged.
export async function nudgeEnv(env) {
  const bot = await read(env);
  return bot?.on && bot.token ? as(env, bot) : env;
}

// The second bot's username once it is on, or null.
export async function nudgeBotName(env) {
  const bot = await read(env);
  return bot?.on ? bot.username : null;
}

export const openButton = (username) => [[{ text: "Open Nudges", url: `https://t.me/${username}?start=go` }]];

// Telegram says a bot was made, or its token changed, under this one. Anyone can
// open a t.me/newbot link, so only one made by the owner counts. Making
// another replaces the first, in case that one was deleted.
export async function onManagedBot(env, owner, { user, bot } = {}) {
  if (!env.NUDGES || !owner || !bot?.id || !bot.username || String(user?.id) !== String(owner.chat_id)) return;
  const have = await read(env);
  const same = have?.id === bot.id;
  if (have?.token && !same) await as(env, have).then(tg.deleteWebhook).catch((e) => console.error("old nudge bot", e.message));
  await write(env, { id: bot.id, username: bot.username, on: same && have.on });
  await finishNudgeBot(env, owner);
}

// Fetches the token and points the new bot here. Called when it is made, and on
// every cron run until it has worked.
export async function finishNudgeBot(env, owner) {
  const bot = await read(env);
  if (!bot || bot.ready || !owner) return;
  try {
    bot.token = await seal(env, await tg.managedToken(env, bot.id));
    await write(env, bot); // before the webhook: a Start pressed early arrives with it
    const its = await as(env, bot);
    await tg.setNudgeWebhook(its);
    await tg.setNudgeCommands(its);
    bot.on = (await read(env))?.on || false;
    await write(env, { ...bot, ready: true, failed: undefined });
  } catch (e) {
    console.error("nudge bot", e.message);
    if (!bot.failed) {
      await write(env, { id: bot.id, username: bot.username, on: bot.on, failed: true });
      await tg.send(env, owner.chat_id, `⚠️ I could not finish setting up @${esc(bot.username)} yet. I will keep trying every five minutes.`);
    }
    return;
  }
  if (!bot.on) await tg.send(env, owner.chat_id, "✅ Your Nudges bot is ready. Open it and press <b>Start</b>.", openButton(bot.username));
}

const help = (env) => `<b>This is your Nudges chat.</b> Email stays in Triage.${HELP_NUDGES}

Notes from your other apps come here too.${env.PHOTOS ? `

📸 Send or forward photos and videos here and I add them to ${esc(env.PHOTOS_NAME)}, then ask where they were taken.` : ""}`;

const FIRST_TEST = "\n\n🧪 A test nudge will arrive within five minutes. Please reply to it.";

// Everything sent to the second bot. Anyone but the owner gets silence.
export async function onNudgeBotUpdate(env, owner, update) {
  const m = update.message;
  const cb = update.callback_query;
  const chat = m?.chat || cb?.message?.chat;
  if (!owner || !chat || chat.type !== "private" || String(chat.id) !== String(owner.chat_id)) return;
  const bot = await read(env);
  if (!bot?.token) return;
  const its = await as(env, bot);
  const chatId = String(chat.id);

  if (!bot.on) {
    await write(env, { ...bot, on: true });
    // Message numbers start again in a new chat, so the old ones would mislead.
    await env.NUDGES.prepare("DELETE FROM sent").run();
    // What nobody has answered yet starts afresh here, tests included.
    await env.NUDGES.prepare("UPDATE jobs SET nudges = 0, asked_drop = 0 WHERE status = 'waiting'").run();
    const test = await env.NUDGES.prepare("SELECT 1 FROM jobs WHERE test = 1 AND status = 'waiting'").first();
    await tg.setCommands(env, chatId, { nudges: false }).catch((e) => console.error("commands", e.message));
    await tg.send(its, chatId, `${help(env)}${test ? FIRST_TEST : ""}`);
    if (/^\/start\b/.test(m?.text || "")) return;
  }
  if (cb) {
    if (/^n[di]:/.test(cb.data || "")) return onNudgeTap(its, chatId, cb);
    if (/^ph:/.test(cb.data || "")) return onPhotoTap(its, chatId, cb);
    return tg.answer(its, cb.id, "Not sure what that was");
  }
  try {
    if (await onPhoto(its, chatId, "nudges", m)) return;
    if (await onPlaceTyped(its, chatId, "nudges", m, { taken: (text) => meansNudges(its, text) })) return;
    if (await onNudgeMessage(its, chatId, m)) return;
  } catch (e) {
    console.error("nudge message", e.message);
    return tg.send(its, chatId, "⚠️ Something went wrong, so that may not be saved. Please send it again in a few minutes.");
  }
  return tg.send(its, chatId, help(env));
}
