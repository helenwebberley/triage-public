// A note left for the owner by the owner's own tooling (docs/DECISIONS.md 23):
// one ready-made message in settings.owner_note, sent once to the owner's chat
// and then deleted. It is text to show, never an instruction: everything is
// escaped, and it reaches nobody but the owner.

import { esc } from "./mail.js";

const DAY = 24 * 60 * 60 * 1000;
export const NOTE_KEY = "owner_note";

// { title, text, url, button, created_ms } -> { html, buttons }, or null when it
// is not a note or is more than a day old: a late "this week" would mislead.
export function renderNote(value, nowMs) {
  let n;
  try {
    n = JSON.parse(value);
  } catch {
    return null;
  }
  if (!n || typeof n.text !== "string" || !n.text.trim()) return null;
  if (!(Number(n.created_ms) > nowMs - DAY)) return null;
  const title = typeof n.title === "string" && n.title.trim() ? `<b>${esc(n.title.trim().slice(0, 100))}</b>\n\n` : "";
  const html = `${title}${esc(n.text.trim().slice(0, 3000))}`;
  const link = typeof n.url === "string" && /^https:\/\/[^\s]+$/.test(n.url);
  return { html, buttons: link ? [[{ text: String(n.button || "Open").slice(0, 40), url: n.url }]] : undefined };
}

// Sends first and deletes after, so a failed send is tried again on the next
// run. Only the exact note that was sent is deleted: a newer one stays.
export async function sendOwnerNote({ read, remove, send, now }) {
  const value = await read();
  if (!value) return false;
  const note = renderNote(value, now);
  if (note) await send(note.html, note.buttons);
  await remove(value);
  return !!note;
}
