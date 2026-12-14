/**
 * `eagent trace`: the text and JSON output over sessions the fixture model
 * recorded, against what `runtime.readTrace()` returns for the same query.
 *
 * Covers the timeline (estimates, provider usage, missing bodies, redaction,
 * sub-agents under their parent), request details with content, filters,
 * pagination, session and request ids given by their start, sessions without
 * records, removed and damaged record files, unknown sessions, usage errors,
 * the help, a real `eagent trace` process, and that reading changes no file
 * and sends no request.
 *
 * Run: node --import tsx src/scripts/test-trace-command.ts
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-trace-command-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
const emptyCwd = path.join(root, "empty");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(cwd, { recursive: true }),
  mkdir(emptyCwd, { recursive: true }),
]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.chdir(cwd);
await writeFile(path.join(cwd, "notes.txt"), "plain notes\n");

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
const CLI_PATH = path.join(PROJECT_ROOT, "src", "entrypoint", "cli.ts");
const TSX_IMPORT = import.meta.resolve("tsx");

const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const storage = await import("../session/storage.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { flushRequestTraces } = await import("../trace/traceStore.js");
const { runTraceCommand } = await import("../entrypoint/traceCommand.js");
type TracePage = import("../sdk/experimental.js").TracePage;
type TraceEntry = import("../sdk/experimental.js").TraceEntry;
type TraceQuery = import("../sdk/experimental.js").TraceQuery;

await writeFile(
  path.join(home, ".easy-agent", "settings.json"),
  `${JSON.stringify(
    {
      model: FIXTURE_MODEL,
      harnesses: { full: { trace: { level: "full" } }, quiet: { trace: { level: "off" } } },
      models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) },
    },
    null,
    2,
  )}\n`,
);
resetSettingsCache();

async function withRuntime<T>(
  options: Partial<import("../sdk/index.js").AgentRuntimeOptions>,
  fn: (runtime: import("../sdk/index.js").AgentRuntime) => Promise<T>,
): Promise<T> {
  const runtime = await sdk.createAgentRuntime({
    cwd,
    trust: "session",
    services: false,
    logger: { warn() {}, error() {} },
    ...options,
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

/** Run `eagent trace <args>` in this process; stdout and stderr are captured. */
async function trace(args: string[], dir = cwd): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runTraceCommand(args, dir);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

async function traceJson<T = TracePage>(args: string[], dir = cwd): Promise<T> {
  const result = await trace([...args, "--json"], dir);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout) as T;
}

/** Path, size, and modification time of every file under the test root. */
async function snapshot(dir = root): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const info = await stat(full);
        files.push(`${path.relative(dir, full)} ${info.size} ${info.mtimeMs}`);
      }
    }
  };
  await walk(dir);
  return files.sort();
}

/** Every entry, read page by page through the runtime. */
async function readAll(sessionId: string, query: TraceQuery = {}): Promise<TraceEntry[]> {
  return withRuntime({}, async (runtime) => {
    const entries: TraceEntry[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await runtime.readTrace(sessionId, { ...query, ...(cursor ? { cursor } : {}) });
      entries.push(...page.entries);
      cursor = page.cursor;
      if (!page.hasMore) return entries;
    }
  });
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const readStep = { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } } as const;
const writeStep = {
  kind: "tool",
  name: "Write",
  input: { file_path: path.join(cwd, "out.txt"), content: "x" },
} as const;

/** A key in the user's text: redacted before the record is written. */
const SECRET = "sk-ant-TRACECOMMANDabcdefghijklmnop";

let mainId = "";
let fullId = "";
let quietId = "";
let subAgentId = "";

