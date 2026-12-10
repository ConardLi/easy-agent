/**
 * SDK-defined prompt sections and context sources (`definePromptSection`,
 * `defineContextSource`, `createAgentRuntime({ promptSections, contextSources })`).
 *
 * Drives real Agent turns against the scripted Anthropic fixture and checks:
 *   - definition validation and registration errors (duplicate names,
 *     reserved names, unknown `after`, `after` cycles): nothing is registered;
 *   - placement by `after`, and the Agent's `prompt.sections` turning a
 *     section off, replacing its text, or moving it;
 *   - session and per-turn evaluation: per-turn changes reach the model as a
 *     context update and leave the cached system prompt unchanged; /clear and
 *     resume evaluate again;
 *   - a function that throws, returns no text, runs past its time limit, or
 *     is cancelled leaves its section out; text over the budget is cut;
 *   - what the fixture received reconciles with the request record, the
 *     context breakdown, the inventory, `/harness`, and `diffHarness` with a
 *     prompt, none of which evaluates a section again;
 *   - the default request is unchanged when no section is defined.
 *
 * Run: node --import tsx src/scripts/test-sdk-prompt-sections.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-sdk-prompt-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);
await writeFile(path.join(cwd, "AGENT.md"), "# Project rules\n\nUse tabs.\n");

const { createAnthropicFixture, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const { definePromptSection, defineContextSource } = await import("../sdk/experimental.js");
const { CONTEXT_UPDATE_MARKER } = await import("../constants/systemPromptMarkers.js");
const { getLatestMainRequest } = await import("../trace/requestTrace.js");
const { runInScopeOf } = await import("../sdk/session.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentSession = import("../sdk/index.js").AgentSession;
type SessionEvent = import("../sdk/index.js").SessionEvent;
type PromptSectionContext = import("../sdk/experimental.js").PromptSectionContext;
type PromptSectionDefinition = import("../sdk/experimental.js").PromptSectionDefinition;
type ContextSourceDefinition = import("../sdk/experimental.js").ContextSourceDefinition;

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

function promptError(fn: () => unknown, ...fragments: RegExp[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(sdk.isAgentSdkError(error, "prompt"), `expected code "prompt", got ${String(error)}`);
    for (const fragment of fragments) assert.match((error as Error).message, fragment);
    return true;
  });
}

async function rejectsPrompt(promise: Promise<unknown>, ...fragments: RegExp[]): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(sdk.isAgentSdkError(error, "prompt"), `expected code "prompt", got ${String(error)}`);
    for (const fragment of fragments) assert.match((error as Error).message, fragment);
    return true;
  });
}

/** The system prompt text of a request the fixture received, cache markers dropped. */
function systemText(index = -1): string {
  const system = fixture.requests.at(index)?.system;
  if (typeof system === "string") return system;
  return ((system as Array<{ text: string }>) ?? []).map((block) => block.text).join("\n\n");
}

/** The dynamic block of a system prompt, between its markers. */
function dynamicBlock(text: string): string {
  return text.slice(text.indexOf("<SYSTEM_DYNAMIC_CONTEXT>"), text.indexOf("</SYSTEM_DYNAMIC_CONTEXT>"));
}

function lastUserText(index = -1): string {
  const messages = (fixture.requests.at(index)?.messages ?? []) as Array<{ role: string; content: unknown }>;
  return JSON.stringify(messages.filter((message) => message.role === "user"));
}

