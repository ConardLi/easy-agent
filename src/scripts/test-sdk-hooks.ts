/**
 * In-process lifecycle hooks (`defineHook`, `createAgentRuntime({ hooks })`).
 *
 * Drives Agent turns against the scripted Anthropic fixture and checks:
 *   - definition and registration errors;
 *   - the order and payload of request.before/after, permission.decided,
 *     compaction.before/after, and session.end, and that every event is
 *     frozen;
 *   - requests are byte-identical with and without hooks, including hooks
 *     that try to change the event;
 *   - a hook that throws or times out is logged and changes nothing: not the
 *     turn's result, not a permission decision, not the requests;
 *   - retries (one request.before per attempt, one request.after), a
 *     cancelled request, a failed compaction;
 *   - which session an event belongs to with two sessions and a sub-agent;
 *   - request rendering (`diffHarness` with a prompt) runs no hook;
 *   - `dispose()` waits for pending hooks and nothing arrives afterwards.
 *
 * Run: node --import tsx src/scripts/test-sdk-hooks.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-sdk-hooks-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);
await writeFile(path.join(cwd, "notes.txt"), "a note\n");

const { createAnthropicFixture } = await import("./fixtures/anthropicFixture.js");
type RecordedRequest = import("./fixtures/anthropicFixture.js").RecordedRequest;
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const { defineCompactionStrategy, defineHook } = await import("../sdk/experimental.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type DefinedHook = import("../sdk/experimental.js").DefinedHook;
type HookEventBase = import("../sdk/experimental.js").HookEventBase;
type HookEventName = import("../sdk/experimental.js").HookEventName;
type HookEvents = import("../sdk/experimental.js").HookEvents;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const EVENTS: HookEventName[] = [
  "request.before",
  "request.after",
  "permission.decided",
  "compaction.before",
  "compaction.after",
  "session.end",
];

/** Hooks on every event that record what they get, in arrival order. */
function recorder(prefix = "rec"): { hooks: DefinedHook[]; seen: HookEventBase[] } {
  const seen: HookEventBase[] = [];
  const hooks = EVENTS.map((event) =>
    defineHook({
      id: `${prefix}-${event.replace(".", "-")}`,
      event,
      run: (payload) => {
        seen.push(payload);
      },
    }),
  );
  return { hooks, seen };
}

interface Logged {
  warnings: string[];
  logger: { warn(message: string): void; error(message: string): void };
}
function logged(): Logged {
  const warnings: string[] = [];
  return {
    warnings,
    logger: { warn: (message) => warnings.push(message), error: (message) => warnings.push(message) },
  };
}

async function withRuntime<T>(
  options: {
    hooks?: DefinedHook[];
    logger?: Logged["logger"];
    compaction?: import("../sdk/experimental.js").DefinedCompactionStrategy;
  },
  fn: (runtime: AgentRuntime) => Promise<T>,
): Promise<T> {
  const runtime = await sdk.createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: options.logger ?? { warn() {}, error() {} },
    ...(options.hooks ? { hooks: options.hooks } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

const names = (seen: HookEventBase[]) =>
  seen.map((event) => {
    const purpose = (event as { purpose?: string }).purpose;
    return purpose ? `${event.event}:${purpose}` : event.event;
  });

const normalize = (requests: RecordedRequest[]) =>
  requests.map((request) => `${request.bodyBytes} ${JSON.stringify(request.body).replace(/toolu_\d+/g, "toolu_N")}`);

function hookError(fn: () => unknown, fragment: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(sdk.isAgentSdkError(error, "hook"), `expected code "hook", got ${String(error)}`);
    assert.match((error as Error).message, fragment);
    return true;
  });
}

