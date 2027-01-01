import { effectiveModelMetadata } from "../../config/modelMetadata.js";
import type { ModelProfileConfig } from "../../config/modelSchema.js";
import type { EvalRun } from "./summary.js";

export const EVAL_OUTPUT_TOKENS = 32_768;
export const MIN_STANDARD_OUTPUT_TOKENS = 32_000;
export const OUTPUT_BUDGET_MODES = ["standard", "model-limited", "estimate-limited", "diagnostic", "custom"] as const;

export interface OutputBudget {
  requestedOutputTokens: number;
  maxOutputTokens: number;
  outputBudgetMode: (typeof OUTPUT_BUDGET_MODES)[number];
}

/** A daily profile's preferred generation length is not a model capability. */
export function outputBudget(
  profile: Record<string, unknown>,
  requestedOutputTokens = EVAL_OUTPUT_TOKENS,
): OutputBudget {
  if (!Number.isSafeInteger(requestedOutputTokens) || requestedOutputTokens < 1)
    throw new Error("The evaluation output budget must be a positive integer.");
  const metadata = effectiveModelMetadata(profile as ModelProfileConfig);
  // The isolated profile must also satisfy requestTokenLimit and the profile schema.
  const maxOutputTokens = Math.min(
    requestedOutputTokens,
    metadata.maxOutputTokens ?? Infinity,
    metadata.contextWindow - 1,
  );
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)
    throw new Error("The model cannot accommodate the evaluation output budget.");
  let outputBudgetMode: OutputBudget["outputBudgetMode"] = "standard";
  if (requestedOutputTokens < MIN_STANDARD_OUTPUT_TOKENS) outputBudgetMode = "diagnostic";
  else if (maxOutputTokens < MIN_STANDARD_OUTPUT_TOKENS) {
    const estimated =
      metadata.contextWindowSource === "estimate" && maxOutputTokens < (metadata.maxOutputTokens ?? Infinity);
    outputBudgetMode = estimated ? "estimate-limited" : "model-limited";
  } else if (requestedOutputTokens > EVAL_OUTPUT_TOKENS) outputBudgetMode = "custom";
  return { requestedOutputTokens, maxOutputTokens, outputBudgetMode };
}

export function budgetLabel(budget: OutputBudget): string {
  const { requestedOutputTokens, maxOutputTokens, outputBudgetMode } = budget;
  return `${maxOutputTokens} max output tokens per main request (${outputBudgetMode}, requested ${requestedOutputTokens})`;
}

/** Main requests share the trial budget. Classifiers, compaction and other side calls have independent limits. */
export function mainRequestLimits(records: string[]): (number | null)[] {
  const limits: (number | null)[] = [];
  for (const text of records) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record?.type !== "request" || record.purpose !== "main") continue;
        const limit = record.params?.maxTokens;
        limits.push(Number.isSafeInteger(limit) && limit > 0 ? limit : null);
      } catch {
        limits.push(null);
      }
    }
  }
  return limits;
}

export function budgetProblems(run: EvalRun): string[] {
  if (!run.conditions?.maxOutputTokens) return ["no recorded output budget"];
  const { maxOutputTokens: target, requestedOutputTokens, outputBudgetMode } = run.conditions;
  if (target > requestedOutputTokens || (outputBudgetMode === "standard" && target < MIN_STANDARD_OUTPUT_TOKENS))
    return ["inconsistent output budget"];
  const problems: string[] = [];
  for (const task of run.tasks) {
    for (const trial of task.trials) {
      const limits = trial.output_limits;
      // A successful turn made at least one request. Retries can produce more.
      const minimum = trial.outcome === "completed" ? Math.max(1, trial.turns ?? 1) : 1;
      if (!Array.isArray(limits) || limits.length < minimum || limits.some((n) => n !== target)) {
        problems.push(`${task.id} #${trial.trial}: missing or mismatched main request limit (expected ${target})`);
      }
    }
  }
  return problems;
}
