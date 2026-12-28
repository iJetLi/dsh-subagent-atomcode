/**
 * @atomcode/dsh-subagent-atomcode — persistent ACP session tools.
 *
 * Complements the config-only `subagent_atomcode` backend (one-shot isolated
 * delegation via @deepseek-ai/dsh-subagent-acp) with a resident-session tool
 * family: this plugin keeps `atomcode acp` servers alive per working directory
 * and exposes multi-turn chat plus read-only CLI info queries.
 *
 * Design constraints (dsh-wechat / dsh-atomcode-link precedent):
 * - zero @deepseek-ai/* runtime deps; dynamic ctx access only
 * - config comes from the composition row `config:` block
 * - single source file so the DSH loader never resolves relative TS imports
 */

import { spawn, type ChildProcess } from "node:child_process";
import { Readable as NodeReadable, Writable as NodeWritable } from "node:stream";
import { randomUUID } from "node:crypto";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

export const name = "atomcode-link-tools";
export const inject = ["tools"];

/** Config accepted from the composition row's `config:` block. */
export interface PluginConfig {
  /** Auto-answer policy for the child's `session/request_permission` prompts. Default `allow`. */
  permission?: "allow" | "reject";
  /** Idle seconds before a server with zero sessions is reaped. Default 900. */
  idleTimeoutSeconds?: number;
  /** AtomCode executable. Default `atomcode`. */
  command?: string;
  /** Extra CLI args before `acp`. Default `[]`. */
  extraArgs?: string[];
}

interface AcpTextChunk {
  sessionUpdate: string;
  content?: { type?: string; text?: string };
}

interface SessionEntry {
  sessionKey: string;
  acpSessionId: string;
  cwd: string;
  label?: string;
  createdAt: number;
  lastUsed: number;
}

interface ServerEntry {
  cwd: string;
  server: ResidentServer;
  lastUsed: number;
}

const FAIL = (error: string, extra: Record<string, unknown> = {}) => ({
  ok: false as const,
  error,
  ...extra,
});

/**
 * One resident `atomcode acp` process bound to one working directory.
 * Holds an ACP connection and any number of ACP sessions; the process is
 * reaped by the pool when it has no sessions and sits idle, or at dispose.
 */
class ResidentServer {
  readonly cwd: string;
  private readonly permission: "allow" | "reject";
  private readonly command: string;
  private readonly extraArgs: string[];
  private readonly log: (msg: string, ...a: unknown[]) => void;
  private child?: ChildProcess;
  private agent?: {
    request: (m: unknown, p: unknown) => Promise<unknown>;
    notify: (m: unknown, p: unknown) => Promise<void>;
  };
  private buffers = new Map<string, string>();
  private starting?: Promise<void>;
  private exited?: Error;
  private onExitHooks: Array<(e: Error) => void> = [];

  constructor(
    cwd: string,
    permission: "allow" | "reject",
    command: string,
    extraArgs: string[],
    log: (msg: string, ...a: unknown[]) => void,
  ) {
    this.cwd = cwd;
    this.permission = permission;
    this.command = command;
    this.extraArgs = extraArgs;
    this.log = log;
  }

  get alive(): boolean {
    return this.child !== undefined && this.exited === undefined && this.agent !== undefined;
  }

  /** Spawn + ACP initialize, idempotent. */
  ensureStarted(): Promise<void> {
    if (this.alive) return Promise.resolve();
    this.starting ??= this.start();
    return this.starting;
  }

