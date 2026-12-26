/**
 * The evaluation runner, offline: tasks loaded and validated against their
 * reference solution, trials run with the scripted model (pass, fail,
 * timeout, an Agent error, the turn limit), the totals, and the comparison
 * of two runs.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runEvalCommand } from "./eval/cli.js";
import { gateProblems, runConditions } from "./eval/conditions.js";
import {
  type AgentCommand,
  executionError,
  modelSetup,
  newTally,
  REPOSITORY_ROOT,
  readRun,
  redact,
  runEval,
  runTrial,
  tallyLine,
} from "./eval/runner.js";
import { compareRuns, type EvalRun, renderReport, type TaskResult, totals, wilson } from "./eval/summary.js";
import { loadTasks, selectTasks, validateTask } from "./eval/tasks.js";
import { createAnthropicFixture, FIXTURE_MODEL, fixtureProfile } from "./fixtures/anthropicFixture.js";

const BROKEN = 'export function greet(name) {\n  return "Hi " + name;\n}\n';
const FIXED = 'export function greet(name) {\n  return "Hello, " + name + "!";\n}\n';
const PATCH = [
  "diff --git a/greet.mjs b/greet.mjs",
  "--- a/greet.mjs",
  "+++ b/greet.mjs",
  "@@ -1,3 +1,3 @@",
  " export function greet(name) {",
  '-  return "Hi " + name;',
  '+  return "Hello, " + name + "!";',
  " }",
  "",
].join("\n");
const CHECK = 'import { greet } from "./greet.mjs";\nprocess.exit(greet("Ada") === "Hello, Ada!" ? 0 : 1);\n';

/** A task directory whose check passes once `greet` returns the right greeting. */
async function writeTask(root: string, id: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const dir = path.join(root, id);
  await mkdir(path.join(dir, "workspace"), { recursive: true });
  await mkdir(path.join(dir, "hidden"), { recursive: true });
  await writeFile(path.join(dir, "workspace", "greet.mjs"), BROKEN);
  await writeFile(path.join(dir, "hidden", "check.mjs"), CHECK);
  await writeFile(path.join(dir, "solution.patch"), PATCH);
  await writeFile(
    path.join(dir, "task.json"),
    JSON.stringify({
      title: "Fix the greeting",
      prompt: "greet() should return `Hello, <name>!`. Fix greet.mjs.",
      language: "node",
      tags: ["fix"],
      capability: "Edit one file.",
      issues: [199],
      check: "node check.mjs",
      ...overrides,
    }),
  );
}

/** The Agent reads greet.mjs and writes the fix in one response. */
const writeFix = {
  kind: "tools" as const,
  calls: [
    { name: "Read", input: { file_path: "greet.mjs" } },
    { name: "Write", input: { file_path: "greet.mjs", content: FIXED } },
  ],
};

/** The Agent from this checkout's sources, so the test does not depend on a build. */
const agent: AgentCommand = {
  executable: process.execPath,
  args: ["--import", import.meta.resolve("tsx"), path.join(REPOSITORY_ROOT, "src", "entrypoint", "cli.ts")],
};

test("the Wilson interval stays inside 0 and 1 and narrows with more runs", () => {
  const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.001, `${actual}`);
  assert.deepEqual(wilson(0, 0), [0, 1]);
  const [noneLow, noneHigh] = wilson(0, 10);
  assert.equal(noneLow, 0);
  near(noneHigh, 0.2775);
  const [allLow, allHigh] = wilson(10, 10);
  near(allLow, 0.7225);
  assert.equal(allHigh, 1);
  const [low, high] = wilson(5, 10);
  near(low, 0.2366);
  near(high, 0.7634);
  const [wideLow, wideHigh] = wilson(36, 72);
  assert.ok(wideHigh - wideLow < high - low);
});

