/**
 * Compaction strategies from the SDK (`defineCompactionStrategy`,
 * `createAgentRuntime({ compaction })`).
 *
 * Drives real Agent turns against the scripted Anthropic fixture and checks:
 *   - definition validation, and a runtime given something that is not a strategy;
 *   - the strategy making the summary for `/compact`, automatic compaction at
 *     the threshold, and compaction after a prompt-too-long error, with what
 *     it receives and what the `compacted` event reports;
 *   - invalid outputs (shape, tool pairing, the latest prompt, block types,
 *     the budget), a thrown error, and cancellation, each leaving the
 *     conversation as it was;
 *   - an empty conversation, `compaction.auto: false`, and a later runtime
 *     without a strategy, which uses the built-in summary again.
 *
 * Run: node --import tsx src/scripts/test-compaction-strategy.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-compaction-strategy-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.chdir(cwd);

const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
type ScriptStep = import("./fixtures/anthropicFixture.js").ScriptStep;
type RecordedRequest = import("./fixtures/anthropicFixture.js").RecordedRequest;
const fixture = createAnthropicFixture();
await fixture.start();

const sdk = await import("../sdk/index.js");
const { defineCompactionStrategy } = await import("../sdk/experimental.js");
const { resetSettingsCache } = await import("../config/sources.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentSession = import("../sdk/index.js").AgentSession;
type SessionEvent = import("../sdk/index.js").SessionEvent;
type CompactionContext = import("../sdk/experimental.js").CompactionContext;
type CompactionResultInput = import("../sdk/experimental.js").CompactionResultInput;
type DefinedCompactionStrategy = import("../sdk/experimental.js").DefinedCompactionStrategy;
type MessageParam = import("@anthropic-ai/sdk/resources/messages.js").MessageParam;

const userSettings = path.join(home, ".easy-agent", "settings.json");

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

// ─── The strategy under test ───────────────────────────────────────────

/** What the strategy does on its next calls; the default keeps the last message. */
let behavior: (context: CompactionContext) => CompactionResultInput | Promise<CompactionResultInput> = (context) => ({
  summary: `custom summary of ${context.messages.length} messages`,
  messages: context.messages.slice(-1),
});
const calls: CompactionContext[] = [];
const strategy = defineCompactionStrategy({
  id: "keep-last",
  description: "Keeps the last message after a short summary.",
  compact(context) {
    calls.push(context);
    return behavior(context);
  },
});
const keepLast = (context: CompactionContext): CompactionResultInput => ({
  summary: `custom summary of ${context.messages.length} messages`,
  messages: context.messages.slice(-1),
});

interface Setup {
  compaction?: DefinedCompactionStrategy;
  /** Compaction settings of the Agent the runtime selects. */
  spec?: Record<string, unknown>;
}

async function withRuntime<T>(setup: Setup, fn: (runtime: AgentRuntime) => Promise<T>): Promise<T> {
  await writeFile(
    userSettings,
    JSON.stringify({
      model: FIXTURE_MODEL,
      toolSearch: "off",
      models: {
        [FIXTURE_MODEL]: { ...fixtureProfile(fixture.baseURL), capabilities: { contextWindow: 100_000, tools: true } },
      },
      ...(setup.spec ? { harnesses: { probe: setup.spec } } : {}),
    }),
  );
  resetSettingsCache();
  const runtime = await sdk.createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: { warn() {}, error() {} },
    ...(setup.compaction ? { compaction: setup.compaction } : {}),
    ...(setup.spec ? { harness: { name: "probe" } } : {}),
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

interface Opened {
  session: AgentSession;
  events: SessionEvent[];
}

async function open(runtime: AgentRuntime): Promise<Opened> {
  const session = await runtime.createSession({
    persist: false,
    handlers: { permission: () => ({ decision: "allow_once" }) },
  });
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  return { session, events };
}

const isSummaryRequest = (request: RecordedRequest) =>
  JSON.stringify(request.system ?? "").includes("Your task is to create a detailed summary");
const compactedEvents = (events: SessionEvent[]) =>
  events.flatMap((event) => (event.type === "compacted" ? [event] : []));
const commandOutputs = (events: SessionEvent[]) =>
  events.flatMap((event) => (event.type === "command_output" ? [event.message] : []));
const messagesOf = (session: AgentSession) => session.getState().messages;
const textOf = (message: MessageParam | undefined) =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? null);