try {
  // Sessions recorded through the SDK; everything after reads them.
  await withRuntime({}, async (runtime) => {
    const session = await runtime.createSession({ handlers: { permission: () => ({ decision: "deny" }) } });
    mainId = session.id;
    fixture.script([readStep, writeStep, { kind: "text", text: "Done." }]);
    await session.send("Read, then write");
    fixture.script([
      {
        kind: "tool",
        name: "Agent",
        input: { description: "probe", prompt: "Read notes", subagent_type: "general-purpose" },
      },
      readStep,
      { kind: "text", text: "sub-agent read it" },
      { kind: "text", text: "All done." },
    ]);
    await session.send("Delegate this");
  });
  await withRuntime({ harness: { name: "full" } }, async (runtime) => {
    const session = await runtime.createSession();
    fullId = session.id;
    fixture.script([{ kind: "text", text: "Recorded in full." }]);
    await session.send(`My key is ${SECRET}, keep it`);
  });
  await withRuntime({ harness: { name: "quiet" } }, async (runtime) => {
    const session = await runtime.createSession();
    quietId = session.id;
    fixture.script([{ kind: "text", text: "Nothing recorded." }]);
    await session.send("Hello");
  });
  await flushRequestTraces();
  const sent = fixture.requests.length;
  const before = await snapshot();

  console.log("\n[1] the timeline");

  await check("JSON is the page runtime.readTrace() returns for the same query", async () => {
    const page = await traceJson([mainId, "--limit", "500"]);
    const sdkPage = await withRuntime({}, (runtime) => runtime.readTrace(mainId, { limit: 500 }));
    assert.deepEqual(page, JSON.parse(JSON.stringify(sdkPage)));
    assert.equal(page.sessionId, mainId);
    assert.equal(page.source, "file");
    const sub = page.entries.find((entry) => entry.kind === "request" && entry.request.purpose === "subagent");
    assert.ok(sub && sub.kind === "request" && sub.request.agent);
    subAgentId = sub.request.agent.id;
  });

  await check("without a session, the latest session of the workspace is read", async () => {
    const page = await traceJson([]);
    assert.equal(page.sessionId, quietId);
  });

  await check("text: requests, decisions, estimates, provider usage, and the missing body", async () => {
    const result = await trace([mainId, "--all"]);
    assert.equal(result.code, 0, result.stderr);
    const text = result.stdout;
    assert.match(text, new RegExp(`^Session ${mainId}\\n`));
    assert.match(text, /request main {2}fixture-model {2}in \d+ \/ out \d+ tok/);
    assert.match(text, /prompt ~[\d,]+ tok \(estimate\); no body \(recorded at summary\)/);
    assert.match(text, /decision permission {2}Read: allow/);
    assert.match(text, /decision permission {2}Write: deny \(checked ask/);
    assert.match(
      text,
      /decision subagent <general-purpose \S+> {2}general-purpose \(built-in\) foreground, Agent default/,
    );
    assert.match(
      text,
      /\(estimate\) are the runtime's estimates; in\/out usage and \(provider count\) are the provider's/,
    );
    assert.doesNotMatch(text, /More records/);
  });

  await check("text: a sub-agent's records name it and sit under the request that started it", async () => {
    const text = (await trace([mainId, "--all"])).stdout;
    const lines = text.split("\n");
    const start = lines.findIndex((line) => /request main/.test(line) && lines.indexOf(line) > 0);
    assert.ok(start >= 0);
    const sub = lines.find((line) => /request subagent <general-purpose general-purpose:\d+>/.test(line));
    assert.ok(sub, text);
    assert.match(sub, /^\d\d:\d\d:\d\d\.\d{3} {4}[0-9a-f]{8} {2}request subagent/, "indented under its parent");
    assert.ok(lines.some((line) => /decision permission <general-purpose \S+> {2}Read: allow/.test(line)));
  });

  await check("filters: kind, decision kind, purpose, and sub-agent", async () => {
    const decisions = await traceJson([mainId, "--kind", "decision", "--decision", "permission", "--all"]);
    assert.ok(decisions.entries.length >= 3);
    assert.ok(decisions.entries.every((entry) => entry.kind === "decision" && entry.decision.kind === "permission"));
    const sub = await traceJson([mainId, "--purpose=subagent", "--kind", "request", "--all"]);
    assert.ok(sub.entries.length >= 2);
    assert.ok(sub.entries.every((entry) => entry.kind === "request" && entry.request.purpose === "subagent"));
    const agent = await traceJson([mainId, "--agent", subAgentId, "--all"]);
    assert.deepEqual(
      agent.entries,
      JSON.parse(JSON.stringify(await readAll(mainId, { agentId: subAgentId }))),
      "the sub-agent's records, as the SDK reads them",
    );
  });

  await check("pagination: --limit, the cursor to read on, and --all", async () => {
    const all = await readAll(mainId);
    const first = await traceJson([mainId, "--limit", "2"]);
    assert.equal(first.entries.length, 2);
    assert.equal(first.hasMore, true);
    const second = await traceJson([mainId, "--limit", "2", "--cursor", first.cursor]);
    assert.deepEqual(
      [...first.entries, ...second.entries].map((entry) => entry.cursor),
      all.slice(0, 4).map((entry) => entry.cursor),
    );
    const text = await trace([mainId, "--limit", "2"]);
    assert.match(
      text.stdout,
      new RegExp(`More records: add --cursor ${first.cursor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, or --all\\.`),
    );
    const merged = await traceJson([mainId, "--all", "--limit", "1"]);
    assert.equal(merged.entries.length, all.length);
    assert.equal(merged.hasMore, false);
  });

  console.log("\n[2] details");

  await check("a request by the start of its id: its fields, what it led to, and the decisions in full", async () => {
    const all = await readAll(mainId, { kinds: ["request"] });
    const first = all[0]!;
    assert.ok(first.kind === "request");
    const id = first.request.requestId;
    const result = await trace([mainId.slice(0, 8), "--request", id.slice(0, 8)]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^Request ${id}\\n {2}purpose {5}main`));
    assert.match(result.stdout, /sizes \(token figures are estimates\)/);
    assert.match(result.stdout, /usage {7}in \d+ \/ out \d+ tok \(provider\)/);
    assert.match(result.stdout, /body {8}no body \(recorded at summary\)/);
    assert.match(result.stdout, /Led to:/);
    assert.match(result.stdout, /Decision [0-9a-f-]{36}\n {2}kind {8}permission/);
    assert.match(result.stdout, /input {7}\d+ B [0-9a-f]{16} fields file_path \(text not recorded\)/);
    const json = await traceJson([mainId, "--request", id]);
    assert.deepEqual(
      json.entries,
      JSON.parse(JSON.stringify(await readAll(mainId, { requestId: id }))),
      "the request and what names it",
    );
  });

  await check("--content shows the redacted body of a full record, never the secret", async () => {
    const [request] = await readAll(fullId, { kinds: ["request"] });
    assert.ok(request?.kind === "request");
    assert.equal(request.contentStatus, "recorded");
    const result = await trace([fullId, "--request", request.request.requestId, "--content"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /body {8}body recorded/);
    assert.match(result.stdout, /body hash {3}[0-9a-f]{16} \(of the body sent, before redaction\)/);
    assert.match(result.stdout, /body \(redacted\)\n {4}\{/);
    assert.match(result.stdout, /Recorded in full\./);
    assert.match(result.stdout, /redaction {3}content 1 redacted before writing/);
    assert.match(result.stdout, /\[redacted:anthropic_key\]/);
    assert.ok(!result.stdout.includes(SECRET));
    assert.match((await trace([fullId])).stdout, /body recorded; content 1 redacted before writing/);
    const json = await traceJson([fullId, "--request", request.request.requestId, "--content"]);
    const entry = json.entries[0];
    assert.ok(entry?.kind === "request" && entry.content?.body);
    assert.ok(!JSON.stringify(json).includes(SECRET));
  });

  await check("sessions lists the workspace's sessions, latest first", async () => {
    const sessions = await traceJson<Array<{ sessionId: string }>>(["sessions"]);
    assert.deepEqual(sessions.map((session) => session.sessionId).sort(), [mainId, fullId, quietId].sort());
    assert.equal(sessions[0]!.sessionId, quietId);
    const text = await trace(["sessions"]);
    assert.match(text.stdout, new RegExp(`^${quietId}  \\S+ +\\d+ messages  Hello`, "m"));
  });

  console.log("\n[3] what is not there");

  await check("a session recorded at off: no records, and why", async () => {
    const page = await traceJson([quietId]);
    assert.equal(page.missing, true);
    assert.deepEqual(page.entries, []);
    const text = await trace([quietId]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /No records\./);
    assert.match(
      text.stdout,
      /No record file: nothing was recorded \(trace\.level off\), or the file was removed by cleanup/,
    );
  });

  await check("an unknown session fails with not_found; an empty workspace too", async () => {
    const unknown = "00000000-0000-4000-8000-000000000000";
    const json = await trace([unknown, "--json"]);
    assert.equal(json.code, 1);
    assert.deepEqual(JSON.parse(json.stdout), {
      error: { code: "not_found", message: `No saved session ${unknown} in this workspace.` },
    });
    const text = await trace(["zzzz"]);
    assert.equal(text.code, 1);
    assert.match(text.stderr, /^\[easy-agent\] trace: No saved session zzzz in this workspace\. \(not_found\)\n$/);
    const empty = await trace([], emptyCwd);
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /This workspace has no saved sessions\. \(not_found\)/);
    const request = await trace([mainId, "--request", "ffffffff"]);
    assert.equal(request.code, 1);
    assert.match(request.stderr, /has no request ffffffff\. \(not_found\)/);
  });

  await check("usage errors exit 2 with the usage; invalid values fail with invalid_argument", async () => {
    for (const args of [
      ["--bogus"],
      ["a", "b"],
      ["--limit"],
      ["--limit", "x"],
      ["--content"],
      ["--all", "--cursor", "c"],
    ]) {
      const result = await trace(args);
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, /\(usage\)\nUsage:\n {2}eagent trace/);
    }
    const kind = await trace([mainId, "--kind", "prompt", "--json"]);
    assert.equal(kind.code, 1);
    assert.equal((JSON.parse(kind.stdout) as { error: { code: string } }).error.code, "invalid_argument");
    const limit = await trace([mainId, "--limit", "0"]);
    assert.equal(limit.code, 1);
    assert.match(limit.stderr, /\(invalid_argument\)/);
    const help = await trace(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^Usage:\n {2}eagent trace \[session\]/);
    assert.match(help.stdout, /Exit status: 0 read, 1 the records cannot be read/);
  });

  await check("reading changed no file and sent no request", async () => {
    assert.deepEqual(await snapshot(), before);
    assert.equal(fixture.requests.length, sent);
  });

  await check("a damaged record file: the lines that read, and how many did not", async () => {
    const file = await storage.getTracePath(cwd, mainId);
    const entries = await readAll(mainId);
    await appendFile(file, "{not json\n");
    const page = await traceJson([mainId, "--all"]);
    assert.equal(page.entries.length, entries.length);
    assert.equal(page.skippedLines, 1);
    assert.match((await trace([mainId, "--all"])).stdout, /1 damaged lines skipped\./);
    await appendFile(file, '{"type":"decision","partial');
    const tail = await traceJson([mainId, "--all"]);
    assert.equal(tail.incompleteTail, true);
    assert.match(
      (await trace([mainId, "--all"])).stdout,
      /The file ends in a record still being written or cut short\./,
    );
  });

  await check("a record file removed by cleanup: the session reads as having no records", async () => {
    await rm(await storage.getTracePath(cwd, fullId));
    const page = await traceJson([fullId]);
    assert.equal(page.missing, true);
    assert.match((await trace([fullId])).stdout, /removed by cleanup \(cleanupPeriodDays\)/);
  });

  console.log("\n[4] the installed command line");

  await check("eagent trace runs before anything loads: --help, JSON, and an error code", () => {
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const run = (args: string[]) =>
      spawnSync(process.execPath, ["--import", TSX_IMPORT, CLI_PATH, "trace", ...args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
    const help = run(["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage:\n {2}eagent trace/);
    const json = run([mainId, "--kind", "request", "--limit", "1", "--json"]);
    assert.equal(json.status, 0, json.stderr);
    const page = JSON.parse(json.stdout) as TracePage;
    assert.equal(page.entries[0]?.kind, "request");
    assert.equal(json.stderr, "");
    const missing = run(["00000000-0000-4000-8000-000000000000"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /\(not_found\)/);
    assert.equal(fixture.requests.length, sent);
    return Promise.resolve();
  });

  console.log(`\neagent trace: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
