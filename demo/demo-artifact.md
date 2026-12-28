# dsh-subagent-atomcode 工具一览

| 工具 | 一句话用途 |
|---|---|
| `subagent_atomcode` | 一次性隔离子智能体委派：每次调用起一个全新的 `atomcode acp` 进程，只把最终答复回传父会话。 |
| `atomcode_chat_new` | 在指定工作目录开一个常驻的 AtomCode 会话，返回 `sessionKey` 供后续多轮对话使用。 |
| `atomcode_chat_send` | 向已打开的常驻会话投递一条消息并等待 AtomCode 回复，同一会话跨调用共享上下文。 |
| `atomcode_chat_list` | 列出当前打开着的常驻会话（`sessionKey`、cwd、标签、最近活动时间）。 |
| `atomcode_chat_close` | 关闭指定常驻会话并丢弃其映射；仍有其他会话时 ACP 服务端保持运行。 |
| `atomcode_info` | 只读查询本地 AtomCode CLI 的 `status` / `models` / `sessions` / `usage`，返回 JSON。 |
