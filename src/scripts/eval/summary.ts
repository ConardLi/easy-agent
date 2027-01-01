/**
 * Evaluation results: the shape of `results.json`, the totals of a run, the
 * comparison of two runs, and the Markdown report.
 */

import { budgetLabel, budgetProblems } from "./budget.js";
import type { RunConditions } from "./conditions.js";

export const EVAL_RESULTS_VERSION = 1;

/** How the Agent's run ended; whether the task passed is decided by the check alone. */
export type TrialOutcome = "completed" | "max_turns" | "timeout" | "error";

export interface TrialUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export interface TrialResult {
  /** In request trace order. Absent for old records. Null entries mean missing evidence. */
  output_limits?: (number | null)[];
  task: string;
  trial: number;
  passed: boolean;
  outcome: TrialOutcome;
  /** Why the run did not complete, when it did not. */
  error?: string;
  /** Turns the Agent reported (`num_turns`); null when it ended without a result. */
  turns: number | null;
  /** Wall-clock time of the Agent's run, without setup and the check. */
  duration_ms: number;
  usage: TrialUsage | null;
  /** US dollars; null when the model has no price or the run reported no usage. */
  cost_usd: number | null;
  tool_calls: number;
  /** Tool results the Agent received as errors. */
  tool_errors: number;
  tools: Record<string, number>;
  check: { exit_code: number | null; timed_out: boolean; duration_ms: number };
  session_id?: string;
}

export interface TaskResult {
  id: string;
  language?: string;
  /** Runs written before general tasks used only language and tags. */
  category?: string;
  delivery?: "answer" | "workspace";
  requireAnswer?: true;
  tags: string[];
  issues: number[];
  trials: TrialResult[];
}

export interface EvalTotals {
  tasks: number;
  trials: number;
  passed: number;
  pass_rate: number;
  /** Wilson score interval of the trial pass rate at 95%. */
  ci95: [number, number];
  /** Tasks passed in more than half of their trials. */
  tasks_solved: number;
  outcomes: Record<TrialOutcome, number>;
  mean_turns: number | null;
  mean_duration_ms: number;
  tokens: TrialUsage;
  /** Sum of the trials with a known cost; null when none has one. */
  cost_usd: number | null;
  tool_calls: number;
  tool_errors: number;
}

export interface EvalRun {
  schema_version: typeof EVAL_RESULTS_VERSION;
  milestones?: true;
  started_at: string;
  finished_at: string;
  agent: { version: string; harness: { name: string; hash: string } | null; commit: string | null };
  model: { id: string; protocol: string; model: string };
  trials_per_task: number;
  /** Absent in older, exploratory runs. */
  conditions?: RunConditions;
  tasks: TaskResult[];
  totals: EvalTotals;
}

/**
 * Wilson score interval for `passed` successes in `total` trials. Unlike the
 * normal approximation it stays inside [0, 1] and is sensible at 0% and 100%.
 */
export function wilson(passed: number, total: number, z = 1.96): [number, number] {
  if (total === 0) return [0, 1];
  const p = passed / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denominator;
  return [Math.max(0, centre - margin), Math.min(1, centre + margin)];
}

const passes = (task: TaskResult) => task.trials.filter((trial) => trial.passed).length;
/** A task counts as solved when it passes in more than half of its trials. */
export const solved = (task: TaskResult) => passes(task) * 2 > task.trials.length;

export function totals(tasks: readonly TaskResult[]): EvalTotals {
  const trials = tasks.flatMap((task) => task.trials);
  const passed = trials.filter((trial) => trial.passed).length;
  const outcomes: Record<TrialOutcome, number> = { completed: 0, max_turns: 0, timeout: 0, error: 0 };
  const tokens: TrialUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let cost: number | null = null;
  for (const trial of trials) {
    outcomes[trial.outcome]++;
    if (trial.usage) for (const key of Object.keys(tokens) as (keyof TrialUsage)[]) tokens[key] += trial.usage[key];
    if (trial.cost_usd !== null) cost = (cost ?? 0) + trial.cost_usd;
  }
  const turns = trials.flatMap((trial) => (trial.turns === null ? [] : [trial.turns]));
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    tasks: tasks.length,
    trials: trials.length,
    passed,
    pass_rate: trials.length ? passed / trials.length : 0,
    ci95: wilson(passed, trials.length),
    tasks_solved: tasks.filter(solved).length,
    outcomes,
    mean_turns: turns.length ? mean(turns) : null,
    mean_duration_ms: trials.length ? Math.round(mean(trials.map((trial) => trial.duration_ms))) : 0,
    tokens,
    cost_usd: cost === null ? null : Math.round(cost * 1e6) / 1e6,
    tool_calls: trials.reduce((sum, trial) => sum + trial.tool_calls, 0),
    tool_errors: trials.reduce((sum, trial) => sum + trial.tool_errors, 0),
  };
}

