/**
 * RPC protocol tests.
 *
 * Starts `eagent --rpc` from source as a child process against a scripted
 * Anthropic fixture and talks to it over stdio, like an editor or desktop
 * app would. Every line the server writes is validated against the published
 * JSON Schema, and every result against the method's result schema.
 *
 * Covers the protocol layer (initialize and version negotiation, JSON-RPC
 * errors), conversations (text, permission round trips, interrupt, questions,
 * busy and queued sends, local commands), the runtime inventory, reload, MCP
 * approval and context breakdown, session management, resume, the security
 * boundaries under RPC, process lifecycle, and the example client.
 *
 * Run: node --import tsx src/scripts/test-rpc.ts
 */

import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ConfigSnapshot } from "../sdk/types.js";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-rpc-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(path.join(cwd, ".easy-agent"), { recursive: true }),
]);
// A user-level deny rule RPC clients must not be able to override.
// Sessions that ask for a title get one; the fixture turns titles off otherwise.
await writeFile(
  path.join(home, ".easy-agent", "settings.json"),
  JSON.stringify({ deny: ["WebFetch"], autoTitle: true }),
);
// Project config that only applies once the workspace is trusted.
await writeFile(path.join(cwd, ".easy-agent", "settings.json"), JSON.stringify({ allow: ["Edit"] }));

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
const CLI_PATH = path.join(PROJECT_ROOT, "src", "entrypoint", "cli.ts");
const TSX_IMPORT = import.meta.resolve("tsx");

const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const protocol = await import("../rpc/protocol.js");
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(JSON.parse(await readFile(path.join(PROJECT_ROOT, "docs", "rpc-protocol.schema.json"), "utf8")), "rpc");
const validateServerMessage = ajv.getSchema("rpc#/properties/ServerMessage")!;
const validateClientMessage = ajv.getSchema("rpc#/properties/ClientMessage")!;

const childEnv = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  EASY_AGENT_DISABLE_HOOKS: "1",
  NO_COLOR: "1",
};

type Json = Record<string, unknown>;
interface RpcEvent extends Json {
  type: string;
  sessionId: string;
  seq: number;
}
class RpcFailure extends Error {
  constructor(readonly error: { code: number; message: string; data?: Json }) {
    super(`${error.message} (${error.code})`);
  }
}

/** One `eagent --rpc` process and the messages it sent. */
class RpcClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly events: RpcEvent[] = [];
  readonly logs: Json[] = [];
  /** Sessions from `session/updated` notifications, in order. */
  readonly updates: Json[] = [];
  readonly lines: Json[] = [];
  stderr = "";
  readonly exited: Promise<number | null>;
  #nextId = 1;
  readonly #pending = new Map<
    number | string,
    { method: string; resolve(v: unknown): void; reject(e: unknown): void }
  >();
  readonly #orphans: Json[] = [];

  constructor(extraArgs: string[] = []) {
    this.child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI_PATH, "--rpc", ...extraArgs], {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk: Buffer) => (this.stderr += chunk.toString("utf8")));
    this.exited = new Promise((resolve) => this.child.once("close", (code) => resolve(code)));
    readline.createInterface({ input: this.child.stdout }).on("line", (line) => this.#onLine(line));
  }

  #onLine(line: string): void {
    const message = JSON.parse(line) as Json;
    this.lines.push(message);
    assert.ok(validateServerMessage(message), `schema: ${line}\n${JSON.stringify(validateServerMessage.errors)}`);
    if (message.method === "session/event") {
      this.events.push(message.params as RpcEvent);
      return;
    }
    if (message.method === "runtime/log") {
      this.logs.push(message.params as Json);
      return;
    }
    if (message.method === "session/updated") {
      this.updates.push((message.params as { session: Json }).session);
      return;
    }
    const pending = this.#pending.get(message.id as number);
    if (!pending) {
      this.#orphans.push(message);
      return;
    }
    this.#pending.delete(message.id as number);
    if (message.error) pending.reject(new RpcFailure(message.error as RpcFailure["error"]));
    else {
      const resultSchema = protocol.MethodResults[pending.method as keyof typeof protocol.MethodResults];
      const parsed = resultSchema?.safeParse(message.result);
      assert.ok(!parsed || parsed.success, `result of ${pending.method}: ${JSON.stringify(parsed?.error?.issues)}`);
      pending.resolve(message.result);
    }
  }

  /** Write a raw line and return the next response that has no matching request. */
  async raw(line: string): Promise<Json> {
    const before = this.#orphans.length;
    this.child.stdin.write(`${line}\n`);
    await until("raw response", () => this.#orphans.length > before);
    return this.#orphans[before]!;
  }

  /** Send a request; `valid: false` marks one the test sends malformed on purpose. */
  call<T = Json>(method: string, params: Json = {}, { valid = true } = {}): Promise<T> {
    const id = this.#nextId++;
    const message = { jsonrpc: "2.0", id, method, params };
    if (valid && method in protocol.MethodParams) assert.ok(validateClientMessage(message), `client schema: ${method}`);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return new Promise((resolve, reject) => this.#pending.set(id, { method, resolve: resolve as never, reject }));
  }

  async initialize(params: Json = {}): Promise<Json> {
    return this.call("initialize", { protocolVersion: 1, clientInfo: { name: "test-rpc" }, ...params });
  }

  eventsOf(sessionId: string, ...types: string[]): RpcEvent[] {
    return this.events.filter(
      (event) => event.sessionId === sessionId && (types.length === 0 || types.includes(event.type)),
    );
  }

  async waitForEvent(label: string, predicate: (event: RpcEvent) => boolean): Promise<RpcEvent> {
    await until(label, () => this.events.some(predicate));
    return this.events.find(predicate)!;
  }

  async shutdown(): Promise<number | null> {
    await this.call("shutdown");
    return this.exited;
  }
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

async function until(label: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function rejects(promise: Promise<unknown>, code: number, sdkCode?: string): Promise<RpcFailure> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RpcFailure, String(error));
    assert.equal(error.error.code, code, error.message);
    if (sdkCode) assert.equal(error.error.data?.code, sdkCode);
    return error;
  }
  throw new Error(`expected an RPC error ${code}`);
}

const opened = (client: RpcClient, sessionId: string) =>
  client.eventsOf(sessionId, "request_opened").map((event) => event.request as Json);

const QUESTION = {
  questions: [{ question: "Which size?", header: "Size", options: [{ label: "S" }, { label: "L" }] }],
};

/** A stdio MCP server with one read-only `echo` tool, written next to the test data. */
async function writeEchoServer(): Promise<string> {
  const serverPath = path.join(root, "echo-server.mjs");
  const serverModule = (specifier: string) => import.meta.resolve(`@modelcontextprotocol/sdk/${specifier}`);
  await writeFile(
    serverPath,
    `
import { Server } from ${JSON.stringify(serverModule("server/index.js"))};
import { StdioServerTransport } from ${JSON.stringify(serverModule("server/stdio.js"))};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(serverModule("types.js"))};

const server = new Server({ name: "echo", version: "0.0.1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: "echo",
    description: "Echo back the message argument.",
    inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    annotations: { readOnlyHint: true },
  }],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => ({
  content: [{ type: "text", text: "echo:" + String(request.params.arguments?.message ?? "") }],
}));
await server.connect(new StdioServerTransport());
`,
  );
  return serverPath;
}

const clients: RpcClient[] = [];
function startClient(args: string[] = []): RpcClient {
  const client = new RpcClient(args);
  clients.push(client);
  return client;
}