test("a stream is tallied into tool calls, tool errors and the result", () => {
  assert.equal(
    executionError("Error: Context window limit reached\n", "Let me check the repo.", "no result"),
    "Error: Context window limit reached",
  );
  assert.equal(executionError("startup warning", "upstream unavailable", "no result"), "upstream unavailable");
  const tally = newTally();
  const lines = [
    { type: "system", subtype: "init" },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Looking." },
          { type: "tool_use", id: "1", name: "Read", input: {} },
          { type: "tool_use", id: "2", name: "Bash", input: {} },
        ],
      },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "1", content: "ok" },
          { type: "tool_result", tool_use_id: "2", content: "boom", is_error: true },
        ],
      },
    },
    {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "3", name: "Read", input: {} }] },
    },
    { type: "result", subtype: "success", num_turns: 2 },
  ];
  for (const line of lines) tallyLine(tally, JSON.stringify(line));
  tallyLine(tally, "not json");
  tallyLine(tally, "");
  assert.equal(tally.toolCalls, 3);
  assert.equal(tally.toolErrors, 1);
  assert.deepEqual(tally.tools, { Read: 2, Bash: 1 });
  assert.equal(tally.result?.num_turns, 2);
});

test("a profile's key becomes a reference with its value kept apart", async () => {
  const literal = await modelSetup(
    { model: "main", models: { main: { protocol: "anthropic", model: "m", apiKey: "sk-literal-123456" } } },
    undefined,
    {},
  );
  assert.equal(literal.id, "main");
  assert.equal(literal.profile.apiKey, "${EVAL_MODEL_API_KEY}");
  assert.deepEqual(literal.credentials, { EVAL_MODEL_API_KEY: "sk-literal-123456" });
  assert.deepEqual(literal.secrets, ["sk-literal-123456"]);
  assert.ok(!JSON.stringify(literal.profile).includes("sk-literal"));

  const settings = {
    models: {
      a: { protocol: "openai-chat", model: "m", baseURL: "${GATEWAY}/v1", apiKey: "${MY_KEY}" },
      b: { protocol: "openai-chat", model: "m", authentication: { type: "none" } },
    },
    env: { GATEWAY: "https://gateway.example" },
    harnesses: { reviewer: {} },
  };
  const referenced = await modelSetup(settings, "a", { MY_KEY: "sk-from-env-123456" });
  assert.equal(referenced.profile.apiKey, "${MY_KEY}");
  assert.equal(referenced.profile.baseURL, "https://gateway.example/v1");
  assert.deepEqual(referenced.credentials, { MY_KEY: "sk-from-env-123456" });
  assert.deepEqual(referenced.harnesses, { reviewer: {} });
  assert.deepEqual((await modelSetup(settings, "b", {})).credentials, {});
  await assert.rejects(modelSetup(settings, undefined, {}), /choose a model profile with --model \(a, b\)/);
  await assert.rejects(modelSetup(settings, "c", {}), /profile "c" does not exist \(a, b\)/);
  await assert.rejects(modelSetup({}, undefined, {}), /no model profile is configured/);
  assert.equal(
    redact("key sk-from-env-123456 twice sk-from-env-123456", referenced.secrets),
    "key [redacted] twice [redacted]",
  );
});

