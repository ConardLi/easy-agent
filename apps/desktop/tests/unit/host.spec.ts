import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { AgentHost } from "../../src/main/agent/host";
import type { HostStatus } from "../../src/shared/agent";

/**
 * A stand-in Agent process: it answers the requests a host makes while
 * starting, and on `session/send` writes one large event and dies at once,
 * as a crash would, while that event is still on its way to the host.
 */
const FAKE_AGENT = `
import { createInterface } from "node:readline";
const send = (message, done) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n", done);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, sessionProtocolVersion: 1, serverInfo: { name: "fake", version: "0" } } });
  else if (message.method === "runtime/harness") send({ id: message.id, result: { name: "default", hash: "" } });
  else if (message.method === "session/create") send({ id: message.id, result: { sessionId: "open-session", state: {} } });
  else if (message.method === "session/send") {
    const event = { sessionId: "open-session", seq: 1, type: "text_delta", text: "x".repeat(4 * 1024 * 1024) };
    send({ method: "session/event", params: event }, () => process.kill(process.pid, "SIGKILL"));
  }
});
`;

test("a process that dies delivers its last events before its exit, which names the sessions it had open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "easy-agent-host-"));
  const script = join(dir, "agent.mjs");
  writeFileSync(script, FAKE_AGENT);
  const order: string[] = [];
  let crashed: HostStatus | undefined;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  const host = new AgentHost({
    cwd: dir,
    launch: () => ({ command: process.execPath, args: [script], env }),
    clientVersion: "test",
    autoRestart: () => false,
    onStatus: (status) => {
      order.push(`status:${status.state}`);
      if (status.state === "crashed") crashed = status;
    },
    onEvent: (event) => order.push(`event:${event.type}`),
    onTraceEvent: () => {},
    onLog: () => {},
    onSessionUpdated: () => {},
  });
  try {
    await host.start("session");
    await host.call("session/create", {});
    const sent = host.call("session/send", { sessionId: "open-session", input: "go" }).catch((error: unknown) => error);
    await expect.poll(() => crashed !== undefined, { timeout: 15_000 }).toBe(true);
    expect(order).toEqual(["status:starting", "status:ready", "event:text_delta", "status:crashed"]);
    expect(crashed).toMatchObject({ state: "crashed", restarting: false, sessions: ["open-session"] });
    // The request the process never answered fails instead of hanging.
    expect(await sent).toBeInstanceOf(Error);
  } finally {
    await host.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
