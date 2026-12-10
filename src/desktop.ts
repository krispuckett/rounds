// Rounds as a Claude artifact, installed as an app on this Mac. Its window may not make network
// calls, so the app starts server/bridge.mjs with Node and sends every /api/ request through it to
// the Rounds server on this Mac (the bridge starts one when none is running): fetches, pictures and
// published pages alike. The rest of the canvas doesn't know the difference. Served from
// localhost, none of this runs.
//
// Only a copy in the person's own Claude account may read their files, so someone opening another
// person's copy gets the way to make their own instead.
import BRIDGE from "../server/bridge.mjs?raw";

type Reply = { id: number; status?: number; type?: string; text?: string; b64?: string; error?: string; event?: string };
type Proc = {
  stdout: { on(e: "data", f: (s: string) => void): void };
  stdin: { write(s: string): Promise<unknown> };
  on(e: "exit" | "error", f: () => void): void;
};
// the parts of the desktop capability this file uses (the full shape is Claude's desktop.d.ts)
type Desktop = {
  install: { state(): Promise<string>; request(): Promise<string>; open?(): Promise<string> };
  permissions?: { state(n: string): Promise<string>; request(n: string[]): Promise<Record<string, string>>; manage(): Promise<void> };
  childProcess?: { spawn(cmd: string, args: string[]): Proc; exec(cmd: string, o?: { timeout?: number }): Promise<{ stdout: string }> };
  fs?: { readdir(p: string): Promise<{ name: string; isDirectory: boolean }[]>; exists(p: string): Promise<boolean> };
  os?: { homedir(): Promise<string> };
  app?: { dock: { setIcon(png: string): Promise<unknown> } };
};

const W = window as unknown as { claude?: { use(name: string): Promise<unknown> } };
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;
export const inArtifact = typeof W.claude?.use === "function" || (location.protocol === "https:" && !LOCAL.test(location.hostname));

let desk: Desktop | null = null;
let node = "";
let proc: Proc | null = null;
let seq = 0;
let starts: number[] = [];
const replies = new Map<number, (r: Reply) => void>();
let markUp!: () => void;
const up = new Promise<void>((r) => (markUp = r));

function start() {
  // a bridge that keeps dying is left down rather than started over and over
  starts = starts.filter((t) => Date.now() - t < 60e3);
  if (starts.length >= 3 || !desk?.childProcess) return;
  starts.push(Date.now());
  const p = desk.childProcess.spawn(node, ["--input-type=module", "-e", BRIDGE]);
  let buf = "";
  p.stdout.on("data", (chunk) => {
    buf += chunk;
    for (let i; (i = buf.indexOf("\n")) >= 0; ) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let r: Reply;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.event === "starting") { say("Starting Rounds…"); showing = "starting"; continue; }
      heard(r);
      replies.get(r.id)?.(r);
      replies.delete(r.id);
    }
  });
  const gone = () => {
    if (proc !== p) return;
    proc = null;
    for (const [id, f] of replies) f({ id, error: "the bridge stopped" });
    replies.clear();
  };
  p.on("exit", gone);
  p.on("error", gone);
  proc = p;
}

async function send(q: Record<string, unknown>): Promise<Reply> {
  await up;
  if (!proc) start();
  const p = proc;
  if (!p) return { id: 0, error: "the bridge stopped" };
  const id = ++seq;
  return new Promise((resolve) => {
    replies.set(id, resolve);
    p.stdin.write(JSON.stringify({ ...q, id }) + "\n").catch(() => { replies.delete(id); resolve({ id, error: "the bridge stopped" }); });
  });
}

const bytes = (b64: string) => {
  const s = atob(b64);
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return a;
};
const ok = (r: Reply) => !r.error && !!r.status && r.status < 400;
const isApi = (v: unknown): v is string => typeof v === "string" && v.startsWith("/api/");

/** Opens a link to a Claude session; in the app, through the bridge, since the window can't. */
export function openLink(href: string) {
  if (!inArtifact) { location.href = href; return; }
  send({ open: href });
}

// ---- fetch ------------------------------------------------------------------------------------
function patchFetch() {
  const orig = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!isApi(input)) return orig(input, init);
    const h = new Headers(init?.headers);
    const body = init?.body;
    const r = await send({
      url: input,
      method: init?.method || "GET",
      type: h.get("content-type") || undefined,
      body: typeof body === "string" ? body : undefined,
    });
    if (r.error) throw new TypeError(r.error);
    const empty = r.status === 204 || r.status === 304;
    return new Response(empty ? null : r.b64 != null ? bytes(r.b64) : r.text ?? "", { status: r.status, headers: { "content-type": r.type || "" } });
  };
}

// ---- pictures and pages -----------------------------------------------------------------------
// A picture's /api/ address becomes a blob of its bytes; one fetched before is set at once, so a
// size swap on the canvas never shows an empty frame. A page goes into its frame as srcdoc.
const blobs = new Map<string, string>();
const loading = new Map<string, Promise<string>>();
const wanted = new WeakMap<Element, string>();
const pending = new WeakMap<HTMLImageElement, Promise<unknown>>();

