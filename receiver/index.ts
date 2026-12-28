/**
 * atomcode-dsh-receiver — dsh 插件：atomcode-dsh-link 的 dsh 侧接收端。
 *
 * Adapted from phi_ai_switch / atomcode-dsh-link / dsh-receiver
 * (https://gitcode.com/ruinedangel/phi_ai_switch) for @atomcode/dsh-subagent-atomcode:
 *   - packaged as the "./receiver" export of this bundle (no separate npm package)
 *   - dsh 0.3.0-rc.4: WebRoute requires auth: "anonymous" here (secret header-free auth)
 *
 * 在 dsh webServer 上注册一个精确路由（默认 POST /api/atomcode-in），位于 web
 * 鉴权 fallback **之前**（插件注册路由，与官方 dsh-webhook-github 同模式：外部
 * 客户端不需要浏览器 token，改用 inbound secret 鉴权）。
 *
 * 接收语义（dsh-atomcode-link 的反向对偶，按工作区映射 2026-10-12）：
 *   AtomCode 侧（dsh-send.mjs）POST {secret, task, workspace}
 *     （workspace = 委托方 AtomCode 对话的工作目录，发送脚本 process.cwd()）
 *     → 本接收端校验 secret
 *     → workspace 有效 → 该工作区的专属 inbound 会话（meta.cwd 创建、
 *       attach 到该工作区，与 dsh 相同语义）；无效/缺席 → default 工作区
 *       （config.cwd ?? dsh 进程 cwd）
 *     → 把 task 注入对应会话的 dsh agent（followup；
 *       source=plugin:atomcode-dsh-receiver，GUI 渲染为「上下文注入」）
 *     → 订阅 session/event（与 dsh-wechat 同源）：
 *       assistant/message 覆盖式捕获；turn/end 收尾
 *     → 把捕获到的助手文本（或超时说明）作为 HTTP 响应体回给 AtomCode 调用方
 *     → 单委托串行按工作区（方案 B）：同工作区在途 409，不同工作区并行
 *
 * 设计约束（照 dsh-wechat / dsh-atomcode-link 先例）：
 * - 零 @deepseek-ai/* 运行时依赖：全部服务 ctx.get() 动态读取，本地结构化
 *   类型（防 dsh developer-preview breaking changes）；
 * - 可调项全部走 composition row 的 config: 块（cordis.patch.yml）；
 * - inbound 会话按工作区专属且持久（映射存 ~/.atomcode-dsh-receiver/inbound_session.json，
 *   dsh 重启后 resume；各工作区会话首条委托时才创建，避免无谓副作用）；
 * - 单委托串行按工作区（方案 B：同工作区上一单未收尾时 409，不同工作区并行）。
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const name = "atomcode-dsh-receiver";
export const inject = ["webServer"];

/** Plugin config accepted from the composition row's `config:` block. */
export interface PluginConfig {
  /** Inbound secret（直写，测试用）。缺省时取 inboundSecretFile，再缺省取 env ATOMCODE_DSH_SECRET。 */
  inboundSecret?: string;
  /** Inbound secret 文件（推荐；与 AtomCode 侧 sender 脚本同源）。 */
  inboundSecretFile?: string;
  /** 接收路由路径。默认 /api/atomcode-in。 */
  routePath?: string;
  /** default 工作区：请求不带（或携带无效）workspace 时的 inbound 会话工作目录。默认 = dsh 进程 cwd。 */
  cwd?: string;
  /** 单委托等待 turn 收尾的硬上限（秒）。默认 120。 */
  turnTimeoutSeconds?: number;
}

// ── dsh 运行时结构类型（本地最小声明，不依赖 @deepseek-ai/* 包）──

interface TextBlock {
  type: "text";
  text: string;
}

