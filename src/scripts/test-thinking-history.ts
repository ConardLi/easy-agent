/** Offline wire checks for opaque thinking on tool turns, model switches and resume. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { ModelProfile } from "../services/api/providers/profile.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "easy-agent-thinking-")));
const cwd = join(root, "workspace");
await mkdir(cwd);
await mkdir(join(root, ".easy-agent"));
for (const key of Object.keys(process.env))
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_)/.test(key)) delete process.env[key];
process.env.HOME = process.env.USERPROFILE = root;
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
const originalCwd = process.cwd();
process.chdir(cwd);

const first = {
  protocol: "anthropic" as const,
  model: "model-a",
  apiKey: "test-only",
  baseURL: "https://one.invalid",
  capabilities: { reasoning: true, tools: true, cache: true, contextWindow: 200000 },
};
const profile = { id: "a", ...first };
await writeFile(
  join(root, ".easy-agent", "settings.json"),
  JSON.stringify({ model: "a", models: { a: first, b: { ...first, model: "model-b" } }, autoTitle: false }),
);
type Body = { model: string; messages: MessageParam[]; thinking?: unknown };
const requests: Body[] = [];
const queue: Response[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (_input, init) => {
  requests.push(JSON.parse(String(init?.body)));
  const response = queue.shift();
  assert.ok(response, "no additional requests expected");
  return response;
};

const usage = { input_tokens: 40, output_tokens: 5 };
function answer(label: string, tool = false): Response {
  const reply = { id: "msg_test", type: "message", role: "assistant", model: "fixture", content: [], usage };
  const call = { type: "tool_use", name: "Glob", id: "list", input: { pattern: "*.md" } };
  const events = [
    { type: "message_start", message: reply },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: label, signature: "sig-" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: label } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: `opaque-${label}` } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: tool ? call : { type: "text", text: `answer-${label}` } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage },
    { type: "message_stop" },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
function rejected(reason = "incompatible_thinking_history") {
  return Response.json({ error: { type: "invalid_request_error", reason, message: "Rejected" } }, { status: 400 });
}
function checkHistory(body: Body, labels: string[]) {
  const blocks = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  assert.deepEqual(
    blocks.filter((b) => b.type === "thinking" || b.type === "redacted_thinking"),
    labels.flatMap((label) => [
      { type: "thinking", thinking: label, signature: `sig-${label}` },
      { type: "redacted_thinking", data: `opaque-${label}` },
    ]),
  );
  assert.doesNotMatch(JSON.stringify(body), /thinkingOrigin/);
  if (labels.length) assert.ok(body.thinking);
}
function last() {
  return requests.at(-1)!;
}

try {
  const { createAgentRuntime } = await import("../sdk/index.js");
  const { appendCompactionSnapshot, getSessionPaths, restoreSession } = await import("../session/storage.js");
  const { streamMessage } = await import("../services/api/streaming.js");
  const { prepareRequest } = await import("../services/api/providers/providerStream.js");
  const { getLatestRequestRecord } = await import("../trace/requestTrace.js");
  const runtime = await createAgentRuntime({ cwd, trust: "session", services: false });
  let id: string;
  try {
    const session = await runtime.createSession({ model: "a" });
    id = session.id;
    queue.push(answer("call", true), answer("done"));
    assert.equal((await session.send("List the markdown files.")).reason, "completed");
    assert.equal(requests.length, 2);
    checkHistory(last(), ["call"]);
    session.setModel("b");
    queue.push(answer("new"));
    await session.send("Continue.");
    checkHistory(last(), []);
    assert.equal(last().model, "model-b");
    assert.match(JSON.stringify(last().messages), /answer-done/);
    assert.match(JSON.stringify(last().messages), /"tool_use_id":"list"/);
    queue.push(answer("again"));
    await session.send("Continue again.");
    checkHistory(last(), ["new"]);
    session.setModel("a");
    queue.push(answer("back"));
    await session.send("Switch back.");
    checkHistory(last(), ["call", "done"]);
    assert.doesNotMatch(JSON.stringify(session.getState().messages), /thinkingOrigin/);
    await session.close();
    const { transcriptPath } = await getSessionPaths(cwd, id);
    const transcript = await readFile(transcriptPath, "utf8");
    assert.match(transcript, /"thinkingOrigin":"[0-9a-f]{64}"/);
    assert.doesNotMatch(transcript, /test-only|one\.invalid/);
    const restored = await restoreSession(cwd, id);
    await appendCompactionSnapshot(cwd, id, "manual", restored.messages, { reason: "rewind" });
    const resumed = await runtime.resumeSession(id, { model: "a" });
    queue.push(answer("resumed"));
    await resumed.send("Resume.");
    checkHistory(last(), ["call", "done", "back"]);
    await resumed.close();
    console.log("✓ Same-model tool continuation and resumed mixed-model history");
  } finally {
    await runtime.dispose();
  }

  const { messages } = await restoreSession(cwd, id);
  const original = JSON.stringify(messages);
  const send = async (target: ModelProfile = profile, history = messages, disabled = false) => {
    const stream = streamMessage({
      profile: target,
      model: target.id,
      messages: history,
      ...(disabled ? { thinking: { type: "disabled" as const } } : {}),
    });
    for await (const event of stream) if (event.type === "error") throw event.error;
  };
  const same = ["call", "done", "back", "resumed"];
  queue.push(answer("ok"), answer("ok"));
  await Promise.all([send(), send({ ...profile, id: "b", model: "model-b" })]);
  const concurrent = requests.slice(-2);
  checkHistory(concurrent.find((r) => r.model === "model-a")!, same);
  checkHistory(concurrent.find((r) => r.model === "model-b")!, ["new", "again"]);
  for (const changed of [{ baseURL: "https://two.invalid" }, { model: "model-x" }, { id: "other-tenant" }]) {
    queue.push(answer("ok"));
    await send({ ...profile, ...changed });
    checkHistory(last(), []);
  }
  queue.push(answer("ok"));
  await send({ ...profile, baseURL: `${first.baseURL}/v1/` });
  checkHistory(last(), same);
  queue.push(answer("ok"));
  await send(profile, JSON.parse(original));
  checkHistory(last(), []);
  queue.push(answer("ok"));
  await send(profile, messages, true);
  checkHistory(last(), []);
  for (const protocol of ["openai-chat", "openai-responses", "gemini"] as const) {
    const translated = prepareRequest({ ...profile, protocol }, { messages });
    assert.doesNotMatch(JSON.stringify(translated.body), /sig-call|opaque-|redacted_thinking/);
    assert.match(JSON.stringify(translated.body), /answer-done/);
  }
  console.log("✓ Endpoint, profile, protocol, legacy transcript and disabled-thinking isolation");

  let before = requests.length;
  queue.push(rejected("other_error"));
  await assert.rejects(send(), /other_error/);
  assert.equal(requests.length, before + 1);
  checkHistory(last(), same);
  queue.push(rejected());
  await assert.rejects(send(profile, [{ role: "user", content: "No history" }]), /incompatible_thinking_history/);
  assert.equal(requests.length, before + 2);

  before = requests.length;
  queue.push(rejected(), answer("recovered"));
  await send();
  assert.equal(requests.length, before + 2);
  assert.deepEqual(getLatestRequestRecord()?.result?.retries, [
    { attempt: 1, category: "incompatible_thinking_history", delayMs: 0 },
  ]);
  checkHistory(requests[before]!, same);
  checkHistory(last(), []);
  assert.deepEqual({ ...last(), messages: [] }, { ...requests[before], messages: [] });
  assert.match(JSON.stringify(last().messages), /"tool_use_id":"list"/);
  queue.push(answer("followup"));
  await send();
  checkHistory(last(), []);
  assert.equal(JSON.stringify(messages), original);
  const fresh = await restoreSession(cwd, id);
  before = requests.length;
  queue.push(rejected(), rejected());
  await assert.rejects(send(profile, fresh.messages), /incompatible_thinking_history/);
  assert.equal(requests.length, before + 2);
  assert.equal(queue.length, 0);
  console.log("✓ Only explicit thinking-history rejections retry once, without mutating chat history");
  // Chat fields must remain private to the matching live session and
  // endpoint. The fixture intentionally splits a multibyte character.
  const { createSessionScope, runInSessionScope } = await import("../state/sessionScope.js");
  const { flushRequestTraces } = await import("../trace/traceStore.js");
  const { getTracePath } = await import("../session/storage.js");
  const chat: ModelProfile = {
    id: "chat",
    protocol: "openai-chat",
    model: "opaque",
    baseURL: first.baseURL,
    apiKey: first.apiKey,
    protocolOptions: { "openai-chat": { reasoningOff: "none" } },
    capabilities: { tools: true, contextWindow: 100000 },
  };
  const tools = [{ name: "Glob", input_schema: { type: "object" as const, properties: {} } }];
  const prompt: MessageParam = { role: "user", content: "List files" };
  const secret = "private-片段";
  function chatResponse(call = false, reason: unknown = secret, finish = call ? "tool_calls" : "stop") {
    const delta = call
      ? {
          tool_calls: [0, 1].map((index) => ({
            index,
            id: "glob-" + index,
            type: "function",
            function: { name: "Glob", arguments: JSON.stringify({ pattern: index ? "*.md" : "*.txt" }) },
          })),
        }
      : { content: "Done" };
    const data =
      [
        { role: "assistant", reasoning_content: typeof reason === "string" ? reason.slice(0, 8) : reason },
        { reasoning_content: typeof reason === "string" ? reason.slice(8) : null },
        delta,
        {},
      ]
        .map(
          (value, index) =>
            "data: " +
            JSON.stringify({
              id: "cmpl-test",
              choices: [{ index: 0, delta: value, finish_reason: index === 3 ? finish : null }],
            }) +
            "\r\n\r\n",
        )
        .join("") + "data: [DONE]\r\n\r\n";
    const bytes = Buffer.from(data);
    const cut = bytes.indexOf("片") + 1;
    return new Response(
      new ReadableStream({
        start(controller) {
          if (cut > 0) controller.enqueue(bytes.subarray(0, cut));
          controller.enqueue(bytes.subarray(cut));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  async function ask(history: MessageParam[], target = chat, includeTools = true, disabled = false) {
    const gen = streamMessage({
      profile: target,
      messages: history,
      ...(includeTools ? { tools } : {}),
      ...(disabled ? { thinking: { type: "disabled" as const } } : {}),
    });
    while (true) {
      const event = await gen.next();
      if (event.done) return event.value.assistantMessage as MessageParam;
      if (event.value.type === "error") throw event.value.error;
      assert.doesNotMatch(JSON.stringify(event.value), /private-片段/);
    }
  }
  const replay = () =>
    last()
      .messages.filter((m) => m.role === "assistant")
      .map((m) => (m as { reasoning_content?: string }).reasoning_content);
  queue.push(chatResponse(true));
  const response = await ask([prompt]);
  const history: MessageParam[] = [
    prompt,
    response,
    {
      role: "user",
      content: [0, 1].map((index) => ({
        type: "tool_result" as const,
        tool_use_id: "glob-" + index,
        content: "none",
      })),
    },
  ];
  assert.doesNotMatch(JSON.stringify(history), /private-片段|reasoning_content/);
  queue.push(chatResponse(false, "second"));
  const next = await ask(history);
  assert.deepEqual(replay(), [secret]);
  assert.equal(last().messages.filter((m) => String(m.role) === "tool").length, 2);
  queue.push(chatResponse());
  await ask([...history, next, prompt]);
  assert.deepEqual(replay(), [secret, "second"]);
  for (const run of [
    () => ask(history, chat, false),
    () => ask(history, chat, true, true),
    () => ask(history, { ...chat, id: "other" }),
    () => ask(history, { ...chat, headers: { "X-Tenant": "new" } }),
    () => ask(history, { ...chat, apiKey: "other-key" }),
    () => ask(history, { ...chat, model: "other" }),
    () => ask(history, { ...chat, baseURL: "https://two.invalid" }),
    () => ask(JSON.parse(JSON.stringify(history))),
    () => runInSessionScope(createSessionScope(), () => ask(history)),
  ]) {
    queue.push(chatResponse());
    await run();
    assert.deepEqual(replay(), [undefined]);
  }
  for (const broken of [chatResponse(false, {}, "stop"), chatResponse(false, secret, "length")]) {
    queue.push(broken, chatResponse());
    await ask([prompt, await ask([prompt]), prompt]);
    assert.deepEqual(replay(), [undefined]);
  }
  queue.push(
    Response.json(
      { detail: [{ loc: ["messages", 1, "reasoning_content"], type: "string_too_long", input: secret }] },
      { status: 422 },
    ),
  );
  await assert.rejects(ask(history), (exception: Error) => {
    assert.doesNotMatch(exception.message + JSON.stringify(exception.cause), /private-片段/);
    return /rejected a request containing reasoning_content/.test(exception.message);
  });
  before = requests.length;
  queue.push(
    Response.json(
      {
        error: { message: "Unsupported parameter: reasoning_effort" },
        body: { messages: [{ reasoning_content: secret }] },
      },
      { status: 400 },
    ),
  );
  await assert.rejects(ask(history), /rejected a request/);
  assert.equal(requests.length, before + 1);
  queue.push(rejected("other_error"));
  await assert.rejects(ask(history), /other_error/);
  before = requests.length;
  queue.push(
    Response.json({ error: { message: "Unrecognized field reasoning_content", input: secret } }, { status: 422 }),
    chatResponse(),
  );
  await ask(history);
  assert.equal(requests.length, before + 2);
  assert.deepEqual(replay(), [undefined]);
  assert.equal(last().messages.filter((m) => String(m.role) === "tool").length, 2);
  const { observeOpenAIChatStream } = await import("../services/api/providers/translateShared.js");
  for (const standard of [undefined, 0, 512]) {
    const usage = { prompt_cache_hit_tokens: 1234, prompt_tokens_details: { cached_tokens: standard } };
    const observed = observeOpenAIChatStream(
      new Response("data: " + JSON.stringify({ choices: [], usage }) + "\n\n").body!,
    );
    await new Response(observed.stream).text();
    assert.equal(observed.cachedTokens(), standard ?? 1234);
  }
  const { id: _id, ...settings } = chat;
  await writeFile(
    join(root, ".easy-agent", "settings.json"),
    JSON.stringify({
      model: "chat",
      models: { chat: settings },
      autoTitle: false,
      harnesses: { full: { trace: { level: "full" } } },
    }),
  );
  const { resetSettingsCache } = await import("../config/sources.js");
  resetSettingsCache();
  const live = await createAgentRuntime({ cwd, trust: "session", services: false, harness: { name: "full" } });
  try {
    const s = await live.createSession({ model: "chat" });
    queue.push(chatResponse(true), chatResponse());
    assert.equal((await s.send("List files.")).reason, "completed");
    assert.deepEqual(replay(), [secret]);
    assert.doesNotMatch(JSON.stringify(s.getState().messages), /private-片段|reasoning_content/);
    await s.close();
    await flushRequestTraces();
    const log = await readFile(await getTracePath(cwd, s.id), "utf8");
    assert.match(log, /"type":"content"/);
    assert.doesNotMatch(log, /private-片段|reasoning_content/);
    assert.doesNotMatch(
      await readFile((await getSessionPaths(cwd, s.id)).transcriptPath, "utf8"),
      /private-片段|reasoning_content/,
    );
  } finally {
    await live.dispose();
  }
  assert.equal(queue.length, 0);
  console.log("✓ Chat continuation is route-bound, survives parallel calls and stays out of sessions and full traces");
} finally {
  globalThis.fetch = originalFetch;
  process.chdir(originalCwd);
  await rm(root, { recursive: true, force: true });
}