function blobOf(url: string) {
  let p = loading.get(url);
  if (!p) {
    p = send({ url }).then((r) => {
      if (!ok(r)) throw new Error(r.error || String(r.status));
      const b = URL.createObjectURL(new Blob([r.b64 != null ? bytes(r.b64) : r.text ?? ""], { type: r.type }));
      blobs.set(url, b);
      return b;
    });
    p.catch(() => loading.delete(url));
    loading.set(url, p);
  }
  return p;
}

function patchPictures() {
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
  const setSrc = (el: HTMLImageElement, v: string) => src.set!.call(el, v);
  const setAttr = Element.prototype.setAttribute;
  const decode = HTMLImageElement.prototype.decode;

  const picture = (el: HTMLImageElement, url: string) => {
    wanted.set(el, url);
    const have = blobs.get(url);
    if (have) { pending.delete(el); return setSrc(el, have); }
    const p = blobOf(url).then(
      (b) => { if (wanted.get(el) === url) setSrc(el, b); },
      () => { if (wanted.get(el) === url) setSrc(el, "data:,"); }, // its error event, as a missing file gives
    );
    pending.set(el, p);
  };
  const page = (el: HTMLIFrameElement, url: string) => {
    wanted.set(el, url);
    send({ url }).then((r) => { if (wanted.get(el) === url) setAttr.call(el, "srcdoc", ok(r) ? r.text ?? "" : ""); });
  };

  Object.defineProperty(HTMLImageElement.prototype, "src", {
    ...src,
    set(this: HTMLImageElement, v: string) {
      if (isApi(v)) return picture(this, v);
      wanted.delete(this);
      setSrc(this, v);
    },
  });
  Element.prototype.setAttribute = function (this: Element, name: string, v: string) {
    if (name === "src" && isApi(v)) {
      if (this instanceof HTMLImageElement) return picture(this, v);
      if (this instanceof HTMLIFrameElement) return page(this, v);
    }
    if (name === "src") wanted.delete(this);
    return setAttr.call(this, name, v);
  };
  // decode() right after setting src waits for the bytes, as it would for a file
  HTMLImageElement.prototype.decode = function (this: HTMLImageElement) {
    const p = pending.get(this);
    return p ? p.then(() => decode.call(this)) : decode.call(this);
  };
}

// ---- links ------------------------------------------------------------------------------------
function patchLinks() {
  document.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest?.("a[href^='claude://']");
    if (!a || e.defaultPrevented) return;
    e.preventDefault();
    openLink(a.getAttribute("href")!);
  });
}

// ---- the window: install, access, icon --------------------------------------------------------
let sheet: HTMLDivElement | null = null;
let showing = "";
const SETUP = "npx github:krispuckett/rounds init";
const line = (text: string, muted = false) => {
  const p = document.createElement("p");
  p.style.cssText = `margin:0;max-width:34em;${muted ? "color:var(--muted,#8a857a)" : ""}`;
  p.textContent = text;
  return p;
};
// a command to run, on a fill, with its own Copy
function command(text: string) {
  const row = document.createElement("div");
  row.style.cssText = "display:flex;align-items:center;gap:4px;padding:4px 4px 4px 14px;border-radius:12px;background:var(--faint,rgba(23,21,15,.06));font:500 13px/1 var(--font-mono,ui-monospace,monospace)";
  const code = document.createElement("code");
  code.style.cssText = "font:inherit;white-space:nowrap;user-select:all";
  code.textContent = text;
  const copy = document.createElement("button");
  copy.textContent = "Copy";
  copy.style.cssText = "min-width:44px;height:30px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:560 12.5px/1 Geist,system-ui,sans-serif;cursor:pointer";
  copy.onclick = () => navigator.clipboard.writeText(text).then(() => { copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1600); }, () => {});
  row.append(code, copy);
  return row;
}
function say(text: string, button?: string, onPress?: () => void, more: Node[] = []) {
  if (!sheet) {
    sheet = document.createElement("div");
    sheet.style.cssText = "position:fixed;inset:0;z-index:100;display:grid;place-content:center;justify-items:center;gap:18px;background:var(--wall,#f6f4ef);color:var(--ink,#17150f);font:500 15px/1.4 Geist,system-ui,sans-serif;text-align:center;padding:24px";
    document.body.appendChild(sheet);
  }
  showing = "";
  sheet.replaceChildren(line(text), ...more);
  if (button && onPress) {
    const b = document.createElement("button");
    b.textContent = button;
    b.style.cssText = "height:36px;padding:0 16px;border:0;border-radius:999px;background:var(--ink,#17150f);color:#fff;font:560 13.5px/1 Geist,system-ui,sans-serif;cursor:pointer";
    b.onclick = onPress;
    sheet.appendChild(b);
  }
}
const quiet = () => { sheet?.remove(); sheet = null; showing = ""; };
const again = () => location.reload();