test("totals, the report and the comparison of two runs", () => {
  const trial = (task: string, n: number, passed: boolean, outcome: "completed" | "timeout" = "completed") => ({
    task,
    trial: n,
    passed,
    outcome,
    turns: outcome === "timeout" ? null : 4,
    duration_ms: 2000,
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 },
    cost_usd: passed ? 0.01 : null,
    tool_calls: 3,
    tool_errors: 1,
    tools: { Read: 3 },
    check: { exit_code: passed ? 0 : 1, timed_out: false, duration_ms: 50 },
  });
  const task = (id: string, results: boolean[]): TaskResult => ({
    id,
    language: "node",
    tags: ["fix"],
    issues: [],
    trials: results.map((passed, index) => trial(id, index + 1, passed, passed ? "completed" : "timeout")),
  });
  const run = (tasks: TaskResult[]): EvalRun => ({
    schema_version: 1,
    started_at: "2026-01-01T00:00:00.000Z",
    finished_at: "2026-01-01T00:10:00.000Z",
    agent: { version: "1.0.0", harness: { name: "default", hash: "0123456789abcdef" }, commit: "abc1234" },
    model: { id: "main", protocol: "anthropic", model: "upstream" },
    trials_per_task: 3,
    tasks,
    totals: totals(tasks),
  });
  const baseline = run([
    task("a", [true, true, false]),
    task("b", [false, false, true]),
    task("gone", [true, true, true]),
  ]);
  const current = run([
    task("a", [false, false, true]),
    task("b", [true, true, true]),
    task("new", [true, false, false]),
  ]);

  assert.equal(current.totals.trials, 9);
  assert.equal(current.totals.passed, 5);
  assert.equal(current.totals.tasks_solved, 1);
  assert.deepEqual(current.totals.outcomes, { completed: 5, max_turns: 0, timeout: 4, error: 0 });
  assert.equal(current.totals.mean_turns, 4, "runs without a result are left out of the mean");
  assert.equal(current.totals.tokens.input_tokens, 900);
  assert.equal(current.totals.cost_usd, 0.05, "the cost adds up the runs that have one");
  assert.equal(totals([task("x", [false])]).cost_usd, null);

  const comparison = compareRuns(current, baseline);
  assert.deepEqual(comparison.regressed, [{ id: "a", before: "2/3", after: "1/3" }]);
  assert.deepEqual(comparison.fixed, [{ id: "b", before: "1/3", after: "3/3" }]);
  assert.deepEqual(comparison.added, ["new"]);
  assert.deepEqual(comparison.removed, ["gone"]);
  assert.equal(comparison.shared.tasks, 2);
  assert.equal(comparison.shared.before.passed, 3);
  assert.equal(comparison.shared.after.passed, 4);

  const report = renderReport(current, comparison);
  assert.match(report, /Pass rate: \*\*55\.6%\*\* of 9 runs \(95% interval 26\.7% to 81\.1%\)/);
  assert.match(report, /\| a \| 1\/3 \|/);
  assert.match(report, /No longer solved:\n\n- a: 2\/3 → 1\/3/);
  assert.match(report, /Newly solved:\n\n- b: 1\/3 → 3\/3/);
  assert.match(report, /Only in the baseline: gone/);
});

