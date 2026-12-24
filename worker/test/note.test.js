import { test } from "node:test";
import assert from "node:assert/strict";
import { renderNote, sendOwnerNote } from "../src/note.js";

const NOW = 1_800_000_000_000;
const note = (over = {}) => JSON.stringify({ title: "This week", text: "12 visits\n3 changes", created_ms: NOW - 1000, ...over });

// One note in a pretend settings table, and what was sent.
function world(value, sendFails = false) {
  const w = { value, sent: [] };
  w.deps = {
    now: NOW,
    read: async () => w.value,
    remove: async (v) => { if (w.value === v) w.value = null; },
    send: async (html, buttons) => {
      if (sendFails) throw new Error("telegram down");
      w.sent.push({ html, buttons });
    },
  };
  return w;
}

test("a note is escaped, with its title in bold", () => {
  const out = renderNote(note({ title: "A & B", text: "<a href='https://x.example'>tap</a>" }), NOW);
  assert.equal(out.html, "<b>A &amp; B</b>\n\n&lt;a href='https://x.example'&gt;tap&lt;/a&gt;");
  assert.equal(out.buttons, undefined);
});

test("only an https address becomes a button", () => {
  assert.deepEqual(renderNote(note({ url: "https://example.com/page", button: "See it" }), NOW).buttons, [[{ text: "See it", url: "https://example.com/page" }]]);
  assert.equal(renderNote(note({ url: "javascript:alert(1)" }), NOW).buttons, undefined);
});

test("a long note still fits in one Telegram message", () => {
  assert.ok(renderNote(note({ text: "x".repeat(9000) }), NOW).html.length < 4096);
});

test("a note is sent once, then gone", async () => {
  const w = world(note());
  assert.equal(await sendOwnerNote(w.deps), true);
  assert.equal(await sendOwnerNote(w.deps), false);
  assert.equal(w.sent.length, 1);
});

test("a failed send keeps the note for the next run", async () => {
  const w = world(note(), true);
  await assert.rejects(sendOwnerNote(w.deps));
  assert.ok(w.value);
});

test("an old, empty or broken note is dropped without a message", async () => {
  for (const v of [note({ created_ms: NOW - 25 * 3600 * 1000 }), note({ created_ms: undefined }), note({ text: " " }), "not json", "null"]) {
    const w = world(v);
    assert.equal(await sendOwnerNote(w.deps), false);
    assert.equal(w.sent.length, 0);
    assert.equal(w.value, null);
  }
});

test("a newer note that lands during the send is kept", async () => {
  const w = world(note());
  const newer = note({ text: "newer" });
  const { send } = w.deps;
  w.deps.send = async (...a) => { await send(...a); w.value = newer; };
  await sendOwnerNote(w.deps);
  assert.equal(w.value, newer);
});