// What the bridge's answers say about Rounds itself: it started, it was never set up, it won't run.
function heard(r: Reply) {
  if (r.error === "unset" && showing !== "unset") {
    say("Rounds isn't set up on this Mac yet. Run this in Terminal, then try again.", "Try again", again, [command(SETUP)]);
    showing = "unset";
  } else if (r.error === "down" && showing !== "down") {
    say("Rounds didn't start.", "Try again", again);
    showing = "down";
  } else if (!r.error && showing === "starting") quiet();
}

// For someone holding another person's copy: how to make their own.
function storefront() {
  const mark = document.createElement("img");
  mark.src = "./favicon.svg";
  mark.alt = "";
  mark.width = mark.height = 40;
  say("Rounds lays out everything your Claude sessions make on one canvas. To get your own, run this in Terminal:", undefined, undefined, [
    command(SETUP),
    line("Then ask Claude Code to install Rounds as an app."),
  ]);
  sheet!.prepend(mark);
  showing = "storefront";
}

// Whether the person looking owns this copy: true, false, or null when Claude doesn't say in time.
async function mine(): Promise<boolean | null> {
  if (!W.claude?.use) return null;
  const u = (await Promise.race([
    W.claude!.use("user").catch(() => null),
    new Promise((r) => setTimeout(() => r(undefined), 4000)),
  ])) as { isOwner?(): Promise<boolean> } | null | undefined;
  if (u === undefined) return null;
  if (!u?.isOwner) return false;
  return u.isOwner().catch(() => null);
}

async function findNode(d: Desktop) {
  const home = await d.os!.homedir();
  const nvm = `${home}/.nvm/versions/node`;
  const n = (v: string) => v.replace(/^v/, "").split(".").map(Number);
  const newer = (a: string, b: string) => { const x = n(a), y = n(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (y[i] || 0) - (x[i] || 0); return 0; };
  try {
    for (const v of (await d.fs!.readdir(nvm)).filter((e) => e.isDirectory).map((e) => e.name).sort(newer)) {
      if (await d.fs!.exists(`${nvm}/${v}/bin/node`)) return `${nvm}/${v}/bin/node`;
    }
  } catch {}
  for (const p of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) if (await d.fs!.exists(p).catch(() => false)) return p;
  try { return (await d.childProcess!.exec("/bin/zsh -lc 'command -v node'", { timeout: 8000 })).stdout.trim().split("\n").pop() || ""; } catch { return ""; }
}

async function run(d: Desktop) {
  node = await findNode(d);
  if (!node) return say("Rounds needs Node on this Mac.");
  quiet();
  start();
  markUp();
}

async function access(d: Desktop) {
  const s = await d.permissions!.state("full-access").catch(() => "unavailable");
  if (s === "granted") return run(d);
  if (s === "prompt") return say("Rounds reads your Claude sessions on this Mac.", "Allow", async () => {
    await d.permissions!.request(["full-access"]).catch(() => null);
    access(d);
  });
  if (s === "denied") return say("Rounds can't read your sessions.", "Change", async () => { await d.permissions!.manage().catch(() => null); access(d); });
  // someone else's copy never gets it; for the owner, it isn't known yet while Claude signs in
  if ((await mine()) === false) return storefront();
  say("Waiting for Claude…");
  setTimeout(() => access(d), 3000);
}

async function notInstalled(d: Desktop | null) {
  if ((await mine()) === false) return storefront();
  const s = await d?.install.state().catch(() => "unavailable");
  if (s === "available") return say("Rounds runs as an app on your Mac.", "Install", () => { d!.install.request().then(() => notInstalled(d), () => {}); });
  if (s === "installed" && d?.install.open) return say("Rounds is installed.", "Open", () => { d.install.open!().catch(() => {}); });
  say("Open this in the Claude desktop app to install Rounds.");
}

// The Dock icon: the Rounds mark on a paper tile.
async function icon(d: Desktop) {
  const mark = new Image();
  mark.src = "./favicon.svg";
  await mark.decode();
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  g.fillStyle = "#f6f4ef";
  g.beginPath();
  g.roundRect(24, 24, 208, 208, 46);
  g.fill();
  g.drawImage(mark, 64, 64, 128, 128);
  await d.app!.dock.setIcon(c.toDataURL("image/png"));
}

async function boot() {
  // claude.use arrives after this script's first run
  for (let i = 0; !W.claude?.use && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
  const d = ((await W.claude?.use("desktop").catch(() => null)) ?? null) as Desktop | null;
  if (!d?.childProcess) return notInstalled(d);
  desk = d;
  icon(d).catch(() => {});
  access(d);
}

if (inArtifact) {
  patchFetch();
  patchPictures();
  patchLinks();
  boot();
}
