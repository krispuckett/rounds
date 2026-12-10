// The desktop app's way in. Rounds installed as a Claude artifact runs in a window that may not
// make network calls, so it starts this program and talks to it in lines of JSON over stdin and
// stdout. Each request is passed to the Rounds server already running on this Mac, and its answer
// comes back on one line: text as text, anything else as base64.
//
//   in:  {"id":1,"url":"/api/index","method":"GET","body":"..."}   (or {"id":2,"open":"claude://…"})
//   out: {"id":1,"status":200,"type":"application/json","text":"…"} (or "b64", or "error")
//
// No dependencies, so the app can run it from its own copy: node --input-type=module -e <this file>.
import { execFile } from "node:child_process";

const BASE = (process.argv.slice(1).find((a) => /^https?:\/\//.test(a)) || "http://127.0.0.1:4797").replace(/\/$/, "");
const TEXT = /^(text\/|application\/(json|javascript)|image\/svg)/;

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

async function ask(q) {
  // only links to a Claude session open from here
  if (q.open != null) {
    if (!/^claude:\/\/claude\.ai\/[\w/-]+$/.test(String(q.open))) return out({ id: q.id, error: "not a session link" });
    return execFile("open", [q.open], (e) => out({ id: q.id, status: e ? 500 : 200, text: "" }));
  }
  if (typeof q.url !== "string" || !q.url.startsWith("/api/")) return out({ id: q.id, error: "not a Rounds request" });
  try {
    const r = await fetch(BASE + q.url, {
      method: q.method || "GET",
      headers: q.type ? { "content-type": q.type } : undefined,
      body: q.body == null ? undefined : q.b64 ? Buffer.from(q.body, "base64") : q.body,
    });
    const type = r.headers.get("content-type") || "";
    const bytes = Buffer.from(await r.arrayBuffer());
    out(TEXT.test(type) ? { id: q.id, status: r.status, type, text: bytes.toString("utf8") } : { id: q.id, status: r.status, type, b64: bytes.toString("base64") });
  } catch (e) {
    out({ id: q.id, error: e?.cause?.code === "ECONNREFUSED" ? "Rounds isn't running" : String(e?.message || e) });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\n")) >= 0; ) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let q;
    try { q = JSON.parse(line); } catch { continue; }
    ask(q);
  }
});
// the window closed: nothing more is coming
process.stdin.on("end", () => process.exit(0));
