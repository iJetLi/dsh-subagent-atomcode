# AtomCode subagent

Delegates one task to the [AtomCode](https://github.com/deepseek-ai/atomcode) CLI as an out-of-process subagent, speaking the Agent Client Protocol (ACP) over stdio.

## How it works

The bundle mounts two Host rows:

- `@deepseek-ai/dsh-subagent-acp` configured as provider `atomcode`: each run spawns a fresh `atomcode acp` process, performs the ACP `initialize` → `session/new` handshake with the parent session's working directory, sends the task via `session/prompt`, and returns the child's final streamed assistant text.
- `@deepseek-ai/dsh-tool-subagent` configured with `toolName: subagent_atomcode`: registers the `subagent_atomcode` tool the parent model calls to delegate.

AtomCode's session, model, provider, and tools come from the child process itself (`~/.atomcode` configuration); the parent supplies only the task text and the working directory. Intermediate reasoning, tool traffic, and plans stay inside the child and never enter the parent conversation.

## Requirements

- `atomcode` must be on the host `PATH` and hold a usable provider configuration (`~/.atomcode`).
- Permission requests from the child are auto-answered (`permission: allow` selects the first `allow_once`/`allow_always` option; no human is prompted). Edit the patch and set `permission: reject` to decline every request instead.

## Limitations

- One fresh process per run: no process pooling, no continuation, no follow-up input to a finished child.
- No optional start-time capabilities: `agentPreset`, `agentOptions`, `outputSchema`, and numeric depth caps are rejected by the seam.
- Only the final assistant text is collected; the child's tool activity stays in its own session log.
