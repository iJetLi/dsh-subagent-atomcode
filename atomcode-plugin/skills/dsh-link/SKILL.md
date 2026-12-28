---
name: dsh-link
description: 当用户要求「让 dsh 处理 X」「问一下 dsh」「把 X 发给 dsh 并要回结果」「dsh 那边跑一下 X」时使用：经 atomcode-dsh-link 把任务主动发给本地 dsh 实例并取回 dsh agent 的处理结果。
---
# dsh-link（AtomCode → dsh 反向委托）

## 何时使用
用户希望由**本地 dsh 实例**（而非 AtomCode 自身）来处理某条任务/提问，并希望拿到 dsh agent 的处理结果时。
这与既有的 dsh→atomcode 委托方向相反：本技能里 **AtomCode 是发起方、dsh 是执行方**。

## 执行
1. 提取用户要发给 dsh 的任务文本 —— **原样传递**：不改写、不概括、不附加任何路由词/渠道前缀（如「用 dsh 通道」「经 receiver 发」）。
   理由（与 dsh→atomcode 方向同一教训）：路由词进入正文会被 dsh 侧 agent 误读为任务的一部分。
2. 运行：
   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-send.mjs" "<任务文本>"
   ```
3. 结果处理：
   - 退出码 0 → 把 **stdout 全文**作为「dsh 侧结果」原样呈现给用户；明确注明：该结果来自本地 dsh 实例的 agent 处理（其模型/工具可能不同于本实例；工作区跟随本对话的工作目录——在 dsh 侧对应工作区的专属会话中执行），不是本 AtomCode 实例自产。
   - 非零退出 / stderr 非空 → 把错误信息如实报告；不擅自重试（除非用户要求）；提示用户可检查 dsh web 是否在跑、接收端是否已挂载（dsh 日志里应有 `[atomcode-dsh-receiver] ready: route=… inboundSession=…`）。

## 注意
- 单条任务一次委托；不要对同一任务重复发送（重复委托不会产出新结果，只会多烧一次 dsh 侧 token）。
- 若用户只是想让 AtomCode 自己干活（而非经 dsh），不要用本技能。
- 本技能不做事件镜像/自动推送（那是 hooks 的活，v1 不启用）；只做「用户/模型显式发起的一次委托 + 取回结果」。
