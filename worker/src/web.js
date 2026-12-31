// The public pages (web/), served by the Worker from inside its own code
// (docs/DECISIONS.md 26). Returns null for anything that is not one of them.

import files from "./web-files.js";

export function servePage(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  const path = url.pathname;
  // One address per page: /about, not /about.html, and / rather than /index.
  const tidy = path === "/index" || path === "/index.html" ? "/" : path.endsWith(".html") && Object.hasOwn(files, path) ? path.slice(0, -5) : path;
  if (tidy !== path) return new Response(null, { status: 307, headers: { location: tidy + url.search } });
  const key = path === "/" ? "/index.html" : Object.hasOwn(files, path) ? path : `${path}.html`;
  if (!Object.hasOwn(files, key)) return null;
  const file = files[key];
  const headers = { "content-type": file.type, etag: file.etag, "cache-control": "public, max-age=0, must-revalidate" };
  const seen = (request.headers.get("if-none-match") || "").split(",").map((s) => s.trim().replace(/^W\//, ""));
  if (seen.includes(file.etag)) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : Uint8Array.from(atob(file.body), (c) => c.charCodeAt(0)), { headers });
}
