/** Offline model setup, capability precedence, and live session budgets. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

const home = await mkdtemp(join(tmpdir(), "eagent-models-"));
const cwd = join(home, "workspace");
await mkdir(cwd);
process.env.HOME = process.env.USERPROFILE = home;
for (const name of Object.keys(process.env)) if (/^(?:EASY_AGENT_|ANTHROPIC_)/.test(name)) delete process.env[name];
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.env.DRAFT_FIXTURE_KEY = "fixture-connection-key";

const { effectiveModelMetadata, modelContextBudget } = await import("../config/modelMetadata.js");
const { ModelConnectionSchema, ProbeProfileSchema, DiscoveryResultSchema, ModelProbeResultSchema } = await import(
  "../services/api/modelDiscovery.js"
);
const { createAgentRuntime } = await import("../sdk/index.js");
const { runInScopeOf } = await import("../sdk/session.js");
const { getAutoCompactThreshold } = await import("../utils/tokens.js");
const selected = {
  id: "B",
  context_length: 160_000,
  top_provider: { max_completion_tokens: 4096 },
  architecture: { input_modalities: ["text", "image", "pdf"], output_modalities: ["text", "audio"] },
  supported_parameters: ["tools", "tool_choice", "reasoning"],
};
const payload = {
  data: [
    { id: "A" },
    selected,
    ...Array.from({ length: 10 }, (_, i) => ({ id: "chat-" + i })),
    { id: "text-embedding-3-large" },
  ],
};
const requests: { path: string; key?: string; body?: Record<string, unknown> }[] = [];
const server = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const path = req.url!;
  const body = text ? JSON.parse(text) : undefined;
  requests.push({ path, key: req.headers.authorization, body });
  res.setHeader("content-type", "application/json");
  if (path.includes("/wait/")) return;
  if (path.includes("/redirect/")) {
    res.writeHead(302, { location: "/capture/models" });
    return res.end();
  }
  if (path.includes("/forbidden/") || path.includes("/unavailable/")) {
    res.writeHead(path.includes("/forbidden/") ? 403 : 405);
    return res.end(JSON.stringify({ message: "fixture-connection-key" }));
  }
  if (path.includes("/bad/")) return res.end("not a model list");
  if (path.includes("/empty/")) return res.end(JSON.stringify({ data: [] }));
  if (path.startsWith("/anthropic/v1/models")) {
    const next = path.includes("after_id=A");
    return res.end(
      JSON.stringify({
        data: [{ id: next ? "B" : "A", max_input_tokens: 64_000, capabilities: { image_input: { supported: true } } }],
        has_more: !next,
        last_id: next ? "B" : "A",
      }),
    );
  }
  if (path.includes("/gemini/") && req.method === "GET")
    return res.end(
      JSON.stringify({
        models: [
          {
            name: "models/G",
            inputTokenLimit: 96_000,
            outputTokenLimit: 4096,
            supportedGenerationMethods: ["generateContent"],
          },
          { name: "models/vector", supportedGenerationMethods: ["embedContent"] },
        ],
      }),
    );
  if (path.endsWith("/models")) return res.end(JSON.stringify(payload));
  if (path.includes("/limited/") && body.tool_choice) {
    res.writeHead(400);
    return res.end(JSON.stringify({ error: { message: "tool_choice not supported" } }));
  }
  res.setHeader("content-type", "text/event-stream");
  if (path.includes("/gemini/")) {
    const fn = body.tools?.[0]?.functionDeclarations?.[0];
    const part = fn ? { functionCall: { name: fn.name, args: {}, id: "probe" } } : { text: "OK" };
    return res.end(
      "data: " +
        JSON.stringify({
          responseId: "gemini-id",
          candidates: [{ content: { parts: [part] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 },
        }) +
        "\n\n",
    );
  }
  if (path.endsWith("/responses")) {
    const send = (event: string, data: unknown) =>
      res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
    if (body.tools?.length) {
      const item = { type: "function_call", call_id: "probe", name: body.tools[0].name };
      send("response.output_item.added", { output_index: 0, item });
      send("response.function_call_arguments.delta", { output_index: 0, delta: "{}" });
      send("response.output_item.done", { output_index: 0, item });
    } else send("response.output_text.delta", { delta: "OK" });
    send("response.completed", { response: { status: "completed", usage: { input_tokens: 3, output_tokens: 4 } } });
    return res.end();
  }
  const tool = body.tools?.[0]?.function.name === "check_connection" && !path.includes("/quiet/");
  const delta = tool
    ? {
        tool_calls: [
          { index: 0, id: "probe", type: "function", function: { name: "check_connection", arguments: "{}" } },
        ],
      }
    : { content: "OK" };
  for (const [data, finish_reason] of [
    [{ role: "assistant", ...delta }, null],
    [{}, tool ? (path.includes("/cut/") ? "length" : "tool_calls") : "stop"],
  ]) {
    res.write(
      "data: " +
        JSON.stringify({
          id: "call",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{ index: 0, delta: data, finish_reason }],
        }) +
        "\n\n",
    );
  }
  res.end("data: [DONE]\n\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const host = "http://127.0.0.1:" + (server.address() as { port: number }).port;
const draft = { protocol: "openai-chat" as const, baseURL: host + "/v1", apiKey: "fixture-connection-key" };
const start = () => createAgentRuntime({ cwd, trust: "session", services: false, logger: { warn() {}, error() {} } });
let runtime = await start();
after(async () => {
  await runtime.dispose();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

test("catalog values are endpoint-specific and never inflate aliased windows", () => {
  const metadata = effectiveModelMetadata({ ...draft, model: "gpt-5-my-custom-alias" });
  assert.equal(metadata.contextWindow, 32_000);
  assert.equal(metadata.sources.contextWindow, "estimate");
  assert.equal(metadata.sources.tools, "unknown");
  assert.equal(metadata.forcedTools, undefined);
  assert.equal(effectiveModelMetadata({ protocol: "openai-chat", model: "gpt-5-private" }).contextWindow, 32_000);
  assert.deepEqual(
    effectiveModelMetadata({ protocol: "openai-chat", model: "gpt-4.1" }),
    effectiveModelMetadata({ protocol: "openai-chat", model: "gpt-4.1", baseURL: "https://api.openai.com/v1/" }),
  );
  const custom = effectiveModelMetadata({
    ...draft,
    model: "custom",
    discovery: {
      declared: { maxInputTokens: 120_000, maxOutputTokens: 8192, vision: true, tools: true },
      verified: { forcedTools: false },
    },
    capabilities: { maxOutputTokens: 12000, forcedTools: true, vision: false },
  });
  assert.equal(custom.contextWindow, 120_000);
  assert.equal(custom.maxOutputTokens, 8192);
  assert.equal(custom.vision, false);
  assert.equal(custom.sources.vision, "profile");
  assert.equal(custom.sources.forcedTools, "verified");
  assert.equal(custom.forcedTools, false);
  assert.ok(custom.conflicts.length >= 2);
  const bounded = effectiveModelMetadata({
    ...draft,
    model: "custom",
    discovery: { declared: { contextWindow: 60_000 } },
    capabilities: { contextWindow: 200_000 },
  });
  assert.equal(bounded.contextWindow, 60_000);
  assert.equal(bounded.contextWindowSource, "provider");
  const inputLimit = effectiveModelMetadata({
    ...draft,
    model: "B",
    discovery: { declared: { maxInputTokens: 46000 } },
    capabilities: { contextWindow: 128000 },
  });
  assert.equal(inputLimit.contextWindow, 46000);
  assert.match(inputLimit.conflicts.join(" "), /input limit/);
});

test("an unsaved connection lists chat models, keeps metadata, probes only B and leaves no profile behind", async () => {
  const listed = DiscoveryResultSchema.parse(await runtime.discoverModels(draft));
  assert.equal(listed.status, "ok");
  assert.equal(listed.models.length, 12);
  const [a, b] = listed.models;
  assert.equal(a!.metadata.contextWindowSource, "estimate");
  assert.equal(b!.metadata.contextWindow, 160_000);
  assert.equal(b!.metadata.maxOutputTokens, 4096);
  assert.equal(b!.metadata.sources.vision, "provider");
  assert.equal(b!.metadata.reasoning, true);
  assert.deepEqual(b!.metadata.inputModalities, ["text", "image", "pdf"]);
  assert.deepEqual(b!.metadata.outputModalities, ["text", "audio"]);
  assert.equal(b!.metadata.sources.outputModalities, "provider");
  const probe = ModelProbeResultSchema.parse(
    await runtime.probeModel({ ...draft, model: "B", discovery: { declared: b!.declared } }),
  );
  assert.deepEqual([probe.chat, probe.tools, probe.forcedTools], ["ok", "ok", "ok"]);
  assert.equal(probe.metadata.sources.tools, "verified");
  const calls = requests.filter((r) => r.body);
  assert.deepEqual(
    calls.map((c) => c.body?.model),
    ["B", "B", "B"],
  );
  assert.equal(calls[0]!.body!.tools, undefined);
  assert.equal(calls[1]!.body!.tool_choice, undefined);
  assert.deepEqual(calls[2]!.body!.tool_choice, { type: "function", function: { name: "check_connection" } });
  assert.ok(requests.every((r) => r.key === "Bearer fixture-connection-key"));
  assert.deepEqual((await runtime.readConfig()).models.profiles, {});
  assert.equal((await runtime.readConfig()).models.defaultModel, null);
});

test("Anthropic discovery paginates, Responses and Gemini use their own tool-choice and model paths", async () => {
  const anthropic = await runtime.discoverModels({ ...draft, protocol: "anthropic", baseURL: host + "/anthropic" });
  assert.deepEqual(
    anthropic.models.map((m) => [m.id, m.metadata.contextWindow, m.metadata.vision]),
    [
      ["A", 64000, true],
      ["B", 64000, true],
    ],
  );
  const responses = { ...draft, protocol: "openai-responses" as const };
  assert.equal((await runtime.discoverModels(responses)).models.length, 12);
  const r = await runtime.probeModel({ ...responses, model: "B" });
  assert.deepEqual([r.chat, r.tools, r.forcedTools], ["ok", "ok", "ok"]);
  assert.equal(requests.at(-1)?.path, "/v1/responses");
  assert.deepEqual(requests.at(-1)?.body?.tool_choice, { type: "function", name: "check_connection" });
  const g = await runtime.probeModel({ ...draft, protocol: "gemini", baseURL: host + "/gemini", model: "G" });
  assert.deepEqual([g.chat, g.tools, g.forcedTools], ["ok", "ok", "ok"]);
  assert.match(requests.at(-1)!.path, /^\/gemini\/models\/G:streamGenerateContent/);
  assert.deepEqual(requests.at(-1)?.body?.toolConfig, {
    functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["check_connection"] },
  });
});

test("provider denial and non-use are different, and an optional tool never runs", async () => {
  const limited = await runtime.probeModel({ ...draft, baseURL: host + "/limited", model: "B" });
  assert.deepEqual([limited.chat, limited.tools, limited.forcedTools], ["ok", "ok", "unsupported"]);
  assert.deepEqual(limited.verified, { tools: true, forcedTools: false });
  const quiet = await runtime.probeModel({ ...draft, baseURL: host + "/quiet", model: "B" });
  assert.deepEqual([quiet.tools, quiet.forcedTools], ["inconclusive", "inconclusive"]);
  assert.deepEqual(quiet.verified, {});
  const cut = await runtime.probeModel({ ...draft, baseURL: host + "/cut", model: "B" });
  assert.deepEqual([cut.chat, cut.tools, cut.forcedTools], ["ok", "inconclusive", "inconclusive"]);
  assert.deepEqual(cut.verified, {});
  const gemini = await runtime.discoverModels({
    protocol: "gemini",
    baseURL: host + "/gemini",
    authentication: { type: "none" },
  });
  assert.deepEqual(
    gemini.models.map((m) => [m.id, m.declared.maxInputTokens, m.metadata.contextWindow]),
    [["G", 96_000, 96_000]],
  );
});

test("draft errors are actionable, cancellable and cannot redirect a stored secret or invoke helpers", async () => {
  assert.equal(ModelConnectionSchema.safeParse({ ...draft, apiKey: { helper: "no" } }).success, false);
  assert.equal(ProbeProfileSchema.safeParse({ ...draft, model: "B", apiKey: { helper: "no" } }).success, false);
  const before = requests.length;
  for (const apiKey of [undefined, "[redacted]", "${DRAFT_FIXTURE_KEY}"])
    assert.equal((await runtime.discoverModels({ ...draft, apiKey })).status, "missing");
  assert.equal((await runtime.discoverModels(draft, AbortSignal.abort())).status, "cancelled");
  assert.equal((await runtime.probeModel({ ...draft, model: "B" }, AbortSignal.abort())).chat, "cancelled");
  assert.equal(requests.length, before);
  for (const [path, status] of Object.entries({
    empty: "empty",
    bad: "protocol",
    forbidden: "auth",
    unavailable: "unsupported",
    redirect: "network",
  })) {
    const result = await runtime.discoverModels({ ...draft, baseURL: host + "/" + path });
    assert.equal(result.status, status);
    assert.doesNotMatch(JSON.stringify(result), /fixture-connection-key/);
  }
  assert.ok(!requests.some((r) => r.path.startsWith("/capture")));
  assert.equal(
    (await runtime.discoverModels({ ...draft, baseURL: host + "/wait" }, AbortSignal.timeout(40))).status,
    "timeout",
  );
});

test("catalog, service limits and observations persist; reload, switch and resume use the selected profile budget", async () => {
  const b = (await runtime.discoverModels(draft)).models[1]!;
  const config = {
    small: { ...draft, model: "A", apiKey: "${DRAFT_FIXTURE_KEY}" },
    large: {
      ...draft,
      model: "B",
      apiKey: "${DRAFT_FIXTURE_KEY}",
      discovery: { declared: b.declared, verified: { tools: true, forcedTools: false } },
    },
    chat: { ...draft, model: "C", capabilities: { tools: false } },
    qwen: { ...draft, baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-vl-max" },
    deepseek: { ...draft, baseURL: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  };
  await runtime.saveModels({ scope: "user", profiles: config, defaultModel: "small" });
  const settings = await readFile(join(home, ".easy-agent", "settings.json"), "utf8");
  assert.ok(settings.includes("discovery"));
  await runtime.dispose();
  runtime = await start();
  const { profiles } = (await runtime.readConfig()).models;
  assert.equal(profiles.qwen!.metadata.contextWindow, 131_072);
  assert.equal(profiles.qwen!.metadata.vision, true);
  assert.equal(profiles.deepseek!.metadata.contextWindow, 128_000);
  assert.equal(profiles.large!.metadata.sources.forcedTools, "verified");
  const reused = { ...draft, savedProfileId: "large", apiKey: "${DRAFT_FIXTURE_KEY}" };
  assert.equal((await runtime.discoverModels(reused)).status, "ok");
  assert.equal((await runtime.discoverModels({ ...reused, baseURL: host + "/forbidden" })).status, "missing");
  assert.equal(await readFile(join(home, ".easy-agent", "settings.json"), "utf8"), settings);
  const legacy = await runtime.listModels("large");
  assert.deepEqual(legacy, { models: payload.data.map((row) => row.id) });
  const oldCheck = await runtime.checkModel("large");
  assert.equal(oldCheck.ok, true);
  assert.equal(oldCheck.model, "B");
  assert.equal(requests.at(-1)?.body?.tools, undefined);
  const session = await runtime.createSession({ model: "large" });
  assert.equal((await session.getContext()).contextWindow, 160_000);
  assert.ok(runInScopeOf(session, () => getAutoCompactThreshold("large")) > 100_000);
  assert.equal((await session.send("hello")).reason, "completed");
  assert.equal(requests.at(-1)?.body?.model, "B");
  assert.equal(requests.at(-1)?.body?.max_tokens, 4096);
  assert.equal(session.getState().usage.context?.window, 160_000);
  session.setModel("small");
  assert.equal(session.getState().usage.context?.window, 32_000);
  assert.equal((await session.getContext()).contextWindow, 32_000);
  assert.ok(runInScopeOf(session, () => getAutoCompactThreshold("small")) < 32_000);
  assert.equal((await session.send("hello again")).reason, "completed");
  assert.ok(Array.isArray(requests.at(-1)?.body?.tools));
  session.setModel("chat");
  assert.deepEqual(session.getToolNames(), []);
  assert.equal((await session.send("text only")).reason, "completed");
  assert.equal(requests.at(-1)?.body?.tools, undefined);
  session.setModel("large");
  const next = { ...config, large: { ...config.large, capabilities: { contextWindow: 64_000 } } };
  await runtime.writeConfig("user", "models", next);
  await runtime.reload();
  assert.equal(session.getState().usage.context?.window, 64_000);
  assert.equal(
    runInScopeOf(session, () => modelContextBudget("large", 200_000)),
    160_000,
  );
  await session.close();
  const resumed = await runtime.resumeSession(session.id);
  assert.equal(resumed.getState().usage.context?.window, 64_000);
  assert.equal((await resumed.getContext()).contextWindow, 64_000);
  await resumed.close();
});

test("a declared large window carries a 40K-token tool round through without a summary", async () => {
  const { createAnthropicFixture } = await import("./fixtures/anthropicFixture.js");
  const fixture = createAnthropicFixture();
  await fixture.start();
  try {
    const profile = {
      protocol: "anthropic" as const,
      baseURL: fixture.baseURL,
      apiKey: "fixture-token",
      model: "unknown-upstream",
      discovery: { declared: { contextWindow: 145_000 } },
    };
    fixture.script([
      { kind: "text", text: "OK" },
      { kind: "tool", name: "check_connection", input: {} },
      { kind: "tool", name: "check_connection", input: {} },
    ]);
    const probe = await runtime.probeModel(profile);
    assert.deepEqual([probe.chat, probe.tools, probe.forcedTools], ["ok", "ok", "ok"]);
    assert.deepEqual(fixture.requests[2]!.body.tool_choice, { type: "tool", name: "check_connection" });
    await runtime.saveModels({ scope: "user", profiles: { wide: profile } });
    const session = await runtime.createSession({ model: "wide", persist: false });
    try {
      fixture.script([
        { kind: "tool", name: "Glob", input: { pattern: "*.txt" }, cache: { read: 40_000 } },
        { kind: "text", text: "Done." },
      ]);
      assert.equal((await session.send("Find text files.")).reason, "completed");
      assert.equal(fixture.requests.length, 5);
      const second = fixture.requests[4]!;
      assert.equal(second.body.stream, true);
      assert.match(JSON.stringify(second.messages), /tool_result/);
      assert.equal(session.getState().usage.context?.window, 145_000);
    } finally {
      await session.close();
    }
  } finally {
    await fixture.close();
  }
});
