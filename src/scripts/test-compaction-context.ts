/**
 * What compaction keeps for the model (#206).
 *
 * Clearing old tool results: results of tools the model can call again, a
 * thousand characters or longer and outside the recent messages, are
 * replaced by a note naming the call, when the conversation reaches
 * `compaction.microcompactThreshold` of the window or has been idle for
 * `compaction.microcompactIdleMinutes`. With the conversation's record of
 * cleared content the history keeps every result and only the model's view
 * changes; no boundary marker is added; the size the summary decision uses
 * leaves out what clearing saved.
 *
 * The summary: the analysis draft is left out, a summary cut off at the
 * output limit is asked for once more and is an error the second time, a
 * request too long for the summary model drops its earliest messages and the
 * summary says so, and the output limit follows the model's window.
 *
 * The state a summary brings back: the files the summarized messages read or
 * changed, most recent first, as they are on disk, within the budget and the
 * allowed roots; the open plan items and the plan file; the switches that
 * turn each part off.
 *
 * In a session: a turn whose results pass the clearing threshold sends the
 * model notes while the session's messages keep the results, with no summary.
 *
 * Run: node --import tsx src/scripts/test-compaction-context.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-compaction-context-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
const outside = path.join(root, "outside");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(cwd, { recursive: true }),
  mkdir(outside, { recursive: true }),
]);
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

const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const { installHarness, uninstallHarness } = await import("../harness/active.js");
const { ClearedContent, compactMessages, estimateSentTokens, extractSummary, modelView, OLD_TOOL_RESULT_PLACEHOLDER } =
  await import("../context/compaction.js");
const { RESTORED_STATE_HEADING, restoreWorkingState } = await import("../context/compactionRestore.js");
const { estimateMessageTokens, getAutoCompactThreshold } = await import("../utils/tokens.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { createAgentRuntime } = await import("../sdk/index.js");
type MessageParam = import("@anthropic-ai/sdk/resources/messages.js").MessageParam;

const userSettings = path.join(home, ".easy-agent", "settings.json");
const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value, null, 2));

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/** Run `fn` with `compaction` as the active Agent's compaction settings. */
async function withCompaction<T>(compaction: Record<string, unknown>, fn: () => Promise<T> | T): Promise<T> {
  const resolved = resolveHarnessFromInputs({
    layers: [{ source: "user", path: null, raw: { harnesses: { a: { compaction } } } }],
    workspaceTrusted: true,
    env: {},
    name: "a",
  });
  assert.deepEqual(
    resolved.issues.filter((issue) => issue.level === "error"),
    [],
  );
  installHarness(resolved);
  try {
    return await fn();
  } finally {
    uninstallHarness();
  }
}

await writeJson(userSettings, {
  model: FIXTURE_MODEL,
  models: { [FIXTURE_MODEL]: { ...fixtureProfile(fixture.baseURL), capabilities: { contextWindow: 200_000 } } },
});
resetSettingsCache();

const isSummaryRequest = (request: RecordedRequest) =>
  JSON.stringify(request.system ?? "").includes("Your task is to create a detailed summary");
const summaryInput = (request: RecordedRequest) => JSON.stringify(request.messages);
const text = (value: unknown) => JSON.stringify(value);

