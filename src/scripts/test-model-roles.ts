/**
 * Model roles of the requests made beside the main loop: the Auto Mode
 * classifier, compaction, and WebFetch's extraction pass.
 *
 * Drives real Agent turns against the scripted Anthropic fixture, with one
 * fixture profile per role, and checks:
 *   - without roles, each request goes to the session's model, as before;
 *   - with roles, each goes to its own profile, and its record names the
 *     model, the role, where the role was set, and the request it serves;
 *   - the roles from an Agent spec, a settings file, and the classifier's
 *     environment variable;
 *   - a role naming an unknown profile fails with the setting to fix;
 *   - a role's request that fails, or that an interrupt cancels;
 *   - switches that turn a request off send nothing to its role.
 *
 * Run: node --import tsx src/scripts/test-model-roles.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-model-roles-")));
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
const storage = await import("../session/storage.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { loadFeatureSettings } = await import("../config/features.js");
const { flushRequestTraces } = await import("../trace/traceStore.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentSession = import("../sdk/index.js").AgentSession;
type SessionEvent = import("../sdk/index.js").SessionEvent;
type RequestRecord = import("../trace/requestTrace.js").RequestRecord;

const ROLE_PROFILES = ["judge", "summarizer", "reader", "spec-judge"] as const;
const userSettings = path.join(home, ".easy-agent", "settings.json");
const writeJson = (file: string, value: unknown) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

// WebFetch reads this page; every other request goes to the network as usual.
const PAGE_URL = "https://docs.example.test/guide";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://docs.example.test/")) {
    return new Response("<html><body><h1>Guide</h1><p>Install with npm.</p></body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  }
  return realFetch(input, init);
}) as typeof fetch;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

interface Setup {
  /** Top-level user settings besides the model profiles. */
  user?: Record<string, unknown>;
  /** Spec of the Agent the runtime selects; none runs `default`. */
  spec?: Record<string, unknown>;
  env?: Record<string, string>;
  profiles?: Record<string, unknown>;
}

