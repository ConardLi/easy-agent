/** Offline retries, truncated calls, repeated failures and sub-agent boundaries. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "../sdk/types.js";
import type { Tool } from "../tools/Tool.js";
import {
  createReplayServer,
  REPLAY_API_KEY,
  replayProfile,
  type ReplayContentBlock,
  type ReplayMessageResponse,
} from "./fixtures/modelReplay.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "agent-loop-")));
const cwd = join(root, "project");
const settings = join(root, ".easy-agent");
await Promise.all([mkdir(cwd), mkdir(settings)]);
for (const key of Object.keys(process.env)) {
  if (/^(EASY_AGENT_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|MCP_)/.test(key)) delete process.env[key];
}
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);
const { createAgentRuntime } = await import("../sdk/index.js");
const { validateToolInput } = await import("../tools/inputValidation.js");
const { runTools, query } = await import("../core/agenticLoop.js");
const { markedMessageSource } = await import("../core/messageSources.js");
const { ProgressReminder } = await import("../core/progressReminder.js");
const { streamMessage } = await import("../services/api/streaming.js");

const say = (text: string): ReplayContentBlock => ({ type: "text", text });
const call = (id: string, name: string, input: Record<string, unknown>): ReplayContentBlock => ({
  type: "tool_use",
  id,
  name,
  input,
});
const message = (
  content: ReplayContentBlock[],
  stopReason: ReplayMessageResponse["stopReason"] = "end_turn",
  interrupt?: ReplayMessageResponse["interrupt"],
): ReplayMessageResponse => ({
  kind: "message",
  content,
  stopReason,
  interrupt,
  usage: { input_tokens: 12, output_tokens: 5 },
});
const done = message([say("finished")]);

async function replay(
  responses: ReplayMessageResponse[],
  features: Record<string, unknown> = {},
  maxOutputTokens = 12000,
  interruptDuringBackoff = false,
  allowWrite = false,
  permissionMode: "default" | "plan" = "default",
) {
  const server = createReplayServer(responses.map((response) => ({ response })));
  await server.start();
  try {
    const profile = replayProfile(server.baseURL);
    await writeFile(
      join(settings, "settings.json"),
      JSON.stringify({
        model: "main",
        models: { main: { ...profile, capabilities: { ...profile.capabilities, maxOutputTokens } } },
        toolSearch: "off",
        harnesses: { default: { features: { maxRetries: 1, ...features } } },
      }),
    );
    const runtime = await createAgentRuntime({ cwd, trust: "session", services: false });
    try {
      const events: SessionEvent[] = [];
      const session = await runtime.createSession({
        persist: false,
        permissionMode,
        handlers: {
          permission: (request) => ({
            decision:
              request.toolName === "Agent" || (allowWrite && request.toolName === "Write") ? "allow_once" : "deny",
          }),
        },
      });
      session.subscribe((event) => {
        events.push(event);
        if (interruptDuringBackoff && event.type === "api_retry") session.interrupt();
      });
      const result = await session.send("Please inspect this project.");
      const bodies = server.exchanges.map((exchange) => exchange.request.body);
      return { result, bodies, events };
    } finally {
      await runtime.dispose();
    }
  } finally {
    await server.close();
  }
}

async function fetchFailure(failure: Error) {
  let calls = 0;
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      if (++calls === 1) throw failure;
      return new Response(
        'data: {"id":"test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    };
    const events: string[] = [];
    for await (const event of streamMessage({
      profile: {
        id: "local",
        ...replayProfile("https://fixture.invalid"),
        protocol: "openai-chat",
        apiKey: REPLAY_API_KEY,
      },
      messages: [{ role: "user", content: "hi" }],
      system: "fixture",
    })) {
      events.push(event.type);
    }
    return { calls, events };
  } finally {
    globalThis.fetch = original;
  }
}

try {
  const wrapped = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
  for (const code of ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "EAI_AGAIN", "ECONNABORTED"]) {
    const { calls, events } = await fetchFailure(wrapped(code));
    assert.equal(calls, 2, code);
    assert.ok(events.includes("retry") && !events.includes("error"), code);
  }
  for (const error of [
    wrapped("CERT_HAS_EXPIRED"),
    new TypeError("malformed input"),
    new DOMException("stop", "AbortError"),
  ]) {
    const { calls, events } = await fetchFailure(error);
    assert.equal(calls, 1, error.message);
    assert.ok(events.includes("error") && !events.includes("retry"), error.message);
  }

  for (const fault of ["eof", "overload", "disconnect"] as const) {
    const { result, bodies, events } = await replay([message([say("discard me")], "end_turn", fault), done]);
    assert.equal(result.reason, "completed");
    assert.equal(bodies.length, 2, fault);
    assert.deepEqual(bodies[0], bodies[1], "retry the identical prompt without partial content");
    const restarts = events.filter((event) => event.type === "stream_restart");
    assert.deepEqual(
      restarts.map((event) => event.reason),
      ["stream_retry"],
    );
    assert.equal(events.filter((event) => event.type === "api_retry").length, 1);
    const committed = events.filter((event) => event.type === "assistant_message");
    assert.equal(committed.length, 1);
    assert.doesNotMatch(JSON.stringify(committed), /discard me/);
  }
  const tool = call("interrupted", "Read", { file_path: "notes.txt" });
  for (const fault of ["eof", "overload"] as const) {
    const { result, bodies, events } = await replay([message([tool], "tool_use", fault), done]);
    assert.equal(result.reason, "model_error");
    assert.equal(bodies.length, 1, "no retry once a tool call started");
    assert.ok(!events.some((event) => event.type === "tool_completed"));
  }
  const disconnected = message([say("draft")], "end_turn", "eof");
  for (const features of [{ retryInterruptedStreams: false }, { maxRetries: 0 }]) {
    const run = await replay([disconnected, done], features);
    assert.equal(run.bodies.length, 1);
    assert.equal(run.result.reason, "model_error");
  }
  const interrupted = await replay([disconnected, done], {}, 12000, true);
  assert.equal(interrupted.bodies.length, 1);
  assert.equal(interrupted.result.reason, "aborted");
  const exhausted = await replay([disconnected, disconnected, done]);
  assert.equal(exhausted.bodies.length, 2);
  assert.equal(exhausted.result.reason, "model_error");
  console.log("Interrupted streams retry only before tool calls, and respect the retry budget.");

  // A repeated id in the same completion cannot be paired with a unique
  // receipt. Reject the whole batch before a newly approved write can start.
  const duplicate = (file: string) => call("duplicate", "Write", { file_path: join(cwd, file), content: "changed" });
  const ambiguous = await replay(
    [message([duplicate("one.txt"), duplicate("two.txt")], "tool_use"), done],
    {},
    12000,
    false,
    true,
  );
  for (const file of ["one.txt", "two.txt"]) await assert.rejects(readFile(join(cwd, file)), { code: "ENOENT" });
  assert.equal(ambiguous.result.reason, "model_error");
  assert.equal(ambiguous.bodies.length, 1);
  assert.ok(!ambiguous.events.some((event) => event.type === "assistant_message"));
  const repeated = message([call("same-id", "Read", { file_path: "notes.txt" })], "tool_use");
  const separate = await replay([repeated, repeated, done]);
  assert.equal(separate.result.reason, "completed", "ids are scoped to the response");

  // Simulate a remote write whose reply is lost after the commit. The
  // caller must learn that the effect is unknown before considering a retry.
  let applied = 0;
  const submit: Tool = {
    name: "Submit",
    description: "Fixture with an external effect",
    inputSchema: { type: "object", properties: {} },
    isReadOnly: () => false,
    isEnabled: () => true,
    async call() {
      applied++;
      throw new Error("receipt lost");
    },
  };
  for (const invalid of [undefined, { decision: "allow_once" }, "allow_accept_edits"]) {
    let asked = false;
    const refused = await runTools(
      [{ type: "tool_use", id: "refused", name: submit.name, input: {} }],
      { cwd },
      {
        availableTools: [submit],
        onPermissionRequest: async () => {
          asked = true;
          return invalid as never;
        },
      },
    );
    assert.equal(asked, true);
    assert.equal(applied, 0);
    assert.equal(refused.executions[0]?.result.isError, true);
  }
  const sent = await runTools(
    [{ type: "tool_use", id: "submit", name: submit.name, input: {} }],
    { cwd },
    { availableTools: [submit], onPermissionRequest: async () => "allow_once" as const },
  );
  assert.equal(applied, 1);
  assert.equal(sent.executions[0]?.result.isError, true);
  assert.match(String(sent.executions[0]?.result.content), /may have taken effect.*receipt lost/s);

  const cutoff = message(
    [call("closed", "Read", { file_path: "notes.txt" }), call("cut", "Write", { file_path: "no", content: "never" })],
    "max_tokens",
  );
  const continued = await replay([cutoff, cutoff, done]);
  assert.deepEqual(
    continued.bodies.map((body) => body.max_tokens),
    [8000, 12000, 8000],
  );
  assert.deepEqual(continued.bodies[0]!.messages, continued.bodies[1]!.messages);
  const history = JSON.stringify(continued.bodies[2]!.messages);
  assert.match(history, /"tool_use_id":"closed"/);
  assert.match(history, /"is_error":true/);
  assert.match(history, /truncated/i);
  assert.doesNotMatch(history, /"cut"|"never"/);
  assert.ok(!continued.events.some((event) => event.type === "request_opened"));
  assert.ok(!continued.events.some((event) => event.type === "tool_completed" && !event.result.isError));
  const dropped = await replay([cutoff, done], { pairTruncatedCalls: false }, 8000);
  assert.doesNotMatch(JSON.stringify(dropped.bodies[1]!.messages), /"closed"|"cut"/);
  console.log("Escalation respects model limits and cancelled calls stay paired.");

  const noAnswer = message([{ type: "thinking", thinking: "private draft" }], "max_tokens");
  const recovered = await replay([noAnswer, noAnswer, noAnswer, done], {}, 8000);
  assert.equal(recovered.result.reason, "completed");
  const prompts = recovered.bodies.slice(1).map(({ messages }) => {
    assert.ok(Array.isArray(messages));
    return JSON.stringify(messages.at(-1));
  });
  assert.equal(new Set(prompts).size, 3);
  assert.match(prompts[0]!, /No visible answer/);
  assert.match(prompts[0]!, /each response separately/);
  assert.match(prompts[0]!, /Keep read-only work read-only/);
  const noReminder = await replay([noAnswer, done], { progressRecovery: false }, 8000);
  assert.doesNotMatch(JSON.stringify(noReminder.bodies), /each response separately/);
  assert.match(prompts[1]!, /single example/);
  assert.match(prompts[2]!, /last continuation/);
  for (const { messages } of recovered.bodies.slice(1)) {
    assert.equal(JSON.stringify(messages).match(/Output token limit hit\./g)?.length, 1, "one live recovery hint");
    assert.match(JSON.stringify(messages), /Please inspect this project/);
  }
  assert.doesNotMatch(
    JSON.stringify(recovered.events.filter((event) => event.type === "messages_changed")),
    /Output token limit hit/,
    "an empty repetition must not become a permanent user instruction",
  );
  assert.doesNotMatch(JSON.stringify(recovered.bodies), /private draft/);
  const emptyExhausted = await replay([noAnswer, noAnswer, noAnswer, noAnswer, done], {}, 8000);
  assert.equal(emptyExhausted.bodies.length, 4);
  assert.equal(emptyExhausted.result.reason, "model_error");

  const create = (id: string) => message([call(id, "Write", { file_path: id, content: "draft" })], "tool_use");
  for (const active of [true, false]) {
    const edits = ["first", "second", "third"].map((id) => create(`coverage-${id}-${active}`));
    const review = await replay([...edits, done], { progressRecovery: active }, 8000, false, true);
    assert.equal(review.bodies.length, 4, "review never adds a request");
    assert.deepEqual(
      review.bodies.map((body) => JSON.stringify(body.messages).includes("every output path")),
      [false, false, active, false],
      "only the immediate request following the second consecutive edit receives the review",
    );
  }
  const renewed = await replay(
    [noAnswer, noAnswer, noAnswer, create("progress"), noAnswer, done],
    {},
    8000,
    false,
    true,
  );
  assert.equal(await readFile(join(cwd, "progress"), "utf8"), "draft");
  assert.equal(renewed.result.reason, "completed");
  assert.ok(renewed.bodies.every((body) => body.max_tokens === 8000));
  const refused = await replay([noAnswer, noAnswer, noAnswer, create("denied"), noAnswer, done], {}, 8000);
  assert.equal(refused.result.reason, "model_error");
  const once = await replay(
    [noAnswer, create("first"), noAnswer, noAnswer, noAnswer, create("second"), noAnswer, done],
    {},
    8000,
    false,
    true,
  );
  assert.equal(once.result.reason, "model_error");
  await writeFile(join(cwd, "target.txt"), "sample");
  const inspect = (id: string) => message([call(id, "Read", { file_path: "target.txt" })], "tool_use");
  const mixedWrites = (id: string) =>
    message(
      [
        call("new-" + id, "Write", { file_path: id, content: "new" }),
        call("blocked-" + id, "Write", { file_path: "target.txt", content: "invalid" }),
      ],
      "tool_use",
    );
  const mixed = await replay([mixedWrites("partial-write"), inspect("inspect-existing"), done], {}, 8000, false, true);
  assert.equal(await readFile(join(cwd, "target.txt"), "utf8"), "sample");
  assert.equal(await readFile(join(cwd, "partial-write"), "utf8"), "new");
  assert.match(
    JSON.stringify(mixed.bodies[1]!.messages),
    /Some edits succeeded.*Respect denials.*original entry point/,
  );
  assert.doesNotMatch(JSON.stringify(mixed.bodies[2]!.messages), /Some edits succeeded/);
  const disabledReview = await replay([mixedWrites("no-review"), done], { progressRecovery: false }, 8000, false, true);
  assert.doesNotMatch(JSON.stringify(disabledReview.bodies[1]!.messages), /Some edits succeeded/);
  const normal = await replay([create("clean-edit"), done], {}, 8000, false, true);
  assert.doesNotMatch(JSON.stringify(normal.bodies[1]!.messages), /original entry point/);
  const afterRead = await replay(
    [inspect("inspect"), noAnswer, noAnswer, noAnswer, create("recovered"), inspect("recheck"), done],
    {},
    8000,
    false,
    true,
  );
  assert.equal(afterRead.result.reason, "completed");
  assert.equal(await readFile(join(cwd, "recovered"), "utf8"), "draft");
  const beforeWrite = JSON.stringify(afterRead.bodies[4]!.messages);
  assert.match(beforeWrite, /sample/);
  assert.match(JSON.stringify(afterRead.bodies[2]!.messages), /8000 output tokens.*512 tokens/);
  assert.match(JSON.stringify(afterRead.bodies[5]!.messages), /intermediate step.*original requirements/);
  assert.match(JSON.stringify(afterRead.bodies[5]!.messages), /exact inputs.*representation and preconditions/);
  assert.doesNotMatch(JSON.stringify(afterRead.bodies[6]!.messages), /intermediate step|512 tokens/);
  assert.match(beforeWrite, /last continuation/);
  assert.match(beforeWrite, /one small edit/);
  assert.match(beforeWrite, /read-only/);
  assert.doesNotMatch(JSON.stringify(afterRead.bodies[5]!.messages), /Output token limit hit/);
  const planRetry = await replay([inspect("inspect"), noAnswer, noAnswer, done], {}, 8000, false, false, "plan");
  assert.doesNotMatch(JSON.stringify(planRetry.bodies), /one small edit|authorized change/);
  const interruptedRun = await replay([noAnswer, inspect("inspect"), noAnswer, done], {}, 8000);
  assert.doesNotMatch(JSON.stringify(interruptedRun.bodies[2]!.messages), /Output token limit hit/);
  assert.match(JSON.stringify(interruptedRun.bodies[3]!.messages), /No visible answer/);
  const partial = await replay([noAnswer, message([say("begin here")], "max_tokens"), noAnswer, done], {}, 8000);
  assert.match(JSON.stringify(partial.bodies[2]!.messages), /begin here.*Resume directly/);
  assert.match(JSON.stringify(partial.bodies[3]!.messages), /begin here.*Resume directly.*last continuation/);
  const split = await replay([noAnswer, cutoff, done], {}, 8000);
  assert.match(JSON.stringify(split.bodies[2]!.messages), /No tool ran/);
  assert.doesNotMatch(JSON.stringify(split.bodies[2]!.messages), /No visible answer|"cut"|"never"/);
  const postEdit = await replay([create("first-draft"), noAnswer, noAnswer, done], {}, 8000, false, true);
  assert.match(JSON.stringify(postEdit.bodies[3]!.messages), /latest version.*Do not repeat the edit/);
  const research = [inspect("r1"), inspect("r2"), inspect("r3"), inspect("r4"), noAnswer, done];
  const focused = await replay(research, {}, 8000);
  const finalRequest = JSON.stringify(focused.bodies.at(-1)!.messages);
  assert.equal(finalRequest.match(/Check your progress/g)?.length, 1);
  assert.match(finalRequest, /smallest testable change/);
  assert.match(finalRequest, /For a read-only task/);
  const disabled = await replay(research, { progressRecovery: false }, 8000);
  assert.doesNotMatch(JSON.stringify(disabled.bodies), /Check your progress|smallest testable change/);
  const plan = await replay(research, {}, 8000, false, false, "plan");
  assert.doesNotMatch(JSON.stringify(plan.bodies), /Check your progress|smallest testable change/);
  const noRenewal = await replay(
    [noAnswer, noAnswer, noAnswer, create("disabled"), noAnswer, done],
    { progressRecovery: false },
    8000,
    false,
    true,
  );
  assert.equal(noRenewal.result.reason, "model_error");
  const readsOnly = await replay([noAnswer, noAnswer, noAnswer, inspect("read"), noAnswer, done], {}, 8000);
  assert.equal(readsOnly.result.reason, "model_error");
  const checkRounds = Array.from({ length: 12 }, (_, i) =>
    message([call(`check${i}`, "Read", { file_path: "target.txt", limit: i + 1 })], "tool_use"),
  );
  const verified = await replay([create("checked"), ...checkRounds, noAnswer, noAnswer, done], {}, 8000, false, true);
  const historyAt = (n: number) => JSON.stringify(verified.bodies[n]!.messages);
  assert.doesNotMatch(historyAt(4), /Review the verification/);
  assert.match(historyAt(5), /Review the verification/);
  assert.equal(historyAt(13).match(/Review the verification/g)?.length, 1);
  assert.equal(historyAt(13).match(/Stop expanding/g)?.length, 1);
  assert.match(historyAt(14), /Output token limit hit\. Stop expanding/);
  assert.match(historyAt(15), /unfinished requirement/);
  assert.doesNotMatch(historyAt(14), /smallest testable change|Work through a single example/);
  assert.equal(verified.result.reason, "completed");
  const early = await replay(
    [create("early-check"), ...checkRounds, done],
    { verificationReminderRounds: 2 },
    8000,
    false,
    true,
  );
  const earlyHistory = (n: number) => JSON.stringify(early.bodies[n]!.messages);
  assert.doesNotMatch(earlyHistory(2), /Review the verification/);
  assert.match(earlyHistory(3), /Review the verification/);
  assert.doesNotMatch(earlyHistory(10), /Stop expanding/);
  assert.match(earlyHistory(11), /Stop expanding/);
  assert.equal(earlyHistory(13).match(/Review the verification/g)?.length, 1);
  // A large parallel batch is one round. Different temporary checks, even those
  // returning errors, do not constitute edits or replenish the reminders.
  const checks = new ProgressReminder();
  const operation = (toolName: string, id: number, isError = false) => ({
    toolUseId: String(id),
    toolName,
    toolInput: { command: `check ${id}` },
    result: { content: String(id), isError },
  });
  assert.ok(checks.observe([operation("Edit", 0)]));
  const hints: number[] = [];
  for (let n = 1; n <= 32; n++) {
    const batch =
      n === 1
        ? Array.from({ length: 8 }, (_, i) => operation("Read", 100 + i))
        : [operation(n % 2 ? "Bash" : "PowerShell", n, n === 3 || n === 9)];
    assert.equal(checks.observe(batch), false);
    if (checks.next(true)) hints.push(n);
  }
  assert.deepEqual(hints, [4, 10]);
  const readOnly = new ProgressReminder();
  for (let i = 1; i <= 8; i++) readOnly.observe([operation("Read", i)]);
  const neutral = readOnly.next(false);
  assert.match(neutral!, /requested findings/);
  assert.doesNotMatch(neutral!, /edit tool|testable change/);
  const withheld = await replay([create("withheld"), ...checkRounds, done]);
  assert.doesNotMatch(
    JSON.stringify(withheld.bodies),
    /Review the verification|Stop expanding|smallest testable change/,
  );
  for (const off of [{ progressRecovery: false }, { planReminder: false }]) {
    const quiet = await replay([create(Object.keys(off)[0]!), ...checkRounds, done], off, 8000, false, true);
    assert.doesNotMatch(JSON.stringify(quiet.bodies), /Review the verification|Stop expanding/);
  }
  const editedAgain = await replay(
    [create("draftA"), ...checkRounds.slice(0, 3), create("draftB"), ...checkRounds.slice(3, 6), done],
    {},
    8000,
    false,
    true,
  );
  assert.doesNotMatch(JSON.stringify(editedAgain.bodies), /Review the verification/);
  const longInspection = await replay([...checkRounds, done]);
  const inspection = JSON.stringify(longInspection.bodies.at(-1)!.messages);
  assert.equal(inspection.match(/Check your progress/g)?.length, 1);
  assert.equal(inspection.match(/Pause further experiments/g)?.length, 1);
  const planning = await replay([...checkRounds, done], {}, 8000, false, false, "plan");
  assert.doesNotMatch(
    JSON.stringify(planning.bodies),
    /smallest testable change|Review the verification|Pause further experiments/,
  );
  console.log("Only a successful edit can renew continuations, once. Plan mode and read-only work retain their scope.");

  const failure = (n: number, file = "missing.txt") =>
    message([call("t" + n, "Read", n % 2 ? { file_path: file, limit: 1 } : { limit: 1, file_path: file })], "tool_use");
  const stuck = await replay([failure(1), failure(2), failure(3), done]);
  assert.equal(stuck.bodies.length, 3);
  assert.doesNotMatch(JSON.stringify(stuck.bodies[1]!.messages), /different approach/);
  assert.match(JSON.stringify(stuck.bodies[2]!.messages), /different approach/);
  assert.match(stuck.result.stopMessage ?? "", /Read.*3/);
  assert.equal(stuck.result.reason, "model_error");
  assert.equal(stuck.events.filter((event) => event.type === "tool_completed").length, 3);
  const changed = await replay([failure(1), failure(2), failure(3, "different.txt"), failure(4), done]);
  assert.equal(changed.result.reason, "completed");
  const batch = message(
    [1, 2, 3].map((n) => call("read" + n, "Read", { file_path: "missing.txt" })),
    "tool_use",
  );
  const parallel = await replay([batch, done]);
  assert.equal(parallel.result.reason, "completed", "the model can adjust only after receiving the batch");
  assert.match(JSON.stringify(parallel.bodies[1]!.messages), /different approach/);
  const unlimited = await replay([failure(1), failure(2), failure(3), done], { repeatedFailureLimit: 0 });
  assert.equal(unlimited.result.reason, "completed");
  const limited = await replay([failure(1), done], { maxTurns: 1 });
  assert.equal(limited.result.reason, "max_turns");
  assert.match(limited.result.stopMessage ?? "", /features.maxTurns/);
  assert.equal(
    limited.events.find((event) => event.type === "turn_completed")?.stopMessage,
    limited.result.stopMessage,
  );
  console.log("Identical tool failures warn before stopping and changed arguments reset the count.");
  await import("./test-progress-observation.js");

  // No shell process. Verify the model receives the suggestion separately from
  // tool results, and only after two failures since the latest user input.
  const mockShell: Tool = {
    name: "Bash",
    description: "fixture",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
    isReadOnly: () => true,
    isEnabled: () => true,
    async call({ command }) {
      return {
        content: `Command: ${command}\nRead-only: true\nSandbox: enabled\nExit code: 1\n\nSTDERR:\nValueError: malformed record\n`,
        isError: true,
      };
    },
  };
  // Controller receipts guide the existing reminder, even when the shell
  // text claims the opposite. Do not add a model call to ask for verification.
  {
    const { SHELL_OUTCOME } = await import("../tools/Tool.js");
    const commands = ["first", "second", "third", "last"].map((command) =>
      message([call(command, "Bash", { command })], "tool_use"),
    );
    const script = [create("report"), ...commands, done];
    const server = createReplayServer(script.map((response) => ({ response })));
    await server.start();
    try {
      await writeFile(
        join(settings, "settings.json"),
        JSON.stringify({ models: { main: replayProfile(server.baseURL) } }),
      );
      const loop = query({
        model: "main",
        tools: [
          {
            ...mockShell,
            async call({ command }) {
              const exitCode = command === "first" ? 1 : 0;
              return {
                content: "Exit code: 0",
                isError: exitCode !== 0,
                [SHELL_OUTCOME]: { exitCode, stopped: false, readOnly: true, stderr: false, truncated: false },
              };
            },
          },
          {
            ...submit,
            name: "Write",
            capabilities: { writes: "workspace" },
            async call() {
              return { content: "written" };
            },
          },
        ],
        messages: [{ role: "user", content: "Update a report." }],
        toolContext: { cwd },
        onPermissionRequest: async () => "allow_once",
      });
      let next = await loop.next();
      while (!next.done) next = await loop.next();
      assert.equal(next.value.reason, "completed");
      assert.equal(server.exchanges.length, script.length);
      const advice = /later clean exits cover/;
      assert.deepEqual(
        server.exchanges.map(({ request }) => advice.test(JSON.stringify(request.body.messages))),
        [false, false, false, false, false, true],
      );
      const notes = next.value.state.messages.filter((m) => advice.test(String(m.content)));
      assert.equal(notes.length, 1);
      assert.equal(markedMessageSource(notes[0]!), "meta");
    } finally {
      await server.close();
    }
  }
  // A lost receipt is neither a verified edit nor permission to replay it.
  // A new user instruction supersedes any pending retry advice, even if the
  // user and the recovery hint happen to use the same prefix.
  for (const interrupt of [false, true]) {
    const action = message([call("apply", "Bash", { command: "apply" })], "tool_use");
    const server = createReplayServer([action, noAnswer, noAnswer, done].map((response) => ({ response })));
    await server.start();
    try {
      const profile = { ...replayProfile(server.baseURL), maxTokens: 8192 };
      await writeFile(join(settings, "settings.json"), JSON.stringify({ models: { main: profile } }));
      const before: number = applied;
      const correction = "Output token limit hit. Only report the status.";
      const loop = query({
        model: "main",
        tools: [
          { ...mockShell, call: submit.call, isReadOnly: () => false },
          { ...submit, name: "Write", capabilities: { writes: "workspace" } },
        ],
        messages: [{ role: "user", content: "Check the change." }],
        toolContext: { cwd },
        onPermissionRequest: async () => "allow_once",
        beforeModelCall: async () =>
          interrupt && server.exchanges.length === 3 ? [{ role: "user", content: correction }] : [],
      });
      let next = await loop.next();
      while (!next.done) next = await loop.next();
      assert.equal(next.value.reason, "completed");
      assert.equal(applied - before, 1);
      assert.equal(server.exchanges.length, 4);
      assert.ok(server.exchanges.every(({ request }) => request.body.max_tokens === 8192));
      assert.match(
        JSON.stringify(server.exchanges[2]!.request.body.messages),
        /Check the target state first.*Do not repeat.*short read-only check/,
      );
      const history = JSON.stringify(server.exchanges.at(-1)!.request.body.messages);
      assert.match(history, /Check the change.*receipt lost/);
      assert.equal(history.match(/Output token limit hit\./g)?.length, 1);
      if (interrupt) {
        assert.ok(history.includes(correction));
        assert.doesNotMatch(history, /single example|authorized change/);
      } else {
        assert.match(history, /Check the target state first.*Do not repeat.*authorized change/);
      }
    } finally {
      await server.close();
    }
  }
  for (const permissionMode of ["default", "plan"] as const) {
    const calls = [1, 2, 3, 4].map((n) => message([call(`b${n}`, "Bash", { command: `check\n# ${n}` })], "tool_use"));
    const server = createReplayServer([...calls, done].map((response) => ({ response })));
    await server.start();
    try {
      await writeFile(
        join(settings, "settings.json"),
        JSON.stringify({ models: { main: replayProfile(server.baseURL) } }),
      );
      const loop = query({
        model: "main",
        tools: [mockShell],
        messages: [{ role: "user", content: "check" }],
        toolContext: { cwd },
        permissionMode,
        beforeModelCall: async () => (server.exchanges.length === 1 ? [{ role: "user", content: "change scope" }] : []),
      });
      let next = await loop.next();
      while (!next.done) next = await loop.next();
      assert.equal(next.value.reason, "completed");
      const hints = next.value.state.messages.filter((m) => JSON.stringify(m.content).includes("same diagnostic"));
      assert.equal(hints.length, permissionMode === "plan" ? 0 : 1);
      if (hints.length) assert.equal(markedMessageSource(hints[0]!), "meta");
      const counts = server.exchanges.map(
        ({ request }) => JSON.stringify(request.body.messages).match(/same diagnostic/g)?.length ?? 0,
      );
      assert.deepEqual(counts, permissionMode === "plan" ? [0, 0, 0, 0, 0] : [0, 0, 0, 1, 1]);
    } finally {
      await server.close();
    }
  }

  const launch = message(
    [call("agent", "Agent", { prompt: "Find notes.", description: "Search this workspace", subagent_type: "Explore" })],
    "tool_use",
  );
  const bash = message([call("shell", "Bash", { command: "touch unapproved.txt" })], "tool_use");
  const explore = await replay([launch, bash, done, done]);
  const names = (explore.bodies[1]!.tools as { name: string }[]).map((tool) => tool.name);
  assert.deepEqual(names.sort(), ["Bash", "Glob", "Grep", "Read"]);
  assert.match(JSON.stringify(explore.bodies[2]!.messages), /read-only/i);
  assert.ok(
    !explore.events.some(
      (e) => e.type === "request_opened" && e.request.kind === "permission" && e.request.toolName === "Bash",
    ),
  );
  const shellGuard: Tool = {
    name: "Bash",
    description: "Exercise the dispatch guard without launching a shell.",
    inputSchema: { type: "object" },
    isReadOnly: () => true,
    isEnabled: () => true,
    async call() {
      return { content: "executed" };
    },
  };
  for (const input of [
    { command: "pwd" },
    { command: "pwd", run_in_background: true },
    { command: "pwd", dangerouslyDisableSandbox: true },
    { command: "git status && touch changed.txt" },
  ]) {
    const execution = await runTools(
      [{ type: "tool_use", id: "cmd", name: "Bash", input }],
      { cwd },
      { readOnlyShell: true, availableTools: [shellGuard] },
    );
    assert.equal(
      execution.executions[0]?.result.content === "executed",
      input.command === "pwd" && Object.keys(input).length === 1,
    );
  }
  const capped = await replay([launch, failure(1), done], { subagentMaxTurns: 1 });
  assert.match(JSON.stringify(capped.bodies[2]!.messages), /features.subagentMaxTurns/);
  console.log("Built-in Explore allows only search, read and read-only foreground shell commands.");

  const observed: unknown[] = [];
  const fixture: Tool = {
    name: "TypedTool",
    description: "fixture",
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 1 },
        enabled: { type: "boolean" },
        amounts: { type: "array", items: { type: "number" } },
        text: { type: "string" },
      },
    },
    isReadOnly: () => true,
    isEnabled: () => true,
    isConcurrencySafe: (input) => {
      observed.push(input);
      return true;
    },
    async call(input) {
      observed.push(input);
      return { content: "ok" };
    },
  };
  const original = { enabled: "false", count: "10", amounts: ["-2.5", "1e2"], text: "10" };
  const typed = { enabled: false, count: 10, amounts: [-2.5, 100], text: "10" };
  const run = await runTools(
    [{ type: "tool_use", id: "typed", name: fixture.name, input: original }],
    { cwd },
    { availableTools: [fixture] },
  );
  assert.equal(run.executions[0]?.result.content, "ok");
  assert.equal(observed.length, 2);
  for (const input of observed) assert.deepEqual(input, typed);
  const permissionInputs: unknown[] = [];
  const asks: Tool = { ...fixture, isReadOnly: () => false };
  const denied = await runTools(
    [{ type: "tool_use", id: "ask", name: asks.name, input: original }],
    { cwd },
    {
      availableTools: [asks],
      onPermissionRequest: async (request) => {
        permissionInputs.push(request.input);
        return "deny";
      },
    },
  );
  assert.deepEqual(permissionInputs, [typed]);
  assert.ok(denied.executions[0]?.result.isError);
  assert.equal(original.enabled, "false");
  assert.equal(original.amounts[0], "-2.5");
  for (const count of [
    "",
    " ",
    "01",
    "0",
    "-1",
    "1.2",
    "1foo",
    " 10",
    "Infinity",
    "1e1000",
    "9007199254740993",
    true,
  ]) {
    assert.equal(validateToolInput(fixture, { count }).ok, false, String(count));
  }
  for (const enabled of ["True", "1", "yes", 1, null]) assert.equal(validateToolInput(fixture, { enabled }).ok, false);
  const numeric = message([call("n", "Read", { file_path: "missing.txt", limit: "10" })], "tool_use");
  const strict = await replay([numeric, done], { coerceToolInput: false });
  assert.match(JSON.stringify(strict.bodies[1]!.messages), /Invalid input for Read/);
  const converted = await replay([numeric, done]);
  assert.doesNotMatch(JSON.stringify(converted.bodies[1]!.messages), /Invalid input for Read/);
  const called = converted.events.find((event) => event.type === "tool_completed");
  assert.equal(called?.input.limit, 10);
  console.log("Only unambiguous JSON scalars normalize, before scheduling, permissions and execution.");
} finally {
  process.chdir(tmpdir());
  await rm(root, { recursive: true, force: true });
}
