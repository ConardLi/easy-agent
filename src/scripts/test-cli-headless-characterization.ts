import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Ajv } from "ajv";
import { fixtureProfile } from "./fixtures/anthropicFixture.js";

const validateOutput = new Ajv({ strictRequired: false, allowUnionTypes: true }).compile(
  JSON.parse(await readFile(new URL("../../docs/headless-output.schema.json", import.meta.url), "utf8")),
);

function assertOutput(payload: Record<string, unknown>): void {
  assert.ok(validateOutput(payload), JSON.stringify(validateOutput.errors));
  assert.equal(validateOutput({ ...payload, schema_version: 99 }), false, "unsupported schema rejected");
  if (payload.type === "result") {
    assert.equal(validateOutput({ ...payload, total_cost_usd: "unknown" }), false, "invalid cost rejected");
  }
}

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
const CLI_PATH = path.join(PROJECT_ROOT, "src", "entrypoint", "cli.ts");
const GOLDEN_PATH = path.join(import.meta.dirname, "__golden__", "cli-headless-characterization.golden.txt");
const TSX_IMPORT = import.meta.resolve("tsx");
const FIXTURE_MODEL = "fixture-model";
const FIXTURE_REPLY = "fixture reply";
const LIMITED_MODEL = "fixture-limited";
const TRUNCATED_WRITE = "must-not-be-written.txt";

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

function event(type: string, value: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
}

function anthropicStream(truncated = false): string {
  return [
    event("message_start", {
      type: "message_start",
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: FIXTURE_MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 0 },
      },
    }),
    event("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    event("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: truncated ? "Partial answer" : FIXTURE_REPLY },
    }),
    event("content_block_stop", { type: "content_block_stop", index: 0 }),
    // Even parseable arguments must not trigger a tool when the turn was cut short.
    ...(truncated
      ? [
          event("content_block_start", {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_truncated", name: "Write", input: {} },
          }),
          event("content_block_delta", {
            type: "content_block_delta",
            index: 1,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify({ file_path: TRUNCATED_WRITE, content: "unexpected" }),
            },
          }),
          event("content_block_stop", { type: "content_block_stop", index: 1 }),
        ]
      : []),
    event("message_delta", {
      type: "message_delta",
      delta: { stop_reason: truncated ? "max_tokens" : "end_turn", stop_sequence: null },
      usage: { output_tokens: truncated ? 8192 : 3 },
    }),
    event("message_stop", { type: "message_stop" }),
  ].join("");
}

async function runCli(
  cwd: string,
  home: string,
  baseURL: string,
  args: string[],
  stdin = "",
  envExtra: Record<string, string> = {},
): Promise<CliResult> {
  return new Promise<CliResult>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI_PATH, ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        EASY_AGENT_DISABLE_HOOKS: "1",
        EASY_AGENT_ENABLE_STREAM_DEBUG: "0",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        ...envExtra,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

function normalizedStructuredLines(stdout: string): string {
  return stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if ("session_id" in parsed) parsed.session_id = "<SESSION>";
      if ("duration_ms" in parsed) parsed.duration_ms = "<DURATION>";
      if ("cwd" in parsed) parsed.cwd = "<CWD>";
      const harness = parsed.harness as { hash?: unknown } | undefined;
      if (harness && typeof harness.hash === "string" && /^[0-9a-f]{16}$/.test(harness.hash)) harness.hash = "<HASH>";
      if (parsed.type === "system" && parsed.subtype === "init" && Array.isArray(parsed.tools)) {
        parsed.tools = parsed.tools.filter((tool) => tool !== "PowerShell");
      }
      return JSON.stringify(parsed);
    })
    .join("\n");
}

function selectedHelpLines(stdout: string): string {
  const prefixes = [
    "Easy Agent v",
    "Usage:",
    "  eagent [options]",
    "  -p, --print",
    "  --output-format",
    "  --settings",
    "  --dangerously-skip-permissions",
  ];
  return stdout
    .split(/\r?\n/)
    .filter((line) => prefixes.some((prefix) => line.startsWith(prefix)))
    .map((line) => line.replace(/Easy Agent v\S+/, "Easy Agent v<VERSION>"))
    .join("\n");
}