try {
  console.log("\n[1] protocol");
  const rpc = startClient();

  await check("requests before initialize are rejected", async () => {
    await rejects(rpc.call("session/list"), protocol.RpcErrorCode.NotInitialized);
  });

  await check("malformed lines get JSON-RPC errors and the server keeps going", async () => {
    const parse = await rpc.raw("{not json");
    assert.deepEqual(parse.id, null);
    assert.equal((parse.error as Json).code, protocol.RpcErrorCode.ParseError);
    const invalid = await rpc.raw(JSON.stringify({ id: 7, method: "initialize" }));
    assert.equal(invalid.id, 7);
    assert.equal((invalid.error as Json).code, protocol.RpcErrorCode.InvalidRequest);
    const batch = await rpc.raw(JSON.stringify([{ jsonrpc: "2.0", id: 8, method: "shutdown" }]));
    assert.equal((batch.error as Json).code, protocol.RpcErrorCode.InvalidRequest);
    await rejects(rpc.call("session/teleport"), protocol.RpcErrorCode.MethodNotFound);
  });

  await check("an unsupported protocol version is rejected with the supported list", async () => {
    const failure = await rejects(
      rpc.initialize({ protocolVersion: 99 }),
      protocol.RpcErrorCode.UnsupportedProtocolVersion,
    );
    assert.deepEqual(failure.error.data?.supported, [1]);
  });

  let init: Json;
  await check("initialize bootstraps the workspace and reports it", async () => {
    init = await rpc.initialize();
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.sessionProtocolVersion, 1);
    const workspace = init.workspace as Json;
    assert.equal(workspace.cwd, cwd);
    assert.equal(workspace.projectTrusted, false);
    assert.ok(((init.capabilities as Json).builtinCommands as string[]).includes("help"));
    await rejects(rpc.initialize(), protocol.RpcErrorCode.AlreadyInitialized);
  });

  await check("invalid params and unknown sessions are reported precisely", async () => {
    const failure = await rejects(
      rpc.call("session/send", { sessionId: "x" }, { valid: false }),
      protocol.RpcErrorCode.InvalidParams,
    );
    assert.ok(Array.isArray(failure.error.data?.issues));
    for (const timeoutMs of [0, -1, 1.5, 2147483648, "1000", null]) {
      const params = { sessionId: "nope", input: "hi", timeoutMs };
      assert.equal(validateClientMessage({ jsonrpc: "2.0", id: 1, method: "session/send", params }), false);
      await rejects(rpc.call("session/send", params, { valid: false }), protocol.RpcErrorCode.InvalidParams);
    }
    const missing = await rejects(
      rpc.call("session/send", { sessionId: "nope", input: "hi" }),
      protocol.RpcErrorCode.SessionNotFound,
    );
    assert.equal(missing.error.data?.sessionId, "nope");
  });

  console.log("\n[2] conversations");

  let sessionId = "";
  await check("session/create returns the state after a state_snapshot event", async () => {
    const created = await rpc.call<{ sessionId: string; state: Json }>("session/create", { model: FIXTURE_MODEL });
    sessionId = created.sessionId;
    assert.equal(created.state.busy, false);
    const [first] = rpc.eventsOf(sessionId);
    assert.equal(first?.type, "state_snapshot");
  });

  await check("a text turn streams events and resolves with the turn result", async () => {
    fixture.script([{ kind: "text", text: "Hello over RPC." }]);
    const result = await rpc.call("session/send", { sessionId, input: "Say hello." });
    assert.equal(result.reason, "completed");
    assert.equal(result.handled, true);
    const types = rpc.eventsOf(sessionId, "turn_started", "text_delta", "turn_completed").map((event) => event.type);
    assert.deepEqual(types, ["turn_started", "text_delta", "turn_completed"]);
    const seqs = rpc.eventsOf(sessionId).map((event) => event.seq);
    assert.deepEqual(
      seqs.slice(1),
      seqs.slice(1).map((_, i) => seqs[1]! + i),
      "sequence numbers are consecutive",
    );
  });

  await check("images sent with a turn reach the model; a bad image is invalid", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    fixture.script([{ kind: "text", text: "A pixel." }]);
    await rpc.call("session/send", {
      sessionId,
      input: "What is this?",
      images: [{ data: png, mimeType: "image/png" }],
    });
    assert.match(JSON.stringify((fixture.requests.at(-1)!.messages as unknown[]).at(-1)), /"type":"image"/);
    await rejects(
      rpc.call("session/send", { sessionId, input: "And this?", images: [{ data: png, mimeType: "image/tiff" }] }),
      protocol.RpcErrorCode.AgentError,
      "invalid_argument",
    );
  });

  await check("a permission request round-trips and names its tool call", async () => {
    const input = { file_path: "rpc-allowed.txt", content: "ok\n" };
    fixture.script([
      { kind: "tool", name: "Write", input, inputChunk: 10 },
      { kind: "text", text: "Done." },
    ]);
    const done = rpc.call("session/send", { sessionId, input: "Write a file." });
    await until("permission request", () => opened(rpc, sessionId).length === 1);
    const request = opened(rpc, sessionId)[0]!;
    assert.equal(request.kind, "permission");
    const started = rpc.eventsOf(sessionId, "tool_started").at(-1)!;
    assert.deepEqual(started.render, { kind: "diff", summaryKey: "file_path" });
    assert.deepEqual(request.render, started.render);
    assert.equal(request.toolUseId, started.toolUseId);
    const deltas = rpc.eventsOf(sessionId, "tool_input_delta").filter((delta) => delta.toolUseId === started.toolUseId);
    assert.ok(deltas.length > 1, "the input streams in fragments");
    assert.deepEqual(JSON.parse(deltas.map((delta) => delta.partialJson).join("")), input);
    const state = await rpc.call<Json>("session/state", { sessionId });
    assert.deepEqual((state.toolDisplay as Json).Write, started.render);
    assert.deepEqual(
      (state.pendingRequests as Json[]).map((pending) => pending.id),
      [request.id],
    );
    assert.deepEqual(
      await rpc.call("session/respond", { sessionId, requestId: request.id, response: { decision: "allow_once" } }),
      { outcome: "resolved" },
    );
    assert.deepEqual(
      await rpc.call("session/respond", { sessionId, requestId: request.id, response: { decision: "allow_once" } }),
      { outcome: "stale" },
    );
    assert.equal((await done).reason, "completed");
    assert.equal(await readFile(path.join(cwd, "rpc-allowed.txt"), "utf8"), "ok\n");
  });

  await check("a response of the wrong kind is invalid params", async () => {
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "rpc-wrong.txt", content: "x" } },
      { kind: "text", text: "Denied." },
    ]);
    const before = opened(rpc, sessionId).length;
    const done = rpc.call("session/send", { sessionId, input: "Write it." });
    await until("permission request", () => opened(rpc, sessionId).length === before + 1);
    const request = opened(rpc, sessionId).at(-1)!;
    await rejects(
      rpc.call("session/respond", { sessionId, requestId: request.id, response: { answers: {} } }, { valid: false }),
      protocol.RpcErrorCode.InvalidParams,
    );
    await rpc.call("session/respond", { sessionId, requestId: request.id, response: { decision: "deny" } });
    await done;
    await assert.rejects(readFile(path.join(cwd, "rpc-wrong.txt")));
  });

  await check("interrupt during a permission request denies it and ends the turn", async () => {
    fixture.script([{ kind: "tool", name: "Write", input: { file_path: "rpc-interrupted.txt", content: "x" } }]);
    const before = opened(rpc, sessionId).length;
    const done = rpc.call("session/send", { sessionId, input: "Write it." });
    await until("permission request", () => opened(rpc, sessionId).length === before + 1);
    assert.deepEqual(await rpc.call("session/interrupt", { sessionId }), { outcome: "permission_denied" });
    const interrupted = await done;
    assert.equal(interrupted.reason, "aborted");
    assert.equal(interrupted.timedOut, undefined);
    assert.equal(fixture.remaining(), 0);
    assert.deepEqual(await rpc.call("session/interrupt", { sessionId }), { outcome: "idle" });
  });

  await check("progress and controls are local even with a pending approval", async () => {
    const calls = fixture.requests.length;
    const before = opened(rpc, sessionId).length;
    fixture.script([{ kind: "tool", name: "Write", input: { file_path: "progress.txt", content: "x" } }]);
    const turn = rpc.call("session/send", { sessionId, input: "Save a file." });
    await until("pending progress approval", () => opened(rpc, sessionId).length === before + 1);
    const live = await rpc.call("session/progress", { sessionId });
    assert.deepEqual(live.waiting, ["permission"]);
    const answer = await rpc.call("session/control", { sessionId, input: "进展如何？", turnId: live.turnId });
    assert.equal(answer.action, "progress");
    assert.deepEqual(await rpc.call("session/control", { sessionId, input: "Stop the server." }), { action: "input" });
    assert.equal((await rpc.call("session/pause", { sessionId })).state, "paused");
    assert.equal((await rpc.call("session/continue", { sessionId })).state, "running");
    assert.equal((await rpc.call("session/cancel", { sessionId })).state, "cancelling");
    assert.equal((await turn).reason, "aborted");
    assert.equal((await rpc.call("session/progress", { sessionId })).state, "cancelled");
    assert.ok(rpc.eventsOf(sessionId, "progress_changed").length > 0);
    assert.equal(fixture.requests.length, calls + 1);
    await assert.rejects(readFile(path.join(cwd, "progress.txt")));
  });

  await check("a question is answered over RPC", async () => {
    fixture.script([
      { kind: "tool", name: "AskUserQuestion", input: QUESTION },
      { kind: "text", text: "Large it is." },
    ]);
    const before = opened(rpc, sessionId).length;
    const done = rpc.call("session/send", { sessionId, input: "Ask me." });
    await until("question", () => opened(rpc, sessionId).length === before + 1);
    const request = opened(rpc, sessionId).at(-1)!;
    assert.equal(request.kind, "question");
    await rpc.call("session/respond", {
      sessionId,
      requestId: request.id,
      response: { answers: { "Which size?": "L" } },
    });
    assert.equal((await done).reason, "completed");
    const toolResult = rpc.eventsOf(sessionId, "tool_completed").at(-1)!;
    assert.match(JSON.stringify(toolResult.result), /User has answered your questions: .*Which size\?.*L/);
  });

  await check("a second send while busy fails with busy; queue waits its turn", async () => {
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "rpc-busy.txt", content: "x" } },
      { kind: "text", text: "First." },
      { kind: "text", text: "Second." },
    ]);
    const before = opened(rpc, sessionId).length;
    const first = rpc.call("session/send", { sessionId, input: "First." });
    await until("permission request", () => opened(rpc, sessionId).length === before + 1);
    await rejects(rpc.call("session/send", { sessionId, input: "Second." }), protocol.RpcErrorCode.AgentError, "busy");
    const queued = rpc.call("session/send", { sessionId, input: "Second.", queue: true });
    const request = opened(rpc, sessionId).at(-1)!;
    await rpc.call("session/respond", { sessionId, requestId: request.id, response: { decision: "deny" } });
    await first;
    assert.equal((await queued).reason, "completed");
  });

  await check("session/send limits queued and active submissions independently", async () => {
    fixture.script([
      { kind: "text", text: "Late response.", delayMs: 2000 },
      { kind: "text", text: "Ready again." },
    ]);
    const calls = fixture.requests.length;
    const active = rpc.call("session/send", { sessionId, input: "A slow turn.", timeoutMs: 1000 });
    await until("slow request", () => fixture.requests.length === calls + 1);
    const queued = await rpc.call("session/send", { sessionId, input: "Expire in queue.", queue: true, timeoutMs: 1 });
    assert.equal(queued.turnId, null);
    assert.equal(queued.reason, "aborted");
    assert.equal(queued.timedOut, true);
    assert.equal((await rpc.call("session/progress", { sessionId })).state, "running");
    const expired = await active;
    assert.equal(typeof expired.turnId, "string");
    assert.equal(expired.reason, "aborted");
    assert.equal(expired.timedOut, true);
    assert.match(String(expired.stopMessage), /Time limit/);
    const next = await rpc.call("session/send", { sessionId, input: "Continue.", timeoutMs: 2147483647 });
    assert.equal(next.reason, "completed");
    assert.equal(next.timedOut, undefined);
    assert.equal(fixture.requests.length, calls + 2);
  });

  await check("insert adds input to the running turn, after the pending tool call is answered", async () => {
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "rpc-insert.txt", content: "x" } },
      { kind: "text", text: "Adjusted." },
    ]);
    const before = opened(rpc, sessionId).length;
    const requests = fixture.requests.length;
    const first = rpc.call("session/send", { sessionId, input: "Write it." });
    await until("permission request", () => opened(rpc, sessionId).length === before + 1);
    const inserting = rpc.call<Json>("session/insert", { sessionId, input: "Use a different name." });
    const request = opened(rpc, sessionId).at(-1)!;
    await rpc.call("session/respond", { sessionId, requestId: request.id, response: { decision: "deny" } });
    const inserted = await inserting;
    assert.equal(inserted.outcome, "inserted");
    assert.equal(typeof inserted.turnId, "string");
    assert.equal((await first).reason, "completed");
    assert.equal(fixture.requests.length, requests + 2);
    const sent = JSON.stringify(fixture.requests.at(-1)!.messages);
    assert.ok(sent.indexOf("tool_result") < sent.indexOf("Use a different name."));
    // Nothing running: the input runs as a turn of its own.
    fixture.script([{ kind: "text", text: "Alone." }]);
    const alone = await rpc.call<Json>("session/insert", { sessionId, input: "Anything else?" });
    assert.equal(alone.outcome, "queued");
    assert.equal((alone.result as Json).reason, "completed");
  });

  await check("local commands and shell commands run without the model", async () => {
    const before = fixture.requests.length;
    await rpc.call("session/command", { sessionId, name: "mode", args: ["plan"] });
    assert.equal(rpc.eventsOf(sessionId, "mode_changed").at(-1)?.mode, "plan");
    assert.equal((await rpc.call<Json>("session/state", { sessionId })).permissionMode as string, "plan");
    await rpc.call("session/command", { sessionId, name: "mode", args: ["default"] });
    const shell = await rpc.call<{ output: string; isError: boolean }>("session/shell", {
      sessionId,
      command: "echo rpc-shell",
    });
    assert.match(shell.output, /rpc-shell/);
    assert.equal(fixture.requests.length, before);
  });

  await check("mode, model, thinking, and effort switch without a turn; background agents stop by id", async () => {
    const before = fixture.requests.length;
    await rpc.call("session/setPermissionMode", { sessionId, mode: "plan" });
    await rpc.call("session/setModel", { sessionId, model: "other-model" });
    await rpc.call("session/setThinking", { sessionId, thinking: "off" });
    await rpc.call("session/setEffort", { sessionId, effort: "high" });
    const state = await rpc.call<Json>("session/state", { sessionId });
    assert.equal(state.permissionMode, "plan");
    assert.deepEqual(state.autoReview, { status: "ready", canRetry: false });
    assert.deepEqual(await rpc.call("session/retryAutoReview", { sessionId }), {});
    assert.equal(state.model, "other-model");
    assert.deepEqual(state.thinking, { type: "disabled" });
    assert.equal(state.effort, "high");
    assert.equal(rpc.eventsOf(sessionId, "model_changed").at(-1)?.model, "other-model");
    assert.equal(rpc.eventsOf(sessionId, "thinking_changed").at(-1)?.effort, "high");

    await rpc.call("session/setModel", { sessionId, model: "default" });
    await rpc.call("session/setPermissionMode", { sessionId, mode: "default" });
    await rpc.call("session/setThinking", { sessionId, thinking: "on" });
    await rpc.call("session/setEffort", { sessionId, effort: null });
    assert.equal((await rpc.call<Json>("session/state", { sessionId })).effort, null);
    assert.deepEqual(await rpc.call("session/stopBackgroundAgent", { sessionId, agentId: "no-such-agent" }), {
      stopped: false,
    });
    await rejects(
      rpc.call("session/setThinking", { sessionId, thinking: 0 }, { valid: false }),
      protocol.RpcErrorCode.InvalidParams,
    );
    assert.equal(fixture.requests.length, before, "none of these runs the model");
  });

  await check(
    "config/read shows sources and effective values; config/write validates, keeps secrets, refuses escalation",
    async () => {
      const userFile = path.join(home, ".easy-agent", "settings.json");
      const savedSettings = JSON.parse(await readFile(userFile, "utf8"));
      let config = await rpc.call<Json>("config/read", {});
      assert.equal(config.workspaceTrusted, false);
      const sources = config.sources as Json[];
      assert.deepEqual(
        sources.map((s) => s.source),
        ["user", "project", "local", "flag", "policy"],
      );
      assert.equal(
        sources.find((s) => s.source === "project")?.applied,
        false,
        "untrusted project settings are not applied",
      );
      const effective = config.effective as Record<string, Json>;
      assert.deepEqual(effective.deny?.value, ["WebFetch"]);
      assert.equal(effective.deny?.source, "user");
      assert.equal(effective.allow?.source, "default", "the untrusted project allow rule is not effective");

      assert.deepEqual(await rpc.call("config/write", { scope: "user", key: "maxTurns", value: 42 }), {
        reload: "next turn",
      });
      config = await rpc.call<Json>("config/read", {});
      assert.equal((config.effective as Record<string, Json>).maxTurns?.value, 42);
      await rejects(
        rpc.call("config/write", { scope: "user", key: "maxTurns", value: -1 }),
        protocol.RpcErrorCode.AgentError,
        "invalid_argument",
      );
      await rejects(
        rpc.call("config/write", { scope: "user", key: "noSuchKey", value: 1 }),
        protocol.RpcErrorCode.AgentError,
        "invalid_argument",
      );
      await rejects(
        rpc.call("config/write", { scope: "project", key: "mode", value: "auto" }),
        protocol.RpcErrorCode.AgentError,
        "invalid_argument",
      );

      const secret = "sk-test-secret-123456";
      const profile = { protocol: "openai-chat", model: "gpt-x", baseURL: "http://127.0.0.1:9/v1", apiKey: secret };
      await rpc.call("config/write", { scope: "user", key: "models", value: { bad: profile } });
      config = await rpc.call<Json>("config/read", {});
      assert.ok(!JSON.stringify(config).includes(secret), "config/read never returns an inline key");
      const bad = ((config.models as Json).profiles as Record<string, Json>).bad!;
      assert.equal(bad.apiKey, "[redacted]");
      assert.equal(bad.hasApiKey, true);
      // Sending the redacted marker back keeps the stored key.
      await rpc.call("config/write", {
        scope: "user",
        key: "models",
        value: { bad: { ...profile, model: "gpt-y", apiKey: "[redacted]" } },
      });
      const stored = JSON.parse(await readFile(userFile, "utf8")) as { models: Record<string, Json> };
      assert.equal(stored.models.bad?.apiKey, secret);
      assert.equal(stored.models.bad?.model, "gpt-y");

      const failed = await rpc.call<Json>("models/check", { model: "bad" });
      assert.equal(failed.ok, false);
      assert.ok(typeof failed.error === "string" && !failed.error.includes(secret));

      await rpc.call("config/write", { scope: "user", key: "models", value: null });
      await rpc.call("config/write", { scope: "user", key: "maxTurns", value: null });
      const { models: _models, ...withoutModels } = savedSettings;
      assert.deepEqual(JSON.parse(await readFile(userFile, "utf8")), withoutModels);
      await rpc.call("config/write", { scope: "user", key: "models", value: savedSettings.models });
    },
  );

  await check("models/check sends one request; models/list asks the provider", async () => {
    fixture.script([{ kind: "text", text: "pong" }]);
    const before = fixture.requests.length;
    const checked = await rpc.call<Json>("models/check", { model: FIXTURE_MODEL });
    assert.equal(checked.ok, true, String(checked.error));
    assert.equal(checked.protocol, "anthropic");
    assert.equal(fixture.requests.length, before + 1);
    assert.deepEqual(await rpc.call("models/list", { model: FIXTURE_MODEL }), { models: [FIXTURE_MODEL] });
  });

  await check("draft operations, capability sources and one batch write through the published RPC", async () => {
    const profile = fixtureProfile(fixture.baseURL);
    const connection = { protocol: profile.protocol, apiKey: profile.apiKey, baseURL: profile.baseURL };
    const found = await rpc.call<Json>("models/discover", { connection, operationId: "list" });
    assert.equal(found.status, "ok");
    assert.equal((found.models as Json[])[0]!.id, FIXTURE_MODEL);
    assert.deepEqual(await rpc.call("models/cancel", { operationId: "list" }), { cancelled: false });
    const metadata = await rpc.call<Json>("models/metadata", { profile });
    assert.equal(metadata.contextWindowSource, "profile");
    fixture.script([
      { kind: "text", text: "OK" },
      { kind: "tool", name: "check_connection", input: {} },
      { kind: "tool", name: "check_connection", input: {} },
    ]);
    const result = await rpc.call<Json>("models/probe", { profile });
    assert.equal(result.chat, "ok");
    assert.equal(result.forcedTools, "ok");
    const named = { ...profile, displayName: "写作模型" };
    assert.deepEqual(await rpc.call("models/save", { scope: "user", profiles: { draft: named } }), {
      saved: ["draft"],
    });
    const snapshot = await rpc.call<ConfigSnapshot>("config/read");
    assert.equal(snapshot.models.profiles.draft?.displayName, named.displayName);
    assert.equal(snapshot.models.profiles.draft?.model, profile.model);
    const raw = snapshot.sources.find((layer) => layer.source === "user")!.values.models as Record<string, Json>;
    assert.equal(raw.draft?.displayName, named.displayName);
    assert.deepEqual(await rpc.call("models/save", { scope: "user", profiles: {}, remove: ["draft"] }), { saved: [] });
  });

  console.log("\n[3] extensions, context, and saved sessions");

  await check("runtime/inventory and runtime/reload; untrusted .mcp.json servers are ignored", async () => {
    await writeFile(
      path.join(cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [await writeEchoServer()] } } }),
    );
    await mkdir(path.join(cwd, ".easy-agent", "skills", "rpc-skill"), { recursive: true });
    await writeFile(
      path.join(cwd, ".easy-agent", "skills", "rpc-skill", "SKILL.md"),
      "---\nname: rpc-skill\ndescription: A skill added while the server runs.\n---\nDo the thing.\n",
    );
    let inventory = await rpc.call<Json>("runtime/inventory");
    assert.equal(inventory.workspaceTrusted, false);
    const echo = (inventory.mcpServers as Json[]).find((server) => server.name === "echo");
    assert.equal(echo?.status, "ignored");
    assert.equal(echo?.enabled, false);
    assert.ok((inventory.tools as Json[]).some((tool) => tool.name === "Read" && tool.source === "built-in"));
    assert.ok(!(inventory.skills as Json[]).some((skill) => skill.name === "rpc-skill"));

    const reloaded = await rpc.call<Json>("runtime/reload");
    assert.ok((reloaded.skills as number) >= 1);
    inventory = await rpc.call<Json>("runtime/inventory");
    assert.ok((inventory.skills as Json[]).some((skill) => skill.name === "rpc-skill" && skill.source === "project"));

    await rejects(
      rpc.call("mcp/approve", { name: "echo", approved: true }),
      protocol.RpcErrorCode.AgentError,
      "untrusted",
    );
    await rejects(rpc.call("mcp/reconnect", { name: "echo" }), protocol.RpcErrorCode.AgentError, "not_found");
    // The .mcp.json stays for the trusted-process check below.
    await rm(path.join(cwd, ".easy-agent", "skills"), { recursive: true, force: true });
  });

  await check("runtime/harness resolves the default, an inline spec, and reports unknown Agents", async () => {
    const base = await rpc.call<Json>("runtime/harness");
    assert.equal(base.name, "default");
    assert.deepEqual(base.chain, []);
    assert.match(String(base.hash), /^[0-9a-f]{16}$/);
    const mode = (base.values as Record<string, Json>)["permissions.mode"];
    assert.equal(mode?.value, "default");
    assert.equal(mode?.source, "built-in");

    const inline = await rpc.call<Json>("runtime/harness", { spec: { features: { maxTurns: 4 } } });
    assert.equal(inline.name, "(inline)");
    assert.equal((inline.values as Record<string, Json>)["features.maxTurns"]?.value, 4);

    const ghost = await rpc.call<Json>("runtime/harness", { name: "ghost" });
    assert.ok(
      (ghost.issues as Json[]).some((issue) => issue.level === "error" && /"ghost"/.test(String(issue.message))),
    );
    const badParent = await rpc.call<Json>("runtime/harness", { spec: { extends: "missing" } });
    assert.ok((badParent.issues as Json[]).some((issue) => /no Agent named "missing"/.test(String(issue.message))));

    await rejects(rpc.call("runtime/harness", { name: "" }, { valid: false }), protocol.RpcErrorCode.InvalidParams);
  });

  await check("runtime/diffHarness compares settings, and with a prompt the rendered first requests", async () => {
    const spec = { tools: { exclude: ["Write"] }, prompt: { identity: "You review code." } };
    const plain = await rpc.call<Json>("runtime/diffHarness", { a: {}, b: { spec } });
    assert.equal(plain.request, undefined);
    assert.deepEqual(
      (plain.differences as Json[]).map((difference) => difference.path),
      ["tools.exclude", "prompt.identity"],
    );

    const sent = fixture.requests.length;
    const diff = await rpc.call<Json>("runtime/diffHarness", { a: {}, b: { spec }, prompt: "Look at app.ts" });
    assert.equal(fixture.requests.length, sent, "rendering sent nothing");
    const request = diff.request as Json;
    assert.equal(request.estimated, true);
    const changes = Object.fromEntries(
      (request.components as Json[]).map((component) => [component.id, component.change]),
    );
    assert.equal(changes["tool:Write"], "removed");
    assert.equal(changes["prompt_section:identity"], "changed");

    await rejects(
      rpc.call("runtime/diffHarness", { a: {}, b: { name: "ghost" }, prompt: "x" }),
      protocol.RpcErrorCode.AgentError,
      "harness",
    );
    await rejects(
      rpc.call("runtime/diffHarness", { a: {}, b: {}, prompt: "" }, { valid: false }),
      protocol.RpcErrorCode.InvalidParams,
    );
  });

  await check("plugins and marketplaces: preview, confirmed install, enable, disable, uninstall", async () => {
    const market = path.join(root, "rpc-market");
    const kit = path.join(market, "plugins", "kit");
    const put = async (file: string, content: string) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    };
    await put(
      path.join(market, ".easy-agent-plugin", "marketplace.json"),
      JSON.stringify({ name: "rpcmp", plugins: [{ name: "kit", source: "./plugins/kit", description: "Team kit" }] }),
    );
    await put(
      path.join(kit, ".easy-agent-plugin", "plugin.json"),
      JSON.stringify({ name: "kit", version: "1.2.0", description: "Team kit" }),
    );
    await put(
      path.join(kit, "skills", "notes", "SKILL.md"),
      "---\nname: notes\ndescription: Draft release notes.\n---\nWrite notes.\n",
    );
    await put(
      path.join(kit, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }),
    );
    type View = { installed: Json[]; available: Json[]; marketplaces: Json[]; projectTrusted: boolean };
    const row = (view: View) => view.installed.find((p) => p.pluginId === "kit@rpcmp");
    const pluginSkill = async () =>
      ((await rpc.call<Json>("runtime/inventory")).skills as Json[]).some(
        (s) => s.source === "plugin" && s.pluginId === "kit@rpcmp",
      );

    let view = await rpc.call<View>("marketplace/add", { source: market });
    assert.deepEqual(
      view.marketplaces.map((m) => [m.name, m.pluginCount]),
      [["rpcmp", 1]],
    );
    assert.ok(view.available.some((p) => p.pluginId === "kit@rpcmp"));

    const preview = await rpc.call<Json>("plugins/preview", { pluginId: "kit@rpcmp" });
    assert.equal(preview.version, "1.2.0");
    assert.equal(preview.hasExecutableComponents, true);
    assert.deepEqual((preview.components as Json).skills, ["kit:notes"]);
    await rejects(
      rpc.call("plugins/install", { pluginId: "kit@rpcmp", fingerprint: "stale" }),
      protocol.RpcErrorCode.AgentError,
      "plugin",
    );
    assert.equal(await pluginSkill(), false);

    view = await rpc.call<View>("plugins/install", {
      pluginId: "kit@rpcmp",
      scope: "user",
      fingerprint: preview.fingerprint,
    });
    assert.deepEqual([row(view)?.enabled, row(view)?.scope, row(view)?.executablesTrusted], [true, "user", true]);
    assert.equal(await pluginSkill(), true);

    view = await rpc.call<View>("plugins/disable", { pluginId: "kit@rpcmp", scope: "user" });
    assert.equal(row(view)?.enabled, false);
    assert.equal(await pluginSkill(), false);

    // An untrusted workspace ignores project settings, so the project scope is refused there.
    assert.equal(view.projectTrusted, false);
    await rejects(
      rpc.call("plugins/enable", { pluginId: "kit@rpcmp", scope: "project" }),
      protocol.RpcErrorCode.AgentError,
      "untrusted",
    );

    view = await rpc.call<View>("plugins/uninstall", { pluginId: "kit@rpcmp", scope: "user" });
    assert.equal(row(view), undefined);
    await rejects(rpc.call("plugins/uninstall", { pluginId: "kit@rpcmp" }), protocol.RpcErrorCode.AgentError, "plugin");
    view = await rpc.call<View>("marketplace/remove", { name: "rpcmp" });
    assert.deepEqual(view.marketplaces, []);
    await rejects(rpc.call("plugins/preview", { pluginId: "kit@rpcmp" }), protocol.RpcErrorCode.AgentError, "plugin");
  });

  await check("session/context splits the same totals /context prints", async () => {
    const context = await rpc.call<Json>("session/context", { sessionId });
    const categories = context.categories as Array<{ id: string; tokens: number; items: Array<{ tokens: number }> }>;
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    assert.equal(sum(categories.map((category) => category.tokens)), context.used);
    for (const category of categories) assert.equal(sum(category.items.map((item) => item.tokens)), category.tokens);
    const before = rpc.events.length;
    await rpc.call("session/command", { sessionId, name: "context" });
    const output = rpc.events.slice(before).find((event) => event.type === "command_output");
    assert.equal(context.basis, "request", "the session has sent a request");
    assert.match(
      String(output?.message),
      new RegExp(`Used: ${(context.used as number).toLocaleString("en-US")} / .*, read from the last request`),
    );
    const components = context.components as Array<{ bytes: number; part: string }>;
    const request = context.request as { bytes: number; protocol: string; unsent: { bytes: number } };
    assert.equal(
      sum(components.map((component) => component.bytes)) - request.unsent.bytes,
      request.bytes,
      "the components account for every byte of the request",
    );
    await rejects(rpc.call("session/context", { sessionId: "nope" }), protocol.RpcErrorCode.SessionNotFound);
  });

  await check("checkpoints, rewinds, and forks from a message", async () => {
    const { sessionId: id } = await rpc.call<{ sessionId: string }>("session/create", { model: FIXTURE_MODEL });
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "rpc-rewind.txt", content: "v1\n" } },
      { kind: "text", text: "Written." },
    ]);
    const done = rpc.call("session/send", { sessionId: id, input: "Create the file." });
    await until("permission request", () => opened(rpc, id).length === 1);
    await rpc.call("session/respond", {
      sessionId: id,
      requestId: opened(rpc, id)[0]!.id,
      response: { decision: "allow_once" },
    });
    await done;
    fixture.script([{ kind: "text", text: "Fine." }]);
    await rpc.call("session/send", { sessionId: id, input: "Anything else?" });

    const { checkpoints } = await rpc.call<{ checkpoints: Json[] }>("session/checkpoints", { sessionId: id });
    assert.deepEqual(
      checkpoints.map((checkpoint) => [checkpoint.prompt, checkpoint.files]),
      [
        ["Create the file.", true],
        ["Anything else?", true],
      ],
    );
    const [first, second] = checkpoints as [Json, Json];

    const fork = await rpc.call<{ session: Json }>("session/fork", { sessionId: id, fromMessage: second.id });
    const forkMessages = (
      await rpc.call<{ messages: unknown[] }>("session/read", {
        sessionId: fork.session.sessionId,
      })
    ).messages;
    assert.ok(forkMessages.length > 0 && forkMessages.length <= (second.messageIndex as number));
    await rpc.call("session/delete", { sessionId: fork.session.sessionId });

    const preview = await rpc.call<Json>("session/rewind", {
      sessionId: id,
      toMessage: first.id,
      scope: "both",
      dryRun: true,
    });
    assert.deepEqual((preview.files as Json).paths, ["rpc-rewind.txt"]);
    assert.equal(await readFile(path.join(cwd, "rpc-rewind.txt"), "utf8"), "v1\n");
    const onlyFile = async (paths: string[]) =>
      ((await rpc.call<Json>("session/rewind", { sessionId: id, scope: "files", paths, dryRun: true })).files as Json)
        .paths;
    assert.deepEqual(await onlyFile(["rpc-rewind.txt"]), ["rpc-rewind.txt"]);
    assert.deepEqual(await onlyFile(["not-edited.txt"]), [], "paths limit a files rewind");
    await rejects(
      rpc.call("session/rewind", { sessionId: id, toMessage: first.id, scope: "both", paths: ["rpc-rewind.txt"] }),
      protocol.RpcErrorCode.AgentError,
      "invalid_argument",
    );
    await rejects(
      rpc.call("session/rewind", { sessionId: id, scope: "files", paths: [] }, { valid: false }),
      protocol.RpcErrorCode.InvalidParams,
    );

    const before = rpc.events.length;
    const result = await rpc.call<Json>("session/rewind", { sessionId: id, toMessage: first.id, scope: "both" });
    assert.equal(result.dryRun, false);
    await assert.rejects(readFile(path.join(cwd, "rpc-rewind.txt")), "the created file is gone");
    const after = rpc.events.slice(before).filter((event) => event.sessionId === id);
    assert.deepEqual(
      after.filter((event) => event.type === "session_rewound" || event.type === "messages_changed").map((e) => e.type),
      ["session_rewound", "messages_changed"],
    );
    const state = await rpc.call<Json>("session/state", { sessionId: id });
    assert.equal((state.messages as unknown[]).length, 0);

    await rejects(
      rpc.call("session/rewind", { sessionId: id, toMessage: second.id, scope: "both" }),
      protocol.RpcErrorCode.AgentError,
      "not_found",
    );
    await rejects(
      rpc.call("session/rewind", { sessionId: id, scope: "conversation" }),
      protocol.RpcErrorCode.AgentError,
      "invalid_argument",
    );
    await rejects(
      rpc.call("session/rewind", { sessionId: id, scope: "everything" }, { valid: false }),
      protocol.RpcErrorCode.InvalidParams,
    );
    await rpc.call("session/close", { sessionId: id });
    await rpc.call("session/delete", { sessionId: id });
  });

  await check("list, rename, read, fork, and delete saved sessions", async () => {
    await rpc.call("session/close", { sessionId });
    await rejects(rpc.call("session/state", { sessionId }), protocol.RpcErrorCode.SessionNotFound);

    const renamed = await rpc.call<{ session: Json }>("session/rename", { sessionId, title: "RPC demo" });
    assert.equal(renamed.session.title, "RPC demo");
    const { sessions } = await rpc.call<{ sessions: Json[] }>("session/list");
    const listed = sessions.find((session) => session.sessionId === sessionId)!;
    assert.equal(listed.title, "RPC demo");
    assert.equal(listed.firstPrompt, "Say hello.");

    assert.deepEqual(await rpc.call("session/history", { sessionId }), { segments: [], revertedToolUses: [] });
    const read = await rpc.call<{ messages: unknown[] }>("session/read", { sessionId });
    const fork = await rpc.call<{ session: Json }>("session/fork", { sessionId, title: "RPC demo (fork)" });
    const forkId = fork.session.sessionId as string;
    assert.notEqual(forkId, sessionId);
    assert.equal(fork.session.title, "RPC demo (fork)");
    const forkRead = await rpc.call<{ messages: unknown[] }>("session/read", { sessionId: forkId });
    assert.deepEqual(forkRead.messages, read.messages);

    await rpc.call("session/delete", { sessionId: forkId });
    await rejects(rpc.call("session/read", { sessionId: forkId }), protocol.RpcErrorCode.AgentError, "not_found");

    const updates = rpc.updates.length;
    const archived = await rpc.call<{ session: Json }>("session/archive", { sessionId, archived: true });
    assert.equal(archived.session.archived, true);
    const hidden = await rpc.call<{ sessions: Json[] }>("session/list");
    assert.ok(!hidden.sessions.some((session) => session.sessionId === sessionId), "archived sessions are left out");
    const all = await rpc.call<{ sessions: Json[] }>("session/list", { includeArchived: true });
    assert.equal(all.sessions.find((session) => session.sessionId === sessionId)?.archived, true);
    await rpc.call("session/archive", { sessionId, archived: false });
    const back = await rpc.call<{ sessions: Json[] }>("session/list");
    assert.ok(
      back.sessions.some((session) => session.sessionId === sessionId),
      "and come back",
    );
    await until("session/updated", () => rpc.updates.length >= updates + 2);
    assert.deepEqual(
      rpc.updates.slice(updates).map((session) => [session.sessionId, session.archived ?? false]),
      [
        [sessionId, true],
        [sessionId, false],
      ],
    );
    await rejects(
      rpc.call("session/history", { sessionId: "../escape" }),
      protocol.RpcErrorCode.AgentError,
      "invalid_argument",
    );
    await rejects(
      rpc.call("session/read", { sessionId: "../escape" }),
      protocol.RpcErrorCode.AgentError,
      "invalid_argument",
    );
  });

  await check(
    "a session opened with autoTitle gets a title after its first turn, reported as session/updated",
    async () => {
      const opened = await rpc.call<{ sessionId: string }>("session/create", { model: FIXTURE_MODEL, autoTitle: true });
      const updates = rpc.updates.length;
      fixture.script([
        { kind: "text", text: "Counted three files." },
        { kind: "text", text: "Count the project files" },
      ]);
      await rpc.call("session/send", { sessionId: opened.sessionId, input: "How many files are in this project?" });
      await until("generated title", () => rpc.updates.length > updates);
      const [update] = rpc.updates.slice(updates);
      assert.equal(update?.sessionId, opened.sessionId);
      assert.equal(update?.title, "Count the project files");
      assert.equal(update?.titleSource, "generated");
      await rpc.call("session/close", { sessionId: opened.sessionId });
      await rpc.call("session/delete", { sessionId: opened.sessionId });
    },
  );

  console.log("\n[4] resume");

  await check("a saved session resumes with its messages; /resume inside a session replaces its id", async () => {
    const resumed = await rpc.call<{ sessionId: string; state: Json }>("session/resume", { sessionId });
    assert.equal(resumed.sessionId, sessionId);
    const restoredCount = (resumed.state.messages as unknown[]).length;
    assert.ok(restoredCount >= 2);
    await rejects(rpc.call("session/delete", { sessionId }), protocol.RpcErrorCode.AgentError, "already_open");
    await rpc.call("session/close", { sessionId });

    const fresh = await rpc.call<{ sessionId: string }>("session/create", { model: FIXTURE_MODEL });
    await rpc.call("session/send", { sessionId: fresh.sessionId, input: `/resume ${sessionId}` });
    const replaced = await rpc.waitForEvent("session_replaced", (event) => event.type === "session_replaced");
    assert.equal(replaced.sessionId, sessionId);
    const failure = await rejects(
      rpc.call("session/state", { sessionId: fresh.sessionId }),
      protocol.RpcErrorCode.AgentError,
      "replaced",
    );
    assert.equal(failure.error.data?.replacedBy, sessionId);
    const state = await rpc.call<Json>("session/state", { sessionId });
    assert.equal((state.messages as unknown[]).length, restoredCount);
    await rpc.call("session/close", { sessionId });
  });

  console.log("\n[5] security boundaries");

  await check(
    "YOLO requires a trusted, live, explicitly confirmed session and leaves pending decisions untouched",
    async () => {
      await rejects(
        rpc.call("session/create", { model: FIXTURE_MODEL, permissionMode: "yolo" }, { valid: false }),
        protocol.RpcErrorCode.InvalidParams,
      );
      const trusted = startClient();
      await trusted.initialize({ trust: "session" });
      try {
        const { sessionId: id } = await trusted.call<{ sessionId: string }>("session/create", { model: FIXTURE_MODEL });
        const state = () => trusted.call<Json>("session/state", { sessionId: id });
        assert.equal(((await state()).permissionScope as Json).workspace, cwd);
        await rejects(
          trusted.call("session/setPermissionMode", { sessionId: id, mode: "yolo" }),
          protocol.RpcErrorCode.AgentError,
          "invalid_argument",
        );
        const pending = {
          kind: "tool" as const,
          name: "Write",
          input: { file_path: "rpc-pending.txt", content: "one\n" },
        };
        fixture.script([pending, { kind: "text", text: "Done." }]);
        const turn = trusted.call("session/send", { sessionId: id, input: "Write it." });
        await until("pending approval", () => opened(trusted, id).length === 1);
        const request = opened(trusted, id)[0]!;
        assert.match(String((request.sessionGrant as Json).target), /rpc-pending\.txt$/);
        await trusted.call("session/setPermissionMode", { sessionId: id, mode: "yolo", confirmYolo: true });
        assert.equal((await state()).permissionMode, "yolo");
        assert.equal(((await state()).pendingRequests as Json[])[0]?.id, request.id);
        await assert.rejects(readFile(path.join(cwd, "rpc-pending.txt")), { code: "ENOENT" });
        const respond = () =>
          trusted.call("session/respond", {
            sessionId: id,
            requestId: request.id,
            response: { decision: "allow_always" },
          });
        assert.deepEqual(await respond(), { outcome: "resolved" });
        assert.deepEqual(await respond(), { outcome: "stale" });
        await turn;
        assert.equal(trusted.eventsOf(id, "tool_completed").length, 1);
        const grants = (await state()).permissionGrants as Json[];
        assert.equal(grants.length, 1);
        await trusted.call("session/revokePermissionGrant", { sessionId: id, grantId: grants[0]!.id });
        assert.deepEqual((await state()).permissionGrants, []);
        assert.deepEqual(trusted.eventsOf(id, "permission_grants_changed").at(-1)?.permissionGrants, []);
        fixture.script([
          { ...pending, input: { file_path: "rpc-yolo.txt", content: "two\n" } },
          { kind: "text", text: "Done." },
        ]);
        await trusted.call("session/send", { sessionId: id, input: "Write another." });
        assert.equal(await readFile(path.join(cwd, "rpc-yolo.txt"), "utf8"), "two\n");
        assert.equal(opened(trusted, id).length, 1);
        await trusted.call("session/setPermissionMode", { sessionId: id, mode: "default" });
        assert.equal((await state()).permissionMode, "default");
        await trusted.call("session/close", { sessionId: id });
      } finally {
        await trusted.shutdown();
      }
    },
  );

  await check("deny rules hold and the workspace stays untrusted unless the client asks", async () => {
    const created = await rpc.call<{ sessionId: string }>("session/create", { model: FIXTURE_MODEL });
    const id = created.sessionId;
    await rejects(
      rpc.call("session/setPermissionMode", { sessionId: id, mode: "yolo", confirmYolo: true }),
      protocol.RpcErrorCode.AgentError,
      "invalid_argument",
    );
    fixture.script([
      { kind: "tool", name: "WebFetch", input: { url: "https://example.com", prompt: "summarize" } },
      { kind: "tool", name: "Edit", input: { file_path: "rpc-allowed.txt", old_string: "ok", new_string: "edited" } },
      { kind: "text", text: "Done." },
    ]);
    const done = rpc.call("session/send", { sessionId: id, input: "Fetch, then edit." });
    // WebFetch is denied without a request; Edit is asked because the project allow rule is ignored.
    await until("edit permission", () => opened(rpc, id).length === 1);
    const request = opened(rpc, id)[0]!;
    assert.equal(request.toolName, "Edit");
    await rpc.call("session/respond", { sessionId: id, requestId: request.id, response: { decision: "deny" } });
    await done;
    const fetch = rpc.eventsOf(id, "tool_completed").find((event) => event.name === "WebFetch")!;
    assert.equal((fetch.result as Json).isError, true);
    assert.equal(await readFile(path.join(cwd, "rpc-allowed.txt"), "utf8"), "ok\n");
  });

  await check("lifecycle: shutdown answers, closes sessions, and exits 0", async () => {
    assert.equal(await rpc.shutdown(), 0);
    assert.equal(rpc.lines.at(-1)?.result !== undefined, true, "the shutdown response is the last message");
  });

  await check('trust: "session" applies project config for that process only', async () => {
    const trusted = startClient();
    const init = await trusted.initialize({ trust: "session", services: "wait" });
    assert.equal((init.workspace as Json).projectTrusted, true);
    const { sessionId: id } = await trusted.call<{ sessionId: string }>("session/create", { model: FIXTURE_MODEL });
    fixture.script([
      {
        kind: "tools",
        calls: [
          { name: "Read", input: { file_path: "rpc-allowed.txt" } },
          { name: "Edit", input: { file_path: "rpc-allowed.txt", old_string: "ok", new_string: "edited" } },
        ],
      },
      { kind: "text", text: "Edited." },
    ]);
    await trusted.call("session/send", { sessionId: id, input: "Edit it." });
    assert.equal(opened(trusted, id).length, 0, "the project allow rule applies");
    assert.equal(await readFile(path.join(cwd, "rpc-allowed.txt"), "utf8"), "edited\n");

    const status = async () =>
      ((await trusted.call<Json>("runtime/inventory")).mcpServers as Json[]).find((server) => server.name === "echo")
        ?.status;
    assert.equal(await status(), "awaiting_approval");
    assert.deepEqual(await trusted.call("mcp/approve", { name: "echo", approved: true }), {
      name: "echo",
      approved: true,
      scope: "local",
      status: "connected",
    });
    assert.equal(await status(), "connected");
    assert.deepEqual(await trusted.call("mcp/reconnect", { name: "echo" }), {
      name: "echo",
      status: "connected",
      toolCount: 1,
    });
    const rejected = await trusted.call<Json>("mcp/approve", { name: "echo", approved: false });
    assert.equal(rejected.status, null);
    assert.equal(await status(), "rejected");
    assert.deepEqual(JSON.parse(await readFile(path.join(cwd, ".easy-agent", "settings.local.json"), "utf8")), {
      disabledMcpjsonServers: ["echo"],
    });
    await Promise.all([
      rm(path.join(cwd, ".easy-agent", "settings.local.json"), { force: true }),
      rm(path.join(cwd, ".mcp.json"), { force: true }),
    ]);
    assert.equal(await trusted.shutdown(), 0);

    const again = startClient();
    const reinit = await again.initialize();
    assert.equal((reinit.workspace as Json).projectTrusted, false, "trust was not persisted");
    again.child.stdin.end();
    assert.equal(await again.exited, 0, "closing stdin exits cleanly");
  });

  await check("workspace/trust saves trust for the next process and can revoke it", async () => {
    const first = startClient();
    await first.initialize();
    assert.deepEqual(await first.call("workspace/trust", { trusted: true }), { trusted: true });
    assert.equal(await first.shutdown(), 0);

    const second = startClient();
    const init = await second.initialize();
    assert.equal((init.workspace as Json).projectTrusted, true);
    assert.deepEqual(await second.call("workspace/trust", { trusted: false }), { trusted: false });
    assert.equal(await second.shutdown(), 0);

    const third = startClient();
    assert.equal(((await third.initialize()).workspace as Json).projectTrusted, false);
    assert.equal(await third.shutdown(), 0);
  });

  await check("requests pipelined behind initialize wait for it, and closing stdin still answers them", async () => {
    const piped = startClient();
    const init = piped.call("initialize", { protocolVersion: 1 });
    const list = piped.call<{ sessions: unknown[] }>("session/list");
    piped.child.stdin.end();
    await init;
    assert.ok(Array.isArray((await list).sessions));
    assert.equal(await piped.exited, 0);
  });

  await check("initialize and --harness select the Agent; one that does not resolve fails initialize", async () => {
    const userSettings = path.join(home, ".easy-agent", "settings.json");
    const saved = await readFile(userSettings, "utf8");
    const specFile = path.join(root, "rpc-agent.json");
    await writeFile(
      userSettings,
      JSON.stringify({
        ...JSON.parse(saved),
        harnesses: {
          reviewer: { model: { main: "reviewer-model" }, permissions: { deny: ["Bash"] } },
          looped: { extends: "loopback" },
          loopback: { extends: "looped" },
        },
      }),
    );
    await writeFile(specFile, JSON.stringify({ extends: "reviewer", model: { main: "file-model" } }));
    const agentOf = async (client: RpcClient) => {
      const harness = await client.call<Json>("runtime/harness");
      const values = harness.values as Record<string, Json>;
      const created = await client.call<{ state: Json }>("session/create", { persist: false });
      return {
        name: harness.name,
        model: created.state.model,
        deny: values["permissions.deny"]?.value,
      };
    };
    try {
      const named = startClient();
      await named.initialize({ harness: { name: "reviewer" } });
      assert.deepEqual(await agentOf(named), { name: "reviewer", model: "reviewer-model", deny: ["WebFetch", "Bash"] });
      assert.equal(await named.shutdown(), 0);

      const inline = startClient();
      await inline.initialize({ harness: { spec: { model: { main: "inline-model" } } } });
      assert.deepEqual(await agentOf(inline), { name: "(inline)", model: "inline-model", deny: ["WebFetch"] });
      assert.equal(await inline.shutdown(), 0);

      const flagged = startClient(["--harness", specFile]);
      await flagged.initialize();
      assert.deepEqual(
        await agentOf(flagged),
        { name: "(inline)", model: "file-model", deny: ["WebFetch", "Bash"] },
        "--harness <file> is the default for initialize",
      );
      assert.equal(await flagged.shutdown(), 0);

      const overridden = startClient(["--harness", "reviewer"]);
      await overridden.initialize({ harness: { name: "default" } });
      assert.equal((await agentOf(overridden)).name, "default", "the initialize parameter wins over --harness");
      assert.equal(await overridden.shutdown(), 0);

      const ghost = startClient();
      const unknown = await rejects(
        ghost.initialize({ harness: { name: "ghost" } }),
        protocol.RpcErrorCode.AgentError,
        "harness",
      );
      assert.match(unknown.message, /no Agent named "ghost"/);
      await rejects(ghost.call("session/list"), protocol.RpcErrorCode.NotInitialized);
      await ghost.initialize({ harness: { name: "reviewer" } });
      assert.equal((await agentOf(ghost)).name, "reviewer", "initialize can be retried after a failed selection");
      assert.equal(await ghost.shutdown(), 0);

      const looped = startClient();
      const cycle = await rejects(
        looped.initialize({ harness: { name: "looped" } }),
        protocol.RpcErrorCode.AgentError,
        "harness",
      );
      assert.match(cycle.message, /extends cycle/);
      await rejects(
        looped.call("initialize", { protocolVersion: 1, harness: { name: "reviewer", spec: {} } }, { valid: false }),
        protocol.RpcErrorCode.InvalidParams,
      );
      looped.child.stdin.end();
      assert.equal(await looped.exited, 0);

      const missing = startClient(["--harness", path.join(root, "missing.json")]);
      assert.equal(await missing.exited, 1);
      assert.match(missing.stderr, /--harness: cannot read/);
    } finally {
      await writeFile(userSettings, saved);
    }
  });

  await check("harness/* manage Agents; two server processes writing at once keep each other's Agents", async () => {
    const userSettings = path.join(home, ".easy-agent", "settings.json");
    const localSettings = path.join(cwd, ".easy-agent", "settings.local.json");
    const saved = await readFile(userSettings, "utf8");
    const first = startClient();
    const second = startClient();
    try {
      await rejects(first.call("harness/list"), protocol.RpcErrorCode.NotInitialized);
      await first.initialize({ trust: "session" });
      await second.initialize();

      const created = await first.call<Json>("harness/write", {
        name: "reviewer",
        spec: { description: "Reviews code", permissions: { deny: ["Bash"] } },
      });
      assert.deepEqual(
        { created: created.created, affected: created.affected, reloaded: created.reloaded },
        { created: true, affected: ["reviewer"], reloaded: false },
      );
      const read = await second.call<Json>("harness/read", { name: "reviewer" });
      assert.deepEqual(read.spec, { description: "Reviews code", permissions: { deny: ["Bash"] } });

      await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          (i % 2 ? first : second).call("harness/write", { name: `agent-${i}`, spec: { extends: "reviewer" } }),
        ),
      );
      const listing = await first.call<{ harnesses: Json[]; projectDefault: Json | null }>("harness/list");
      assert.deepEqual(
        listing.harnesses.map((agent) => agent.name),
        ["default", "minimal", "agent-0", "agent-1", "agent-2", "agent-3", "reviewer"],
      );
      assert.deepEqual(JSON.parse(await readFile(userSettings, "utf8")).deny, ["WebFetch"], "other keys stay");

      const broken = await rejects(
        first.call("harness/write", { name: "reviewer", spec: { extends: "agent-0" } }),
        protocol.RpcErrorCode.AgentError,
        "harness",
      );
      assert.match(broken.message, /extends cycle/);
      await rejects(first.call("harness/delete", { name: "reviewer" }), protocol.RpcErrorCode.AgentError, "harness");
      await rejects(first.call("harness/read", { name: "ghost" }), protocol.RpcErrorCode.AgentError, "not_found");
      await rejects(first.call("harness/write", { name: "x" }, { valid: false }), protocol.RpcErrorCode.InvalidParams);

      const renamed = await first.call<Json>("harness/rename", { from: "agent-3", to: "agent-9" });
      assert.deepEqual(renamed.affected, ["agent-3", "agent-9"]);
      const deleted = await first.call<Json>("harness/delete", { name: "agent-9" });
      assert.equal(deleted.deleted, true);

      const exported = await first.call<Json>("harness/export", { name: "reviewer" });
      const preview = await second.call<Json>("harness/previewImport", { data: exported });
      assert.equal(preview.exists, true);
      assert.deepEqual((preview.permissions as Json).deny, ["Bash"]);
      const imported = await second.call<Json>("harness/import", {
        data: exported,
        fingerprint: preview.fingerprint,
        name: "reviewer-copy",
      });
      assert.equal(imported.created, true);

      await rejects(
        second.call("harness/setProjectDefault", { name: "reviewer" }),
        protocol.RpcErrorCode.AgentError,
        "untrusted",
      );
      const project = await first.call<Json>("harness/setProjectDefault", { name: "reviewer" });
      assert.deepEqual(project, { name: "reviewer", path: localSettings });
      const after = await first.call<{ projectDefault: Json }>("harness/list");
      assert.equal(after.projectDefault.name, "reviewer");
      assert.equal(after.projectDefault.applied, true);
      await first.call("harness/setProjectDefault", { name: null });
      assert.equal(Object.hasOwn(JSON.parse(await readFile(localSettings, "utf8")), "harness"), false);

      const prompt = await first.call<Json>("harness/writePrompt", { name: "reviewer.identity.md", text: "Review." });
      assert.deepEqual(prompt, {
        file: "prompts/reviewer.identity.md",
        path: path.join(home, ".easy-agent", "prompts", "reviewer.identity.md"),
      });
      await rejects(
        first.call("harness/writePrompt", { name: "../x.md", text: "x" }),
        protocol.RpcErrorCode.AgentError,
        "invalid_argument",
      );
      await first.call("harness/write", {
        name: "reviewer",
        spec: { tools: { exclude: ["Bash"] }, prompt: { identity: { file: prompt.file } } },
      });
      const inventory = await first.call<{ tools: Json[]; promptSections: Json[]; contextSources: Json[] }>(
        "runtime/inventory",
        { harness: { name: "reviewer" } },
      );
      assert.equal(inventory.tools.find((tool) => tool.name === "Bash")?.enabled, false);
      assert.equal(inventory.promptSections.find((section) => section.name === "identity")?.text, "Review.");
      assert.ok(inventory.contextSources.length > 0);
      const own = await first.call<{ tools: Json[] }>("runtime/inventory");
      assert.equal(own.tools.find((tool) => tool.name === "Bash")?.enabled, true);
      await rejects(
        first.call("runtime/inventory", { harness: { name: "ghost" } }),
        protocol.RpcErrorCode.AgentError,
        "harness",
      );
    } finally {
      assert.equal(await first.shutdown(), 0);
      assert.equal(await second.shutdown(), 0);
      await writeFile(userSettings, saved);
    }
  });

  await check("a server whose Agent is changed reloads it; the workspace default picks the Agent", async () => {
    const userSettings = path.join(home, ".easy-agent", "settings.json");
    const localSettings = path.join(cwd, ".easy-agent", "settings.local.json");
    const saved = await readFile(userSettings, "utf8");
    await writeFile(
      userSettings,
      JSON.stringify({ ...JSON.parse(saved), harnesses: { reviewer: { model: { main: "reviewer-model" } } } }),
    );
    await writeFile(localSettings, JSON.stringify({ harness: "reviewer" }));
    const client = startClient();
    try {
      await client.initialize({ trust: "session" });
      const harness = await client.call<Json>("runtime/harness");
      assert.equal(harness.name, "reviewer", "initialize without harness uses the workspace default");
      assert.deepEqual(harness.selectedBy, { source: "local", path: localSettings });
      const changed = await client.call<Json>("harness/write", {
        name: "reviewer",
        spec: { model: { main: "changed-model" } },
      });
      assert.equal(changed.reloaded, true);
      const other = await client.call<Json>("harness/write", { name: "other", spec: {} });
      assert.equal(other.reloaded, false);
      const created = await client.call<{ state: Json }>("session/create", { persist: false });
      assert.equal(created.state.model, "changed-model");
    } finally {
      assert.equal(await client.shutdown(), 0);
      await writeFile(userSettings, saved);
      await rm(localSettings, { force: true });
    }
  });

  await check(
    "sessions list their Agent; initialize can start with a session's Agent; resume compares them",
    async () => {
      const userSettings = path.join(home, ".easy-agent", "settings.json");
      const saved = await readFile(userSettings, "utf8");
      const withReviewer = (spec: Json) =>
        writeFile(
          userSettings,
          JSON.stringify({
            ...JSON.parse(saved),
            models: {
              ...JSON.parse(saved).models,
              "reviewer-model": fixtureProfile(fixture.baseURL, "reviewer-model"),
              "edited-model": fixtureProfile(fixture.baseURL, "edited-model"),
            },
            harnesses: { reviewer: spec },
          }),
        );
      await withReviewer({ model: { main: "reviewer-model" } });
      try {
        const writer = startClient();
        await writer.initialize({ harness: { name: "reviewer" } });
        const { sessionId } = await writer.call<{ sessionId: string }>("session/create");
        const listed = (await writer.call<{ sessions: Json[] }>("session/list")).sessions.find(
          (session) => session.sessionId === sessionId,
        );
        const recorded = (await writer.call<Json>("runtime/harness")).hash;
        assert.deepEqual(listed?.harness, { name: "reviewer", hash: recorded });
        assert.equal(await writer.shutdown(), 0);

        await withReviewer({ model: { main: "edited-model" } });
        const reader = startClient();
        await reader.initialize({ harness: { session: sessionId } });
        const harness = await reader.call<Json>("runtime/harness");
        assert.equal(harness.name, "reviewer");
        assert.deepEqual(harness.selectedBy, { source: "session", sessionId });
        const resumed = await reader.call<{ harness: Json }>("session/resume", { sessionId });
        assert.equal(resumed.harness.status, "changed");
        assert.deepEqual(resumed.harness.changed, ["model.main"]);
        assert.match(
          String(resumed.harness.message),
          /Agent "reviewer" has changed since this session last ran: model\.main/,
        );
        assert.equal(await reader.shutdown(), 0);

        const both = startClient();
        await rejects(
          both.call(
            "initialize",
            { protocolVersion: 1, harness: { name: "reviewer", session: sessionId } },
            { valid: false },
          ),
          protocol.RpcErrorCode.InvalidParams,
        );
        both.child.stdin.end();
        assert.equal(await both.exited, 0);
      } finally {
        await writeFile(userSettings, saved);
      }
    },
  );

  await check("the --rpc flag cannot be combined with --print", async () => {
    const bad = startClient(["--print", "hi"]);
    assert.equal(await bad.exited, 1);
    assert.match(bad.stderr, /cannot be combined/);
  });

  console.log("\n[6] example client");

  await check("examples/rpc-client.mjs runs a turn and approves with --yes", async () => {
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "rpc-example.txt", content: "from example\n" } },
      { kind: "text", text: "Example done." },
    ]);
    const example = spawn(
      process.execPath,
      [path.join(PROJECT_ROOT, "examples", "rpc-client.mjs"), "--yes", "Write a file."],
      {
        cwd,
        env: { ...childEnv, EAGENT_COMMAND: `${process.execPath} --import ${TSX_IMPORT} ${CLI_PATH}` },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    example.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    example.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const code = await new Promise<number | null>((resolve) => example.once("close", resolve));
    assert.equal(code, 0, stderr);
    assert.match(stdout, /Example done\./);
    assert.match(stdout, /\[stopped: completed\]/);
    assert.equal(await readFile(path.join(cwd, "rpc-example.txt"), "utf8"), "from example\n");
  });

  await check("the published schema is generated from the protocol definitions", async () => {
    const published = JSON.parse(await readFile(path.join(PROJECT_ROOT, "docs", "rpc-protocol.schema.json"), "utf8"));
    assert.deepEqual(published, JSON.parse(JSON.stringify(protocol.buildRpcJsonSchema())));
  });
} finally {
  for (const client of clients) if (client.child.exitCode === null) client.child.kill();
  await fixture.close();
  await rm(root, { recursive: true, force: true });
}

console.log(`\nRPC: ${passed} passed, 0 failed.`);
process.exit(0);
