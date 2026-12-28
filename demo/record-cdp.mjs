// Record the presentation in REAL TIME over CDP Page.screencastFrame.
// One Chrome process, one page load, no per-frame restarts (that approach
// flickered: the data-URI screenshot raced virtual-time screenshots).
//
// Usage: node record-cdp.mjs [outDir] [waitSeconds] [port]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const OUT = process.argv[2] ?? "D:/jet/code/js/dsh-subagent-atomcode/demo/sc";
const WAIT = Number(process.argv[3] ?? 62);
const PORT = Number(process.argv[4] ?? 9333);
// Rendering scale: 2 records a 2560x1720 bitmap of the same 1280x860 CSS layout
// (a genuinely sharper capture, for the publish-quality render).
// SCALE enlarges the VIEWPORT (CSS px). Page scale factors do not reach the
// screencast bitmap, so a sharp 1.5x render needs the matching 1.5x stylesheet
// (presentation-hq.html) plus this viewport.
const SCALE = Number(process.argv[5] ?? 1);
const W = 1280 * SCALE;
const H = 860 * SCALE;
const CHROME = "C:/Users/Jet/scoop/apps/chromium/154.0.8037.93-r1689415/chrome.exe";
const PAGE_FILE = process.argv[6] ?? "presentation.html";
// JPEG screencast keeps the frame rate up; PNG encoding a 1920x1290 frame costs
// so much that the stream drops to ~7 fps.
const FORMAT = process.argv[7] ?? "png";
const QUALITY = Number(process.argv[8] ?? 92);
const EXT = FORMAT === "jpeg" ? "jpg" : "png";
const PAGE = `file:///D:/jet/code/js/dsh-subagent-atomcode/demo/${PAGE_FILE}`;

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", "--no-sandbox",
  `--remote-debugging-port=${PORT}`,
  `--window-size=${W},${H}`,
  `--user-data-dir=${OUT}/profile`,
  "about:blank",
], { stdio: "ignore" });

let target;
for (let i = 0; i < 60; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    target = list.find((t) => t.type === "page");
    if (target) break;
  } catch { /* not up yet */ }
  await sleep(250);
}
if (!target) { console.error("no page target"); chrome.kill(); process.exit(1); }
console.log("target:", target.url);

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let nextId = 0;
const pending = new Map();
const frames = [];
let loaded = false;
let lastSec = null;
let elapsed = 0;

/** CDP timestamps come as seconds-since-epoch (~1.79e9) or ms-since-epoch (~1.79e12) depending on the run. */
const toSec = (ts) => (ts > 1e11 ? ts / 1000 : ts);

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id !== undefined) {
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
    return;
  }
  if (msg.method === "Page.loadEventFired") {
    loaded = true;
    return;
  }
  if (msg.method === "Page.screencastFrame") {
    const { data, metadata, sessionId } = msg.params;
    if (loaded) {
      const sec = toSec(metadata.timestamp);
      if (lastSec !== null) elapsed += Math.max(0, sec - lastSec);
      lastSec = sec;
      frames.push({ t: elapsed, b64: data });
    }
    send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  }
};

function send(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

await send("Page.enable");
// Force the exact design viewport: the headless window's viewport measured 1258x706 otherwise.
await send("Emulation.setDeviceMetricsOverride", {
  width: W, height: H, deviceScaleFactor: 1, mobile: false,
});
await send("Page.startScreencast", { format: FORMAT, quality: QUALITY, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
await send("Page.navigate", { url: PAGE });

const startWall = Date.now();
await sleep(WAIT * 1000);
await send("Page.stopScreencast").catch(() => {});
console.log("frames captured:", frames.length, "wall seconds:", ((Date.now() - startWall) / 1000).toFixed(1));

const manifest = [];
for (let i = 0; i < frames.length; i++) {
  const name = `f${String(i).padStart(5, "0")}.${EXT}`;
  writeFileSync(`${OUT}/${name}`, Buffer.from(frames[i].b64, "base64"));
  manifest.push({ file: name, t: Math.round(frames[i].t * 1000) });
}
writeFileSync(`${OUT}/frames.json`, JSON.stringify(manifest));
console.log("first t", manifest[0]?.t, "last t", manifest[manifest.length - 1]?.t);
console.log("saved to", OUT);

ws.close();
chrome.kill();
