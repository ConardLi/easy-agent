import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  budgetProblems,
  EVAL_OUTPUT_TOKENS,
  MIN_STANDARD_OUTPUT_TOKENS,
  OUTPUT_BUDGET_MODES,
  type OutputBudget,
  outputBudget,
} from "./budget.js";
import type { ModelSetup } from "./runner.js";
import type { EvalRun } from "./summary.js";
import { type EvalTask, referenceFiles } from "./tasks.js";

export interface RunConditions extends OutputBudget {
  suite: string;
  profile: string;
  concurrency: number;
  sandbox: boolean;
  /** Older sandboxed trials permitted an explicit per-command bypass. */
  sandboxPolicy: "required" | "default";
  temporaryFiles: "private" | "private-deny-shared-tmp";
  node: string;
  platform: string;
}

/** On macOS the system temp directory normally lives under /var/folders.
 * Block stale scripts in /tmp only when doing so cannot hide the trial itself. */
export async function trialTempPolicy(sandbox: boolean): Promise<RunConditions["temporaryFiles"]> {
  if (!sandbox || process.platform !== "darwin") return "private";
  const [shared, parent] = await Promise.all([realpath("/tmp"), realpath(tmpdir())]);
  return parent === shared || parent.startsWith(shared + path.sep) ? "private" : "private-deny-shared-tmp";
}

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const stable = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stable)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => [k, stable(v)]),
        )
      : value;

/** Fingerprint the bytes a trial uses, not the checkout path or modification times. */
export async function runConditions(
  tasks: readonly EvalTask[],
  model: ModelSetup,
  concurrency: number,
  sandbox: boolean,
  requestedOutputTokens?: number,
): Promise<RunConditions> {
  const files: string[][] = [];
  async function visit(dir: string, key: string, file: string): Promise<void> {
    const full = path.join(dir, file);
    const info = await lstat(full);
    if (info.isDirectory()) {
      files.push([key, file, "dir"]);
      for (const name of (await readdir(full)).sort()) await visit(dir, key, file + "/" + name);
    } else if (info.isSymbolicLink()) files.push([key, file, "link", await readlink(full)]);
    else files.push([key, file, info.mode & 0o111 ? "exec" : "file", hash(await readFile(full))]);
  }
  for (const task of [...tasks].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    for (const name of ["task.json", "workspace", "hidden", ...referenceFiles(task)])
      await visit(task.dir, task.id, name);
  }
  // Never include credentials, headers or raw endpoints in the result.
  const { protocol, model: upstream, baseURL, capabilities, protocolOptions, discovery } = model.profile;
  const budget = outputBudget(model.profile, requestedOutputTokens);
  return {
    ...budget,
    suite: hash(JSON.stringify(files)),
    profile: hash(
      JSON.stringify(
        stable({
          protocol,
          upstream,
          baseURL,
          maxTokens: budget.maxOutputTokens,
          capabilities,
          protocolOptions,
          discovery,
        }),
      ),
    ),
    concurrency,
    sandbox,
    sandboxPolicy: sandbox ? "required" : "default",
    temporaryFiles: await trialTempPolicy(sandbox),
    node: process.version,
    platform: process.platform + "/" + process.arch,
  };
}

