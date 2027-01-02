// The Telegram bot: the only place anyone sees triage. Plain HTML parse mode,
// link previews off, and no link from an email is ever made clickable, because
// a link in a phishing email is exactly what this must not hand her.

// TELEGRAM_API is only ever set for the local test loop (docs/DEPLOY.md).
const api = (env, method, body) =>
  fetch(`${env.TELEGRAM_API || "https://api.telegram.org"}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => {
    const j = await r.json();
    if (!j.ok) throw new Error(`telegram ${method}: ${j.description || r.status}`);
    return j.result;
  });

// quiet: arrives without a sound or buzz. reply: opens the keyboard for an
// answer, with these words as the hint.
export function send(env, chatId, html, buttons, { quiet = false, reply } = {}) {
  return api(env, "sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    disable_notification: quiet,
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
    ...(reply ? { reply_markup: { force_reply: true, input_field_placeholder: reply } } : {}),
  });
}

// A file someone sent the bot, such as a voice note. The address holds the bot
// token, so it never appears in an error.
export async function download(env, fileId) {
  return (await openFile(env, fileId)).arrayBuffer();
}

// The same as a response, for passing on without holding it all in memory.
export async function openFile(env, fileId) {
  const file = await api(env, "getFile", { file_id: fileId });
  const r = await fetch(`${env.TELEGRAM_API || "https://api.telegram.org"}/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`).catch(() => null);
  if (!r?.ok) throw new Error(`telegram file: ${r ? r.status : "unreachable"}`);
  return r;
}

export function edit(env, chatId, messageId, html, buttons) {
  return api(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: buttons || [] },
  });
}

export function answer(env, callbackId, text) {
  return api(env, "answerCallbackQuery", { callback_query_id: callbackId, text });
}

// Registers this Worker as the bot's webhook. The secret token makes Telegram
// send a header we check, so nobody else can post fake button taps.
export function setWebhook(env) {
  return api(env, "setWebhook", {
    url: `${env.PUBLIC_URL}/telegram`,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query", "managed_bot"],
  });
}

// The owner's second bot (src/nudgebot.js), called with its own token. It gets an
// address of its own, so the two chats can never be mixed up.
export function setNudgeWebhook(env) {
  return api(env, "setWebhook", {
    url: `${env.PUBLIC_URL}/telegram/nudges`,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
  });
}

export const deleteWebhook = (env) => api(env, "deleteWebhook", {});

export function setNudgeCommands(env) {
  return api(env, "setMyCommands", {
    commands: [
      { command: "nudges", description: "What your projects are waiting on you for" },
      { command: "help", description: "What I do" },
    ],
  });
}

// The token of a bot the owner made under this one.
export function managedToken(env, botId) {
  return api(env, "getManagedBotToken", { user_id: botId });
}

// ownerChat: the owner's own menu has their extra commands too.
// nudges: false once they have a bot of their own.
export async function setCommands(env, ownerChat, { nudges = true } = {}) {
  const commands = [
    { command: "status", description: "What is connected and when it last checked" },
    { command: "digest", description: "Send the digest now" },
    { command: "mode", description: "watch or act" },
    { command: "connect", description: "Connect a Google inbox: /connect Gmail" },
    { command: "disconnect", description: "Disconnect an inbox and delete what is held for it" },
    { command: "privacy", description: "What is kept, and who can see it" },
    { command: "rules", description: "Your forwarding rules" },
    { command: "forwards", description: "Where I remember you forwarding mail" },
    { command: "cancel", description: "Stop a reply or forward you started" },
    { command: "leave", description: "Disconnect everything and delete it all" },
    { command: "help", description: "What I do" },
  ];
  await api(env, "setMyCommands", { commands });
  if (!ownerChat || !env.NUDGES) return;
  const extra = nudges ? [{ command: "nudges", description: "What your projects are waiting on you for" }] : [];
  await api(env, "setMyCommands", { commands: [...extra, ...commands], scope: { type: "chat", chat_id: ownerChat } });
}

// The bot's own username, for building invite links.
export function getMe(env) {
  return api(env, "getMe", {});
}
