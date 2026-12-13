/**
 * Decision records, against the fixture model.
 *
 * Each kind of decision is triggered by a controlled session and reconciled
 * with what actually happened:
 * - permission: the deciding step, rule, SDK step, hook override, and the
 *   user's answer, matched with the `permission.decided` events and the
 *   tool results;
 * - hook: shell and SDK hooks, one record per run, with outcome and effects;
 * - compaction: trigger, strategy, sizes, the summary request it made, and
 *   failures;
 * - model routing: the role's candidates and choice, linked to the request;
 * - ToolSearch: the deferred tools a search loaded;
 * - skills: path activation and invocation through the Skill tool and a
 *   slash command.
 * Also: cancellation while asking, a sub-agent's decisions, two sessions at
 * once, `trace.level: off`, a record file that cannot be written, requests
 * and decisions unchanged by recording, and the cost of a record.
 *
 * Run: node --import tsx src/scripts/test-trace-decisions.ts
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "easy-agent-trace-decisions-")));
const home = path.join(root, "home");
const cwd = path.join(root, "project");
await Promise.all([
  mkdir(path.join(home, ".easy-agent"), { recursive: true }),
  mkdir(path.join(cwd, "src"), { recursive: true }),
  mkdir(path.join(cwd, ".easy-agent", "skills", "styler"), { recursive: true }),
  mkdir(path.join(cwd, ".easy-agent", "skills", "review"), { recursive: true }),
]);
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|EASY_AGENT_|OPENAI_)/.test(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.EASY_AGENT_MAX_RETRIES = "0";
process.chdir(cwd);

const SECRET = "DECISION-SECRET-51c2";
await writeFile(path.join(cwd, "notes.txt"), `notes ${SECRET}\n`);
await writeFile(path.join(cwd, "src", "app.css"), "body {}\n");
await writeFile(
  path.join(cwd, ".easy-agent", "skills", "styler", "SKILL.md"),
  "---\nname: styler\ndescription: Style rules for CSS files.\npaths:\n  - src/**/*.css\n---\nUse tabs in CSS.\n",
);
await writeFile(
  path.join(cwd, ".easy-agent", "skills", "review", "SKILL.md"),
  "---\nname: review\ndescription: Review the change before committing.\n---\nRead the diff and list problems.\n",
);

const { createAnthropicFixture, fixtureProfile, FIXTURE_MODEL } = await import("./fixtures/anthropicFixture.js");
const fixture = createAnthropicFixture();
await fixture.start(home);

const sdk = await import("../sdk/index.js");
const experimental = await import("../sdk/experimental.js");
const storage = await import("../session/storage.js");
const { resetSettingsCache } = await import("../config/sources.js");
const { _resetHooksSettingsCache } = await import("../hooks/runHooks.js");
const { flushRequestTraces, traceWriteStats } = await import("../trace/traceStore.js");
const { recordDecision } = await import("../trace/decisions.js");
const { configureRequestTrace } = await import("../trace/requestTrace.js");
const { createSessionScope, runInSessionScope } = await import("../state/sessionScope.js");
type AgentRuntime = import("../sdk/index.js").AgentRuntime;
type AgentRuntimeOptions = import("../sdk/index.js").AgentRuntimeOptions;
type DecisionRecord = import("../trace/decisionTypes.js").DecisionRecord;
type RequestRecord = import("../trace/requestTrace.js").RequestRecord;

const userSettings = path.join(home, ".easy-agent", "settings.json");
// Hooks run under PowerShell on Windows, whose `-Command` exits 1 for any failed native command
// unless the script passes `$LASTEXITCODE` on.
const nodeExit = (code: number) =>
  `node -e "process.exit(${code})"${process.platform === "win32" ? "; exit $LASTEXITCODE" : ""}`;

async function setUserSettings(settings: Record<string, unknown>): Promise<void> {
  await writeFile(
    userSettings,
    `${JSON.stringify(
      {
        model: FIXTURE_MODEL,
        toolSearch: "on",
        ...settings,
        models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL), ...(settings.models as object | undefined) },
      },
      null,
      2,
    )}\n`,
  );
  resetSettingsCache();
  _resetHooksSettingsCache();
}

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

async function traceLines(sessionId: string): Promise<Line[]> {
  await flushRequestTraces();
  const text = await readFile(await storage.getTracePath(cwd, sessionId), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Line);
}