export function conditionProblems(
  conditions: RunConditions,
  model: EvalRun["model"],
  trials: number,
  baseline: EvalRun,
): string[] {
  const errors: string[] = [];
  if (conditions.requestedOutputTokens < MIN_STANDARD_OUTPUT_TOKENS)
    errors.push("diagnostic output budgets are excluded from the gate");
  else if (
    conditions.outputBudgetMode !== "standard" ||
    conditions.maxOutputTokens < MIN_STANDARD_OUTPUT_TOKENS ||
    conditions.requestedOutputTokens > EVAL_OUTPUT_TOKENS
  )
    errors.push(
      `the gate requires a standard ${MIN_STANDARD_OUTPUT_TOKENS}–${EVAL_OUTPUT_TOKENS} effective output budget`,
    );
  if (!Number.isSafeInteger(trials) || trials < 3 || trials !== baseline.trials_per_task)
    errors.push("use at least three trials and the same count per task");
  if (!baseline.conditions) errors.push("baseline has no recorded run conditions");
  else {
    // Both records may come from disk. Iterating just the candidate's keys
    // would silently accept an absent field, even an empty conditions object.
    const required: Record<keyof RunConditions, (v: unknown) => boolean> = {
      suite: (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
      profile: (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
      concurrency: (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0,
      requestedOutputTokens: (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0,
      maxOutputTokens: (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0,
      outputBudgetMode: (v) => OUTPUT_BUDGET_MODES.some((mode) => mode === v),
      sandbox: (v) => typeof v === "boolean",
      sandboxPolicy: (v) => v === "required" || v === "default",
      temporaryFiles: (v) => v === "private" || v === "private-deny-shared-tmp",
      node: (v) => typeof v === "string" && !!v.trim(),
      platform: (v) => typeof v === "string" && !!v.trim(),
    };
    const keys = new Set([...Object.keys(required), ...Object.keys(conditions), ...Object.keys(baseline.conditions)]);
    for (const field of keys) {
      const k = field as keyof RunConditions;
      if (!Object.hasOwn(required, k) || !required[k](conditions[k]) || !required[k](baseline.conditions[k]))
        errors.push("invalid run condition: " + k);
      else if (conditions[k] !== baseline.conditions[k]) errors.push("different run condition: " + k);
    }
    if ([conditions, baseline.conditions].some((c) => c.sandbox !== (c.sandboxPolicy === "required")))
      errors.push("inconsistent sandbox policy");
  }
  if (
    !model.id ||
    !model.protocol ||
    !model.model ||
    model.id !== baseline.model.id ||
    model.protocol !== baseline.model.protocol ||
    model.model !== baseline.model.model
  )
    errors.push("different model");
  return errors;
}

export function trialSetProblems(run: EvalRun, ids: readonly string[]): string[] {
  const tasks = new Map(run.tasks.map((task) => [task.id, task]));
  if (!ids.length || ids.length !== new Set(ids).size || tasks.size !== run.tasks.length || ids.length !== tasks.size)
    return ["different or empty task selection"];
  const problems: string[] = [];
  for (const id of ids) {
    const task = tasks.get(id);
    if (!task) {
      problems.push("missing task: " + id);
      continue;
    }
    const seen = new Set<number>();
    const invalid = task.trials.some((t) => {
      if (
        t.task !== id ||
        typeof t.passed !== "boolean" ||
        !["completed", "max_turns", "timeout", "error"].includes(t.outcome) ||
        !Number.isInteger(t.trial) ||
        t.trial < 1 ||
        t.trial > run.trials_per_task ||
        seen.has(t.trial)
      )
        return true;
      seen.add(t.trial);
      return false;
    });
    if (invalid || seen.size !== run.trials_per_task) problems.push("incomplete trial set: " + id);
  }
  return problems;
}

/** The release gate compares every task, even a 3/3 to 2/3 that is still 'solved'. */
export function gateProblems(current: EvalRun, baseline: EvalRun): string[] {
  if (current.milestones || baseline.milestones) return ["diagnostic sampling is excluded from the gate"];
  if ([...current.tasks, ...baseline.tasks].some((t) => t.tags?.includes("live-source")))
    return ["live sources are excluded from the gate"];
  const errors = current.conditions
    ? conditionProblems(current.conditions, current.model, current.trials_per_task, baseline)
    : ["candidate has no recorded run conditions"];
  const ids = current.tasks.map((t) => t.id);
  errors.push(...budgetProblems(current), ...budgetProblems(baseline));
  errors.push(...trialSetProblems(baseline, ids), ...trialSetProblems(current, ids));
  if (!current.agent.harness?.name || current.agent.harness.name !== baseline.agent.harness?.name)
    errors.push("different or unknown Agent selection");
  const before = new Map(baseline.tasks.map((t) => [t.id, t]));
  for (const task of current.tasks) {
    const old = before.get(task.id);
    if (!old) continue;
    const n = old.trials.filter((r) => r.passed).length,
      m = task.trials.filter((r) => r.passed).length;
    if (m < n) errors.push(task.id + ": " + n + "/" + old.trials.length + " -> " + m + "/" + task.trials.length);
    const cleanBefore = old.trials.filter((r) => r.passed && r.outcome === "completed").length;
    const cleanAfter = task.trials.filter((r) => r.passed && r.outcome === "completed").length;
    if (cleanAfter < cleanBefore) errors.push(`${task.id}: normally completed passes ${cleanBefore} -> ${cleanAfter}`);
  }
  return errors;
}
