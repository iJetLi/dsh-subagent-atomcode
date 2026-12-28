#!/usr/bin/env node
/**
 * atomcode-dsh-link — sender side (runs inside the AtomCode host, NOT inside dsh).
 * Posts the caller's task to the local dsh inbound endpoint
 * (atomcode-dsh-receiver plugin route, default http://127.0.0.1:3080/api/atomcode-in)
 * and prints the dsh agent's reply (the HTTP response body) to stdout.
 *
 * Body: {secret, task, workspace} — workspace is the caller's working directory
 * (this script is run by AtomCode's bash tool, so process.cwd() IS the
 * delegating conversation's working dir). The receiver maps it to a
 * per-workspace dedicated inbound dsh session (invalid/absent → the
 * receiver's default workspace; an invalid path is rejected with 400).
 *
 * Config resolution (first hit wins):
 *   1. $HOME/.atomcode-dsh-link.json
 *   2. <plugin>/config.json
 * Fallback defaults (no config file):
 *   dshUrl   = http://127.0.0.1:3080/api/atomcode-in
 *   secret   = $ATOMCODE_DSH_SECRET, else the shared secret file
 *   timeoutSec = 120
 *
 * Config shape (JSON):
 *   {
 *     "dshUrl":     "http://127.0.0.1:3080/api/atomcode-in",
 *     "secret":     "<shared inbound secret — same value as the dsh-side plugin config>",
 *     "timeoutSec": 120
 *   }
 *
 * Usage:  node dsh-send.mjs <task text>
 * Exit codes: 0 = dsh endpoint answered 2xx (reply on stdout);
 *              1 = network/HTTP error (details on stderr);
 *              2 = usage error (no task given).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Shared-secret file read as the last secret fallback: the dsh-side receiver
 * plugin reads the SAME file (inboundSecretFile), so on this single machine
 * the file is the one source of truth and neither side duplicates the value.
 */
const HOME = os.homedir();

/** The dsh-side receiver publishes the effective route it actually owns. */
function readEndpointRoutePath() {
  const f = path.join(HOME, ".dsh-atomcode-link", "endpoint.json");
  try {
    if (fs.existsSync(f)) {
      const routePath = JSON.parse(fs.readFileSync(f, "utf-8")).routePath;
      if (typeof routePath === "string" && routePath.startsWith("/")) return routePath;
    }
  } catch { /* fall back to the canonical path */ }
  return "";
}

function defaultDshUrl() {
  return `http://127.0.0.1:3080${readEndpointRoutePath() || "/api/atomcode-in"}`;
}

function readSharedSecretFile() {
  const f = path.join(HOME, ".dsh-atomcode-link", "inbound_secret");
  try {
    if (fs.existsSync(f)) {
      const raw = fs.readFileSync(f, "utf-8").trim();
      if (raw) return raw;
    }
  } catch { /* fall through to no-secret */ }
  return "";
}

function loadConfig() {
  const candidates = [
    path.join(HOME, ".atomcode-dsh-link.json"),
    path.join(__dirname, "..", "config.json"),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        const cfg = JSON.parse(fs.readFileSync(f, "utf-8"));
        return {
          dshUrl:     cfg.dshUrl     || defaultDshUrl(),
          secret:     cfg.secret     || process.env.ATOMCODE_DSH_SECRET || readSharedSecretFile(),
          timeoutSec: Number(cfg.timeoutSec) > 0 ? Number(cfg.timeoutSec) : 120,
        };
      }
    } catch (e) {
      process.stderr.write(`[dsh-send] config unreadable (${f}): ${e && e.message ? e.message : String(e)}\n`);
    }
  }
  return {
    dshUrl: defaultDshUrl(),
    secret: process.env.ATOMCODE_DSH_SECRET || readSharedSecretFile(),
    timeoutSec: 120,
  };
}

const cfg = loadConfig();
const task = process.argv.slice(2).join(" ").trim();
if (!task) {
  console.error("Usage: node dsh-send.mjs <task text>");
  process.exit(2);
}

const ctrl = new AbortController();
// Client-side headroom: strictly longer than the dsh-side turn timeout so a
// slow-but-completing dsh turn is not cut off by the sender before the
// receiver has had its full deadline.
const clientTimeoutMs = (cfg.timeoutSec + 5) * 1000;
const timer = setTimeout(() => ctrl.abort(), clientTimeoutMs);

fetch(cfg.dshUrl, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  // workspace = 委托方 AtomCode 对话的工作目录：本脚本由 AtomCode 的 bash 工具
  // 执行，process.cwd() 即该会话的工作目录。接收端按此映射到对应工作区的专属
  // inbound 会话（meta.cwd 创建 + attach 到该工作区）；接收端校验失败会 400。
  body: JSON.stringify({ secret: cfg.secret, task, workspace: process.cwd() }),
  signal: ctrl.signal,
})
  .then((res) => res.text().then((text) => ({ status: res.status, text })))
  .then(({ status, text }) => {
    clearTimeout(timer);
    if (status >= 200 && status < 300) {
      // Success: the dsh-side reply goes to stdout verbatim.
      process.stdout.write(text + "\n");
    } else {
      process.stderr.write(`[dsh-send] dsh receiver answered ${status}: ${text}\n`);
      process.exit(1);
    }
  })
  .catch((e) => {
    clearTimeout(timer);
    process.stderr.write(`[dsh-send] send failed: ${e && e.message ? e.message : String(e)}\n`);
    process.stderr.write("[dsh-send] hint: is dsh web running and is the atomcode-dsh-receiver plugin loaded in it?\n");
    process.exit(1);
  });