// ─── Comparing two runs ──────────────────────────────────────────────

export interface TaskChange {
  id: string;
  before: string;
  after: string;
}

export interface EvalComparison {
  baseline: { model: string; version: string; commit: string | null; started_at: string };
  /** Solved in the baseline, not solved now. */
  regressed: TaskChange[];
  /** Not solved in the baseline, solved now. */
  fixed: TaskChange[];
  /** Tasks only this run has, and tasks only the baseline has. */
  added: string[];
  removed: string[];
  /** Totals over the tasks both runs have. */
  shared: { tasks: number; before: EvalTotals; after: EvalTotals };
}

const score = (task: TaskResult) => `${passes(task)}/${task.trials.length}`;

export function compareRuns(current: EvalRun, baseline: EvalRun): EvalComparison {
  const before = new Map(baseline.tasks.map((task) => [task.id, task]));
  const after = new Map(current.tasks.map((task) => [task.id, task]));
  const shared = current.tasks.filter((task) => before.has(task.id));
  const change = (task: TaskResult): TaskChange => ({
    id: task.id,
    before: score(before.get(task.id)!),
    after: score(task),
  });
  return {
    baseline: {
      model: baseline.model.id,
      version: baseline.agent.version,
      commit: baseline.agent.commit,
      started_at: baseline.started_at,
    },
    regressed: shared.filter((task) => solved(before.get(task.id)!) && !solved(task)).map(change),
    fixed: shared.filter((task) => !solved(before.get(task.id)!) && solved(task)).map(change),
    added: current.tasks.filter((task) => !before.has(task.id)).map((task) => task.id),
    removed: baseline.tasks.filter((task) => !after.has(task.id)).map((task) => task.id),
    shared: {
      tasks: shared.length,
      before: totals(shared.map((task) => before.get(task.id)!)),
      after: totals(shared),
    },
  };
}

// ─── Report ──────────────────────────────────────────────────────────

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const dollars = (value: number | null) => (value === null ? "unknown" : `$${value.toFixed(4)}`);
const count = (value: number) => value.toLocaleString("en-US");
const one = (value: number | null) => (value === null ? "n/a" : value.toFixed(1));
const signed = (value: number, format: (value: number) => string) =>
  `${value >= 0 ? "+" : "-"}${format(Math.abs(value))}`;

function totalsLines(t: EvalTotals): string[] {
  const other = (["max_turns", "timeout", "error"] as const)
    .filter((outcome) => t.outcomes[outcome] > 0)
    .map((outcome) => `${t.outcomes[outcome]} ${outcome}`);
  return [
    `- Pass rate: **${percent(t.pass_rate)}** of ${t.trials} runs (95% interval ${percent(t.ci95[0])} to ${percent(t.ci95[1])})`,
    `- Tasks solved (passed in more than half of their runs): ${t.tasks_solved} of ${t.tasks}`,
    `- Runs that did not complete: ${other.length ? other.join(", ") : "none"}`,
    `- Mean per run: ${one(t.mean_turns)} turns, ${seconds(t.mean_duration_ms)}`,
    `- Tokens: ${count(t.tokens.input_tokens)} input, ${count(t.tokens.output_tokens)} output, ${count(t.tokens.cache_read_input_tokens)} cache read, ${count(t.tokens.cache_creation_input_tokens)} cache write`,
    `- Cost: ${dollars(t.cost_usd)}`,
    `- Tool calls: ${count(t.tool_calls)}, of which ${count(t.tool_errors)} returned an error`,
  ];
}

function categoryReport(tasks: TaskResult[]): string[] {
  const groups = new Map<string, TaskResult[]>();
  for (const task of tasks) {
    const name = task.category ?? "coding";
    const group = groups.get(name) ?? [];
    group.push(task);
    groups.set(name, group);
  }
  if (groups.size === 1 && groups.has("coding")) return [];
  const lines = [
    "## Categories",
    "",
    "| Category | Tasks | Passed | Passed and completed | Mean time | Tool errors / calls |",
    "|---|---:|---:|---:|---:|---:|",
  ];
  for (const [name, group] of groups) {
    const t = totals(group);
    const delivered = group
      .flatMap((task) => task.trials)
      .filter((trial) => trial.passed && trial.outcome === "completed").length;
    lines.push(
      `| ${name} | ${t.tasks} | ${t.passed}/${t.trials} | ${delivered}/${t.trials} | ${seconds(t.mean_duration_ms)} | ${t.tool_errors}/${t.tool_calls} |`,
    );
  }
  return [...lines, ""];
}

