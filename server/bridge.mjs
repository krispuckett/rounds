// The desktop app's way in. Rounds installed as a Claude artifact runs in a window that may not
// make network calls, so it starts this program and talks to it in lines of JSON over stdin and
// stdout. Each request is passed to the Rounds server on this Mac, and its answer comes back on
// one line: text as text, anything else as base64.
//
//   in:  {"id":1,"url":"/api/index","method":"GET","body":"..."}   (or {"id":2,"open":"claude://…"})
//   out: {"id":1,"status":200,"type":"application/json","text":"…"} (or "b64", or "error")
//        {"event":"starting"}  while it starts Rounds, which then runs as long as the window does
//
// When nothing answers on Rounds' port, it starts Rounds itself: the copy the MCP server runs
// (from rounds init), else the one in the Rounds folder. Errors it can say: "unset" (Rounds was
// never set up on this Mac) and "down" (it couldn't be started).
//
// No dependencies, so the app can run it from its own copy: node --input-type=module -e <this file>.
// A URL argument points it somewhere else and never starts anything (the tests use that).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";

const HOME = os.homedir();
const at = (n) => path.join(HOME, n);
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
// where Rounds keeps things, as server/config.mjs decides it
const DATA = process.env.ROUNDS_HOME || process.env.WORKBENCH_HOME || (!fs.existsSync(at(".rounds")) && fs.existsSync(at(".workbench")) ? at(".workbench") : at(".rounds"));
const PORT = Number(process.env.ROUNDS_PORT || process.env.WORKBENCH_PORT || read(path.join(DATA, "config.json"))?.port || 4797);
const given = process.argv.slice(1).find((a) => /^https?:\/\//.test(a));
const BASE = (given || `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
const TEXT = /^(text\/|application\/(json|javascript)|image\/svg)/;

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const refused = (e) => e?.cause?.code === "ECONNREFUSED";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The Rounds this Mac runs: the MCP server's (Claude Code's own config names it), else the copy
// init made in the Rounds folder.
function roundsBin() {
  const cfg = read(path.join(process.env.CLAUDE_CONFIG_DIR || HOME, ".claude.json"));
  const args = cfg?.mcpServers?.rounds?.args;
  const mcp = Array.isArray(args) ? args.find((a) => /[\\/]bin[\\/]rounds\.mjs$/.test(String(a))) : null;
  return [mcp, path.join(DATA, "app", "bin", "rounds.mjs")].find((f) => f && fs.existsSync(f)) || null;
}

let server = null;
let starting = null;
function startRounds() {
  starting ||= (async () => {
    const bin = roundsBin();
    if (!bin) throw new Error("unset");
    out({ event: "starting" });
    server = spawn(process.execPath, [bin, "--no-open"], { stdio: "ignore", env: { ...process.env, ROUNDS_PORT: String(PORT) } });
    let ended = false;
    server.once("exit", () => { ended = true; server = null; });
    server.once("error", () => { ended = true; server = null; });
    // the first time, Rounds reads every session before it serves, which can take a while
    for (const t0 = Date.now(); !ended && Date.now() - t0 < 180e3; await sleep(300)) {
      if (await fetch(BASE + "/api/version").then(() => true, () => false)) return;
    }
    server?.kill();
    throw new Error("down");
  })();
  // a failed start can be tried again by a later request
  starting.catch(() => { starting = null; });
  return starting;
}

async function forward(q) {
  const r = await fetch(BASE + q.url, {
    method: q.method || "GET",
    headers: q.type ? { "content-type": q.type } : undefined,
    body: q.body == null ? undefined : q.b64 ? Buffer.from(q.body, "base64") : q.body,
  });
  const type = r.headers.get("content-type") || "";
  const bytes = Buffer.from(await r.arrayBuffer());
  return TEXT.test(type) ? { id: q.id, status: r.status, type, text: bytes.toString("utf8") } : { id: q.id, status: r.status, type, b64: bytes.toString("base64") };
}

async function ask(q) {
  // only links to a Claude session open from here
  if (q.open != null) {
    if (!/^claude:\/\/claude\.ai\/[\w/-]+$/.test(String(q.open))) return out({ id: q.id, error: "not a session link" });
    return execFile("open", [q.open], (e) => out({ id: q.id, status: e ? 500 : 200, text: "" }));
  }
  if (typeof q.url !== "string" || !q.url.startsWith("/api/")) return out({ id: q.id, error: "not a Rounds request" });
  try {
    out(await forward(q));
  } catch (e) {
    if (!refused(e)) return out({ id: q.id, error: String(e?.message || e) });
    if (given) return out({ id: q.id, error: "Rounds isn't running" });
    try {
      await startRounds();
      out(await forward(q));
    } catch (e2) {
      out({ id: q.id, error: e2?.message === "unset" ? "unset" : "down" });
    }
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
// the window closed: nothing more is coming, and a Rounds started here stops with it
process.on("exit", () => server?.kill());
process.on("SIGTERM", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));