  private start(): Promise<void> {
    const child = spawn(this.command, [...this.extraArgs, "acp"], {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stderr?.on("data", () => { /* atomcode diagnostics; surfaced via tool errors */ });
    const app = client({ name: "dsh-subagent-atomcode" })
      .onNotification(methods.client.session.update, (ctxUpdate: unknown) => {
        const { params } = ctxUpdate as { params?: { sessionId?: string; update?: AcpTextChunk } };
        const u = params?.update;
        if (params?.sessionId && u?.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") {
          this.buffers.set(params.sessionId, (this.buffers.get(params.sessionId) ?? "") + u.content.text);
        }
        return Promise.resolve();
      })
      .onRequest(methods.client.session.requestPermission, (ctxReq: unknown) => {
        const { params } = ctxReq as { params?: { options?: Array<{ optionId: string; kind?: string }> } };
        if (this.permission === "allow") {
          const allow = (params?.options ?? []).find((o) => o.kind === "allow_once" || o.kind === "allow_always");
          if (allow) return Promise.resolve({ outcome: { outcome: "selected", optionId: allow.optionId } });
        }
        this.log("permission denied (policy=%s)", this.permission);
        return Promise.resolve({ outcome: { outcome: "cancelled" } });
      });

    const exit = new Promise<never>((_resolve, reject) => {
      child.on("exit", (code, signal) => {
        this.exited = new Error(`atomcode acp exited (code=${code ?? "?"} signal=${signal ?? "-"})`);
        this.agent = undefined;
        this.onExitHooks.forEach((h) => h(this.exited!));
        this.onExitHooks = [];
        reject(this.exited);
      });
      child.on("error", (e) => {
        this.exited = e;
        this.agent = undefined;
        reject(e);
      });
    });
    exit.catch(() => { /* observed everywhere it matters */ });

    const connection = app.connect(
      ndJsonStream(
        NodeWritable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
        NodeReadable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
      ),
    );
    this.agent = connection.agent as ResidentServer["agent"];

    return Promise.race([
      (async () => {
        await this.agent!.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        this.log("server ready cwd=%s pid=%s", this.cwd, child.pid);
      })(),
      exit,
    ]);
  }

  async newSession(): Promise<string> {
    await this.ensureStarted();
    const res = (await this.withExitRace(
      this.agent!.request(methods.agent.session.new, { cwd: this.cwd, mcpServers: [] }),
    )) as { sessionId?: string };
    if (typeof res?.sessionId !== "string") throw new Error("atomcode acp returned no sessionId");
    this.buffers.set(res.sessionId, "");
    return res.sessionId;
  }

  /** Send one user turn; resolves with the collected assistant text. */
  async prompt(acpSessionId: string, text: string): Promise<{ stopReason: string; text: string }> {
    await this.ensureStarted();
    this.buffers.set(acpSessionId, "");
    const res = (await this.withExitRace(
      this.agent!.request(methods.agent.session.prompt, {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text }],
      }),
    )) as { stopReason?: string };
    const out = this.buffers.get(acpSessionId) ?? "";
    this.buffers.delete(acpSessionId);
    return { stopReason: res?.stopReason ?? "unknown", text: out };
  }

  async cancel(acpSessionId: string): Promise<void> {
    try {
      await this.agent?.notify(methods.agent.session.cancel, { sessionId: acpSessionId });
    } catch { /* child gone */ }
  }

  async close(acpSessionId: string): Promise<void> {
    if (!this.alive) return;
    try {
      const m = (methods.agent.session as unknown as Record<string, unknown>).close;
      if (m) await this.agent!.request(m, { sessionId: acpSessionId });
    } catch { /* best effort */ }
  }

  private withExitRace<T>(p: Promise<T>): Promise<T> {
    const gate = new Promise<never>((_resolve, reject) => {
      if (this.exited) return reject(this.exited);
      const hook = (e: Error) => reject(e);
      this.onExitHooks.push(hook);
      p.finally(() => {
        const i = this.onExitHooks.indexOf(hook);
        if (i >= 0) this.onExitHooks.splice(i, 1);
      });
    });
    return Promise.race([p, gate]);
  }

  dispose(): void {
    const child = this.child;
    this.child = undefined;
    this.agent = undefined;
    if (!child || child.exitCode !== null || child.signalCode) return;
    try {
      child.stdin?.end();
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true })
          .on("error", () => child.kill());
      } else {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      }
    } catch { /* already gone */ }
  }
}

/** Resident server pool keyed by normalized cwd, plus the global session map. */
class Pool {
  private readonly permission: "allow" | "reject";
  private readonly command: string;
  private readonly extraArgs: string[];
  private readonly idleTimeoutMs: number;
  private readonly log: (msg: string, ...a: unknown[]) => void;
  private servers = new Map<string, ServerEntry>();
  private sessions = new Map<string, SessionEntry>();
  private reaper?: ReturnType<typeof setInterval>;