function record(session: AgentSession): SessionEvent[] {
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

const commandOutput = (events: SessionEvent[]): string =>
  events.flatMap((event) => (event.type === "command_output" ? [event.message] : [])).join("\n");

// ─── Sections under test ────────────────────────────────────────────────────

const calls = { policy: 0, ticket: 0, clock: 0, flaky: 0 };
const contexts: PromptSectionContext[] = [];
let ticket = "TICKET-1: open";
let clock = 1;

const policy = definePromptSection({
  name: "release_policy",
  title: "Release policy",
  description: "How releases are cut.",
  after: "environment",
  text: () => {
    calls.policy += 1;
    return "Release only from the main branch.";
  },
});
const staticRule = definePromptSection({
  name: "style_rule",
  after: "instructions",
  text: "Answer in short sentences.",
});
const ticketSource = defineContextSource({
  name: "ticket",
  title: "Current ticket",
  after: "release_policy",
  load(context) {
    calls.ticket += 1;
    contexts.push(context);
    return ticket;
  },
});
const clockSource = defineContextSource({
  name: "clock",
  title: "Build clock",
  evaluation: "turn",
  load(context) {
    calls.clock += 1;
    contexts.push(context);
    return `tick ${clock}`;
  },
});

const warnings: string[] = [];
const logger = {
  warn: (message: string) => warnings.push(message),
  error: (message: string) => warnings.push(message),
};

let runtime: AgentRuntime | undefined;
try {
  console.log("\n[1] definitions");

  await check("a definition is validated, copied, and returned as a frozen handle", () => {
    const definition: PromptSectionDefinition = {
      name: "Team-notes_2",
      description: "  Notes\n for the team. ",
      text: "  Be kind.  ",
    };
    const section = definePromptSection(definition);
    assert.deepEqual(
      { ...section },
      {
        kind: "prompt_section",
        name: "Team-notes_2",
        title: "Team-notes_2",
        description: "Notes for the team.",
        evaluation: "session",
        maxChars: 4000,
        timeoutMs: 5000,
        text: "Be kind.",
      },
    );
    assert.ok(Object.isFrozen(section));
    definition.text = "changed";
    assert.equal(section.text, "Be kind.");
    const source = defineContextSource({ name: "src", load: () => "x" });
    assert.equal(source.kind, "context_source");
    assert.equal("load" in source, false, "the handle does not carry the function");
    // A field is read once, so it cannot change after it was checked.
    let reads = 0;
    const shifting = {
      text: "x",
      get name() {
        return reads++ === 0 ? "stable" : "environment";
      },
    };
    assert.equal(definePromptSection(shifting).name, "stable");
    assert.equal(reads, 1);
  });

  await check("every problem of a definition is reported with code prompt", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ name: "9lives" }, /name must start with a letter/],
      [{ name: "has space" }, /name must start with a letter/],
      [{ name: "x".repeat(65) }, /at most 64/],
      [{ name: "environment" }, /reserved for a built-in section/],
      [{ name: "Agent_MD" }, /reserved for a built-in section/],
      [{ name: "git_status" }, /reserved for a built-in section/],
      [{ name: "identity" }, /reserved/],
      [{ title: "" }, /title must be text/],
      [{ description: 3 }, /description must be text/],
      [{ after: "not a name!" }, /after must name a section/],
      [{ after: "identity" }, /after cannot name "identity"/],
      [{ name: "loop", after: "loop" }, /after names the section itself/],
      [{ evaluation: "always" }, /evaluation must be "session" or "turn"/],
      [{ maxChars: 0 }, /maxChars must be an integer/],
      [{ maxChars: 10 }, /maxChars must be an integer/],
      [{ maxChars: 1_000_000 }, /maxChars must be an integer/],
      [{ timeoutMs: 0 }, /timeoutMs must be an integer/],
      [{ timeoutMs: 1.5 }, /timeoutMs must be an integer/],
      [{ text: "  " }, /text must not be empty/],
      [{ text: 42 }, /text must be text or a function/],
      [{ text: "x".repeat(100), maxChars: 50 }, /more than maxChars/],
      [{ text: "fixed", evaluation: "turn" }, /fixed text cannot be evaluated every turn/],
      [{ load: () => "x" }, /unknown field "load"/],
    ];
    for (const [change, expected] of cases) {
      promptError(
        () => definePromptSection({ name: "valid", text: "x", ...change } as PromptSectionDefinition),
        expected,
      );
    }
    promptError(
      () => defineContextSource({ name: "src", text: "x" } as unknown as ContextSourceDefinition),
      /load must be a function/,
      /unknown field "text"/,
    );
    promptError(
      () => definePromptSection(null as unknown as PromptSectionDefinition),
      /the definition must be an object/,
    );
    promptError(
      () =>
        definePromptSection({ name: "Broken", text: "", evaluation: "never" } as unknown as PromptSectionDefinition),
      /Invalid prompt section "Broken"/,
      /text must not be empty/,
      /evaluation must be/,
    );
  });

  console.log("\n[2] registration");

  await check("a list that cannot be registered fails creation and leaves nothing behind", async () => {
    const section = (name: string, after?: string) =>
      definePromptSection({ name, text: name, ...(after ? { after } : {}) });
    const attempts: Array<[Record<string, unknown>, RegExp]> = [
      [{ promptSections: [{ ...policy }] }, /promptSections\[0\] was not created by definePromptSection\(\)/],
      [{ promptSections: [ticketSource] }, /promptSections\[0\] was not created by definePromptSection\(\)/],
      [{ contextSources: [policy] }, /contextSources\[0\] was not created by defineContextSource\(\)/],
      [{ promptSections: "release_policy" }, /promptSections must be an array/],
      [
        { promptSections: [section("dup"), section("Dup")] },
        /prompt section "Dup": prompt section "dup" has the same name/,
      ],
      [
        {
          promptSections: [section("shared")],
          contextSources: [defineContextSource({ name: "shared", load: () => "" })],
        },
        /context source "shared": prompt section "shared" has the same name/,
      ],
      [{ promptSections: [section("lost", "nowhere")] }, /after names no section: nowhere/],
      [{ promptSections: [section("a", "b"), section("b", "a")] }, /after forms a cycle: a → b → a/],
    ];
    for (const [options, expected] of attempts) {
      await rejectsPrompt(sdk.createAgentRuntime({ cwd, services: false, logger, ...options }), expected);
    }
    // No failed attempt left a runtime active or a section registered.
    const clean = await sdk.createAgentRuntime({ cwd, services: false, logger });
    const inventory = await clean.getInventory();
    assert.equal(inventory.promptSections.filter((item) => item.source === "sdk").length, 0);
    assert.equal(inventory.contextSources.filter((item) => item.source === "sdk").length, 0);
    await clean.dispose();
  });

  await check("without defined sections the request is byte-for-byte the default one", async () => {
    const plain = await sdk.createAgentRuntime({ cwd, services: false, logger });
    const first = await plain.createSession({ model: FIXTURE_MODEL, persist: false });
    fixture.script([{ kind: "text", text: "One." }]);
    await first.send("Hello.");
    const before = fixture.requests.at(-1)!;
    await first.close();
    await plain.dispose();
    // The same runtime again, with an empty list of each.
    const empty = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      promptSections: [],
      contextSources: [],
    });
    const second = await empty.createSession({ model: FIXTURE_MODEL, persist: false });
    fixture.script([{ kind: "text", text: "One." }]);
    await second.send("Hello.");
    const after = fixture.requests.at(-1)!;
    assert.deepEqual(after.system, before.system);
    assert.deepEqual(after.body.tools, before.body.tools);
    await second.close();
    await empty.dispose();
  });

  runtime = await sdk.createAgentRuntime({
    cwd,
    services: false,
    logger,
    promptSections: [policy, staticRule],
    contextSources: [ticketSource, clockSource],
  });
  const open = (options: { persist?: boolean } = {}) =>
    runtime!.createSession({ model: FIXTURE_MODEL, persist: options.persist ?? false });

  console.log("\n[3] the prompt");

  let session: AgentSession;
  await check("showing the context or the inventory before the first turn evaluates nothing", async () => {
    session = await open({ persist: true });
    const context = await session.getContext();
    assert.equal(context.basis, "estimate");
    await runtime!.getInventory();
    assert.deepEqual(calls, { policy: 0, ticket: 0, clock: 0, flaky: 0 });
  });

  await check("sections take their places and the request carries their text", async () => {
    fixture.script([{ kind: "text", text: "Hi." }]);
    await session.send("Hello.");
    assert.deepEqual(
      { policy: calls.policy, ticket: calls.ticket, clock: calls.clock },
      { policy: 1, ticket: 1, clock: 1 },
    );
    const block = dynamicBlock(systemText());
    const at = (text: string) => {
      const index = block.indexOf(text);
      assert.ok(index !== -1, `the dynamic block holds ${JSON.stringify(text)}`);
      return index;
    };
    // instructions → style_rule first; environment → release_policy → ticket; clock last.
    assert.ok(at("Answer in short sentences.") < at("Environment:"));
    assert.ok(at("Environment:") < at("Release only from the main branch."));
    assert.ok(at("Release only from the main branch.") < at("Current ticket:\nTICKET-1: open"));
    assert.ok(at("Current ticket:") < at("Project memory (AGENT.md)"));
    assert.ok(at("Build clock:\ntick 1") > at("Project memory (AGENT.md)"));
    // The function saw the public context only.
    const context = contexts[0]!;
    assert.deepEqual(Object.keys(context).sort(), ["cwd", "evaluation", "rendering", "sessionId", "signal"]);
    assert.equal(context.cwd, cwd);
    assert.equal(context.sessionId, session.id);
    assert.equal(context.rendering, false);
    assert.ok(Object.isFrozen(context));
  });

  await check("the request record and the context breakdown account for each section's bytes", async () => {
    const latest = runInScopeOf(session, () => getLatestMainRequest())!;
    const segments = latest.record.system.segments;
    const byComponent = (id: string) => segments.find((segment) => segment.component === id);
    for (const [id, text] of [
      ["prompt_section:release_policy", "Release only from the main branch."],
      ["prompt_section:style_rule", "Answer in short sentences."],
      ["context_source:ticket", "Current ticket:\nTICKET-1: open"],
      ["context_source:clock", "Build clock:\ntick 1"],
    ] as const) {
      const segment = byComponent(id);
      assert.ok(segment, `the record has a segment for ${id}`);
      // A part counts the blank line that joins it to the next one.
      assert.equal(segment.bytes, Buffer.byteLength(`${text}\n\n`));
    }
    const recorded = segments.reduce((sum, segment) => sum + segment.bytes, 0);
    assert.equal(recorded, Buffer.byteLength(systemText()), "every byte of the system prompt has a component");

    const context = await session.getContext();
    assert.equal(context.basis, "request");
    const system = context.categories.find((category) => category.id === "system")!.items;
    const item = (id: string) => system.find((entry) => entry.id === id);
    assert.deepEqual(
      { label: item("ticket")?.label, source: item("ticket")?.source },
      { label: "Current ticket", source: "sdk" },
    );
    assert.equal(item("release_policy")?.label, "Release policy");
    assert.equal(item("release_policy")?.source, "sdk");
    assert.ok(context.components.some((component) => component.id === "context_source:clock"));
    assert.equal(calls.ticket, 1, "the breakdown did not evaluate a section");
  });

  await check("a per-turn source reports a change in a context update; the system prompt stays cached", async () => {
    const before = systemText();
    clock = 2;
    fixture.script([{ kind: "text", text: "Two." }]);
    await session.send("Again.");
    assert.equal(calls.clock, 2);
    assert.equal(calls.ticket, 1, "a session source is evaluated once");
    assert.equal(systemText(), before, "the system prompt is unchanged");
    const users = lastUserText();
    assert.ok(users.includes(CONTEXT_UPDATE_MARKER));
    assert.match(users, /## Build clock\\nBuild clock:\\ntick 2/);
    // Unchanged text adds no update.
    fixture.script([{ kind: "text", text: "Three." }]);
    const updates = (text: string) => text.split(CONTEXT_UPDATE_MARKER).length - 1;
    const count = updates(lastUserText());
    await session.send("Once more.");
    assert.equal(calls.clock, 3);
    assert.equal(updates(lastUserText()), count, "no new update for the same text");
  });

  await check("/harness and the inventory show the sections with source sdk", async () => {
    const events = record(session);
    await session.send("/harness");
    const shown = commandOutput(events);
    assert.match(shown, /prompt_section\s.*\n\s+sdk: prompt_section:release_policy, prompt_section:style_rule/);
    assert.match(shown, /context_source\s.*\n\s+sdk: context_source:ticket, context_source:clock/);
    const inventory = await runtime!.getInventory();
    const section = inventory.promptSections.find((item) => item.name === "release_policy")!;
    assert.deepEqual(
      { ...section },
      {
        kind: "prompt_section",
        id: "prompt_section:release_policy",
        name: "release_policy",
        enabled: true,
        description: "How releases are cut.",
        source: "sdk",
        block: "dynamic",
        after: "environment",
        evaluation: "session",
        maxChars: 4000,
        specKey: "prompt.sections",
      },
    );
    const source = inventory.contextSources.find((item) => item.name === "clock")!;
    assert.equal(source.source, "sdk");
    assert.equal(source.evaluation, "turn");
    assert.equal(inventory.contextSources.find((item) => item.name === "git_status")?.source, "built-in");
    assert.equal(calls.ticket, 1, "listing did not evaluate a section");
  });

  await check("/clear builds the prompt again and evaluates session sections again", async () => {
    ticket = "TICKET-2: blocked";
    await session.runCommand("clear");
    fixture.script([{ kind: "text", text: "Fresh." }]);
    await session.send("New topic.");
    assert.equal(calls.ticket, 2);
    assert.match(systemText(), /Current ticket:\nTICKET-2: blocked/);
  });

  await check("a resumed session evaluates the sections again", async () => {
    const id = session.id;
    await session.close();
    ticket = "TICKET-3: done";
    const resumed = await runtime!.resumeSession(id);
    fixture.script([{ kind: "text", text: "Back." }]);
    await resumed.send("Continue.");
    assert.equal(calls.ticket, 3);
    assert.match(systemText(), /Current ticket:\nTICKET-3: done/);
    await resumed.close();
  });

  console.log("\n[4] the Agent's prompt.sections");

  await check("the Agent turns a section off, replaces another's text, and moves a third", async () => {
    await runtime!.dispose();
    const counted = { ticket: 0 };
    runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      promptSections: [policy, staticRule],
      contextSources: [
        defineContextSource({
          name: "ticket",
          title: "Current ticket",
          load: () => {
            counted.ticket += 1;
            return "never shown";
          },
        }),
        clockSource,
      ],
      harness: {
        spec: {
          prompt: {
            sections: {
              ticket: false,
              release_policy: { text: "Agent policy text." },
              clock: { after: "instructions" },
            },
          },
        },
      },
    });
    const policyCalls = calls.policy;
    const agentSession = await open();
    const events = record(agentSession);
    fixture.script([{ kind: "text", text: "Ok." }]);
    await agentSession.send("Hello.");
    const block = dynamicBlock(systemText());
    assert.equal(counted.ticket, 0, "a section the Agent turns off is not evaluated");
    assert.equal(calls.policy, policyCalls, "a section the Agent replaces is not evaluated");
    assert.doesNotMatch(block, /Current ticket|never shown|Release only/);
    // Moved from the end to behind `instructions`; behind one section, registration order holds.
    assert.ok(block.indexOf("Answer in short sentences.") < block.indexOf("Build clock:"));
    assert.ok(block.indexOf("Build clock:") < block.indexOf("Environment:"), "clock moved before the environment");
    assert.ok(block.includes("Agent policy text."));
    // The replaced text belongs to the Agent, not the SDK caller.
    const segments = runInScopeOf(agentSession, () => getLatestMainRequest())!.record.system.segments;
    assert.ok(segments.some((segment) => segment.component === "prompt_section:release_policy"));
    await agentSession.send("/harness");
    const shown = commandOutput(events);
    assert.match(shown, /off: [^\n]*context_source:ticket \(sdk; Turned off by prompt\.sections/);
    assert.match(shown, /text: [^\n]*prompt_section:release_policy \(Text from /);
    const inventory = await runtime!.getInventory();
    assert.equal(inventory.contextSources.find((item) => item.name === "ticket")?.enabled, false);
    assert.equal(inventory.contextSources.find((item) => item.name === "clock")?.after, "instructions");
    assert.equal(inventory.promptSections.find((item) => item.name === "release_policy")?.text, "Agent policy text.");
    assert.deepEqual(
      warnings.filter((warning) => /prompt\.sections/.test(warning)),
      [],
      "the Agent naming defined sections raises no warning",
    );
    await agentSession.close();
  });

  console.log("\n[5] failures, limits, and cancellation");

  await check("a failed, empty, non-text, late, or oversized section never reaches the request unlimited", async () => {
    await runtime!.dispose();
    warnings.length = 0;
    let lateSignal: AbortSignal | undefined;
    runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      promptSections: [
        definePromptSection({
          name: "throws",
          text: () => {
            calls.flaky += 1;
            throw new Error("tracker unreachable");
          },
        }),
        definePromptSection({ name: "nothing", text: () => null }),
        // A number no temporary path or hash in the prompt contains as a whole word.
        definePromptSection({ name: "number", text: (() => 7_391_046_285) as unknown as () => string }),
        definePromptSection({
          name: "late",
          timeoutMs: 50,
          text: (context) => {
            lateSignal = context.signal;
            // Ignores its signal; the result is dropped.
            return new Promise<string>((resolve) => setTimeout(() => resolve("TOO LATE"), 400).unref());
          },
        }),
        definePromptSection({ name: "big", maxChars: 200, text: () => "B".repeat(5_000) }),
      ],
      contextSources: [defineContextSource({ name: "bigsource", maxChars: 100, load: () => "S".repeat(1_000) })],
    });
    const failing = await open();
    fixture.script([{ kind: "text", text: "Ok." }]);
    const started = Date.now();
    await failing.send("Hello.");
    assert.ok(Date.now() - started < 3_000, "a late section does not hold the turn");
    const text = systemText();
    assert.doesNotMatch(text, /tracker unreachable|TOO LATE|\b7391046285\b/);
    const big = text.match(/B+\n\[cut to this section's size limit\]/)?.[0] ?? "";
    assert.equal(big.length, 200, "cut to its budget, the notice included");
    const source = text.match(/bigsource:\n(S+\n\[cut to this section's size limit\])/)?.[1] ?? "";
    assert.equal(source.length, 100, "a source's content is cut to its budget");
    assert.ok(lateSignal?.aborted, "the late evaluation's signal is aborted");
    for (const expected of [
      /prompt section "throws" failed and is left out: tracker unreachable/,
      /prompt section "number" returned number instead of text/,
      /prompt section "late" took longer than 50 ms/,
      /prompt section "big" returned 5000 characters; it is cut to its limit of 200/,
      /context source "bigsource" returned 1000 characters/,
    ]) {
      assert.ok(
        warnings.some((warning) => expected.test(warning)),
        `warned: ${expected}\n${warnings.join("\n")}`,
      );
    }
    // Empty sections leave no blank part behind; every byte is still accounted for.
    const segments = runInScopeOf(failing, () => getLatestMainRequest())!.record.system.segments;
    assert.equal(
      segments.reduce((sum, segment) => sum + segment.bytes, 0),
      Buffer.byteLength(text),
    );
    for (const name of ["throws", "nothing", "number", "late"]) {
      assert.equal(
        segments.some((segment) => segment.component === `prompt_section:${name}`),
        false,
      );
    }
    // The tool list and permissions are what they were.
    assert.ok(failing.getToolNames().includes("Bash"));
    assert.equal(failing.getState().permissionMode, "default");
    await failing.close();
  });

  await check("an interrupt while a section is evaluated stops the turn before any request", async () => {
    await runtime!.dispose();
    let started = false;
    let seen: AbortSignal | undefined;
    runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      contextSources: [
        defineContextSource({
          name: "slow",
          timeoutMs: 30_000,
          load: (context) => {
            started = true;
            seen = context.signal;
            return new Promise<string>((resolve) => setTimeout(() => resolve("slow result"), 20_000).unref());
          },
        }),
      ],
    });
    const slow = await open();
    const requests = fixture.requests.length;
    const turn = slow.send("Hello.");
    await until("the source is evaluated", () => started);
    assert.equal(slow.interrupt(), "turn_aborted");
    const result = await turn;
    assert.notEqual(result.reason, "completed");
    assert.ok(seen?.aborted, "the source's signal is aborted");
    assert.equal(fixture.requests.length, requests, "no request went out");
    await slow.close();
  });

  await check("disposing the runtime aborts a running evaluation", async () => {
    let seen: AbortSignal | undefined;
    await runtime!.dispose();
    runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      contextSources: [
        defineContextSource({
          name: "hang",
          timeoutMs: 30_000,
          load: (context) => {
            seen = context.signal;
            return new Promise<string>(() => {});
          },
        }),
      ],
    });
    const hanging = await open();
    const turn = hanging.send("Hello.").catch(() => undefined);
    await until("the source runs", () => seen !== undefined);
    await runtime.dispose();
    runtime = undefined;
    await turn;
    assert.equal(seen!.aborted, true);
  });

  console.log("\n[6] request rendering");

  await check("diffHarness with a prompt shows the sections without calling the model", async () => {
    runtime = await sdk.createAgentRuntime({
      cwd,
      services: false,
      logger,
      promptSections: [policy],
      contextSources: [ticketSource],
    });
    contexts.length = 0;
    const requests = fixture.requests.length;
    const diff = await runtime.diffHarness(
      {},
      { spec: { prompt: { sections: { ticket: false, release_policy: { text: "Other policy." } } } } },
      { prompt: "Hello." },
    );
    assert.equal(fixture.requests.length, requests, "nothing was sent");
    assert.ok(
      contexts.every((context) => context.rendering),
      "the source knew it was rendered",
    );
    const changed = new Map(diff.request!.components.map((component) => [component.id, component]));
    assert.equal(changed.get("context_source:ticket")?.change, "removed");
    assert.equal(changed.get("context_source:ticket")?.kind, "context_source");
    assert.equal(changed.get("prompt_section:release_policy")?.change, "changed");
    assert.ok(
      changed
        .get("prompt_section:release_policy")
        ?.lines?.some((line) => line.op === "+" && line.text === "Other policy."),
    );
  });

  console.log(`\n[pass] SDK-defined prompt sections and context sources verified (${passed} checks)`);
} finally {
  await runtime?.dispose().catch(() => undefined);
  await fixture.close();
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
}