const decisionsOf = (lines: Line[]) =>
  lines
    .filter((line) => line.type === "decision")
    .map((line) => {
      const { type: _type, ...record } = line;
      return record as unknown as DecisionRecord;
    });
const requestsOf = (lines: Line[]) => lines.filter((line) => line.type === "request") as unknown as RequestRecord[];
const ofKind = <K extends DecisionRecord["kind"]>(decisions: DecisionRecord[], kind: K) =>
  decisions.filter((decision): decision is Extract<DecisionRecord, { kind: K }> => decision.kind === kind);

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

try {
  console.log("\n[1] permissions");

  await check("each tool call's permission decision matches permission.decided and the tool results", async () => {
    await setUserSettings({ deny: ["Edit"] });
    const decided: Array<{ toolUseId: string; behavior: string }> = [];
    const hooks = [
      experimental.defineHook({
        id: "watch-permissions",
        event: "permission.decided",
        run(event) {
          decided.push({ toolUseId: event.toolUseId, behavior: event.behavior });
        },
      }),
    ];
    const step = experimental.definePermissionStep({
      id: "no-secrets",
      description: "Denies writes to secret files.",
      before: "read-only",
      decide(call) {
        return call.targets.paths.some((target) => target.endsWith(".secret"))
          ? { behavior: "deny", reason: "secret files are off limits" }
          : undefined;
      },
    });
    let id = "";
    const results: Array<{ toolUseId: string; isError: boolean }> = [];
    await withRuntime({ hooks, permissionSteps: [step] }, async (runtime) => {
      const session = await runtime.createSession({
        handlers: { permission: () => ({ decision: "deny" }) },
      });
      id = session.id;
      session.subscribe((event) => {
        if (event.type === "tool_completed") {
          results.push({ toolUseId: event.toolUseId, isError: event.result.isError === true });
        }
      });
      fixture.script([
        {
          kind: "tools",
          calls: [
            { name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
            { name: "Edit", input: { file_path: path.join(cwd, "notes.txt"), old_string: "notes", new_string: "n" } },
            { name: "Write", input: { file_path: path.join(cwd, "a.secret"), content: SECRET } },
            { name: "Write", input: { file_path: path.join(cwd, "out.txt"), content: SECRET } },
          ],
        },
        { kind: "text", text: "Done." },
      ]);
      await session.send("Do four things");
      await session.close();
    });
    const lines = await traceLines(id);
    const permissions = ofKind(decisionsOf(lines), "permission");
    assert.equal(permissions.length, 4, "one decision per tool call");
    const [read, edit, secret, write] = permissions.sort(
      (a, b) =>
        ["Read", "Edit", "Write"].indexOf(a.detail.tool) - ["Read", "Edit", "Write"].indexOf(b.detail.tool) ||
        (a.input!.bytes ?? 0) - (b.input!.bytes ?? 0),
    );
    assert.equal(read!.outcome, "allow");
    assert.equal(read!.detail.step, "read-only");
    assert.deepEqual(read!.input!.keys, ["file_path"]);
    assert.equal(edit!.outcome, "deny");
    assert.equal(edit!.detail.step, "deny-rules");
    assert.equal(edit!.detail.rule?.rule, "Edit");
    assert.equal(edit!.detail.rule?.list, "deny");
    const writes = [secret!, write!];
    const sdkDenied = writes.find((decision) => decision.detail.stepSource === "sdk")!;
    assert.equal(sdkDenied.outcome, "deny");
    assert.equal(sdkDenied.detail.step, "no-secrets");
    assert.equal(sdkDenied.reason, "secret files are off limits");
    const asked = writes.find((decision) => decision !== sdkDenied)!;
    assert.equal(asked.detail.checked, "ask");
    assert.equal(asked.detail.answer, "deny");
    assert.equal(asked.outcome, "deny");
    // Reconcile with what happened.
    for (const decision of permissions) {
      const event = decided.find((entry) => entry.toolUseId === decision.toolUseId);
      assert.ok(event, "the hook saw the same call");
      assert.equal(event.behavior, decision.detail.checked);
      const result = results.find((entry) => entry.toolUseId === decision.toolUseId)!;
      assert.equal(result.isError, decision.outcome === "deny", `${decision.detail.tool} ran as decided`);
    }
    const [request] = requestsOf(lines);
    assert.ok(permissions.every((decision) => decision.parentRequestId === request!.requestId));
    assert.ok(permissions.every((decision) => decision.turnId === request!.turnId && decision.sessionId === id));
    assert.ok(!JSON.stringify(permissions).includes(SECRET), "inputs are summarized, never written");
  });

  console.log("\n[2] hooks");

  await check("shell and SDK hook runs are recorded with outcome and effects", async () => {
    await setUserSettings({
      hooks: {
        PreToolUse: [
          { matcher: "Read", hooks: [{ type: "command", command: nodeExit(0) }] },
          { matcher: "Read", hooks: [{ type: "command", command: nodeExit(3) }] },
        ],
      },
    });
    const hooks = [
      experimental.defineHook({ id: "after-request", event: "request.after", run() {} }),
      experimental.defineHook({
        id: "broken",
        event: "request.after",
        run() {
          throw new Error("hook failed on purpose");
        },
      }),
    ];
    let id = "";
    await withRuntime({ hooks }, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
        { kind: "text", text: "Read." },
      ]);
      await session.send("Read notes");
    });
    const lines = await traceLines(id);
    const hookRuns = ofKind(decisionsOf(lines), "hook");
    const shell = hookRuns.filter((run) => run.detail.hookType === "shell");
    assert.equal(shell.length, 2, "both PreToolUse hooks ran once");
    assert.ok(shell.every((run) => run.detail.event === "PreToolUse" && run.detail.matcher === "Read"));
    assert.ok(shell.every((run) => run.detail.hook === "node" && /^[0-9a-f]{16}$/.test(run.detail.commandHash!)));
    assert.deepEqual(shell.map((run) => run.detail.exitCode).sort(), [0, 3]);
    assert.deepEqual(shell.map((run) => run.outcome).sort(), ["non_blocking_error", "success"]);
    const toolUse = shell[0]!.toolUseId;
    assert.ok(toolUse && shell.every((run) => run.toolUseId === toolUse));
    const sdkRuns = hookRuns.filter((run) => run.detail.hookType === "sdk");
    const requests = requestsOf(lines);
    assert.equal(sdkRuns.length, requests.length * 2, "two request.after hooks per request");
    assert.deepEqual(
      [...new Set(sdkRuns.map((run) => run.parentRequestId))].sort(),
      requests.map((record) => record.requestId).sort(),
      "each SDK hook run names its request",
    );
    const broken = sdkRuns.filter((run) => run.detail.hook === "broken");
    assert.ok(broken.every((run) => run.outcome === "failed" && run.error === "hook failed on purpose"));
    await setUserSettings({});
  });

  console.log("\n[3] compaction and model routing");

  await check(
    "compaction names its trigger, strategy, sizes, and the summary request; routing links to it",
    async () => {
      let id = "";
      await withRuntime({}, async (runtime) => {
        const session = await runtime.createSession({ permissionMode: "auto" });
        id = session.id;
        fixture.script([{ kind: "text", text: "First reply." }]);
        await session.send("Hello");
        fixture.script([{ kind: "text", text: "Summary of the conversation." }]);
        await session.send("/compact");
        await session.close();
      });
      const lines = await traceLines(id);
      const decisions = decisionsOf(lines);
      const [compaction] = ofKind(decisions, "compaction");
      assert.ok(compaction);
      assert.equal(compaction.outcome, "compacted");
      assert.equal(compaction.detail.trigger, "manual");
      assert.equal(compaction.detail.strategy, "built-in");
      assert.ok(compaction.detail.messagesBefore >= 2 && compaction.detail.messagesAfter! >= 1);
      const summaryRequest = requestsOf(lines).find((record) => record.purpose === "compaction")!;
      assert.equal(compaction.requestId, summaryRequest.requestId, "the decision names the summary request");
      const [route] = ofKind(decisions, "model_route");
      assert.equal(route!.detail.role, "compaction");
      assert.equal(route!.detail.chosen, "session");
      assert.equal(route!.requestId, summaryRequest.requestId);
      assert.deepEqual(
        route!.detail.candidates.map((candidate) => [candidate.source, candidate.set]),
        [
          ["model.roles.compaction", false],
          ["session", true],
          ["main", true],
        ],
      );
      assert.equal(summaryRequest.role?.source, "session", "the request record agrees");
    },
  );

  await check(
    "a failing strategy and a broken role are recorded as failures without changing the outcome",
    async () => {
      const strategy = experimental.defineCompactionStrategy({
        id: "always-fails",
        description: "Fails on purpose.",
        compact() {
          throw new Error("strategy failed on purpose");
        },
      });
      let id = "";
      await withRuntime({ compaction: strategy }, async (runtime) => {
        const session = await runtime.createSession({ permissionMode: "auto" });
        id = session.id;
        fixture.script([{ kind: "text", text: "First reply." }]);
        await session.send("Hello");
        await session.send("/compact");
        await session.close();
      });
      const [failed] = ofKind(decisionsOf(await traceLines(id)), "compaction");
      assert.equal(failed!.outcome, "failed");
      assert.equal(failed!.detail.strategy, "always-fails");
      assert.match(failed!.error!, /strategy failed on purpose/);

      await setUserSettings({ modelRoles: { compaction: "missing-profile" } });
      let rejected: unknown;
      await withRuntime({}, async (runtime) => {
        const session = await runtime.createSession({ permissionMode: "auto" });
        id = session.id;
        fixture.script([{ kind: "text", text: "First reply." }]);
        await session.send("Hello");
        await session.send("/compact").catch((error: unknown) => {
          rejected = error;
        });
        await session.close();
      });
      assert.match(String(rejected), /missing-profile/, "the command fails as before");
      const decisions = decisionsOf(await traceLines(id));
      const [route] = ofKind(decisions, "model_route");
      assert.equal(route!.outcome, "failed");
      assert.equal(route!.detail.candidates[0]!.set, true);
      assert.match(route!.error!, /missing-profile|modelRoles/);
      assert.equal(ofKind(decisions, "compaction")[0]!.outcome, "failed");
      await setUserSettings({});
    },
  );

  console.log("\n[4] ToolSearch and skills");

  await check("ToolSearch records the deferred tools it loaded", async () => {
    let id = "";
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      fixture.script([
        { kind: "tool", name: "ToolSearch", input: { query: "select:EnterPlanMode,NoSuchTool" } },
        { kind: "text", text: "Loaded." },
      ]);
      await session.send("Find the plan tool");
      await session.close();
    });
    const lines = await traceLines(id);
    const [search] = ofKind(decisionsOf(lines), "tool_search");
    assert.equal(search!.outcome, "loaded");
    assert.equal(search!.detail.mode, "select");
    assert.deepEqual(search!.detail.loaded, ["EnterPlanMode"]);
    assert.equal(search!.detail.missing, 1);
    assert.ok(search!.detail.deferredTools > 0);
    assert.equal(search!.detail.query.text, undefined, "the query text is not kept at summary");
    // The next request carries the schema the search loaded.
    const next = fixture.requests.at(-1)!.messages as Array<{ content: unknown }>;
    assert.ok(JSON.stringify(next).includes('"tool_name":"EnterPlanMode"'));
  });

  await check("skills: path activation, Skill tool, and slash command invocations", async () => {
    let id = "";
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ handlers: { permission: () => ({ decision: "allow_once" }) } });
      id = session.id;
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "src", "app.css") } },
        { kind: "tool", name: "Skill", input: { skill: "styler" } },
        { kind: "tool", name: "Skill", input: { skill: "missing-skill" } },
        { kind: "text", text: "Styled." },
      ]);
      await session.send("Style the CSS");
      fixture.script([{ kind: "text", text: "Reviewed." }]);
      await session.send("/review");
      await session.close();
    });
    const skills = ofKind(decisionsOf(await traceLines(id)), "skill");
    const activated = skills.find((decision) => decision.detail.action === "activated")!;
    assert.equal(activated.detail.skill, "styler");
    assert.deepEqual(activated.detail.paths, ["src/app.css"]);
    assert.ok(activated.toolUseId);
    const viaTool = skills.filter((decision) => decision.detail.via === "tool");
    assert.deepEqual(
      viaTool.map((decision) => [decision.detail.skill, decision.outcome, decision.reason]),
      [
        ["styler", "loaded", undefined],
        ["missing-skill", "rejected", "not found"],
      ],
    );
    assert.equal(viaTool[0]!.detail.mode, "inline");
    assert.ok(viaTool[0]!.detail.body!.bytes > 0);
    const command = skills.find((decision) => decision.detail.via === "command")!;
    assert.equal(command.detail.skill, "review");
  });

  console.log("\n[5] cancellation, sub-agents, and concurrency");

  await check("an interrupt while asking records the call as denied", async () => {
    let id = "";
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession();
      id = session.id;
      session.subscribe((event) => {
        if (event.type === "request_opened") void session.interrupt();
      });
      fixture.script([
        { kind: "tool", name: "Write", input: { file_path: path.join(cwd, "x.txt"), content: "x" } },
        { kind: "text", text: "unused" },
      ]);
      await session.send("Write x");
      await session.close();
    });
    const [decision] = ofKind(decisionsOf(await traceLines(id)), "permission");
    assert.equal(decision!.detail.checked, "ask");
    assert.equal(decision!.outcome, "deny");
    assert.equal(decision!.detail.answer, "deny");
  });

  await check("a sub-agent's decisions name it and the request it made", async () => {
    let id = "";
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      fixture.script([
        {
          kind: "tool",
          name: "Agent",
          input: { description: "probe", prompt: "Read notes", subagent_type: "general-purpose" },
        },
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
        { kind: "text", text: "sub-agent read it" },
        { kind: "text", text: "All done." },
      ]);
      await session.send("Delegate this");
      await session.close();
    });
    const lines = await traceLines(id);
    const permissions = ofKind(decisionsOf(lines), "permission");
    const sub = permissions.find((decision) => decision.detail.tool === "Read")!;
    assert.equal(sub.agent?.type, "general-purpose");
    const subRequest = requestsOf(lines).find(
      (record) => record.purpose === "subagent" && record.requestId === sub.parentRequestId,
    );
    assert.ok(subRequest, "the decision names the sub-agent's request");
    const agentCall = permissions.find((decision) => decision.detail.tool === "Agent")!;
    assert.equal(agentCall.agent, undefined, "the main loop's decision has no agent");
  });

  await check("a background sub-agent's decisions reach the parent session's record", async () => {
    let id = "";
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      fixture.script([
        {
          kind: "tool",
          name: "Agent",
          input: {
            description: "background probe",
            prompt: "Read notes",
            subagent_type: "general-purpose",
            run_in_background: true,
          },
        },
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") }, delayMs: 50 },
        { kind: "text", text: "background read it" },
        { kind: "text", text: "Started it." },
      ]);
      await session.send("Delegate this in the background");
      for (let wait = 0; wait < 100 && fixture.remaining() > 0; wait++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      await session.close();
    });
    const permissions = ofKind(decisionsOf(await traceLines(id)), "permission");
    const background = permissions.find((decision) => decision.detail.tool === "Read");
    assert.ok(background, "the background sub-agent's decision was recorded");
    assert.equal(background.sessionId, id);
    assert.equal(background.agent?.type, "general-purpose");
  });

  await check("two sessions at once keep their decisions apart", async () => {
    const ids: string[] = [];
    await withRuntime({}, async (runtime) => {
      const a = await runtime.createSession({ permissionMode: "auto" });
      const b = await runtime.createSession({ permissionMode: "auto" });
      ids.push(a.id, b.id);
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") }, delayMs: 30 },
        { kind: "tool", name: "Glob", input: { pattern: "*.txt" }, delayMs: 30 },
        { kind: "text", text: "a done" },
        { kind: "text", text: "b done" },
      ]);
      await Promise.all([a.send("Session A"), b.send("Session B")]);
      await Promise.all([a.close(), b.close()]);
    });
    const [a, b] = await Promise.all(ids.map(async (id) => ofKind(decisionsOf(await traceLines(id)), "permission")));
    assert.equal(a!.length + b!.length, 2);
    assert.ok(a!.every((decision) => decision.sessionId === ids[0]));
    assert.ok(b!.every((decision) => decision.sessionId === ids[1]));
  });

  console.log("\n[6] off, failures, and cost");

  await check("trace.level off records no decision and decides the same", async () => {
    await setUserSettings({ harnesses: { quiet: { trace: { level: "off" } } } });
    const run = async (harness?: string) => {
      const start = fixture.requests.length;
      const outcomes: Array<{ isError: boolean }> = [];
      let id = "";
      await withRuntime(harness ? { harness: { name: harness } } : {}, async (runtime) => {
        const session = await runtime.createSession({ handlers: { permission: () => ({ decision: "deny" }) } });
        id = session.id;
        session.subscribe((event) => {
          if (event.type === "tool_completed") outcomes.push({ isError: event.result.isError === true });
        });
        fixture.script([
          {
            kind: "tools",
            calls: [
              { name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
              { name: "Write", input: { file_path: path.join(cwd, "y.txt"), content: "y" } },
              { name: "ToolSearch", input: { query: "select:EnterPlanMode" } },
            ],
          },
          { kind: "text", text: "ok" },
        ]);
        await session.send("Three calls");
        await session.close();
      });
      const bodies = fixture.requests
        .slice(start)
        .map((request) => JSON.stringify(request.body).replace(/toolu_\d+/g, "toolu_N"));
      return { id, bodies, outcomes };
    };
    const quiet = await run("quiet");
    const recorded = await run();
    assert.deepEqual(recorded.bodies, quiet.bodies, "requests are byte-identical");
    assert.deepEqual(recorded.outcomes, quiet.outcomes, "the same calls ran and were refused");
    await flushRequestTraces();
    const quietFile = await storage.getTracePath(cwd, quiet.id);
    assert.equal(await readFile(quietFile, "utf8").catch(() => null), null, "off writes no file");
    assert.deepEqual(
      decisionsOf(await traceLines(recorded.id))
        .map((decision) => decision.kind)
        .sort(),
      ["permission", "permission", "permission", "tool_search"],
    );
    await setUserSettings({});
  });

  await check("a record file that cannot be written leaves the decisions as they were", async () => {
    let id = "";
    let reason: string | undefined;
    await withRuntime({}, async (runtime) => {
      const session = await runtime.createSession({ permissionMode: "auto" });
      id = session.id;
      await mkdir(await storage.getTracePath(cwd, id), { recursive: true });
      fixture.script([
        { kind: "tool", name: "Read", input: { file_path: path.join(cwd, "notes.txt") } },
        { kind: "text", text: "fine" },
      ]);
      reason = (await session.send("Read")).reason;
      await session.close();
    });
    assert.equal(reason, "completed");
    assert.ok(traceWriteStats({ cwd, sessionId: id }).failedWrites >= 1);
    await rm(await storage.getTracePath(cwd, id), { recursive: true, force: true });
  });

  await check("a decision whose fields throw is dropped and nothing else changes", () => {
    const scope = createSessionScope();
    runInSessionScope(scope, () => {
      configureRequestTrace({ cwd, sessionId: () => storage.createSessionId(), persist: false, turnId: () => null });
      const id = recordDecision("permission", () => {
        throw new Error("broken fields");
      });
      assert.equal(id, undefined);
    });
  });

  await check("recording a decision costs well under a millisecond", async () => {
    const scope = createSessionScope();
    const timings: number[] = [];
    const sessionId = storage.createSessionId();
    await runInSessionScope(scope, async () => {
      configureRequestTrace({ cwd, sessionId: () => sessionId, persist: true, turnId: () => "turn" });
      for (let index = 0; index < 2000; index++) {
        const started = performance.now();
        recordDecision("permission", () => ({
          source: "permissions",
          outcome: "allow",
          toolUseId: `toolu_${index}`,
          input: { bytes: 42, hash: "0123456789abcdef", keys: ["file_path"] },
          detail: { tool: "Read", mode: "default", checked: "allow", step: "read-only", path: ["read-only"] },
        }));
        timings.push(performance.now() - started);
        if (index % 200 === 0) await flushRequestTraces();
      }
      await flushRequestTraces();
    });
    const sorted = [...timings].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)]!;
    const p95 = sorted[Math.floor(sorted.length * 0.95)]!;
    console.log(`    2000 decisions: p50 ${p50.toFixed(3)} ms, p95 ${p95.toFixed(3)} ms`);
    assert.ok(p95 < 1, `p95 ${p95.toFixed(3)} ms`);
    const lines = await traceLines(sessionId);
    assert.equal(decisionsOf(lines).length, 2000, "every record reached the file");
  });

  console.log(`\nDecision records: ${passed} passed, 0 failed.`);
} finally {
  await fixture.close();
  process.chdir(os.tmpdir());
  await rm(root, { recursive: true, force: true });
}