  constructor(
    permission: "allow" | "reject",
    command: string,
    extraArgs: string[],
    idleTimeoutMs: number,
    log: (msg: string, ...a: unknown[]) => void,
  ) {
    this.permission = permission;
    this.command = command;
    this.extraArgs = extraArgs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.log = log;
    this.reaper = setInterval(() => this.reap(), 60_000);
    this.reaper.unref();
  }

  private key(cwd: string): string {
    return cwd.replace(/[\\/]+$/, "").toLowerCase();
  }

  private serverFor(cwd: string): ServerEntry {
    const k = this.key(cwd);
    let entry = this.servers.get(k);
    if (!entry || !entry.server.alive) {
      if (entry) entry.server.dispose();
      entry = {
        cwd,
        server: new ResidentServer(cwd, this.permission, this.command, this.extraArgs, this.log),
        lastUsed: Date.now(),
      };
      this.servers.set(k, entry);
    }
    entry.lastUsed = Date.now();
    return entry;
  }

  private reap(): void {
    const now = Date.now();
    for (const [k, entry] of this.servers) {
      const hasSessions = [...this.sessions.values()].some((s) => this.key(s.cwd) === k);
      if (!hasSessions && now - entry.lastUsed > this.idleTimeoutMs) {
        this.log("reaping idle server cwd=%s", entry.cwd);
        entry.server.dispose();
        this.servers.delete(k);
      }
    }
  }

  async newSession(cwd: string, label?: string): Promise<SessionEntry> {
    const entry = this.serverFor(cwd);
    const acpSessionId = await entry.server.newSession();
    const session: SessionEntry = {
      sessionKey: randomUUID(),
      acpSessionId,
      cwd,
      label,
      createdAt: Date.now(),
      lastUsed: Date.now(),
    };
    this.sessions.set(session.sessionKey, session);
    return session;
  }

  get(sessionKey: string): SessionEntry | undefined {
    return this.sessions.get(sessionKey);
  }

  list(): SessionEntry[] {
    return [...this.sessions.values()].sort((a, b) => b.lastUsed - a.lastUsed);
  }

  /** Route a prompt; a dead server transparently rebuilds, but its sessions are gone. */
  async send(sessionKey: string, text: string): Promise<{ stopReason: string; text: string; cwd: string }> {
    const s = this.sessions.get(sessionKey);
    if (!s) throw new Error(`unknown sessionKey ${sessionKey}`);
    const entry = this.serverFor(s.cwd);
    s.lastUsed = Date.now();
    try {
      return { cwd: s.cwd, ...(await entry.server.prompt(s.acpSessionId, text)) };
    } catch (e) {
      // Server died mid-turn: the ACP session is gone; drop the mapping.
      this.sessions.delete(sessionKey);
      throw e;
    }
  }

  async cancel(sessionKey: string): Promise<void> {
    const s = this.sessions.get(sessionKey);
    if (!s) return;
    const entry = this.servers.get(this.key(s.cwd));
    await entry?.server.cancel(s.acpSessionId);
  }

  async close(sessionKey: string): Promise<boolean> {
    const s = this.sessions.get(sessionKey);
    if (!s) return false;
    const entry = this.servers.get(this.key(s.cwd));
    await entry?.server.close(s.acpSessionId);
    this.sessions.delete(sessionKey);
    return true;
  }

  dispose(): void {
    if (this.reaper) clearInterval(this.reaper);
    for (const entry of this.servers.values()) entry.server.dispose();
    this.servers.clear();
    this.sessions.clear();
  }
}

/** Run an AtomCode CLI query subcommand with `--json` and return parsed stdout. */
async function runCliJson(
  command: string,
  args: readonly string[],
  cwd: string | undefined,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: cwd ?? process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { err += d.toString("utf8"); });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code: code ?? -1, stdout: out, stderr: err }));
  });
}

const CLI_QUERIES = {
  status: ["status", "--json"],
  models: ["model", "list", "--json"],
  sessions: ["sessions", "list", "--json", "--limit", "20"],
  usage: ["usage", "--json"],
} as const;

