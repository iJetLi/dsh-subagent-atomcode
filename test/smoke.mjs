// Resident-session smoke test: spawn one `atomcode acp`, hold two turns in
// the same session, verify the second answer references the first.
import { spawn } from "node:child_process";
import { Readable as NodeReadable, Writable as NodeWritable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const cwd = process.cwd();
const chunks = [];
const child = spawn("atomcode", ["acp"], { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
child.stderr.on("data", () => {});

const app = client({ name: "smoke-test" })
  .onNotification(methods.client.session.update, ({ params }) => {
    if (params?.update?.sessionUpdate === "agent_message_chunk" && typeof params.update.content?.text === "string") {
      chunks.push(params.update.content.text);
    }
    return Promise.resolve();
  })
  .onRequest(methods.client.session.requestPermission, ({ params }) => {
    const allow = (params?.options ?? []).find((o) => o.kind === "allow_once" || o.kind === "allow_always");
    return Promise.resolve(allow
      ? { outcome: { outcome: "selected", optionId: allow.optionId } }
      : { outcome: { outcome: "cancelled" } });
  });

const conn = app.connect(ndJsonStream(NodeWritable.toWeb(child.stdin), NodeReadable.toWeb(child.stdout)));
const agent = conn.agent;

const exitP = new Promise((_, rej) => child.on("exit", (c) => rej(new Error(`acp exited ${c}`))));
exitP.catch(() => {});

await Promise.race([
  agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }),
  exitP,
]);
console.log("initialize ok");

const { sessionId } = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
console.log("session:", sessionId);

chunks.length = 0;
const turn1 = await agent.request(methods.agent.session.prompt, {
  sessionId,
  prompt: [{ type: "text", text: "请记住这个数字：42。只回复\"已记住\"三个字，不要做其他事。" }],
});
const answer1 = chunks.join("");
console.log("turn1 stop:", turn1.stopReason, "text:", JSON.stringify(answer1.slice(0, 80)));

chunks.length = 0;
const turn2 = await agent.request(methods.agent.session.prompt, {
  sessionId,
  prompt: [{ type: "text", text: "我刚才让你记住的数字是多少？只回答那个数字。" }],
});
const answer2 = chunks.join("");
console.log("turn2 stop:", turn2.stopReason, "text:", JSON.stringify(answer2.slice(0, 80)));

const pass = turn1.stopReason === "end_turn" && turn2.stopReason === "end_turn" && answer2.includes("42");
console.log(pass ? "SMOKE PASS: same-session multi-turn memory works" : "SMOKE FAIL");
child.stdin.end();
child.kill();
process.exit(pass ? 0 : 1);
