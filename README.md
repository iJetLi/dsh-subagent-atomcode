# dsh-subagent-atomcode

把本机 [AtomCode](https://github.com/deepseek-ai/atomcode) CLI 接入 DeepSeek Harness (DSH)，作为**子智能体**与**常驻协作会话**使用。全部通道走 Agent Client Protocol (ACP) over stdio——无常驻 daemon 端口、无 token 手动维护、无构建产物、无启动环境变量。

两种互补形态：

| 形态 | 工具 | 语义 |
|---|---|---|
| 一次性委派 | `subagent_atomcode` | 隔离子智能体：每 run 全新 `atomcode acp` 进程，只回传最终答复（与官方 Claude Code / Codex 子智能体同构） |
| 常驻协作 | `atomcode_chat_new` / `chat_send` / `chat_list` / `chat_close` / `atomcode_cancel` | 多轮会话：同一会话跨调用共享上下文，可追问迭代 |
| 管理查询 | `atomcode_info` | 只读 CLI 查询：`status` / `models` / `sessions` / `usage`（`--json`） |

所有工具都是**模型工具**——对话里自然说话即可触发，模型按任务性质自主选择，无需 slash 命令或固定提示词。

## 演示视频与 H5

- [`demo/demo-video.mp4`](demo/demo-video.mp4) — 完整流程演示视频（H.264 + AAC 立体声旁白，1280×860，30fps，约 59 秒，7 幕自动播放）：架构总览 → 一次性委派 → 多轮协作 → AtomCode webui 侧视角 → 工具清单 → 结尾。所有内容来自真实调用返回。
- [`demo/presentation.html`](demo/presentation.html) — 同内容的互动 H5（单文件，浏览器打开即播；空格暂停，←/→ 步进，底部进度点跳幕）。
- **录制管线**（真实时间，非逐帧重启）：
  - [`demo/record-cdp.mjs`](demo/record-cdp.mjs) — CDP `Page.screencastFrame` 实时录屏：`node demo/record-cdp.mjs`（单个 headless Chrome、`Emulation.setDeviceMetricsOverride` 强制 1280×860 视口、按帧时间戳记 manifest）。
  - [`demo/narration.json`](demo/narration.json) + [`demo/synth-tts.ps1`](demo/synth-tts.ps1) — 7 段中文旁白文案与 Windows SAPI（Microsoft Huihui）合成 → `demo/audio/sceneN.wav`（已合入，见 `demo/audio/`）。
  - [`demo/assemble.py`](demo/assemble.py) — 按帧时间戳做 ffconcat（变帧率→`fps=30`）编码，再以 `adelay` + `amix` 把旁白按幕起点 200ms 延迟混入，立体声 AAC 输出 `demo-video.mp4`。
  - 早期「每帧重启 Chrome + virtual-time 截图」的方式已废弃：data-URI 配图在虚拟时间截图下有解码竞态，导致第 5 幕整幕闪烁。
- [`demo/demo-artifact.md`](demo/demo-artifact.md) — 演示中 `subagent_atomcode` 委派 AtomCode 亲手写出的产出物。
- [`demo/webui-sessions.png`](demo/webui-sessions.png) — AtomCode webui 截图：工作区下可见由 DSH 委派产生的会话。

## 安装

前提：`atomcode` 在 PATH 上且 `~/.atomcode` 有可用 provider 配置；本机 DSH 为 0.3.0-rc.4（插件依赖钉死该版本）。

```bash
# 1. 在仓库目录内安装依赖（本地 link 安装不带依赖，必须手动装一次）
cd /d/jet/code/js/dsh-subagent-atomcode
pnpm install

# 2. 安装 bundle（或 DSH GUI：插件面板 > Add plugin，指向本仓库目录）
#    plugin_manager: install_bundle target=D:\jet\code\js\dsh-subagent-atomcode
#
# 3. 激活三行 Host 行（热重载 recomposition，无需重启 DSH web）
#    set_plugin enabled=true target=include:subagent-atomcode
#    set_plugin enabled=true target=include:tool-subagent-atomcode
#    set_plugin enabled=true target=include:atomcode-link-tools
```

注意：

- 修改仓库内文件（如 `index.ts`、`cordis.patch.yml`）后，对任一行 `set_plugin enabled: true` 即可热重载。
- 依赖已钉死 `@deepseek-ai/dsh-subagent-acp` / `@deepseek-ai/dsh-tool-subagent` **0.3.0-rc.4** 与 `@agentclientprotocol/sdk` **1.4.0**；DSH 升级时需同步更新这三个版本。

## 配置（cordis.patch.yml 的 `atomcode-link-tools` 行）

| 字段 | 默认 | 说明 |
|---|---|---|
| `permission` | `allow` | 子代理权限请求的自动应答：`allow` 选第一个 `allow_once`/`allow_always`；`reject` 全部拒绝 |
| `idleTimeoutSeconds` | `900` | 无活跃会话的常驻进程空闲回收秒数 |
| `command` | `atomcode` | AtomCode 可执行文件 |
| `extraArgs` | `[]` | 追加在 `acp` 前的 CLI 参数 |

`subagent_atomcode`（官方 acp 后端行）的 `permission` 独立配置在同文件第一行。

## 反向链路（AtomCode → DSH）

补上相反方向：**AtomCode 侧主动**把任务发给本地 DSH，取回 DSH agent 的处理结果。接收端是 bundle 的第四行 `atomcode-dsh-receiver`（`./receiver` 导出），寄生在 DSH web 的 `webServer` 上，不新增进程/端口。

```
AtomCode 会话（/dsh-send 命令 或 dsh-link 技能）
  → dsh-send.mjs（零依赖 node，读共享 secret 与端点文件）
  → POST http://127.0.0.1:3080<实际路由>   {secret, task, workspace}
  → atomcode-dsh-receiver：校验 secret → 按 workspace 找/建专属 inbound 会话
      → followup 注入任务 → 等 turn/end → 助手文本作为 HTTP 响应回传
```

| 项 | 值 |
|---|---|
| 路由 | 默认 `POST /api/atomcode-in`；被占用（HMR 遗留注册）时自动顺延 `-2`、`-3`…，实际路径写入 `~/.dsh-atomcode-link/endpoint.json`，发送脚本读它自愈 |
| 鉴权 | 共享 secret，**文件即唯一事实源**：`~/.dsh-atomcode-link/inbound_secret`（两侧同读） |
| 超时 | DSH 侧 `turnTimeoutSeconds`（默认 120s）；发送端客户端超时 = +5s |
| 状态码 | 400 坏请求 / 401 secret 不符 / 409 同工作区在途 / 503 inbound 会话不可用 / 500 注入失败 |

配置（`cordis.patch.yml` 的 `atomcode-dsh-receiver` 行）：`inboundSecretFile`、`routePath`、`turnTimeoutSeconds`、`cwd`（default 工作区，默认 = DSH 进程 cwd）。

安装：

```bash
# 1) 生成共享 secret（DSH 与 AtomCode 两侧同读该文件）
mkdir -p ~/.dsh-atomcode-link && openssl rand -hex 32 > ~/.dsh-atomcode-link/inbound_secret

# 2) AtomCode 侧：注册本地 marketplace 并安装插件
cd /d/jet/code/js/dsh-subagent-atomcode
atomcode plugin marketplace add "file:///D:/jet/code/js/dsh-subagent-atomcode"
atomcode plugin install atomcode-dsh-link@atomcode-dsh-link-marketplace

# 3) AtomCode 5.3.1 不加载 marketplace 插件贡献的 skills/commands，
#    把技能与命令装到它会扫描的用户级目录（脚本路径替换为稳定位置）
node atomcode-plugin/install-user-skills.mjs
```

实测（本机）：

- `node atomcode-plugin/scripts/dsh-send.mjs "请只回复一个词：pong"` → 7.1s 返回 `pong`
- AtomCode 会话里说「让 dsh 回答：…」→ 自动走 `dsh-link` 技能 → 返回 DSH 结果（`@atomcode/dsh-subagent-atomcode`）

已知限制：

- 委托期间 DSH 必须在线；DSH 重启则该请求以「超时说明 + 已产出部分」返回。
- 同一工作区同时只允许一单（`409`），不同工作区并行。
- inbound 会话在 DSH GUI 侧栏可见（任务以「上下文注入」呈现，source `plugin:atomcode-dsh-receiver`）。
- receiver 热重载时旧的 `webServer` 注册可能残留（路由顺延机制接管）；DSH 重启后回到 `/api/atomcode-in`。

## 使用案例（均为实测记录）

### 案例 1 · 一次性委派（自然语言触发）

**提示词**（对话中，未提任何工具名）：

> 让 atomcode 读 D:\jet\code\rust\atomcode\Cargo.toml 的 [workspace] members，回答一共多少个成员。

**过程**：模型调用 `subagent_atomcode` → DSH spawn 全新 `atomcode acp` → ACP 握手 → atomcode 读文件回答 → 进程退出 → 结果回传父会话。

**结果**：

> `[workspace] members` 只声明了一条通配符 `["crates/*"]`（另有 `exclude = ["vendor/crossterm"]`），所以显式成员声明是 **1 条模式**，具体 crate 数量取决于 `crates/` 目录下实际有多少个子目录。

### 案例 2 · 多轮协作会话（记忆验证）

**提示词**（测试者对子代理的指令）：

> 用 atomcode_chat_new 开一个 cwd=D:\jet\code\js\dsh-subagent-atomcode 的会话；然后 chat_send 让它记住数字 99；再用同一个会话问它刚才记住的数字是多少。

**过程与结果**（真实返回）：

```
1. atomcode_chat_new → {"ok":true,"sessionKey":"5bef06db-…","cwd":"…dsh-subagent-atomcode","label":"e2e test"}
2. atomcode_chat_send("请记住这个数字：99…") → {"ok":true,"stopReason":"end_turn","text":"已记住"}
3. atomcode_chat_send("我刚才让你记住的数字是多少？…") → {"ok":true,"stopReason":"end_turn","text":"99"}
4. atomcode_chat_list  → {"ok":true,"count":1,…,"age_seconds":13,"idle_seconds":4}
5. atomcode_chat_close → {"ok":true,"closed":"5bef06db-…"}
```

同一个 sessionKey 跨三次调用，第二轮正确回忆 "99"。

### 案例 3 · 自然语言自主选工具

**提示词**（未提工具名）：

> 使用本机安装的 AtomCode 完成：「dsh-subagent-atomcode 仓库的 cordis.patch.yml 里一共声明了几个 insert 行？」并说明你选了哪个工具。

**过程与结果**：模型自主选择 `atomcode_chat_new` + `atomcode_chat_send`（当时描述引导下认为显式 `stopReason` 更稳），AtomCode 返回「1 个 insert 行（其下 3 个条目）」，`stopReason: end_turn`；模型还自行读文件旁证，查询后会话已 close。此案例促使我们把 `atomcode_chat_new` 描述收紧为「一次性任务优先 `subagent_atomcode`，chat 仅用于多轮迭代」——现在的引导下同类问题会直接走 `subagent_atomcode`。

### 案例 4 · 管理查询

**提示词**：`调用 atomcode_info，query=models`

**结果**（节选）：

```
{"ok":true,"exit_code":0,"query":"models","data":{"models":[
  {"id":"AtomGit-Qwen4-35B-A3B","context_window":1000000,"is_default":false},
  {"id":"Magpie/auto/deepseek-v4.1-flash","is_default":true}, …]}}
```

## 使用建议

| 您想要 | 怎么说 | 模型会走 |
|---|---|---|
| 派独立任务给 atomcode | 「让 atomcode 修一下 X」「用 atomcode 审计这个仓库」 | `subagent_atomcode` |
| 与 atomcode 迭代协作 | 「开一个 atomcode 会话，我们一步步调 X」 | `atomcode_chat_*` |
| 查状态/模型/额度 | 「atomcode 还剩多少额度」 | `atomcode_info` |

一次性任务（哪怕小问答）优先 `subagent_atomcode`（隔离、不向父会话泄漏中间过程）；需要追问、迭代或跨轮共享上下文时才用 chat 工具族。

## 验证与限制

- 已验证：工具注册（6 个）、ACP 握手/多轮记忆/权限放行、CLI 查询、一次性委派；`test/smoke.mjs` 可随时重跑底层链路（`node test/smoke.mjs`）。
- 已知限制：`sessionKey` 映射存于插件内存，DSH 重启后失效（atomcode 会话本身仍在磁盘上，可 `atomcode --resume <id>` 续）；`subagent_atomcode` 侧无续聊、无 `agentPreset`/`outputSchema`（官方 external 后端契约）。
- 兼容性备注：DSH loader 为 Node strip-only TS 模式（本插件因此避免 parameter properties）；工具注册需 `inject = ['tools']` 顶层声明 + 每个 tool 必须带 `output {schema, render}`；`ndJsonStream` 需要 Web Streams（`toWeb()` 转换）。

## 相关项目

- [phi_ai_switch](https://gitcode.com/ruinedangel/phi_ai_switch) 的 `dsh-atomcode-link`：常驻 HTTP 桥（13457/13456），长会话共享、AtomCode→DSH 反向链路与模型/工作区管理面。与本插件互补、可并存（工具名不冲突）；反向链路可复用其 `atomcode-dsh-link`。
