import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// The SQL each project is handed. It is prose in a document, so it is run here
// from that document, against the real schema. The document is not in the public
// copy, so there these are skipped.
let doc = "";
try { doc = readFileSync(new URL("../../docs/NUDGES.md", import.meta.url), "utf8"); } catch {}
const skip = !doc;
const sql = (start) => doc.split("\n").map((l) => l.slice(l.indexOf(start))).find((l) => l.startsWith(start)).match(/^.*?;(?=\s|$)/)[0].replaceAll("SLUG", "garden-app");

function open() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../nudges.sql", import.meta.url), "utf8"));
  db.exec("INSERT INTO projects (slug, name) VALUES ('garden-app', 'Garden App'), ('other', 'Other')");
  return db;
}

test("a project adds a job once, and adding it again keeps its wait", { skip }, () => {
  const db = open(), add = sql("INSERT INTO jobs");
  db.exec(add);
  db.exec("UPDATE jobs SET waiting_since = 5, nudges = 2");
  db.exec(add);
  const get = () => ({ ...db.prepare("SELECT COUNT(*) AS n, waiting_since, nudges, status FROM jobs").get() });
  assert.deepEqual(get(), { n: 1, waiting_since: 5, nudges: 2, status: "waiting" });
  db.exec(sql("UPDATE jobs SET status = 'closed'"));
  assert.equal(get().status, "closed");
  db.exec(add); // needed again: a fresh wait
  assert.equal(get().nudges, 0);
  assert.ok(get().waiting_since > 5);
});

test("a project collects its own answers, once", { skip }, () => {
  const db = open(), collect = sql("UPDATE answers SET taken_at");
  db.exec(sql("INSERT INTO jobs"));
  db.exec("INSERT INTO answers (project, job_id, kind, text) VALUES ('garden-app', 1, 'reply', 'Blue'), ('other', NULL, 'idea', 'Not yours'), (NULL, NULL, 'idea', 'No project yet')");
  const got = db.prepare(collect).all();
  assert.deepEqual(got.map((r) => [r.text, r.key]), [["Blue", "short-key"]]);
  assert.equal(db.prepare(collect).all().length, 0);
  db.exec("UPDATE answers SET taken_at = taken_at - 8000"); // taken but never finished
  assert.equal(db.prepare(collect).all().length, 1);
  db.exec(sql("UPDATE answers SET outcome").replace("= ID", "= 1"));
  db.exec("UPDATE answers SET taken_at = taken_at - 8000");
  assert.equal(db.prepare(collect).all().length, 0);
});
