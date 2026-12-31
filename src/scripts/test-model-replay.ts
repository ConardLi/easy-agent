/**
 * Model replay and deterministic request consistency verification test.
 *
 * Uses the test-only replay fixture (`src/scripts/fixtures/modelReplay.ts`) to
 * verify that the default Harness produces byte-identical model requests across
 * multi-turn tool sessions, sub-agents, manual + reactive compaction, transient
 * retries, mid-stream aborts, and non-retryable errors.
 *
 * Also verifies that mutating a single byte in the system prompt, tool schema,
 * messages, headers, or parameters — or dropping, adding, or reordering a
 * request — fails with a pinpointed diff, and that committed replay cassettes
 * contain no credentials or private paths.
 *
 * Run:    node --import tsx src/scripts/test-model-replay.ts
 * Update: node --import tsx src/scripts/test-model-replay.ts --update
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ActualReplayExchange,
  assertCassetteClean,
  createReplayNormalizer,
  createReplayServer,
  findCassetteViolations,
  formatReplayMismatches,
  NORMALIZED_FIELDS,
  PLATFORM_ONLY_TOOLS,
  packCassette,
  type ReplayCassette,
  type ReplayStep,
  replayProfile,
  unpackRequest,
  verifyReplayExchanges,
} from "./fixtures/modelReplay.js";

const SELF = fileURLToPath(import.meta.url);
const REPLAY_DIR = path.join(import.meta.dirname, "__golden__", "replay");
const RESULT_START = "<<<REPLAY_RESULT>>>";
const RESULT_END = "<<<REPLAY_END>>>";
const PROVIDER_ENV = /^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_|GEMINI_|GOOGLE_|MCP_|WEB_SEARCH_)/;

const SCENARIOS = ["multi-turn-tools", "sub-agent", "compaction", "retry-and-abort"] as const;
type ScenarioName = (typeof SCENARIOS)[number];

interface ScenarioSpec {
  description: string;
  steps: ReplayStep[];
}

const SCENARIO_SPECS: Record<ScenarioName, ScenarioSpec> = {
  "multi-turn-tools": {
    description:
      "Default Harness multi-turn session with streamed text chunks, parallel Read tool calls, max_tokens silent escalation, and a second turn Edit.",
    steps: [
      {
        label: "turn 1: streamed text + parallel Read calls",
        response: {
          kind: "message",
          id: "msg_replay_mtt_1",
          content: [
            {
              type: "text",
              text: "Let me inspect the workspace first.",
              chunks: ["Let me ", "inspect the ", "workspace first."],
            },
            {
              type: "tool_use",
              id: "toolu_replay_read_1",
              name: "Read",
              input: { file_path: "notes.txt" },
              inputChunkSize: 8,
            },
            {
              type: "tool_use",
              id: "toolu_replay_read_2",
              name: "Read",
              input: { file_path: "AGENT.md" },
            },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 120, output_tokens: 34, cache_creation_input_tokens: 800 },
        },
      },
      {
        label: "turn 1: max_tokens truncation triggers escalation",
        response: {
          kind: "message",
          id: "msg_replay_mtt_2",
          content: [{ type: "text", text: "Truncated draft...", chunks: ["Truncated ", "draft..."] }],
          stopReason: "max_tokens",
          usage: { input_tokens: 150, output_tokens: 40, cache_read_input_tokens: 800 },
        },
      },
      {
        label: "turn 1: escalated reply after max_tokens",
        response: {
          kind: "message",
          id: "msg_replay_mtt_3",
          content: [
            {
              type: "text",
              text: "Found notes.txt containing alpha and beta.",
              chunks: ["Found notes.txt ", "containing alpha and beta."],
            },
          ],
          stopReason: "end_turn",
          usage: { input_tokens: 150, output_tokens: 18, cache_read_input_tokens: 800 },
        },
      },
      {
        label: "turn 2: Edit notes.txt",
        response: {
          kind: "message",
          id: "msg_replay_mtt_4",
          content: [
            {
              type: "tool_use",
              id: "toolu_replay_edit_1",
              name: "Edit",
              input: { file_path: "notes.txt", old_string: "beta", new_string: "gamma" },
              inputChunks: ['{"file_path":"notes.txt",', '"old_string":"beta",', '"new_string":"gamma"}'],
            },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 180, output_tokens: 28, cache_read_input_tokens: 800 },
        },
      },
      {
        label: "turn 2: final confirmation",
        response: {
          kind: "message",
          id: "msg_replay_mtt_5",
          content: [
            {
              type: "text",
              text: "Updated beta to gamma in notes.txt.",
              chunks: ["Updated beta ", "to gamma in notes.txt."],
            },
          ],
          stopReason: "end_turn",
          usage: { input_tokens: 210, output_tokens: 14, cache_read_input_tokens: 800 },
        },
      },
    ],
  },

  "sub-agent": {
    description:
      "Default Harness delegating a read-only lookup to the built-in Explore sub-agent, which runs Read and reports back to the parent.",
    steps: [
      {
        label: "parent turn 1: invoke Explore sub-agent",
        response: {
          kind: "message",
          id: "msg_replay_sub_1",
          content: [
            {
              type: "tool_use",
              id: "toolu_replay_agent_1",
              name: "Agent",
              input: {
                description: "inspect readme",
                prompt: "Read readme.txt and report its line.",
                subagent_type: "Explore",
              },
            },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 110, output_tokens: 30 },
        },
      },
      {
        label: "sub-agent turn 1: Read readme.txt",
        response: {
          kind: "message",
          id: "msg_replay_sub_2",
          content: [
            {
              type: "tool_use",
              id: "toolu_replay_sub_read_1",
              name: "Read",
              input: { file_path: "readme.txt" },
            },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 90, output_tokens: 15 },
        },
      },
      {
        label: "sub-agent turn 2: Explore final report",
        response: {
          kind: "message",
          id: "msg_replay_sub_3",
          content: [
            {
              type: "text",
              text: "readme.txt says: Easy Agent replay test workspace.",
              chunks: ["readme.txt says: ", "Easy Agent replay test workspace."],
            },
          ],
          stopReason: "end_turn",
          usage: { input_tokens: 105, output_tokens: 12 },
        },
      },
      {
        label: "parent turn 2: answer user with sub-agent findings",
        response: {
          kind: "message",
          id: "msg_replay_sub_4",
          content: [
            {
              type: "text",
              text: "The Explore sub-agent confirmed readme.txt says: Easy Agent replay test workspace.",
            },
          ],
          stopReason: "end_turn",
          usage: { input_tokens: 160, output_tokens: 19 },
        },
      },
    ],
  },

  compaction: {
    description:
      "Default Harness covering manual /compact and reactive compaction with oversized input, truncated output and a pending prompt.",
    steps: [
      {
        label: "turn 1: initial reply",
        response: {
          kind: "message",
          id: "msg_replay_cmp_1",
          content: [{ type: "text", text: "Noted your first message." }],
          stopReason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
      {
        label: "manual /compact summary",
        response: {
          kind: "message",
          id: "msg_replay_cmp_2",
          content: [
            {
              type: "text",
              text: "<analysis>User started conversation.</analysis><summary>Manual summary of turn 1.</summary>",
            },
          ],
          stopReason: "end_turn",
          usage: { input_tokens: 80, output_tokens: 20 },
        },
      },
      {
        label: "turn 2: prompt too long error",
        response: {
          kind: "error",
          status: 400,
          errorType: "invalid_request_error",
          message: "prompt is too long: 210000 tokens > 200000 maximum",
        },
      },
      {
        label: "reactive compaction: input exceeds the summary window",
        response: {
          kind: "error",
          status: 400,
          errorType: "invalid_request_error",
          message: "prompt is too long: 210000 tokens > 200000 maximum",
        },
      },
      {
        label: "reactive compaction: trimmed request hits the output limit",
        response: {
          kind: "message",
          id: "msg_replay_cmp_short",
          content: [{ type: "text", text: "<summary>cut off</summary>" }],
          stopReason: "max_tokens",
          usage: { input_tokens: 95, output_tokens: 8000 },
        },
      },
      {
        label: "reactive compaction: shorter summary",
        response: {
          kind: "message",
          id: "msg_replay_cmp_4",
          content: [
            {
              type: "text",
              text: "<analysis>Context exceeded limit.</analysis><summary>Reactive summary after prompt too long.</summary>",
            },
          ],
          stopReason: "end_turn",
          usage: { input_tokens: 95, output_tokens: 22 },
        },
      },
      {
        label: "turn 2: retry after reactive compaction",
        response: {
          kind: "message",
          id: "msg_replay_cmp_5",
          content: [{ type: "text", text: "Recovered cleanly after reactive compaction." }],
          stopReason: "end_turn",
          usage: { input_tokens: 115, output_tokens: 11 },
        },
      },
    ],
  },

  "retry-and-abort": {
    description:
      "Default Harness covering 500 and 429 Retry-After retries, deterministic mid-stream abort, post-abort recovery, and a non-retryable 400 error.",
    steps: [
      {
        label: "turn 1 attempt 1: transient 500",
        response: {
          kind: "error",
          status: 500,
          errorType: "api_error",
          message: "temporary upstream failure",
        },
      },
      {
        label: "turn 1 attempt 2: transient 429",
        response: {
          kind: "error",
          status: 429,
          errorType: "rate_limit_error",
          message: "rate limit exceeded",
          headers: { "retry-after": "1" },
        },
      },
      {
        label: "turn 1 attempt 3: retry succeeds",
        response: {
          kind: "message",
          id: "msg_replay_ret_3",
          content: [{ type: "text", text: "Recovered on attempt 3.", chunks: ["Recovered ", "on attempt 3."] }],
          stopReason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 9 },
        },
      },
      {
        label: "turn 2: client abort while waiting for model",
        expectClientAbort: true,
        response: {
          kind: "abort",
          id: "msg_replay_ret_4",
          timeoutMs: 10_000,
        },
      },
      {
        label: "turn 3: recovery after abort",
        response: {
          kind: "message",
          id: "msg_replay_ret_5",
          content: [{ type: "text", text: "Back on track after interrupt." }],
          stopReason: "end_turn",
          usage: { input_tokens: 135, output_tokens: 10 },
        },
      },
      {
        label: "turn 4: non-retryable 400",
        response: {
          kind: "error",
          status: 400,
          errorType: "invalid_request_error",
          message: "malformed parameter",
        },
      },
    ],
  },
};

// ─── Child process: run one scenario ─────────────────────────────────────

interface ChildScenarioResult {
  exchanges: ActualReplayExchange[];
  platformTools: string[];
  assertions: Record<string, unknown>;
}

async function runScenarioChild(
  name: ScenarioName,
  options: { cassettePath?: string; mutateAgentMd?: boolean },
): Promise<ChildScenarioResult> {
  for (const key of Object.keys(process.env)) {
    if (PROVIDER_ENV.test(key)) delete process.env[key];
  }

  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-replay-")));
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const userDir = path.join(home, ".easy-agent");
  await Promise.all([mkdir(userDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
  process.env.HOME = home;
  process.env.SHELL = "bash";
  process.env.USERPROFILE = home;
  process.env.EASY_AGENT_DISABLE_HOOKS = "1";
  if (name === "retry-and-abort") {
    process.env.EASY_AGENT_MAX_RETRIES = "2";
  }
  process.chdir(cwd);

  let steps: ReplayStep[];
  if (options.cassettePath) {
    const cassette = JSON.parse(await readFile(options.cassettePath, "utf8")) as ReplayCassette;
    steps = cassette.steps;
  } else {
    steps = SCENARIO_SPECS[name].steps;
  }

  const server = createReplayServer(steps);
  await server.start();

  await writeFile(
    path.join(userDir, "settings.json"),
    JSON.stringify(
      {
        toolSearch: "off",
        model: "main",
        models: { main: replayProfile(server.baseURL) },
      },
      null,
      2,
    ),
  );

  if (name === "multi-turn-tools") {
    const rule = options.mutateAgentMd
      ? "Keep edits minimal and verify after changing notes.txt!\n"
      : "Keep edits minimal and verify after changing notes.txt.\n";
    await writeFile(path.join(cwd, "AGENT.md"), rule);
    await writeFile(path.join(cwd, "notes.txt"), "alpha\nbeta\n");
  } else if (name === "sub-agent") {
    await writeFile(path.join(cwd, "readme.txt"), "Easy Agent replay test workspace.\n");
  } else if (name === "compaction") {
    await writeFile(path.join(cwd, "notes.txt"), "important context\n");
  }

  const { createAgentRuntime } = await import("../sdk/index.js");
  type SessionEvent = import("../sdk/types.js").SessionEvent;
  const runtime = await createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: { warn: () => {}, error: () => {} },
  });

  const lastAssistantText = (events: SessionEvent[]): string => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]!;
      if (event.type !== "assistant_message") continue;
      const content = event.message.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        const texts = content
          .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text);
        if (texts.length > 0) return texts.join("");
      }
    }
    return "";
  };

  const assertions: Record<string, unknown> = {};
  try {
    switch (name) {
      case "multi-turn-tools": {
        const permissionTools: string[] = [];
        const textDeltas: string[] = [];
        const toolInputDeltas: string[] = [];
        const toolNames: string[] = [];
        const streamRestarts: string[] = [];
        const session = await runtime.createSession({
          permissionMode: "default",
          handlers: {
            permission: (req) => {
              permissionTools.push(req.toolName);
              return { decision: "allow_once" };
            },
          },
        });
        session.subscribe((event: SessionEvent) => {
          if (event.type === "text_delta") textDeltas.push(event.text);
          if (event.type === "tool_input_delta") toolInputDeltas.push(event.partialJson);
          if (event.type === "tool_started") toolNames.push(event.name);
          if (event.type === "stream_restart") streamRestarts.push(event.reason);
        });

        const turn1 = await session.send("Inspect notes.txt and AGENT.md.");
        assert.equal(turn1.reason, "completed");
        const usageAfterTurn1 = session.getState().usage.total;
        const turn2 = await session.send("Replace beta with gamma in notes.txt.");
        assert.equal(turn2.reason, "completed");
        const usageAfterTurn2 = session.getState().usage.total;

        const updatedNotes = await readFile(path.join(cwd, "notes.txt"), "utf8");
        assert.equal(updatedNotes, "alpha\ngamma\n", "Edit tool applied replayed edit");
        assert.deepEqual(permissionTools, ["Edit"], "Edit requested permission");
        assert.deepEqual(toolNames, ["Read", "Read", "Edit"], "replayed tools executed in order");
        assert.deepEqual(streamRestarts, ["max_tokens_escalation"], "max_tokens triggered silent escalation");
        assert.ok(textDeltas.includes("Let me "), "streamed first text chunk");
        assert.ok(textDeltas.includes("inspect the "), "streamed second text chunk");
        assert.ok(toolInputDeltas.includes('{"file_path":"notes.txt",'), "streamed explicit tool input chunk");
        assert.equal(usageAfterTurn1.cache_creation_input_tokens, 800, "cache creation usage preserved");
        assert.equal(usageAfterTurn1.cache_read_input_tokens, 1600, "cache read usage accumulated across escalation");
        assert.equal(usageAfterTurn2.cache_read_input_tokens, 3200, "turn 2 cache read usage accumulated");

        assertions.updatedNotes = updatedNotes;
        assertions.toolNames = toolNames;
        await session.close();
        break;
      }

      case "sub-agent": {
        const events: SessionEvent[] = [];
        const session = await runtime.createSession({
          permissionMode: "default",
          handlers: { permission: () => ({ decision: "allow_once" }) },
        });
        session.subscribe((event: SessionEvent) => events.push(event));
        const turn = await session.send("Use the Explore sub-agent to read readme.txt.");
        assert.equal(turn.reason, "completed");
        const finalText = lastAssistantText(events);
        assert.ok(
          finalText.includes("Easy Agent replay test workspace."),
          `expected sub-agent text in parent answer, got: ${finalText}`,
        );
        assertions.finalText = finalText;
        await session.close();
        break;
      }

      case "compaction": {
        const events: SessionEvent[] = [];
        const session = await runtime.createSession({ permissionMode: "default" });
        session.subscribe((event: SessionEvent) => events.push(event));
        const turn1 = await session.send("Remember our starting context.");
        assert.equal(turn1.reason, "completed");
        await session.runCommand("compact");
        const turn2 = await session.send("Continue after compaction.");
        assert.equal(turn2.reason, "completed");
        const turn2Text = lastAssistantText(events);
        assert.equal(turn2Text, "Recovered cleanly after reactive compaction.");
        assert.ok(
          events.some((e) => e.type === "stream_restart" && e.reason === "reactive_compact"),
          "reactive compaction restart event emitted",
        );
        assert.ok(
          events.some((e) => e.type === "compacted" && e.summary?.includes("Reactive summary")),
          "the session publishes the summary it actually used",
        );
        assertions.turn2Text = turn2Text;
        await session.close();
        break;
      }

      case "retry-and-abort": {
        const events: SessionEvent[] = [];
        const retryAttempts: number[] = [];
        const session = await runtime.createSession({ permissionMode: "default" });
        session.subscribe((event: SessionEvent) => {
          events.push(event);
          if (event.type === "api_retry") retryAttempts.push(event.attempt);
        });

        const turn1 = await session.send("Retry until it succeeds.");
        assert.equal(turn1.reason, "completed");
        assert.equal(lastAssistantText(events), "Recovered on attempt 3.");
        assert.deepEqual(retryAttempts, [1, 2], "transient 500 and 429 triggered 2 retries");

        const turn2Promise = session.send("Start a request so I can interrupt.");
        await server.waitForRequest(3);
        const eventCountBeforeAbort = events.length;
        assert.equal(session.interrupt(), "turn_aborted");
        const turn2 = await turn2Promise;
        await server.waitForClientAbort(3);
        assert.equal(turn2.reason, "aborted");
        assert.ok(
          !events.slice(eventCountBeforeAbort).some((e) => e.type === "error"),
          "client abort must not emit a model error",
        );

        const turn3 = await session.send("Confirm recovery after abort.");
        assert.equal(turn3.reason, "completed");
        assert.equal(lastAssistantText(events), "Back on track after interrupt.");

        const turn4 = await session.send("Trigger non-retryable 400.");
        assert.equal(turn4.reason, "model_error");

        assertions.turn2Reason = turn2.reason;
        assertions.turn4Reason = turn4.reason;
        await session.close();
        break;
      }
    }
  } finally {
    await runtime.dispose();
    await server.close();
  }

  const { getProjectPathInfo } = await import("../context/memory/memdir.js");
  const { getLocalDateString } = await import("../context/systemPrompt.js");
  const { projectKey } = await getProjectPathInfo(cwd);
  const normalizer = createReplayNormalizer({
    root,
    home,
    cwd,
    projectKey,
    localDate: getLocalDateString(),
  });

  const exchanges: ActualReplayExchange[] = server.exchanges.map((ex) => ({
    request: normalizer.normalizeRequest(ex.request),
    abortedByClient: ex.abortedByClient,
  }));

  await rm(root, { recursive: true, force: true }).catch(() => {});
  return { exchanges, platformTools: normalizer.platformTools, assertions };
}

// ─── Parent process: run children, verify cassettes, run mutation tests ──

function runChild(
  name: ScenarioName,
  options: { cassettePath?: string; mutateAgentMd?: boolean } = {},
): Promise<ChildScenarioResult> {
  const args = [...process.execArgv, SELF, "--scenario", name];
  if (options.cassettePath) args.push("--cassette", options.cassettePath);
  if (options.mutateAgentMd) args.push("--mutate-agent-md");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      const start = stdout.indexOf(RESULT_START);
      const end = stdout.indexOf(RESULT_END);
      if (code !== 0 || start < 0 || end < 0) {
        reject(new Error(`scenario ${name} failed (exit ${String(code)})\n${stdout}\n${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout.slice(start + RESULT_START.length, end)) as ChildScenarioResult);
    });
  });
}

function cassetteFileFor(name: ScenarioName): string {
  return path.join(REPLAY_DIR, `${name}.replay.json`);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function runMutationAndGuardChecks(cassette: ReplayCassette, actual: ActualReplayExchange[]): Promise<number> {
  let checks = 0;
  const check = async (label: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    checks += 1;
    console.log(`  ✓ ${label}`);
  };

  console.log("\n[mutation & verifier checks]");

  await check("1-byte change in system prompt is caught with exact path and location", () => {
    const mutated = cloneJson(actual);
    const system = mutated[0]!.request.body.system as Array<{ text: string }>;
    const original = system[0]!.text;
    system[0]!.text = original.slice(0, 10) + (original[10] === "X" ? "Y" : "X") + original.slice(11);
    const result = verifyReplayExchanges(cassette.steps, mutated, cassette.content);
    assert.equal(result.ok, false);
    assert.ok(
      result.mismatches.some((m) => m.kind === "request_mismatch" && m.jsonPath === "$.body.system[0].text"),
      result.summary,
    );
    assert.ok(result.summary.includes("byte 10"), result.summary);
  });

  await check("1-byte change in tool schema is caught with exact tool path", () => {
    const mutated = cloneJson(actual);
    const tools = mutated[0]!.request.body.tools as Array<{ description: string }>;
    const desc = tools[0]!.description;
    tools[0]!.description = desc.slice(0, -1) + (desc.endsWith(".") ? "!" : ".");
    const result = verifyReplayExchanges(cassette.steps, mutated, cassette.content);
    assert.equal(result.ok, false);
    assert.ok(
      result.mismatches.some((m) => m.kind === "request_mismatch" && m.jsonPath === "$.body.tools[0].description"),
      result.summary,
    );
  });

  await check("1-byte change in message body is caught", () => {
    const mutated = cloneJson(actual);
    const messages = mutated[0]!.request.body.messages as Array<{ content: string | Array<{ text?: string }> }>;
    const first = messages[0]!;
    if (typeof first.content === "string") {
      first.content = `${first.content}!`;
    } else {
      first.content[0]!.text = `${first.content[0]!.text ?? ""}!`;
    }
    const result = verifyReplayExchanges(cassette.steps, mutated, cassette.content);
    assert.equal(result.ok, false);
    assert.ok(
      result.mismatches.some((m) => m.kind === "request_mismatch" && m.jsonPath?.startsWith("$.body.messages[0]")),
      result.summary,
    );
  });

  await check("1-byte change in provider header or request parameter is caught", () => {
    const mutatedHeader = cloneJson(actual);
    mutatedHeader[0]!.request.headers["anthropic-version"] = "2023-06-02";
    const headerRes = verifyReplayExchanges(cassette.steps, mutatedHeader, cassette.content);
    assert.equal(headerRes.ok, false);
    assert.ok(
      headerRes.mismatches.some((m) => m.jsonPath === '$.headers["anthropic-version"]'),
      headerRes.summary,
    );

    const mutatedParam = cloneJson(actual);
    mutatedParam[0]!.request.body.max_tokens = Number(mutatedParam[0]!.request.body.max_tokens) + 1;
    const paramRes = verifyReplayExchanges(cassette.steps, mutatedParam, cassette.content);
    assert.equal(paramRes.ok, false);
    assert.ok(
      paramRes.mismatches.some((m) => m.jsonPath === "$.body.max_tokens"),
      paramRes.summary,
    );
  });

  await check("missing request is reported with step index and label", () => {
    const missing = actual.slice(0, -1);
    const result = verifyReplayExchanges(cassette.steps, missing, cassette.content);
    assert.equal(result.ok, false);
    assert.ok(
      result.mismatches.some((m) => m.kind === "missing_request" && m.stepIndex === cassette.steps.length - 1),
      result.summary,
    );
  });

  await check("extra unexpected request is reported", () => {
    const extra = [...actual, cloneJson(actual[0]!)];
    const result = verifyReplayExchanges(cassette.steps, extra, cassette.content);
    assert.equal(result.ok, false);
    assert.ok(
      result.mismatches.some((m) => m.kind === "extra_request" && m.stepIndex === cassette.steps.length),
      result.summary,
    );
  });

  await check("out-of-order requests are flagged with order_mismatch", () => {
    const swapped = cloneJson(actual);
    const tmp = swapped[0]!;
    swapped[0] = swapped[1]!;
    swapped[1] = tmp;
    const result = verifyReplayExchanges(cassette.steps, swapped, cassette.content);
    assert.equal(result.ok, false);
    assert.ok(
      result.mismatches.some((m) => m.kind === "order_mismatch" && m.stepIndex === 0),
      result.summary,
    );
  });

  await check("abort expectation mismatch is flagged", () => {
    const abortStep: ReplayStep[] = [
      {
        label: "expected abort",
        request: unpackRequest(cassette.steps[0]!.request!, cassette.content),
        response: cassette.steps[0]!.response,
        expectClientAbort: true,
      },
    ];
    const result = verifyReplayExchanges(abortStep, [{ request: actual[0]!.request, abortedByClient: false }]);
    assert.equal(result.ok, false);
    assert.ok(
      result.mismatches.some((m) => m.kind === "abort_mismatch"),
      result.summary,
    );
  });

  await check("live 1-byte workspace change is caught against committed cassette", async () => {
    const liveMutated = await runChild("multi-turn-tools", {
      cassettePath: cassetteFileFor("multi-turn-tools"),
      mutateAgentMd: true,
    });
    const result = verifyReplayExchanges(cassette.steps, liveMutated.exchanges, cassette.content);
    assert.equal(result.ok, false, "1-byte AGENT.md change must fail replay verification");
    assert.ok(
      result.mismatches.some((m) => m.kind === "request_mismatch" && m.jsonPath?.startsWith("$.body.system")),
      result.summary,
    );
  });

  await check("sanitization guard rejects credentials, auth headers, and private paths", () => {
    const samples: Array<[string, string]> = [
      ["Anthropic key", '{"text":"sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456"}'],
      ["OpenAI key", '{"text":"sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"}'],
      ["GitHub token", '{"text":"ghp_1234567890abcdefghijklmnopqrstuvwxyz"}'],
      ["auth header", '{"headers":{"x-api-key":"secret"}}'],
      ["Bearer token", '{"text":"Bearer abcdefghijklmnop1234"}'],
      ["macOS path", '{"text":"/Users/alice/private/repo"}'],
      ["Linux path", '{"text":"/home/alice/private/repo"}'],
      ["Windows path", '{"text":"C:\\\\Users\\\\alice\\\\private\\\\repo"}'],
    ];
    for (const [label, sample] of samples) {
      const violations = findCassetteViolations(sample, { includeLocalEnvironment: false });
      assert.ok(violations.length > 0, `expected sanitization guard to catch ${label}`);
    }
    const extraViolations = findCassetteViolations('{"text":"private-session-sentinel"}', {
      includeLocalEnvironment: false,
      extraForbidden: ["private-session-sentinel"],
    });
    assert.ok(extraViolations.length > 0, "expected extraForbidden sentinel to be caught");
  });

  return checks;
}

async function main(): Promise<void> {
  const scenarioIdx = process.argv.indexOf("--scenario");
  if (scenarioIdx !== -1) {
    const name = process.argv[scenarioIdx + 1] as ScenarioName;
    if (!SCENARIOS.includes(name)) throw new Error(`unknown scenario: ${String(name)}`);
    const cassetteIdx = process.argv.indexOf("--cassette");
    const cassettePath = cassetteIdx !== -1 ? process.argv[cassetteIdx + 1] : undefined;
    const mutateAgentMd = process.argv.includes("--mutate-agent-md");
    const result = await runScenarioChild(name, { cassettePath, mutateAgentMd });
    process.stdout.write(`${RESULT_START}${JSON.stringify(result)}${RESULT_END}\n`, () => process.exit(0));
    return;
  }

  const update = process.argv.includes("--update");
  await mkdir(REPLAY_DIR, { recursive: true });

  if (update) {
    for (const name of SCENARIOS) {
      const spec = SCENARIO_SPECS[name];
      const output = await runChild(name);
      assert.equal(
        output.exchanges.length,
        spec.steps.length,
        `${name}: expected ${spec.steps.length} requests while recording, got ${output.exchanges.length}`,
      );
      const recordedSteps: ReplayStep[] = spec.steps.map((step, index) => ({
        ...step,
        request: output.exchanges[index]!.request,
      }));
      const cassette = packCassette(
        { name, description: spec.description, normalizedFields: [...NORMALIZED_FIELDS] },
        recordedSteps,
      );
      const json = `${JSON.stringify(cassette, null, 2)}\n`;
      assertCassetteClean(json, { label: name });
      const file = cassetteFileFor(name);
      await writeFile(file, json, "utf8");
      console.log(`[updated] ${path.relative(process.cwd(), file)} (${recordedSteps.length} requests)`);
    }
    return;
  }

  const platformTools = new Set<string>();
  let firstCassette: ReplayCassette | undefined;
  let firstActual: ActualReplayExchange[] | undefined;

  console.log("\n[replay scenario verification]");
  for (const name of SCENARIOS) {
    const file = cassetteFileFor(name);
    const rawText = await readFile(file, "utf8").catch(() => "");
    if (!rawText) {
      throw new Error(`Missing replay cassette at ${file}; run with --update from known-good code`);
    }
    assertCassetteClean(rawText, { label: name });
    const cassette = JSON.parse(rawText) as ReplayCassette;
    assert.equal(cassette.version, 1, `${name}: unexpected cassette version`);
    assert.deepEqual(cassette.normalizedFields, [...NORMALIZED_FIELDS], `${name}: explicit normalizedFields`);

    const output = await runChild(name, { cassettePath: file });
    for (const tool of output.platformTools) platformTools.add(tool);

    const verification = verifyReplayExchanges(cassette.steps, output.exchanges, cassette.content);
    if (!verification.ok) {
      console.error(
        `[fail] replay mismatch in scenario "${name}":\n${formatReplayMismatches(verification.mismatches)}`,
      );
      assert.fail(`Replay scenario "${name}" diverged:\n${verification.summary}`);
    }

    // Extra structural checks on specific scenarios.
    if (name === "multi-turn-tools") {
      firstCassette = cassette;
      firstActual = output.exchanges;
      assert.equal(
        output.exchanges[2]!.request.body.max_tokens,
        64_000,
        "max_tokens stop reason escalated max_tokens to 64000",
      );
    } else if (name === "sub-agent") {
      const subTools = (output.exchanges[1]!.request.body.tools as Array<{ name: string }>).map((t) => t.name);
      assert.ok(!subTools.includes("Agent"), "Explore sub-agent does not receive Agent tool");
      assert.ok(!subTools.includes("Write"), "Explore sub-agent does not receive Write tool");
      assert.ok(!subTools.includes("Edit"), "Explore sub-agent does not receive Edit tool");
    } else if (name === "compaction") {
      assert.equal(output.exchanges[1]!.request.body.stream, undefined, "manual compaction is non-streaming");
      assert.equal(output.exchanges[3]!.request.body.stream, undefined, "reactive compaction is non-streaming");
      const body = (index: number) => output.exchanges[index]!.request.body;
      assert.match(JSON.stringify(body(3).messages), /Manual summary of turn 1/);
      assert.doesNotMatch(JSON.stringify(body(4).messages), /Manual summary of turn 1/);
      assert.match(JSON.stringify(body(5).system), /previous summary was cut off/);
      const retry = JSON.stringify(body(6).messages);
      assert.match(retry, /Continue after compaction\./);
      assert.match(retry, /Reactive summary/);
      assert.doesNotMatch(retry, /cut off|Context exceeded limit/);
    } else if (name === "retry-and-abort") {
      assert.deepEqual(
        output.exchanges[0]!.request.body,
        output.exchanges[1]!.request.body,
        "retry attempt 2 sends identical body to attempt 1",
      );
      assert.deepEqual(
        output.exchanges[1]!.request.body,
        output.exchanges[2]!.request.body,
        "retry attempt 3 sends identical body to attempt 2",
      );
      assert.equal(output.exchanges[3]!.abortedByClient, true, "turn 2 recorded client abort");
    }

    console.log(`  ✓ ${name} (${cassette.steps.length} requests matched byte-for-byte)`);
  }

  for (const tool of PLATFORM_ONLY_TOOLS) {
    assert.ok(platformTools.has(tool), `${tool} should be offered on ${process.platform}`);
  }

  assert.ok(firstCassette && firstActual);
  const mutationChecks = await runMutationAndGuardChecks(firstCassette, firstActual);
  console.log(
    `\n[pass] model replay verified (${SCENARIOS.length} scenarios, ${mutationChecks} mutation/guard checks)`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