interface InboundUserMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: TextBlock[];
  /**
   * v4 producer-owned source kind（2026-10-01 dsh 0.2.0-rc.2 实锤：持久化层拒绝
   * 裸 kind="plugin"，报 "format v4 message requires a producer-owned source
   * kind"）。GUI 渲染为「上下文注入」，并记录归属本接收端。
   */
  readonly source: { kind: string };
}

interface ModelSelection {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
}

type SetupFn = (agentCtx: unknown, agent?: DshAgent) => void | Promise<void>;

/** Minimal live-agent surface this receiver uses（mirror dsh-wechat 的 Agent）。 */
interface DshAgent {
  readonly id: string;
  readonly status: "idle" | "running";
  readonly session?: {
    header?: { id?: string; agentPreset?: string };
    requestHeader?: () => { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined;
  };
  followup(message: InboundUserMessage): void;
  whenIdle(): Promise<void>;
}

interface AgentHandle {
  agent: DshAgent;
}

/** ctx.get("agents") 服务面（mirror dsh-wechat 的 AgentsService）。 */
interface AgentsService {
  create(opts: {
    sessionId: string;
    meta?: { cwd?: string; agentPreset?: string };
    agentOptions?: ModelSelection;
    setup?: SetupFn;
  }): Promise<AgentHandle>;
  resume(opts: { resumeSessionId: string; agentOptions?: ModelSelection; setup?: SetupFn }): Promise<AgentHandle>;
  get(sessionId: string): DshAgent | undefined;
}

interface WebRouteShape {
  kind: "exact" | "prefix";
  path: string;
  handler: (req: unknown, res: unknown) => void | Promise<void>;
  /** dsh 0.3.0-rc.4: route admission policy; defaults to "required" (web token). */
  auth?: "anonymous" | "required" | "deny";
}

interface WebServerShape {
  register(route: WebRouteShape): () => void;
}

interface HostContext {
  get<T = unknown>(name: string): T | undefined;
  on(event: string, listener: (...args: unknown[]) => unknown, options?: boolean | { prepend?: boolean; global?: boolean }): () => void;
  webServer?: WebServerShape;
}

function makeInboundMessage(text: string): InboundUserMessage {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "plugin:atomcode-dsh-receiver" },
  };
}

function resolveSecret(cfg: PluginConfig): string | undefined {
  if (cfg.inboundSecret) return cfg.inboundSecret;
  if (cfg.inboundSecretFile) {
    try {
      const f = cfg.inboundSecretFile.startsWith("~")
        ? resolve(homedir(), cfg.inboundSecretFile.slice(2))
        : resolve(cfg.inboundSecretFile);
      const raw = readFileSync(f, "utf-8").trim();
      if (raw) return raw;
    } catch { /* 文件不存在 → 无 secret */ }
  }
  return process.env.ATOMCODE_DSH_SECRET || undefined;
}

/** 从 session/event 载荷取会话 id（header.id 优先，其次 id——与 dsh-wechat 同款顺序）。 */
function sessionIdOf(session: unknown): string | undefined {
  if (!session || typeof session !== "object") return undefined;
  const s = session as { id?: unknown; header?: { id?: unknown } };
  if (typeof s.header?.id === "string" && s.header.id) return s.header.id;
  if (typeof s.id === "string" && s.id) return s.id;
  return undefined;
}

