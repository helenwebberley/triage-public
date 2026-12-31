import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { servePage } from "../src/web.js";

const get = (path, init) => servePage(new Request(`https://triage.example.com${path}`, init));
const file = (name) => readFileSync(new URL(`../../web/${name}`, import.meta.url));

test("pages, styles and pictures arrive byte for byte", async () => {
  for (const [path, name, type] of [["/", "index.html", "text/html"], ["/about", "about.html", "text/html"], ["/shell.js", "shell.js", "text/javascript"], ["/icons/icon-192.png", "icons/icon-192.png", "image/png"]]) {
    const r = get(path);
    assert.equal(r.status, 200, path);
    assert.ok(r.headers.get("content-type").startsWith(type), path);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), file(name), path);
  }
});

test("an unchanged page is not sent again, and each has one address", () => {
  const etag = get("/").headers.get("etag");
  assert.equal(get("/", { headers: { "if-none-match": `W/${etag}` } }).status, 304);
  assert.equal(get("/about.html?x=1").headers.get("location"), "/about?x=1");
  assert.equal(get("/index.html").headers.get("location"), "/");
});

test("everything else is left for the Worker", () => {
  for (const p of ["/health", "/telegram", "/privacy", "/oauth/callback", "/constructor", "/__proto__", "/nope.html"]) assert.equal(get(p), null, p);
  assert.equal(get("/", { method: "POST" }), null);
});
