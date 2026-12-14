/**
 * The terminal `/trace` view, driven through the real `App` with a fake
 * terminal and the fixture model: opening it (also during a turn), the
 * empty state, details, paging and loading more, going back, closing, a
 * session switch, and that opening it changes neither the conversation nor
 * the next request.
 *
 * Run: npx tsx src/scripts/test-trace-view.tsx
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type React from "react";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-trace-view-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([mkdir(path.join(home, ".easy-agent"), { recursive: true }), mkdir(cwd, { recursive: true })]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.env.EASY_AGENT_DISABLE_HOOKS = "1";
process.chdir(cwd);
await writeFile(path.join(cwd, "notes.txt"), "plain notes\n");

const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
type ScriptStep = import("./fixtures/anthropicFixture.js").ScriptStep;
const fixture = createAnthropicFixture();
await fixture.start(home);
await writeFile(
  path.join(home, ".easy-agent", "settings.json"),
  `${JSON.stringify({ model: FIXTURE_MODEL, models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) } }, null, 2)}\n`,
);
const { resetSettingsCache } = await import("../config/sources.js");
resetSettingsCache();

const { render, Text } = await import("ink");
const { createAgentRuntime } = await import("../sdk/index.js");
const { App } = await import("../ui/App.js");
const { useTraceView } = await import("../ui/hooks/useTraceView.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentSession = import("../sdk/index.js").AgentSession;
type TraceViewState = import("../ui/hooks/useTraceView.js").TraceViewState;

const KEY = {
  up: "\u001B[A",
  down: "\u001B[B",
  pageDown: "\u001B[6~",
  enter: "\r",
  escape: "\u001B",
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ANSI = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;

interface Terminal {
  type(text: string): Promise<void>;
  /** The latest frame, without colors. */
  frame(): string;
  waitFor(label: string, predicate: (frame: string) => boolean, timeoutMs?: number): Promise<string>;
  unmount(): void;
}

function mountApp(runtime: AgentRuntime): Terminal {
  const stdout = new PassThrough();
  let last = "";
  stdout.on("data", (chunk: Buffer) => {
    last = chunk.toString();
  });
  Object.assign(stdout, { columns: 140, rows: 30, isTTY: true });
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(<App runtime={runtime} model={FIXTURE_MODEL} />, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const frame = () => last.replace(ANSI, "");
  return {
    async type(text) {
      for (const part of text === KEY.escape ? [text] : text.match(/\u001B\[[0-9;]*[~A-Z]|[\s\S]/g)!) {
        stdin.write(part);
        await sleep(part === KEY.escape ? 120 : 15);
      }
      await sleep(80);
    },
    frame,
    async waitFor(label, predicate, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(frame())) return frame();
        await sleep(20);
      }
      throw new Error(`Timed out waiting for: ${label}\n--- frame ---\n${frame()}`);
    },
    unmount() {
      instance.unmount();
      instance.cleanup();
    },
  };
}

async function waitForSession(runtime: AgentRuntime, count = 1): Promise<AgentSession> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const sessions = runtime.listOpenSessions();
    if (sessions.length >= count) return sessions[sessions.length - 1]!;
    await sleep(20);
  }
  throw new Error("The App opened no session.");
}

async function idle(session: AgentSession): Promise<void> {
  await sleep(50);
  await session.waitForIdle();
  await sleep(80);
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const readStep = { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } } as const;
/** One reply that reads the notes `count` times in parallel: a request and `count` decisions. */
const manyReads = (count: number): ScriptStep => ({
  kind: "tools",
  calls: Array.from({ length: count }, () => ({ name: "Read", input: { file_path: path.join(cwd, "notes.txt") } })),
});

const normalize = (value: unknown) =>
  JSON.stringify(value)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
    // The fixture numbers tool calls across runs.
    .replace(/toolu_\d+/g, "toolu_<n>");