test("tasks are loaded, selected and validated against their reference solution", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-tasks-"));
  try {
    await writeTask(root, "greet-a");
    await writeTask(root, "greet-b", { tags: ["other"] });
    await mkdir(path.join(root, "not-a-task"));
    const tasks = await loadTasks(root);
    assert.deepEqual(
      tasks.map((task) => [task.id, task.timeoutSeconds, task.maxTurns, task.checkTimeoutSeconds]),
      [
        ["greet-a", 600, 40, 120],
        ["greet-b", 600, 40, 120],
      ],
    );
    assert.deepEqual(selectTasks(tasks, []).length, 2);
    assert.deepEqual(
      selectTasks(tasks, ["greet-b"]).map((task) => task.id),
      ["greet-b"],
    );
    assert.deepEqual(selectTasks(tasks, ["greet-*"]).length, 2);
    assert.deepEqual(
      selectTasks(tasks, ["tag:other"]).map((task) => task.id),
      ["greet-b"],
    );
    assert.throws(() => selectTasks(tasks, ["greet"]), /no task matches "greet"/);

    assert.deepEqual(await validateTask(tasks[0]!), { id: "greet-a", ok: true, problems: [] });

    // A check that passes before the work is done measures nothing.
    await writeTask(root, "always-passes", { check: "node -e 0" });
    // A reference solution that does not satisfy the check.
    await writeTask(root, "wrong-solution");
    await writeFile(path.join(root, "wrong-solution", "hidden", "check.mjs"), "process.exit(1);\n");
    const loaded = await loadTasks(root);
    const unsound = await validateTask(loaded.find((task) => task.id === "always-passes")!);
    assert.equal(unsound.ok, false);
    assert.match(unsound.problems.join("\n"), /passes on the untouched workspace/);
    const wrong = await validateTask(loaded.find((task) => task.id === "wrong-solution")!);
    assert.match(wrong.problems.join("\n"), /fails with solution\.patch applied/);

    let out = "";
    const io = { out: (text: string) => (out += text), err: (text: string) => (out += text), cwd: root };
    assert.equal(await runEvalCommand(["--validate", "--tasks-dir", root, "--tasks", "greet-*"], io), 0);
    assert.match(out, /ok {3}greet-a\nok {3}greet-b\n\n2 of 2 task\(s\) are sound\./);
    out = "";
    assert.equal(await runEvalCommand(["--validate", "--tasks-dir", root], io), 1);
    assert.match(out, /FAIL always-passes/);
    out = "";
    assert.equal(await runEvalCommand(["--list", "--tasks-dir", root, "--tasks", "tag:other"], io), 0);
    assert.equal(out, "greet-b  [node; other]  Fix the greeting\n");
    assert.equal(await runEvalCommand(["--trials", "0", "--tasks-dir", root], io), 2);
    assert.equal(await runEvalCommand(["--nope"], io), 2);

    await writeTask(root, "bad-field", { surprise: true });
    await assert.rejects(loadTasks(root), /bad-field.*task\.json/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the shipped tasks fail untouched and pass with their reference solutions", {
  skip: process.platform === "win32",
}, async () => {
  const tasks = await loadTasks(path.join(REPOSITORY_ROOT, "evals", "tasks"));
  assert.ok(tasks.length >= 24, "the full starter suite must be present");
  const challenges = await loadTasks(path.join(REPOSITORY_ROOT, "evals", "challenges"));
  assert.ok(challenges.length >= 6 && challenges.every((t) => t.tags.includes("challenge")));
  const repository = await loadTasks(path.join(REPOSITORY_ROOT, "evals", "repository-tasks"));
  assert.ok(repository.length >= 4 && repository.every((t) => t.tags.includes("repository")));
  const all = [...tasks, ...challenges, ...repository];
  for (let i = 0; i < all.length; i += 2) {
    const batch = await Promise.all(all.slice(i, i + 2).map((task) => validateTask(task)));
    for (const result of batch) assert.ok(result.ok, `${result.id}: ${result.problems.join("\n")}`);
  }
});

test("trials with the scripted model: pass, fail, timeout, an Agent error and the turn limit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-run-"));
  const fixture = createAnthropicFixture();
  await fixture.start();
  try {
    const tasksDir = path.join(root, "tasks");
    await writeTask(tasksDir, "greet");
    await writeTask(tasksDir, "slow", { timeoutSeconds: 3 });
    await writeTask(tasksDir, "one-turn", { maxTurns: 1 });
    const tasks = await loadTasks(tasksDir);
    const byId = (id: string) => tasks.find((task) => task.id === id)!;
    const model = await modelSetup({ models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) } }, FIXTURE_MODEL, {});
    const trial = (id: string, n: number, keepWorkspace = false) =>
      runTrial({
        task: byId(id),
        trial: n,
        agent,
        model,
        outDir: path.join(root, "out", id, String(n)),
        keepWorkspace,
      });
    const saved = (id: string, n: number, file: string) =>
      readFile(path.join(root, "out", id, String(n), file), "utf8");

    // Pass: the Agent writes the fix. The reply repeats the key, which must not be saved.
    fixture.script([writeFix, { kind: "text", text: "Fixed. The key is fixture-token." }]);
    const passed = await trial("greet", 1, true);
    assert.equal(passed.result.passed, true);
    assert.equal(passed.result.outcome, "completed");
    assert.equal(passed.result.turns, 2, "the tool call and the closing reply");
    assert.equal(passed.result.tool_calls, 2);
    assert.equal(passed.result.tool_errors, 0);
    assert.deepEqual(passed.result.tools, { Read: 1, Write: 1 });
    assert.ok(passed.result.usage && passed.result.usage.input_tokens > 0);
    assert.equal(passed.result.cost_usd, null, "the scripted model has no price");
    assert.equal(passed.result.check.exit_code, 0);
    assert.equal(passed.harness?.name, "default");
    assert.equal(fixture.requests[0]!.headers["x-api-key"], "fixture-token");
    const stream = await saved("greet", 1, "stream.jsonl");
    assert.ok(stream.includes("The key is [redacted]."), "the key is removed from what is saved");
    assert.ok(!stream.includes("fixture-token"));
    assert.match(await saved("greet", 1, "diff.patch"), /\+ {2}return "Hello, " \+ name \+ "!";/);
    assert.match(await saved("greet", 1, "check.log"), /^\$ node check\.mjs\n[\s\S]*exit code: 0\n$/);
    assert.ok((await saved("greet", 1, "trace.ndjson")).trim().length > 0, "the request records are kept");
    // The key reached the Agent through the trial's credential file; the settings hold a reference.
    const kept = (await saved("greet", 1, "workspace.txt")).trim();
    const settings = await readFile(path.join(kept, "home", ".easy-agent", "settings.json"), "utf8");
    assert.ok(settings.includes("${EVAL_MODEL_API_KEY}") && !settings.includes("fixture-token"));
    assert.ok(!(await readFile(path.join(kept, "workspace", "greet.mjs"), "utf8")).includes("Hi "));
    await rm(kept, { recursive: true, force: true });

    // Fail: the Agent answers without changing anything.
    fixture.script([{ kind: "text", text: "It already works." }]);
    const failed = await trial("greet", 2);
    assert.equal(failed.result.passed, false);
    assert.equal(failed.result.outcome, "completed");
    assert.equal(failed.result.check.exit_code, 1);
    assert.equal((await saved("greet", 2, "diff.patch")).trim(), "");

    // An error from the model ends the run; the check still decides, and fails.
    fixture.script([{ kind: "error", status: 400, message: "the scripted model refused" }]);
    const errored = await trial("greet", 3);
    assert.equal(errored.result.passed, false);
    assert.equal(errored.result.outcome, "error");
    assert.ok(errored.result.error && errored.result.error.length > 0);

    // The turn limit: one tool turn is allowed and the Agent asks for more.
    fixture.script([writeFix, writeFix, { kind: "text", text: "never reached" }]);
    const limited = await trial("one-turn", 1);
    assert.equal(limited.result.outcome, "max_turns");
    assert.equal(limited.result.passed, true, "the work was done before the limit, and the check says so");

    // Timeout: the reply comes after the task's limit; the Agent is stopped.
    fixture.script([{ kind: "text", text: "too late", delayMs: 8000 }]);
    const slow = await trial("slow", 1);
    assert.equal(slow.result.outcome, "timeout");
    assert.equal(slow.result.passed, false);
    assert.equal(slow.result.turns, null);
    assert.match(slow.result.error ?? "", /no result after 3s/);
    assert.ok(slow.result.duration_ms >= 3000 && slow.result.duration_ms < 8000);
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the CLI gate keeps evidence of a regression even when total passes stay constant", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-gate-"));
  try {
    const tasksDir = path.join(root, "tasks");
    for (const id of ["left", "right"]) {
      await writeTask(tasksDir, id);
      await writeFile(path.join(tasksDir, id, "workspace", "side"), id);
    }
    const config = path.join(root, "settings.json");
    await writeFile(
      config,
      JSON.stringify({
        model: "local",
        models: { local: { protocol: "openai-chat", model: "local", authentication: { type: "none" } } },
      }),
    );
    const script = path.join(root, "agent.mjs");
    await writeFile(
      script,
      [
        'import {readFileSync,writeFileSync} from "node:fs";',
        'if(process.argv.includes("--version")) console.log("1.0.0");',
        'else { if(process.argv.includes(readFileSync("side","utf8"))) writeFileSync("greet.mjs", ' +
          JSON.stringify(FIXED) +
          ");",
        'console.log(JSON.stringify({type:"result",subtype:"success",harness:{name:"default",hash:"test"}})); }',
      ].join("\n"),
    );
    let log = "";
    const io = {
      cwd: root,
      out: (s: string) => {
        log += s;
      },
      err: (s: string) => {
        log += s;
      },
    };
    const common = ["--config", config, "--tasks-dir", tasksDir, "--trials", "3", "--concurrency", "1"];
    const args = (side: string, dir: string) => [
      ...common,
      "--agent",
      "node -e import(" + JSON.stringify(pathToFileURL(script).href) + ") -- " + side,
      "--out",
      dir,
    ];
    assert.equal(await runEvalCommand(args("left", "before"), io), 0);
    const gate = ["--baseline", "before/results.json", "--gate"];
    assert.equal(await runEvalCommand([...args("right", "after"), ...gate], io), 1);
    assert.match(log, /Gate failed: left: 3\/3 -> 0\/3/);
    const after = await readRun(path.join(root, "after", "results.json"));
    assert.equal(after.totals.passed, 3);
    log = "";
    assert.equal(await runEvalCommand([...args("left", "unchanged"), ...gate], io), 0);
    assert.match(log, /Gate passed/);
    await writeFile(path.join(tasksDir, "right", "workspace", "side"), "different bytes");
    log = "";
    assert.equal(await runEvalCommand([...args("left", "incomparable"), ...gate], io), 1);
    assert.match(log, /incomparable baseline: different run condition: suite/);
    await assert.rejects(readFile(path.join(root, "incomparable", "results.json")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a run writes results and a report, and compares with a baseline", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-summary-"));
  const fixture = createAnthropicFixture();
  await fixture.start();
  try {
    const tasksDir = path.join(root, "tasks");
    await writeTask(tasksDir, "greet-a");
    await writeTask(tasksDir, "greet-b");
    const tasks = await loadTasks(tasksDir);
    const model = await modelSetup({ models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) } }, FIXTURE_MODEL, {});
    const solve = [writeFix, { kind: "text" as const, text: "done" }];
    const skip = [{ kind: "text" as const, text: "nothing to do" }];

    // One run at a time, trial by trial: a#1, b#1, a#2, b#2.
    fixture.script([...solve, ...skip, ...solve, ...skip]);
    const seen: string[] = [];
    const first = await runEval({
      tasks,
      agent,
      model,
      trials: 2,
      concurrency: 1,
      outDir: path.join(root, "first"),
      onTrial: (result, done, total) => seen.push(`${done}/${total} ${result.task}#${result.trial} ${result.passed}`),
    });
    assert.deepEqual(seen, ["1/4 greet-a#1 true", "2/4 greet-b#1 false", "3/4 greet-a#2 true", "4/4 greet-b#2 false"]);
    assert.equal(first.run.totals.passed, 2);
    assert.equal(first.run.totals.tasks_solved, 1);
    assert.equal(first.run.model.id, FIXTURE_MODEL);
    assert.equal(first.run.agent.harness?.name, "default");
    assert.match(first.run.agent.version, /^\d+\.\d+\.\d+/);
    const written = await readRun(path.join(root, "first", "results.json"));
    assert.deepEqual(written, first.run);
    assert.match(await readFile(path.join(root, "first", "summary.md"), "utf8"), /\| greet-a \| 2\/2 \|/);

    // The other way round, compared with the first run.
    fixture.script([...skip, ...solve, ...skip, ...solve]);
    const second = await runEval({
      tasks,
      agent,
      model,
      trials: 2,
      concurrency: 1,
      outDir: path.join(root, "second"),
      baseline: written,
    });
    assert.deepEqual(second.comparison?.regressed, [{ id: "greet-a", before: "2/2", after: "0/2" }]);
    assert.deepEqual(second.comparison?.fixed, [{ id: "greet-b", before: "0/2", after: "2/2" }]);
    assert.match(await readFile(path.join(root, "second", "summary.md"), "utf8"), /## Compared with the baseline/);
    assert.match(written.conditions?.suite ?? "", /^[a-f0-9]{64}$/);
    assert.ok(gateProblems(second.run, written).some((message) => message.includes("three trials")));
    const full = (run: EvalRun): EvalRun => ({
      ...run,
      trials_per_task: 3,
      tasks: run.tasks.map((t) => ({
        ...t,
        trials: [...t.trials, { ...t.trials[0]!, trial: 3 }],
      })),
    });
    const base = full(written);
    assert.deepEqual(gateProblems(base, base), []);
    const slipped = full(written);
    slipped.tasks[0]!.trials[2] = { ...slipped.tasks[0]!.trials[2]!, passed: false };
    assert.ok(gateProblems(slipped, base).some((m) => m.includes("3/3 -> 2/3")));
    slipped.tasks[0]!.trials[2] = { ...base.tasks[0]!.trials[2]!, outcome: "error" };
    assert.ok(gateProblems(slipped, base).some((m) => m.includes("normally completed passes 3 -> 2")));
    assert.ok(gateProblems(full(second.run), base).some((m) => m.includes("greet-a: 3/3") && m.includes("0/3")));
    const partial = { ...base, tasks: base.tasks.slice(1) };
    assert.ok(gateProblems(partial, base).length);
    const missing = { ...base, tasks: base.tasks.map((t) => ({ ...t, trials: t.trials.slice(0, 2) })) };
    assert.ok(gateProblems(missing, base).length);
    await writeFile(path.join(tasksDir, "greet-a", "hidden", "check.mjs"), CHECK + "// a new revision\n");
    const changed = await runConditions(tasks, model, 1, false);
    assert.notEqual(changed.suite, written.conditions?.suite);
    assert.ok(gateProblems({ ...base, conditions: changed }, base).length);
    assert.ok(!JSON.stringify(changed).includes("fixture-token"));
    await assert.rejects(readRun(path.join(root, "second", "summary.md")), /not a results file/);
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});
