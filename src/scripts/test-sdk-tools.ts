/**
 * SDK-defined tools (`defineTool`, `createAgentRuntime({ tools })`).
 *
 * Drives real Agent turns against the scripted Anthropic fixture and checks:
 *   - definition validation and registration errors (nothing is replaced);
 *   - a call that is approved, denied, matched by path rules, refused in Plan
 *     Mode, rejected for its input, cancelled, run in parallel, cut to its
 *     result limit, or failing inside the tool;
 *   - the public context: no internal objects, copies of the input;
 *   - the Agent's tool selection, ToolSearch deferral, and the source shown
 *     by the inventory, `/harness`, and the context of a sent request.
 *
 * Run: node --import tsx src/scripts/test-sdk-tools.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-sdk-tools-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);
// Rules for a tool the SDK caller defines, written like rules for built-in tools.
await writeFile(
  path.join(home, ".easy-agent", "settings.json"),
  JSON.stringify({ allow: ["Publish(staging-*)"], deny: ["Publish(production)"] }),
);

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const { defineTool } = await import("../sdk/experimental.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentSession = import("../sdk/index.js").AgentSession;
type SessionEvent = import("../sdk/index.js").SessionEvent;
type PermissionInteraction = import("../sdk/index.js").PermissionInteraction;
type ToolContext = import("../sdk/experimental.js").ToolContext;
type ToolDefinition = import("../sdk/experimental.js").ToolDefinition;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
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

function record(session: AgentSession): SessionEvent[] {
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

type Completed = Extract<SessionEvent, { type: "tool_completed" }>;
const completed = (events: SessionEvent[]): Completed[] =>
  events.flatMap((event) => (event.type === "tool_completed" ? [event] : []));
const text = (event: Completed | undefined): string => {
  assert.ok(event, "the tool call completed");
  return typeof event.result.content === "string" ? event.result.content : JSON.stringify(event.result.content);
};

/** The `tool_result` blocks of the last request the model received. */
function lastToolResults(): Array<{ content: unknown; is_error?: boolean }> {
  const messages = fixture.requests.at(-1)?.messages as Array<{ role: string; content: unknown }>;
  const last = messages.at(-1);
  return Array.isArray(last?.content) ? (last.content as Array<{ type: string; content: unknown }>) : [];
}

const requestToolNames = (index = -1): string[] =>
  ((fixture.requests.at(index)?.body.tools as Array<{ name: string }>) ?? []).map((tool) => tool.name);

function toolError(fn: () => unknown, ...fragments: RegExp[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(sdk.isAgentSdkError(error, "tool"), `expected code "tool", got ${String(error)}`);
    for (const fragment of fragments) assert.match((error as Error).message, fragment);
    return true;
  });
}

// ─── Tools under test ───────────────────────────────────────────────────────

const noteSchema = {
  type: "object" as const,
  properties: { path: { type: "string" }, text: { type: "string" } },
  required: ["path", "text"],
  additionalProperties: false,
};

const contexts: ToolContext[] = [];
const calls: string[] = [];
let running = 0;
let peak = 0;

const saveNote = defineTool<{ path: string; text: string }>({
  name: "SaveNote",
  description: "Save a note in the workspace.",
  inputSchema: noteSchema,
  capabilities: { writes: "workspace", targets: { pathKeys: ["path"] } },
  render: { kind: "diff", summaryKey: "path" },
  async call(input, context) {
    contexts.push(context);
    calls.push(`SaveNote:${input.path}`);
    const file = await context.services.resolveWorkspacePath(input.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, input.text);
    // The tool owns this copy; the conversation keeps the original.
    input.text = "changed by the tool";
    return `Saved ${input.path}`;
  },
});

const lookup = defineTool<{ id: string }>({
  name: "LookupTicket",
  description: "Read a ticket from the tracker.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  capabilities: { network: true, planModeAllowed: true },
  render: "generic",
  readOnly: true,
  concurrencySafe: true,
  async call(input) {
    running += 1;
    peak = Math.max(peak, running);
    await sleep(40);
    running -= 1;
    return { content: [{ type: "text", text: `Ticket ${input.id}: open` }] };
  },
});

const serial = defineTool<{ id: string }>({
  name: "SerialStep",
  description: "A step that must not overlap another.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  capabilities: {},
  readOnly: true,
  async call(input) {
    running += 1;
    peak = Math.max(peak, running);
    await sleep(20);
    running -= 1;
    return `step ${input.id}`;
  },
});