function requestSummary(request: CapturedRequest): string {
  const messages = Array.isArray(request.body.messages) ? request.body.messages : [];
  return JSON.stringify({
    method: request.method,
    path: request.url,
    model: request.body.model,
    stream: request.body.stream,
    messages,
    hasApiKey: typeof request.headers["x-api-key"] === "string",
  });
}

async function buildRecording(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "easy-agent-cli-headless-"));
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  const requests: CapturedRequest[] = [];
  let truncationsRemaining = 0;
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(home, { recursive: true })]);

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      if (JSON.stringify(requests.at(-1)?.body.messages).includes("fixture delayed reply")) return;
      if (requests.at(-1)?.body.model === "fixture-failure") {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: "fixture authentication failure" },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const truncated = requests.at(-1)?.body.model === LIMITED_MODEL && truncationsRemaining > 0;
      if (truncated) truncationsRemaining--;
      response.end(anthropicStream(truncated));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  const baseURL = `http://127.0.0.1:${address.port}`;
  await mkdir(path.join(home, ".easy-agent"), { recursive: true });
  await writeFile(
    path.join(home, ".easy-agent", "settings.json"),
    JSON.stringify({
      model: FIXTURE_MODEL,
      toolSearch: "off",
      models: {
        [FIXTURE_MODEL]: fixtureProfile(baseURL),
        [LIMITED_MODEL]: { ...fixtureProfile(baseURL, LIMITED_MODEL), maxTokens: 8192 },
        "fixture-failure": fixtureProfile(baseURL, "fixture-failure"),
        "fixture-priced": {
          ...fixtureProfile(baseURL, "fixture-priced"),
          capabilities: {
            contextWindow: 200_000,
            tools: true,
            pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          },
        },
      },
    }),
  );
  const sections: string[] = [];

  try {
    const version = await runCli(cwd, home, baseURL, ["--version"]);
    assert.equal(version.code, 0);
    sections.push(`### version\n${version.stdout.trim().replace(/eagent \S+/, "eagent <VERSION>")}`);

    const help = await runCli(cwd, home, baseURL, ["--help"]);
    assert.equal(help.code, 0);
    sections.push(`### help\n${selectedHelpLines(help.stdout)}`);

    const invalidFormat = await runCli(cwd, home, baseURL, ["--print", "hello", "--output-format", "xml"]);
    assert.equal(invalidFormat.code, 1);
    sections.push(`### invalid-format\nstderr: ${invalidFormat.stderr.trim()}`);

    const missingInput = await runCli(cwd, home, baseURL, ["--print", "--output-format", "json"]);
    assert.equal(missingInput.code, 1);
    sections.push(`### missing-input\nstderr: ${missingInput.stderr.trim()}`);

    assert.match(help.stdout, /--timeout-ms/);
    const invalidDeadline = await runCli(cwd, home, baseURL, ["-p", "test", "--timeout-ms", "0"]);
    assert.equal(invalidDeadline.code, 1);
    assert.match(invalidDeadline.stderr, /--timeout-ms/);
    const timeout = await runCli(cwd, home, baseURL, [
      "-p",
      "fixture delayed reply",
      "--model",
      FIXTURE_MODEL,
      "--timeout-ms",
      "500",
      "--output-format",
      "json",
    ]);
    assert.equal(timeout.code, 1, timeout.stderr);
    const stopped = JSON.parse(timeout.stdout);
    assert.equal(stopped.is_error, true);
    assert.match(stopped.result, /Time limit of 500 ms/);
    assert.equal(stopped.timed_out, true);
    assert.match(help.stdout, /--deadline-ms/);
    const atStart = requests.length;
    for (const flags of [
      ["--deadline-ms", "1.5"],
      ["--deadline-ms", String(Date.now() + 3_000_000_000)],
      ["--deadline-ms", "1", "--timeout-ms", "500"],
    ]) {
      const invalid = await runCli(cwd, home, baseURL, ["-p", "test", ...flags]);
      assert.equal(invalid.code, 1);
      assert.match(invalid.stderr, /--deadline-ms/);
    }
    const past = await runCli(cwd, home, baseURL, [
      "-p",
      "Do not start.",
      "--model",
      FIXTURE_MODEL,
      "--deadline-ms",
      String(Date.now() - 1),
      "--output-format",
      "json",
    ]);
    const expired = JSON.parse(past.stdout);
    assert.equal(past.code, 1);
    assert.equal(expired.timed_out, true);
    assert.equal(expired.is_error, true);
    assert.equal(expired.num_turns, 0);
    assert.equal(requests.length, atStart);

    const beforeText = requests.length;
    const textResult = await runCli(
      cwd,
      home,
      baseURL,
      ["--print", "Summarize the context.", "--model", FIXTURE_MODEL],
      "alpha\nbeta\n",
    );
    assert.equal(textResult.code, 0, textResult.stderr);
    assert.equal(textResult.stdout, `${FIXTURE_REPLY}\n`);
    assert.equal(requests.length, beforeText + 1);
    sections.push(
      `### text\nstdout: ${JSON.stringify(textResult.stdout)}\nrequest: ${requestSummary(requests.at(-1)!)}`,
    );

    const beforeJson = requests.length;
    const jsonResult = await runCli(cwd, home, baseURL, [
      "--print",
      "Return JSON.",
      "--output-format",
      "json",
      "--model",
      FIXTURE_MODEL,
    ]);
    assert.equal(jsonResult.code, 0, jsonResult.stderr);
    assert.equal(requests.length, beforeJson + 1);
    const jsonPayload = JSON.parse(jsonResult.stdout) as Record<string, unknown>;
    assertOutput(jsonPayload);
    assert.equal(jsonPayload.schema_version, 1, "JSON result declares headless schema v1");
    assert.equal(jsonPayload.total_cost_usd, null, "unknown cost is null, never a fabricated zero");
    for (const field of ["type", "subtype", "is_error", "result", "session_id", "num_turns", "duration_ms", "usage"]) {
      assert.ok(field in jsonPayload, `JSON result preserves compatibility field ${field}`);
    }
    const shown = await runCli(cwd, home, baseURL, ["harness", "show", "--json"]);
    assert.equal(shown.code, 0, shown.stderr);
    const shownHarness = (JSON.parse(shown.stdout) as { harness: { name: string; hash: string } }).harness;
    assert.deepEqual(
      jsonPayload.harness,
      { name: "default", hash: shownHarness.hash },
      "the result names the Agent the run used, with the hash harness show reports",
    );
    sections.push(
      `### json\n${normalizedStructuredLines(jsonResult.stdout)}\nrequest: ${requestSummary(requests.at(-1)!)}`,
    );

    const beforeStream = requests.length;
    const streamResult = await runCli(cwd, home, baseURL, [
      "--print",
      "Return a stream.",
      "--output-format",
      "stream-json",
      "--model",
      FIXTURE_MODEL,
    ]);
    assert.equal(streamResult.code, 0, streamResult.stderr);
    assert.equal(requests.length, beforeStream + 1);
    const streamPayloads = streamResult.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    streamPayloads.forEach(assertOutput);
    assert.ok(streamPayloads.length >= 3, "stream-json emits init, events, and result");
    assert.ok(
      streamPayloads.every((payload) => payload.schema_version === 1),
      "every stream-json message declares schema v1",
    );
    assert.equal(streamPayloads.at(-1)?.total_cost_usd, null, "stream result reports unknown cost as null");
    sections.push(
      `### stream-json\n${normalizedStructuredLines(streamResult.stdout)}\nrequest: ${requestSummary(requests.at(-1)!)}`,
    );
    const priced = await runCli(cwd, home, baseURL, [
      "--print",
      "Return JSON.",
      "--output-format",
      "json",
      "--model",
      "fixture-priced",
    ]);
    assert.equal(priced.code, 0, priced.stderr);
    const pricedPayload = JSON.parse(priced.stdout) as {
      total_cost_usd: unknown;
      usage: Record<string, number>;
    };
    assertOutput(pricedPayload as unknown as Record<string, unknown>);
    const usage = pricedPayload.usage;
    const expectedCost =
      ((usage.input_tokens ?? 0) * 3 +
        (usage.output_tokens ?? 0) * 15 +
        (usage.cache_read_input_tokens ?? 0) * 0.3 +
        (usage.cache_creation_input_tokens ?? 0) * 3.75) /
      1_000_000;
    assert.ok(expectedCost > 0);
    assert.equal(
      pricedPayload.total_cost_usd,
      Math.round(expectedCost * 1e8) / 1e8,
      "a profile that declares prices reports the run's cost",
    );
    for (const format of ["json", "stream-json"]) {
      const failed = await runCli(cwd, home, baseURL, [
        "--print",
        "Fail deterministically",
        "--model",
        "fixture-failure",
        "--output-format",
        format,
      ]);
      assert.equal(failed.code, 1, failed.stderr);
      const payloads = failed.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      payloads.forEach(assertOutput);
      const result = payloads.at(-1)!;
      assert.equal(result.type, "result");
      assert.equal(result.subtype, "error_during_execution");
      assert.equal(result.is_error, true);
      assert.equal(result.total_cost_usd, null);
      assert.ok(typeof result.result === "string" && result.result.length > 0, "failure carries actionable text");
    }
    for (const exhausted of [true, false]) {
      const before = requests.length;
      truncationsRemaining = exhausted ? 4 : 1;
      const run = await runCli(cwd, home, baseURL, [
        "-p",
        "Finish the answer.",
        "--model",
        LIMITED_MODEL,
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
      ]);
      const attempts = requests.slice(before);
      assert.deepEqual(
        attempts.map(({ body }) => body.max_tokens),
        Array(exhausted ? 4 : 2).fill(8192),
        "a fixed profile cannot benefit from retrying the same turn with a higher cap",
      );
      const payloads = run.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      payloads.forEach(assertOutput);
      const history = [...attempts.map(({ body }) => body.messages), ...payloads.map(({ message }) => message)];
      assert.doesNotMatch(JSON.stringify(history), /toolu_truncated|"type":"tool_use"/);
      assert.match(JSON.stringify(attempts[1]!.body.messages), /Partial answer/, "continue from the visible text");
      await assert.rejects(readFile(path.join(cwd, TRUNCATED_WRITE)), { code: "ENOENT" });
      const result = payloads.at(-1)!;
      assert.equal(result.type, "result");
      assert.equal(run.code, exhausted ? 1 : 0, run.stderr);
      assert.equal(result.is_error, exhausted);
      if (exhausted) {
        assert.equal(result.subtype, "error_during_execution");
        assert.match(String(result.result), /output token limit/i);
      } else {
        assert.equal(result.subtype, "success");
        assert.equal(result.result, FIXTURE_REPLY);
      }
    }
    for (const format of ["json", "stream-json"]) {
      const before = requests.length;
      const invalid = await runCli(cwd, home, baseURL, ["-p", "hello", "--output-format", format], "", {
        EASY_AGENT_REASONING: "must-not-print-this-value",
      });
      assert.equal(invalid.code, 1);
      assert.ok(invalid.stdout.trim(), invalid.stderr);
      const payload = JSON.parse(invalid.stdout);
      assertOutput(payload);
      assert.equal(payload.error.code, "configuration");
      assert.equal(payload.error.field, "EASY_AGENT_REASONING");
      assert.equal(requests.length, before, "invalid startup configuration sends nothing");
      assert.ok(
        !JSON.stringify(payload).includes("must-not-print-this-value"),
        "configuration errors redact rejected values",
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(root, { recursive: true, force: true });
  }

  return `${sections.join("\n\n")}\n`;
}

async function main(): Promise<void> {
  const recording = await buildRecording();
  const update = process.argv.includes("--update");
  await mkdir(path.dirname(GOLDEN_PATH), { recursive: true });

  if (update) {
    await writeFile(GOLDEN_PATH, recording, "utf8");
    process.stdout.write(`[updated] golden written to ${GOLDEN_PATH}\n`);
    return;
  }

  const golden = (await readFile(GOLDEN_PATH, "utf8")).replace(/\r\n?/g, "\n");
  assert.equal(recording, golden, "CLI/headless characterization mismatch; use --update only for intentional changes");
  process.stdout.write(
    `[pass] CLI/headless characterization matches golden (${recording.split("\n").length} lines).\n`,
  );
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
