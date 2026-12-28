# AtomCode subagent

Delegates work to the [AtomCode](https://github.com/deepseek-ai/atomcode) CLI from DeepSeek Harness, speaking the Agent Client Protocol (ACP) over stdio, in two complementary shapes.

## One-shot delegation: `subagent_atomcode`

Isolated, one-shot subagent delegation through the official `@deepseek-ai/dsh-subagent-acp` backend. Each run spawns a fresh `atomcode acp` process, performs the ACP `initialize` → `session/new` handshake with the parent session's working directory, sends the task via `session/prompt`, and returns the child's final streamed assistant text. Intermediate reasoning, tool traffic, and plans stay inside the child and never enter the parent conversation.

## Persistent collaboration: `atomcode_chat_*` + `atomcode_info`

The plugin also keeps `atomcode acp` servers resident (one per working directory) and exposes multi-turn chat:

- `atomcode_chat_new` — open a session, return its `sessionKey`
- `atomcode_chat_send` — send one turn and wait for the reply; the same session keeps full context across calls
- `atomcode_chat_list` / `atomcode_chat_close` / `atomcode_cancel` — session management and best-effort turn cancellation
- `atomcode_info` — read-only CLI queries (`status` / `models` / `sessions` / `usage`) via `--json` subcommands

Servers with live sessions stay up; servers with no sessions are reaped after an idle window (default 15 minutes). All servers are terminated when the plugin unloads.

## How it is mounted

- `@deepseek-ai/dsh-subagent-acp` configured as provider `atomcode` (the one-shot backend)
- `@deepseek-ai/dsh-tool-subagent` configured with `toolName: subagent_atomcode`
- this package's own tool plugin (the persistent chat/info family)

AtomCode's session, model, provider, and tools come from the child process itself (`~/.atomcode` configuration); the parent supplies only the task text and the working directory. Intermediate reasoning, tool traffic, and plans stay inside the child and never enter the parent conversation.

## Requirements

- `atomcode` must be on the host `PATH` and hold a usable provider configuration (`~/.atomcode`).
- Permission requests are auto-answered (`permission: allow` selects the first `allow_once`/`allow_always` option; no human is prompted). Edit the patch and set `permission: reject` to decline every request instead.
- Persistent sessions live in plugin memory: a DSH restart drops the `sessionKey` mappings (the AtomCode sessions themselves remain resumable on disk via `atomcode --resume`).

## Limitations

- One fresh process per run: no process pooling, no continuation, no follow-up input to a finished child.
- No optional start-time capabilities: `agentPreset`, `agentOptions`, `outputSchema`, and numeric depth caps are rejected by the seam.
- Only the final assistant text is collected; the child's tool activity stays in its own session log.
