// List the commands/skills an `atomcode acp` session sees (no model call).
import { spawn } from "node:child_process";
import { Readable as NodeReadable, Writable as NodeWritable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const cwd = process.argv[2] ?? process.cwd();
const child = spawn("atomcode", ["acp"], { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
child.stderr.on("data", () => {});

const commands = [];
const app = client({ name: "cmd-list" })
  .onNotification(methods.client.session.update, (ctx) => {
    const u = ctx?.params?.update;
    if (u?.sessionUpdate === "available_commands_update") {
      for (const c of u.availableCommands ?? []) commands.push({ name: c.name, description: c.description });
    }
    return Promise.resolve();
  })
  .onRequest(methods.client.session.requestPermission, () => Promise.resolve({ outcome: { outcome: "cancelled" } }));

const conn = app.connect(ndJsonStream(NodeWritable.toWeb(child.stdin), NodeReadable.toWeb(child.stdout)));
const agent = conn.agent;
const exited = new Promise((_, rej) => child.on("exit", (c) => rej(new Error(`exit ${c}`))));
exited.catch(() => {});

await Promise.race([
  agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }),
  exited,
]);
await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
await new Promise((r) => setTimeout(r, 2500));

console.log(`commands/skills visible in ${cwd}: ${commands.length}`);
for (const c of commands) console.log(`  - ${c.name}${c.description ? ` :: ${c.description.slice(0, 70)}` : ""}`);
child.stdin.end();
child.kill();