async function withRuntime<T>(setup: Setup, fn: (runtime: AgentRuntime) => Promise<T>): Promise<T> {
  await writeJson(userSettings, {
    model: FIXTURE_MODEL,
    toolSearch: "off",
    ...setup.user,
    models: {
      ...Object.fromEntries([FIXTURE_MODEL, ...ROLE_PROFILES].map((id) => [id, fixtureProfile(fixture.baseURL, id)])),
      ...setup.profiles,
    },
    ...(setup.spec ? { harnesses: { probe: setup.spec } } : {}),
  });
  resetSettingsCache();
  for (const [name, value] of Object.entries(setup.env ?? {})) process.env[name] = value;
  let runtime: AgentRuntime;
  try {
    runtime = await sdk.createAgentRuntime({
      cwd,
      trust: "session",
      services: false,
      logger: { warn() {}, error() {} },
      ...(setup.spec ? { harness: { name: "probe" } } : {}),
    });
  } finally {
    for (const name of Object.keys(setup.env ?? {})) delete process.env[name];
  }
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

interface Session {
  session: AgentSession;
  events: SessionEvent[];
  asks: string[];
}

async function open(runtime: AgentRuntime, permissionMode: "default" | "auto" = "default"): Promise<Session> {
  const asks: string[] = [];
  const session = await runtime.createSession({
    permissionMode,
    handlers: {
      permission: (request) => {
        asks.push(request.toolName);
        return { decision: "allow_once" };
      },
    },
  });
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  return { session, events, asks };
}

async function recordsOf(sessionId: string): Promise<RequestRecord[]> {
  await flushRequestTraces();
  const text = await readFile(await storage.getTracePath(cwd, sessionId), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as RequestRecord & { type: string })
    .filter((line) => line.type === "request");
}

const byPurpose = (records: RequestRecord[], purpose: RequestRecord["purpose"]) =>
  records.filter((record) => record.purpose === purpose);
const modelsSent = (requests: RecordedRequest[]) => requests.map((request) => request.body.model);
const toolResultsOf = (events: SessionEvent[]) =>
  events.flatMap((event) =>
    event.type === "tool_completed"
      ? [typeof event.result.content === "string" ? event.result.content : JSON.stringify(event.result.content)]
      : [],
  );

const BASH_CALL: ScriptStep = { kind: "tool", name: "Bash", input: { command: "touch made-by-bash.txt" } };
const VERDICT: ScriptStep = { kind: "tool", name: "classify_result", input: { shouldBlock: false, reason: "safe" } };
const FETCH_CALL: ScriptStep = { kind: "tool", name: "WebFetch", input: { url: PAGE_URL, prompt: "How to install?" } };
const TOO_LONG: ScriptStep = { kind: "error", status: 400, message: "prompt is too long: 300000 tokens > 200000" };

/**
 * One session that makes each kind of side request once: a Bash call the
 * classifier judges, a WebFetch call, a prompt the provider refuses as too
 * long (reactive compaction), and `/compact`.
 */
async function everySideRequest(runtime: AgentRuntime): Promise<{ id: string; requests: RecordedRequest[] }> {
  const { session } = await open(runtime, "auto");
  fixture.requests.length = 0;
  fixture.script([BASH_CALL, VERDICT, { kind: "text", text: "Made it." }]);
  await session.send("Make a file");
  // WebFetch is read-only, so Auto Mode allows it without the classifier.
  fixture.script([FETCH_CALL, { kind: "text", text: "npm install." }, { kind: "text", text: "Use npm." }]);
  await session.send("Read the guide");
  fixture.script([TOO_LONG, { kind: "text", text: "Summary after the error." }, { kind: "text", text: "Answer." }]);
  await session.send("Go on");
  fixture.script([{ kind: "text", text: "Summary on request." }]);
  await session.runCommand("compact");
  const requests = [...fixture.requests];
  await session.close();
  return { id: session.id, requests };
}

try {
  await check("without roles, every side request goes to the session's model", async () => {
    await withRuntime({}, async (runtime) => {
      const { id, requests } = await everySideRequest(runtime);
      assert.deepEqual(new Set(modelsSent(requests)), new Set([FIXTURE_MODEL]));
      const records = await recordsOf(id);
      for (const purpose of ["classifier", "webFetch", "compaction"] as const) {
        const side = byPurpose(records, purpose);
        assert.ok(side.length > 0, `a ${purpose} request was made`);
        for (const record of side) {
          assert.deepEqual(record.role, { name: purpose, source: "session" });
          assert.deepEqual(record.model, { requested: FIXTURE_MODEL, sent: FIXTURE_MODEL });
        }
      }
      for (const record of byPurpose(records, "main"))
        assert.equal(record.role, undefined, "main requests have no role");
    });
  });

  await check("each role sends its requests to its own profile, recorded with role, source, and parent", async () => {
    await withRuntime(
      { user: { modelRoles: { classifier: "judge", compaction: "summarizer", webFetch: "reader" } } },
      async (runtime) => {
        const { id, requests } = await everySideRequest(runtime);
        assert.deepEqual(modelsSent(requests), [
          FIXTURE_MODEL, // Bash call
          "judge",
          FIXTURE_MODEL,
          FIXTURE_MODEL, // WebFetch call
          "reader",
          FIXTURE_MODEL,
          FIXTURE_MODEL, // refused as too long
          "summarizer",
          FIXTURE_MODEL,
          "summarizer", // /compact
        ]);
        const records = await recordsOf(id);
        const main = byPurpose(records, "main");
        const expected = { classifier: "judge", webFetch: "reader", compaction: "summarizer" } as const;
        for (const [purpose, model] of Object.entries(expected) as [keyof typeof expected, string][]) {
          for (const record of byPurpose(records, purpose)) {
            assert.deepEqual(record.role, { name: purpose, source: `user:modelRoles.${purpose}` });
            assert.deepEqual(record.model, { requested: model, sent: model });
          }
        }
        const [bashJudge] = byPurpose(records, "classifier");
        assert.equal(byPurpose(records, "classifier").length, 1, "only the Bash call is judged");
        assert.equal(bashJudge!.parentRequestId, main[0]!.requestId, "the classifier judges the Bash call");
        assert.equal(byPurpose(records, "webFetch")[0]!.parentRequestId, main[2]!.requestId);
        const [reactive, manual] = byPurpose(records, "compaction");
        assert.equal(reactive!.parentRequestId, main[4]!.requestId, "reactive compaction serves the refused request");
        assert.equal(main[4]!.result!.error, "prompt_too_long");
        assert.equal(manual!.parentRequestId, undefined, "/compact serves no request");
      },
    );
  });

  await check("roles from an Agent spec and from EASY_AGENT_AUTO_MODE_MODEL", async () => {
    await withRuntime(
      {
        spec: { model: { roles: { classifier: "spec-judge", compaction: "summarizer" } } },
        user: { modelRoles: { compaction: "reader" } },
      },
      async (runtime) => {
        const { id } = await everySideRequest(runtime);
        const records = await recordsOf(id);
        assert.deepEqual(byPurpose(records, "classifier")[0]!.role, { name: "classifier", source: "harness:probe" });
        assert.equal(byPurpose(records, "classifier")[0]!.model.sent, "spec-judge");
        // The Agent's spec is applied over the user settings file's top-level keys.
        assert.deepEqual(byPurpose(records, "compaction")[0]!.role, { name: "compaction", source: "harness:probe" });
        assert.deepEqual(byPurpose(records, "webFetch")[0]!.role, { name: "webFetch", source: "session" });
      },
    );
    await withRuntime({ env: { EASY_AGENT_AUTO_MODE_MODEL: "judge" } }, async (runtime) => {
      const { id } = await everySideRequest(runtime);
      const [judge] = byPurpose(await recordsOf(id), "classifier");
      assert.deepEqual(judge!.role, { name: "classifier", source: "environment:EASY_AGENT_AUTO_MODE_MODEL" });
      assert.equal(judge!.model.sent, "judge");
    });
    const features = await loadFeatureSettings(cwd);
    assert.equal(features.modelRoles.classifier, undefined, "the variable is read when a runtime starts");
  });

  await check("a role naming an unknown profile fails with the setting to fix, and nothing is sent", async () => {
    await withRuntime({ user: { modelRoles: { classifier: "missing-judge" } } }, async (runtime) => {
      const { session, asks } = await open(runtime, "auto");
      fixture.requests.length = 0;
      fixture.script([BASH_CALL, { kind: "text", text: "Done." }]);
      await session.send("Make a file");
      assert.deepEqual(modelsSent(fixture.requests), [FIXTURE_MODEL, FIXTURE_MODEL], "no classifier request");
      assert.deepEqual(asks, ["Bash"], "Auto Mode asks instead");
      await session.close();
    });
    await withRuntime({ user: { modelRoles: { webFetch: "missing-reader" } } }, async (runtime) => {
      const { session, events } = await open(runtime);
      fixture.requests.length = 0;
      fixture.script([FETCH_CALL, { kind: "text", text: "Done." }]);
      await session.send("Read the guide");
      const [result] = toolResultsOf(events);
      assert.match(result!, /modelRoles\.webFetch \(user settings\): profile "missing-reader" does not exist/);
      assert.deepEqual(modelsSent(fixture.requests), [FIXTURE_MODEL, FIXTURE_MODEL]);
      await session.close();
    });
    await withRuntime({ spec: { model: { roles: { compaction: "missing-summarizer" } } } }, async (runtime) => {
      const { session } = await open(runtime);
      fixture.script([{ kind: "text", text: "First." }]);
      await session.send("Start");
      const before = session.getState().messages;
      fixture.requests.length = 0;
      await assert.rejects(
        session.runCommand("compact"),
        /model\.roles\.compaction \(Agent "probe"\): profile "missing-summarizer" does not exist/,
      );
      assert.equal(fixture.requests.length, 0);
      assert.deepEqual(session.getState().messages, before, "the conversation is unchanged");
      await session.close();
    });
  });

  await check("a role's request that fails degrades like the session's model would", async () => {
    await withRuntime({ user: { modelRoles: { classifier: "judge", webFetch: "reader" } } }, async (runtime) => {
      const { session, events, asks } = await open(runtime, "auto");
      fixture.script([
        BASH_CALL,
        { kind: "error", status: 400, message: "judge refused" },
        { kind: "text", text: "." },
      ]);
      await session.send("Make a file");
      assert.deepEqual(asks, ["Bash"], "an unavailable classifier asks");
      session.setPermissionMode("default");
      fixture.script([
        FETCH_CALL,
        { kind: "error", status: 400, message: "reader refused" },
        { kind: "text", text: "." },
      ]);
      await session.send("Read the guide");
      assert.match(toolResultsOf(events).at(-1)!, /Could not run the extraction prompt; returning raw page content/);
      const id = session.id;
      await session.close();
      const records = await recordsOf(id);
      assert.equal(byPurpose(records, "classifier")[0]!.result!.error, "invalid_request");
      assert.equal(byPurpose(records, "webFetch")[0]!.result!.error, "invalid_request");
    });
  });

  await check("an interrupt cancels the classifier and the extraction request of a role", async () => {
    await withRuntime({ user: { modelRoles: { classifier: "judge", webFetch: "reader" } } }, async (runtime) => {
      for (const [mode, steps] of [
        ["auto", [BASH_CALL, { ...VERDICT, delayMs: 5_000 }]],
        ["default", [FETCH_CALL, { kind: "text", text: "late", delayMs: 5_000 } satisfies ScriptStep]],
      ] as const) {
        const { session, asks } = await open(runtime, mode);
        fixture.requests.length = 0;
        fixture.script([...steps, { kind: "text", text: "never sent" }]);
        const started = Date.now();
        const turn = session.send("Go");
        const roleModel = mode === "auto" ? "judge" : "reader";
        while (!fixture.requests.some((request) => request.body.model === roleModel)) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        session.interrupt();
        const result = await turn;
        assert.equal(result.reason, "aborted");
        assert.ok(Date.now() - started < 4_000, "the role's request did not hold the turn open");
        assert.equal(fixture.requests.length, 2, "nothing after the cancelled request");
        assert.deepEqual(asks, mode === "auto" ? [] : ["WebFetch"], "an interrupted classifier does not ask");
        const id = session.id;
        await session.close();
        const record = byPurpose(await recordsOf(id), mode === "auto" ? "classifier" : "webFetch")[0];
        assert.equal(record!.result!.error, "aborted");
      }
    });
  });

  await check("switched-off requests send nothing to their role", async () => {
    await withRuntime(
      {
        user: { modelRoles: { classifier: "judge", compaction: "summarizer" } },
        spec: { features: { autoModeClassifier: false }, compaction: { auto: false } },
      },
      async (runtime) => {
        const { session, asks } = await open(runtime, "auto");
        fixture.requests.length = 0;
        fixture.script([BASH_CALL, { kind: "text", text: "Made it." }]);
        await session.send("Make a file");
        assert.deepEqual(asks, ["Bash"], "the classifier is off");
        fixture.script([TOO_LONG]);
        const result = await session.send("Go on");
        assert.equal(result.reason, "model_error", "no reactive compaction with compaction.auto off");
        assert.ok(!modelsSent(fixture.requests).some((model) => model !== FIXTURE_MODEL));
        await session.close();
      },
    );
  });

  await check(
    "the Chat endpoint sees a forced function, a bounded review budget and unchanged main requests",
    async () => {
      const baseURL = "https://review.example.test/v1";
      const chat = { protocol: "openai-chat", model: "test-review", apiKey: "fake-key", baseURL, maxTokens: 8192 };
      const saved = globalThis.fetch;
      const requests: Record<string, unknown>[] = [];
      let reject = true;
      let tool = true;
      const sse = (delta: object, stop: string) => {
        const chunk = (value: object, finish: string | null) =>
          "data: " +
          JSON.stringify({ id: "chat", choices: [{ index: 0, delta: value, finish_reason: finish }] }) +
          "\n\n";
        return new Response(
          chunk({ role: "assistant" }, null) + chunk(delta, null) + chunk({}, stop) + "data: [DONE]\n\n",
          {
            headers: { "content-type": "text/event-stream" },
          },
        );
      };
      globalThis.fetch = async (input, init) => {
        if (String(input) !== baseURL + "/chat/completions") return saved(input, init);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(body);
        const forced = body.tool_choice !== undefined;
        if (forced && reject) return Response.json({ error: { message: "unsupported choice" } }, { status: 400 });
        if (!forced && !tool) {
          tool = true;
          return sse({ content: "done" }, "stop");
        }
        if (!forced) tool = false;
        const name = forced ? "classify_result" : "Bash";
        const args = forced ? { decision: "allow", reason: "workspace edit" } : { command: "touch chat.txt" };
        return sse(
          {
            tool_calls: [
              {
                index: 0,
                id: "id-" + requests.length,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          "tool_calls",
        );
      };
      try {
        await withRuntime({ profiles: { chat } }, async (runtime) => {
          const { session, asks, events } = await open(runtime, "auto");
          session.setModel("chat");
          await session.send("Make a file");
          assert.deepEqual(
            requests.map((r) => r.max_tokens),
            [8192, 1024, 8192],
          );
          assert.deepEqual(
            requests.map((r) => r.tool_choice),
            [undefined, { type: "function", function: { name: "classify_result" } }, undefined],
          );
          assert.deepEqual(asks, ["Bash"]);
          const paused = session.getState().autoReview;
          assert.equal(paused?.status, "paused");
          assert.equal(paused?.reason, "incompatible");
          assert.equal(session.getState().permissionMode, "auto");
          assert.ok(
            events.some((event) => event.type === "auto_review_changed" && event.autoReview.reason === "incompatible"),
          );
          const prompt = events.find((event) => event.type === "request_opened");
          assert.ok(prompt?.type === "request_opened" && prompt.request.kind === "permission");
          assert.deepEqual(prompt.request.autoReview, paused);
          const trace = await session.getTrace({ decisionKinds: ["permission"], kinds: ["decision"] });
          const first = trace.entries[0];
          assert.ok(first?.kind === "decision" && first.decision.kind === "permission");
          assert.equal(first.decision.detail.checked, "ask");
          assert.equal(first.decision.reason, prompt.request.reason);
          assert.deepEqual(first.decision.detail.autoReview, paused);
          await session.send("Make another");
          assert.equal(requests.length, 5, "no second incompatible request");
          assert.equal(
            events.filter(
              (event) =>
                event.type === "tool_progress" &&
                event.progress.kind === "status" &&
                event.progress.status === "classifier",
            ).length,
            1,
            "no classifier progress while paused",
          );
          assert.deepEqual(asks, ["Bash", "Bash"]);
          reject = false;
          session.retryAutoReview();
          assert.equal(session.getState().autoReview?.status, "ready");
          await session.send("Try again");
          assert.equal(requests.length, 8);
          assert.equal(requests.filter((r) => r.tool_choice).length, 2);
          assert.equal(asks.length, 2, "automatic review recovered");
          assert.equal(session.getState().autoReview?.status, "ready");
          await session.close();
        });
        await withRuntime(
          {
            user: { modelRoles: { classifier: "chat" } },
            profiles: {
              [FIXTURE_MODEL]: {
                ...fixtureProfile(fixture.baseURL),
                capabilities: { tools: true, reasoning: true, effort: true },
              },
              chat: { ...chat, capabilities: { tools: true, reasoning: false, effort: false } },
            },
          },
          async (runtime) => {
            const { session, asks } = await open(runtime, "auto");
            session.setEffort("high");
            session.setThinking(2048);
            fixture.script([BASH_CALL, { kind: "text", text: "Done." }]);
            await session.send("Use a separate reviewer");
            assert.deepEqual(asks, [], "main-model reasoning does not disable a tool-only reviewer");
            assert.equal(session.getState().autoReview?.status, "ready");
            assert.equal(requests.length, 9);
            assert.equal(requests.at(-1)?.reasoning_effort, undefined);
            assert.equal(requests.at(-1)?.max_tokens, 1024);
            assert.deepEqual(fixture.requests.at(-1)!.body.output_config, { effort: "high" });
            assert.deepEqual(fixture.requests.at(-1)!.body.thinking, { type: "enabled", budget_tokens: 2048 });
            await session.close();
          },
        );
      } finally {
        globalThis.fetch = saved;
      }
    },
  );

  await check("ask, deny and allow are distinct outcomes, including the first manual review", async () => {
    await withRuntime(
      {
        profiles: { judge: { ...fixtureProfile(fixture.baseURL, "judge"), maxTokens: 512 } },
        user: { modelRoles: { classifier: "judge" } },
      },
      async (runtime) => {
        const { session, asks, events } = await open(runtime, "auto");
        for (const decision of ["ask", "deny", "allow"]) {
          fixture.script([
            { kind: "tool", name: "Write", input: { file_path: "review-" + decision + ".txt", content: "ok" } },
            { kind: "tool", name: "classify_result", input: { decision, reason: "fixture " + decision } },
            { kind: "text", text: "Done." },
          ]);
          await session.send("Make a file");
          const judge = fixture.requests.at(-2)!.body;
          assert.deepEqual(judge.tool_choice, { type: "tool", name: "classify_result" });
          assert.equal(judge.max_tokens, 512);
          assert.deepEqual(asks, ["Write"], "only the first call asks for permission");
          const result = events.filter((event) => event.type === "tool_completed").at(-1);
          assert.equal(Boolean(result?.result.isError), decision === "deny");
          assert.equal(session.getState().autoReview?.status, "ready");
        }
        await session.close();
      },
    );
  });

  await check("an unsupported forced call skips only the reviewer, keeping automatic deny rules intact", async () => {
    await withRuntime(
      {
        user: { modelRoles: { classifier: "judge" } },
        profiles: {
          judge: { ...fixtureProfile(fixture.baseURL, "judge"), capabilities: { tools: true, forcedTools: false } },
        },
      },
      async (runtime) => {
        const { session, asks, events } = await open(runtime, "auto");
        fixture.requests.length = 0;
        fixture.script([
          BASH_CALL,
          { kind: "tool", name: "Bash", input: { command: "sudo -V" } },
          { kind: "text", text: "Done." },
        ]);
        await session.send("Try these commands");
        assert.deepEqual(asks, ["Bash"]);
        assert.deepEqual(modelsSent(fixture.requests), [FIXTURE_MODEL, FIXTURE_MODEL, FIXTURE_MODEL]);
        assert.equal(session.getState().autoReview?.reason, "incompatible");
        assert.match(toolResultsOf(events).at(-1)!, /high-risk shell command blocked in auto mode/);
        await session.close();
      },
    );
  });

  await check(
    "timeouts and missing or invalid verdicts pause only this live session, and changing the connection recovers",
    async () => {
      await withRuntime({}, async (runtime) => {
        const { session, asks } = await open(runtime, "auto");
        const other = await open(runtime, "auto");
        const failures: [ScriptStep, string][] = [
          [{ kind: "text", text: "fine" }, "missing_verdict"],
          [
            {
              kind: "tool",
              name: "classify_result",
              input: { decision: "allow", shouldBlock: true, reason: "contradiction" },
            },
            "malformed_verdict",
          ],
          [{ kind: "error", status: 408, message: "request timed out" }, "timeout"],
        ];
        for (const [failure, code] of failures) {
          fixture.script([BASH_CALL, failure, { kind: "text", text: "Done." }]);
          await session.send("Make a file");
          assert.equal(session.getState().autoReview?.reason, code);
          assert.equal(other.session.getState().autoReview?.status, "ready");
        }
        assert.equal(session.getState().autoReview?.status, "paused");
        assert.equal(asks.length, 3);
        assert.equal(byPurpose(await recordsOf(session.id), "classifier").at(-1)?.result?.error, "api_timeout");
        fixture.script([BASH_CALL, VERDICT, { kind: "text", text: "Done." }]);
        await other.session.send("Make a file");
        assert.equal(other.asks.length, 0);
        await other.session.close();
        session.setModel("judge");
        assert.equal(session.getState().autoReview?.status, "ready");
        fixture.script([BASH_CALL, VERDICT, { kind: "text", text: "Done." }]);
        await session.send("Make a file");
        assert.equal(asks.length, 3);
        fixture.script([
          BASH_CALL,
          { kind: "error", status: 400, message: "unsupported" },
          { kind: "text", text: "Done." },
        ]);
        await session.send("Make a file");
        assert.equal(session.getState().autoReview?.status, "paused");
        const id = session.id;
        await session.close();
        const resumed = await runtime.resumeSession(id, { permissionMode: "auto" });
        assert.equal(resumed.getState().autoReview?.status, "ready");
        await resumed.close();
      });
    },
  );

  await check("modelRoles is validated and shown with its source", async () => {
    await writeJson(userSettings, {
      model: FIXTURE_MODEL,
      models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) },
      modelRoles: { classifier: "judge", reviewer: "judge" },
    });
    resetSettingsCache();
    const features = await loadFeatureSettings(cwd);
    assert.ok(
      features.warnings.some(
        (warning) => warning.includes(userSettings) && warning.includes('ignored invalid field "modelRoles"'),
      ),
      `an unknown role is reported with its file and field: ${features.warnings.join(" | ")}`,
    );
    await writeJson(userSettings, {
      model: FIXTURE_MODEL,
      models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) },
      modelRoles: { classifier: "judge" },
    });
    resetSettingsCache();
    const valid = await loadFeatureSettings(cwd);
    assert.equal(valid.modelRoles.classifier, "judge");
    assert.equal(valid.sources["modelRoles.classifier"], "user");
  });
} finally {
  globalThis.fetch = realFetch;
  await fixture.close();
  // Windows cannot remove the process's working directory.
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}

console.log(`\nModel roles: ${passed} passed, 0 failed.`);
