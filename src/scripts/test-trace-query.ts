/**
 * Reading request and decision records: `AgentSession.getTrace()`,
 * `subscribeTrace()`, `AgentRuntime.readTrace()`, and RPC `session/trace`
 * with `session/traceEvent` notifications, against the fixture model.
 *
 * Covers the order and links of entries, filters, pagination (also while
 * records are appended), `full` content read back, sessions without a
 * record file, saved sessions, damaged and missing files, files of another
 * session or workspace, symbolic links, cancellation, large records, older
 * files, and a real `eagent --rpc` process.
 *
 * Run: node --import tsx src/scripts/test-trace-query.ts
 */

import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { Ajv2020 } from "ajv/dist/2020.js";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-trace-query-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
const otherCwd = path.join(root, "other");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(cwd, { recursive: true }),
  mkdir(otherCwd, { recursive: true }),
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
const { runInScopeOf } = await import("../sdk/session.js");
const storage = await import("../session/storage.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { appendTraceLine, flushRequestTraces } = await import("../trace/traceStore.js");
const { recordDecision } = await import("../trace/decisions.js");
const { JOURNAL_LIMIT } = await import("../trace/journal.js");
const protocol = await import("../rpc/protocol.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentRuntimeOptions = import("../sdk/index.js").AgentRuntimeOptions;
type TraceEntry = import("../sdk/experimental.js").TraceEntry;
type TraceEvent = import("../sdk/experimental.js").TraceEvent;
type TracePage = import("../sdk/experimental.js").TracePage;
type TraceQuery = import("../sdk/experimental.js").TraceQuery;

const userSettings = path.join(home, ".easy-agent", "settings.json");
await writeFile(
  userSettings,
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
  options: Partial<AgentRuntimeOptions>,
  fn: (runtime: AgentRuntime) => Promise<T>,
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

type Line = Record<string, unknown> & { type: string };

/** The file's records; lines a check damaged on purpose are left out. */
async function fileLines(sessionId: string, dir = cwd): Promise<Line[]> {
  await flushRequestTraces();
  const text = await readFile(await storage.getTracePath(dir, sessionId), "utf8");
  return text
    .trim()
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Line];
      } catch {
        return [];
      }
    });
}

/** Every entry, page by page. */
async function readAll(
  read: (query: TraceQuery) => Promise<TracePage>,
  query: TraceQuery = {},
): Promise<{ entries: TraceEntry[]; pages: TracePage[] }> {
  const entries: TraceEntry[] = [];
  const pages: TracePage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10_000; i++) {
    const page = await read({ ...query, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    entries.push(...page.entries);
    cursor = page.cursor;
    if (!page.hasMore) break;
  }
  return { entries, pages };
}

const idOf = (entry: TraceEntry): string =>
  entry.kind === "request"
    ? `request:${entry.request.requestId}`
    : entry.kind === "decision"
      ? `decision:${entry.decision.decisionId}`
      : `token_count:${entry.requestId}`;

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(sdk.isAgentSdkError(error), String(error));
    assert.equal(error.code, code, error.message);
    return true;
  });
}

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const readStep = { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } } as const;
const writeStep = {
  kind: "tool",
  name: "Write",
  input: { file_path: path.join(cwd, "denied.txt"), content: "x" },
} as const;

/** A saved session with two turns: Read allowed, Write denied by the handler. */
let savedId = "";
let savedEntries: TraceEntry[] = [];
/** A saved session recorded at `full`. */
let savedFullId = "";

const rpcClients: ChildProcessWithoutNullStreams[] = [];

