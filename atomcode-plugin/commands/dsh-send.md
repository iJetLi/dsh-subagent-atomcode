---
description: 把一条任务/消息发送给本地 dsh 实例并取回其处理结果（atomcode→dsh 反向委托）。
---
将用户要发给 dsh 的任务内容原样（不改写、不加任何路由前缀/渠道词）交给 dsh 链路执行并取回结果：

运行：`node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-send.mjs" "<任务内容>"`

- 若命令成功（退出码 0）：把 stdout 内容作为「dsh 侧结果」原样呈现给用户，并注明它来自本地 dsh 实例的 agent（非本 AtomCode 实例自产）。
- 若命令失败（非零退出 / stderr 非空）：把错误信息如实报告给用户；不要自动重试，除非用户明确要求。
- 不要在同一轮里既由 AtomCode 自行处理该任务又把它发给 dsh，除非用户明确要求双跑对比。
- 勿把「用 dsh 通道」「经 receiver」之类路由词写进任务正文（会污染 dsh 侧 agent 的任务理解）。