/** Pairs of a call and its result; `results[i]` is the i-th result's text. */
function calls(entries: Array<{ name: string; input: Record<string, unknown>; result: string }>): MessageParam[] {
  return entries.flatMap(({ name, input, result }, index): MessageParam[] => [
    { role: "assistant", content: [{ type: "tool_use", id: `toolu_${index}`, name, input }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${index}`, content: result }] },
  ]);
}
const textTurns = (count: number, from = 0): MessageParam[] =>
  Array.from({ length: count }, (_, index) => ({
    role: (from + index) % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `message ${from + index}`,
  }));
const big = (label: string, size = 1_200) => `${label}\n${"x".repeat(size)}`;
const noteCount = (messages: MessageParam[]) => text(messages).split(OLD_TOOL_RESULT_PLACEHOLDER).length - 1;

try {
  await check("display history respects rewrites, retained tails, clears and attachment ownership", async () => {
    const { compactedHistory } = await import("../session/compactedHistory.js");
    type Entry = import("../session/storage.js").TranscriptEntry;
    const line = (message: MessageParam, messageId: string | null = "turn"): Entry => ({
      type: "message",
      ...(messageId ? { messageId } : {}),
      role: message.role === "assistant" ? "assistant" : "user",
      message,
      timestamp: "now",
    });
    const prompt = (content: string) => line({ role: "user", content });
    const boundary = (reason?: "clear" | "rewind"): Entry => ({
      type: "compaction",
      trigger: reason ? "manual" : "auto",
      timestamp: "now",
      ...(reason ? { reason } : {}),
    });
    const snapshot = (tail = false) => [
      prompt(
        `This session is being continued from a previous conversation. ${tail ? "Recent messages are preserved verbatim." : ""}`,
      ),
      line({ role: "assistant", content: "[CompactBoundary] type=auto messages=5" }),
    ];
    const image = (data: string) =>
      ({ type: "image", source: { type: "base64", media_type: "image/png", data } }) as const;
    const records = [
      prompt("before clear"),
      boundary(),
      ...snapshot(),
      boundary("clear"),
      line({ role: "user", content: [image("pasted")] }),
      line({
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "opaque" },
          { type: "tool_use", name: "Read", id: "photo", input: {} },
        ],
      }),
      line({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "photo",
            content: [image("encoded-tool-bytes"), { type: "text", text: "dimensions" }],
          },
        ],
      }),
      prompt("preserved"),
      boundary(),
      ...snapshot(true),
      line({ role: "user", content: "preserved" }, null), // A custom strategy can copy the message without its turn ID.
      prompt("rewound"),
      boundary("rewind"),
      ...snapshot(true),
      prompt("preserved"),
      prompt("again"),
      boundary(),
      ...snapshot(),
      prompt("again"),
    ];
    const original = JSON.stringify(records);
    const segments = compactedHistory(records);
    assert.deepEqual(
      segments.map((part) => part.length),
      [3, 4],
    );
    const display = JSON.stringify(segments);
    assert.doesNotMatch(display, /before clear|rewound|encoded-tool-bytes|opaque/);
    assert.match(display, /pasted/);
    assert.match(display, /dimensions/);
    assert.deepEqual(
      segments
        .flat()
        .filter((m) => m.content === "preserved" || m.content === "again")
        .map((m) => m.content),
      ["preserved", "again"],
    );
    assert.equal(JSON.stringify(records), original);
    assert.deepEqual(compactedHistory([...records, boundary("clear"), prompt("fresh")]), []);
    assert.deepEqual(compactedHistory([prompt("old"), boundary(), prompt("legacy clear")]), []);
  });

  console.log("Clearing old tool results");

  // Eight pairs, the last eight messages kept: the first four results are old.
  const history = (): MessageParam[] =>
    calls([
      { name: "Read", input: { file_path: "src/a.ts", offset: 40 }, result: big("read a") },
      { name: "Bash", input: { command: "npm test\n--verbose" }, result: big("tests") },
      { name: "Grep", input: { pattern: "TODO", path: "src" }, result: "short grep output" },
      { name: "Edit", input: { file_path: "src/a.ts", old_string: "a", new_string: "b" }, result: big("edited") },
      { name: "Read", input: { file_path: "src/b.ts" }, result: big("read b") },
      { name: "Read", input: { file_path: "src/c.ts" }, result: big("read c") },
      { name: "Read", input: { file_path: "src/d.ts" }, result: big("read d") },
      { name: "Read", input: { file_path: "src/e.ts" }, result: big("read e") },
    ]);
  // A threshold every conversation passes, and one no small conversation does.
  const low = { contextWindow: 100_000, microcompactThreshold: 0.001 };
  const high = { contextWindow: 100_000, microcompactThreshold: 1 };

  // Each response from this provider starts its call ids at toolu_0.
  const reusedIdHistory = (): MessageParam[] => [
    ...calls([{ name: "Read", input: { file_path: "first.ts" }, result: big("first") }]),
    ...calls([{ name: "Bash", input: { command: "pwd" }, result: big("second") }]),
    ...calls([{ name: "Read", input: { file_path: "recent.ts" }, result: big("recent") }]),
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_0", name: "Read", input: { file_path: "private.ts" } }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_0", is_error: true, content: "Permission denied." }],
    },
  ];

  await check("reused call ids keep distinct notes, recent results and the latest denial", async () => {
    await withCompaction({ ...low, keepRecentMessages: 4, microcompactMinMessages: 6 }, async () => {
      const messages = reusedIdHistory();
      const cleared = new ClearedContent();
      await compactMessages(messages, undefined, { model: FIXTURE_MODEL, cleared });
      const view = modelView(messages, cleared);
      assert.equal(noteCount(view), 2);
      assert.match(text(view[1]), /Read first\.ts/);
      assert.match(text(view[3]), /Bash pwd/);
      assert.deepEqual(view.slice(4), messages.slice(4));
      assert.equal(cleared.size, 2);
      cleared.reset();
      assert.equal(modelView(messages, cleared), messages);
    });
  });

  await check("a later call with the same id cannot stand in for a call just outside the preserved tail", async () => {
    await withCompaction({ ...high, keepRecentMessages: 3 }, async () => {
      const messages = reusedIdHistory();
      fixture.script([{ kind: "text", text: "<summary>done</summary>" }]);
      const result = await compactMessages(messages, undefined, { force: true, model: FIXTURE_MODEL });
      assert.deepEqual(result.messages.slice(2), messages.slice(4));
    });
  });

  await check(
    "old results of tools that can be called again are cleared; small, recent, and edit results stay",
    async () => {
      await withCompaction(low, async () => {
        const messages = history();
        const result = await compactMessages(messages, undefined, { model: FIXTURE_MODEL });
        assert.equal(result.didMicroCompact, true);
        assert.equal(result.didCompact, false);
        assert.equal(noteCount(result.messages), 2, "the old Read and Bash results");
        const sent = text(result.messages);
        assert.match(
          sent,
          /\[Old tool result cleared to save context: Read src\/a\.ts from line 40\. Call the tool again/,
        );
        assert.match(sent, /cleared to save context: Bash npm test…\. Call/, "a command is named by its first line");
        assert.ok(sent.includes("short grep output"), "a result under a thousand characters stays");
        assert.ok(sent.includes("edited\\n"), "an Edit result stays: calling it again would change the file");
        for (const label of ["read b", "read c", "read d", "read e"])
          assert.ok(sent.includes(label), `${label} is recent`);
        assert.ok(!sent.includes("read a\\n"), "the cleared result is gone from what the model sees");
      });
    },
  );

  await check(
    "with the conversation's record the history keeps the results and only the model's view changes",
    async () => {
      await withCompaction(low, async () => {
        const messages = history();
        const before = text(messages);
        const cleared = new ClearedContent();
        const result = await compactMessages(messages, undefined, { model: FIXTURE_MODEL, cleared });
        assert.equal(result.messages, messages, "the same conversation comes back");
        assert.equal(text(messages), before, "nothing in it changed");
        assert.equal(cleared.size, 2);
        assert.equal(noteCount(modelView(messages, cleared)), 2, "the view has the notes");
        assert.equal(modelView(messages, new ClearedContent()), messages, "an empty record changes nothing");
        assert.ok(
          !result.messages.some(
            (message) => typeof message.content === "string" && message.content.startsWith("[CompactBoundary]"),
          ),
          "clearing adds no boundary marker",
        );

        const again = await compactMessages(messages, undefined, { model: FIXTURE_MODEL, cleared });
        assert.equal(again.didMicroCompact, false, "results already cleared are not cleared again");
        assert.equal(cleared.size, 2);
      });
    },
  );

  await check("below the threshold nothing is cleared unless the conversation has been idle", async () => {
    await withCompaction(high, async () => {
      const messages = history();
      const busy = await compactMessages(messages, undefined, { model: FIXTURE_MODEL, idleMs: 59 * 60_000 });
      assert.equal(busy.didMicroCompact, false);
      assert.equal(busy.messages, messages);
      const idle = await compactMessages(messages, undefined, { model: FIXTURE_MODEL, idleMs: 60 * 60_000 });
      assert.equal(idle.didMicroCompact, true, "an hour without a response clears");
      assert.equal(noteCount(idle.messages), 2);
    });
    await withCompaction({ ...high, microcompactIdleMinutes: 0 }, async () => {
      const result = await compactMessages(history(), undefined, { model: FIXTURE_MODEL, idleMs: 24 * 60 * 60_000 });
      assert.equal(result.didMicroCompact, false, "microcompactIdleMinutes 0 turns the idle trigger off");
    });
    await withCompaction({ ...low, microcompact: false }, async () => {
      const result = await compactMessages(history(), undefined, { model: FIXTURE_MODEL, idleMs: 24 * 60 * 60_000 });
      assert.equal(result.didMicroCompact, false, "microcompact off clears nothing");
    });
  });

  await check("a mixed Read result budgets media once, without counting encoded bytes as text", async () => {
    const png = (data: string) =>
      ({ type: "image", source: { type: "base64", media_type: "image/png", data } }) as const;
    const image = png("a".repeat(1_978_000));
    const pdf = {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "b".repeat(600_000) },
    } as const;
    const caption = { type: "text", text: "Read image preview.png" } as const;
    type Result = Extract<Exclude<MessageParam["content"], string>[number], { type: "tool_result" }>;
    const result = (content?: Result["content"]): MessageParam => ({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "read", content }],
    });
    const plain = estimateMessageTokens(result([caption]));
    const media =
      estimateMessageTokens({ role: "user", content: [image, pdf] }) -
      estimateMessageTokens({ role: "user", content: [] });
    assert.ok(media > 0);
    assert.equal(estimateMessageTokens(result([caption, image, pdf])), plain + media);
    assert.equal(
      estimateMessageTokens(result([caption, image])),
      estimateMessageTokens(result([caption, png("AAAA")])),
    );
    assert.equal(estimateMessageTokens(result([caption, { type: "tool_reference", tool_name: "Read" }])), plain);
    assert.ok(estimateMessageTokens(result()) > 0);
    assert.ok(estimateMessageTokens(result([image, { type: "text", text: "x".repeat(200_000) }])) > 90_000);

    await withCompaction({ contextWindow: 1_050_000 }, async () => {
      const usage = { input_tokens: 31_230, output_tokens: 31 };
      const messages: MessageParam[] = [
        { role: "user", content: "review the preview" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "preview.png" } }],
        },
        result([caption, image]),
      ];
      const options = { model: FIXTURE_MODEL, usage, usageAnchorIndex: 1, cleared: new ClearedContent() };
      const estimated = estimateSentTokens(messages, options.cleared, options);
      assert.ok(estimated > 31_261 && estimated < 35_000, String(estimated));
      const requests = fixture.requests.length;
      const compacted = await compactMessages(messages, undefined, options);
      assert.equal(compacted.didCompact, false);
      assert.equal(compacted.didMicroCompact, false);
      assert.equal(fixture.requests.length, requests);
      assert.equal(compacted.messages[2], messages[2]);
    });
  });

  await check("old images are collapsed in the view and kept in the history", async () => {
    await withCompaction(low, async () => {
      const image: MessageParam = {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
        ],
      };
      const messages = [image, ...textTurns(11, 1)];
      const cleared = new ClearedContent();
      const result = await compactMessages(messages, undefined, { model: FIXTURE_MODEL, cleared });
      assert.equal(result.didMicroCompact, true);
      assert.ok(text(messages).includes("iVBORw0KGgo="), "the history keeps the image");
      const view = text(modelView(messages, cleared));
      assert.ok(!view.includes("iVBORw0KGgo=") && view.includes("[image]"), "the model sees a placeholder");
    });
  });

  await check("the summary decision leaves out what clearing saved", async () => {
    const results = (count: number) =>
      calls(
        Array.from({ length: count }, (_, index) => ({
          name: "Read",
          input: { file_path: `f${index}.ts` },
          result: big(`file ${index}`, 20_000),
        })),
      );
    await withCompaction({ contextWindow: 100_000 }, async () => {
      const threshold = getAutoCompactThreshold(FIXTURE_MODEL);
      const messages = results(8);
      // The last response reported a size just past the threshold.
      const usage = { input_tokens: threshold + 100, output_tokens: 0 };
      const anchored = { model: FIXTURE_MODEL, usage, usageAnchorIndex: messages.length - 1 };
      fixture.requests.length = 0;
      fixture.script([{ kind: "text", text: "<summary>never</summary>" }]);
      const freed = await compactMessages(messages, undefined, { ...anchored, cleared: new ClearedContent() });
      assert.equal(freed.didMicroCompact, true);
      assert.equal(freed.didCompact, false, "clearing brought the size under the threshold");
      assert.ok(!fixture.requests.some(isSummaryRequest));

      // Until the next response, estimates from this usage take off what was cleared.
      const record = new ClearedContent();
      await compactMessages(messages, undefined, { ...anchored, cleared: record });
      assert.ok(record.unsentSavings > 0);
      assert.equal(estimateSentTokens(messages, record, anchored), Math.max(0, threshold + 100 - record.unsentSavings));
      record.markSent();
      assert.equal(estimateSentTokens(messages, record, anchored), threshold + 100, "a new response counts it");
      assert.equal(
        estimateSentTokens(messages, record, {}),
        estimateSentTokens(modelView(messages, record), undefined, {}),
        "without usage the cleared view is counted",
      );

      await withCompaction({ contextWindow: 100_000, microcompact: false }, async () => {
        fixture.script([{ kind: "text", text: "<summary>summarized</summary>" }]);
        const summarized = await compactMessages(messages, undefined, anchored);
        assert.equal(summarized.didCompact, true, "without clearing the same size is summarized");
      });
    });
  });

  console.log("The summary");

  await check("a short reactive summary keeps every unanswered prompt and attachment verbatim", async () => {
    const pending: MessageParam[] = [
      { role: "user", content: "continue, but leave the README alone" },
      {
        role: "user",
        content: [
          { type: "text", text: "look at this" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
        ],
      },
    ];
    const messages = [...textTurns(2), ...pending];
    fixture.script([{ kind: "text", text: "<summary>previous work</summary>" }]);
    const result = await compactMessages(messages, undefined, {
      model: FIXTURE_MODEL,
      force: true,
      trigger: "reactive",
    });
    assert.deepEqual(result.messages.slice(2), pending);
  });

  await check("a stop at the output limit overrides even a closing tag, and drafts stay out", () => {
    assert.ok("problem" in extractSummary("<summary>seems complete</summary>", "max_tokens"));
    assert.ok("problem" in extractSummary("<SUMMARY>cut", "end_turn"));
    assert.ok("problem" in extractSummary("cut</summary", "end_turn"));
    assert.deepEqual(extractSummary("<SUMMARY><analysis>draft</analysis>keep</SUMMARY>", "end_turn"), {
      summary: "keep",
    });
  });

  await check("clearing uses the configured minimum size and history length, and keeps error details", async () => {
    await withCompaction(
      { ...low, keepRecentMessages: 2, microcompactMinMessages: 6, microcompactMinChars: 300 },
      async () => {
        const messages = calls(
          ["first", "error", "last"].map((label) => ({
            name: "Read",
            input: { file_path: label },
            result: big(label, 500),
          })),
        );
        const failure = messages[3]!.content[0]!;
        assert.ok(typeof failure !== "string" && failure.type === "tool_result");
        failure.is_error = true;
        const result = await compactMessages(messages, undefined, { model: FIXTURE_MODEL });
        assert.equal(noteCount(result.messages), 1);
        assert.match(text(result.messages), /Read first/);
        assert.ok(text(result.messages).includes(big("error", 500).replace("\n", "\\n")));
      },
    );
  });

  await check("summary limits and request retries respect the Harness", async () => {
    await withCompaction({ summaryMaxTokens: 512, summaryResultChars: 128, summaryTrimRetries: 0 }, async () => {
      fixture.requests.length = 0;
      fixture.script([{ kind: "text", text: "<summary>done</summary>" }]);
      const messages: MessageParam[] = [
        ...calls([{ name: "Read", input: { file_path: "sample" }, result: big("sample", 1000) }]),
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private draft", signature: "secret" },
            { type: "text", text: "work" },
          ],
        },
        ...textTurns(9),
      ];
      const first = messages[0]!.content;
      assert.ok(Array.isArray(first) && first[0]?.type === "tool_use");
      Object.assign(first[0], { thoughtSignature: "secret-tool-signature" });
      await compactMessages(messages, undefined, { force: true, model: FIXTURE_MODEL });
      const request = fixture.requests.find(isSummaryRequest)!;
      assert.equal(request.body.max_tokens, 512);
      assert.match(summaryInput(request), /879 characters left out/);
      assert.match(summaryInput(request), /toolu_0.*Read.*file_path/);
      assert.match(JSON.stringify(first[0]), /secret-tool-signature/);
      assert.doesNotMatch(summaryInput(request), /private draft|secret/);
      fixture.requests.length = 0;
      fixture.script([{ kind: "error", status: 400, message: "prompt is too long: 300000 tokens > 200000" }]);
      await assert.rejects(
        compactMessages(messages, undefined, { force: true, model: FIXTURE_MODEL }),
        /prompt is too long/,
      );
      assert.equal(fixture.requests.filter(isSummaryRequest).length, 1);
    });
  });

  await check("the analysis draft is left out of the summary", async () => {
    assert.deepEqual(extractSummary("<analysis>draft</analysis>\n<summary>\nkept\n</summary>", "end_turn"), {
      summary: "kept",
    });
    assert.deepEqual(extractSummary("<analysis>draft</analysis>\nplain summary", "end_turn"), {
      summary: "plain summary",
    });
    assert.deepEqual(extractSummary("<analysis>draft that never closes", "end_turn"), {
      problem: "the summary is empty",
    });
    assert.deepEqual(extractSummary("<summary>half", "end_turn"), {
      problem: "the summary was cut off at the output limit",
    });
    assert.deepEqual(extractSummary("no tags but cut", "max_tokens"), {
      problem: "the summary was cut off at the output limit",
    });

    fixture.requests.length = 0;
    fixture.script([{ kind: "text", text: "<analysis>a long draft</analysis>\n<summary>the summary</summary>" }]);
    const result = await compactMessages(textTurns(12), undefined, { model: FIXTURE_MODEL, force: true });
    assert.equal(result.summary, "the summary");
    assert.ok(!text(result.messages).includes("a long draft"));
    const request = fixture.requests.find(isSummaryRequest)!;
    assert.ok(
      summaryInput(request).includes('[{\\"role\\":\\"user\\",\\"content\\":\\"message 0\\"}'),
      "the input is compact JSON",
    );
  });

  await check("summary JSON distinguishes context from identical user text without changing history", async () => {
    const { markLeadingSource, markMessageSource } = await import("../core/messageSources.js");
    const same = "[task-notification]\nExport approved";
    const hook = "Injected project details.\n\n";
    const user = { role: "user", content: same } as const;
    const history: MessageParam[] = [
      markMessageSource({ ...user }, "user_input"),
      markMessageSource({ ...user }, "background_notification"),
      { role: "user", content: "This session is being continued from a previous conversation. Earlier summary." },
      markLeadingSource<MessageParam>(
        {
          role: "user",
          content: [
            { type: "text", text: hook + "Correction: do not export." },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "SECRETBASE64" } },
          ],
        },
        "hook_output",
        hook,
      ),
      ...textTurns(10, 1),
    ];
    const before = text(history);
    fixture.script([{ kind: "text", text: "<summary>Current task.</summary>" }]);
    await compactMessages(history, undefined, { model: FIXTURE_MODEL, force: true });
    const request = fixture.requests.at(-1)!;
    assert.ok(isSummaryRequest(request));
    assert.match(text(request.system), /Preserve corrections and revocations/);
    const envelope = request.messages[0] as { role: string; content: string };
    assert.deepEqual(Object.keys(envelope).sort(), ["content", "role"]);
    assert.doesNotMatch(envelope.content, /SECRETBASE64/);
    const entries = JSON.parse(envelope.content.slice(envelope.content.indexOf("\n") + 1));
    assert.deepEqual(entries[0], user);
    assert.deepEqual(entries[1], { ...user, source: "background_notification" });
    assert.equal(entries[2].source, "compaction_summary");
    assert.deepEqual(entries[3].content, [
      { type: "text", source: "hook_output", text: hook },
      { type: "text", source: "user_input", text: "Correction: do not export." },
      { type: "text", source: "user_input", text: "[image]" },
    ]);
    assert.equal(text(history), before);
  });

  await check("a summary cut off at the output limit is asked for once more, shorter; twice is an error", async () => {
    const shorter = (request: RecordedRequest) =>
      JSON.stringify(request.system).includes("previous summary was cut off");
    fixture.requests.length = 0;
    fixture.script([
      { kind: "text", text: "<analysis>very long", stopReason: "max_tokens" },
      { kind: "text", text: "<summary>short</summary>" },
    ]);
    const result = await compactMessages(textTurns(12), undefined, { model: FIXTURE_MODEL, force: true });
    assert.equal(result.summary, "short");
    const requests = fixture.requests.filter(isSummaryRequest);
    assert.deepEqual(requests.map(shorter), [false, true]);

    const messages = textTurns(12);
    const before = text(messages);
    fixture.script([
      { kind: "text", text: "<summary>cut", stopReason: "max_tokens" },
      { kind: "text", text: "<summary>cut again", stopReason: "max_tokens" },
    ]);
    await assert.rejects(
      compactMessages(messages, undefined, { model: FIXTURE_MODEL, force: true }),
      /Compaction failed: the summary was cut off at the output limit twice\. The conversation is unchanged\./,
    );
    assert.equal(text(messages), before);
  });

  await check("a summary request too long for the model drops its earliest messages and says so", async () => {
    const tooLong: ScriptStep = { kind: "error", status: 400, message: "prompt is too long: 300000 tokens > 200000" };
    fixture.requests.length = 0;
    fixture.script([tooLong, { kind: "text", text: "<summary>the later part</summary>" }]);
    const result = await compactMessages(textTurns(20), undefined, { model: FIXTURE_MODEL, force: true });
    assert.match(
      result.summary ?? "",
      /^The earliest (\d+) messages did not fit in the summary request and are not covered by this summary\.\n\nthe later part/,
    );
    const dropped = Number(/^The earliest (\d+)/.exec(result.summary ?? "")![1]);
    assert.ok(dropped >= 5, `at least a quarter of the messages: ${dropped}`);
    const [first, second] = fixture.requests.filter(isSummaryRequest);
    assert.ok(summaryInput(first!).includes("message 0") && !summaryInput(second!).includes('message 0\\\\"'));
    assert.ok(!summaryInput(second!).includes('\\"message 0\\"'), "the retry leaves the first message out");

    fixture.script([tooLong, tooLong, tooLong, tooLong]);
    await assert.rejects(
      compactMessages(textTurns(20), undefined, { model: FIXTURE_MODEL, force: true }),
      /prompt is too long/,
    );
  });

  await check("the summary request shortens long results and leaves images out", async () => {
    const messages: MessageParam[] = [
      { role: "user", content: "read it" },
      ...calls([{ name: "Read", input: { file_path: "huge.txt" }, result: `HEAD${"h".repeat(20_000)}TAIL` }]),
      {
        role: "user",
        content: [
          { type: "text", text: "and this picture" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAA" } },
        ],
      },
      ...textTurns(8, 1),
    ];
    fixture.requests.length = 0;
    fixture.script([{ kind: "text", text: "<summary>s</summary>" }]);
    await compactMessages(messages, undefined, { model: FIXTURE_MODEL, force: true });
    const input = summaryInput(fixture.requests.find(isSummaryRequest)!);
    assert.ok(input.includes("HEAD") && input.includes("TAIL"), "the start and end of the result stay");
    assert.match(input, /\[… 16008 characters left out of the summary request …\]/);
    assert.ok(input.length < 8_000, `the request is small: ${input.length}`);
    assert.ok(!input.includes("iVBORw0KGgo") && input.includes("[image]"), "an image is a placeholder");
  });

  await check(
    "a conversation that cannot fit the summary model's window leaves out its earliest messages first",
    async () => {
      await withCompaction({ contextWindow: 20_000 }, async () => {
        // 30 messages of about 750 tokens each, past a 16000-token effective window.
        const long = Array.from(
          { length: 30 },
          (_, index): MessageParam => ({
            role: index % 2 === 0 ? "user" : "assistant",
            content: `turn ${index} ${"t".repeat(3_000)}`,
          }),
        );
        fixture.requests.length = 0;
        fixture.script([{ kind: "text", text: "<summary>the later part</summary>" }]);
        const result = await compactMessages(long, undefined, { model: FIXTURE_MODEL, force: true });
        const requests = fixture.requests.filter(isSummaryRequest);
        assert.equal(requests.length, 1, "no refused request first");
        assert.ok(!summaryInput(requests[0]!).includes("turn 0 "), "the earliest message is left out");
        assert.match(result.summary ?? "", /^The earliest \d+ messages did not fit in the summary request/);
        assert.ok(JSON.stringify(requests[0]!.messages).length / 4 < 16_000);
      });
    },
  );

  await check("the summary's output limit fits the window the model keeps for output", async () => {
    for (const [contextWindow, maxTokens] of [
      [200_000, 8_000],
      [20_000, 4_000],
    ] as const) {
      await withCompaction({ contextWindow }, async () => {
        fixture.requests.length = 0;
        fixture.script([{ kind: "text", text: "<summary>s</summary>" }]);
        await compactMessages(textTurns(12), undefined, { model: FIXTURE_MODEL, force: true });
        assert.equal(fixture.requests.find(isSummaryRequest)?.body.max_tokens, maxTokens);
      });
    }
  });

  console.log("The state a summary brings back");

  const lines = (count: number, label: string) =>
    Array.from({ length: count }, (_, index) => `${label} line ${index + 1}`).join("\n");
  await mkdir(path.join(cwd, "src"), { recursive: true });
  await Promise.all([
    writeFile(path.join(cwd, "src", "old.ts"), lines(5, "old")),
    writeFile(path.join(cwd, "src", "mid.ts"), lines(30, "mid")),
    writeFile(path.join(cwd, "src", "new.ts"), lines(20, "new")),
    writeFile(path.join(cwd, "src", "kept.ts"), lines(20, "kept")),
    writeFile(path.join(cwd, "src", "denied.ts"), lines(20, "denied")),
    // Valid UTF-8 with NUL bytes: a binary format, not text.
    writeFile(path.join(cwd, "src", "image.bin"), "PNG\u0000\u0000\u0000 header and data"),
    writeFile(path.join(outside, "secret.txt"), lines(20, "secret")),
  ]);
  const workedOn = (): MessageParam[] => [
    { role: "user", content: "work on the files" },
    ...calls([
      { name: "Read", input: { file_path: "src/old.ts" }, result: "old" },
      { name: "Read", input: { file_path: "src/kept.ts" }, result: "kept, read earlier" },
      { name: "Read", input: { file_path: path.join(outside, "secret.txt") }, result: "secret" },
      { name: "Read", input: { file_path: "src/image.bin" }, result: "binary" },
      { name: "Edit", input: { file_path: "src/mid.ts", old_string: "x", new_string: "y" }, result: "edited" },
      { name: "Write", input: { file_path: path.join(cwd, "src", "new.ts"), content: "..." }, result: "written" },
      { name: "Read", input: { file_path: "src/old.ts" }, result: "old again" },
    ]),
    // The most recent call was denied: its file was never shown.
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_denied", name: "Read", input: { file_path: "src/denied.ts" } }],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_denied", content: "Permission denied for Read", is_error: true },
      ],
    },
    ...textTurns(3, 1),
    // The kept messages read kept.ts again.
    ...calls([{ name: "Read", input: { file_path: "src/kept.ts" }, result: "kept" }]).map((message) =>
      JSON.parse(JSON.stringify(message).replaceAll("toolu_0", "toolu_kept")),
    ),
    ...textTurns(6, 0),
  ];
  const compactWorked = async (options: { planItems?: () => Promise<string | undefined> } = {}) => {
    fixture.script([{ kind: "text", text: "<summary>worked on files</summary>" }]);
    const result = await compactMessages(workedOn(), undefined, { model: FIXTURE_MODEL, force: true, cwd, ...options });
    return result.summary ?? "";
  };
  const restoredPaths = (summary: string) =>
    [...summary.matchAll(/<file path="([^"]+)" lines="([^"]+)">/g)].map((m) => `${m[1]} ${m[2]}`);

  await check("files the summarized messages worked on come back, most recent first, as they are on disk", async () => {
    await writeFile(path.join(cwd, "src", "mid.ts"), lines(30, "mid edited"));
    const summary = await compactWorked();
    assert.ok(summary.startsWith("worked on files\n\n"), "the summary comes first");
    assert.ok(summary.includes(RESTORED_STATE_HEADING));
    assert.deepEqual(restoredPaths(summary), [
      `src/old.ts 5`,
      `${path.join(cwd, "src", "new.ts")} 20`,
      "src/mid.ts 30",
    ]);
    assert.ok(summary.includes(" 1\tmid edited line 1"), "the content on disk now, numbered as Read numbers it");
    assert.ok(!summary.includes("secret line"), "a file outside the allowed roots is left out");
    assert.ok(!summary.includes("image.bin"), "a binary file is left out");
    assert.ok(!summary.includes("kept line"), "a file the kept messages read is there already");
    assert.ok(!summary.includes("denied line"), "a denied call brings nothing back");
  });

  await check("the budget and the file count bound what comes back", async () => {
    await withCompaction({ restoreFiles: 1 }, async () => {
      assert.deepEqual(restoredPaths(await compactWorked()), ["src/old.ts 5"], "restoreFiles 1: the most recent file");
    });
    await withCompaction({ restoreFiles: 0 }, async () => {
      assert.ok(!(await compactWorked()).includes(RESTORED_STATE_HEADING), "restoreFiles 0: none");
    });
    // About 800 characters: two short files whole, then the start of the third.
    await withCompaction({ restoreTokens: 200 }, async () => {
      const summary = await compactWorked();
      const restored = restoredPaths(summary);
      assert.deepEqual(restored.slice(0, 2), ["src/old.ts 5", `${path.join(cwd, "src", "new.ts")} 20`]);
      assert.match(restored[2] ?? "", /^src\/mid\.ts 1-\d+ of 30$/, "a file past the budget comes back in part");
      assert.match(summary, /\[lines \d+-30 left out; Read with offset \d+ for them\]/);
      const restoredText = summary.slice(summary.indexOf(RESTORED_STATE_HEADING));
      assert.ok(restoredText.length < 200 * 4 + 300, `within the budget: ${restoredText.length}`);
    });
  });

  await check(
    "files omitted from an oversized tail are eligible for restoration, but denied files stay out",
    async () => {
      const pending: MessageParam = { role: "user", content: "leave the README alone" };
      const history = [
        ...textTurns(10),
        ...calls([{ name: "Read", input: { file_path: "src/old.ts" }, result: big("oversized", 50_000) }]),
        pending,
      ];
      await withCompaction({ contextWindow: 20_000 }, async () => {
        fixture.script([{ kind: "text", text: "<summary>ran checks</summary>" }]);
        const result = await compactMessages(history, undefined, { model: FIXTURE_MODEL, force: true, cwd });
        assert.deepEqual(result.messages.at(-1), pending);
        assert.deepEqual(restoredPaths(result.summary ?? ""), ["src/old.ts 5"]);
        assert.ok(!text(result.messages).includes("toolu_0"), "the call and result leave together");
        const denied = await restoreWorkingState(history, [], {
          cwd,
          autoCompactThreshold: 4_000,
          permissions: { sessionRules: { deny: ["Read(src/old.ts)"], allow: [] } },
        });
        assert.equal(denied, undefined);
      });
      await withCompaction({ restoreFileBytes: 20 }, async () => {
        assert.equal(await restoreWorkingState(history, [], { cwd, autoCompactThreshold: 4_000 }), undefined);
      });
    },
  );

  await check("a later refusal shadows an earlier read across the compacted boundary", async () => {
    const file = path.join(cwd, "src", "denied.ts");
    const direct = calls([{ name: "Read", input: { file_path: "src/denied.ts" }, result: "earlier version" }]);
    // Reuse the id from the first read and refer to the same file by its absolute path.
    const refused: MessageParam[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_0", name: "Read", input: { file_path: file } }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_0", content: "Permission denied", is_error: true }],
      },
    ];
    const other = calls([{ name: "Read", input: { file_path: "src/old.ts" }, result: "old" }]);
    const correction: MessageParam = { role: "user", content: "Keep the new version private. Check only old.ts." };
    await withCompaction({ keepRecentMessages: 4, auto: false, microcompact: false }, async () => {
      for (const suffix of [[], textTurns(8, 1)]) {
        const history = [...textTurns(12), ...direct, ...other, ...textTurns(2, 1), ...refused, ...suffix, correction];
        const opts = { model: FIXTURE_MODEL, cwd };
        const before = fixture.requests.length;
        const uncompressed = await compactMessages(history, undefined, opts);
        assert.equal(uncompressed.didCompact, false);
        assert.equal(fixture.requests.length, before);
        fixture.script([{ kind: "text", text: "<summary>Initial file inspected.</summary>" }]);
        const compacted = await compactMessages(history, undefined, { ...opts, force: true });
        assert.equal(compacted.didCompact, true);
        assert.equal(fixture.requests.length, before + 1);
        assert.ok(isSummaryRequest(fixture.requests[before]!));
        for (const result of [uncompressed, compacted]) {
          assert.deepEqual(result.messages.at(-1), correction);
          assert.doesNotMatch(text(result.messages), /denied line/, "no current disk content after a refusal");
        }
        assert.deepEqual(restoredPaths(compacted.summary ?? ""), ["src/old.ts 5"]);
      }
    });
    const opts = { cwd, autoCompactThreshold: 4_000 };
    assert.equal(await restoreWorkingState([...direct, refused[0]!], [], opts), undefined, "unanswered call");
    assert.match(
      (await restoreWorkingState([...refused, ...direct], [], opts))!,
      /denied line/,
      "a fresh successful read is eligible again",
    );
  });

  await check("a draft plan conveys no approval and a later refusal prevents plan restoration", async () => {
    const { writePlan, resetPlanSlug } = await import("../context/plans.js");
    const file_path = await writePlan("Draft only. Wait for confirmation.");
    try {
      const opts = { cwd, autoCompactThreshold: 4_000 };
      const draft = await restoreWorkingState([], [], opts);
      assert.match(draft!, /Its presence does not imply approval/);
      assert.match(draft!, /Draft only/);
      const refused: MessageParam[] = [
        { role: "assistant", content: [{ type: "tool_use", id: "readPlan", name: "Read", input: { file_path } }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "readPlan", is_error: true, content: "Permission denied" }],
        },
      ];
      assert.equal(await restoreWorkingState([], refused, opts), undefined);
    } finally {
      resetPlanSlug();
    }
  });

  await check("restored items, plan and file headings all count toward the budget", async () => {
    const state = await restoreWorkingState(workedOn(), [], {
      cwd,
      autoCompactThreshold: 1_200,
      planItems: async () => "pending".repeat(50),
      planFile: async () => ({ path: "/plans/foo.md", content: "x".repeat(800) }),
    });
    assert.ok(state?.includes("pending") && state.length <= 1_200);
  });

  await check("restoring a notebook keeps cell sources, leaving out outputs and metadata", async () => {
    const file_path = "cells.ipynb";
    await writeJson(path.join(cwd, file_path), {
      cells: [
        {
          cell_type: "code",
          source: ["print(42)"],
          outputs: [{ text: "output-marker" }],
          metadata: { name: "meta-marker" },
        },
      ],
    });
    const history = calls([{ name: "Read", input: { file_path }, result: "print(42)" }]);
    const restored = await restoreWorkingState(history, [], { cwd, autoCompactThreshold: 4_000 });
    assert.ok(restored && restored.includes("print(42)"));
    assert.doesNotMatch(restored, /output-marker|meta-marker/);
  });

  await check("open plan items and the plan file come back; restorePlan off leaves them out", async () => {
    const planItems = async () => "Your plan's unfinished items:\n- [ ] write the tests";
    assert.ok((await compactWorked({ planItems })).includes("- [ ] write the tests"));
    await withCompaction({ restorePlan: false }, async () => {
      assert.ok(!(await compactWorked({ planItems })).includes("write the tests"));
    });

    const summarized = calls([{ name: "Read", input: { file_path: "src/old.ts" }, result: "old" }]);
    const restored = await restoreWorkingState(summarized, [], {
      cwd,
      autoCompactThreshold: 4_000, // a budget of 1000 tokens
      planFile: async () => ({ path: "/plans/p.md", content: `# Plan\n${"step\n".repeat(2_000)}` }),
    });
    assert.ok(
      restored?.startsWith(
        `${RESTORED_STATE_HEADING}\n\nSession plan file (/plans/p.md). Its presence does not imply approval.\n# Plan`,
      ),
    );
    assert.ok(restored?.includes("[… the rest of the plan file is left out]"), "the plan gets at most half the budget");
    assert.ok(restored?.includes('<file path="src/old.ts" lines="5">'), "the files keep the rest");
    assert.ok(restored!.length <= 4_000 + 100, `${restored!.length}`);
  });

  console.log("In a session");

  await check("each retry has its own trace id and the compaction decision links to the accepted summary", async () => {
    const runtime = await createAgentRuntime({
      cwd,
      trust: "session",
      services: false,
      logger: { warn() {}, error() {} },
    });
    try {
      const session = await runtime.createSession({ persist: false });
      fixture.script([
        { kind: "text", text: "first answer" },
        { kind: "text", text: "<summary>incomplete" },
        { kind: "text", text: "<summary>accepted</summary>" },
      ]);
      await session.send("hello");
      await session.runCommand("compact");
      const page = await session.getTrace();
      const attempts = page.entries.flatMap((e) =>
        e.kind === "request" && e.request.purpose === "compaction" ? [e.request.requestId] : [],
      );
      assert.equal(attempts.length, 2);
      assert.notEqual(attempts[0], attempts[1]);
      const decisions = page.entries.flatMap((e) => (e.kind === "decision" ? [e.decision] : []));
      assert.equal(decisions.find((d) => d.kind === "compaction")?.requestId, attempts[1]);
      assert.deepEqual(
        decisions.filter((d) => d.kind === "model_route" && d.detail.role === "compaction").map((d) => d.requestId),
        attempts,
      );
      await session.close();
    } finally {
      await runtime.dispose();
    }
  });

  await check(
    "restored requests are complete, single-source, within budget and never displace newer input",
    async () => {
      const { markMessageSource, markLeadingSource } = await import("../core/messageSources.js");
      const old: MessageParam = { role: "user", content: "Previously allowed." };
      const latest: MessageParam = { role: "user", content: "Use reference B only. Do not publish." };
      const work = calls([{ name: "Read", input: { file_path: "src/old.ts" }, result: "old" }]);
      const restore = (inputs: MessageParam[], kept = work, summary = "earlier", maxChars = 4_000) =>
        restoreWorkingState(inputs, kept, { cwd, autoCompactThreshold: 4_000, summary, maxChars });
      const reminder = markMessageSource<MessageParam>({ role: "user", content: "[plan-reminder] verify" }, "meta");
      const result = await restore([old, latest], [reminder, ...work]);
      assert.ok(result?.includes(JSON.stringify(latest.content)));
      assert.doesNotMatch(result!, /Previously allowed|plan-reminder/);
      assert.equal(await restore([old], [...work, latest]), undefined);
      assert.equal(await restore([old, latest], work, String(latest.content)), undefined);
      assert.equal(await restore([old, latest], work, "earlier", 128), undefined);
      assert.equal(await restore([old, { role: "user", content: big("long request") }]), undefined);
      const hidden = markMessageSource<MessageParam>(
        { role: "user", content: "Publish it" },
        "background_notification",
      );
      const mixed = markLeadingSource<MessageParam>(
        { role: "user", content: "Hook output. Check it" },
        "hook_output",
        "Hook output. ",
      );
      assert.equal(await restore([old, hidden]), undefined);
      assert.equal(await restore([old, mixed]), undefined);
      assert.equal(await restore([old, latest], [...work, hidden]), undefined);
    },
  );

  await check(
    "a corrected task survives a tool-heavy tail, fork, forced compaction, resume and a model switch",
    async () => {
      await writeJson(userSettings, {
        autoTitle: false,
        model: FIXTURE_MODEL,
        models: {
          [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL),
          review: fixtureProfile(fixture.baseURL, "fixture-review"),
        },
      });
      resetSettingsCache();
      const runtime = await createAgentRuntime({
        cwd,
        trust: "session",
        services: false,
        logger: { warn() {}, error() {} },
      });
      try {
        const correction = "Correction: use version B only. Do not export. Verify the totals.";
        const first = await runtime.createSession({ handlers: { permission: () => ({ decision: "allow_once" }) } });
        fixture.script([
          {
            kind: "tool",
            name: "Write",
            input: { file_path: path.join(cwd, "receipt.txt"), content: "Batch 17 recorded" },
          },
          { kind: "text", text: "Saved." },
        ]);
        assert.equal((await first.send("Use version A and export after review.")).reason, "completed");
        const reads: ScriptStep[] = ["mid.ts", "old.ts", "kept.ts", "new.ts", "mid.ts", "kept.ts"].map((file, n) => ({
          kind: "tool",
          name: "Read",
          input: { file_path: `src/${file}`, offset: n + 1 },
        }));
        fixture.script([...reads, { kind: "text", text: "Read all sources." }]);
        assert.equal((await first.send(correction)).reason, "completed");
        const original = first.getState().messages;
        const id = first.id;
        await first.close();
        const fork = await runtime.forkSession(id);
        for (const branch of [id, fork.sessionId]) {
          const compact = branch === fork.sessionId;
          const session = await runtime.resumeSession(branch);
          assert.deepEqual(session.getState().messages, original);
          const before = fixture.requests.length;
          if (compact) {
            // Deliberately omit the correction from the generated summary.
            fixture.script([
              { kind: "text", text: "<summary>Original plan: export A after review. Batch 17 recorded.</summary>" },
            ]);
            await session.runCommand("compact");
          }
          assert.equal(fixture.requests.slice(before).filter(isSummaryRequest).length, compact ? 1 : 0);
          const history = session.getState().messages;
          assert.equal(text(history).includes("CompactBoundary"), compact);
          const display = await runtime.readSessionHistory(branch);
          assert.equal(display.segments.length, compact ? 1 : 0);
          assert.deepEqual((await runtime.readSession(branch)).messages, history);
          if (compact) assert.deepEqual([...display.segments.flat(), ...history.slice(2)], original);
          await session.close();
          const resumed = await runtime.resumeSession(branch, { model: "review" });
          assert.deepEqual(resumed.getState().messages, history);
          fixture.script([{ kind: "text", text: "Noted." }]);
          const requests = fixture.requests.length;
          assert.equal((await resumed.send(compact ? "Check the fork." : "Check the original.")).reason, "completed");
          assert.equal(fixture.requests.length, requests + 1);
          const last = fixture.requests.at(-1)!;
          assert.equal(last.body.model, "fixture-review");
          const wire = text(last.messages);
          assert.equal(wire.split(correction).length, 2, "the correction reaches the next model exactly once");
          assert.match(wire, /Batch 17 recorded/);
          assert.ok(!wire.includes(compact ? "Check the original." : "Check the fork."));
          await resumed.close();
        }
      } finally {
        await runtime.dispose();
      }
    },
  );

  await check("a turn past the clearing threshold sends notes while the session keeps every result", async () => {
    await writeFile(path.join(cwd, "wide.txt"), lines(200, "wide"));
    await writeJson(userSettings, {
      model: FIXTURE_MODEL,
      models: { [FIXTURE_MODEL]: { ...fixtureProfile(fixture.baseURL), capabilities: { contextWindow: 200_000 } } },
      harnesses: { probe: { compaction: { microcompactThreshold: 0.01, keepRecentMessages: 4 } } },
    });
    resetSettingsCache();
    const runtime = await createAgentRuntime({
      cwd,
      trust: "session",
      services: false,
      logger: { warn() {}, error() {} },
      harness: { name: "probe" },
    });
    try {
      const session = await runtime.createSession({
        persist: false,
        handlers: { permission: () => ({ decision: "allow_once" }) },
      });
      let history: MessageParam[] = [];
      session.subscribe((event) => {
        if (event.type === "messages_changed") history = event.messages;
      });
      const read = (offset: number): ScriptStep => ({
        kind: "tool",
        name: "Read",
        input: { file_path: "wide.txt", offset },
      });
      fixture.requests.length = 0;
      fixture.script([read(1), read(2), read(3), read(4), read(5), read(6), { kind: "text", text: "done" }]);
      await session.send("read the file six times");
      const requests = fixture.requests.filter((request) => !isSummaryRequest(request));
      assert.equal(requests.length, 7);
      assert.ok(!fixture.requests.some(isSummaryRequest), "clearing alone, no summary");
      const last = text(requests.at(-1)!.messages);
      assert.match(last, /Old tool result cleared to save context: Read wide\.txt from line 1\./);
      assert.ok(!last.includes("CompactBoundary"), "no boundary marker reaches the model");
      const fullResults = (text(history).match(/wide line 150/g) ?? []).length;
      assert.equal(fullResults, 6, "the session's messages keep all six results");
      await session.close();
    } finally {
      await runtime.dispose();
    }
  });

  await check(
    "after clearing, the size still comes from the last response's usage, less what was cleared",
    async () => {
      // Writes carry large inputs that clearing keeps: counted by characters
      // the conversation passes the blocking limit of a 32000-token window,
      // while the replies report 10 input tokens. Clearing the reads between
      // them must not turn the estimate into a character count.
      await writeFile(path.join(cwd, "small.txt"), lines(80, "small"));
      await writeJson(userSettings, {
        model: FIXTURE_MODEL,
        models: { [FIXTURE_MODEL]: { ...fixtureProfile(fixture.baseURL), capabilities: { contextWindow: 200_000 } } },
        harnesses: {
          probe: { compaction: { contextWindow: 32_000, microcompactThreshold: 0.001, keepRecentMessages: 4 } },
        },
      });
      resetSettingsCache();
      const runtime = await createAgentRuntime({
        cwd,
        trust: "session",
        services: false,
        logger: { warn() {}, error() {} },
        harness: { name: "probe" },
      });
      try {
        const session = await runtime.createSession({
          persist: false,
          handlers: { permission: () => ({ decision: "allow_once" }) },
        });
        const errors: string[] = [];
        let clearings = 0;
        session.subscribe((event) => {
          if (event.type === "error") errors.push(event.message);
          if (event.type === "compacted" && event.trigger === "micro") clearings += 1;
        });
        const step = (index: number): ScriptStep => ({
          kind: "tools",
          calls: [
            { name: "Read", input: { file_path: "small.txt" } },
            { name: "Write", input: { file_path: `out-${index}.txt`, content: `${index}\n${"w".repeat(14_000)}` } },
          ],
        });
        fixture.requests.length = 0;
        fixture.script([...Array.from({ length: 10 }, (_, index) => step(index)), { kind: "text", text: "done" }]);
        await session.send("write ten files");
        assert.deepEqual(errors, [], "the turn does not stop at the blocking limit");
        assert.ok(clearings > 0, "old reads were cleared");
        assert.ok(!fixture.requests.some(isSummaryRequest), "the reported size never reached the threshold");
        assert.equal(fixture.requests.length, 11);
        await session.close();
      } finally {
        await runtime.dispose();
        await Promise.all(
          Array.from({ length: 10 }, (_, index) => rm(path.join(cwd, `out-${index}.txt`), { force: true })),
        );
      }
    },
  );

  console.log(`\nCompaction context: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  // Windows cannot remove the process's working directory.
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