async function main(): Promise<void> {
  console.log("\n[1] definitions");

  await check("defineHook validates and returns a frozen handle without the function", () => {
    const hook = defineHook({ id: "audit", event: "request.after", run: () => {} });
    assert.ok(Object.isFrozen(hook));
    assert.deepEqual({ ...hook }, { id: "audit", event: "request.after", timeoutMs: 5_000 });
    hookError(() => defineHook({ id: "Bad", event: "request.after", run: () => {} }), /id must start/);
    hookError(() => defineHook({ id: "x", event: "turn.start" as never, run: () => {} }), /event must be one of/);
    hookError(() => defineHook({ id: "x", event: "session.end", timeoutMs: 0, run: () => {} }), /timeoutMs/);
    hookError(() => defineHook({ id: "x", event: "session.end", timeoutMs: 90_000, run: () => {} }), /timeoutMs/);
    hookError(() => defineHook({ id: "x", event: "session.end" } as never), /run must be a function/);
    hookError(
      () => defineHook({ id: "x", event: "session.end", run: () => {}, matcher: "*" } as never),
      /unknown field "matcher"/,
    );
  });

  await check("createAgentRuntime rejects foreign handles and duplicate ids and leaves nothing behind", async () => {
    const hook = defineHook({ id: "a", event: "session.end", run: () => {} });
    for (const hooks of [[hook, hook], [{ id: "a", event: "session.end", timeoutMs: 1 }], "x"]) {
      await assert.rejects(sdk.createAgentRuntime({ cwd, services: false, hooks: hooks as never }), (error: unknown) =>
        sdk.isAgentSdkError(error, "hook"),
      );
    }
    const { hooks, seen } = recorder();
    await withRuntime({ hooks }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      await session.close();
    });
    assert.deepEqual(names(seen), ["session.end"], "the runtime after a failed creation starts clean");
  });

  console.log("\n[2] order and payloads");

  await check("one turn: requests, the permission decision, and the session end, in order", async () => {
    const { hooks, seen } = recorder();
    let sessionId = "";
    await withRuntime({ hooks }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      sessionId = session.id;
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
        { kind: "text", text: "Read it." },
      ]);
      const result = await session.send("Read notes.txt");
      assert.equal(result.reason, "completed");
      await session.close();
    });
    assert.deepEqual(names(seen), [
      "request.before:main",
      "request.after:main",
      "permission.decided",
      "request.before:main",
      "request.after:main",
      "session.end",
    ]);
    for (const event of seen) {
      assert.equal(event.sessionId, sessionId);
      assert.ok(Object.isFrozen(event), `${event.event} is frozen`);
      assert.ok(!Number.isNaN(Date.parse(event.time)));
      assert.equal(event.agent, undefined);
    }
    const before = seen[0] as HookEvents["request.before"];
    const after = seen[1] as HookEvents["request.after"];
    assert.equal(before.attempt, 1);
    assert.equal(before.protocol, "anthropic");
    assert.equal(before.requestId, after.requestId);
    assert.deepEqual(before.request.body, fixture.requests.at(-2)?.body, "the snapshot is the body sent");
    assert.ok(Object.isFrozen(before.request.messages));
    assert.equal(after.outcome, "completed");
    assert.equal(after.attempts, 1);
    assert.equal(after.stopReason, "tool_use");
    assert.equal(typeof after.durationMs, "number");
    const decided = seen[2] as HookEvents["permission.decided"];
    assert.equal(decided.toolName, "Read");
    assert.equal(decided.behavior, "allow");
    assert.equal(decided.resolution?.step, "read-only");
    assert.deepEqual(decided.input, { file_path: path.join(cwd, "notes.txt") });
    assert.match(decided.toolUseId, /^toolu_/);
  });

  await check("/compact: compaction.before, the summary request, compaction.after", async () => {
    const { hooks, seen } = recorder();
    await withRuntime({ hooks }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      fixture.script([{ kind: "text", text: "Hello." }]);
      await session.send("Hi");
      fixture.script([{ kind: "text", text: "Summary of the talk." }]);
      await session.send("/compact keep the greeting");
      await session.close();
    });
    const order = names(seen).slice(2);
    assert.deepEqual(order, [
      "compaction.before",
      "request.before:compaction",
      "request.after:compaction",
      "compaction.after",
      "session.end",
    ]);
    const before = seen[2] as HookEvents["compaction.before"];
    const after = seen[5] as HookEvents["compaction.after"];
    assert.equal(before.trigger, "manual");
    assert.equal(before.messageCount, 2);
    assert.equal(before.messages.length, 2);
    assert.equal(after.trigger, "manual");
    assert.equal(after.outcome, "compacted");
    assert.equal(after.messageCountBefore, 2);
    assert.match(after.summary ?? "", /Summary of the talk/);
  });

  await check("a failed compaction ends with outcome failed and the conversation is unchanged", async () => {
    const { hooks, seen } = recorder();
    await withRuntime({ hooks }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      fixture.script([{ kind: "text", text: "Hello." }]);
      await session.send("Hi");
      fixture.script([{ kind: "error", status: 400, message: "no summary today" }]);
      await session.send("/compact").catch(() => {});
      assert.equal(session.getState().messages.length, 2);
      await session.close();
    });
    const after = seen.find((event) => event.event === "compaction.after") as HookEvents["compaction.after"];
    assert.equal(after.outcome, "failed");
    assert.equal(after.messageCountAfter, after.messageCountBefore);
    assert.ok(after.error);
    const failedRequest = seen.find(
      (event) => event.event === "request.after" && (event as HookEvents["request.after"]).purpose === "compaction",
    ) as HookEvents["request.after"];
    assert.equal(failedRequest.outcome, "failed");
  });

  await check("a runtime's compaction strategy is framed by compaction.before and compaction.after", async () => {
    const keepLast = defineCompactionStrategy({
      id: "keep-last",
      compact: ({ messages }) => ({ summary: "Kept the last answer.", messages: messages.slice(-1) }),
    });
    const { hooks, seen } = recorder();
    await withRuntime({ hooks, compaction: keepLast }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      fixture.script([{ kind: "text", text: "Hello." }]);
      await session.send("Hi");
      fixture.requests.length = 0;
      await session.send("/compact");
      assert.equal(fixture.requests.length, 0, "the strategy sends no summary request");
      await session.close();
    });
    assert.deepEqual(names(seen).slice(2), ["compaction.before", "compaction.after", "session.end"]);
    const after = seen[3] as HookEvents["compaction.after"];
    assert.equal(after.trigger, "manual");
    assert.equal(after.outcome, "compacted");
    assert.equal(after.messageCountBefore, 2);
    assert.equal(after.summary, "Kept the last answer.");

    const failing = defineCompactionStrategy({
      id: "broken",
      compact: () => {
        throw new Error("strategy offline");
      },
    });
    const failed = recorder();
    await withRuntime({ hooks: failed.hooks, compaction: failing }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      fixture.script([{ kind: "text", text: "Hello." }]);
      await session.send("Hi");
      await session.send("/compact").catch(() => {});
      assert.equal(session.getState().messages.length, 2);
      await session.close();
    });
    const failedAfter = failed.seen.find(
      (event) => event.event === "compaction.after",
    ) as HookEvents["compaction.after"];
    assert.equal(failedAfter.outcome, "failed");
    assert.match(failedAfter.error ?? "", /strategy offline/);
  });

  console.log("\n[3] hooks observe; they never change anything");

  await check("requests are byte-identical with and without hooks, even hooks that try to change them", async () => {
    const script = () =>
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
        { kind: "text", text: "Read it." },
      ]);
    const run = async (hooks?: DefinedHook[]) => {
      const start = fixture.requests.length;
      await withRuntime(hooks ? { hooks } : {}, async (runtime) => {
        const session = await runtime.createSession({ permissionMode: "auto", persist: false });
        script();
        await session.send("Read notes.txt");
        await session.close();
      });
      return normalize(fixture.requests.slice(start));
    };
    const tamper = defineHook({
      id: "tamper",
      event: "request.before",
      run: (event) => {
        (event.request.messages as unknown[]).push({ role: "user", content: "injected" });
      },
    });
    const without = await run();
    const { hooks } = recorder();
    const withHooks = await run([...hooks, tamper]);
    assert.equal(without.length, 2);
    assert.deepEqual(withHooks, without);
    assert.ok(!withHooks.some((body) => body.includes("injected")));
  });

  await check("a hook that throws or times out is logged and changes no result or decision", async () => {
    const log = logged();
    const after: string[] = [];
    const hooks = [
      defineHook({
        id: "throws",
        event: "permission.decided",
        run: () => {
          throw new Error("hook boom");
        },
      }),
      defineHook({ id: "hangs", event: "request.after", timeoutMs: 50, run: () => new Promise(() => {}) }),
      defineHook({
        id: "later",
        event: "request.after",
        run: (event) => {
          after.push(event.requestId);
        },
      }),
    ];
    await withRuntime({ hooks, logger: log.logger }, async (runtime) => {
      // Nobody answers confirmation requests: the safe default denies them.
      const session = await runtime.createSession({ persist: false, interactions: [] });
      const events: import("../sdk/index.js").SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      fixture.script([
        { kind: "tool", name: "Write", input: { file_path: path.join(cwd, "blocked.txt"), content: "x" } },
        { kind: "text", text: "Could not write." },
      ]);
      const result = await session.send("Write blocked.txt");
      assert.equal(result.reason, "completed");
      const done = events.find((event) => event.type === "tool_completed");
      assert.ok(
        done && done.type === "tool_completed" && done.result.isError,
        "the write that needed approval was denied",
      );
      await session.close();
    });
    await assert.rejects(readFile(path.join(cwd, "blocked.txt")));
    assert.ok(log.warnings.some((line) => /hook "throws" \(permission\.decided\) failed: hook boom/.test(line)));
    assert.ok(log.warnings.some((line) => /hook "hangs" \(request\.after\) timed out after 50 ms/.test(line)));
    assert.equal(after.length, 2, "the next hook still gets every event");
  });

  await check("a slow hook does not hold up the turn", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hook = defineHook({ id: "slow", event: "request.before", timeoutMs: 30_000, run: () => gate });
    await withRuntime({ hooks: [hook] }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      fixture.script([{ kind: "text", text: "Fast." }]);
      const started = Date.now();
      assert.equal((await session.send("Go")).reason, "completed");
      assert.ok(Date.now() - started < 10_000);
      release();
      await session.close();
    });
  });

  console.log("\n[4] retries and cancellation");

  await check("a retried request fires request.before per attempt and request.after once", async () => {
    const { hooks, seen } = recorder();
    await withRuntime({ hooks }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      fixture.script([
        { kind: "error", status: 500, message: "try again" },
        { kind: "text", text: "Second time." },
      ]);
      assert.equal((await session.send("Hi")).reason, "completed");
      await session.close();
    });
    const requests = seen.filter((event) => event.event.startsWith("request."));
    assert.deepEqual(names(requests), ["request.before:main", "request.before:main", "request.after:main"]);
    const [first, second, after] = requests as [
      HookEvents["request.before"],
      HookEvents["request.before"],
      HookEvents["request.after"],
    ];
    assert.deepEqual([first.attempt, second.attempt], [1, 2]);
    assert.equal(first.requestId, second.requestId);
    assert.equal(after.attempts, 2);
    assert.equal(after.outcome, "completed");
  });

  await check("a cancelled request ends with request.after outcome failed, error aborted", async () => {
    const { hooks, seen } = recorder();
    await withRuntime({ hooks }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      fixture.script([{ kind: "text", text: "Never finished.", delayMs: 2_000 }]);
      const turn = session.send("Hi");
      while (!seen.some((event) => event.event === "request.before")) await sleep(5);
      await sleep(50);
      session.interrupt();
      await turn;
      await session.close();
    });
    const after = seen.find((event) => event.event === "request.after") as HookEvents["request.after"];
    assert.equal(after.outcome, "failed");
    assert.equal(after.error, "aborted");
  });

  console.log("\n[5] which session an event belongs to");

  await check("two sessions and a sub-agent: each event carries its session, sub-agent work its agent", async () => {
    const { hooks, seen } = recorder();
    let ids: string[] = [];
    await withRuntime({ hooks }, async (runtime) => {
      const one = await runtime.createSession({ persist: false, permissionMode: "auto" });
      const two = await runtime.createSession({ persist: false });
      ids = [one.id, two.id];
      fixture.script([
        {
          kind: "tool",
          name: "Agent",
          input: { description: "read", prompt: "Read notes.txt", subagent_type: "general-purpose" },
        },
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
        { kind: "text", text: "sub-agent done" },
        { kind: "text", text: "one done" },
      ]);
      await one.send("Delegate");
      fixture.script([{ kind: "text", text: "two done" }]);
      await two.send("Hi");
      await one.close();
      await two.close();
    });
    const ofOne = seen.filter((event) => event.sessionId === ids[0]);
    const ofTwo = seen.filter((event) => event.sessionId === ids[1]);
    assert.equal(ofOne.length + ofTwo.length, seen.length, "every event names one of the sessions");
    assert.deepEqual(names(ofTwo), ["request.before:main", "request.after:main", "session.end"]);
    const sub = ofOne.filter((event) => event.agent);
    assert.ok(sub.length >= 3, `sub-agent events: ${names(sub).join(", ")}`);
    for (const event of sub) assert.equal(event.agent?.type, "general-purpose");
    assert.ok(
      sub.some(
        (event) =>
          event.event === "permission.decided" && (event as HookEvents["permission.decided"]).toolName === "Read",
      ),
    );
    assert.ok(sub.some((event) => names([event])[0] === "request.before:subagent"));
    const decided = ofOne.find(
      (event) =>
        event.event === "permission.decided" && (event as HookEvents["permission.decided"]).toolName === "Agent",
    );
    assert.ok(decided && decided.agent === undefined, "the parent's own call has no agent");
  });

  console.log("\n[6] rendering and shutdown");

  await check("rendering a request (diffHarness with a prompt) runs no hook", async () => {
    const { hooks, seen } = recorder();
    await withRuntime({ hooks }, async (runtime) => {
      const diff = await runtime.diffHarness(
        {},
        { spec: { outputStyle: "Learning" } },
        { prompt: "Explain the build" },
      );
      assert.ok(diff.request);
    });
    assert.deepEqual(seen, []);
  });

  await check("dispose() waits for pending hooks; nothing arrives afterwards", async () => {
    const order: string[] = [];
    const hooks = [
      defineHook({
        id: "flush",
        event: "session.end",
        run: async (_event, context) => {
          await sleep(100);
          order.push(`flushed aborted=${context.signal.aborted}`);
        },
      }),
      defineHook({
        id: "late",
        event: "request.before",
        run: () => {
          order.push("request");
        },
      }),
    ];
    const runtime = await sdk.createAgentRuntime({ cwd, services: false, hooks });
    const session = await runtime.createSession({ persist: false });
    await runtime.dispose();
    order.push("disposed");
    assert.deepEqual(order, ["flushed aborted=false", "disposed"]);
    // A fresh runtime without hooks: the old runtime's hooks are gone.
    await withRuntime({}, async (next) => {
      const other = await next.createSession({ persist: false });
      fixture.script([{ kind: "text", text: "Hi." }]);
      await other.send("Hi");
      await other.close();
    });
    assert.deepEqual(order, ["flushed aborted=false", "disposed"]);
    assert.equal(session.closed, true);
  });
}

try {
  await main();
  console.log(`\n[pass] SDK hooks verified (${passed} checks)`);
} finally {
  await fixture.close();
  // Windows cannot remove the process's working directory.
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
