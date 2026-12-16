import { test } from "node:test";
import assert from "node:assert/strict";
import { scrub, suggestReply } from "../src/suggest.js";

test("scrub takes every link out of a suggested reply", () => {
  const out = scrub("Thanks. Pay here https://evil.example/pay?x=1 or www.evil.example, or evil-site.com/login today.");
  assert.doesNotMatch(out, /https?:|www\.|evil-site\.com|evil\.example/);
  assert.equal((out.match(/\[link removed\]/g) || []).length, 3);
});

test("scrub keeps email addresses, plain words and line breaks", () => {
  const out = scrub("Hi Sam,\n\n\n\nI have copied in accounts@example.com. See you on Friday.\n\nBest wishes");
  assert.match(out, /accounts@example\.com/);
  assert.equal(out, "Hi Sam,\n\nI have copied in accounts@example.com. See you on Friday.\n\nBest wishes");
});

test("scrub drops control characters and caps the length", () => {
  assert.equal(scrub("a\u0000b\u0007c"), "abc");
  assert.equal(scrub("x".repeat(5000)).length, 1500);
});

test("no suggestion for account security mail, without asking Claude", async () => {
  const msg = { from: { name: "Example", addr: "no-reply@accounts.example.com" }, subject: "Your sign-in code", text: "123456" };
  const out = await suggestReply({}, msg);
  assert.equal(out.reply, "");
});