try {
  console.log("\n[1] an open session");

  await check("getTrace returns the file's requests and decisions in order, linked, without segments", async () => {
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({
        handlers: { permission: () => ({ decision: "deny" }) },
      });
      savedId = session.id;
      fixture.script([readStep, writeStep, { kind: "text", text: "Done." }]);
      await session.send("Read, then write");
      const page = await session.getTrace();
      assert.equal(page.source, "file");
      assert.equal(page.sessionId, session.id);
      assert.equal(page.level, "summary");
      assert.equal(page.hasMore, false);
      assert.equal(page.skippedLines, 0);
      assert.equal(page.incompleteTail, false);
      const lines = (await fileLines(session.id)).filter((line) =>
        ["request", "decision", "token_count"].includes(line.type),
      );
      assert.deepEqual(
        page.entries.map((entry) => entry.kind),
        lines.map((line) => line.type),
        "one entry per record line, in file order",
      );
      const requests = page.entries.filter((entry) => entry.kind === "request");
      assert.equal(requests.length, 3);
      for (const entry of requests) {
        assert.equal(entry.contentStatus, "none");
        assert.equal("segments" in entry.request.messages, false);
        assert.equal("segments" in entry.request.system, false);
        assert.equal(entry.request.sessionId, session.id);
      }
      const decisions = page.entries.filter((entry) => entry.kind === "decision");
      assert.deepEqual(
        decisions.map((entry) => [entry.decision.kind, entry.decision.outcome]),
        [
          ["permission", "allow"],
          ["permission", "deny"],
        ],
      );
      // Each decision follows the request that made its tool call.
      for (const decision of decisions) {
        const parent = page.entries.findIndex(
          (entry) => entry.kind === "request" && entry.request.requestId === decision.decision.parentRequestId,
        );
        assert.ok(parent >= 0 && parent < page.entries.indexOf(decision));
      }
      const offsets = page.entries.map((entry) => Number(entry.cursor.slice(2)));
      assert.deepEqual(
        offsets,
        [...offsets].sort((a, b) => a - b),
      );
      assert.equal(page.cursor, page.entries.at(-1)!.cursor);
      savedEntries = page.entries;
      await session.close();
    });
  });

  await check("filters: kinds, decision kinds, purposes, requestId, turnId", async () => {
    await withRuntime({}, async (runtime) => {
      const read = (query: TraceQuery) => runtime.readTrace(savedId, query);
      const onlyDecisions = await read({ kinds: ["decision"] });
      assert.ok(onlyDecisions.entries.every((entry) => entry.kind === "decision"));
      assert.equal(onlyDecisions.entries.length, 2);
      const first = savedEntries.find((entry) => entry.kind === "request")!;
      assert.equal(first.kind, "request");
      const linked = await read({ requestId: first.request.requestId });
      assert.deepEqual(
        linked.entries.map(idOf),
        savedEntries
          .filter(
            (entry) =>
              (entry.kind === "request" && entry.request.requestId === first.request.requestId) ||
              (entry.kind === "decision" && entry.decision.parentRequestId === first.request.requestId) ||
              (entry.kind === "token_count" && entry.requestId === first.request.requestId),
          )
          .map(idOf),
      );
      assert.ok(linked.entries.some((entry) => entry.kind === "decision"));
      const turn = await read({ turnId: first.request.turnId! });
      assert.equal(turn.entries.length, savedEntries.filter((entry) => entry.kind !== "token_count").length);
      assert.equal((await read({ turnId: "no-such-turn" })).entries.length, 0);
      assert.equal((await read({ purposes: ["classifier"], kinds: ["request"] })).entries.length, 0);
      const permissionsOnly = await read({ decisionKinds: ["hook"] });
      assert.ok(permissionsOnly.entries.every((entry) => entry.kind !== "decision"));
      assert.equal(permissionsOnly.entries.length, savedEntries.length - 2, "decision kinds leave requests alone");
    });
  });

  await check(
    "pages of one entry add up to the whole, without repeats; the last cursor picks up later records",
    async () => {
      await withRuntime({}, async (runtime) => {
        const { entries, pages } = await readAll((query) => runtime.readTrace(savedId, query), { limit: 1 });
        assert.deepEqual(entries.map(idOf), savedEntries.map(idOf));
        assert.equal(pages.length, savedEntries.length);
        assert.ok(pages.slice(0, -1).every((page) => page.hasMore && page.entries.length === 1));
        const last = pages.at(-1)!;
        assert.equal(last.hasMore, false);
        assert.equal((await runtime.readTrace(savedId, { cursor: last.cursor })).entries.length, 0);
        const small = await readAll((query) => runtime.readTrace(savedId, query), { maxBytes: 1024 });
        assert.deepEqual(small.entries.map(idOf), savedEntries.map(idOf));
        for (const page of small.pages) {
          assert.ok(page.entries.length >= 1);
          const bytes = Buffer.byteLength(JSON.stringify(page.entries));
          assert.ok(page.entries.length === 1 || bytes <= 1024, `page of ${bytes} bytes`);
        }
        // Resume, run another turn, and read on from the old cursor.
        const session = await runtime.resumeSession(savedId);
        fixture.script([{ kind: "text", text: "Again." }]);
        await session.send("Once more");
        const next = await session.getTrace({ cursor: last.cursor });
        assert.ok(next.entries.length >= 1);
        assert.ok(next.entries.every((entry) => !savedEntries.some((old) => idOf(old) === idOf(entry))));
        assert.ok(next.entries.some((entry) => entry.kind === "request"));
        savedEntries = [...savedEntries, ...next.entries];
        await session.close();
      });
    },
  );

  await check("subscribeTrace: started, completed, and decision events, as copies, until unsubscribed", async () => {
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ handlers: { permission: () => ({ decision: "deny" }) } });
      const events: TraceEvent[] = [];
      const stop = session.subscribeTrace((event) => {
        events.push(event);
        if (event.type === "request_completed") (event.request as { purpose: string }).purpose = "mutated";
      });
      const ignored: TraceEvent[] = [];
      session.subscribeTrace(() => {
        throw new Error("a listener that throws");
      });
      session.subscribeTrace((event) => ignored.push(event))();
      fixture.script([readStep, { kind: "text", text: "Read." }]);
      await session.send("Read");
      assert.deepEqual(
        events.map((event) => event.type),
        ["request_started", "request_completed", "decision", "request_started", "request_completed"],
      );
      assert.ok(events.every((event) => event.sessionId === session.id));
      assert.equal(ignored.length, 0);
      const page = await session.getTrace({ kinds: ["request"] });
      const started = events[0]!;
      assert.equal(started.type, "request_started");
      assert.equal(
        started.request.requestId,
        page.entries[0]!.kind === "request" && page.entries[0]!.request.requestId,
      );
      const completed = events[1]!;
      assert.equal(completed.type, "request_completed");
      const fromPage = page.entries[0]!;
      assert.equal(fromPage.kind, "request");
      assert.equal(fromPage.request.purpose, "main", "a listener's change does not reach the records");
      assert.deepEqual({ ...completed.request, purpose: "main" }, fromPage.request);
      const decision = events[2]!;
      assert.equal(decision.type, "decision");
      assert.equal(decision.decision.parentRequestId, started.request.requestId);
      stop();
      fixture.script([{ kind: "text", text: "Quiet." }]);
      await session.send("Again");
      assert.equal(events.length, 5);
      await session.close();
    });
  });

  await check("a sub-agent's records are found by agentId", async () => {
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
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
      const all = await session.getTrace();
      const sub = all.entries.find((entry) => entry.kind === "request" && entry.request.purpose === "subagent");
      assert.ok(sub && sub.kind === "request" && sub.request.agent);
      const agentId = sub.request.agent.id;
      const own = await session.getTrace({ agentId });
      assert.ok(own.entries.length >= 3);
      for (const entry of own.entries) {
        if (entry.kind === "request") assert.equal(entry.request.agent?.id, agentId);
        if (entry.kind === "decision") assert.equal(entry.decision.agent?.id, agentId);
      }
      assert.ok(
        own.entries.some(
          (entry) =>
            entry.kind === "decision" && entry.decision.kind === "permission" && entry.decision.detail.tool === "Read",
        ),
      );
      await session.close();
    });
  });

  console.log("\n[2] full content");

  await check("content: true rebuilds the bodies the fixture received, with output and events", async () => {
    await withRuntime({ harness: { name: "full" } }, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      const before = fixture.requests.length;
      fixture.script([readStep, { kind: "text", text: "Read it." }]);
      await session.send("Read the notes");
      const received = fixture.requests.slice(before).filter((request) => request.path === "/v1/messages");
      const page = await session.getTrace({ kinds: ["request"], content: true });
      assert.equal(page.level, "full");
      assert.equal(page.entries.length, received.length);
      page.entries.forEach((entry, index) => {
        assert.equal(entry.kind, "request");
        if (entry.kind !== "request") return;
        assert.equal(entry.contentStatus, "recorded");
        assert.deepEqual(entry.redaction, { redactions: 0, omitted: 0, truncated: 0 });
        assert.deepEqual(entry.content?.body, received[index]!.body);
        assert.ok(Array.isArray(entry.content?.output) && entry.content.output.length > 0);
        assert.ok(Array.isArray(entry.content?.events) && entry.content.events.length > 0);
      });
      const without = await session.getTrace({ kinds: ["request"] });
      assert.ok(without.entries.every((entry) => entry.kind === "request" && !entry.content));
      assert.ok(without.entries.every((entry) => entry.kind === "request" && entry.contentStatus === "recorded"));
      const tight = await session.getTrace({ kinds: ["request"], content: true, maxBytes: 1024, limit: 1 });
      const [only] = tight.entries;
      assert.ok(only && only.kind === "request");
      assert.equal(only.contentStatus, "omitted");
      assert.equal(only.content, undefined);
      savedFullId = session.id;
      await session.close();
    });
  });

  await check("a missing content line makes the content incomplete; the rest of the page is read", async () => {
    const tracePath = await storage.getTracePath(cwd, savedFullId);
    const lines = (await readFile(tracePath, "utf8")).split("\n");
    const contentIndex = lines.findIndex((line) => line.startsWith('{"type":"content"'));
    lines.splice(contentIndex, 1);
    await writeFile(tracePath, lines.join("\n"));
    await withRuntime({}, async (runtime) => {
      const page = await runtime.readTrace(savedFullId, { kinds: ["request"], content: true });
      const statuses = page.entries.map((entry) => entry.kind === "request" && entry.contentStatus);
      assert.ok(statuses.includes("incomplete"), JSON.stringify(statuses));
      const broken = page.entries.find((entry) => entry.kind === "request" && entry.contentStatus === "incomplete");
      assert.ok(broken && broken.kind === "request" && broken.content);
      assert.equal(broken.content.body, null);
    });
  });

  console.log("\n[3] saved sessions and files");

  await check(
    "a closed session reads the same as while it was open; unknown and malformed ids are refused",
    async () => {
      await withRuntime({}, async (runtime) => {
        const page = await runtime.readTrace(savedId);
        assert.deepEqual(page.entries.map(idOf), savedEntries.map(idOf));
        assert.equal(page.level, undefined);
        await rejectsWith(runtime.readTrace("00000000-0000-4000-8000-000000000000"), "not_found");
        await rejectsWith(runtime.readTrace("../escape"), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { cursor: "x:1" }), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { cursor: "m:3" }), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { cursor: "f:999999999" }), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { limit: 0 }), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { limit: 501 }), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { maxBytes: 10 }), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { kinds: ["prompt" as never] }), "invalid_argument");
        await rejectsWith(runtime.readTrace(savedId, { decisionKinds: ["other" as never] }), "invalid_argument");
      });
    },
  );

  await check("another workspace cannot read the session's records", async () => {
    const runtime = await sdk.createAgentRuntime({
      cwd: otherCwd,
      trust: "session",
      services: false,
      logger: { warn() {}, error() {} },
    });
    try {
      await rejectsWith(runtime.readTrace(savedId), "not_found");
    } finally {
      await runtime.dispose();
    }
  });

  await check("a session whose record file is gone reads as missing", async () => {
    let id = "";
    await withRuntime({ harness: { name: "quiet" } }, async (runtime) => {
      const session = await runtime.createSession();
      id = session.id;
      fixture.script([{ kind: "text", text: "Nothing recorded." }]);
      await session.send("Hello");
      const page = await session.getTrace();
      assert.equal(page.level, "off");
      assert.equal(page.missing, true);
      assert.deepEqual(page.entries, []);
      assert.equal(page.cursor, "f:0");
      await session.close();
      const saved = await runtime.readTrace(id);
      assert.equal(saved.missing, true);
    });
  });

  await check("damaged lines are skipped and counted; an incomplete last line waits until it is complete", async () => {
    const tracePath = await storage.getTracePath(cwd, savedId);
    const decision = {
      type: "decision",
      decisionId: "appended-1",
      kind: "hook",
      source: "hooks",
      time: new Date().toISOString(),
      sessionId: savedId,
      outcome: "success",
      detail: { hookType: "shell", event: "Stop", hook: "node" },
    };
    const text = JSON.stringify(decision);
    await appendFile(tracePath, `{"type":"decision","decisionId"\n{"type":"future_line","x":1}\n${text.slice(0, 20)}`);
    await withRuntime({}, async (runtime) => {
      const last = savedEntries.at(-1)!.cursor;
      const page = await runtime.readTrace(savedId, { cursor: last });
      assert.deepEqual(page.entries, []);
      assert.equal(page.skippedLines, 1, "the cut line, not the unknown type");
      assert.equal(page.incompleteTail, true);
      assert.equal(page.hasMore, false);
      await appendFile(tracePath, `${text.slice(20)}\n`);
      const next = await runtime.readTrace(savedId, { cursor: page.cursor });
      assert.deepEqual(next.entries.map(idOf), ["decision:appended-1"]);
      assert.equal(next.incompleteTail, false);
    });
  });

  await check("a file of another session, a symbolic link, and a directory are refused", async () => {
    await withRuntime({}, async (runtime) => {
      const victim = storage.createSessionId();
      const victimPath = await storage.getTracePath(cwd, victim);
      await writeFile(victimPath, `${JSON.stringify({ type: "trace_meta", version: 1, sessionId: savedId })}\n`);
      await rejectsWith(runtime.readTrace(victim), "trace");
      await rm(victimPath);
      const outside = path.join(root, "outside.ndjson");
      await writeFile(outside, `${JSON.stringify({ type: "trace_meta", version: 1, sessionId: victim })}\n`);
      let linked = true;
      try {
        await symlink(outside, victimPath);
      } catch {
        linked = false; // Windows without the symlink privilege.
      }
      if (linked) {
        await rejectsWith(runtime.readTrace(victim), "trace");
        await rm(victimPath);
      }
      await mkdir(victimPath);
      await rejectsWith(runtime.readTrace(victim), "trace");
      await rm(victimPath, { recursive: true });
    });
  });

  await check("reading leaves the file private and unchanged", async () => {
    const tracePath = await storage.getTracePath(cwd, savedId);
    const before = await stat(tracePath);
    const content = await readFile(tracePath);
    await withRuntime({}, async (runtime) => {
      await readAll((query) => runtime.readTrace(savedId, query), { limit: 2, content: true });
    });
    const after = await stat(tracePath);
    assert.deepEqual(await readFile(tracePath), content);
    if (process.platform !== "win32") {
      assert.equal(after.mode & 0o777, 0o600);
      assert.equal(after.mode & 0o777, before.mode & 0o777);
    }
  });

  await check("a file from before decisions were recorded reads the same", async () => {
    const legacy = storage.createSessionId();
    const tracePath = await storage.getTracePath(cwd, legacy);
    const original = (await fileLines(savedId)).filter((line) =>
      ["trace_meta", "segments", "request"].includes(line.type),
    );
    const requests = original.filter((line) => line.type === "request");
    await writeFile(
      tracePath,
      `${original.map((line) => JSON.stringify(line.type === "trace_meta" ? { ...line, sessionId: legacy } : line)).join("\n")}\n`,
    );
    await withRuntime({}, async (runtime) => {
      const page = await runtime.readTrace(legacy);
      assert.equal(page.entries.length, requests.length);
      assert.ok(page.entries.every((entry) => entry.kind === "request" && entry.contentStatus === "none"));
      assert.equal(page.skippedLines, 0);
    });
  });

  await check("pages stay exact while records are appended", async () => {
    const id = storage.createSessionId();
    const target = { cwd, sessionId: id };
    const total = 3000;
    const seen: string[] = [];
    let cursor: string | undefined;
    let written = 0;
    await withRuntime({}, async (runtime) => {
      const writer = (async () => {
        while (written < total) {
          for (let i = 0; i < 25 && written < total; i++, written++) {
            const n = written;
            appendTraceLine(target, () => ({
              type: "decision",
              decisionId: `d-${n}`,
              kind: "hook",
              source: "hooks",
              time: new Date().toISOString(),
              sessionId: id,
              outcome: "success",
              detail: { hookType: "shell", event: "Stop", hook: "node" },
            }));
          }
          // Stay under the store's queue bound (it drops and counts what is over it).
          if (written % 500 === 0) await flushRequestTraces();
          else await new Promise((resolve) => setImmediate(resolve));
        }
      })();
      // Read the file directly while the writer appends, without waiting for it.
      const tracePath = await storage.getTracePath(cwd, id);
      const { readTraceFile, normalizeTraceQuery } = await import("../trace/traceReader.js");
      let idle = 0;
      while (seen.length < total) {
        const page = await readTraceFile(
          tracePath,
          id,
          normalizeTraceQuery({ limit: 37, ...(cursor ? { cursor } : {}) }),
        );
        for (const entry of page.entries) seen.push(idOf(entry));
        cursor = page.cursor;
        assert.equal(page.dropped, 0, "nothing was dropped");
        if (written >= total) {
          await flushRequestTraces();
          idle = page.entries.length === 0 ? idle + 1 : 0;
          assert.ok(idle < 3, `stalled at ${seen.length} of ${total}`);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      await writer;
      await flushRequestTraces();
      const rest = await runtime.readTrace(id, { cursor: cursor! });
      assert.deepEqual(rest.entries, []);
    });
    assert.equal(seen.length, total);
    assert.equal(new Set(seen).size, total, "no record twice");
    assert.deepEqual(
      seen,
      Array.from({ length: total }, (_, n) => `decision:d-${n}`),
      "every record, in order",
    );
  });

  await check("large records page within their byte budget, and a read can be cancelled", async () => {
    const id = storage.createSessionId();
    const tracePath = await storage.getTracePath(cwd, id);
    const filler = "r".repeat(2000);
    const lines = [JSON.stringify({ type: "trace_meta", version: 1, sessionId: id })];
    const count = 6000;
    for (let n = 0; n < count; n++) {
      lines.push(
        JSON.stringify({
          type: "decision",
          decisionId: `big-${n}`,
          kind: "skill",
          source: "skills",
          time: "2026-01-01T00:00:00.000Z",
          sessionId: id,
          outcome: "loaded",
          reason: filler,
          detail: { skill: "s", action: "invoked", via: "tool" },
        }),
      );
    }
    await writeFile(tracePath, `${lines.join("\n")}\n`, { mode: 0o600 });
    await withRuntime({}, async (runtime) => {
      const { entries, pages } = await readAll((query) => runtime.readTrace(id, query), {
        limit: 500,
        maxBytes: 256 * 1024,
      });
      assert.equal(entries.length, count);
      assert.equal(new Set(entries.map(idOf)).size, count);
      for (const page of pages) {
        assert.ok(Buffer.byteLength(JSON.stringify(page.entries)) <= 256 * 1024);
      }
      const aborted = new AbortController();
      aborted.abort();
      await rejectsWith(runtime.readTrace(id, { signal: aborted.signal }), "aborted");
      const during = new AbortController();
      const reading = runtime.readTrace(id, { limit: 500, kinds: ["request"], signal: during.signal });
      setImmediate(() => during.abort());
      await rejectsWith(reading, "aborted");
    });
  });

  console.log("\n[4] sessions without a record file, and trace.level off");

  await check("a session without a transcript reads its records from memory", async () => {
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({
        persist: false,
        handlers: { permission: () => ({ decision: "deny" }) },
      });
      fixture.script([readStep, writeStep, { kind: "text", text: "Done." }]);
      await session.send("Read, then write");
      const page = await session.getTrace();
      assert.equal(page.source, "memory");
      assert.deepEqual(
        page.entries.map((entry) => entry.kind),
        ["request", "decision", "request", "decision", "request"],
      );
      assert.ok(page.entries.every((entry) => entry.cursor.startsWith("m:")));
      const paged = await readAll((query) => session.getTrace(query), { limit: 2 });
      assert.deepEqual(paged.entries.map(idOf), page.entries.map(idOf));
      assert.deepEqual(await runtime.readTrace(session.id), page);
      await rejectsWith(session.getTrace({ cursor: "f:0" }), "invalid_argument");
      // More records than memory keeps: the oldest are dropped and counted.
      runInScopeOf(session, () => {
        for (let n = 0; n < JOURNAL_LIMIT + 50; n++) {
          recordDecision("hook", () => ({
            source: "hooks",
            outcome: "success",
            detail: { hookType: "sdk", event: "session.end", hook: `h${n}` },
          }));
        }
      });
      const full = await session.getTrace({ limit: 500 });
      assert.equal(full.missed, page.entries.length + 50);
      const all = await readAll((query) => session.getTrace(query), { limit: 500 });
      assert.equal(all.entries.length, JOURNAL_LIMIT);
      const id = session.id;
      await session.close();
      await rejectsWith(runtime.readTrace(id), "not_found");
      await rejectsWith(session.getTrace(), "closed");
    });
  });

  await check("trace.level off: no records, no events", async () => {
    await withRuntime({ harness: { name: "quiet" } }, async (runtime) => {
      const session = await runtime.createSession({ persist: false });
      const events: TraceEvent[] = [];
      session.subscribeTrace((event) => events.push(event));
      fixture.script([readStep, { kind: "text", text: "Read." }]);
      await session.send("Read");
      const page = await session.getTrace();
      assert.equal(page.level, "off");
      assert.deepEqual(page.entries, []);
      assert.deepEqual(events, []);
      await session.close();
    });
  });

  console.log("\n[5] RPC over stdio");

  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema(JSON.parse(await readFile(path.join(PROJECT_ROOT, "docs", "rpc-protocol.schema.json"), "utf8")), "rpc");
  const validateServerMessage = ajv.getSchema("rpc#/properties/ServerMessage")!;
  const validateClientMessage = ajv.getSchema("rpc#/properties/ClientMessage")!;

  type Json = Record<string, unknown>;
  function startRpc() {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI_PATH, "--rpc"], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, EASY_AGENT_DISABLE_HOOKS: "1", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    rpcClients.push(child);
    const notifications: Json[] = [];
    const pending = new Map<number, { method: string; resolve(value: Json): void; reject(error: Json): void }>();
    let nextId = 1;
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as Json;
      assert.ok(validateServerMessage(message), `schema: ${line}\n${JSON.stringify(validateServerMessage.errors)}`);
      if (typeof message.method === "string") {
        notifications.push(message);
        return;
      }
      const waiting = pending.get(message.id as number);
      if (!waiting) return;
      pending.delete(message.id as number);
      if (message.error) waiting.reject(message.error as Json);
      else {
        const schema = protocol.MethodResults[waiting.method as keyof typeof protocol.MethodResults];
        const parsed = schema.safeParse(message.result);
        assert.ok(parsed.success, `result of ${waiting.method}: ${JSON.stringify(parsed.error?.issues)}`);
        waiting.resolve(message.result as Json);
      }
    });
    /** `valid: false` marks a call the test sends malformed on purpose. */
    const call = (method: string, params: Json = {}, { valid = true } = {}): Promise<Json> => {
      const id = nextId++;
      const message = { jsonrpc: "2.0", id, method, params };
      assert.equal(validateClientMessage(message), valid, `client schema: ${method}`);
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return new Promise((resolve, reject) => pending.set(id, { method, resolve, reject }));
    };
    const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
    return { call, notifications, exited, stderr: () => stderr };
  }
  const rpcError = async (promise: Promise<unknown>): Promise<Json> => {
    try {
      await promise;
    } catch (error) {
      return error as Json;
    }
    throw new Error("expected an RPC error");
  };

  await check("session/trace pages an open and a saved session; trace events only when asked for", async () => {
    const plain = startRpc();
    await plain.call("initialize", { protocolVersion: 1, clientInfo: { name: "trace-query" } });
    const created = await plain.call("session/create", { permissionMode: "auto" });
    const sessionId = created.sessionId as string;
    fixture.script([readStep, { kind: "text", text: "Read." }]);
    await plain.call("session/send", { sessionId, input: "Read" });
    assert.equal(
      plain.notifications.filter((message) => message.method === "session/traceEvent").length,
      0,
      "a client that did not ask gets no trace events",
    );
    const page = await plain.call("session/trace", { sessionId });
    const entries = page.entries as Json[];
    assert.deepEqual(
      entries.map((entry) => entry.kind),
      ["request", "decision", "request"],
    );
    const paged: Json[] = [];
    let cursor: string | undefined;
    for (;;) {
      const next = await plain.call("session/trace", { sessionId, limit: 1, ...(cursor ? { cursor } : {}) });
      paged.push(...(next.entries as Json[]));
      cursor = next.cursor as string;
      if (!next.hasMore) break;
    }
    assert.deepEqual(paged, entries);
    // Older methods answer as before.
    const context = await plain.call("session/context", { sessionId });
    assert.equal(context.basis, "request");
    await plain.call("session/close", { sessionId });
    const saved = await plain.call("session/trace", { sessionId, kinds: ["decision"] });
    assert.equal((saved.entries as Json[]).length, 1);
    const badCursor = await rpcError(plain.call("session/trace", { sessionId, cursor: "nope" }));
    assert.equal(badCursor.code, protocol.RpcErrorCode.AgentError);
    assert.equal((badCursor.data as Json).code, "invalid_argument");
    const unknown = await rpcError(plain.call("session/trace", { sessionId: storage.createSessionId() }));
    assert.equal((unknown.data as Json).code, "not_found");
    const badLimit = await rpcError(plain.call("session/trace", { sessionId, limit: 0 }, { valid: false }));
    assert.equal(badLimit.code, protocol.RpcErrorCode.InvalidParams);
    await plain.call("shutdown");
    assert.equal(await plain.exited, 0, plain.stderr());

    const watching = startRpc();
    await watching.call("initialize", { protocolVersion: 1, clientInfo: { name: "trace-query" }, traceEvents: true });
    const opened = await watching.call("session/create", { permissionMode: "auto" });
    const watchedId = opened.sessionId as string;
    fixture.script([readStep, { kind: "text", text: "Read." }]);
    await watching.call("session/send", { sessionId: watchedId, input: "Read" });
    const traceEvents = watching.notifications
      .filter((message) => message.method === "session/traceEvent")
      .map((message) => message.params as Json);
    assert.deepEqual(
      traceEvents.map((event) => event.type),
      ["request_started", "request_completed", "decision", "request_started", "request_completed"],
    );
    assert.ok(traceEvents.every((event) => event.sessionId === watchedId && !("seq" in event)));
    const watchedPage = await watching.call("session/trace", { sessionId: watchedId, kinds: ["request"] });
    assert.deepEqual(
      (watchedPage.entries as Json[]).map((entry) => (entry.request as Json).requestId),
      traceEvents
        .filter((event) => event.type === "request_completed")
        .map((event) => (event.request as Json).requestId),
    );
    const sessionEvents = watching.notifications.filter((message) => message.method === "session/event");
    const seqs = sessionEvents.map((message) => (message.params as Json).seq as number);
    assert.deepEqual(
      seqs,
      [...seqs].sort((a, b) => a - b),
      "session events keep their own sequence",
    );
    await watching.call("shutdown");
    assert.equal(await watching.exited, 0, watching.stderr());
  });

  console.log(`\nTrace queries: ${passed} passed, 0 failed.`);
} finally {
  for (const child of rpcClients) if (child.exitCode === null) child.kill();
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