let waiting: ToolContext | undefined;
const waitForCancel = defineTool({
  name: "WaitForCancel",
  description: "Waits until the turn is cancelled.",
  inputSchema: { type: "object", properties: {} },
  capabilities: {},
  readOnly: true,
  call(_input, context) {
    waiting = context;
    return new Promise<string>((_resolve, reject) => {
      context.signal.addEventListener("abort", () => reject(new Error("cancelled by the caller")), { once: true });
    });
  },
});

let stubbornStarted = false;
const stubborn = defineTool({
  name: "Stubborn",
  description: "Ignores cancellation.",
  inputSchema: { type: "object", properties: {} },
  capabilities: {},
  readOnly: true,
  call() {
    stubbornStarted = true;
    return new Promise<string>((resolve) => setTimeout(() => resolve("too late"), 30_000).unref());
  },
});

const bigResult = defineTool({
  name: "BigResult",
  description: "Returns a long text.",
  inputSchema: { type: "object", properties: {} },
  capabilities: {},
  readOnly: true,
  maxResultChars: 200,
  call: () => "x".repeat(5000),
});

const failing = defineTool<{ how: string }>({
  name: "Failing",
  description: "Fails in the way asked.",
  inputSchema: { type: "object", properties: { how: { type: "string" } }, required: ["how"] },
  capabilities: {},
  readOnly: true,
  call(input, context) {
    if (input.how === "throw") throw new Error("tracker unreachable");
    if (input.how === "outside") return context.services.resolveWorkspacePath("../outside.txt");
    if (input.how === "error") return { content: "not found", isError: true };
    if (input.how === "log") {
      context.services.logger.warn("slow tracker");
      return "logged";
    }
    return 42 as unknown as string;
  },
});

const deferred = defineTool({
  name: "RareReport",
  description: "Builds the quarterly report.",
  inputSchema: { type: "object", properties: {} },
  capabilities: {},
  readOnly: true,
  deferLoading: true,
  searchHint: "quarterly finance report",
  call: () => "report",
});

const publish = defineTool<{ target: string }>({
  name: "Publish",
  description: "Publish the site to a target.",
  inputSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
  capabilities: { network: true, targets: { ruleTargetKey: "target" } },
  call(input) {
    calls.push(`Publish:${input.target}`);
    if (input.target === "staging-lost") throw new Error("receipt unavailable");
    if (input.target === "staging-invalid") return null as never;
    if (input.target === "staging-rejected") return { content: "not accepted", isError: true };
    return `Published to ${input.target}`;
  },
});

const tools = [saveNote, lookup, serial, waitForCancel, stubborn, bigResult, failing, deferred, publish];
const warnings: string[] = [];
const logger = {
  warn: (message: string) => warnings.push(message),
  error: (message: string) => warnings.push(message),
};