try {
  console.log("\n[1] opening, details, paging, closing");
  const runtime = await createAgentRuntime({ cwd, services: false, logger: { warn() {}, error() {} } });
  const terminal = mountApp(runtime);
  const session = await waitForSession(runtime);
  let firstSessionId = "";

  try {
    await check("/trace before any request: the empty state, then Esc closes it", async () => {
      await terminal.waitFor("the prompt", (frame) => frame.includes("ctrl+o transcript"));
      await terminal.type("/trace\r");
      await terminal.waitFor("the empty view", (frame) => /Trace +session [0-9a-f]{8}.*0 records/.test(frame));
      assert.match(terminal.frame(), /No records in this session yet\./);
      assert.match(terminal.frame(), /not sent to the model/);
      assert.match(terminal.frame(), /No record file yet: no request or decision has been recorded\./);
      await terminal.type(KEY.escape);
      await terminal.waitFor("the prompt again", (frame) => !/ Trace +session/.test(frame));
      assert.equal(fixture.requests.length, 0, "opening the view sent nothing");
      assert.equal(session.getState().messages.length, 0, "nor added to the conversation");
    });

    await check("records of finished turns: requests, decisions, the selected row's notes", async () => {
      firstSessionId = session.id;
      fixture.script([manyReads(60), { kind: "text", text: "Read it all." }]);
      await terminal.type("read the notes\r");
      await idle(session);
      fixture.script([manyReads(60), { kind: "text", text: "Again." }]);
      await terminal.type("once more\r");
      await idle(session);
      await terminal.type("/trace\r");
      const frame = await terminal.waitFor("the list", (text) => /100\+ records/.test(text));
      assert.match(frame, /› \d\d:\d\d:\d\d\.\d{3} {2}[0-9a-f]{8} {2}request main {2}fixture-model/);
      assert.match(frame, /decision permission {2}Read: allow/);
      assert.match(
        frame,
        /prompt ~[\d,]+ tok \(estimate\); no body \(recorded at summary\)/,
        "the selected row's notes",
      );
    });

    await check("Enter shows a request with what it led to; Esc goes back to the same row", async () => {
      await terminal.type(KEY.enter);
      const frame = await terminal.waitFor("the request detail", (text) => /Request [0-9a-f-]{36}\n/.test(text));
      assert.match(frame, /purpose {5}main/);
      assert.match(frame, /sizes \(token figures are estimates\)/);
      assert.match(frame, /Led to:/);
      assert.match(frame, /request [0-9a-f-]{36} {2}1–\d+ \/ \d+/);
      await terminal.type(KEY.down);
      assert.match(terminal.frame(), /request [0-9a-f-]{36} {2}2–\d+ \/ \d+/, "scrolls");
      await terminal.type(KEY.escape);
      await terminal.waitFor("the list again", (text) => /› \S+ {2}[0-9a-f]{8} {2}request main/.test(text));
    });

    await check("a decision's detail, then paging loads the next page as the selection nears the end", async () => {
      await terminal.type(KEY.down);
      await terminal.type(KEY.enter);
      const decision = await terminal.waitFor("the decision detail", (text) => /Decision [0-9a-f-]{36}\n/.test(text));
      assert.match(decision, /kind {8}permission/);
      assert.match(decision, /input {7}\d+ B [0-9a-f]{16} fields file_path \(text not recorded\)/);
      await terminal.type(KEY.escape);
      await terminal.type(`${KEY.pageDown}${KEY.pageDown}${KEY.pageDown}`);
      await terminal.type("G");
      await terminal.waitFor("every record", (text) => /Trace .* (12[4-9]|1[3-9]\d) records/.test(text));
      const all = await session.getTrace({ limit: 500 });
      assert.match(terminal.frame(), new RegExp(` ${all.entries.length} records`));
      await terminal.type("G");
      assert.match(terminal.frame(), /› \S+ {2}[0-9a-f]{8} {2}request main .*end_turn/, "the last record is selected");
    });

    await check("records finished during a turn appear while the view is open", async () => {
      await terminal.type(KEY.escape);
      await terminal.waitFor("closed", (text) => !/ Trace +session/.test(text));
      const before = (await session.getTrace({ limit: 500 })).entries.length;
      fixture.script([
        { ...readStep, delayMs: 300 },
        { kind: "text", text: "Slow answer.", delayMs: 1_500 },
      ]);
      await terminal.type("slowly\r");
      await sleep(100);
      assert.equal(session.getState().busy, true, "the turn runs");
      await terminal.type("/trace\r");
      await terminal.waitFor("the view during the turn", (text) => / Trace +session/.test(text));
      assert.equal(session.getState().busy, true, "opened while the turn runs");
      await terminal.type("G");
      await terminal.waitFor("the request finished during the turn", (text) =>
        new RegExp(` (${before + 2}|${before + 3}) records`).test(text),
      );
      await idle(session);
      const after = (await session.getTrace({ limit: 500 })).entries.length;
      await terminal.waitFor("every record of the turn", (text) => new RegExp(` ${after} records`).test(text));
      await terminal.type(KEY.escape);
    });

    await check("/resume switches the view to the other session's records", async () => {
      const other = await runtime.createSession();
      fixture.script([{ kind: "text", text: "Other session." }]);
      await other.send("hello other");
      const otherId = other.id;
      await other.close();
      await terminal.type(`/resume ${otherId}\r`);
      await terminal.waitFor("resumed", () => runtime.getSession(otherId) !== undefined);
      await sleep(200);
      await terminal.type("/trace\r");
      const frame = await terminal.waitFor("the other session", (text) =>
        new RegExp(`Trace +session ${otherId.slice(0, 8)} .* 1 records`).test(text),
      );
      assert.doesNotMatch(frame, new RegExp(firstSessionId.slice(0, 8)));
      await terminal.type(KEY.escape);
    });
  } finally {
    terminal.unmount();
    await runtime.dispose();
  }

  console.log("\n[2] answers of a previous session are dropped");

  await check("a session switch while a read is pending shows only the new session's records", async () => {
    const runtime2 = await createAgentRuntime({ cwd, services: false, logger: { warn() {}, error() {} } });
    try {
      const a = await runtime2.createSession();
      fixture.script([{ kind: "text", text: "A." }]);
      await a.send("first");
      const b = await runtime2.createSession();
      fixture.script([readStep, { kind: "text", text: "B." }]);
      await b.send("second");
      // A's reads answer late, after the view has moved to B.
      const slowA = Object.create(a, {
        getTrace: {
          value: async (query: unknown) => {
            await sleep(300);
            return a.getTrace(query as never);
          },
        },
        id: { value: a.id },
      }) as AgentSession;
      let latest: TraceViewState | null = null;
      function Harness({ session }: { session: AgentSession }): React.ReactNode {
        latest = useTraceView({ open: true, session, viewportHeight: 10, onClose: () => {} });
        return <Text>{latest.rows.length}</Text>;
      }
      const stdout = new PassThrough();
      stdout.on("data", () => {});
      Object.assign(stdout, { columns: 100, rows: 20 });
      const stdin = new PassThrough();
      Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
      const instance = render(<Harness session={slowA} />, {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        patchConsole: false,
        exitOnCtrlC: false,
      });
      await sleep(50);
      instance.rerender(<Harness session={b} />);
      await sleep(600);
      const state = latest as TraceViewState | null;
      assert.equal(state?.sessionId, b.id);
      const expected = await b.getTrace({ limit: 500 });
      assert.deepEqual(
        state?.entries.map((entry) => entry.cursor),
        expected.entries.map((entry) => entry.cursor),
      );
      assert.ok(
        state?.entries.every((entry) => entry.kind !== "request" || entry.request.sessionId === b.id),
        "no record of A",
      );
      instance.unmount();
      instance.cleanup();
    } finally {
      await runtime2.dispose();
    }
  });

  console.log("\n[3] the conversation and the next request stay the same");

  await check("with and without /trace: the same messages, usage, and next request", async () => {
    const run = async (openTrace: boolean) => {
      const runtimeN = await createAgentRuntime({ cwd, services: false, logger: { warn() {}, error() {} } });
      const term = mountApp(runtimeN);
      try {
        const current = await waitForSession(runtimeN);
        fixture.script([readStep, { kind: "text", text: "First." }]);
        await term.type("first question\r");
        await idle(current);
        if (openTrace) {
          await term.type("/trace\r");
          await term.waitFor("the view", (text) => /records/.test(text) && / Trace +session/.test(text));
          await term.type(`${KEY.down}${KEY.enter}`);
          await term.waitFor("a detail", (text) => /(Request|Decision) [0-9a-f-]{36}\n/.test(text));
          await term.type(KEY.escape);
          await term.type(KEY.escape);
          await term.waitFor("closed", (text) => !/ Trace +session/.test(text));
        }
        const state = current.getState();
        const start = fixture.requests.length;
        fixture.script([{ kind: "text", text: "Second." }]);
        await term.type("second question\r");
        await idle(current);
        const next = fixture.requests.slice(start).map((request) => request.body);
        return {
          messages: normalize(state.messages),
          usage: normalize(state.usage),
          context: normalize(await current.getContext().then((c) => [c.used, c.conversationTokens, c.totals])),
          next: normalize(next),
          after: normalize(current.getState().messages),
        };
      } finally {
        term.unmount();
        await runtimeN.dispose();
      }
    };
    const plain = await run(false);
    const traced = await run(true);
    assert.equal(traced.messages, plain.messages, "the conversation");
    assert.equal(traced.usage, plain.usage, "the usage");
    assert.equal(traced.context, plain.context, "the context estimate");
    assert.equal(traced.next, plain.next, "the next request, byte for byte apart from ids");
    assert.equal(traced.after, plain.after, "the conversation afterwards");
  });

  console.log(`\n/trace view: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