/** 规范化工作区路径（realpath；失败回退原值）——会话池 key / 状态文件 key 的同一口径。 */
function normalizeWorkspace(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** 校验请求携带的 workspace：现存绝对目录（realpath 规范化）；无效返回 undefined。 */
function validateWorkspace(p: string): string | undefined {
  try {
    const norm = realpathSync(p);
    if (statSync(norm).isDirectory()) return norm;
  } catch {
    return undefined;
  }
  return undefined;
}

// ── Session event shapes we consume（mirror dsh-wechat 的 handleSessionEvent）──

interface AssistantMessageEvent {
  type: "assistant/message";
  data?: { message?: { content?: Array<{ type?: string; text?: string }> } };
}

/**
 * turn/end 载荷（dsh-session SessionEventMap，0.2.0-rc.2 源码核对）：
 * data = { turn: number; reason: TurnEndReason }；TurnEndReason 是对象
 * （形如 { kind: '...' }，见 core/session repair.ts），不是字符串。
 */
interface TurnEndEvent {
  type: "turn/end";
  data?: { turn?: number; reason?: unknown };
}

type SessionEvent = AssistantMessageEvent | TurnEndEvent | { type: string; data?: unknown };

/**
 * Agent wiring for agents created/resumed outside the GUI（mirror dsh-wechat 的
 * agentSetup，同源精简版）。GUI 外创建的 agent 若不做这两步：
 *  1) Preset mount —— 无 preset 的会话缺失该 preset 的 tools 与 prompt 段；
 *  2) Model selection —— 无模型路由：persona 的 {{model}} 渲染失败，请求无法
 *     解析 provider/model。
 * 因此必须照搬 dsh-wechat 的合作式装配（快照进 prompt 组装 + 覆写每个请求配置）。
 */
async function setupInboundAgent(agentCtx: unknown, agent?: DshAgent): Promise<void> {
  const ctx = agentCtx as {
    get?: <T = unknown>(name: string) => T | undefined;
    on?: (event: string, listener: (...args: unknown[]) => unknown) => void;
  };

  // Preset mount —— 会话 header 记录的 preset 决定其 tools 与 prompt。
  //
  // 模型不再经 system-prompt/assemble + agent/request 中间件注入（dsh 0.2.0-rc.2
  // 时期的手法，在 0.3.0-rc.4 下 agent 会以 "has no provider/model" 结束 turn）；
  // 改由 agents.create/resume 的 agentOptions.provider/model 直接给出。
  const presets = ctx.get?.<{ mount(agentCtx: unknown, id?: string): Promise<unknown> }>("agentPresets");
  if (presets) {
    try {
      await presets.mount(agentCtx, agent?.session?.header?.agentPreset);
    } catch (err) {
      console.error(`[atomcode-dsh-receiver] preset mount failed: ${String(err).slice(0, 200)}`);
    }
  }
}

/**
 * 默认模型路由（provider/model/可选 reasoningEffort）：deployment 默认选择。
 * dsh 0.3.0-rc.4 要求 create/resume 时经 AgentOptions 给出，否则 agent 无法发出
 * 请求（turn 以 error: has no provider/model 结束）。
 */
function defaultAgentOptions(context: HostContext): ModelSelection | undefined {
  const current = context.get<{ currentSelection(): ModelSelection }>("agentDefaultModel")?.currentSelection();
  if (!current?.provider || !current.model) return undefined;
  return {
    provider: current.provider,
    model: current.model,
    ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
  };
}

/**
 * 把会话归入拥有 `cwd` 的 workspace（mirror dsh-wechat 的 attachToWorkspace，非致命）。
 * 不做这步时 inbound 会话落进侧栏「未分组」桶。
 */
async function attachToWorkspace(ctx: HostContext, cwd: string, sessionId: string): Promise<void> {
  const registry = ctx.get<{
    create(path: string, title?: string): Promise<{ attachSession(id: string): Promise<void> }>;
    resolveByPath(path: string): Promise<{ attachSession(id: string): Promise<void> } | undefined>;
  }>("workspaceRegistry");
  if (!registry) return;
  try {
    let workspace = await registry.resolveByPath(cwd);
    if (!workspace) workspace = await registry.create(cwd);
    await workspace.attachSession(sessionId);
  } catch (err) {
    console.error(`[atomcode-dsh-receiver] attach session ${sessionId} to workspace failed: ${String(err).slice(0, 160)}`);
  }
}

/** Extract assistant text blocks' prose from one assistant/message event. */
function assistantTextOf(ev: AssistantMessageEvent): string {
  const blocks = ev.data?.message?.content ?? [];
  return blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

/**
 * 注册接收路由；被占用（同一进程内上一实例热重载遗留的注册）时顺延路径。
 *
 * dsh 的 webServer 以 (kind, path) 去重；HMR 重载本插件时旧实例的 disposer
 * 可能已随失败的激活丢失，路由不会释放。此时顺延到 `<path>-2`、`-3`…，
 * 并把实际路径写入 `~/.dsh-atomcode-link/endpoint.json`（发送脚本读它），
 * 于是重载自愈、发送端零配置。
 */
function registerRoute(
  webServer: WebServerShape,
  basePath: string,
  handler: (req: unknown, res: unknown) => void | Promise<void>,
  log: (msg: string) => void,
): { path: string; dispose: () => void } {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = attempt === 0 ? basePath : `${basePath}-${attempt + 1}`;
    try {
      const dispose = webServer.register({
        kind: "exact",
        path: candidate,
        handler,
        // dsh 0.3.0-rc.4: WebRoute.auth defaults to "required" (browser token);
        // this endpoint authenticates callers with the shared inbound secret instead.
        auth: "anonymous",
      });
      if (attempt > 0) log(`route ${basePath} occupied (stale registration); using ${candidate}`);
      return { path: candidate, dispose };
    } catch (err) {
      if (!/duplicate .* route/.test(String(err))) throw err;
    }
  }
  throw new Error(`no free route path for ${basePath}`);
}

/** 广播端点发现文件，发送脚本据此找到实际路由（与共享 secret 同目录）。 */
function writeEndpointFile(kindredDir: string, routePath: string): void {
  try {
    mkdirSync(kindredDir, { recursive: true });
    writeFileSync(join(kindredDir, "endpoint.json"), JSON.stringify({ routePath }, null, 2), "utf-8");
  } catch { /* discovery is best effort */ }
}

function clearEndpointFile(kindredDir: string, routePath: string): void {
  try {
    const f = join(kindredDir, "endpoint.json");
    const parsed = JSON.parse(readFileSync(f, "utf-8")) as { routePath?: unknown };
    if (parsed.routePath === routePath) rmSync(f, { force: true });
  } catch { /* nothing to clear */ }
}

export function apply(ctx: unknown, rawConfig: PluginConfig = {}): () => void {
  const config = rawConfig;
  const routePath = config.routePath ?? "/api/atomcode-in";
  const turnTimeoutSec =
    typeof config.turnTimeoutSeconds === "number" && config.turnTimeoutSeconds > 0
      ? config.turnTimeoutSeconds
      : 120;
  const workdir = config.cwd ?? process.cwd();
  // default 工作区 key：请求不带（或携带无效）workspace 时落入。realpath 规范化，
  // 与 byWorkspace 键同口径（防符号链接路径分裂桶）。
  const defaultWorkspace = normalizeWorkspace(workdir);

  const context = ctx as HostContext;
  const webServer = context.webServer;
  if (!webServer) {
    console.warn("[atomcode-dsh-receiver] webServer service unavailable — receiver not enabled");
    return () => {};
  }

  const stateDir = join(homedir(), ".atomcode-dsh-receiver");
  const stateFile = join(stateDir, "inbound_session.json");

  // ── 按工作区 inbound 会话池（2026-10-12 定案，方案 B：按工作区 single-flight）──
  interface InboundEntry { agent: DshAgent; sessionId: string; }
  const entries = new Map<string, InboundEntry>();
  /** 按工作区并发重入保护：进行中的 ensure promise 所有调用方共享。 */
  const readyRef = new Map<string, Promise<InboundEntry | undefined>>();
  /** 按工作区 single-flight（方案 B）：同工作区有在途委托时新委托 409；不同工作区并行。 */
  const flights = new Map<string, Promise<void>>();

  // ── Inbound session 状态（按工作区持久化）：各工作区首条委托时 resume，缺席则 create 并落盘 ──
  // 文件形态（新）：{ default: {sessionId, agentPreset}, byWorkspace: { "<workspace>": {sessionId, agentPreset} } }
  // 兼容旧单会话形态 { sessionId, cwd, agentPreset } → 迁移为其记录 cwd 的条目（与 dsh 相同语义：
  // 会话本就建在该 cwd 的桶里，按记录值归位而非一律落 default）。
  interface StoredEntry { sessionId: string; agentPreset?: string | null }
  interface StateFile {
    default?: StoredEntry;
    byWorkspace?: Record<string, StoredEntry>;
    sessionId?: string; cwd?: string; agentPreset?: string; // 旧形态（顶层）
  }

  function readStateFile(): Map<string, StoredEntry> {
    const byWorkspace = new Map<string, StoredEntry>();
    try {
      if (!existsSync(stateFile)) return byWorkspace;
      const parsed = JSON.parse(readFileSync(stateFile, "utf-8")) as StateFile;
      if (typeof parsed.sessionId === "string" && parsed.sessionId) {
        const key = typeof parsed.cwd === "string" && parsed.cwd
          ? normalizeWorkspace(parsed.cwd)
          : defaultWorkspace;
        byWorkspace.set(key, { sessionId: parsed.sessionId, agentPreset: parsed.agentPreset ?? null });
      }
      if (parsed.byWorkspace) {
        for (const [k, v] of Object.entries(parsed.byWorkspace)) {
          if (v && typeof v.sessionId === "string" && v.sessionId) byWorkspace.set(k, v);
        }
      }
      if (parsed.default && typeof parsed.default.sessionId === "string") {
        byWorkspace.set(defaultWorkspace, parsed.default);
      }
    } catch {
      return new Map<string, StoredEntry>();
    }
    return byWorkspace;
  }

  function persistEntry(workspace: string, sessionId: string, preset?: string): void {
    try {
      const current = readStateFile();
      current.set(workspace, { sessionId, agentPreset: preset ?? null });
      mkdirSync(stateDir, { recursive: true });
      const byWorkspace: Record<string, StoredEntry> = {};
      for (const [k, v] of current) byWorkspace[k] = v;
      writeFileSync(stateFile, JSON.stringify({
        default: current.get(defaultWorkspace) ?? null,
        byWorkspace,
      }, null, 2), "utf-8");
    } catch (err) {
      console.error(`[atomcode-dsh-receiver] persist inbound session state failed: ${String(err).slice(0, 160)}`);
    }
  }

  /**
   * 确保 `workspace` 的专属 inbound 会话：有持久化映射则 resume；缺席则 create
   * （meta.cwd = workspace，会话归该工作区的桶）+ attachToWorkspace（与 dsh 相同
   * 语义：会话随工作区归组）+ 落盘。同工作区并发重入共享同一次 ensure。
   */
  async function ensureInboundAgent(workspace: string): Promise<InboundEntry | undefined> {
    const existing = entries.get(workspace);
    if (existing) return existing;
    const pending = readyRef.get(workspace);
    if (pending) return pending;
    const run = (async (): Promise<InboundEntry | undefined> => {
      const agents = context.get<AgentsService>("agents");
      const agentOptions = defaultAgentOptions(context);
      if (!agents) {
        console.warn("[atomcode-dsh-receiver] agents service unavailable — inbound session not ready");
        return undefined;
      }
      const stored = readStateFile().get(workspace);
      if (stored) {
        try {
          const handle = await agents.resume({
            resumeSessionId: stored.sessionId,
            setup: setupInboundAgent,
            ...(agentOptions ? { agentOptions } : {}),
          });
          const entry: InboundEntry = { agent: handle.agent, sessionId: handle.agent.id };
          entries.set(workspace, entry);
          await attachToWorkspace(context, workspace, entry.sessionId);
          console.log(`[atomcode-dsh-receiver] resumed inbound session ${entry.sessionId} (workspace=${workspace})`);
          return entry;
        } catch (err) {
          console.warn(`[atomcode-dsh-receiver] resume inbound session failed (${String(err).slice(0, 160)}) — creating fresh`);
        }
      }
      const presetId = context.get<{ defaultId?: string }>("agentPresets")?.defaultId;
      const sessionId = randomUUID();
      const handle = await agents.create({
        sessionId,
        meta: { cwd: workspace, ...(presetId ? { agentPreset: presetId } : {}) },
        ...(agentOptions ? { agentOptions } : {}),
        setup: setupInboundAgent,
      });
      const entry: InboundEntry = { agent: handle.agent, sessionId: handle.agent.id };
      entries.set(workspace, entry);
      await attachToWorkspace(context, workspace, entry.sessionId);
      persistEntry(workspace, sessionId, presetId);
      console.log(`[atomcode-dsh-receiver] created inbound session ${entry.sessionId} (workspace=${workspace}, preset=${presetId ?? "-"})`);
      return entry;
    })();
    readyRef.set(workspace, run);
    try {
      return await run;
    } catch (err) {
      console.error(`[atomcode-dsh-receiver] inbound session init failed (workspace=${workspace}): ${String(err).slice(0, 200)}`);
      return undefined;
    } finally {
      readyRef.delete(workspace);
    }
  }

  // ── Reply capture（session/event 与 dsh-wechat 同源，按 inbound 会话过滤）──
  interface InboundReply {
    ok: boolean;
    text: string;
    timedOut: boolean;
    /** TurnEndReason（对象，非字符串）——仅内部诊断用，不回传 HTTP 响应。 */
    stopReason?: unknown;
  }
  interface CaptureState {
    sessionId: string;
    text: string;
    timer: ReturnType<typeof setTimeout>;
    settle: (reply: InboundReply) => void;
  }
  // 按会话的捕获窗口（每在途委托一个）：不同工作区的会话并行捕获（方案 B）。
  const captures = new Map<string, CaptureState>();

  const offSessionEvent = context.on("session/event", (session: unknown, event: unknown) => {
    const sid = sessionIdOf(session);
    if (!sid) return;
    const c = captures.get(sid);
    if (!c) return;
    const ev = event as SessionEvent;
    if (ev.type === "assistant/message") {
      const text = assistantTextOf(ev as AssistantMessageEvent);
      if (text) c.text = text; // overwrite：turn 内最后一条 assistant 文本 = 最终回复
    } else if (ev.type === "turn/end") {
      const reason = (ev as TurnEndEvent).data?.reason;
      captures.delete(sid);
      clearTimeout(c.timer);
      c.settle({ ok: true, text: c.text, timedOut: false, stopReason: reason });
    }
  });

  function startCapture(sessionId: string): Promise<InboundReply> {
    return new Promise<InboundReply>((settle) => {
      captures.set(sessionId, {
        sessionId,
        text: "",
        timer: setTimeout(() => {
          const c = captures.get(sessionId);
          captures.delete(sessionId);
          if (c) c.settle({ ok: false, text: c.text, timedOut: true });
        }, turnTimeoutSec * 1000),
        settle,
      });
    });
  }

  function clearCapture(sessionId: string): void {
    const c = captures.get(sessionId);
    captures.delete(sessionId);
    if (c) clearTimeout(c.timer);
  }

  // ── HTTP route handler ──
  const handler = async (req: unknown, res: unknown): Promise<void> => {
    const req_ = req as { on(ev: string, cb: (c: Buffer) => void): void };
    const res_ = res as { writeHead(code: number, headers: Record<string, string>): void; end(s: string): void };
    const respond = (code: number, body: string): void => {
      res_.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
      res_.end(body);
    };

    let raw = "";
    await new Promise<void>((resolveRead) => {
      req_.on("data", (c: Buffer) => { raw += c.toString("utf-8"); });
      req_.on("end", () => resolveRead());
    });

    let payload: { secret?: string; task?: string; workspace?: string };
    try {
      payload = JSON.parse(raw) as { secret?: string; task?: string; workspace?: string };
    } catch {
      respond(400, "bad request: body must be JSON {secret, task[, workspace]}");
      return;
    }
    const expected = resolveSecret(config);
    if (!expected || payload.secret !== expected) {
      respond(401, "unauthorized: bad inbound secret");
      return;
    }
    const task = (payload.task ?? "").trim();
    if (!task) {
      respond(400, "bad request: empty task");
      return;
    }
    // workspace = 委托方 AtomCode 对话的工作目录（发送脚本 process.cwd()）。
    // 有效 → 该工作区专属会话；无效/缺席 → default 工作区（显式 400，不静默回退——
    // 映射是显式契约，静默落 default 会掩盖发送侧/路径问题）。
    let workspace = defaultWorkspace;
    const wsRaw = payload.workspace;
    if (typeof wsRaw === "string" && wsRaw.trim()) {
      const norm = validateWorkspace(wsRaw.trim());
      if (!norm) {
        respond(400, `bad request: workspace must be an existing absolute directory (got: ${wsRaw.slice(0, 200)})`);
        return;
      }
      workspace = norm;
    }
    // 按工作区 single-flight（方案 B）：同工作区在途委托 409；不同工作区并行。
    // 409 检查与 flights.set 之间无 await（同一同步块），并发请求不会双双漏过。
    if (flights.has(workspace)) {
      respond(409, `a previous inbound delegation for workspace ${workspace} is still in progress; try again after it settles`);
      return;
    }

    const flight = (async (): Promise<void> => {
      try {
        const entry = await ensureInboundAgent(workspace);
        if (!entry) {
          respond(503, "inbound dsh session not ready (agents service unavailable or init failed); see dsh log");
          return;
        }
        const replyPromise = startCapture(entry.sessionId);
        try {
          await entry.agent.whenIdle();
          entry.agent.followup(makeInboundMessage(task));
        } catch (err) {
          // followup/whenIdle 抛错：清掉 capture，直接回 500
          clearCapture(entry.sessionId);
          respond(500, `inbound inject failed: ${String(err).slice(0, 200)}`);
          return;
        }
        const reply = await replyPromise;
        if (!reply.ok) {
          respond(200, `[dsh 委托超时 ${turnTimeoutSec}s：turn 未收尾；以下为已产出的部分回复（可能不完整）]\n\n${reply.text || "(无文本输出)"}`);
          return;
        }
        respond(200, reply.text || "(dsh turn 已结束但无助手文本输出)");
      } catch (err) {
        respond(500, `internal error: ${String(err).slice(0, 200)}`);
      }
    })();
    flights.set(workspace, flight.finally(() => flights.delete(workspace)));
  };

  const kindredDir = join(homedir(), ".dsh-atomcode-link");
  const route = registerRoute(webServer, routePath, handler, (m) => console.warn(`[atomcode-dsh-receiver] ${m}`));
  const unregisterRoute = route.dispose;
  writeEndpointFile(kindredDir, route.path);

  // Eagerly warm only the default workspace session（GUI 侧栏立即可见、首条 default
  // 委托不付 create/resume 延迟）；各工作区会话懒创建（首条委托才建，避免无谓副作用）。
  void ensureInboundAgent(defaultWorkspace);

  console.log(
    `[atomcode-dsh-receiver] ready: route=POST ${route.path} turnTimeout=${turnTimeoutSec}s defaultWorkspace=${defaultWorkspace} (inbound session warming up)`,
  );

  return () => {
    offSessionEvent();
    for (const [, c] of captures) {
      clearTimeout(c.timer);
      c.settle({ ok: false, text: c.text, timedOut: true });
    }
    captures.clear();
    flights.clear();
    entries.clear();
    readyRef.clear();
    unregisterRoute();
    clearEndpointFile(kindredDir, route.path);
  };
}
