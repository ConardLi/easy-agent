/**
 * `npm run eval`: run the evaluation tasks, or check that the tasks are sound.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { budgetLabel, budgetProblems, EVAL_OUTPUT_TOKENS, MIN_STANDARD_OUTPUT_TOKENS, outputBudget } from "./budget.js";
import { gateProblems } from "./conditions.js";
import { builtAgent, modelSetup, REPOSITORY_ROOT, readRun, runEval } from "./runner.js";
import { renderReport, type TrialResult } from "./summary.js";
import { EVAL_SUITES, loadSuiteTasks, loadTasks, selectTasks, selectTrack, validateTask } from "./tasks.js";

export const EVAL_USAGE = `Usage:
  npm run eval -- --model <profile> [options]    Run the tasks and write the results
  npm run eval -- --validate [--tasks ...]       Check every task against its reference solution
  npm run eval -- --list [--tasks ...]           List the tasks

Options:
  --suite <name>          ${EVAL_SUITES.map((s) => s.directory).join(", ")} or all
                          Default: all suites, restricted by the selected track
  --tasks <patterns>      Comma-separated task IDs, prefixes ending in *, tag:<name> or category:<name>
  --tasks-dir <dir>       Custom task directory instead of a shipped suite
  --track <name>          capability, regression, smoke, regular, objective, holdout,
                          all (offline fixtures) or live (public lookups)
                          Unfiltered runs use capability. Unfiltered gates use regression.
  --milestones            Sample constrained workspace checks on copies for diagnostic runs
  --model <profile>       Model profile ID (default: "model" of the settings)
  --max-output-tokens <n> Override profile maxTokens for the trial only (default: ${EVAL_OUTPUT_TOKENS}).
                          Model limits still apply. Below ${MIN_STANDARD_OUTPUT_TOKENS} is diagnostic only.
  --config <file>         Settings file holding the profile (default: your user settings and
                          this directory's .easy-agent/settings.json and settings.local.json)
  --harness <name|file>   The Agent to run (default: the default Agent)
  --trials <n>            Runs of each task (default 3)
  --concurrency <n>       Runs at the same time (default 4)
  --out <dir>             Output directory (default: eval-results/<time>-<model>)
  --baseline <file>       A results.json from an earlier run to compare with
  --gate                  Require matching conditions, >=3 trials, and no task pass-count decline
  --agent <command>       Command that starts the Agent (default: node dist/eagent.js)
  --sandbox               Run the Agent's shell commands in the OS sandbox
  --keep-workspaces       Leave each run's home and workspace on disk

Without --config, EASY_AGENT_PROTOCOL and EASY_AGENT_MODEL (with EASY_AGENT_BASE_URL and
EASY_AGENT_API_KEY) describe the connection instead of a settings file.

Exit status: 0 the run finished and any requested gate passed, or every task is sound;
1 a run, gate or validation failed; 2 the command line is not valid.`;

class UsageError extends Error {}

const VALUE_FLAGS = [
  "track",
  "suite",
  "tasks",
  "tasks-dir",
  "model",
  "max-output-tokens",
  "config",
  "harness",
  "trials",
  "concurrency",
  "out",
  "baseline",
  "agent",
] as const;
const SWITCHES = ["validate", "list", "sandbox", "keep-workspaces", "gate", "milestones", "help"] as const;

type Flags = Partial<Record<(typeof VALUE_FLAGS)[number], string>> & Partial<Record<(typeof SWITCHES)[number], true>>;

function parse(argv: readonly string[]): Flags {
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const name = arg.replace(/^--/, "");
    if (arg === "-h") flags.help = true;
    else if (!arg.startsWith("--")) throw new UsageError(`unexpected argument: ${arg}`);
    else if ((SWITCHES as readonly string[]).includes(name)) flags[name as (typeof SWITCHES)[number]] = true;
    else if ((VALUE_FLAGS as readonly string[]).includes(name)) {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      flags[name as (typeof VALUE_FLAGS)[number]] = value;
    } else throw new UsageError(`unknown option: ${arg}`);
  }
  return flags;
}

function positive(value: string | undefined, fallback: number, flag: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new UsageError(`${flag} needs a positive whole number`);
  return parsed;
}

async function readSettings(file: string, required: boolean): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    if (required) throw new Error(`${file}: cannot be read.`);
    return {};
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error(`${file}: not a JSON settings file.`);
  }
}

/** The settings the profile is taken from: `--config`, the environment's connection, or the usual files. */
async function connectionSettings(flags: Flags, cwd: string): Promise<Record<string, unknown>> {
  if (flags.config) return readSettings(path.resolve(cwd, flags.config), true);
  const env = process.env;
  if (env.EASY_AGENT_PROTOCOL?.trim() && env.EASY_AGENT_MODEL?.trim()) {
    const id = flags.model ?? "eval";
    return {
      model: id,
      models: {
        [id]: {
          protocol: env.EASY_AGENT_PROTOCOL.trim(),
          model: env.EASY_AGENT_MODEL.trim(),
          ...(env.EASY_AGENT_BASE_URL?.trim() ? { baseURL: env.EASY_AGENT_BASE_URL.trim() } : {}),
          ...(env.EASY_AGENT_API_KEY?.trim()
            ? { apiKey: "${EASY_AGENT_API_KEY}" }
            : { authentication: { type: "none" } }),
        },
      },
    };
  }
  const merged: Record<string, unknown> = {};
  for (const file of [
    path.join(homedir(), ".easy-agent", "settings.json"),
    path.join(cwd, ".easy-agent", "settings.json"),
    path.join(cwd, ".easy-agent", "settings.local.json"),
  ]) {
    const layer = await readSettings(file, false);
    for (const key of ["models", "env", "harnesses"]) {
      if (layer[key] && typeof layer[key] === "object")
        merged[key] = { ...(merged[key] as object), ...(layer[key] as object) };
    }
    if (typeof layer.model === "string") merged.model = layer.model;
  }
  return merged;
}