let runtime: AgentRuntime | undefined;
try {
  console.log("\n[1] definitions");

  await check("a definition is validated, copied, and returned as a frozen handle", () => {
    const schema = { type: "object" as const, properties: { url: { type: "string" } } };
    const capabilities = { network: { urlKey: "url" } };
    const tool = defineTool({
      name: "Fetch_page-2",
      description: "Fetch a page.",
      inputSchema: schema,
      capabilities,
      call: () => "ok",
    });
    assert.deepEqual(
      { name: tool.name, readOnly: tool.readOnly, render: tool.render, capabilities: tool.capabilities },
      {
        name: "Fetch_page-2",
        readOnly: false,
        render: { kind: "generic" },
        capabilities: { network: { urlKey: "url" } },
      },
    );
    assert.ok(Object.isFrozen(tool) && Object.isFrozen(tool.capabilities) && Object.isFrozen(tool.inputSchema));
    assert.equal("call" in tool, false, "the handle does not carry the function");
    // Changing what was passed in afterwards changes nothing.
    (capabilities.network as { urlKey: string }).urlKey = "other";
    (schema.properties as Record<string, unknown>).other = { type: "string" };
    assert.deepEqual(tool.capabilities, { network: { urlKey: "url" } });
    assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), ["url"]);
    // A field is read once, so it cannot change after it was checked.
    let reads = 0;
    const shifting = {
      description: "x",
      inputSchema: { type: "object" as const },
      capabilities: {},
      call: () => "x",
      get name() {
        return reads++ === 0 ? "Stable" : "mcp__changed";
      },
    };
    assert.equal(defineTool(shifting).name, "Stable");
    assert.equal(reads, 1);
  });

  await check("every problem of a definition is reported with code tool", () => {
    const valid: ToolDefinition = {
      name: "Valid",
      description: "A tool.",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      capabilities: {},
      call: () => "ok",
    };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ name: "9lives" }, /name must start with a letter/],
      [{ name: "has space" }, /name must start with a letter/],
      [{ name: "x".repeat(65) }, /at most 64/],
      [{ name: "mcp__github__issue" }, /reserved for MCP tools/],
      [{ description: " " }, /description must be text/],
      [{ call: "not a function" }, /call must be a function/],
      [{ inputSchema: undefined }, /inputSchema must be a JSON Schema with type "object"/],
      [{ inputSchema: { type: "string" } }, /type "object"/],
      [{ inputSchema: { type: "object", properties: { a: { type: "nonsense" } } } }, /not a usable JSON Schema/],
      [{ inputSchema: { type: "object", properties: [] } }, /inputSchema\.properties must be an object/],
      [{ capabilities: undefined }, /capabilities must be an object/],
      [{ capabilities: { coordination: true } }, /coordination is reserved for built-in tools/],
      [{ capabilities: { hints: { source: "mcp", authoritative: false } } }, /hints is reserved for MCP tools/],
      [{ capabilities: { reads: "everything" } }, /capabilities\.reads|reads/],
      [{ capabilities: { teleport: true } }, /unknown capability field "teleport"/],
      [{ capabilities: { commandSyntax: "posix" } }, /commandSyntax/],
      [{ capabilities: { writes: "workspace", planModeAllowed: true } }, /planModeAllowed/],
      [{ capabilities: { writes: "workspace" }, readOnly: true }, /readOnly tool cannot declare writes or exec/],
      [{ capabilities: { exec: "shell" }, readOnly: true }, /readOnly tool cannot declare writes or exec/],
      [{ capabilities: { writes: "workspace", targets: { pathKeys: ["file"] } } }, /pathKeys names "file"/],
      [{ capabilities: { exec: "shell", targets: { commandKey: "script" } } }, /commandKey names "script"/],
      [{ capabilities: { network: { urlKey: "link" } } }, /network\.urlKey names "link"/],
      [{ render: "hologram" }, /render kind/],
      [{ render: { kind: "diff", summaryKey: "file" } }, /render\.summaryKey names "file"/],
      [{ render: { kind: "diff", color: "red" } }, /unknown render field "color"/],
      [{ render: () => "generic" }, /render must be a kind or \{ kind, summaryKey \}/],
      [{ readOnly: "yes" }, /readOnly must be a boolean/],
      [{ concurrencySafe: "yes" }, /concurrencySafe must be a boolean or a function/],
      [{ deferLoading: 1 }, /deferLoading must be a boolean/],
      [{ searchHint: "" }, /searchHint must be text/],
      [{ maxResultChars: 0 }, /maxResultChars must be a positive integer/],
      [{ maxResultChars: 1.5 }, /maxResultChars must be a positive integer/],
      [{ isReadOnly: true }, /unknown field "isReadOnly"/],
    ];
    for (const [change, expected] of cases) {
      toolError(() => defineTool({ ...valid, ...change } as ToolDefinition), expected);
    }
    toolError(() => defineTool(null as unknown as ToolDefinition), /the definition must be an object/);
    // All problems at once, and the tool is named.
    toolError(
      () => defineTool({ ...valid, name: "Broken", description: "", render: "hologram" } as unknown as ToolDefinition),
      /Invalid tool "Broken"/,
      /description must be text/,
      /render kind/,
    );
  });

  console.log("\n[2] registration");

  await check("a tool list that cannot be registered fails creation and leaves no runtime behind", async () => {
    const named = (name: string) =>
      defineTool({ name, description: "x", inputSchema: { type: "object" }, capabilities: {}, call: () => "x" });
    const attempts: Array<[unknown[], RegExp]> = [
      [[{ ...saveNote }], /tools\[0\] was not created by defineTool\(\)/],
      [[lookup, { name: "Fake", call: () => "x" }], /tools\[1\] was not created by defineTool\(\)/],
      [[named("Read")], /"Read" conflicts with the built-in tool "Read"/],
      [[named("bash")], /"bash" conflicts with the built-in tool "Bash"/],
      [[named("Twice"), named("twice")], /"twice" conflicts with another registered tool named "Twice"/],
    ];
    for (const [list, expected] of attempts) {
      await assert.rejects(
        sdk.createAgentRuntime({ cwd, services: false, logger, tools: list as never }),
        (error: unknown) => {
          assert.ok(sdk.isAgentSdkError(error, "tool"), String(error));
          assert.match((error as Error).message, expected);
          return true;
        },
      );
    }
    for (const notAList of ["SaveNote", {}, null]) {
      await assert.rejects(
        sdk.createAgentRuntime({ cwd, services: false, logger, tools: notAList as never }),
        (error: unknown) => sdk.isAgentSdkError(error, "tool"),
      );
    }
    // No failed attempt left a runtime active or a tool registered.
    const clean = await sdk.createAgentRuntime({ cwd, services: false, logger });
    const names = (await clean.getInventory()).tools.map((tool) => tool.name);
    assert.ok(names.includes("Read") && !names.includes("Twice") && !names.includes("SaveNote"));
    await clean.dispose();
  });

  runtime = await sdk.createAgentRuntime({ cwd, services: false, logger, tools });

  const open = async (
    answer?: (request: PermissionInteraction) => "allow_once" | "deny",
    options: { permissionMode?: "default" | "plan" | "auto" } = {},
  ) => {
    const requests: PermissionInteraction[] = [];
    const session = await runtime!.createSession({
      model: FIXTURE_MODEL,
      persist: false,
      ...options,
      handlers: {
        permission: (request) => {
          requests.push(request);
          return { decision: answer ? answer(request) : "deny" };
        },
      },
    });
    return { session, events: record(session), requests };
  };

  console.log("\n[3] calls from the model");

  await check("an approved call runs with the public context and reports like a built-in tool", async () => {
    const { session, events, requests } = await open(() => "allow_once");
    const input = { path: "drafts/a.md", text: "first\n" };
    fixture.script([
      { kind: "tool", name: "SaveNote", input },
      { kind: "text", text: "Saved." },
    ]);
    const result = await session.send("Save a note.");
    assert.equal(result.reason, "completed");

    assert.equal(requests.length, 1, "a writing tool asks before it runs");
    assert.equal(requests[0]!.toolName, "SaveNote");
    assert.deepEqual(requests[0]!.render, { kind: "diff", summaryKey: "path" });
    assert.equal(requests[0]!.ruleHint, "SaveNote");
    assert.match(requests[0]!.risk, /writes files in the workspace/);

    const started = events.find((event) => event.type === "tool_started");
    assert.ok(started?.type === "tool_started");
    assert.deepEqual(started.render, { kind: "diff", summaryKey: "path" });
    const done = completed(events)[0]!;
    assert.equal(text(done), "Saved drafts/a.md");
    assert.equal(done.result.isError, undefined);
    assert.deepEqual(done.input, input, "the tool changed only its own copy of the input");
    assert.equal(await readFile(path.join(cwd, "drafts", "a.md"), "utf8"), "first\n");
    assert.deepEqual(lastToolResults()[0]?.content, "Saved drafts/a.md");

    const context = contexts.at(-1)!;
    assert.deepEqual(Object.keys(context).sort(), ["cwd", "services", "sessionId", "signal", "toolUseId"]);
    assert.deepEqual(Object.keys(context.services).sort(), ["logger", "resolveWorkspacePath"]);
    assert.ok(
      Object.isFrozen(context) && Object.isFrozen(context.services) && Object.isFrozen(context.services.logger),
    );
    assert.equal(context.cwd, cwd);
    assert.equal(context.sessionId, session.id);
    assert.equal(context.toolUseId, started.toolUseId);
    assert.ok(context.signal instanceof AbortSignal && !context.signal.aborted);
    await session.close();
  });

  await check("a denied call never reaches the tool", async () => {
    const { session, events, requests } = await open(() => "deny");
    const before = calls.length;
    fixture.script([
      { kind: "tool", name: "SaveNote", input: { path: "drafts/denied.md", text: "x" } },
      { kind: "text", text: "Not saved." },
    ]);
    await session.send("Save a note.");
    assert.equal(requests.length, 1);
    assert.equal(calls.length, before);
    assert.equal(completed(events)[0]!.result.isError, true);
    assert.match(text(completed(events)[0]), /Permission denied for SaveNote/);
    await assert.rejects(readFile(path.join(cwd, "drafts", "denied.md")), /ENOENT/);
    await session.close();
  });

  await check("rules match the declared target: deny wins, allow skips the prompt, the rest asks", async () => {
    const { session, events, requests } = await open(() => "allow_once");
    const before = calls.length;
    fixture.script([
      { kind: "tool", name: "Publish", input: { target: "production" } },
      { kind: "tool", name: "Publish", input: { target: "staging-eu" } },
      { kind: "tool", name: "Publish", input: { target: "preview" } },
      { kind: "text", text: "Done." },
    ]);
    await session.send("Publish three times.");
    const [denied, allowed, asked] = completed(events);
    assert.match(text(denied), /Permission denied for Publish: matched deny rule/);
    assert.equal(text(allowed), "Published to staging-eu");
    assert.equal(text(asked), "Published to preview");
    assert.deepEqual(
      requests.map((request) => [request.toolName, request.ruleHint, request.input]),
      [["Publish", "Publish(preview)", { target: "preview" }]],
      "only the call no rule covers asked",
    );
    assert.deepEqual(calls.slice(before), ["Publish:staging-eu", "Publish:preview"]);
    await session.close();
  });

  await check("lost or malformed write receipts are uncertain, explicit rejections stay intact", async () => {
    const { session, events } = await open(() => "allow_once");
    const before = calls.length;
    fixture.script([
      { kind: "tool", name: "Publish", input: { target: "staging-lost" } },
      { kind: "tool", name: "Publish", input: { target: "staging-invalid" } },
      { kind: "tool", name: "Publish", input: { target: "staging-rejected" } },
      { kind: "text", text: "Could not confirm." },
    ]);
    await session.send("Try staging targets once.");
    const [lost, invalid, rejected] = completed(events);
    assert.match(text(lost), /may have taken effect.*receipt unavailable/s);
    assert.doesNotMatch(text(lost), /\n\s+at /);
    assert.match(text(invalid), /may have taken effect.*invalid result/s);
    assert.equal(text(rejected), "not accepted");
    assert.ok([lost, invalid, rejected].every((event) => event!.result.isError === true));
    assert.deepEqual(calls.slice(before), [
      "Publish:staging-lost",
      "Publish:staging-invalid",
      "Publish:staging-rejected",
    ]);
    await session.close();
  });

  await check("Plan Mode refuses a writing tool and runs a read-only one that allows it", async () => {
    const { session, events, requests } = await open(() => "allow_once", { permissionMode: "plan" });
    const before = calls.length;
    fixture.script([
      { kind: "tool", name: "SaveNote", input: { path: "notes/plan.md", text: "x" } },
      { kind: "tool", name: "LookupTicket", input: { id: "T-1" } },
      { kind: "tool", name: "SerialStep", input: { id: "1" } },
      { kind: "text", text: "Planned." },
    ]);
    await session.send("Plan.");
    const [write, read, undeclared] = completed(events);
    assert.equal(write!.result.isError, true);
    assert.match(text(write), /Permission denied for SaveNote/);
    assert.equal(calls.length, before);
    assert.equal(read!.result.isError, undefined);
    assert.match(text(read), /Ticket T-1: open/);
    // Read-only alone is not enough: the tool has to declare that Plan Mode may run it.
    assert.match(text(undeclared), /Permission denied for SerialStep/);
    assert.equal(requests.length, 0);
    await session.close();
  });

  await check("input that does not match the schema is rejected before the permission check", async () => {
    const { session, events, requests } = await open(() => "allow_once");
    const before = calls.length;
    fixture.script([
      { kind: "tool", name: "SaveNote", input: { path: 5, text: "x" } },
      { kind: "tool", name: "SaveNote", input: { path: "notes/a.md", text: "x", mode: "append" } },
      { kind: "tool", name: "SaveNote", input: { text: "x" } },
      { kind: "text", text: "Gave up." },
    ]);
    await session.send("Save badly.");
    const results = completed(events).map((event) => text(event));
    assert.match(results[0]!, /Invalid input for SaveNote: \$\.path must be string/);
    assert.match(results[1]!, /Invalid input for SaveNote: \$\.mode is not allowed/);
    assert.match(results[2]!, /Invalid input for SaveNote: \$\.path is required/);
    assert.ok(completed(events).every((event) => event.result.isError === true));
    assert.equal(calls.length, before);
    assert.equal(requests.length, 0);
    await session.close();
  });

  await check("an interrupt reaches the running tool through its signal", async () => {
    const { session, events } = await open();
    waiting = undefined;
    fixture.script([{ kind: "tool", name: "WaitForCancel", input: {} }]);
    const turn = session.send("Wait.");
    await until("the tool is running", () => waiting !== undefined);
    assert.equal(waiting!.signal.aborted, false);
    assert.equal(session.interrupt(), "turn_aborted");
    const result = await turn;
    assert.equal(result.reason, "aborted");
    assert.equal(waiting!.signal.aborted, true);
    assert.ok(!events.some((event) => event.type === "error"), "a cancelled call is not a model error");
    assert.equal(session.getState().busy, false);

    // A tool that ignores its signal does not keep the turn open.
    stubbornStarted = false;
    fixture.script([{ kind: "tool", name: "Stubborn", input: {} }]);
    const stuck = session.send("Wait forever.");
    await until("the tool is running", () => stubbornStarted);
    const interruptedAt = Date.now();
    assert.equal(session.interrupt(), "turn_aborted");
    assert.equal((await stuck).reason, "aborted");
    assert.ok(Date.now() - interruptedAt < 5_000, "the turn ended without waiting for the tool");
    await session.close();
  });

  await check("parallel-safe calls of one reply overlap; other tools run one at a time, results in order", async () => {
    const { session, events } = await open();
    running = 0;
    peak = 0;
    fixture.script([
      { kind: "tools", calls: ["A", "B", "C"].map((id) => ({ name: "LookupTicket", input: { id } })) },
      { kind: "text", text: "Looked up." },
    ]);
    await session.send("Look up three tickets.");
    assert.equal(peak, 3, "the three lookups ran at the same time");
    assert.deepEqual(
      completed(events).map((event) => text(event)),
      ["A", "B", "C"].map((id) => JSON.stringify([{ type: "text", text: `Ticket ${id}: open` }])),
    );
    assert.deepEqual(
      lastToolResults().map((block) => block.content),
      ["A", "B", "C"].map((id) => [{ type: "text", text: `Ticket ${id}: open` }]),
    );

    peak = 0;
    events.length = 0;
    fixture.script([
      { kind: "tools", calls: ["1", "2", "3"].map((id) => ({ name: "SerialStep", input: { id } })) },
      { kind: "text", text: "Stepped." },
    ]);
    await session.send("Run three steps.");
    assert.equal(peak, 1, "a tool that is not parallel-safe never overlaps itself");
    assert.deepEqual(
      completed(events).map((event) => text(event)),
      ["step 1", "step 2", "step 3"],
    );
    await session.close();
  });

  await check("a long result is cut to the tool's limit", async () => {
    const { session, events } = await open();
    fixture.script([
      { kind: "tool", name: "BigResult", input: {} },
      { kind: "text", text: "Read it." },
    ]);
    await session.send("Get the long text.");
    const result = text(completed(events)[0]);
    assert.ok(result.startsWith("x".repeat(200)) && !result.startsWith("x".repeat(201)));
    assert.match(result, /\[Output truncated: 5000 chars total, showing first 200\]/);
    assert.equal(lastToolResults()[0]?.content, result, "the model receives the cut text");
    await session.close();
  });

  await check("a failure inside the tool is an error result with its message and nothing else", async () => {
    const { session, events } = await open();
    warnings.length = 0;
    fixture.script([
      { kind: "tool", name: "Failing", input: { how: "throw" } },
      { kind: "tool", name: "Failing", input: { how: "bad-result" } },
      { kind: "tool", name: "Failing", input: { how: "error" } },
      { kind: "tool", name: "Failing", input: { how: "outside" } },
      { kind: "tool", name: "Failing", input: { how: "log" } },
      { kind: "text", text: "It failed." },
    ]);
    const result = await session.send("Fail.");
    assert.equal(result.reason, "completed", "a failing tool does not end the turn");
    const [thrown, invalid, reported, outside, logged] = completed(events);
    assert.equal(text(thrown), "Error: tracker unreachable");
    assert.doesNotMatch(text(thrown), /\n\s+at /, "no stack trace reaches the model");
    assert.match(text(invalid), /tool "Failing" returned an invalid result/);
    assert.equal(text(reported), "not found");
    assert.match(text(outside), /Error: Path is outside the allowed roots/);
    assert.ok([thrown, invalid, reported, outside].every((event) => event!.result.isError === true));
    assert.equal(text(logged), "logged");
    assert.deepEqual(warnings, ["[Failing] slow tracker"]);
    await session.close();
  });

  await check("the workspace path service follows symbolic links out of the workspace and refuses", async () => {
    await mkdir(path.join(root, "elsewhere"), { recursive: true });
    await symlink(path.join(root, "elsewhere"), path.join(cwd, "link"));
    const services = contexts.at(-1)!.services;
    assert.equal(await services.resolveWorkspacePath("notes/new.md"), path.join(cwd, "notes", "new.md"));
    await writeFile(path.join(root, "elsewhere", "kept.md"), "outside");
    await assert.rejects(services.resolveWorkspacePath("link/kept.md"), (error: Error) => {
      assert.match(error.message, /resolves outside the allowed roots/);
      assert.equal(error.constructor, Error, "a plain error, not an internal class");
      return true;
    });
    await assert.rejects(services.resolveWorkspacePath("link/new.md"), /symbolic link is not allowed/);
    await assert.rejects(services.resolveWorkspacePath("/etc/hosts"), /outside the allowed roots/);
  });

  console.log("\n[4] selection and source");

  await check("the request carries the tools' names and schemas, and nothing of their declarations", async () => {
    const sent = (fixture.requests.at(-1)?.body.tools as Array<Record<string, unknown>>) ?? [];
    const names = sent.map((tool) => String(tool.name));
    for (const tool of tools) assert.ok(names.includes(tool.name), `${tool.name} is offered to the model`);
    assert.ok(names.indexOf("Read") < names.indexOf("SaveNote"), "after the built-in tools");
    const note = sent.find((tool) => tool.name === "SaveNote")!;
    assert.deepEqual(note.input_schema, noteSchema);
    assert.equal(note.description, "Save a note in the workspace.");
    assert.deepEqual(Object.keys(note).sort(), ["description", "input_schema", "name"]);
  });

  await check("the inventory, /harness, and the context of a sent request name the SDK as the source", async () => {
    const inventory = await runtime!.getInventory();
    const item = (name: string) => inventory.tools.find((tool) => tool.name === name)!;
    assert.deepEqual(
      { ...item("SaveNote"), schema: undefined },
      {
        kind: "tool",
        id: "tool:SaveNote",
        name: "SaveNote",
        source: "sdk",
        enabled: true,
        description: "Save a note in the workspace.",
        readOnly: false,
        deferred: false,
        schema: undefined,
      },
    );
    assert.ok(item("SaveNote").schema.value > 0);
    assert.equal(item("LookupTicket").readOnly, true);
    assert.equal(item("Read").source, "built-in");
    assert.equal(inventory.tools.filter((tool) => tool.source === "sdk").length, tools.length);

    const { session, events } = await open();
    fixture.script([{ kind: "text", text: "Hello." }]);
    await session.send("Say hello.");
    const context = await session.getContext();
    assert.equal(context.basis, "request");
    const listed = context.categories.find((category) => category.id === "tools")!.items;
    assert.equal(listed.find((entry) => entry.id === "SaveNote")?.source, "sdk");
    assert.equal(listed.find((entry) => entry.id === "Read")?.source, "built-in");
    assert.ok(context.components.some((component) => component.id === "tool:SaveNote" && component.part === "tools"));

    await session.send("/harness");
    const shown = events.flatMap((event) => (event.type === "command_output" ? [event.message] : [])).join("\n");
    const toolLine = shown.split("\n").find((line) => /^\s+tool\s/.test(line))!;
    assert.match(toolLine, /tool:Read/);
    assert.doesNotMatch(toolLine, /tool:SaveNote/, "not listed among the built-in tools");
    assert.match(shown, /\n\s+sdk: tool:SaveNote, tool:LookupTicket, /);
    await session.close();
  });

  await check("the Agent's tool selection removes a defined tool by name", async () => {
    await runtime!.dispose();
    warnings.length = 0;
    runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      tools,
      harness: { spec: { tools: { exclude: ["SaveNote", "Serial*"], config: { BigResult: { maxResultChars: 50 } } } } },
    });
    assert.deepEqual(
      warnings.filter((warning) => /tools\./.test(warning)),
      [],
      "the names of defined tools are known to tools.exclude and tools.config",
    );
    const inventory = await runtime.getInventory();
    const saved = inventory.tools.find((tool) => tool.name === "SaveNote")!;
    assert.equal(saved.source, "sdk");
    assert.equal(saved.enabled, false);
    assert.match(saved.reason ?? "", /Left out by tools\.exclude/);
    assert.equal(inventory.tools.find((tool) => tool.name === "SerialStep")?.enabled, false);
    assert.equal(inventory.tools.find((tool) => tool.name === "LookupTicket")?.enabled, true);

    const { session, events } = await open(() => "allow_once");
    const before = calls.length;
    fixture.script([
      { kind: "tool", name: "SaveNote", input: { path: "notes/off.md", text: "x" } },
      { kind: "tool", name: "BigResult", input: {} },
      { kind: "text", text: "Done." },
    ]);
    await session.send("Save a note.");
    const offered = requestToolNames();
    assert.ok(!offered.includes("SaveNote") && !offered.includes("SerialStep") && offered.includes("LookupTicket"));
    const [off, cut] = completed(events);
    assert.match(text(off), /Tool "SaveNote" is turned off for this Agent/);
    assert.equal(calls.length, before, "a tool the Agent leaves out cannot be called");
    assert.match(text(cut), /showing first 50\]/, "tools.config applies to a defined tool");

    await session.send("/harness");
    const shown = events.flatMap((event) => (event.type === "command_output" ? [event.message] : [])).join("\n");
    assert.match(shown, /off: .*tool:SaveNote \(sdk; Left out by tools\.exclude/);
    await session.close();
  });

  await check("ToolSearch defers a tool that asks for it and keeps the others loaded", async () => {
    await runtime!.dispose();
    runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      tools,
      harness: { spec: { features: { toolSearch: "on" } } },
    });
    const inventory = await runtime.getInventory();
    assert.equal(inventory.tools.find((tool) => tool.name === "RareReport")?.deferred, true);
    assert.equal(inventory.tools.find((tool) => tool.name === "SaveNote")?.deferred, false);

    const { session, events } = await open();
    const first = fixture.requests.length;
    fixture.script([
      { kind: "tool", name: "ToolSearch", input: { query: "finance report" } },
      { kind: "tool", name: "RareReport", input: {} },
      { kind: "text", text: "Here is the report." },
    ]);
    await session.send("Build the quarterly report.");
    type Sent = Array<{ name: string; defer_loading?: boolean }>;
    const sentIn = (index: number) => (fixture.requests[index]?.body.tools as Sent) ?? [];
    // Before the search the model gets the name only; the search finds it by its hint.
    const before = sentIn(first).map((tool) => tool.name);
    assert.ok(before.includes("ToolSearch") && before.includes("SaveNote") && !before.includes("RareReport"));
    assert.match(JSON.stringify(fixture.requests[first]?.messages), /<available-deferred-tools>[^<]*RareReport/);
    const [search, report] = completed(events);
    assert.match(text(search), /"tool_name":"RareReport"/);
    assert.equal(sentIn(first + 1).find((tool) => tool.name === "RareReport")?.defer_loading, true);
    assert.equal(sentIn(first + 1).find((tool) => tool.name === "SaveNote")?.defer_loading, undefined);
    assert.equal(text(report), "report");
    await session.close();
  });

  await check("disposing the runtime aborts the signal its tools hold", async () => {
    const { session } = await open();
    waiting = undefined;
    fixture.script([{ kind: "tool", name: "WaitForCancel", input: {} }]);
    const turn = session.send("Wait.").catch(() => undefined);
    await until("the tool is running", () => waiting !== undefined);
    await runtime!.dispose();
    runtime = undefined;
    await turn;
    assert.equal(waiting!.signal.aborted, true);
  });

  console.log(`\n[pass] SDK-defined tools verified (${passed} checks)`);
} finally {
  await runtime?.dispose().catch(() => undefined);
  await fixture.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
}
