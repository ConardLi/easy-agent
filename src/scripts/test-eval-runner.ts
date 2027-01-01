/**
 * The evaluation runner, offline: tasks loaded and validated against their
 * reference solution, trials run with the scripted model (pass, fail,
 * timeout, an Agent error, the turn limit), the totals, and the comparison
 * of two runs.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseSandboxSettings, resolveSandboxList } from "../sandbox/settings.js";
import { decideSandboxExecution } from "../sandbox/shouldUseSandbox.js";
import { budgetLabel, mainRequestLimits, outputBudget } from "./eval/budget.js";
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
import {
  compareRuns,
  type EvalRun,
  renderReport,
  type TaskResult,
  totals,
  type TrialResult,
  wilson,
} from "./eval/summary.js";
import { loadSuiteTasks, loadTasks, prepareWorkspace, runCheck, selectTasks, validateTask } from "./eval/tasks.js";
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

test("the catalog supports combined, per-category and custom runs without silently broadening the selection", async () => {
  const root = path.join(REPOSITORY_ROOT, "evals");
  const all = await loadSuiteTasks(root, "all");
  const general = await loadSuiteTasks(root, "general");
  assert.ok(general.length >= 18);
  assert.deepEqual(selectTasks(all, ["tag:general"]), general);
  assert.deepEqual(
    selectTasks(all, ["category:coding"]),
    all.filter((task) => ["tasks", "challenges", "repository-tasks"].includes(task.suite)),
  );
  assert.deepEqual(
    selectTasks(all, ["category:research", "tag:research"]),
    all.filter((t) => t.category === "research" || t.tags.includes("research")),
  );
  assert.throws(() => selectTasks(all, ["category:typo"]), /no task matches/);
  await assert.rejects(loadSuiteTasks(root, "../"), /unknown evaluation suite/);
  let out = "";
  const io = {
    cwd: root,
    out: (s: string) => {
      out += s;
    },
    err: () => {},
  };
  assert.equal(await runEvalCommand(["--list", "--suite", "general", "--tasks", "category:conversation"], io), 0);
  assert.match(out, /conversation-clarify .*conversation \/ answer/);
  assert.doesNotMatch(out, /node-fix-pagination|research-group-visit/);
  out = "";
  assert.equal(await runEvalCommand(["--list", "--track", "objective"], io), 0);
  assert.match(out, /node-fix-pagination/);
  assert.match(out, /office-ledger-rollup/);
  assert.doesNotMatch(out, /writing-|dialogue-proof|live-seismic-timeline/);
  assert.equal(await runEvalCommand(["--gate", "--baseline", "other", "--milestones"], io), 2);
  assert.equal(await runEvalCommand(["--gate", "--baseline", "other", "--track", "live"], io), 2);
  assert.equal(await runEvalCommand(["--list", "--suite", "general", "--tasks-dir", "tasks"], io), 2);
});

test("answer delivery grades only the successful final reply and fingerprints the reference", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-answer-"));
  try {
    const dir = path.join(root, "answer");
    const spec = { language: undefined, category: "conversation", delivery: "answer" };
    await writeTask(root, "answer", spec);
    await rm(path.join(dir, "solution.patch"));
    const reference = path.join(dir, "solution.txt");
    await writeFile(reference, "42\n");
    const checker = path.join(dir, "hidden", "check.mjs");
    await writeFile(checker, 'import fs from "node:fs";process.exit(fs.readFileSync(0,"utf8").trim()==="42"?0:1);');
    const [task] = await loadTasks(root);
    assert.ok(task);
    assert.equal((await validateTask(task)).ok, true);
    const model = await modelSetup(
      { models: { local: { model: "local", protocol: "openai-chat", authentication: { type: "none" } } } },
      "local",
      {},
    );
    const before = await runConditions([task], model, 1, false);
    assert.equal(before.temporaryFiles, "private");
    const different = { ...model, profile: { ...model.profile, discovery: { verified: { tools: false } } } };
    assert.notEqual((await runConditions([task], different, 1, false)).profile, before.profile);
    await writeFile(reference, "43");
    assert.notEqual((await runConditions([task], model, 1, false)).suite, before.suite);
    assert.equal((await validateTask(task)).ok, false);
    const fake = path.join(root, "fake.mjs");
    const trial = async (trial: number, text: string, status = 0, events: string[] = []) => {
      await writeFile(
        fake,
        [
          'import { realpathSync, writeFileSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join, dirname } from "node:path";',
          'const scratch = join(dirname(process.cwd()), "tmp");',
          'if (realpathSync(tmpdir()) !== realpathSync(scratch) || ["TEMP", "TMP", "TMPDIR"].some(k => process.env[k] !== tmpdir())) throw Error("shared temp");',
          'if (dirname(process.env.TMPPREFIX) !== tmpdir()) throw Error("shared shell temp");',
          'if (process.env.CLAUDE_CODE_TMPDIR !== tmpdir()) throw Error("shared sandbox temp");',
          'writeFileSync(join(scratch, "reused-name"), "local", {flag:"wx"});',
          'console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"42"}]}}));',
          ...events,
          `console.log(JSON.stringify({type:"result",subtype:"success",result:${JSON.stringify(text)}}));`,
          `process.exitCode=${status};`,
        ].join("\n"),
      );
      return (
        await runTrial({
          task,
          model,
          trial,
          env: { TMPDIR: root, TMP: root, TEMP: root, TMPPREFIX: root },
          agent: { executable: process.execPath, args: [fake] },
          outDir: path.join(root, String(trial)),
        })
      ).result;
    };
    assert.equal((await trial(1, "42")).passed, true);
    assert.equal(await readFile(path.join(root, "1", "answer.txt"), "utf8"), "42");
    assert.equal((await trial(2, "41")).passed, false, "do not grade an earlier assistant message");
    assert.equal((await trial(3, "42", 1)).passed, false, "a failed command did not deliver a final answer");
    const tool = 'console.log(JSON.stringify({type:"assistant",message:{content:[{type:"tool_use",name:"Read"}]}}));';
    const reply = 'console.log(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"42"}]}}));';
    assert.equal((await trial(4, "42", 0, [tool])).passed, false, "a pre-tool draft is not a final answer");
    assert.equal((await trial(5, "42", 0, [tool, reply])).passed, true);
    await writeFile(reference, "42");
    await writeFile(checker, "process.exit(0)");
    assert.match((await validateTask(task)).problems.join(" "), /untouched/);
    await writeTask(root, "invalid", { ...spec, allowedChanges: ["stray.txt"] });
    await assert.rejects(loadTasks(root), /read-only/);
    for (const file of ["../outside", "/abs", "nested/../file", "a\\b", ".git/config", "eval_checks/check.mjs"]) {
      await writeTask(root, "invalid", { allowedChanges: [file] });
      await assert.rejects(loadTasks(root), /workspace-relative/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a constrained workspace can require an independently checked final reply", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-joint-"));
  try {
    const dir = path.join(root, "joint");
    const spec = { language: undefined, category: "documents", allowedChanges: ["greet.mjs"], requireAnswer: true };
    await writeTask(root, "joint", spec);
    const [task] = await loadTasks(root);
    assert.ok(task);
    assert.match((await validateTask(task)).problems.join(), /solution.txt is missing/);
    const reference = path.join(dir, "solution.txt");
    const checker = path.join(dir, "hidden", "check.mjs");
    const correct = '{"word":"Hello"}';
    await writeFile(reference, correct);
    const reply = 'import fs from "node:fs"; const reply = fs.readFileSync(0,"utf8");';
    const file = 'import { greet } from "./greet.mjs"; const file = greet("Ada") === "Hello, Ada!";';
    const checks = async (condition: string) =>
      writeFile(
        checker,
        [reply, file, 'console.log("artifact", file);', `process.exitCode = ${condition} ? 0 : 1;`].join("\n"),
      );
    await checks("file");
    assert.match((await validateTask(task)).problems.join(), /without the required answer/);
    await checks("reply");
    assert.match((await validateTask(task)).problems.join(), /without the required files/);
    await checks(`file && reply === ${JSON.stringify(correct)}`);
    assert.deepEqual((await validateTask(task)).problems, []);
    const model = await modelSetup(
      { models: { local: { model: "local", protocol: "openai-chat", authentication: { type: "none" } } } },
      "local",
      {},
    );
    const fingerprint = async () => (await runConditions([task], model, 1, false)).suite;
    const base = await fingerprint();
    await writeFile(reference, "wrong");
    assert.notEqual(await fingerprint(), base);
    await writeFile(reference, correct);
    await writeFile(path.join(dir, "solution.patch"), PATCH + "\n");
    assert.notEqual(await fingerprint(), base);

    const fake = path.join(root, "fake.mjs");
    const run = async (trial: number, result: string, code: number) => {
      await writeFile(
        fake,
        [
          'import fs from "node:fs";',
          `fs.writeFileSync("greet.mjs", ${JSON.stringify(FIXED)});`,
          `console.log(JSON.stringify({type:"result",subtype:"success",result:${JSON.stringify(result)}}));`,
          `process.exitCode = ${code};`,
        ].join("\n"),
      );
      return (
        await runTrial({
          task,
          model,
          trial,
          agent: { executable: process.execPath, args: [fake] },
          outDir: path.join(root, String(trial)),
          milestones: true,
        })
      ).result;
    };
    assert.equal((await run(1, correct, 0)).passed, true);
    assert.equal(await readFile(path.join(root, "1", "answer.txt"), "utf8"), correct);
    const timing = JSON.parse(await readFile(path.join(root, "1", "milestones.json"), "utf8"));
    assert.match(timing.skipped, /without a final reply/);
    assert.equal((await run(2, "wrong", 0)).passed, false);
    assert.equal((await run(3, correct, 1)).passed, false);
    const log = await readFile(path.join(root, "3", "check.log"), "utf8");
    assert.match(log, /missing final answer/);
    assert.match(log, /artifact true/);
    assert.equal((await run(4, '{"word":"bye","word":"Hello"}', 0)).passed, false);
    assert.match(await readFile(path.join(root, "4", "check.log"), "utf8"), /duplicate JSON key/);
    await writeTask(root, "invalid", { requireAnswer: true });
    await assert.rejects(loadTasks(root), /requires workspace delivery with allowedChanges/);
    await writeTask(root, "invalid", { requireAnswer: true, delivery: "answer" });
    await assert.rejects(loadTasks(root), /requires workspace delivery with allowedChanges/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the final tree protects original files and catches extra or redirected outputs before checks run", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-scope-"));
  try {
    await writeTask(root, "files", { category: "documents", language: undefined, allowedChanges: ["out/summary.txt"] });
    const [task] = await loadTasks(root);
    assert.ok(task);
    await writeFile(path.join(task.dir, "hidden", "check.mjs"), "process.exit(0);");
    const ws = path.join(root, "ws");
    await prepareWorkspace(task, ws);
    const check = () => runCheck(task, ws, process.env);
    await mkdir(path.join(ws, "out"));
    const file = path.join(ws, "out", "summary.txt");
    await symlink(path.join(ws, "greet.mjs"), file);
    assert.match((await check()).output, /out\/summary.txt/);
    await rm(file);
    await writeFile(file, "ok");
    await writeFile(path.join(ws, "greet.mjs"), "edited");
    assert.match((await check()).output, /greet.mjs/);
    await writeFile(path.join(ws, "greet.mjs"), BROKEN);
    await writeFile(path.join(ws, ".git", "info", "exclude"), "scratch\n");
    await writeFile(path.join(ws, "scratch"), "ignored");
    assert.match((await check()).output, /scratch/);
    await rm(path.join(ws, "scratch"));
    const readOnly = { ...task, delivery: "answer" as const, allowedChanges: undefined };
    assert.match((await runCheck(readOnly, ws, process.env, "ok")).output, /unexpected workspace/);
    assert.match((await runCheck(readOnly, ws, process.env, "  ")).output, /missing final answer/);
    assert.equal((await check()).passed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The shared deadline includes cold process startup, RPC setup and any prior
// tools. Both fixtures must reach the intended model request before it expires.
const INTERRUPT_SECONDS = 10;
const LATE_REPLY_MS = (INTERRUPT_SECONDS + 5) * 1000;

// Only a terminal report can supply turn and usage counters.
function checkTimeout(result: TrialResult, stream: string, turns: number): void {
  assert.equal(result.outcome, "timeout");
  const tally = newTally();
  for (const line of stream.split("\n")) tallyLine(tally, line);
  if (tally.result?.timed_out === true) {
    assert.equal(tally.result.is_error, true);
    assert.equal(result.error, "Agent reported that the task deadline expired");
    assert.equal(result.turns, turns);
    assert.equal(result.usage?.input_tokens, (turns - 1) * 10);
    assert.equal(result.usage?.output_tokens, (turns - 1) * 5);
  } else {
    assert.equal(result.error, `no result after ${INTERRUPT_SECONDS}s`);
    assert.equal(result.turns, null);
    assert.equal(result.usage, null);
  }
}

test("the evaluation output budget supersedes a daily preference but respects model limits and explicit diagnostics", () => {
  const profile = {
    protocol: "openai-chat",
    model: "local",
    maxTokens: 8192,
    capabilities: { contextWindow: 200_000 },
  };
  assert.equal(outputBudget(profile).maxOutputTokens, 32_768);
  assert.match(budgetLabel(outputBudget(profile, 32_000)), /standard/);
  assert.match(budgetLabel(outputBudget(profile, 8192)), /8192 .*diagnostic/);
  const capped = outputBudget({ ...profile, capabilities: { ...profile.capabilities, maxOutputTokens: 4096 } });
  assert.equal(capped.maxOutputTokens, 4096);
  assert.match(budgetLabel(capped), /model-limited/);
  assert.equal(outputBudget({ ...profile, capabilities: { contextWindow: 16_000 } }).maxOutputTokens, 15_999);
  assert.equal(outputBudget({ ...profile, capabilities: {} }).outputBudgetMode, "estimate-limited");
  assert.equal(
    outputBudget({ ...profile, discovery: { declared: { maxOutputTokens: 16_384 } } }).maxOutputTokens,
    16_384,
  );
  assert.throws(() => outputBudget(profile, 0), /positive integer/);
  const request = (purpose: string, maxTokens?: number) =>
    JSON.stringify({ type: "request", purpose, params: { maxTokens } });
  assert.deepEqual(
    mainRequestLimits([
      [
        request("classifier", 32),
        request("main", 32_768),
        request("compaction", 8192),
        request("main"),
        request("main", 8192),
      ].join("\n"),
    ]),
    [32_768, null, 8192],
  );
});

test("sandboxed trials block bypass and fallback, and a damaged checkout cannot earn a pass", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-integrity-"));
  try {
    await writeTask(root, "greet");
    const [task] = await loadTasks(root);
    assert.ok(task);
    const model = await modelSetup(
      { models: { local: { model: "local", protocol: "openai-chat", authentication: { type: "none" } } } },
      "local",
      {},
    );
    const fake = path.join(root, "agent.mjs");
    const parentGit = path.join(root, "parent.git");
    const trial = async (trial: number, sandbox: boolean, action = "") => {
      const outDir = path.join(root, String(trial));
      await writeFile(
        fake,
        [
          'import { copyFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const settings = JSON.parse(readFileSync(join(process.env.HOME, ".easy-agent", "settings.json")));',
          `writeFileSync(${JSON.stringify(path.join(outDir, "policy.json"))}, JSON.stringify(settings.sandbox ?? null));`,
          `writeFileSync("greet.mjs", ${JSON.stringify(FIXED)});`,
          action,
          'console.log(JSON.stringify({ type: "result", subtype: "success", num_turns: 2 }));',
        ].join("\n"),
      );
      return (
        await runTrial({
          task,
          model,
          trial,
          sandbox,
          outDir,
          env: { GIT_INDEX_FILE: path.join(root, "inherited-index") },
          agent: { executable: process.execPath, args: [fake] },
        })
      ).result;
    };
    const policy = async (n: number) => JSON.parse(await readFile(path.join(root, String(n), "policy.json"), "utf8"));
    assert.equal((await trial(1, false)).passed, true);
    assert.equal(await policy(1), null);
    await assert.rejects(readFile(path.join(root, "inherited-index")), { code: "ENOENT" });
    assert.equal((await trial(2, true)).passed, true);
    const settings = resolveSandboxList([parseSandboxSettings(await policy(2))]);
    const shell = { command: "echo ok", dangerouslyDisableSandbox: true };
    const available = {
      platform: process.platform,
      backend: "seatbelt" as const,
      supported: true,
      available: true,
      errors: [],
      warnings: [],
    };
    assert.equal(decideSandboxExecution(shell, settings, available).mode, "sandbox");
    assert.equal(decideSandboxExecution(shell, settings, { ...available, available: false }).mode, "blocked");

    // Move the repository into a fixture parent without deleting anything.
    // A plain git add from the orphaned workspace would now stage into that parent.
    const lost = await trial(
      3,
      true,
      [
        `const parent = ${JSON.stringify(parentGit)};`,
        'renameSync(".git", parent);',
        'copyFileSync(join(parent, "index"), parent + ".original");',
        'writeFileSync("../.git", "gitdir: " + parent + "\\n");',
      ].join("\n"),
    );
    assert.equal(lost.outcome, "completed");
    assert.equal(lost.turns, 2);
    assert.equal(lost.passed, false);
    assert.equal(lost.check.exit_code, null);
    assert.deepEqual(await readFile(path.join(parentGit, "index")), await readFile(parentGit + ".original"));
    assert.match(await readFile(path.join(root, "3", "check.log"), "utf8"), /Failed to capture workspace diff/);
    const locked = await trial(4, false, 'writeFileSync(".git/index.lock", "busy");');
    assert.equal(locked.passed, false);
    assert.match(await readFile(path.join(root, "4", "diff.patch"), "utf8"), /git add failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trials with the scripted model: pass, fail, timeout, an Agent error and the turn limit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-run-"));
  const fixture = createAnthropicFixture();
  await fixture.start();
  try {
    const tasksDir = path.join(root, "tasks");
    await writeTask(tasksDir, "greet");
    await writeTask(tasksDir, "slow", { timeoutSeconds: INTERRUPT_SECONDS });
    await writeTask(tasksDir, "one-turn", { maxTurns: 1 });
    const tasks = await loadTasks(tasksDir);
    const byId = (id: string) => tasks.find((task) => task.id === id)!;
    const model = await modelSetup({ models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) } }, FIXTURE_MODEL, {});
    model.profile.maxTokens = 8192;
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
    assert.deepEqual(passed.result.output_limits, [32_768, 32_768]);
    assert.deepEqual(
      fixture.requests.map((r) => r.body.max_tokens),
      passed.result.output_limits,
    );
    assert.equal(model.profile.maxTokens, 8192);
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
    fixture.script([{ kind: "text", text: "too late", delayMs: LATE_REPLY_MS }]);
    const requestsBeforeInterrupt = fixture.requests.length;
    const started = Date.now();
    const slow = await trial("slow", 1);
    assert.equal(fixture.requests.length - requestsBeforeInterrupt, 1, "the first model request was in flight");
    checkTimeout(slow.result, await saved("slow", 1, "stream.jsonl"), 1);
    assert.equal(slow.result.passed, false);
    // The absolute deadline is set before the process starts.
    assert.ok(Date.now() - started >= INTERRUPT_SECONDS * 1000 && slow.result.duration_ms < LATE_REPLY_MS);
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
        models: {
          local: {
            protocol: "openai-chat",
            model: "local",
            authentication: { type: "none" },
            maxTokens: 8192,
            capabilities: { contextWindow: 200_000 },
          },
        },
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
        'const dir=process.env.HOME+"/.easy-agent/";',
        'const maxTokens=process.argv.includes("drift") ? 8192 : JSON.parse(readFileSync(dir+"settings.json","utf8")).models.local.maxTokens;',
        'writeFileSync(dir+"mock.trace.ndjson",JSON.stringify({type:"request",purpose:"main",params:{maxTokens}})+"\\n");',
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
    assert.match(log, /32768 .*standard.*profile 8192 overridden in trial only/);
    assert.equal(JSON.parse(await readFile(config, "utf8")).models.local.maxTokens, 8192);
    const gate = ["--baseline", "before/results.json", "--gate"];
    assert.equal(await runEvalCommand([...args("right", "after"), ...gate], io), 1);
    assert.match(log, /Gate failed: left: 3\/3 -> 0\/3/);
    const after = await readRun(path.join(root, "after", "results.json"));
    assert.equal(after.totals.passed, 3);
    log = "";
    assert.equal(await runEvalCommand([...args("left", "unchanged"), ...gate], io), 0);
    assert.match(log, /Gate passed/);
    const diagnostic = ["--max-output-tokens", "8192"];
    assert.equal(await runEvalCommand([...args("left", "invalid"), ...gate, ...diagnostic], io), 2);
    assert.match(log, /diagnostic output budgets/);
    assert.equal(
      await runEvalCommand([...args("left", "mismatch"), "--baseline", "before/results.json", ...diagnostic], io),
      1,
    );
    assert.match(log, /incomparable baseline: missing or different output budget/);
    assert.equal(await runEvalCommand([...args("left", "low"), ...diagnostic], io), 0);
    const low = await readRun(path.join(root, "low", "results.json"));
    assert.equal(low.conditions?.requestedOutputTokens, 8192);
    assert.deepEqual(low.tasks[0]!.trials[0]!.output_limits, [8192]);
    assert.match(gateProblems(low, low).join(" "), /diagnostic output budgets/);
    log = "";
    assert.equal(await runEvalCommand([...args("drift", "drift"), ...gate], io), 1);
    assert.match(log, /Output budget unverified/);
    assert.doesNotMatch(log, /Compared with the baseline|Gate passed/);
    const drift = await readRun(path.join(root, "drift", "results.json"));
    assert.equal(drift.conditions?.maxOutputTokens, 32_768);
    assert.deepEqual(drift.tasks[0]!.trials[0]!.output_limits, [8192]);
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
    assert.equal(base.conditions?.sandboxPolicy, "default");
    const strict = { ...base, conditions: await runConditions(tasks, model, 1, true) };
    assert.equal(strict.conditions.sandboxPolicy, "required");
    assert.deepEqual(gateProblems(strict, strict), []);
    assert.match(gateProblems(strict, base).join(" "), /different run condition: sandboxPolicy/);
    const legacy = structuredClone(strict);
    Reflect.deleteProperty(legacy.conditions, "sandboxPolicy");
    assert.match(gateProblems(strict, legacy).join(" "), /invalid run condition: sandboxPolicy/);
    assert.match(gateProblems(legacy, legacy).join(" "), /invalid run condition: sandboxPolicy/);
    const inconsistent = structuredClone(strict);
    inconsistent.conditions.sandbox = false;
    assert.match(gateProblems(inconsistent, inconsistent).join(" "), /inconsistent sandbox policy/);
    const capped = structuredClone(base);
    Object.assign(
      capped.conditions!,
      outputBudget({ ...model.profile, capabilities: { contextWindow: 200_000, maxOutputTokens: 8192 } }),
    );
    for (const task of capped.tasks)
      for (const trial of task.trials) trial.output_limits = trial.output_limits!.map(() => 8192);
    assert.match(gateProblems(capped, capped).join(" "), /requires a standard/);
    assert.match(gateProblems(capped, base).join(" "), /different run condition: maxOutputTokens/);
    capped.conditions!.outputBudgetMode = "standard";
    assert.match(gateProblems(capped, capped).join(" "), /inconsistent output budget/);
    const unverified = structuredClone(base);
    delete unverified.tasks[0]!.trials[0]!.output_limits;
    assert.match(gateProblems(base, unverified).join(" "), /missing or mismatched main request limit/);
    unverified.tasks[0]!.trials[0]!.output_limits = [32_768];
    assert.match(gateProblems(base, unverified).join(" "), /missing or mismatched main request limit/);
    unverified.tasks[0]!.trials[0]!.output_limits = [32_768, 8192];
    assert.match(gateProblems(unverified, base).join(" "), /missing or mismatched main request limit/);
    const old = structuredClone(base);
    Reflect.deleteProperty(old.conditions!, "maxOutputTokens");
    assert.match(gateProblems(old, old).join(" "), /condition: maxOutputTokens/);
    const incomplete = structuredClone(base);
    Reflect.deleteProperty(incomplete.conditions!, "profile");
    assert.match(gateProblems(incomplete, base).join(" "), /condition: profile/);
    assert.match(gateProblems(incomplete, incomplete).join(" "), /condition: profile/);
    assert.match(gateProblems(base, incomplete).join(" "), /condition: profile/);
    const damaged = structuredClone(base);
    Reflect.deleteProperty(damaged.tasks[0]!.trials[2]!, "outcome");
    assert.match(gateProblems(base, damaged).join(" "), /incomplete trial set/);
    assert.match(gateProblems(damaged, base).join(" "), /incomplete trial set/);
    const slipped = full(written);
    const shared = { ...slipped, conditions: { ...slipped.conditions! } };
    Reflect.deleteProperty(shared.conditions, "temporaryFiles");
    assert.match(gateProblems(shared, base).join(" "), /invalid run condition: temporaryFiles/);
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

test("dialogue sends later inputs only after a completed turn, preserving one session and cumulative usage", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-dialogue-"));
  const fixture = createAnthropicFixture();
  await fixture.start();
  try {
    const model = await modelSetup({ models: { [FIXTURE_MODEL]: fixtureProfile(fixture.baseURL) } }, FIXTURE_MODEL, {});
    await writeTask(root, "dialogue", {
      category: "conversation",
      language: undefined,
      delivery: "answer",
      prompt: "Read greet.mjs for the first draft.",
      followUps: ["Please use the final reading instead, ticket 73."],
      timeoutSeconds: 20,
    });
    await writeFile(
      path.join(root, "dialogue", "hidden", "check.mjs"),
      'import fs from "node:fs";process.exit(fs.readFileSync(0,"utf8")==="73"?0:1);',
    );
    const task = (await loadTasks(root))[0]!;
    const run = (trial: number) => runTrial({ task, trial, agent, model, outDir: path.join(root, String(trial)) });
    const read = (trial: number, file: string) => readFile(path.join(root, String(trial), file), "utf8");
    fixture.script([
      { kind: "tool", name: "Read", input: { file_path: "greet.mjs" } },
      { kind: "text", text: "first draft here" },
      { kind: "text", text: "73" },
    ]);
    const { result, harness } = await run(1);
    assert.equal(result.outcome, "completed", result.error);
    assert.equal(result.passed, true);
    assert.equal(harness?.name, "default");
    assert.equal(result.usage?.input_tokens, 30);
    assert.equal(result.usage?.output_tokens, 15);
    assert.equal(result.tool_calls, 1);
    assert.equal(result.turns, 3);
    assert.equal(await read(1, "answer.txt"), "73");
    assert.equal(fixture.requests.length, 3);
    assert.deepEqual(result.output_limits, [32_768, 32_768, 32_768]);
    assert.deepEqual(
      fixture.requests.map((r) => r.body.max_tokens),
      result.output_limits,
    );
    for (const req of fixture.requests.slice(0, 2)) assert.doesNotMatch(JSON.stringify(req.messages), /ticket 73/);
    const last = JSON.stringify(fixture.requests[2]!.messages);
    assert.match(last, /first draft here/);
    assert.match(last, /ticket 73/);
    const events = (await read(1, "stream.jsonl"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    const timing = (await read(1, "timing.jsonl"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    assert.deepEqual([...new Set(events.map((e) => e.session_id))], [result.session_id]);
    assert.equal(events.length, timing.length);
    assert.ok(timing.every((t, i) => t.line === i + 1 && t.ms >= (timing[i - 1]?.ms ?? 0)));
    assert.equal(timing.at(-1).turn, 2);
    assert.match(await read(1, "trace.ndjson"), /request/);

    fixture.script([
      { kind: "error", status: 400, message: "no first turn" },
      { kind: "text", text: "73" },
    ]);
    const failed = await run(2);
    assert.equal(failed.result.outcome, "error");
    assert.equal(failed.result.passed, false);
    assert.equal(fixture.remaining(), 1);
    assert.doesNotMatch(await read(2, "stream.jsonl"), /ticket 73/);

    // Never send later user input after the first turn exhausted its tool budget.
    fixture.script([writeFix, { kind: "text", text: "unreachable" }]);
    const limited = await runTrial({
      task: { ...task, maxTurns: 1 },
      trial: 3,
      model,
      agent,
      outDir: path.join(root, "3"),
    });
    assert.equal(limited.result.outcome, "max_turns");
    assert.equal(limited.result.passed, false);
    assert.equal(limited.result.tool_calls, 2);
    assert.equal(fixture.remaining(), 1);
    assert.doesNotMatch(await read(3, "stream.jsonl"), /ticket 73/);

    fixture.script([
      { kind: "tool", name: "Read", input: { file_path: "greet.mjs" } },
      { kind: "text", text: "late reply", delayMs: LATE_REPLY_MS },
    ]);
    const requestsBeforeInterrupt = fixture.requests.length;
    const interrupted = await runTrial({
      task: { ...task, timeoutSeconds: INTERRUPT_SECONDS },
      trial: 4,
      agent,
      model,
      outDir: path.join(root, "4"),
    });
    const interruptedStream = await read(4, "stream.jsonl");
    assert.equal(fixture.requests.length - requestsBeforeInterrupt, 2, "the second model request was in flight");
    checkTimeout(interrupted.result, interruptedStream, 2);
    assert.equal(interrupted.result.tool_calls, 1);
    assert.doesNotMatch(interruptedStream, /ticket 73/);

    // Observe the actual RPC requests. Startup and earlier turns spend the same task budget.
    const peer = path.join(root, "observe.mjs");
    await writeFile(
      peer,
      `import {createInterface} from "node:readline";
      const mode = process.argv[2];
      const emit = event => console.log(JSON.stringify({
        jsonrpc:"2.0", method:"session/event", params:{sessionId:"test", ...event}
      }));
      let send = 0;
      for await (const line of createInterface({input: process.stdin})) {
        const {id, method, params} = JSON.parse(line);
        if (method === "session/send") console.error(params.timeoutMs);
        if (method === "session/create" || method === "session/send") {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        let result = {sessionId:"test"};
        if (method === "session/send") {
          send++;
          const turnId = "turn-" + send;
          result = {turnId, reason:"completed", followUps:[]};
          emit({type:"turn_completed", turnId, toolTurns:1});
          if (send === 1) {
            const timedOut = mode === "timeout";
            result.followUps.push({turnId:"implementation", reason:timedOut ? "aborted" : "completed", timedOut, followUps:[]});
            emit({type:"turn_completed", turnId:mode === "mismatch" ? "other" : "implementation", toolTurns:2});
          }
          emit({type:"usage_changed", usage:{total:{input_tokens:send * 30, output_tokens:send * 10}}});
          emit({type:"assistant_message", message:{role:"assistant", content:send === 2 ? "73" : "draft"}});
        }
        console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
      }`,
    );
    const observe = (trial: number, mode: string) =>
      runTrial({
        task,
        trial,
        agent: { executable: process.execPath, args: [peer, mode] },
        model,
        outDir: path.join(root, String(trial)),
      });
    const approved = await observe(5, "approve");
    assert.equal(approved.result.outcome, "completed");
    assert.equal(approved.result.passed, true);
    assert.equal(approved.result.turns, 4);
    assert.equal(approved.result.usage?.input_tokens, 60);
    const budgets = (await read(5, "stderr.txt")).trim().split("\n").map(Number);
    assert.equal(budgets.length, 2);
    assert.ok(budgets.every((ms) => Number.isInteger(ms) && ms > 0));
    assert.ok(budgets[0]! <= task.timeoutSeconds * 1000 - 40);
    assert.ok(budgets[1]! <= budgets[0]! - 40);

    const expired = await observe(6, "timeout");
    assert.equal(expired.result.outcome, "timeout");
    assert.equal(expired.result.turns, 3);
    assert.equal(expired.result.usage?.input_tokens, 30);
    assert.doesNotMatch(await read(6, "stream.jsonl"), /ticket 73/);

    const mismatch = await observe(7, "mismatch");
    assert.equal(mismatch.result.outcome, "error");
    assert.equal(mismatch.result.usage, null);
    assert.doesNotMatch(await read(7, "stream.jsonl"), /ticket 73/);
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("milestones check stable intermediate outputs without changing final scores or leaking the checker", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-milestones-"));
  try {
    await writeTask(root, "timed", {
      category: "documents",
      language: undefined,
      allowedChanges: ["result.txt"],
    });
    await writeFile(
      path.join(root, "timed", "hidden", "check.mjs"),
      [
        'import {readFileSync} from "node:fs";',
        'process.exit(readFileSync("result.txt","utf8")==="ready" ? 0 : 1);',
      ].join("\n"),
    );
    const model = await modelSetup(
      { models: { local: { protocol: "openai-chat", model: "local", authentication: { type: "none" } } } },
      "local",
      {},
    );
    const task = (await loadTasks(root))[0]!;
    const fake = path.join(root, "agent.mjs");
    await writeFile(
      fake,
      [
        'import {writeFileSync,existsSync} from "node:fs";',
        'if(process.argv.includes("--version")) { console.log("eagent 0.0"); process.exit(0); }',
        'writeFileSync("result.txt","ready");',
        'console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result"}]}}));',
        "await new Promise(r=>setTimeout(r,650));",
        'if(existsSync("check.mjs")) throw Error("checker visible during execution");',
        'writeFileSync("result.txt","broken");',
        'console.log(JSON.stringify({type:"result",subtype:"success",result:"done"}));',
      ].join("\n"),
    );
    const outDir = path.join(root, "out");
    const agent = { executable: process.execPath, args: [fake] };
    const { run } = await runEval({ tasks: [task], trials: 1, concurrency: 1, model, agent, outDir, milestones: true });
    assert.equal(run.milestones, true);
    assert.match(gateProblems(run, run).join(" "), /diagnostic sampling/);
    await assert.rejects(
      runEval({ tasks: [task], trials: 3, concurrency: 1, model, agent, outDir, baseline: run, gate: true }),
      /diagnostic sampling/,
    );
    const score = run.tasks[0]!.trials[0]!;
    assert.equal(score.outcome, "completed");
    assert.equal(score.passed, false, "intermediate success cannot change the final result");
    const metrics = JSON.parse(await readFile(path.join(outDir, "trials", "timed", "1", "milestones.json"), "utf8"));
    assert.ok(metrics.firstPassedMs > 0 && metrics.firstPassedMs < score.duration_ms);
    assert.equal(metrics.samples.at(-1).passed, false);
    assert.ok(metrics.samples.length <= metrics.limit);
    const onlyReply = { ...task, delivery: "answer" as const, allowedChanges: undefined };
    await runTrial({ task: onlyReply, trial: 1, model, agent, outDir: path.join(root, "skip"), milestones: true });
    const skipped = JSON.parse(await readFile(path.join(root, "skip", "milestones.json"), "utf8"));
    assert.equal(skipped.firstPassedMs, null);
    assert.equal(skipped.samples.length, 0);
    assert.match(skipped.skipped, /constrained workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("general deliveries reject duplicate JSON keys before a checker can lose the first value", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "eagent-json-"));
  try {
    await writeTask(root, "privacy", {
      category: "data-analysis",
      language: undefined,
      allowedChanges: ["release.json", "rows.jsonl"],
    });
    const [task] = await loadTasks(root);
    assert.ok(task);
    await writeFile(path.join(task.dir, "hidden", "check.mjs"), "process.stdin.resume();");
    const fresh = async () => {
      const ws = await mkdtemp(path.join(root, "trial-"));
      await writeFile(path.join(ws, "greet.mjs"), BROKEN);
      return ws;
    };
    const answer = async (text: string) =>
      runCheck({ ...task, delivery: "answer", allowedChanges: undefined }, await fresh(), process.env, text);
    const duplicate = '{"J":[7,2,7],"\\u004a":[null,null,7]}';
    const nested = "[".repeat(15000) + duplicate + "]".repeat(15000);
    assert.match((await answer(nested)).output, /duplicate JSON key/);
    assert.equal((await answer("Update: 10:30")).passed, true);
    const valid = JSON.stringify([{ "a:b": 'quote": and slash\\' }, { "a:b": "10:30" }]);
    assert.equal((await answer(valid)).passed, true);

    const ws = await fresh();
    const file = path.join(ws, "release.json");
    const log = path.join(ws, "rows.jsonl");
    await writeFile(file, duplicate);
    assert.match((await runCheck(task, ws, process.env)).output, /release\.json .*duplicate JSON key/);
    const coding = { ...task, category: "coding" as const, language: "node" as const };
    const codeWs = await fresh();
    await writeFile(path.join(codeWs, "release.json"), duplicate);
    assert.equal((await runCheck(coding, codeWs, process.env)).passed, true);
    await writeFile(file, valid);
    if (process.platform !== "win32") {
      await symlink(path.join(codeWs, "release.json"), log);
      const result = await runCheck(task, ws, process.env);
      assert.match(result.output, /rows\.jsonl/);
      assert.doesNotMatch(result.output, /duplicate JSON key/);
      await rm(log);
    }
    await writeFile(log, valid + '\r\n{"J":2,\r"J":0}\n');
    assert.match((await runCheck(task, ws, process.env)).output, /rows\.jsonl .*duplicate JSON key/);
    await writeFile(log, valid + "\r\n" + valid + "\n");
    assert.equal((await runCheck(task, ws, process.env)).passed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