export function renderReport(run: EvalRun, comparison?: EvalComparison): string {
  const limits = run.tasks.flatMap((task) => task.trials.flatMap((trial) => trial.output_limits ?? []));
  const budgetIssues = budgetProblems(run);
  const lines = [
    "# Evaluation results",
    "",
    `- Model: \`${run.model.id}\` (${run.model.protocol}, ${run.model.model})`,
    `- Agent: ${run.agent.harness ? `\`${run.agent.harness.name}\` (${run.agent.harness.hash})` : "unknown"}, eagent ${run.agent.version}${run.agent.commit ? `, commit ${run.agent.commit}` : ""}`,
    `- Started ${run.started_at}, ${run.trials_per_task} run(s) per task`,
    ...(run.conditions?.maxOutputTokens
      ? [
          `- Evaluation budget: ${budgetLabel(run.conditions)}`,
          `- Main request trace: ${limits.length} requests, observed limits: ${[...new Set(limits.map((n) => n ?? "unknown"))].join(", ") || "none"}`,
        ]
      : []),
    ...(budgetIssues.length
      ? [`- **Output budget unverified.** ${budgetIssues[0]}. Exclude this run from comparisons.`]
      : []),
    ...(run.conditions
      ? [
          `- Task set: \`${run.conditions.suite}\`; concurrency ${run.conditions.concurrency}, sandbox ${run.conditions.sandbox ? "on" : "off"}, ${run.conditions.platform}, Node ${run.conditions.node}`,
        ]
      : []),
    "",
    "## Totals",
    "",
    ...totalsLines(run.totals),
    `- Passed and completed normally: ${run.tasks.reduce((n, task) => n + task.trials.filter((t) => t.passed && t.outcome === "completed").length, 0)} of ${run.totals.trials}`,
    "",
    ...categoryReport(run.tasks),
    "## Tasks",
    "",
    "| Task | Passed | Turns | Time | Tokens in / out | Cost | Tool errors | Ended |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const task of run.tasks) {
    const t = totals([task]);
    const ended = (["max_turns", "timeout", "error"] as const)
      .filter((outcome) => t.outcomes[outcome] > 0)
      .map((outcome) => `${t.outcomes[outcome]} ${outcome}`)
      .join(", ");
    lines.push(
      `| ${task.id} | ${score(task)} | ${one(t.mean_turns)} | ${seconds(t.mean_duration_ms)} | ${count(t.tokens.input_tokens + t.tokens.cache_read_input_tokens + t.tokens.cache_creation_input_tokens)} / ${count(t.tokens.output_tokens)} | ${dollars(t.cost_usd)} | ${t.tool_errors} | ${ended || "completed"} |`,
    );
  }
  if (comparison) {
    const { before, after } = comparison.shared;
    const list = (changes: TaskChange[]) =>
      changes.length ? changes.map((change) => `- ${change.id}: ${change.before} → ${change.after}`) : ["- none"];
    lines.push(
      "",
      "## Compared with the baseline",
      "",
      `Baseline: \`${comparison.baseline.model}\`, eagent ${comparison.baseline.version}${comparison.baseline.commit ? `, commit ${comparison.baseline.commit}` : ""}, started ${comparison.baseline.started_at}. Over the ${comparison.shared.tasks} task(s) both runs have:`,
      "",
      `- Pass rate: ${percent(before.pass_rate)} → ${percent(after.pass_rate)} (${signed(after.pass_rate - before.pass_rate, percent)})`,
      `- Tasks solved: ${before.tasks_solved} → ${after.tasks_solved}`,
      `- Mean turns: ${one(before.mean_turns)} → ${one(after.mean_turns)}`,
      `- Mean time: ${seconds(before.mean_duration_ms)} → ${seconds(after.mean_duration_ms)}`,
      `- Input tokens (uncached): ${count(before.tokens.input_tokens)} → ${count(after.tokens.input_tokens)}`,
      `- Cache tokens (read / write): ${count(before.tokens.cache_read_input_tokens)} / ${count(before.tokens.cache_creation_input_tokens)} → ${count(after.tokens.cache_read_input_tokens)} / ${count(after.tokens.cache_creation_input_tokens)}`,
      `- Output tokens: ${count(before.tokens.output_tokens)} → ${count(after.tokens.output_tokens)}`,
      `- Cost: ${dollars(before.cost_usd)} → ${dollars(after.cost_usd)}`,
      "",
      "No longer solved:",
      "",
      ...list(comparison.regressed),
      "",
      "Newly solved:",
      "",
      ...list(comparison.fixed),
    );
    if (comparison.added.length) lines.push("", `Only in this run: ${comparison.added.join(", ")}`);
    if (comparison.removed.length) lines.push("", `Only in the baseline: ${comparison.removed.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}
