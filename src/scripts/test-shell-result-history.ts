/** Offline regression for shell command echoes in model requests. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageParam, ToolResultBlockParam, ToolUseBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { RenderedRequest } from "../trace/requestRender.js";
import { markMessageSource, markedMessageSource, markLeadingSource, messageParts } from "../core/messageSources.js";
import { historyForRequest, rememberThinkingOrigin, savedThinkingOrigin } from "../services/api/thinkingHistory.js";

const command = "printf unique-command " + "x".repeat(256);
const status = "Read-only: true\nSandbox: enabled\nExit code: 0\n\nSTDOUT:\nunique-output";
const echo = (cmd: string, body = status) => `Command: ${cmd}\n${body}`;
const call = (id: string, cmd = command, name = "Bash"): ToolUseBlockParam => ({
  type: "tool_use",
  id,
  name,
  input: { command: cmd },
});
const result = (tool_use_id: string, content: ToolResultBlockParam["content"]): ToolResultBlockParam => ({
  type: "tool_result",
  tool_use_id,
  content,
});
const pair = (cmd = command, output = status, id = "a"): MessageParam[] => [
  { role: "assistant", content: [call(id, cmd)] },
  { role: "user", content: [result(id, echo(cmd, output))] },
];

const multiline = "  echo 你好\r\ncat <<'END'\nCommand: echo\nEND\n";
const failure =
  "Read-only: false\nSandbox: disabled\nWorking directory: cwd\nExit code: 1\n\nSTDOUT:\nCommand: echo\n\nSTDERR:\nfailed\nThe whole output is in /tmp/output.log";
const background = "Sandbox: enabled\nStarted in the background as bg. Its output goes to log.";
const timedOut =
  "Sandbox: enabled\nTimed out after 5 ms\nExecution interrupted. Check partial changes before retrying.";
const assistant: MessageParam = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "private", signature: "signed" },
    call("one", multiline),
    { ...call("two"), input: { command, run_in_background: true } },
    call("three", command, "PowerShell"),
  ],
};
const reply = markLeadingSource(
  markMessageSource<MessageParam>(
    {
      role: "user",
      content: [
        { ...result("three", echo(command, timedOut)), is_error: true },
        result("two", echo(command, background)),
        { ...result("one", echo(multiline, failure)), is_error: true },
        { type: "text", text: "note: follow-up" },
      ],
    },
    "user_input",
  ),
  "hook_output",
  "note: ",
);
const origin = "a".repeat(64);
rememberThinkingOrigin(assistant.content, origin);
const { withHarness } = await import("../harness/active.js");
const { resolveHarnessFromInputs } = await import("../harness/resolve.js");
const spec = (tools: { compactDescriptions?: boolean; compactShellResults?: boolean }) =>
  resolveHarnessFromInputs({
    layers: [{ source: "user", path: null, raw: { harnesses: { review: { tools } } } }],
    workspaceTrusted: true,
    env: {},
    name: "review",
  });
const original = [assistant, reply];
const compacted = withHarness(spec({ compactShellResults: true }), () => historyForRequest(original, { origin }));
for (const tools of [{}, { compactDescriptions: true }]) {
  assert.deepEqual(
    withHarness(spec(tools), () => historyForRequest(original, { origin })),
    compacted,
  );
  const raw = withHarness(spec({ ...tools, compactShellResults: false }), () =>
    historyForRequest(original, { origin }),
  );
  assert.equal(raw[0], assistant);
  assert.equal(raw[1], reply);
}
await withHarness(spec({}), async () => {
  const replayed = new Set<object>();
  const messages = [assistant, reply];
  const snapshot = JSON.stringify(messages);
  const projected = historyForRequest(messages, { origin, replayed });
  assert.equal(projected[0], assistant);
  assert.equal(savedThinkingOrigin(assistant), origin);
  assert.deepEqual([...replayed], [assistant.content]);
  assert.equal(markedMessageSource(projected[1]!), "user_input");
  assert.deepEqual(messageParts(projected[1]!).slice(-2), [
    { source: "hook_output", content: "note: " },
    { source: "user_input", content: "follow-up" },
  ]);
  assert.deepEqual(projected[1]?.content, [
    { ...result("three", timedOut), is_error: true },
    result("two", background),
    { ...result("one", failure), is_error: true },
    { type: "text", text: "note: follow-up" },
  ]);
  assert.deepEqual(historyForRequest(projected, { origin }), projected);
  assert.deepEqual(historyForRequest([...messages, ...pair()], { origin }).slice(0, messages.length), projected);
  const resumed = historyForRequest(JSON.parse(snapshot));
  assert.deepEqual(resumed[1], projected[1]);
  assert.doesNotMatch(JSON.stringify(resumed), /private|signed/);
  assert.equal(JSON.stringify(messages), snapshot);
  console.log("✓ Parallel shell results preserve diagnostics, sources, signatures and original history");

  function unchanged(calls: ToolUseBlockParam[], results: ToolResultBlockParam[]) {
    const turn: MessageParam[] = [
      { role: "assistant", content: calls },
      { role: "user", content: results },
    ];
    assert.equal(historyForRequest(turn).at(-1), turn.at(-1));
  }
  for (const simple of ["pwd", "x".repeat(256)]) {
    unchanged([call("a", simple)], [result("a", echo(simple))]);
  }
  assert.deepEqual(historyForRequest(pair("x".repeat(257)))[1]!.content, [result("a", status)]);
  const valid = result("a", echo(command));
  unchanged([call("other")], [valid]);
  unchanged([call("a"), call("a")], [valid]);
  unchanged([call("a")], [valid, valid]);
  unchanged([call("a"), call("b")], [valid]);
  unchanged([call("a", command, "BashOutput")], [valid]);
  unchanged([call("a", "rewritten")], [valid]);
  unchanged([call("a")], [result("a", echo(command + "\nextra"))]);
  unchanged([call("a")], [result("a", "hook\n" + echo(command))]);
  unchanged([call("a")], [result("a", echo(command, "Permission denied"))]);
  unchanged([call("a")], [result("a", [{ type: "text", text: echo(command) }])]);
  unchanged([call("a")], [result("a", "[Old tool result cleared]")]);
  const orphan = pair()[1]!;
  assert.equal(historyForRequest([orphan])[0], orphan);
  assert.equal(historyForRequest([pair()[0]!, { role: "user", content: "gap" }, orphan]).at(-1), orphan);
  const gap: MessageParam = { role: "assistant", content: [{ type: "redacted_thinking", data: "private" }] };
  assert.equal(historyForRequest([pair()[0]!, gap, orphan]).at(-1), orphan);
  console.log("✓ Missing pairs, rewritten commands, denials and unknown results stay intact");

  const root = await mkdtemp(join(tmpdir(), "easy-agent-shell-history-"));
  const previous = process.cwd();
  const fetch = globalThis.fetch;
  let requests = 0;
  try {
    for (const name of Object.keys(process.env))
      if (/^(ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_)/.test(name)) delete process.env[name];
    process.env.HOME = process.env.USERPROFILE = root;
    process.env.EASY_AGENT_DISABLE_HOOKS = "1";
    process.chdir(root);
    globalThis.fetch = async () => {
      requests++;
      throw new Error("Unexpected fetch");
    };
    const model = {
      protocol: "anthropic" as const,
      baseURL: "https://fixture.invalid",
      model: "fixture",
      apiKey: "test-only",
      capabilities: { contextWindow: 131072, tools: true },
    };
    const profile = { ...model, id: "fixture" };
    await mkdir(join(root, ".easy-agent"));
    await writeFile(
      join(root, ".easy-agent", "settings.json"),
      JSON.stringify({ model: profile.id, models: { fixture: model } }),
    );
    const { prepareRequest } = await import("../services/api/providers/providerStream.js");
    const { renderRequests, RequestNotSent } = await import("../trace/requestRender.js");
    const { createMessage, streamMessage } = await import("../services/api/streaming.js");
    const history: MessageParam[] = [{ role: "user", content: "go" }, ...pair()];
    const original = JSON.stringify(history);
    const assertOneCommand = (text: string) => {
      assert.equal(text.split("unique-command").length - 1, 1);
      assert.doesNotMatch(text, /Command: /);
      assert.match(text, /Read-only: true/);
      assert.match(text, /Sandbox: enabled/);
      assert.match(text, /unique-output/);
    };
    for (const protocol of ["openai-chat", "openai-responses", "gemini"] as const) {
      const signed = { ...call("a"), thoughtSignature: "gemini-only" };
      const prepared = prepareRequest(
        { ...profile, protocol },
        { messages: [history[0]!, { role: "assistant", content: [signed] }, history[2]!] },
      );
      assertOneCommand(JSON.stringify(prepared.body));
      assertOneCommand(JSON.stringify(prepared.source.messages));
      assert.equal(JSON.stringify(prepared.body).includes("gemini-only"), protocol === "gemini");
    }
    const captured: RenderedRequest[] = [];
    await renderRequests(
      (request) => captured.push(request),
      async () => {
        const params = { profile, messages: history };
        await assert.rejects(createMessage(params), RequestNotSent);
        const events = [];
        for await (const event of streamMessage(params)) events.push(event.type);
        assert.deepEqual(events, ["error"]);
      },
    );
    assert.equal(captured.length, 2);
    for (const request of captured) {
      assertOneCommand(JSON.stringify(request.contents));
      assert.match(request.contents.find((part) => part.component === "message:tool_result")!.text, /unique-output/);
    }
    assert.equal(JSON.stringify(history), original);
    console.log("✓ Chat, Responses, Gemini and both Anthropic request previews contain the command once");

    const { ClearedContent, compactMessages, estimateSentTokens, modelView } = await import("../context/compaction.js");
    const { roughTokenCountEstimationForMessages } = await import("../utils/tokens.js");
    const { computeContextBreakdown } = await import("../core/queryEngine/contextBreakdown.js");
    const context = {
      cwd: root,
      model: profile.id,
      permissionMode: "default" as const,
      messages: history,
      systemPrompt: { systemParts: [], sections: [] },
    };
    const estimate = await computeContextBreakdown(context);
    assert.equal(estimate.totals.conversation, roughTokenCountEstimationForMessages(historyForRequest(history)));
    const prior = await computeContextBreakdown({
      ...context,
      lastRequest: { record: captured[0]!.record, conversation: history },
    });
    assert.equal(prior.request?.unsent.messages, 0);
    const long = "echo " + "z".repeat(6_000);
    const turns: MessageParam[] = [
      ...pair(long, status, "short"),
      ...pair(long, status + "x".repeat(5_000), "large"),
      ...Array.from({ length: 18 }, (_, i): MessageParam => ({ role: i % 2 ? "assistant" : "user", content: "next" })),
    ];
    const saved = JSON.stringify(turns);
    const cleared = new ClearedContent();
    const before = roughTokenCountEstimationForMessages(historyForRequest(turns));
    assert.equal(estimateSentTokens(turns, cleared), before);
    const input = 10000;
    const anchored = { usage: { input_tokens: input, output_tokens: 0 }, usageAnchorIndex: turns.length - 1 };
    const compact = await compactMessages(turns, undefined, {
      ...anchored,
      model: profile.id,
      cleared,
      microOnly: true,
      idleMs: 24 * 60 * 60_000,
    });
    assert.equal(compact.messages, turns);
    const view = historyForRequest(modelView(turns, cleared));
    assert.deepEqual(view[1]?.content, [result("short", status)]);
    assert.match(JSON.stringify(view[3]), /Old tool result cleared/);
    const savings = before - roughTokenCountEstimationForMessages(view);
    assert.ok(savings > 0);
    assert.equal(cleared.unsentSavings, savings);
    assert.equal(estimateSentTokens(turns, cleared, anchored), input - savings);
    assert.equal(JSON.stringify(turns), saved);
    const summaries: RenderedRequest[] = [];
    await renderRequests(
      (request) => summaries.push(request),
      async () => {
        await assert.rejects(compactMessages(history, undefined, { force: true, model: profile.id }), RequestNotSent);
      },
    );
    assert.equal(summaries.length, 1);
    assertOneCommand(JSON.stringify(summaries[0]!.contents));
    assert.equal(JSON.stringify(history), original);
    assert.equal(requests, 0);
    console.log("✓ Compaction budgets exclude the echo, preserve short outputs and summarize the projected turn");
  } finally {
    globalThis.fetch = fetch;
    process.chdir(previous);
    await rm(root, { recursive: true, force: true });
  }
});
assert.deepEqual(historyForRequest(original, { origin }), compacted);
