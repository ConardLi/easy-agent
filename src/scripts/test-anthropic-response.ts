/** Offline regressions for a completed response and the short requests beside it. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile } from "../services/api/providers/profile.js";

const home = await mkdtemp(join(tmpdir(), "easy-agent-opaque-stream-"));
process.env.HOME = process.env.USERPROFILE = home;
const originalFetch = globalThis.fetch;
const profile: ModelProfile = {
  id: "local",
  model: "fixture",
  protocol: "anthropic",
  baseURL: "https://fixture.invalid",
  apiKey: "fixture-token",
  maxTokens: 32768,
  capabilities: { contextWindow: 131072, reasoning: true },
};
const messages = [{ role: "user" as const, content: "Continue" }];
const requests: Record<string, unknown>[] = [];
const opaque = { type: "redacted_thinking", data: "opaque-block" };
const usage = { input_tokens: 15, output_tokens: 3 };
const reply = { id: "msg_test", type: "message", role: "assistant", model: profile.model, content: [], usage };
const events = [
  { type: "message_start", message: reply },
  { type: "content_block_start", index: 0, content_block: opaque },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "首段" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "正文" } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
  { type: "message_stop" },
];
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  requests.push(body);
  if (!body.stream)
    return Response.json({ ...reply, content: [{ type: "text", text: "title" }], stop_reason: "end_turn" });
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};

try {
  const { installConfigurationEnvironment } = await import("../config/environment.js");
  const { streamMessage, createMessage } = await import("../services/api/streaming.js");
  const { prepareRequest } = await import("../services/api/providers/providerStream.js");
  const { getStreamDebugLogPath } = await import("../utils/paths.js");

  for (const debug of ["0", "1"]) {
    installConfigurationEnvironment({ HOME: home, USERPROFILE: home, EASY_AGENT_DEBUG_STREAM: debug });
    const stream = streamMessage({ profile, model: profile.id, messages });
    const text: string[] = [];
    const order: string[] = [];
    for (;;) {
      const { value, done } = await stream.next();
      if (done) {
        assert.deepEqual(value.assistantMessage.content, [opaque, { type: "text", text: "首段正文" }]);
        assert.equal(value.stopReason, "end_turn");
        assert.deepEqual(value.usage, usage);
        break;
      }
      if (value.type === "error") throw value.error;
      order.push(value.type);
      if (value.type === "text") text.push(value.text);
    }
    assert.deepEqual(order, ["message_start", "redacted_thinking", "text", "text", "message_done"]);
    assert.deepEqual(text, ["首段", "正文"]);
  }
  assert.deepEqual(
    requests.map((r) => r.max_tokens),
    [32768, 32768],
  );
  const records = (await readFile(getStreamDebugLogPath(), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const assembled = records.find((r) => r.kind === "assembled").payload;
  assert.deepEqual(assembled.blocks, [{ type: "redacted_thinking" }, { type: "text", length: 4 }]);
  console.log("✓ Opaque reasoning and seeded text complete with and without debug logging");

  installConfigurationEnvironment({ HOME: home, USERPROFILE: home });
  for (const [purpose, maxTokens] of [
    ["title", 64],
    ["webFetch", 1024],
    ["compaction", 20000],
  ] as const) {
    const params = { profile, model: profile.id, messages, maxTokens, trace: { purpose } };
    const result = await createMessage(params);
    assert.deepEqual(result.content, [{ type: "text", text: "title" }]);
    assert.equal(requests.at(-1)?.max_tokens, maxTokens);
    const chat = prepareRequest({ ...profile, protocol: "openai-chat" }, params);
    assert.equal(chat.body.max_tokens, maxTokens);
    assert.equal(chat.source.maxTokens, maxTokens);
  }
  await createMessage({ profile: { ...profile, maxTokens: 32 }, messages, maxTokens: 64, trace: { purpose: "title" } });
  assert.equal(requests.at(-1)?.max_tokens, 32);
  console.log("✓ Side requests stay within both the task and profile limits");
} finally {
  globalThis.fetch = originalFetch;
  await rm(home, { recursive: true, force: true });
}