/** A session with two exchanges, the second with a tool call and its result. */
async function conversation(runtime: AgentRuntime): Promise<Opened> {
  const opened = await open(runtime);
  fixture.script([
    { kind: "text", text: "First answer." },
    { kind: "tool", name: "Glob", input: { pattern: "*.md" } },
    { kind: "text", text: "Second answer." },
  ]);
  await opened.session.send("First question");
  await opened.session.send("Second question");
  return opened;
}

/** `/compact` with the given behavior; returns what the user saw and whether the conversation changed. */
async function manualCompact(
  runtime: AgentRuntime,
  next: typeof behavior,
): Promise<{ outputs: string[]; changed: boolean; before: MessageParam[] }> {
  const { session, events } = await conversation(runtime);
  const before = structuredClone(messagesOf(session));
  behavior = next;
  fixture.requests.length = 0;
  try {
    await session.send("/compact");
  } finally {
    behavior = keepLast;
  }
  const changed = JSON.stringify(messagesOf(session)) !== JSON.stringify(before);
  assert.equal(fixture.requests.length, 0, "a strategy compaction sends nothing to the model");
  const outputs = commandOutputs(events);
  await session.close();
  return { outputs, changed, before };
}

try {
  await check("definitions are validated, and a runtime takes only a defined strategy", async () => {
    const invalid = (definition: unknown, pattern: RegExp) =>
      assert.throws(
        () => defineCompactionStrategy(definition as Parameters<typeof defineCompactionStrategy>[0]),
        (error: unknown) => sdk.isAgentSdkError(error, "compaction") && pattern.test((error as Error).message),
      );
    invalid({ id: "9lives", compact() {} }, /id must start with a letter/);
    invalid({ id: "summary", compact() {} }, /"summary" is the id of the built-in strategy/);
    invalid({ id: "ok", compact: "no" }, /compact must be a function/);
    invalid({ id: "ok", compact() {}, model: "x" }, /unknown field "model"/);
    invalid(null, /the definition must be an object/);
    assert.ok(Object.isFrozen(strategy));
    assert.deepEqual(
      { ...strategy },
      { id: "keep-last", description: "Keeps the last message after a short summary." },
    );
    await assert.rejects(
      withRuntime({ compaction: { id: "forged", description: "" } }, async () => {}),
      (error: unknown) => sdk.isAgentSdkError(error, "compaction"),
    );
  });

  await check("/compact: the strategy makes the summary from a copy of the conversation", async () => {
    fixture.countTokens("on"); // replies report the size of what was sent, system prompt included
    await withRuntime({ compaction: strategy }, async (runtime) => {
      const { session, events } = await conversation(runtime);
      const before = structuredClone(messagesOf(session));
      calls.length = 0;
      fixture.requests.length = 0;
      behavior = (context) => {
        context.messages[0]!.content = "changed by the strategy"; // its own copy
        return keepLast(context);
      };
      await session.send("/compact keep the tests");
      behavior = keepLast;
      assert.equal(fixture.requests.length, 0, "no built-in summary request");
      const [context] = calls;
      assert.equal(context!.trigger, "manual");
      assert.equal(context!.instructions, "keep the tests");
      assert.equal(context!.cwd, cwd);
      assert.equal(context!.messages.length, before.length);
      assert.equal(context!.budget.contextWindow, 100_000);
      assert.equal(context!.budget.keepRecentMessages, 8);
      assert.ok(context!.budget.tokens > context!.budget.systemPromptTokens);
      assert.ok(context!.estimateTokens(before) > 0);
      assert.ok(Object.isFrozen(context));

      const after = messagesOf(session);
      assert.equal(after.length, 3, "summary, boundary, and the kept message");
      assert.match(textOf(after[0]), /custom summary of 6 messages\n\nRecent messages are preserved verbatim\.$/);
      assert.match(textOf(after[1]), /^\[CompactBoundary\] type=manual messages=6 reason=keep the tests/);
      assert.deepEqual(after[2], before.at(-1), "the kept message is unchanged");

      const [compacted] = compactedEvents(events);
      assert.equal(compacted!.trigger, "manual");
      assert.equal(compacted!.summary, "custom summary of 6 messages");
      assert.equal(compacted!.strategy!.id, "keep-last");
      assert.equal(compacted!.strategy!.trigger, "manual");
      assert.equal(compacted!.strategy!.tokensBefore, context!.budget.tokens);
      assert.ok(compacted!.strategy!.tokensAfter > context!.budget.systemPromptTokens);
      assert.ok(compacted!.strategy!.tokensAfter <= context!.budget.maxTokens);

      // The compacted conversation continues normally.
      fixture.script([{ kind: "text", text: "Third answer." }]);
      await session.send("Third question");
      assert.match(JSON.stringify(fixture.requests.at(-1)!.messages), /custom summary of 6 messages/);
      await session.close();
    }).finally(() => fixture.countTokens("off"));
  });

  await check("automatic compaction at the threshold uses the strategy", async () => {
    fixture.countTokens("on"); // replies report the size of what was sent
    try {
      await withRuntime(
        { compaction: strategy, spec: { compaction: { contextWindow: 100_000, autoThreshold: 0.5 } } },
        async (runtime) => {
          const { session, events } = await open(runtime);
          fixture.script([
            { kind: "text", text: "Long answer." },
            { kind: "text", text: "Next answer." },
          ]);
          await session.send(`Read this: ${"word ".repeat(40_000)}`);
          calls.length = 0;
          fixture.requests.length = 0;
          await session.send("Next question");
          assert.equal(calls.length, 1);
          assert.equal(calls[0]!.trigger, "auto");
          assert.ok(!fixture.requests.some(isSummaryRequest));
          const [compacted] = compactedEvents(events);
          assert.equal(compacted!.trigger, "auto");
          assert.equal(compacted!.strategy!.id, "keep-last");
          assert.ok(compacted!.strategy!.tokensAfter <= calls[0]!.budget.maxTokens);
          assert.doesNotMatch(JSON.stringify(fixture.requests[0]!.messages), /word word word/);
          await session.close();
        },
      );
    } finally {
      fixture.countTokens("off");
    }
  });

  await check("compaction after a prompt-too-long error uses the strategy, and the turn goes on", async () => {
    await withRuntime({ compaction: strategy }, async (runtime) => {
      const { session } = await open(runtime);
      fixture.script([{ kind: "text", text: "First answer." }]);
      await session.send("First question");
      calls.length = 0;
      fixture.requests.length = 0;
      fixture.script([
        { kind: "error", status: 400, message: "prompt is too long: 300000 tokens > 200000" },
        { kind: "text", text: "Answer after compaction." },
      ]);
      const result = await session.send("Second question");
      assert.equal(result.reason, "completed");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.trigger, "reactive");
      assert.equal(fixture.requests.length, 2, "the refused request and its retry; no summary request");
      const retried = fixture.requests[1]!.messages as MessageParam[];
      assert.match(textOf(retried[0]), /custom summary of 3 messages/);
      assert.match(textOf(retried.at(-1)), /"text":"Second question"/, "the prompt is kept");
      await session.close();
    });
  });

  await check("invalid outputs leave the conversation unchanged and name the strategy", async () => {
    await withRuntime({ compaction: strategy }, async (runtime) => {
      const toolTurn = (context: CompactionContext) =>
        context.messages.filter((message) => JSON.stringify(message.content).includes("tool_"));
      const cases: Array<[string, typeof behavior, RegExp]> = [
        ["not an object", () => "summary" as unknown as CompactionResultInput, /expected \{ summary, messages \}/],
        ["empty summary", (c) => ({ summary: " ", messages: c.messages.slice(-1) }), /summary must be non-empty/],
        ["unknown field", (c) => ({ ...keepLast(c), extra: 1 }) as CompactionResultInput, /unknown field "extra"/],
        ["bad role", () => ({ summary: "s", messages: [{ role: "system", content: "x" }] as never }), /role must be/],
        [
          "result without its call",
          (c) => ({ summary: "s", messages: toolTurn(c).slice(1) }),
          /tool_result for "toolu_\d+" without its tool_use/,
        ],
        [
          "call without its result",
          (c) => ({ summary: "s", messages: [...toolTurn(c).slice(0, 1), c.messages.at(-1)!] }),
          /tool_use "toolu_\d+" has no tool_result/,
        ],
        [
          "new block type",
          () => ({
            summary: "s",
            messages: [{ role: "user", content: [{ type: "document", source: { type: "text", data: "x" } }] }] as never,
          }),
          /type "document", which the conversation did not contain/,
        ],
        [
          "over the budget",
          (c) => ({ summary: "x ".repeat(c.budget.maxTokens * 4), messages: [] }),
          /over the budget of \d+/,
        ],
        [
          "functions in messages",
          () => ({ summary: "s", messages: [{ role: "user", content: () => "x" }] as never }),
          /messages must be plain data/,
        ],
      ];
      for (const [label, next, pattern] of cases) {
        const { outputs, changed } = await manualCompact(runtime, next);
        assert.equal(changed, false, `${label}: unchanged`);
        assert.ok(
          outputs.some(
            (output) =>
              output.includes('Compaction strategy "keep-last" returned an invalid result') && pattern.test(output),
          ),
          `${label}: ${outputs.join(" | ")}`,
        );
      }
    });
  });

  await check("the latest prompt must stay last after a prompt-too-long error", async () => {
    await withRuntime({ compaction: strategy }, async (runtime) => {
      const { session } = await open(runtime);
      fixture.script([{ kind: "text", text: "First answer." }]);
      await session.send("First question");
      behavior = (context) => ({ summary: "s", messages: context.messages.slice(0, -1) });
      fixture.requests.length = 0;
      fixture.script([{ kind: "error", status: 400, message: "prompt is too long: 300000 tokens > 200000" }]);
      const result = await session.send("Second question");
      behavior = keepLast;
      assert.equal(result.reason, "model_error", "the original error ends the turn");
      assert.equal(fixture.requests.length, 1, "nothing is retried");
      assert.equal(textOf(messagesOf(session).at(-1)), "Second question");
      assert.equal(messagesOf(session).length, 3, "no summary was applied");
      await session.close();
    });
  });

  await check("a strategy that throws leaves the conversation unchanged", async () => {
    await withRuntime({ compaction: strategy }, async (runtime) => {
      const { outputs, changed } = await manualCompact(runtime, () => {
        throw new Error("summarizer offline");
      });
      assert.equal(changed, false);
      assert.ok(
        outputs.some((output) => output.includes('Compaction strategy "keep-last" failed: summarizer offline')),
      );
    });
    // Before a turn, as a failed summary request does, the error fails the turn before anything is sent.
    fixture.countTokens("on");
    try {
      await withRuntime(
        { compaction: strategy, spec: { compaction: { contextWindow: 100_000, autoThreshold: 0.5 } } },
        async (runtime) => {
          const { session, events } = await open(runtime);
          fixture.script([{ kind: "text", text: "Long answer." }]);
          await session.send(`Read this: ${"word ".repeat(40_000)}`);
          const before = structuredClone(messagesOf(session));
          behavior = () => {
            throw new Error("summarizer offline");
          };
          fixture.requests.length = 0;
          await assert.rejects(
            session.send("Next question"),
            /Compaction strategy "keep-last" failed: summarizer offline/,
          );
          behavior = keepLast;
          assert.equal(fixture.requests.length, 0);
          assert.ok(events.some((event) => event.type === "turn_failed"));
          assert.deepEqual(messagesOf(session).slice(0, before.length), before, "nothing was summarized");
          await session.close();
        },
      );
    } finally {
      fixture.countTokens("off");
    }
  });

  await check("an interrupt cancels the strategy, also one that ignores its signal", async () => {
    await withRuntime({ compaction: strategy }, async (runtime) => {
      for (const honorsSignal of [true, false]) {
        const { session, events } = await conversation(runtime);
        const before = structuredClone(messagesOf(session));
        let seen: AbortSignal | undefined;
        behavior = (context) => {
          seen = context.signal;
          return new Promise((_resolve, reject) => {
            if (honorsSignal) context.signal.addEventListener("abort", () => reject(new Error("stopped")));
          });
        };
        const command = session.send("/compact");
        while (!seen) await new Promise((resolve) => setTimeout(resolve, 5));
        session.interrupt();
        await command;
        behavior = keepLast;
        assert.equal(seen.aborted, true);
        assert.deepEqual(messagesOf(session), before, "unchanged");
        assert.ok(
          commandOutputs(events).some((output) => output.includes("was cancelled; the conversation is unchanged")),
        );
        await session.close();
      }
    });
    fixture.countTokens("on");
    try {
      await withRuntime(
        { compaction: strategy, spec: { compaction: { contextWindow: 100_000, autoThreshold: 0.5 } } },
        async (runtime) => {
          const { session } = await open(runtime);
          fixture.script([{ kind: "text", text: "Long answer." }]);
          await session.send(`Read this: ${"word ".repeat(40_000)}`);
          const before = structuredClone(messagesOf(session));
          let started = false;
          behavior = () => {
            started = true;
            return new Promise(() => {});
          };
          fixture.requests.length = 0;
          const turn = session.send("Next question");
          while (!started) await new Promise((resolve) => setTimeout(resolve, 5));
          session.interrupt();
          const result = await turn;
          behavior = keepLast;
          assert.equal(result.reason, "aborted", "the turn ends interrupted");
          assert.equal(fixture.requests.length, 0, "no request after the interrupt");
          assert.deepEqual(messagesOf(session).slice(0, before.length), before, "nothing was summarized");
          await session.close();
        },
      );
    } finally {
      fixture.countTokens("off");
    }
  });

  await check("an empty conversation does not call the strategy", async () => {
    await withRuntime({ compaction: strategy }, async (runtime) => {
      const { session, events } = await open(runtime);
      calls.length = 0;
      await session.send("/compact");
      assert.equal(calls.length, 0);
      assert.ok(commandOutputs(events).includes("Conversation did not need compaction."));
      await session.close();
    });
  });

  await check("compaction.auto off: no strategy call after a prompt-too-long error; /compact still works", async () => {
    await withRuntime({ compaction: strategy, spec: { compaction: { auto: false } } }, async (runtime) => {
      const { session } = await conversation(runtime);
      calls.length = 0;
      fixture.script([{ kind: "error", status: 400, message: "prompt is too long: 300000 tokens > 200000" }]);
      const result = await session.send("Third question");
      assert.equal(result.reason, "model_error");
      assert.equal(calls.length, 0);
      await session.send("/compact");
      assert.equal(calls.length, 1);
      await session.close();
    });
  });

  await check("a runtime without a strategy uses the built-in summary", async () => {
    await withRuntime({}, async (runtime) => {
      const { session, events } = await conversation(runtime);
      calls.length = 0;
      fixture.requests.length = 0;
      fixture.script([{ kind: "text", text: "<summary>built-in</summary>" } satisfies ScriptStep]);
      await session.send("/compact");
      assert.equal(calls.length, 0, "the earlier runtime's strategy is gone");
      assert.equal(fixture.requests.filter(isSummaryRequest).length, 1);
      const [compacted] = compactedEvents(events);
      assert.equal(compacted!.strategy, undefined, "the built-in summary reports no strategy");
      await session.close();
    });
  });
} finally {
  await fixture.close();
  // Windows cannot remove the process's working directory.
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}

console.log(`\nCompaction strategies: ${passed} passed, 0 failed.`);
