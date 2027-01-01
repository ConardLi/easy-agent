/**
 * Session SDK contract tests.
 *
 * Drives `AgentRuntime` / `AgentSession` directly (no terminal UI) against a
 * scripted Anthropic fixture and checks:
 *   - turn and event semantics, and the interaction request lifecycle;
 *   - plan approval follow-ups and the `busy` guard;
 *   - security boundaries: deny rules, safe defaults without a frontend,
 *     and workspace trust;
 *   - isolation of two sessions sharing one process;
 *   - the runtime inventory, extension reload, `.mcp.json` approval, and the
 *     context breakdown matching `/context`;
 *   - `/resume` replacing the session handle.
 *
 * Run: node --import tsx src/scripts/test-sdk-session.ts
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-sdk-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(path.join(cwd, ".easy-agent"), { recursive: true }),
]);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);
// A user-level deny rule the SDK must never let a handler override.
// Sessions that ask for a title get one; the fixture turns titles off otherwise.
await writeFile(
  path.join(home, ".easy-agent", "settings.json"),
  JSON.stringify({ deny: ["WebFetch"], autoTitle: true }),
);
// Project config that only applies once the workspace is trusted.
await writeFile(path.join(cwd, ".easy-agent", "settings.json"), JSON.stringify({ allow: ["Write"] }));

const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);
const initialSettingsFile = path.join(home, ".easy-agent", "settings.json");
const initialSettings = JSON.parse(await readFile(initialSettingsFile, "utf8"));
initialSettings.models["other-model"] = {
  ...fixtureProfile(fixture.baseURL, "other-model"),
  capabilities: { contextWindow: 200_000, reasoning: true, effort: true },
};
await writeFile(initialSettingsFile, JSON.stringify(initialSettings));

const sdk = await import("../sdk/index.js");
const { runInScopeOf } = await import("../sdk/session.js");
const { getPlanFilePath, writePlan } = await import("../context/plans.js");
const { enqueuePendingNotification } = await import("../state/notificationStore.js");
const { getSessionPaths } = await import("../session/storage.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentSession = import("../sdk/index.js").AgentSession;
type SessionEvent = import("../sdk/index.js").SessionEvent;

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(label: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await sleep(5);
  }
}

/** Record every event of a session. */
function record(session: AgentSession): SessionEvent[] {
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

const types = (events: SessionEvent[], ...wanted: SessionEvent["type"][]) =>
  events.filter((event) => wanted.includes(event.type)).map((event) => event.type);

const opened = (events: SessionEvent[]) =>
  events.flatMap((event) => (event.type === "request_opened" ? [event.request] : []));

async function transcriptTypes(sessionId: string): Promise<string[]> {
  const { transcriptPath } = await getSessionPaths(cwd, sessionId);
  return (await readFile(transcriptPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const entry = JSON.parse(line) as { type: string; role?: string; phase?: string };
      return entry.type === "message"
        ? `message:${entry.role}`
        : entry.phase
          ? `${entry.type}:${entry.phase}`
          : entry.type;
    });
}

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

let runtime: AgentRuntime = await sdk.createAgentRuntime({ cwd, services: false, logger: { warn() {}, error() {} } });

try {
  console.log("\n[1] runtime");

  await check("a second runtime runs alongside the first in the same process", async () => {
    const second = await sdk.createAgentRuntime({ cwd, services: false, logger: { warn() {}, error() {} } });
    try {
      assert.notEqual(second, runtime);
      assert.ok(second.getCapabilities().builtinCommands.includes("help"));
      assert.ok(runtime.getCapabilities().builtinCommands.includes("help"), "the first runtime keeps working");
    } finally {
      await second.dispose();
    }
    assert.ok(runtime.getCapabilities().agents.length > 0, "disposing the second leaves the first running");
  });

  await check("capabilities list built-in commands and agents", async () => {
    const capabilities = runtime.getCapabilities();
    assert.ok(capabilities.builtinCommands.includes("help"));
    assert.deepEqual(capabilities.builtinCommands, [...capabilities.builtinCommands].sort());
    assert.ok(capabilities.agents.length > 0);
  });

  console.log("\n[2] turns and events");

  await check("renamed tools send display metadata through execution and confirmation", async () => {
    const { registerMcpTools, clearMcpTools } = await import("../tools/index.js");
    const { fileWriteTool } = await import("../tools/fileWriteTool.js");
    const render = { kind: "diff", summaryKey: "file_path" } as const;
    const session = await runtime.createSession({
      model: FIXTURE_MODEL,
      persist: false,
      handlers: {
        permission: (request) => {
          assert.equal(request.toolName, "Save_file");
          assert.deepEqual(request.render, render);
          return { decision: "allow_once" };
        },
      },
    });
    try {
      // Registered through the internal MCP list; `test:sdk-tools` covers tools from defineTool().
      runInScopeOf(session, () => registerMcpTools([{ ...fileWriteTool, name: "Save_file", render }]));
      const events = record(session);
      fixture.script([
        { kind: "tool", name: "Save_file", input: { file_path: "metadata.txt", content: "metadata" } },
        { kind: "text", text: "Saved." },
      ]);
      await session.send("Save a file.");
      const completed = events.find((event) => event.type === "tool_completed");
      assert.ok(completed?.type === "tool_completed");
      assert.deepEqual(completed.render, render);
      assert.equal(completed.result.isError, undefined);
      assert.equal(await readFile(path.join(cwd, "metadata.txt"), "utf8"), "metadata");
    } finally {
      runInScopeOf(session, clearMcpTools);
      await session.close();
    }
  });

  await check("a text turn streams, records, and reports its result", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    assert.equal(events[0]?.type, "state_snapshot", "subscribers start with a snapshot");
    fixture.script([{ kind: "text", text: "Hello there." }]);
    const result = await session.send("Say hello.");
    assert.equal(result.handled, true);
    assert.equal(result.reason, "completed");
    assert.equal(result.toolTurns, 1);
    assert.deepEqual(result.followUps, []);
    assert.deepEqual(types(events, "turn_started", "text_delta", "assistant_message", "turn_completed"), [
      "turn_started",
      "text_delta",
      "assistant_message",
      "turn_completed",
    ]);
    const seqs = events.slice(1).map((event) => event.seq);
    assert.deepEqual(
      seqs,
      seqs.map((_, i) => seqs[0]! + i),
      "sequence numbers are consecutive",
    );
    assert.ok(events.every((event) => event.sessionId === session.id));
    const state = session.getState();
    assert.equal(state.busy, false);
    assert.equal(state.messages.length, 2);
    assert.equal(state.usage.total.output_tokens, 5);
    assert.ok(state.usage.context && state.usage.context.window > 0);
    assert.deepEqual(await transcriptTypes(session.id), [
      "session_meta",
      "file_history_snapshot",
      "message:user",
      "message:assistant",
      "usage",
    ]);
    assert.doesNotThrow(() => JSON.stringify(events), "events are JSON-serializable");
    await session.close();
  });

  await check("a tool call streams its input before the call is committed", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, interactions: [], persist: false });
    const events = record(session);
    const input = { pattern: "**/*.md", path: "." };
    fixture.script([
      { kind: "tool", name: "Glob", input, inputChunk: 7 },
      { kind: "text", text: "Listed." },
    ]);
    await session.send("List the docs.");
    const started = events.find((event) => event.type === "tool_started");
    assert.ok(started?.type === "tool_started");
    assert.deepEqual(started.render, { kind: "search", summaryKey: "pattern" });
    assert.deepEqual(session.getState().toolDisplay?.Glob, started.render);
    const deltas = events.flatMap((event) => (event.type === "tool_input_delta" ? [event] : []));
    assert.ok(deltas.length > 1, "the input arrives in fragments");
    assert.ok(deltas.every((delta) => delta.toolUseId === started.toolUseId));
    assert.deepEqual(JSON.parse(deltas.map((delta) => delta.partialJson).join("")), input);
    assert.deepEqual(
      [...new Set(types(events, "tool_started", "tool_input_delta", "assistant_message", "tool_completed"))],
      ["tool_started", "tool_input_delta", "assistant_message", "tool_completed"],
    );
    const first = events.indexOf(deltas[0]!);
    const last = events.indexOf(deltas.at(-1)!);
    assert.ok(events.indexOf(started) < first);
    assert.ok(events.findIndex((event) => event.type === "assistant_message") > last);
    const completed = events.find((event) => event.type === "tool_completed");
    assert.ok(completed?.type === "tool_completed");
    assert.deepEqual(completed.input, input);
    await session.close();
  });

  await check("empty input with nothing queued does nothing", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const before = fixture.requests.length;
    assert.deepEqual(await session.send("   "), { turnId: null, handled: false, followUps: [] });
    assert.equal(fixture.requests.length, before);
    await session.close();
  });

  await check("a permission request opens, is answered, and resolves", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "sdk-allowed.txt", content: "ok\n" } },
      { kind: "text", text: "Done." },
    ]);
    const done = session.send("Write a file.");
    await until("permission request", () => opened(events).length === 1);
    const [request] = opened(events);
    assert.equal(request?.kind, "permission");
    assert.deepEqual(session.getState().pendingRequests, [request]);
    assert.equal(session.respond(request!.id, { decision: "allow_once" }), "resolved");
    assert.equal(session.respond(request!.id, { decision: "allow_once" }), "stale");
    await done;
    assert.equal(await readFile(path.join(cwd, "sdk-allowed.txt"), "utf8"), "ok\n");
    const resolved = events.find((event) => event.type === "request_resolved");
    assert.ok(resolved?.type === "request_resolved" && resolved.resolution === "response");
    assert.deepEqual(session.getState().pendingRequests, []);
    await session.close();
  });

  await check("a response of the wrong kind is rejected", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "sdk-wrong.txt", content: "x" } },
      { kind: "text", text: "Done." },
    ]);
    const done = session.send("Write a file.");
    await until("permission request", () => opened(events).length === 1);
    const request = opened(events)[0]!;
    assert.throws(() => session.respond(request.id, { answers: {} }), TypeError);
    session.respond(request.id, { decision: "deny" });
    await done;
    await session.close();
  });

  await check("interrupting an open permission request denies it and ends the turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([{ kind: "tool", name: "Write", input: { file_path: "sdk-interrupted.txt", content: "x" } }]);
    const before = fixture.requests.length;
    const done = session.send("Write a file.");
    await until("permission request", () => opened(events).length === 1);
    assert.equal(session.interrupt(), "permission_denied");
    const result = await done;
    assert.equal(result.reason, "aborted");
    assert.equal(fixture.requests.length, before + 1, "the model is not called again");
    const messages = session.getState().messages;
    assert.match(JSON.stringify(messages.at(-1)), /Permission denied for Write/, "the tool call still gets a result");
    assert.equal(fixture.remaining(), 0);
    assert.equal(session.interrupt(), "idle");
    await session.close();
  });

  await check("interrupting an open question cancels it and ends the turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([
      {
        kind: "tool",
        name: "AskUserQuestion",
        input: { questions: [{ question: "Size?", header: "Size", options: [{ label: "S" }, { label: "L" }] }] },
      },
    ]);
    const done = session.send("Ask me.");
    await until("question", () => opened(events).length === 1);
    assert.equal(session.interrupt(), "question_cancelled");
    assert.equal((await done).reason, "aborted");
    const resolutions = events.flatMap((event) => (event.type === "request_resolved" ? [event.resolution] : []));
    assert.deepEqual(resolutions, ["interrupt"]);
    await session.close();
  });

  await check("interrupting while the model responds aborts the turn without an error", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([{ kind: "text", text: "Too late.", delayMs: 3_000 }]);
    const requests = fixture.requests.length;
    const done = session.send("Take your time.");
    await until("model request", () => fixture.requests.length > requests);
    assert.equal(session.interrupt(), "turn_aborted");
    assert.equal((await done).reason, "aborted");
    assert.ok(!events.some((event) => event.type === "error"), "an interrupt is not reported as a model error");
    await session.close();
  });

  await check("an interrupt right after send stops the turn before the model is called", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    fixture.script([{ kind: "text", text: "Should not be requested." }]);
    const requests = fixture.requests.length;
    const done = session.send("Never mind.");
    assert.equal(session.interrupt(), "turn_aborted");
    assert.equal((await done).reason, "aborted");
    assert.equal(fixture.requests.length, requests, "no model request");
    fixture.script([{ kind: "text", text: "Next turn runs." }]);
    assert.equal((await session.send("Go on.")).reason, "completed", "the interrupt does not leak into the next turn");
    await session.close();
  });

  await check("a second send while a turn runs is rejected as busy, waitForIdle queues it", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "sdk-busy.txt", content: "x" } },
      { kind: "text", text: "First." },
      { kind: "text", text: "Second." },
    ]);
    const first = session.send("First.");
    await until("permission request", () => opened(events).length === 1);
    assert.equal(session.getState().busy, true);
    await assert.rejects(session.send("Second."), (error: unknown) => sdk.isAgentSdkError(error, "busy"));
    const queued = session.waitForIdle().then(() => session.send("Second."));
    session.respond(opened(events)[0]!.id, { decision: "deny" });
    await first;
    assert.equal((await queued).reason, "completed");
    await session.close();
  });

  const lastUserText = (request: { messages: unknown[] }) => JSON.stringify(request.messages.at(-1));

  await check("inserted input joins the turn after the tool results, before the next request", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([
      { kind: "tool", name: "Glob", input: { pattern: "**/*.md", path: "." }, delayMs: 300 },
      { kind: "text", text: "Adjusted." },
    ]);
    const requests = fixture.requests.length;
    const done = session.send("List the docs.");
    await until("model request", () => fixture.requests.length > requests);
    const inserted = await session.insert("Skip the vendor folder.");
    assert.equal(inserted.outcome, "inserted");
    const started = events.find((event) => event.type === "turn_started");
    assert.equal(
      inserted.turnId,
      started?.type === "turn_started" ? started.turnId : undefined,
      "it joined the running turn",
    );
    assert.equal((await done).reason, "completed");
    assert.equal(fixture.requests.length, requests + 2);
    assert.ok(!JSON.stringify(fixture.requests[requests]!.messages).includes("Skip the vendor folder."));
    const sent = JSON.stringify(fixture.requests[requests + 1]!.messages);
    assert.ok(sent.indexOf("tool_result") < sent.indexOf("Skip the vendor folder."), "after the tool results");
    assert.equal(types(events, "turn_started").length, 1, "no turn of its own");
    const kept = session.getState().messages.filter((message) => message.role === "user");
    assert.match(JSON.stringify(kept.at(-1)), /Skip the vendor folder\./, "the conversation keeps it");
    const { transcriptPath } = await getSessionPaths(cwd, session.id);
    assert.match(await readFile(transcriptPath, "utf8"), /Skip the vendor folder\./, "the transcript records it");
    await session.close();
  });

  await check("input inserted as the model finishes gets one more request in the same turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
    const events = record(session);
    fixture.script([
      { kind: "text", text: "Done.", delayMs: 300 },
      { kind: "text", text: "Also handled the follow-up." },
    ]);
    const requests = fixture.requests.length;
    const done = session.send("Do it.");
    await until("model request", () => fixture.requests.length > requests);
    assert.equal((await session.insert("And the follow-up.")).outcome, "inserted");
    assert.equal((await done).reason, "completed");
    assert.equal(fixture.requests.length, requests + 2);
    assert.match(lastUserText(fixture.requests.at(-1)!), /And the follow-up\./);
    assert.equal(types(events, "turn_started").length, 1);
    await session.close();
  });

  await check("input inserted while no request will follow runs as the next turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
    const events = record(session);
    fixture.script([{ kind: "text", text: "Ran on its own." }]);
    const command = session.send("/help");
    const first = session.insert("Then summarize.");
    const second = session.insert("Briefly.");
    await command;
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.outcome, "queued");
    assert.equal(a.result?.reason, "completed");
    assert.equal(b.outcome, "inserted", "the next one joins the turn the first started");
    assert.equal(b.turnId, a.turnId);
    const sent = JSON.stringify(fixture.requests.at(-1)!.messages);
    assert.ok(sent.indexOf("Then summarize.") < sent.indexOf("Briefly."));
    assert.deepEqual(
      events.flatMap((event) => (event.type === "turn_started" ? [event.input] : [])),
      ["/help", "Then summarize."],
    );
    // Nothing running: it is sent right away.
    fixture.script([{ kind: "text", text: "Sent now." }]);
    const idle = await session.insert("One more thing.");
    assert.equal(idle.outcome, "queued");
    assert.equal(idle.result?.reason, "completed");
    await assert.rejects(session.insert("  "), (error: unknown) => sdk.isAgentSdkError(error, "invalid_argument"));
    await session.close();
  });

  await check("input inserted right before an interrupt is not lost: it runs next", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
    fixture.script([
      { kind: "text", text: "Too late.", delayMs: 3_000 },
      { kind: "text", text: "Got it." },
    ]);
    const requests = fixture.requests.length;
    const done = session.send("Take your time.");
    await until("model request", () => fixture.requests.length > requests);
    const inserting = session.insert("Do this instead.");
    assert.equal(session.interrupt(), "turn_aborted");
    assert.equal((await done).reason, "aborted");
    const result = await inserting;
    assert.equal(result.outcome, "queued");
    assert.equal(result.result?.reason, "completed");
    assert.match(lastUserText(fixture.requests.at(-1)!), /Do this instead\./);
    assert.equal(session.getState().busy, false);
    await session.close();
  });

  await check("UserPromptSubmit hooks see inserted input and can block it", async () => {
    const saved = await readFile(initialSettingsFile, "utf8");
    const hook =
      "node -e \"let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const p=JSON.parse(d).prompt;" +
      "if(p.includes('DEFERRED')){const fs=require('fs');fs.writeFileSync('insertion-hook-started','1');" +
      "const deadline=Date.now()+5000;const wait=setInterval(()=>{if(fs.existsSync('insertion-hook-release')||Date.now()>deadline)clearInterval(wait)},5)}" +
      "if(p.includes('BLOCK')){console.error('not this');process.exit(2)}console.log('hook saw: '+p)})\"";
    await writeFile(
      initialSettingsFile,
      JSON.stringify({
        ...JSON.parse(saved),
        hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: hook }] }] },
      }),
    );
    // This file turns hooks off for its other checks; this runtime takes its environment with them on.
    const disabled = process.env.EASY_AGENT_DISABLE_HOOKS;
    delete process.env.EASY_AGENT_DISABLE_HOOKS;
    const hooked = await sdk.createAgentRuntime({ cwd, services: false, logger: { warn() {}, error() {} } });
    let session: AgentSession | undefined;
    try {
      session = await hooked.createSession({ model: FIXTURE_MODEL, persist: false });
      const events = record(session);
      fixture.script([
        { kind: "tool", name: "Glob", input: { pattern: "**/*.md", path: "." }, delayMs: 300 },
        { kind: "text", text: "Fine." },
      ]);
      const requests = fixture.requests.length;
      const done = session.send("Start.");
      await until("model request", () => fixture.requests.length > requests);
      const blocked = session.insert("BLOCK this one.");
      const allowed = session.insert("Keep going.");
      assert.deepEqual((await blocked).outcome, "blocked");
      assert.equal((await blocked).reason, "not this");
      assert.equal((await allowed).outcome, "inserted");
      await done;
      const sent = JSON.stringify(fixture.requests.at(-1)!.messages);
      assert.match(sent, /hook saw: Keep going\./, "the hook's context comes with the inserted input");
      assert.ok(!sent.includes("BLOCK this one."));
      assert.ok(
        events.some(
          (event) => event.type === "command_output" && event.kind === "error" && event.message.includes("not this"),
        ),
      );

      // Once the hook has taken the insertion, cancellation must still prevent
      // its text entering history or being sent by an unrelated later turn.
      fixture.script([
        { kind: "tool", name: "Glob", input: { pattern: "**/*.md", path: "." }, delayMs: 200 },
        { kind: "text", text: "Next." },
      ]);
      const before = fixture.requests.length;
      const running = session.send("Read again.");
      await until("model request", () => fixture.requests.length > before);
      const deferred = session.insert("DEFERRED insertion");
      await until("insertion hook", () => existsSync(path.join(cwd, "insertion-hook-started")));
      session.cancel();
      await writeFile(path.join(cwd, "insertion-hook-release"), "1");
      assert.equal((await deferred).outcome, "blocked");
      assert.equal((await running).reason, "aborted");
      assert.equal(fixture.requests.length, before + 1);
      assert.doesNotMatch(JSON.stringify(session.getState().messages), /DEFERRED/);
      await session.send("Ordinary next input.");
      assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)!.messages), /DEFERRED/);
    } finally {
      // A failed check must not leave the turn running into a disposed runtime.
      if (session) {
        session.interrupt();
        await session.waitForIdle();
        await session.close();
      }
      await hooked.dispose();
      process.env.EASY_AGENT_DISABLE_HOOKS = disabled;
      await writeFile(initialSettingsFile, saved);
    }
  });

  await check("model, thinking, effort, and mode switch right away, also during a turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([{ kind: "text", text: "Slow.", delayMs: 300 }]);
    const running = session.send("Go.");
    await until("turn running", () => session.getState().busy);
    session.setModel("other-model");
    session.setThinking("off");
    session.setEffort("high");
    session.setPermissionMode("plan");
    let state = session.getState();
    assert.equal(state.busy, true, "the switches did not wait for the turn");
    await running;
    state = session.getState();
    assert.equal(state.model, "other-model");
    assert.equal(state.modelSource, "session");
    assert.deepEqual(state.thinking, { type: "disabled" });
    assert.equal(state.effort, "high");
    assert.equal(state.permissionMode, "plan");
    assert.deepEqual(types(events, "model_changed", "thinking_changed", "mode_changed"), [
      "model_changed",
      "thinking_changed",
      "thinking_changed",
      "mode_changed",
    ]);

    session.setModel("default");
    session.setPermissionMode("default");
    assert.equal(session.getState().modelSource, "default");
    await session.runCommand("effort", ["low"]);
    const last = events.filter((event) => event.type === "thinking_changed").at(-1);
    assert.equal(last?.type === "thinking_changed" && last.effort, "low", "/effort reports the change too");
    assert.throws(
      () => session.setThinking(0),
      (error: unknown) => sdk.isAgentSdkError(error, "invalid_argument"),
    );
    assert.throws(
      () => session.setModel(" "),
      (error: unknown) => sdk.isAgentSdkError(error, "invalid_argument"),
    );
    await session.close();
  });

  console.log("\n[3] plan approval");

  await check("malformed plan handlers cannot exit plan mode or start an implementation turn", async () => {
    for (const value of [
      { decision: "deny", clearContext: true },
      { decision: "approve", clearContext: "false" },
      { decision: "approve", acceptEdits: "false" },
      { decision: "reject", feedback: true },
      undefined,
    ]) {
      let calls = 0;
      const session = await runtime.createSession({
        model: FIXTURE_MODEL,
        permissionMode: "plan",
        handlers: {
          plan_approval: () => {
            calls++;
            return value as never;
          },
        },
      });
      const events = record(session);
      await runInScopeOf(session, () => writePlan("1. Wait for approval.\n"));
      fixture.script([
        { kind: "tool", name: "ExitPlanMode", input: { summary: "Awaiting review" } },
        { kind: "text", text: "Still planning." },
      ]);
      const result = await session.send("Plan it.");
      assert.equal(calls, 1);
      assert.equal(result.followUps.length, 0);
      assert.equal(session.getState().permissionMode, "plan");
      const completed = events.find((event) => event.type === "tool_completed");
      assert.ok(completed?.type === "tool_completed" && completed.result.isError === true);
      await session.close();
    }
  });

  await check("approving with a context clear runs the implementation turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, permissionMode: "plan" });
    const events = record(session);
    await runInScopeOf(session, () => writePlan("1. Ship it.\n"));
    fixture.script([
      { kind: "tool", name: "ExitPlanMode", input: { summary: "Ship it" } },
      { kind: "text", text: "Implementing." },
    ]);
    const done = session.send("Plan it.");
    await until("plan approval", () => opened(events).length === 1);
    const request = opened(events)[0]!;
    assert.equal(request.kind, "plan_approval");
    assert.ok(request.kind === "plan_approval" && request.planContent === "1. Ship it.\n");
    assert.throws(
      () => session.respond(request.id, { decision: "approve", clearContext: "false" } as never),
      /does not answer/,
    );
    session.respond(request.id, { decision: "approve", clearContext: true });
    const result = await done;
    assert.equal(result.reason, "aborted", "the planning turn stops after ExitPlanMode");
    assert.equal(result.followUps.length, 1);
    assert.equal(result.followUps[0]?.reason, "completed");
    const sources = events.flatMap((event) => (event.type === "turn_started" ? [event.source] : []));
    assert.deepEqual(sources, ["user", "plan_followup"]);
    const completed = events.find((event) => event.type === "turn_completed");
    assert.ok(completed?.type === "turn_completed" && completed.continuation === "plan_followup");
    const last = fixture.requests.at(-1)!.messages as Array<{ content: unknown }>;
    assert.equal(last.length, 1);
    assert.match(JSON.stringify(last[0]!.content), /Implement the following plan/);
    assert.equal(session.getState().permissionMode, "default");
    await session.close();
  });

  await check("leaving plan mode by hand goes to the mode asked for; approval goes back", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, permissionMode: "auto" });
    session.setPermissionMode("plan");
    session.setPermissionMode("default");
    assert.equal(session.getState().permissionMode, "default", "a switch out of plan mode is not overridden");
    session.setPermissionMode("auto");
    session.setPermissionMode("plan");
    const events = record(session);
    await runInScopeOf(session, () => writePlan("1. Ship it.\n"));
    fixture.script([
      { kind: "tool", name: "ExitPlanMode", input: { summary: "Ship it" } },
      { kind: "text", text: "Implementing." },
    ]);
    const done = session.send("Plan it.");
    await until("plan approval", () => opened(events).length === 1);
    session.respond(opened(events)[0]!.id, { decision: "approve" });
    await done;
    assert.equal(session.getState().permissionMode, "auto", "approval returns to the mode before plan mode");
    await session.close();
  });

  await check("rejecting with feedback runs a revision turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, permissionMode: "plan" });
    const events = record(session);
    fixture.script([
      { kind: "tool", name: "ExitPlanMode", input: { summary: "Ship it" } },
      { kind: "text", text: "Noted." },
      { kind: "text", text: "Revised." },
    ]);
    const done = session.send("Plan it.");
    await until("plan approval", () => opened(events).length === 1);
    session.respond(opened(events)[0]!.id, { decision: "reject", feedback: "Add tests." });
    const result = await done;
    assert.equal(result.followUps[0]?.reason, "completed");
    assert.match(JSON.stringify(fixture.requests.at(-1)!.messages), /User rejected the plan\. Feedback: Add tests\./);
    await session.close();
  });

  console.log("\n[4] security boundaries");

  await check("a deny rule holds even when a handler would allow everything", async () => {
    let handlerCalls = 0;
    const session = await runtime.createSession({
      model: FIXTURE_MODEL,
      handlers: {
        permission: () => {
          handlerCalls += 1;
          return { decision: "allow_once" };
        },
      },
    });
    const events = record(session);
    fixture.script([
      { kind: "tool", name: "WebFetch", input: { url: "https://example.com", prompt: "summarize" } },
      { kind: "text", text: "Blocked." },
    ]);
    await session.send("Fetch it.");
    assert.equal(handlerCalls, 0);
    assert.equal(opened(events).length, 0);
    const completed = events.find((event) => event.type === "tool_completed");
    assert.ok(completed?.type === "tool_completed" && completed.result.isError === true);
    await session.close();
  });

  await check("without a frontend or handler, asks are denied and questions cancelled", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, interactions: [], persist: false });
    const events = record(session);
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "sdk-denied.txt", content: "x" } },
      {
        kind: "tool",
        name: "AskUserQuestion",
        input: { questions: [{ question: "Size?", header: "Size", options: [{ label: "S" }, { label: "L" }] }] },
      },
      { kind: "text", text: "Done." },
    ]);
    await session.send("Do two things.");
    assert.equal(opened(events).length, 0, "nothing is published to a frontend that cannot answer");
    const results = events.flatMap((event) => (event.type === "tool_completed" ? [event] : []));
    assert.equal(results[0]?.result.isError, true);
    assert.match(String(results[1]?.result.content), /declined to answer/);
    await assert.rejects(readFile(path.join(cwd, "sdk-denied.txt")));
    await session.close();
  });

  await check("project allow rules are ignored until the workspace is trusted", async () => {
    const untrusted = await runtime.createSession({ model: FIXTURE_MODEL, interactions: [] });
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "sdk-trust.txt", content: "x" } },
      { kind: "text", text: "Denied." },
    ]);
    await untrusted.send("Write it.");
    await assert.rejects(readFile(path.join(cwd, "sdk-trust.txt")), "an untrusted project cannot allow Write");
    await untrusted.close();

    await runtime.dispose();
    runtime = await sdk.createAgentRuntime({
      cwd,
      trust: "session",
      services: false,
      logger: { warn() {}, error() {} },
    });
    assert.equal(runtime.report.projectTrusted, true);
    const trusted = await runtime.createSession({ model: FIXTURE_MODEL, interactions: [] });
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "sdk-trust.txt", content: "x" } },
      { kind: "text", text: "Written." },
    ]);
    await trusted.send("Write it.");
    assert.equal(await readFile(path.join(cwd, "sdk-trust.txt"), "utf8"), "x");
    await trusted.close();
  });

  console.log("\n[5] sessions sharing a process");

  await check("session state is isolated", async () => {
    const a = await runtime.createSession({ model: FIXTURE_MODEL });
    const b = await runtime.createSession({ model: FIXTURE_MODEL });
    await a.runCommand("think", ["off"]);
    await a.runCommand("effort", ["low"]);
    await a.runCommand("tasks", ["todo"]);
    assert.equal(a.getState().thinking.type, "disabled");
    assert.equal(a.getState().effort, "low");
    assert.equal(a.getState().taskMode, "todo");
    assert.notEqual(b.getState().thinking.type, "disabled");
    assert.equal(b.getState().effort, null);
    assert.equal(b.getState().taskMode, "task");
    assert.notEqual(
      runInScopeOf(a, () => getPlanFilePath()),
      runInScopeOf(b, () => getPlanFilePath()),
      "each session has its own plan file",
    );
    await Promise.all([a.close(), b.close()]);
  });

  await check("concurrent turns in two sessions keep separate transcripts", async () => {
    const a = await runtime.createSession({ model: FIXTURE_MODEL });
    const b = await runtime.createSession({ model: FIXTURE_MODEL });
    fixture.script([
      { kind: "text", text: "One." },
      { kind: "text", text: "Two." },
    ]);
    await Promise.all([a.send("From A."), b.send("From B.")]);
    const first = (s: AgentSession) => JSON.stringify(s.getState().messages[0]);
    assert.match(first(a), /From A\./);
    assert.match(first(b), /From B\./);
    assert.deepEqual(await transcriptTypes(a.id), await transcriptTypes(b.id));
    await Promise.all([a.close(), b.close()]);
  });

  await check("a background result wakes only the session that launched it", async () => {
    const a = await runtime.createSession({ model: FIXTURE_MODEL });
    const b = await runtime.createSession({ model: FIXTURE_MODEL });
    const eventsA = record(a);
    const eventsB = record(b);
    fixture.script([{ kind: "text", text: "Saw the result." }]);
    runInScopeOf(a, () => enqueuePendingNotification({ mode: "task-notification", text: "<task-notification/>" }));
    await until("wake-up turn", () => types(eventsA, "turn_completed").length === 1);
    const started = eventsA.find((event) => event.type === "turn_started");
    assert.ok(started?.type === "turn_started" && started.source === "background");
    await sleep(50);
    assert.equal(types(eventsB, "turn_started").length, 0);
    await Promise.all([a.close(), b.close()]);
  });

  console.log("\n[6] transcript and resume");

  await check("resume restores the conversation the model saw, hidden messages included", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, permissionMode: "plan" });
    fixture.script([{ kind: "text", text: "Here is a plan." }]);
    await session.send("Plan something.");
    const seen = session.getState().messages;
    assert.match(JSON.stringify(seen[0]), /plan_mode_attachment/, "plan mode adds a hidden reminder");
    const id = session.id;
    await session.close();
    const resumed = await runtime.resumeSession(id);
    assert.deepEqual(resumed.getState().messages, seen);
    await resumed.close();
  });

  await check("a background wake-up turn is restored with the notification that started it", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([{ kind: "text", text: "Noted." }]);
    runInScopeOf(session, () =>
      enqueuePendingNotification({ mode: "task-notification", text: "<task-notification/>" }),
    );
    await until("wake-up turn", () => types(events, "turn_completed").length === 1);
    const id = session.id;
    await session.close();
    const resumed = await runtime.resumeSession(id);
    const messages = resumed.getState().messages;
    assert.equal(messages.length, 2);
    assert.match(JSON.stringify(messages[0]), /\[task-notification\]/);
    await resumed.close();
  });

  await check("/clear is recorded, so resume starts after it", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    fixture.script([
      { kind: "text", text: "Before." },
      { kind: "text", text: "After." },
    ]);
    await session.send("First topic.");
    await session.runCommand("clear");
    await session.send("Second topic.");
    const id = session.id;
    await session.close();
    const resumed = await runtime.resumeSession(id);
    const messages = resumed.getState().messages;
    assert.equal(messages.length, 2);
    assert.match(JSON.stringify(messages[0]), /Second topic\./);
    await resumed.close();
  });

  await check("a plan implemented in a fresh context resumes from the implementation turn", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, permissionMode: "plan" });
    const events = record(session);
    await runInScopeOf(session, () => writePlan("1. Ship it.\n"));
    fixture.script([
      { kind: "tool", name: "ExitPlanMode", input: { summary: "Ship it" } },
      { kind: "text", text: "Implementing." },
    ]);
    const done = session.send("Plan it.");
    await until("plan approval", () => opened(events).length === 1);
    session.respond(opened(events)[0]!.id, { decision: "approve", clearContext: true });
    await done;
    const id = session.id;
    await session.close();
    const resumed = await runtime.resumeSession(id);
    const messages = resumed.getState().messages;
    assert.equal(messages.length, 2);
    assert.match(JSON.stringify(messages[0]), /Implement the following plan/);
    await resumed.close();
  });

  await check("a session that does not persist leaves no transcript", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
    fixture.script([{ kind: "text", text: "Ephemeral." }]);
    await session.send("Hello.");
    const { transcriptPath, latestPath } = await getSessionPaths(cwd, session.id);
    await assert.rejects(readFile(transcriptPath));
    assert.notEqual((await readFile(latestPath, "utf8").catch(() => "")).trim(), session.id);
    assert.notEqual((await readFile(latestPath, "utf8").catch(() => "")).trim(), "default");
    await session.close();
  });

  await check("a permission request names the tool call it guards", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    fixture.script([
      // The trusted project allows Write, so use a tool it still asks about.
      { kind: "tool", name: "Edit", input: { file_path: "sdk-allowed.txt", old_string: "ok", new_string: "x" } },
      { kind: "text", text: "Denied." },
    ]);
    const done = session.send("Write it.");
    await until("permission request", () => opened(events).length === 1);
    const request = opened(events)[0]!;
    const started = events.find((event) => event.type === "tool_started");
    assert.ok(request.kind === "permission" && started?.type === "tool_started");
    assert.equal(request.toolUseId, started.toolUseId);
    session.respond(request.id, { decision: "deny" });
    await done;
    await session.close();
  });

  await check("saved sessions can be renamed, forked, and deleted", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, permissionMode: "plan" });
    fixture.script([{ kind: "text", text: "Planned." }]);
    await session.send("Plan the work.");
    const id = session.id;
    await assert.rejects(runtime.deleteSession(id), (error: unknown) => sdk.isAgentSdkError(error, "already_open"));
    await session.close();

    const summary = (await runtime.listSessions()).find((entry) => entry.sessionId === id)!;
    assert.equal(summary.firstPrompt, "Plan the work.", "hidden plan-mode context is not the label");
    assert.equal((await runtime.renameSession(id, "  Work plan  ")).title, "Work plan");
    assert.equal((await runtime.listSessions()).find((entry) => entry.sessionId === id)?.title, "Work plan");
    assert.equal((await runtime.renameSession(id, "")).title, undefined);

    const fork = await runtime.forkSession(id, { title: "Alternative" });
    assert.notEqual(fork.sessionId, id);
    assert.equal(fork.title, "Alternative");
    assert.deepEqual((await runtime.readSession(fork.sessionId)).messages, (await runtime.readSession(id)).messages);
    const forked = await runtime.resumeSession(fork.sessionId, { model: FIXTURE_MODEL });
    fixture.script([{ kind: "text", text: "Diverged." }]);
    await forked.send("Go another way.");
    await forked.close();
    assert.equal((await runtime.readSession(id)).messages.length, 3, "the original is unchanged");

    const { latestPath } = await getSessionPaths(cwd, fork.sessionId);
    assert.equal((await readFile(latestPath, "utf8")).trim(), fork.sessionId);
    await mkdir(path.join(home, ".easy-agent", "file-history", fork.sessionId), { recursive: true });
    await runtime.deleteSession(fork.sessionId);
    await assert.rejects(runtime.readSession(fork.sessionId), (error: unknown) =>
      sdk.isAgentSdkError(error, "not_found"),
    );
    await assert.rejects(readFile(path.join(home, ".easy-agent", "file-history", fork.sessionId)));
    assert.notEqual(
      (await readFile(latestPath, "utf8")).trim(),
      fork.sessionId,
      "latest moves off the deleted session",
    );
    await assert.rejects(runtime.deleteSession(fork.sessionId), (error: unknown) =>
      sdk.isAgentSdkError(error, "not_found"),
    );
  });

  /** Session-list events of the runtime, until `stop()`. */
  const sessionEvents = () => {
    const seen: import("../sdk/index.js").SessionListEvent[] = [];
    const stop = runtime.subscribeSessions((event) => seen.push(event));
    return { seen, stop };
  };
  const summaryOf = async (id: string) =>
    (await runtime.listSessions({ includeArchived: true })).find((entry) => entry.sessionId === id);
  const titleRequests = async (session: AgentSession) =>
    (await session.getTrace({ kinds: ["request"], purposes: ["title"] })).entries.flatMap((entry) =>
      entry.kind === "request" ? [entry.request] : [],
    );

  await check(
    "a session asked to title itself gets a title from the background model after its first turn",
    async () => {
      const events = sessionEvents();
      const session = await runtime.createSession({ model: FIXTURE_MODEL, autoTitle: true });
      fixture.script([
        { kind: "text", text: "The login page now redirects home." },
        { kind: "text", text: ' "Fix the login redirect."\nBecause it was broken.' },
      ]);
      const requests = fixture.requests.length;
      await session.send("The login page sends people to a 404 after signing in. Fix it.");
      await until("title written", () => events.seen.length > 0);
      events.stop();
      assert.equal(fixture.requests.length, requests + 2, "one request for the title");
      const sent = fixture.requests[requests + 1]!;
      assert.match(JSON.stringify(sent.messages), /sends people to a 404/, "it reads the first prompt");
      assert.match(JSON.stringify(sent.messages), /redirects home/, "and the answer");
      assert.equal(sent.body.tools, undefined, "it offers no tools");
      const [event] = events.seen;
      assert.equal(event?.session.sessionId, session.id);
      assert.equal(event?.session.title, "Fix the login redirect", "one line, without quotes or end punctuation");
      assert.equal(event?.session.titleSource, "generated");
      const [traced] = await titleRequests(session);
      assert.equal(traced?.purpose, "title", "the trace records the request and what it was for");
      assert.deepEqual(traced?.role, { name: "background", source: "session" });
      assert.deepEqual(
        Object.keys(traced?.messages.bySource ?? {}),
        ["title_input"],
        "the conversation is its one message source",
      );

      fixture.script([{ kind: "text", text: "Also checked logout." }]);
      await session.send("Check logout too.");
      assert.equal(fixture.requests.length, requests + 3, "only the first turn is titled");
      await session.close();
      assert.equal((await summaryOf(session.id))?.title, "Fix the login redirect");
    },
  );

  await check("greetings defer naming until a task, including after a resume", async () => {
    const requests = fixture.requests.length;
    const session = await runtime.createSession({ model: FIXTURE_MODEL, autoTitle: true });
    fixture.script([
      { kind: "text", text: "Welcome!" },
      { kind: "text", text: "Hi there." },
      { kind: "text", text: "Fixed the search." },
      { kind: "text", text: "Fix search" },
    ]);
    await session.send("你好呀！👋");
    await session.send("Hello there...");
    await session.close();
    assert.equal(fixture.requests.length, requests + 2);
    assert.equal((await summaryOf(session.id))?.title, undefined);
    const resumed = await runtime.resumeSession(session.id, { model: FIXTURE_MODEL, autoTitle: true });
    const events = sessionEvents();
    await resumed.send("Hi, please fix search.");
    await until("task title written", () => events.seen.some((e) => e.session.title === "Fix search"));
    events.stop();
    assert.equal(fixture.requests.length, requests + 4);
    const context = JSON.stringify(fixture.requests.at(-1)?.messages);
    assert.match(context, /Hi, please fix search/);
    assert.doesNotMatch(context, /你好|Hello there|Welcome/);
    await resumed.close();
  });

  await check("a failed title request, a title the user set, and autoTitle: false leave the title alone", async () => {
    // The request fails: the session stays untitled and listed by its first prompt.
    const events = sessionEvents();
    const failing = await runtime.createSession({ model: FIXTURE_MODEL, autoTitle: true });
    fixture.script([
      { kind: "text", text: "Done." },
      { kind: "error", status: 400, message: "title request rejected" },
    ]);
    let requests = fixture.requests.length;
    await failing.send("Rename the config loader.");
    await until("title request sent", () => fixture.requests.length === requests + 2);
    await failing.close();
    const failed = await summaryOf(failing.id);
    assert.equal(failed?.title, undefined);
    assert.equal(failed?.firstPrompt, "Rename the config loader.");

    // The user renames it while the title request runs: the user's title stays.
    const renamed = await runtime.createSession({ model: FIXTURE_MODEL, autoTitle: true });
    fixture.script([
      { kind: "text", text: "Done." },
      { kind: "text", text: "Generated title", delayMs: 300 },
    ]);
    requests = fixture.requests.length;
    await renamed.send("Tidy the imports.");
    await until("title request sent", () => fixture.requests.length === requests + 2);
    await runtime.renameSession(renamed.id, "My imports");
    await sleep(400);
    const kept = await summaryOf(renamed.id);
    assert.equal(kept?.title, "My imports");
    assert.equal(kept?.titleSource, "user");
    await renamed.close();

    // A title set before the first turn ends means no request at all.
    const titled = await runtime.createSession({ model: FIXTURE_MODEL, autoTitle: true });
    await runtime.renameSession(titled.id, "Named up front");
    fixture.script([{ kind: "text", text: "Done." }]);
    requests = fixture.requests.length;
    await titled.send("Bump the version.");
    await sleep(100);
    await titled.close();
    assert.equal(fixture.requests.length, requests + 1, "no title request");

    // Without autoTitle, or with the Agent's session.autoTitle off, nothing is requested.
    const plain = await runtime.createSession({ model: FIXTURE_MODEL });
    fixture.script([{ kind: "text", text: "Done." }]);
    requests = fixture.requests.length;
    await plain.send("Update the changelog.");
    await sleep(100);
    await plain.close();
    assert.equal(fixture.requests.length, requests + 1);
    const saved = await readFile(initialSettingsFile, "utf8");
    try {
      await writeFile(initialSettingsFile, JSON.stringify({ ...JSON.parse(saved), autoTitle: false }));
      const off = await runtime.createSession({ model: FIXTURE_MODEL, autoTitle: true });
      fixture.script([{ kind: "text", text: "Done." }]);
      requests = fixture.requests.length;
      await off.send("Update the readme.");
      await sleep(150);
      await off.close();
      assert.equal(fixture.requests.length, requests + 1, "session.autoTitle: false turns it off");
      assert.equal((await summaryOf(off.id))?.title, undefined);
    } finally {
      await writeFile(initialSettingsFile, saved);
    }
    events.stop();
    assert.deepEqual(
      events.seen.map((event) => [event.session.title, event.session.titleSource]),
      [
        ["My imports", "user"],
        ["Named up front", "user"],
      ],
      "renames are reported; no generated title was",
    );
  });

  await check("archived sessions leave the list until asked for, and come back", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    fixture.script([{ kind: "text", text: "Done." }]);
    await session.send("Archive me later.");
    await session.close();
    const id = session.id;
    await runtime.renameSession(id, "Old work");
    const events = sessionEvents();
    const archived = await runtime.archiveSession(id);
    assert.equal(archived.archived, true);
    assert.equal(archived.title, "Old work", "archiving keeps the title");
    assert.ok(!(await runtime.listSessions()).some((entry) => entry.sessionId === id), "left out by default");
    assert.ok(!(await runtime.listSessions(50)).some((entry) => entry.sessionId === id), "also with a limit");
    assert.equal((await summaryOf(id))?.archived, true, "listed with includeArchived");
    assert.equal((await runtime.readSession(id)).summary.archived, true, "still readable");
    await runtime.renameSession(id, "Older work");
    assert.equal((await summaryOf(id))?.archived, true, "renaming keeps it archived");
    const back = await runtime.archiveSession(id, false);
    assert.equal(back.archived, undefined);
    assert.equal(back.title, "Older work");
    assert.ok(
      (await runtime.listSessions()).some((entry) => entry.sessionId === id),
      "back in the list",
    );
    events.stop();
    assert.deepEqual(
      events.seen.map((event) => [event.session.sessionId, event.session.archived ?? false]),
      [
        [id, true],
        [id, true],
        [id, false],
      ],
    );
    await assert.rejects(runtime.archiveSession("not-a-session"), (error: unknown) =>
      sdk.isAgentSdkError(error, "not_found"),
    );
  });

  await check("checkpoints, file and conversation rewinds, and forks from a message", async () => {
    const allow = { permission: () => ({ decision: "allow_once" as const }) };
    const file = (name: string) => path.join(cwd, name);
    const read = (name: string) => readFile(file(name), "utf8").catch(() => null);
    await writeFile(file("rewind-a.txt"), "zero\n");
    const session = await runtime.createSession({ model: FIXTURE_MODEL, handlers: allow });
    const events = record(session);
    fixture.script([
      {
        kind: "tools",
        calls: [
          { name: "Read", input: { file_path: "rewind-a.txt" } },
          { name: "Write", input: { file_path: "rewind-a.txt", content: "one\n" } },
        ],
      },
      { kind: "text", text: "Wrote one." },
    ]);
    await session.send("First change.");
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "rewind-a.txt", content: "two\n" } },
      { kind: "tool", name: "Write", input: { file_path: "rewind-b.txt", content: "new\n" } },
      { kind: "text", text: "Wrote two." },
    ]);
    await session.send("Second change.");
    fixture.script([{ kind: "text", text: "Nothing to do." }]);
    await session.send("Third, no edits.");

    const checkpoints = session.listCheckpoints();
    assert.deepEqual(
      checkpoints.map((checkpoint) => [checkpoint.prompt, checkpoint.files]),
      [
        ["First change.", true],
        ["Second change.", true],
        ["Third, no edits.", true],
      ],
    );
    const messages = session.getState().messages;
    for (const checkpoint of checkpoints) {
      assert.equal(messages[checkpoint.messageIndex]?.content, checkpoint.prompt, "messageIndex points at the prompt");
    }
    const [first, second, third] = checkpoints as [
      (typeof checkpoints)[0],
      (typeof checkpoints)[0],
      (typeof checkpoints)[0],
    ];

    const preview = await session.rewind({ to: second.id, scope: "both", dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.files.paths.sort(), ["rewind-a.txt", "rewind-b.txt"]);
    assert.ok(preview.messagesRemoved >= messages.length - second.messageIndex);
    assert.equal(await read("rewind-a.txt"), "two\n", "a dry run changes nothing");
    assert.equal(session.getState().messages.length, messages.length);

    const filesOnly = await session.rewind({ to: second.id, scope: "files" });
    assert.deepEqual(filesOnly.files.paths.sort(), ["rewind-a.txt", "rewind-b.txt"]);
    assert.equal(filesOnly.messagesRemoved, 0);
    assert.equal(await read("rewind-a.txt"), "one\n");
    assert.equal(await read("rewind-b.txt"), null, "a file created after the checkpoint is removed");
    assert.equal(session.getState().messages.length, messages.length, "the conversation stays");
    const rewound = events.filter((event) => event.type === "session_rewound");
    assert.equal(rewound.length, 1);
    assert.ok(rewound[0]?.type === "session_rewound" && rewound[0].scope === "files");

    fixture.script([{ kind: "text", text: "Noted." }]);
    await session.send("What changed?");
    const lastRequest = JSON.stringify(fixture.requests.at(-1)?.messages ?? []);
    assert.match(lastRequest, /restored these files[^"]*rewind-a\.txt/, "the model hears about the restored files");

    const before = session.getState().messages.length;
    const both = await session.rewind({ to: second.id, scope: "both" });
    assert.equal(session.getState().messages.length, before - both.messagesRemoved);
    assert.ok(session.getState().messages.length <= second.messageIndex);
    assert.deepEqual(
      session.listCheckpoints().map((checkpoint) => checkpoint.id),
      [first.id],
    );
    const lastEvents = events.slice(-3).map((event) => event.type);
    assert.deepEqual(lastEvents, ["session_rewound", "messages_changed", "usage_changed"]);

    await assert.rejects(session.rewind({ to: third.id, scope: "both" }), (error: unknown) =>
      sdk.isAgentSdkError(error, "not_found"),
    );
    await assert.rejects(session.rewind({ scope: "conversation" }), (error: unknown) =>
      sdk.isAgentSdkError(error, "invalid_argument"),
    );
    fixture.script([{ kind: "text", text: "Slow." }]);
    const running = session.send("Keep going.");
    await assert.rejects(session.rewind({ to: first.id, scope: "conversation" }), (error: unknown) =>
      sdk.isAgentSdkError(error, "busy"),
    );
    await running;

    const id = session.id;
    await session.close();
    const resumed = await runtime.resumeSession(id, { model: FIXTURE_MODEL, handlers: allow });
    assert.deepEqual(
      resumed.listCheckpoints().map((checkpoint) => [checkpoint.prompt, checkpoint.files]),
      [
        ["First change.", true],
        ["Keep going.", true],
      ],
      "checkpoints survive a rewind and resume",
    );
    const conversationOnly = await resumed.rewind({ to: resumed.listCheckpoints()[1]!.id, scope: "conversation" });
    assert.deepEqual(conversationOnly.files.paths, []);
    assert.deepEqual(
      resumed.listCheckpoints().map((checkpoint) => checkpoint.prompt),
      ["First change."],
    );

    const start = await resumed.rewind({ scope: "files" });
    assert.equal(start.checkpoint, null);
    assert.equal(await read("rewind-a.txt"), "zero\n", "a files rewind to the start undoes every tracked edit");
    await resumed.close();

    const fork = await runtime.forkSession(id, { fromMessage: first.id });
    assert.equal((await runtime.readSession(fork.sessionId)).messages.length, 0, "the fork ends before the prompt");
    await assert.rejects(runtime.forkSession(id, { fromMessage: "missing" }), (error: unknown) =>
      sdk.isAgentSdkError(error, "not_found"),
    );
    const whole = await runtime.forkSession(id);
    const copy = await runtime.resumeSession(whole.sessionId, { model: FIXTURE_MODEL, handlers: allow });
    assert.deepEqual(
      copy.listCheckpoints().map((checkpoint) => [checkpoint.prompt, checkpoint.files]),
      [["First change.", true]],
      "a fork keeps the file checkpoints of its turns",
    );
    await copy.rewind({ to: copy.listCheckpoints()[0]!.id, scope: "files", dryRun: true });
    await copy.close();
    await Promise.all(["rewind-a.txt", "rewind-b.txt"].map((name) => rm(file(name), { force: true })));
  });

  await check("a files rewind limited to some paths restores only those files", async () => {
    const allow = { permission: () => ({ decision: "allow_once" as const }) };
    const file = (name: string) => path.join(cwd, name);
    const read = (name: string) => readFile(file(name), "utf8").catch(() => null);
    const writeOf = (name: string, content: string) => {
      const found = session
        .getState()
        .messages.flatMap((message) =>
          message.role === "assistant" && Array.isArray(message.content) ? message.content : [],
        )
        .find(
          (block) =>
            block.type === "tool_use" &&
            (block.input as { file_path?: string }).file_path === name &&
            (block.input as { content?: string }).content === content,
        );
      assert.ok(found?.type === "tool_use", `a Write of ${name}`);
      return found.id;
    };
    await writeFile(file("only-a.txt"), "a0\n");
    await writeFile(file("only-b.txt"), "b0\n");
    const session = await runtime.createSession({ model: FIXTURE_MODEL, handlers: allow });
    const events = record(session);
    fixture.script([
      {
        kind: "tools",
        calls: [
          { name: "Read", input: { file_path: "only-a.txt" } },
          { name: "Write", input: { file_path: "only-a.txt", content: "a1\n" } },
        ],
      },
      {
        kind: "tools",
        calls: [
          { name: "Read", input: { file_path: "only-b.txt" } },
          { name: "Write", input: { file_path: "only-b.txt", content: "b1\n" } },
        ],
      },
      { kind: "text", text: "Changed both." },
    ]);
    await session.send("Change both files.");
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "only-a.txt", content: "a2\n" } },
      { kind: "text", text: "Changed a again." },
    ]);
    await session.send("Change a again.");
    const second = session.listCheckpoints()[1]!;

    const preview = await session.rewind({ scope: "files", paths: ["only-b.txt"], dryRun: true });
    assert.deepEqual(preview.files.paths, ["only-b.txt"]);
    assert.equal(await read("only-b.txt"), "b1\n", "a dry run changes nothing");

    const onlyB = await session.rewind({ scope: "files", paths: [file("only-b.txt")] });
    assert.deepEqual(onlyB.files.paths, ["only-b.txt"], "an absolute path works too");
    assert.equal(await read("only-b.txt"), "b0\n");
    assert.equal(await read("only-a.txt"), "a2\n", "the other file stays");
    const lastRewound = () => {
      const found = events.filter((item) => item.type === "session_rewound").at(-1);
      assert.ok(found?.type === "session_rewound");
      return found;
    };
    assert.deepEqual(lastRewound().paths, ["only-b.txt"]);
    assert.deepEqual(
      lastRewound().revertedToolUses,
      [writeOf("only-b.txt", "b1\n")],
      "only that file's edit is undone",
    );
    assert.deepEqual(session.getState().revertedToolUses, [writeOf("only-b.txt", "b1\n")]);

    const toSecond = await session.rewind({ to: second.id, scope: "files", paths: ["only-a.txt"] });
    assert.deepEqual(toSecond.files.paths, ["only-a.txt"]);
    assert.equal(await read("only-a.txt"), "a1\n", "the file goes back to before that prompt");
    assert.deepEqual(
      lastRewound().revertedToolUses,
      [writeOf("only-a.txt", "a2\n")],
      "edits before the checkpoint stay",
    );

    const untouched = await session.rewind({ scope: "files", paths: ["never-written.txt"], dryRun: true });
    assert.deepEqual(untouched.files.paths, []);
    await assert.rejects(session.rewind({ to: second.id, scope: "both", paths: ["only-a.txt"] }), (error: unknown) =>
      sdk.isAgentSdkError(error, "invalid_argument"),
    );
    await assert.rejects(session.rewind({ scope: "files", paths: [] }), (error: unknown) =>
      sdk.isAgentSdkError(error, "invalid_argument"),
    );

    fixture.script([{ kind: "text", text: "Noted." }]);
    await session.send("What changed?");
    const lastRequest = JSON.stringify(fixture.requests.at(-1)?.messages ?? []);
    assert.match(lastRequest, /restored these files[^"]*only-b\.txt/, "the model hears about the restored file");

    const id = session.id;
    const reverted = session.getState().revertedToolUses;
    await session.close();
    const resumed = await runtime.resumeSession(id, { model: FIXTURE_MODEL, handlers: allow });
    assert.deepEqual(resumed.getState().revertedToolUses.sort(), [...reverted].sort(), "the marks survive a resume");
    await resumed.close();
    await Promise.all(["only-a.txt", "only-b.txt"].map((name) => rm(file(name), { force: true })));
  });

  await check("a files rewind marks the edits it undid, also after resume and in forks", async () => {
    const allow = { permission: () => ({ decision: "allow_once" as const }) };
    const writes = (state: { messages: import("../sdk/index.js").SessionState["messages"] }) =>
      state.messages.flatMap((message) =>
        message.role === "assistant" && Array.isArray(message.content)
          ? message.content.flatMap((block) => (block.type === "tool_use" && block.name === "Write" ? [block.id] : []))
          : [],
      );
    const session = await runtime.createSession({ model: FIXTURE_MODEL, handlers: allow });
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "reverted-a.txt", content: "one\n" } },
      { kind: "text", text: "Wrote one." },
    ]);
    await session.send("First change.");
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "reverted-a.txt", content: "two\n" } },
      { kind: "tool", name: "Write", input: { file_path: "reverted-b.txt", content: "new\n" } },
      { kind: "text", text: "Wrote two." },
    ]);
    await session.send("Second change.");
    assert.deepEqual(session.getState().revertedToolUses, []);
    const [, second] = session.listCheckpoints();
    const [one, ...later] = writes(session.getState());
    assert.equal(later.length, 2);

    await session.rewind({ to: second!.id, scope: "files" });
    assert.deepEqual(session.getState().revertedToolUses, later, "the edits after the checkpoint are marked");
    const id = session.id;
    await session.close();

    const resumed = await runtime.resumeSession(id, { model: FIXTURE_MODEL, handlers: allow });
    assert.deepEqual(resumed.getState().revertedToolUses, later, "resume keeps the marks");
    await resumed.close();
    const copy = await runtime.resumeSession((await runtime.forkSession(id)).sessionId, { model: FIXTURE_MODEL });
    assert.deepEqual(copy.getState().revertedToolUses, later, "a fork keeps the marks of its calls");
    await copy.close();
    const before = await runtime.resumeSession((await runtime.forkSession(id, { fromMessage: second!.id })).sessionId, {
      model: FIXTURE_MODEL,
    });
    assert.deepEqual(before.getState().revertedToolUses, [], "a fork before the marked calls has none");
    await before.close();

    const again = await runtime.resumeSession(id, { model: FIXTURE_MODEL, handlers: allow });
    await again.rewind({ scope: "files" });
    assert.deepEqual(again.getState().revertedToolUses, [one, ...later], "a rewind to the start marks every edit");
    await again.rewind({ to: second!.id, scope: "conversation" });
    assert.deepEqual(again.getState().revertedToolUses, [one], "calls that leave the conversation drop out");
    await again.close();
    await Promise.all(["reverted-a.txt", "reverted-b.txt"].map((name) => rm(path.join(cwd, name), { force: true })));
  });

  await check("a full files restore also marks edits in compacted display history", async () => {
    const { appendCompactionSnapshot } = await import("../session/storage.js");
    const session = await runtime.createSession({
      model: FIXTURE_MODEL,
      handlers: { permission: () => ({ decision: "allow_once" as const }) },
    });
    fixture.script([
      { kind: "tool", name: "Write", input: { file_path: "compacted-edit.txt", content: "old edit" } },
      { kind: "text", text: "Saved." },
    ]);
    await session.send("Save a file.");
    const id = session.id;
    await session.close();
    await appendCompactionSnapshot(cwd, id, "auto", [
      { role: "user", content: "This session is being continued from a previous conversation." },
      { role: "assistant", content: "[CompactBoundary] type=auto messages=4" },
    ]);
    const resumed = await runtime.resumeSession(id, { model: FIXTURE_MODEL });
    const earlier = await runtime.readSessionHistory(id);
    assert.deepEqual(earlier.revertedToolUses, []);
    await resumed.rewind({ scope: "files", paths: ["compacted-edit.txt"] });
    await resumed.close();
    const display = await runtime.readSessionHistory(id);
    assert.equal(display.revertedToolUses.length, 1);
    assert.ok(JSON.stringify(earlier.segments).includes(display.revertedToolUses[0]!));
  });

  await check("a conversation rewind also drops the hidden context its turn added", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL, permissionMode: "plan" });
    fixture.script([{ kind: "text", text: "Plan one." }]);
    await session.send("Plan step one.");
    fixture.script([{ kind: "text", text: "Plan two." }]);
    await session.send("Plan step two.");
    const first = session.listCheckpoints()[0]!;
    assert.ok(first.messageIndex > 0);
    const hidden = session.getState().messages[first.messageIndex - 1];
    assert.match(JSON.stringify(hidden?.content), /plan_mode/, "the plan-mode reminder precedes the prompt");
    const result = await session.rewind({ to: first.id, scope: "conversation" });
    assert.equal(session.getState().messages.length, 0);
    assert.equal(result.messagesRemoved, first.messageIndex + 4);
    assert.ok((await transcriptTypes(session.id)).includes("compaction"), "the rewind starts a new transcript segment");
    await session.close();
  });

  await check("session ids from callers never reach a path unchecked", async () => {
    for (const bad of ["../escape", "a/b", "", ".hidden"]) {
      await assert.rejects(runtime.readSession(bad), (error: unknown) =>
        sdk.isAgentSdkError(error, "invalid_argument"),
      );
      await assert.rejects(runtime.deleteSession(bad), (error: unknown) =>
        sdk.isAgentSdkError(error, "invalid_argument"),
      );
      await assert.rejects(runtime.renameSession(bad, "x"), (error: unknown) =>
        sdk.isAgentSdkError(error, "invalid_argument"),
      );
    }
  });

  console.log("\n[7] inventory, reload, MCP approval, and context");

  const userSettingsFile = path.join(home, ".easy-agent", "settings.json");
  const localSettingsFile = path.join(cwd, ".easy-agent", "settings.local.json");
  const userSettings = await readFile(userSettingsFile, "utf8");
  const skillDir = path.join(cwd, ".easy-agent", "skills", "sdk-review");
  await writeFile(path.join(cwd, "AGENTS.md"), "# Rules\nKeep answers short.\n");
  await writeFile(
    userSettingsFile,
    JSON.stringify({
      ...JSON.parse(userSettings),
      deny: ["WebFetch"],
      hooks: { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "true" }] }] },
    }),
  );
  await writeFile(
    path.join(cwd, ".mcp.json"),
    JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [await writeEchoServer()] } } }),
  );

  try {
    await check("reload picks up a new skill and drops a deleted one", async () => {
      const names = async () => (await runtime.getInventory()).skills.map((skill) => skill.name);
      assert.ok(!(await names()).includes("sdk-review"));
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: sdk-review\ndescription: Review the change before committing.\n---\nRead the diff and list problems.\n",
      );
      const reloaded = await runtime.reload();
      assert.ok(reloaded.skills >= 1);
      const skill = (await runtime.getInventory()).skills.find((item) => item.name === "sdk-review");
      assert.ok(skill, "the new skill is listed after reload");
      assert.equal(skill.source, "project");
      assert.equal(skill.invocation, "model");
      assert.ok(skill.listing.value > 0 && skill.listing.estimated);
      assert.ok(skill.body.value > 0);
      await rm(skillDir, { recursive: true, force: true });
      await runtime.reload();
      assert.ok(!(await names()).includes("sdk-review"), "the deleted skill is gone after reload");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: sdk-review\ndescription: Review the change before committing.\n---\nRead the diff and list problems.\n",
      );
      await runtime.reload();
    });

    await check("the inventory lists rules, hooks, tools, commands, and agents with sources and state", async () => {
      const inventory = await runtime.getInventory();
      assert.equal(inventory.workspaceTrusted, true);
      const rule = inventory.rules.find((item) => item.path === path.join(cwd, "AGENTS.md"));
      assert.ok(rule, "the project AGENTS.md is a rule");
      assert.equal(rule.scope, "project");
      assert.equal(rule.lines, 2);
      assert.ok(rule.enabled && rule.tokens.value > 0);
      const hook = inventory.hooks.find((item) => item.source === "user" && item.event === "PreToolUse");
      assert.ok(hook);
      assert.equal(hook.matcher, "Write");
      assert.equal(hook.enabled, false, "hooks are turned off in this test process");
      assert.match(hook.reason ?? "", /turned off/);
      const read = inventory.tools.find((tool) => tool.name === "Read");
      assert.ok(read?.enabled && read.readOnly && read.source === "built-in" && read.schema.value > 0);
      assert.ok(inventory.commands.some((command) => command.name === "help" && command.source === "built-in"));
      assert.ok(inventory.agents.some((agent) => agent.source === "built-in" && agent.listing.value > 0));
      assert.ok(inventory.outputStyles.some((style) => style.active));
      const ids = Object.values(inventory)
        .filter(Array.isArray)
        .flatMap((items) => (items as Array<{ id?: string }>).map((item) => item.id))
        .filter(Boolean);
      assert.equal(new Set(ids).size, ids.length, "ids are unique");
    });

    await check("getHarness and diffHarness resolve Agents; /harness shows the same view", async () => {
      const userFile = path.join(home, ".easy-agent", "settings.json");
      const before = await readFile(userFile, "utf8").catch(() => null);
      await writeFile(
        userFile,
        JSON.stringify({
          ...(before ? JSON.parse(before) : {}),
          harnesses: {
            reviewer: { model: { main: "review-model" }, permissions: { deny: ["Write"] } },
            broken: { extends: "missing" },
          },
        }),
      );
      try {
        const base = await runtime.getHarness();
        assert.equal(base.name, "default");
        assert.deepEqual(base.chain, []);
        assert.deepEqual(
          base.issues.filter((issue) => issue.level === "error"),
          [],
        );
        assert.equal(base.values["permissions.mode"]?.source, "built-in");

        const reviewer = await runtime.getHarness({ name: "reviewer" });
        assert.equal(reviewer.values["model.main"]?.value, "review-model");
        assert.deepEqual(reviewer.chain, ["reviewer"]);
        assert.notEqual(reviewer.hash, base.hash);

        const inline = await runtime.getHarness({ spec: { extends: "reviewer", features: { maxTurns: 9 } } });
        assert.equal(inline.name, "(inline)");
        assert.equal(inline.values["features.maxTurns"]?.value, 9);
        assert.equal(inline.values["model.main"]?.value, "review-model");

        const ghost = await runtime.getHarness({ name: "ghost" });
        assert.match(ghost.issues.find((issue) => issue.level === "error")?.message ?? "", /no Agent named "ghost"/);
        const broken = await runtime.getHarness({ name: "broken" });
        assert.match(broken.issues.find((issue) => issue.level === "error")?.message ?? "", /no Agent named "missing"/);

        const diff = await runtime.diffHarness({}, { name: "reviewer" });
        assert.deepEqual(
          diff.differences.map((difference) => difference.path),
          ["model.main", "permissions.deny"],
        );
        assert.equal(diff.differences[0]?.b.source, "harness");

        const { listBuiltInComponents } = await import("../harness/components.js");
        const inventory = await runtime.getInventory();
        for (const tool of listBuiltInComponents().filter((component) => component.kind === "tool")) {
          assert.ok(
            inventory.tools.some((item) => item.id === tool.id && item.source === "built-in"),
            `${tool.id} has the inventory's id`,
          );
        }

        const session = await runtime.createSession({ model: FIXTURE_MODEL, persist: false });
        const events = record(session);
        await session.runCommand("harness", ["reviewer"]);
        const shown = events.find((event) => event.type === "command_output");
        assert.ok(shown?.type === "command_output" && shown.kind === "info");
        assert.match(shown.message, /^Agent: reviewer \(built-in default → reviewer\)/);
        assert.match(shown.message, /main +"review-model" {2}← Agent "reviewer"/);
        await session.runCommand("harness", ["diff", "default", "reviewer"]);
        const compared = events.filter((event) => event.type === "command_output").at(-1);
        assert.ok(compared?.type === "command_output");
        assert.match(compared.message, /^default → reviewer\n {2}model\.main/);
        await session.close();
      } finally {
        if (before === null) await rm(userFile, { force: true });
        else await writeFile(userFile, before);
      }
    });

    await check("a .mcp.json server waits for approval, connects when approved, and stops when rejected", async () => {
      let echo = (await runtime.getInventory()).mcpServers.find((server) => server.name === "echo");
      assert.equal(echo?.status, "awaiting_approval");
      assert.equal(echo?.enabled, false);
      assert.equal(echo?.path, path.join(cwd, ".mcp.json"));

      const approved = await runtime.approveMcpServer("echo", true);
      assert.deepEqual(approved, { name: "echo", approved: true, scope: "local", status: "connected" });
      assert.deepEqual(JSON.parse(await readFile(localSettingsFile, "utf8")), { enabledMcpjsonServers: ["echo"] });
      echo = (await runtime.getInventory()).mcpServers.find((server) => server.name === "echo");
      assert.equal(echo?.status, "connected");
      assert.deepEqual(
        echo?.tools.map((tool) => [tool.name, tool.readOnly]),
        [["mcp__echo__echo", true]],
      );
      assert.equal(
        (await runtime.getInventory()).tools.find((tool) => tool.name === "mcp__echo__echo")?.mcpServer,
        "echo",
      );

      const reconnected = await runtime.reconnectMcpServer("echo");
      assert.deepEqual(reconnected, { name: "echo", status: "connected", toolCount: 1 });

      const session = await runtime.createSession({ model: FIXTURE_MODEL });
      fixture.script([{ kind: "text", text: "Counted." }]);
      await session.send("Hello.");
      const context = await session.getContext();
      assert.deepEqual(
        context.categories.map((category) => category.id),
        ["system", "tools", "mcp", "skills", "plugins", "rules", "messages"],
      );
      const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
      assert.equal(sum(context.categories.map((category) => category.tokens)), context.used);
      assert.equal(sum(Object.values(context.totals)), context.used);
      for (const category of context.categories) {
        assert.equal(sum(category.items.map((item) => item.tokens)), category.tokens, `${category.id} items add up`);
      }
      const byId = Object.fromEntries(context.categories.map((category) => [category.id, category]));
      assert.ok(
        byId.mcp!.items.some((item) => item.id === "echo" && item.tokens > 0),
        "MCP tools are counted",
      );
      assert.ok(
        byId.skills!.items.some((item) => item.id === "sdk-review"),
        "listed skills are counted",
      );
      assert.ok(byId.rules!.items.some((item) => item.id === path.join(cwd, "AGENTS.md")));
      assert.equal(byId.rules!.tokens, context.totals.memory);
      assert.equal(byId.messages!.tokens, context.totals.conversation);
      assert.equal(context.free, context.contextWindow - context.used);

      const events = record(session);
      await session.runCommand("context");
      const output = events.find((event) => event.type === "command_output");
      assert.ok(output?.type === "command_output");
      const fmt = (n: number) => n.toLocaleString("en-US");
      assert.equal(context.basis, "request", "after a turn the breakdown is read from its request");
      assert.match(
        output.message,
        new RegExp(`Used: ${fmt(context.used)} / ${fmt(context.contextWindow)} .*, read from the last request`),
      );
      assert.match(output.message, new RegExp(`Tool definitions .* ${fmt(context.totals.tools)} tok`));
      await session.close();

      const rejected = await runtime.approveMcpServer("echo", false);
      assert.deepEqual(rejected, { name: "echo", approved: false, scope: "local", status: null });
      assert.deepEqual(JSON.parse(await readFile(localSettingsFile, "utf8")), { disabledMcpjsonServers: ["echo"] });
      echo = (await runtime.getInventory()).mcpServers.find((server) => server.name === "echo");
      assert.equal(echo?.status, "rejected");
      assert.ok(!(await runtime.getInventory()).tools.some((tool) => tool.name === "mcp__echo__echo"));

      await assert.rejects(runtime.approveMcpServer("missing", true), (error: unknown) =>
        sdk.isAgentSdkError(error, "not_found"),
      );
      await assert.rejects(runtime.reconnectMcpServer("missing"), (error: unknown) =>
        sdk.isAgentSdkError(error, "not_found"),
      );
    });
  } finally {
    await writeFile(userSettingsFile, userSettings);
    await Promise.all([
      rm(localSettingsFile, { force: true }),
      rm(path.join(cwd, ".mcp.json"), { force: true }),
      rm(path.join(cwd, "AGENTS.md"), { force: true }),
      rm(skillDir, { recursive: true, force: true }),
    ]);
    await runtime.reload();
  }

  console.log("\n[8] lifecycle");

  await check("/resume hands out a new session handle", async () => {
    const saved = await runtime.createSession({ model: FIXTURE_MODEL });
    fixture.script([{ kind: "text", text: "Saved." }]);
    await saved.send("Remember this.");
    const savedId = saved.id;
    await saved.close();

    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const events = record(session);
    await session.send(`/resume ${savedId}`);
    const replaced = events.find((event) => event.type === "session_replaced");
    assert.ok(replaced?.type === "session_replaced" && replaced.sessionId === savedId);
    assert.equal(session.replacedBy, savedId);
    await assert.rejects(session.send("Hi"), (error: unknown) => sdk.isAgentSdkError(error, "replaced"));
    const successor = runtime.getSession(savedId);
    assert.ok(successor);
    assert.equal(successor.getState().messages.length, 2);
    fixture.script([{ kind: "text", text: "Still here." }]);
    await successor.send("Continue.");
    assert.equal(events.at(-1)?.sessionId, savedId, "the original subscription follows the conversation");
    await successor.close();
  });

  await check("a turn whose model cannot be chosen fails with the reason and the profiles", async () => {
    const session = await runtime.createSession({ model: "no-such-profile" });
    const events = record(session);
    await assert.rejects(session.send("Hi"), /profile "no-such-profile" does not exist/);
    const failed = events.find((event) => event.type === "turn_failed");
    assert.ok(failed && failed.type === "turn_failed");
    assert.equal(failed.error.code, "configuration");
    assert.equal(failed.error.reason, "profile_not_found");
    assert.ok(failed.error.profiles?.includes(FIXTURE_MODEL));
    await session.close();
  });

  await check("closing ends event streams and rejects new turns", async () => {
    const session = await runtime.createSession({ model: FIXTURE_MODEL });
    const stream = session.events();
    const first = await stream.next();
    assert.equal(first.value?.type, "state_snapshot");
    await session.close();
    assert.equal((await stream.next()).done, true);
    await assert.rejects(session.send("Hi"), (error: unknown) => sdk.isAgentSdkError(error, "closed"));
    assert.equal(runtime.getSession(session.id), undefined);
  });
} finally {
  await runtime.dispose();
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}

console.log(`\nSession SDK: ${passed} passed, 0 failed.`);
process.exit(0);