const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

export async function runEvalCommand(
  argv: readonly string[],
  io: { out: (text: string) => void; err: (text: string) => void; cwd: string } = {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    cwd: process.cwd(),
  },
): Promise<number> {
  try {
    const flags = parse(argv);
    if (flags.gate && (flags.milestones || flags.track === "live"))
      throw new UsageError("diagnostic sampling and live lookups cannot be used with --gate");
    if (flags.gate && (!flags.baseline || flags.validate || flags.list))
      throw new UsageError("--gate requires a run with --baseline");
    const maxOutputTokens = positive(flags["max-output-tokens"], EVAL_OUTPUT_TOKENS, "--max-output-tokens");
    if (flags.gate && maxOutputTokens < MIN_STANDARD_OUTPUT_TOKENS)
      throw new UsageError(`diagnostic output budgets below ${MIN_STANDARD_OUTPUT_TOKENS} cannot be used with --gate`);
    if (flags.help) {
      io.out(`${EVAL_USAGE}\n`);
      return 0;
    }
    if (flags.suite && flags["tasks-dir"]) throw new UsageError("choose --suite or --tasks-dir, not both");
    const inventory = Boolean(flags.list || flags.validate);
    const available = flags["tasks-dir"]
      ? await loadTasks(path.resolve(io.cwd, flags["tasks-dir"]))
      : await loadSuiteTasks(path.join(REPOSITORY_ROOT, "evals"), flags.suite ?? "all");
    const scoped = flags.suite || flags["tasks-dir"] || flags.tasks;
    const track = flags.track ?? (inventory ? "all" : scoped ? "regular" : flags.gate ? "regression" : "capability");
    const tasks = selectTasks(
      selectTrack(available, track, inventory),
      flags.tasks === undefined ? [] : flags.tasks.split(",").map((s) => s.trim()),
    );
    if (!tasks.length) throw new Error("no evaluation tasks");

    if (flags.list) {
      for (const task of tasks)
        io.out(
          `${task.id}  [${task.language ?? task.category + " / " + task.delivery}${task.requireAnswer ? " + answer" : ""}; ${task.tags.join(", ")}]  ${task.title}\n`,
        );
      return 0;
    }
    if (flags.validate) {
      let unsound = 0;
      for (const task of tasks) {
        const result = await validateTask(task);
        io.out(`${result.ok ? "ok  " : "FAIL"} ${task.id}\n`);
        for (const problem of result.problems) io.out(`     ${problem.replace(/\n/g, "\n     ")}\n`);
        if (!result.ok) unsound++;
      }
      io.out(`\n${tasks.length - unsound} of ${tasks.length} task(s) are sound.\n`);
      return unsound ? 1 : 0;
    }

    const trials = positive(flags.trials, 3, "--trials");
    const concurrency = positive(flags.concurrency, 4, "--concurrency");
    const model = await modelSetup(await connectionSettings(flags, io.cwd), flags.model);
    const budget = outputBudget(model.profile, maxOutputTokens);
    const agent = flags.agent
      ? (([executable, ...args]) => ({ executable: executable!, args }))(flags.agent.split(/\s+/).filter(Boolean))
      : builtAgent();
    const baseline = flags.baseline ? await readRun(path.resolve(io.cwd, flags.baseline)) : undefined;
    const outDir = path.resolve(
      io.cwd,
      flags.out ?? path.join("eval-results", `${stamp(new Date())}-${model.id.replace(/[^A-Za-z0-9._-]/g, "_")}`),
    );
    // A spec file is given relative to where the command runs; the Agent runs elsewhere.
    const harness =
      flags.harness && /[\\/]|\.(json|mjs|js)$/.test(flags.harness) && !flags.harness.startsWith("npm:")
        ? path.resolve(io.cwd, flags.harness)
        : flags.harness;

    io.out(`${tasks.length} task(s) × ${trials} run(s), ${concurrency} at a time, model ${model.id}\n`);
    const prior = model.profile.maxTokens;
    const override =
      typeof prior === "number" && prior !== budget.maxOutputTokens
        ? ` (profile ${prior} overridden in trial only)`
        : "";
    io.out(`${budgetLabel(budget)}${override}\n${outDir}\n\n`);
    const { run, comparison } = await runEval({
      tasks,
      agent,
      model,
      maxOutputTokens,
      ...(harness ? { harness } : {}),
      trials,
      concurrency,
      outDir,
      ...(baseline ? { baseline } : {}),
      ...(flags.gate ? { gate: true } : {}),
      ...(flags.milestones ? { milestones: true } : {}),
      ...(flags.sandbox ? { sandbox: true } : {}),
      ...(flags["keep-workspaces"] ? { keepWorkspaces: true } : {}),
      onTrial: (result: TrialResult, done, total) =>
        io.out(
          `[${done}/${total}] ${result.passed ? "pass" : "FAIL"} ${result.task} #${result.trial}  ${result.outcome}, ${result.turns ?? "?"} turns, ${(result.duration_ms / 1000).toFixed(1)}s${result.error ? `  (${result.error.split("\n")[0]!.slice(0, 120)})` : ""}\n`,
        ),
    });
    io.out(`\n${renderReport(run, comparison)}\nResults: ${path.join(outDir, "results.json")}\n`);
    if (budgetProblems(run).length) {
      io.err("Evaluation output budget could not be verified. See the trial traces.\n");
      return 1;
    }
    if (flags.gate && baseline) {
      const errors = gateProblems(run, baseline);
      if (errors.length) {
        io.err("Gate failed: " + errors.join("; ") + "\n");
        return 1;
      }
      io.out("Gate passed.\n");
    }
    return 0;
  } catch (error) {
    const usage = error instanceof UsageError;
    io.err(`eval: ${(error as Error).message}${usage ? `\n\n${EVAL_USAGE}` : ""}\n`);
    return usage ? 2 : 1;
  }
}