const JSON_OUTPUT = {
  schema: { type: "object" as const, additionalProperties: true },
  render: (_args: unknown, value: unknown) =>
    [{ type: "text" as const, text: JSON.stringify(value) }],
};

export function apply(ctx: unknown, rawConfig: PluginConfig = {}): () => void {
  const config = rawConfig;
  const permission = config.permission ?? "allow";
  const command = config.command ?? "atomcode";
  const extraArgs = config.extraArgs ?? [];
  const idleTimeoutMs = Math.max(60, config.idleTimeoutSeconds ?? 900) * 1000;
  const log = (msg: string, ...a: unknown[]) => console.log(`[atomcode-link] ${msg}`, ...a);

  const pool = new Pool(permission, command, extraArgs, idleTimeoutMs, log);
  log("ready (permission=%s idle=%ds command=%s)", permission, idleTimeoutMs / 1000, command);

  const tools = (ctx as { tools?: { register(d: unknown): unknown } }).tools;
  if (!tools) {
    log("ctx.tools unavailable; tools disabled");
    return () => pool.dispose();
  }
  {

    const execCwd = (exec?: { agent?: { session?: { header?: { cwd?: string } } } }): string =>
      exec?.agent?.session?.header?.cwd ?? process.cwd();

    // ── atomcode_chat_new ──
    tools.register({
      name: "atomcode_chat_new",
      description:
        "Open a new persistent AtomCode chat session in a working directory. Multi-turn: keep the " +
        "returned sessionKey and continue with atomcode_chat_send. Use this tool family for ongoing " +
        "collaboration with AtomCode ONLY when multi-turn iteration or shared context is the point " +
        "(iterate on a change, ask follow-ups, share one AtomCode session across turns). For a one-shot " +
        "task with a single answer — even a small read-and-answer question — prefer subagent_atomcode; " +
        "it runs isolated and cannot leak follow-up turns into the parent conversation. Do not open a " +
        "chat session just to read its stopReason.",
      parameters: {
        type: "object" as const,
        properties: {
          cwd: { type: "string", description: "Absolute working directory for the AtomCode session. Omit to use this conversation's working directory." },
          label: { type: "string", description: "Optional short label describing the chat's purpose." },
        },
      },
      timeoutMs: 60_000,
      output: JSON_OUTPUT,
      async execute(args: { cwd?: string; label?: string }, exec?: { agent?: { session?: { header?: { cwd?: string } } } }) {
        try {
          const cwd = (args.cwd ?? execCwd(exec)).trim();
          if (!cwd) return FAIL("cwd is required (no conversation cwd available)");
          const s = await pool.newSession(cwd, args.label);
          log("chat open %s cwd=%s", s.sessionKey, cwd);
          return { ok: true, sessionKey: s.sessionKey, cwd, label: s.label ?? null };
        } catch (e) {
          return FAIL(`failed to open AtomCode session: ${(e as Error).message}`);
        }
      },
    });

    // ── atomcode_chat_send ──
    tools.register({
      name: "atomcode_chat_send",
      description:
        "Send one message into an open persistent AtomCode chat (sessionKey from atomcode_chat_new) and " +
        "wait for AtomCode's reply. The same session keeps full context across calls — ask follow-ups freely. " +
        "One in-flight turn per session: send again only after the reply returns. Returns {text, stopReason}; " +
        "stopReason 'end_turn' means AtomCode finished this turn.",
      parameters: {
        type: "object" as const,
        properties: {
          sessionKey: { type: "string", description: "The sessionKey returned by atomcode_chat_new." },
          text: { type: "string", description: "The message body for AtomCode — the task or follow-up itself." },
        },
        required: ["sessionKey", "text"] as const,
      },
      timeoutMs: 600_000,
      output: JSON_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args: { sessionKey?: string; text?: string }) {
        const text = (args.text ?? "").trim();
        if (!args.sessionKey) return FAIL("sessionKey is required");
        if (!text) return FAIL("text must not be empty");
        try {
          const r = await pool.send(args.sessionKey, text);
          log("chat send %s stop=%s chars=%d", args.sessionKey, r.stopReason, r.text.length);
          return { ok: true, sessionKey: args.sessionKey, cwd: r.cwd, stopReason: r.stopReason, text: r.text };
        } catch (e) {
          return FAIL(`AtomCode chat failed: ${(e as Error).message}`, { sessionKey: args.sessionKey });
        }
      },
    });

    // ── atomcode_chat_list ──
    tools.register({
      name: "atomcode_chat_list",
      description: "List open persistent AtomCode chat sessions (sessionKey, cwd, label, last activity).",
      parameters: { type: "object" as const, properties: {} },
      timeoutMs: 15_000,
      output: JSON_OUTPUT,
      async execute() {
        const items = pool.list().map((s) => ({
          sessionKey: s.sessionKey,
          cwd: s.cwd,
          label: s.label ?? null,
          age_seconds: Math.round((Date.now() - s.createdAt) / 1000),
          idle_seconds: Math.round((Date.now() - s.lastUsed) / 1000),
        }));
        return { ok: true, count: items.length, sessions: items };
      },
    });

    // ── atomcode_chat_close ──
    tools.register({
      name: "atomcode_chat_close",
      description: "Close one persistent AtomCode chat session and drop its mapping. The server stays up if other sessions remain.",
      parameters: {
        type: "object" as const,
        properties: { sessionKey: { type: "string" } },
        required: ["sessionKey"] as const,
      },
      timeoutMs: 30_000,
      output: JSON_OUTPUT,
      async execute(args: { sessionKey?: string }) {
        if (!args.sessionKey) return FAIL("sessionKey is required");
        const closed = await pool.close(args.sessionKey);
        return closed ? { ok: true, closed: args.sessionKey } : FAIL(`unknown sessionKey ${args.sessionKey}`);
      },
    });

    // ── atomcode_cancel ──
    tools.register({
      name: "atomcode_cancel",
      description: "Request cancellation of the running AtomCode turn in a persistent chat session (best effort).",
      parameters: {
        type: "object" as const,
        properties: { sessionKey: { type: "string" } },
        required: ["sessionKey"] as const,
      },
      timeoutMs: 30_000,
      output: JSON_OUTPUT,
      async execute(args: { sessionKey?: string }) {
        if (!args.sessionKey) return FAIL("sessionKey is required");
        await pool.cancel(args.sessionKey);
        return { ok: true, cancelled: args.sessionKey, note: "cancel is best effort; the pending atomcode_chat_send still waits for its turn to end" };
      },
    });

    // ── atomcode_info ──
    tools.register({
      name: "atomcode_info",
      description:
        "Query the local AtomCode CLI (read-only): query='status' (auth/provider state), 'models' (available models), " +
        "'sessions' (recent sessions), or 'usage' (quota). Returns the CLI's JSON output.",
      parameters: {
        type: "object" as const,
        properties: {
          query: { type: "string", enum: ["status", "models", "sessions", "usage"], description: "What to query." },
          cwd: { type: "string", description: "Optional working directory the query runs in (sessions are project-bucketed)." },
        },
        required: ["query"] as const,
      },
      timeoutMs: 60_000,
      output: JSON_OUTPUT,
      async execute(args: { query?: string; cwd?: string }) {
        const q = args.query as keyof typeof CLI_QUERIES;
        const argv = CLI_QUERIES[q];
        if (!argv) return FAIL("query must be one of status|models|sessions|usage");
        try {
          const r = await runCliJson(command, argv, args.cwd);
          const body = r.stdout.trim() || r.stderr.trim();
          let parsed: unknown = body;
          try { parsed = JSON.parse(body); } catch { /* keep raw text */ }
          return { ok: r.code === 0, exit_code: r.code, query: q, data: parsed };
        } catch (e) {
          return FAIL(`atomcode ${q} failed: ${(e as Error).message}`);
        }
      },
    });

    log("tools registered: atomcode_chat_new/send/list/close, atomcode_cancel, atomcode_info");
  }

  return () => {
    pool.dispose();
    log("disposed");
  };
}
