/**
 * Runs evaluation tasks against an Agent and a model.
 *
 * Each run of a task ("trial") gets a copy of the task's workspace in a new
 * git repository and an empty home directory holding only the model profile.
 * The Agent runs there headless for a single prompt, or through one RPC
 * session for multi-turn tasks. The hidden check runs after it stops.
 *
 * The API Key reaches the Agent through the credential store of the trial's
 * home, not through the environment, so the commands the Agent runs do not
 * inherit it; it is also removed from everything the runner saves.
 */

import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { credentialStore, fileStore } from "../../config/credentials.js";
import { effectiveModelMetadata } from "../../config/modelMetadata.js";
import type { ModelProfileConfig } from "../../config/modelSchema.js";
import { runControlledProcess } from "../../utils/controlledProcess.js";
import { budgetProblems, mainRequestLimits, outputBudget } from "./budget.js";
import { conditionProblems, runConditions, trialSetProblems, trialTempPolicy } from "./conditions.js";
import { runDialogue } from "./dialogue.js";
import { observeMilestones } from "./milestones.js";
import {
  compareRuns,
  EVAL_RESULTS_VERSION,
  type EvalComparison,
  type EvalRun,
  renderReport,
  type TaskResult,
  type TrialOutcome,
  type TrialResult,
  type TrialUsage,
  totals,
} from "./summary.js";
import { type EvalTask, git, needsAnswer, prepareWorkspace, runCheck, tail } from "./tasks.js";

export { runDialogue };

export const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// ─── The model connection ────────────────────────────────────────────

export interface ModelSetup {
  /** Profile ID the Agent is started with. */
  id: string;
  /** The profile as written to a trial's settings: its key is a `${NAME}` reference. */
  profile: Record<string, unknown>;
  /** Keys for a trial's credential file, by reference name. */
  credentials: Record<string, string>;
  /** Values removed from every file the runner saves. */
  secrets: string[];
  /** `harnesses` of the settings, so `--harness <name>` finds its Agent. */
  harnesses?: Record<string, unknown>;
}

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const LITERAL_KEY_NAME = "EVAL_MODEL_API_KEY";

/**
 * Take one profile out of `settings` for the trials. A `${NAME}` in its API
 * Key is read from `env`, the settings' own `env` block, or this machine's
 * credential store; a key written in the settings is moved to a reference.
 * References in `baseURL` and `headers` are replaced by their values.
 */
export async function modelSetup(
  settings: Record<string, unknown>,
  id: string | undefined,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<ModelSetup> {
  const models = (settings.models ?? {}) as Record<string, Record<string, unknown>>;
  const chosen = id ?? (typeof settings.model === "string" ? settings.model : undefined);
  const available = Object.keys(models);
  if (!chosen) {
    throw new Error(
      available.length
        ? `choose a model profile with --model (${available.join(", ")}).`
        : "no model profile is configured; pass --config <settings.json>, or set EASY_AGENT_PROTOCOL and EASY_AGENT_MODEL.",
    );
  }
  const saved = models[chosen];
  if (!saved)
    throw new Error(`profile "${chosen}" does not exist${available.length ? ` (${available.join(", ")})` : ""}.`);

  const settingsEnv = (settings.env ?? {}) as Record<string, unknown>;
  const fromEnvironment = (name: string): string | undefined => {
    const value = env[name]?.trim() || (typeof settingsEnv[name] === "string" ? (settingsEnv[name] as string) : "");
    return value || undefined;
  };
  const secrets: string[] = [];
  const inline = (value: string, field: string, secret: boolean): string =>
    value.replace(REFERENCE, (_, name: string) => {
      const resolved = fromEnvironment(name);
      if (resolved === undefined) throw new Error(`models.${chosen}.${field} refers to \${${name}}, which is unset.`);
      if (secret) secrets.push(resolved);
      return resolved;
    });

  const profile: Record<string, unknown> = { ...saved };
  if (typeof saved.baseURL === "string") profile.baseURL = inline(saved.baseURL, "baseURL", false);
  if (saved.headers && typeof saved.headers === "object") {
    profile.headers = Object.fromEntries(
      Object.entries(saved.headers as Record<string, unknown>).map(([name, value]) => [
        name,
        typeof value === "string" ? inline(value, `headers.${name}`, true) : value,
      ]),
    );
  }

  const credentials: Record<string, string> = {};
  if (typeof saved.apiKey === "string") {
    const names = [...saved.apiKey.matchAll(REFERENCE)].map((match) => match[1]!);
    if (names.length === 0) {
      credentials[LITERAL_KEY_NAME] = saved.apiKey;
      profile.apiKey = `\${${LITERAL_KEY_NAME}}`;
    } else {
      const missing = names.filter((name) => fromEnvironment(name) === undefined);
      const stored = missing.length ? await credentialStore(env).get(missing) : {};
      for (const name of names) {
        const value = fromEnvironment(name) ?? stored[name];
        if (!value) {
          throw new Error(
            `models.${chosen}.apiKey refers to \${${name}}, which is unset and not in the credential store.`,
          );
        }
        credentials[name] = value;
      }
    }
  }
  secrets.push(...Object.values(credentials));
  return {
    id: chosen,
    profile,
    credentials,
    secrets: [...new Set(secrets)].filter((secret) => secret.length >= 6),
    ...(settings.harnesses && typeof settings.harnesses === "object"
      ? { harnesses: settings.harnesses as Record<string, unknown> }
      : {}),
  };
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  return out;
}

/** Headless may put its last assistant sentence in an error result and the actual cause on stderr. */
export function executionError(stderr: string, reply: unknown, fallback: string): string {
  const explicit = stderr
    .trimEnd()
    .split(/\r?\n/)
    .reverse()
    .find((line) => /^(?:Error|Fatal):\s/.test(line));
  return explicit || (typeof reply === "string" && reply.trim()) || tail(stderr, 3) || fallback;
}

// ─── One trial ───────────────────────────────────────────────────────

export interface AgentCommand {
  executable: string;
  args: string[];
}

/** The repository's build: `npm run build` first. */
export function builtAgent(): AgentCommand {
  return { executable: process.execPath, args: [path.join(REPOSITORY_ROOT, "dist", "eagent.js")] };
}

export interface TrialOptions {
  maxOutputTokens?: number;
  task: EvalTask;
  trial: number;
  agent: AgentCommand;
  model: ModelSetup;
  /** `--harness` for the Agent: a name from the settings, a spec file, or a package. */
  harness?: string;
  /** Where this trial's files are saved. */
  outDir: string;
  /** Turn on the OS sandbox for the Agent's shell commands. */
  sandbox?: boolean;
  /** Leave the trial's home and workspace on disk and say where. */
  keepWorkspace?: boolean;
  milestones?: boolean;
  /** Extra variables for the Agent and the check. */
  env?: Record<string, string>;
}

const SCRUBBED_PREFIXES = ["ANTHROPIC_", "OPENAI_", "GEMINI_", "GOOGLE_", "EASY_AGENT_", "WEB_SEARCH_", "MCP_"];
const CREDENTIAL_NAME = /(?:^|_)(?:API_?KEY|AUTH_TOKEN|ACCESS_TOKEN|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/;

/** This process's environment without credentials or Easy Agent settings, with `home` as the home directory. */
export function trialEnvironment(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (value === undefined || CREDENTIAL_NAME.test(upper)) continue;
    if (SCRUBBED_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (["NODE_OPTIONS", "NODE_PATH", "EDITOR", "VISUAL"].includes(upper)) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    // The key is in the home's credential file; the machine's keychain is never used.
    EASY_AGENT_CREDENTIAL_STORE: "file",
    NO_COLOR: "1",
    GIT_AUTHOR_NAME: "Easy Agent Eval",
    GIT_AUTHOR_EMAIL: "eval@example.invalid",
    GIT_COMMITTER_NAME: "Easy Agent Eval",
    GIT_COMMITTER_EMAIL: "eval@example.invalid",
    ...extra,
  };
}

/** What a stream-json run adds up to. */
export interface StreamTally {
  toolCalls: number;
  toolErrors: number;
  tools: Record<string, number>;
  result: Record<string, unknown> | null;
  awaitingReply?: boolean;
  userTurn?: number;
}

export function newTally(): StreamTally {
  return { toolCalls: 0, toolErrors: 0, tools: {}, result: null };
}

/** Count one stream-json line into `tally`; lines that are not JSON are ignored. */
export function tallyLine(tally: StreamTally, line: string): void {
  if (!line.trim()) return;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (message.type === "user" && typeof message.turn === "number") tally.userTurn = message.turn;
  if (message.type === "result") {
    tally.result = message;
    return;
  }
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (message.type === "assistant" && typeof content === "string" && content.trim()) tally.awaitingReply = false;
  if (!Array.isArray(content)) return;
  // Headless can repeat the previous nonempty text if a tool is followed by an empty turn.
  if (message.type === "assistant") {
    if (content.some((b) => b.type === "tool_use")) tally.awaitingReply = true;
    else if (content.some((b) => b.type === "text" && typeof b.text === "string" && b.text.trim()))
      tally.awaitingReply = false;
  }
  for (const block of content as Array<Record<string, unknown>>) {
    if (message.type === "assistant" && block.type === "tool_use" && typeof block.name === "string") {
      tally.toolCalls++;
      tally.tools[block.name] = (tally.tools[block.name] ?? 0) + 1;
    } else if (message.type === "user" && block.type === "tool_result" && block.is_error === true) {
      tally.toolErrors++;
    }
  }
}

const tokens = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function usageOf(result: Record<string, unknown> | null): TrialUsage | null {
  const usage = result?.usage as Record<string, unknown> | undefined;
  if (!usage) return null;
  return {
    input_tokens: tokens(usage.input_tokens),
    output_tokens: tokens(usage.output_tokens),
    cache_read_input_tokens: tokens(usage.cache_read_input_tokens),
    cache_creation_input_tokens: tokens(usage.cache_creation_input_tokens),
  };
}

async function findFiles(dir: string, suffix: string): Promise<string[]> {
  const found: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await findFiles(file, suffix)));
    else if (entry.name.endsWith(suffix)) found.push(file);
  }
  return found.sort();
}

export interface TrialRun {
  result: TrialResult;
  harness: { name: string; hash: string } | null;
}

/** Never let Git discover a parent repository if the Agent damaged the trial. */
async function workspaceDiff(workspace: string, base: string, env: NodeJS.ProcessEnv): Promise<string> {
  const dir = path.join(workspace, ".git");
  if (!(await lstat(workspace)).isDirectory() || !(await lstat(dir)).isDirectory())
    throw new Error("Expected the trial workspace and its .git directory");
  // Pin both paths even after the check. A valid trial may include new commits.
  const local = { ...env, GIT_DIR: dir, GIT_WORK_TREE: workspace, GIT_COMMON_DIR: dir };
  await git(workspace, ["merge-base", "--is-ancestor", base, "HEAD"], local);
  await git(workspace, ["add", "--all"], local);
  return git(workspace, ["diff", "--cached", "--binary", base], local);
}

export async function runTrial(options: TrialOptions): Promise<TrialRun> {
  const { task, model } = options;
  const budget = outputBudget(model.profile, options.maxOutputTokens);
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const scratch = path.join(root, "tmp");
  // Keep temporary names local even when the parent or caller sets a shared
  // TMPDIR. The sandbox derives its writable temp root from the child's env.
  const env: NodeJS.ProcessEnv = {
    ...trialEnvironment(home, options.env),
    TMPDIR: scratch,
    TEMP: scratch,
    TMP: scratch,
    TMPPREFIX: path.join(scratch, "zsh"),
    // The sandbox runtime sets TMPDIR again when it wraps a command.
    CLAUDE_CODE_TMPDIR: scratch,
  };
  // A runner launched by a Git hook can inherit paths into the caller's checkout.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key))
      delete env[key];
  }
  const clean = (text: string) => redact(text, model.secrets);
  await mkdir(options.outDir, { recursive: true });
  try {
    await mkdir(scratch, { mode: 0o700 });
    const denyShared = (await trialTempPolicy(!!options.sandbox)) === "private-deny-shared-tmp";
    const base = await prepareWorkspace(task, workspace, env);
    await mkdir(path.join(home, ".easy-agent"), { recursive: true });
    await writeFile(
      path.join(home, ".easy-agent", "settings.json"),
      JSON.stringify(
        {
          model: model.id,
          models: { [model.id]: { ...model.profile, maxTokens: budget.maxOutputTokens } },
          // A session title is one more model request that is not part of the task.
          autoTitle: false,
          ...(task.followUps ? { maxTurns: task.maxTurns } : {}),
          ...(model.harnesses ? { harnesses: model.harnesses } : {}),
          ...(options.sandbox
            ? {
                sandbox: {
                  enabled: true,
                  failClosed: true,
                  allowUnsandboxedCommands: false,
                  ...(denyShared ? { filesystem: { denyRead: ["/tmp"] } } : {}),
                },
              }
            : {}),
        },
        null,
        2,
      ),
    );
    const store = fileStore(path.join(home, ".easy-agent", "credentials.json"));
    for (const [name, value] of Object.entries(model.credentials)) await store.set(name, value);

    // The Agent's output, saved line by line as it arrives.
    if (!task.followUps) await writeFile(path.join(options.outDir, "prompt.txt"), clean(task.prompt));
    const tally = newTally();
    const stream = createWriteStream(path.join(options.outDir, "stream.jsonl"));
    const timing = createWriteStream(path.join(options.outDir, "timing.jsonl"));
    let pending = "";
    let sequence = 0;
    const started = performance.now();
    const milestones = options.milestones ? observeMilestones(task, workspace, started) : undefined;
    const onLine = (line: string) => {
      const ms = Math.round(performance.now() - started);
      tallyLine(tally, line);
      if (milestones && line.includes('"tool_result"')) milestones.sample();
      stream.write(`${clean(line)}\n`);
      timing.write(`${JSON.stringify({ line: ++sequence, ms, turn: tally.userTurn ?? 1 })}\n`);
    };
    const command = {
      executable: options.agent.executable,
      cwd: workspace,
      env,
      timeoutMs: task.timeoutSeconds * 1000,
      maxOutputBytes: 1024 * 1024,
      onStdout: (chunk: string) => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) onLine(line);
      },
    };
    const harnessArgs = options.harness ? ["--harness", options.harness] : [];
    const run = await (task.followUps
      ? runDialogue({
          ...command,
          args: [...options.agent.args, ...harnessArgs],
          task,
          model: model.id,
          pricing: effectiveModelMetadata(model.profile as ModelProfileConfig).pricing,
          permissionMode: "bypass",
        })
      : runControlledProcess({
          ...command,
          args: [
            ...options.agent.args,
            "-p",
            task.prompt,
            "--output-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--save-session",
            "--max-turns",
            String(task.maxTurns),
            "--deadline-ms",
            String(Date.now() + command.timeoutMs),
            "--model",
            model.id,
            ...harnessArgs,
          ],
        })
    ).finally(async () => {
      if (pending.trim()) onLine(pending);
      await milestones?.stop();
      await Promise.all([stream, timing].map((file) => new Promise<void>((resolve) => file.end(resolve))));
    });
    if (run.stderr.trim()) await writeFile(path.join(options.outDir, "stderr.txt"), clean(run.stderr));

    const result = tally.result;
    const outcome: TrialOutcome =
      run.reason === "timeout" || result?.timed_out === true
        ? "timeout"
        : result?.subtype === "success" && !result.is_error && run.exitCode === 0
          ? "completed"
          : result?.subtype === "error_max_turns"
            ? "max_turns"
            : "error";
    const detail =
      outcome === "timeout"
        ? result?.timed_out === true
          ? "Agent reported that the task deadline expired"
          : `no result after ${task.timeoutSeconds}s`
        : outcome === "error"
          ? executionError(
              run.stderr,
              result?.result,
              run.spawnError?.message ?? `the Agent exited with code ${run.exitCode} and no result`,
            )
          : undefined;

    // Preserve the trace and usage even when the workspace can no longer be graded.
    let diffError: string | undefined;
    try {
      const diff = await workspaceDiff(workspace, base, env);
      await writeFile(path.join(options.outDir, "diff.patch"), clean(diff));
    } catch (error) {
      diffError = `Failed to capture workspace diff: ${clean((error as Error).message)}`;
      await writeFile(path.join(options.outDir, "diff.patch"), `# ${diffError}\n`);
    }
    const records = await findFiles(path.join(home, ".easy-agent"), ".trace.ndjson");
    const text = await Promise.all(records.map((file) => readFile(file, "utf8")));
    if (records.length) await writeFile(path.join(options.outDir, "trace.ndjson"), clean(text.join("")));

    const answer =
      needsAnswer(task) && outcome === "completed" && !tally.awaitingReply && typeof result?.result === "string"
        ? result.result
        : undefined;
    if (answer !== undefined) await writeFile(path.join(options.outDir, "answer.txt"), clean(answer));
    const check = diffError
      ? { passed: false, exitCode: null, timedOut: false, durationMs: 0, output: diffError }
      : await runCheck(task, workspace, env, answer);
    await writeFile(
      path.join(options.outDir, "check.log"),
      clean(
        `${diffError ? "Check skipped" : "$ " + task.check}\n${check.output}\nexit code: ${check.exitCode ?? "none"}\n`,
      ),
    );
    if (milestones) {
      const report = await milestones.report((home) => trialEnvironment(home, options.env));
      await writeFile(path.join(options.outDir, "milestones.json"), JSON.stringify(report, null, 2) + "\n");
    }
    const harness = result?.harness as { name: string; hash: string } | undefined;
    return {
      harness: harness ?? null,
      result: {
        task: task.id,
        trial: options.trial,
        passed: check.passed,
        outcome,
        ...(detail ? { error: clean(detail).slice(0, 500) } : {}),
        turns: typeof result?.num_turns === "number" ? result.num_turns : null,
        duration_ms: run.durationMs,
        output_limits: mainRequestLimits(text),
        usage: usageOf(result),
        cost_usd: typeof result?.total_cost_usd === "number" ? result.total_cost_usd : null,
        tool_calls: tally.toolCalls,
        tool_errors: tally.toolErrors,
        tools: tally.tools,
        check: { exit_code: check.exitCode, timed_out: check.timedOut, duration_ms: check.durationMs },
        ...(typeof result?.session_id === "string" ? { session_id: result.session_id } : {}),
      },
    };
  } finally {
    if (options.keepWorkspace) await writeFile(path.join(options.outDir, "workspace.txt"), `${root}\n`);
    else await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

// ─── A whole run ─────────────────────────────────────────────────────

export interface EvalOptions {
  maxOutputTokens?: number;
  tasks: readonly EvalTask[];
  agent: AgentCommand;
  model: ModelSetup;
  harness?: string;
  /** Runs of each task. */
  trials: number;
  concurrency: number;
  /** `results.json`, `summary.md` and `trials/<task>/<n>/` are written here. */
  outDir: string;
  baseline?: EvalRun;
  gate?: boolean;
  sandbox?: boolean;
  keepWorkspaces?: boolean;
  milestones?: boolean;
  env?: Record<string, string>;
  onTrial?: (result: TrialResult, done: number, total: number) => void;
}

async function output(
  command: AgentCommand | { executable: string; args: string[] },
  cwd: string,
): Promise<string | null> {
  const result = await runControlledProcess({
    executable: command.executable,
    args: command.args,
    cwd,
    env: process.env,
    timeoutMs: 30_000,
  });
  return result.reason === "completed" && result.exitCode === 0 ? result.stdout.trim() : null;
}

export async function runEval(options: EvalOptions): Promise<{ run: EvalRun; comparison?: EvalComparison }> {
  if (
    options.gate &&
    [...options.tasks, ...(options.baseline?.tasks ?? [])].some((t) => t.tags?.includes("live-source"))
  ) {
    throw new Error("incomparable baseline: live sources are excluded from the gate");
  }
  if (options.gate && (options.milestones || options.baseline?.milestones)) {
    throw new Error("incomparable baseline: diagnostic sampling is excluded from the gate");
  }
  const startedAt = new Date();
  const conditions = await runConditions(
    options.tasks,
    options.model,
    options.concurrency,
    !!options.sandbox,
    options.maxOutputTokens,
  );
  const model = {
    id: options.model.id,
    protocol: String(options.model.profile.protocol ?? ""),
    model: String(options.model.profile.model ?? ""),
  };
  if (options.baseline) {
    const baseline = options.baseline;
    if (
      conditions.requestedOutputTokens !== baseline.conditions?.requestedOutputTokens ||
      conditions.outputBudgetMode !== baseline.conditions.outputBudgetMode ||
      conditions.maxOutputTokens !== baseline.conditions.maxOutputTokens
    )
      throw new Error("incomparable baseline: missing or different output budget, collect a fresh baseline");
    const problem = budgetProblems(baseline)[0];
    if (problem) throw new Error("incomparable baseline: " + problem);
  }
  if (options.gate && options.baseline) {
    const errors = conditionProblems(conditions, model, options.trials, options.baseline);
    errors.push(
      ...trialSetProblems(
        options.baseline,
        options.tasks.map((t) => t.id),
      ),
    );
    if (errors.length) throw new Error("incomparable baseline: " + errors.join("; "));
  }
  await mkdir(options.outDir, { recursive: true });
  if ((await readdir(options.outDir)).length) throw new Error("choose an empty output directory: " + options.outDir);
  const version = await output({ ...options.agent, args: [...options.agent.args, "--version"] }, REPOSITORY_ROOT);
  if (version === null) {
    throw new Error(
      `the Agent did not start (${options.agent.executable} ${options.agent.args.join(" ")} --version); run "npm run build" first, or pass --agent.`,
    );
  }
  const commit = await output({ executable: "git", args: ["rev-parse", "--short", "HEAD"] }, REPOSITORY_ROOT);

  // Trial by trial rather than task by task, so an interrupted run has every task once before any twice.
  const queue = Array.from({ length: options.trials }, (_, index) =>
    options.tasks.map((task) => ({ task, trial: index + 1 })),
  ).flat();
  const total = queue.length;
  const results = new Map<string, TrialResult[]>(options.tasks.map((task) => [task.id, []]));
  let harness: { name: string; hash: string } | null = null;
  let done = 0;
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { task, trial } = next;
      let finished: TrialRun;
      try {
        finished = await runTrial({
          task,
          trial,
          agent: options.agent,
          model: options.model,
          maxOutputTokens: conditions.requestedOutputTokens,
          ...(options.harness ? { harness: options.harness } : {}),
          outDir: path.join(options.outDir, "trials", task.id, String(trial)),
          ...(options.sandbox ? { sandbox: true } : {}),
          ...(options.milestones ? { milestones: true } : {}),
          ...(options.keepWorkspaces ? { keepWorkspace: true } : {}),
          ...(options.env ? { env: options.env } : {}),
        });
      } catch (error) {
        // The trial could not be set up or checked; it counts as an error, not as a pass.
        finished = {
          harness: null,
          result: {
            task: task.id,
            trial,
            passed: false,
            outcome: "error",
            error: redact((error as Error).message, options.model.secrets).slice(0, 500),
            turns: null,
            duration_ms: 0,
            usage: null,
            cost_usd: null,
            tool_calls: 0,
            tool_errors: 0,
            tools: {},
            check: { exit_code: null, timed_out: false, duration_ms: 0 },
          },
        };
      }
      harness ??= finished.harness;
      results.get(task.id)!.push(finished.result);
      options.onTrial?.(finished.result, ++done, total);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency, total)) }, worker));

  const tasks: TaskResult[] = options.tasks.map((task) => ({
    id: task.id,
    ...(task.language ? { language: task.language } : {}),
    category: task.category,
    delivery: task.delivery,
    ...(task.requireAnswer ? { requireAnswer: true as const } : {}),
    tags: task.tags,
    issues: task.issues,
    trials: results.get(task.id)!.sort((a, b) => a.trial - b.trial),
  }));
  const run: EvalRun = {
    schema_version: EVAL_RESULTS_VERSION,
    ...(options.milestones ? { milestones: true } : {}),
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    agent: { version: version.replace(/^eagent\s+/, ""), harness, commit },
    model,
    conditions,
    trials_per_task: options.trials,
    tasks,
    totals: totals(tasks),
  };
  const comparison = options.baseline && !budgetProblems(run).length ? compareRuns(run, options.baseline) : undefined;
  await writeFile(path.join(options.outDir, "results.json"), `${JSON.stringify(run, null, 2)}\n`);
  await writeFile(path.join(options.outDir, "summary.md"), renderReport(run, comparison));
  return { run, ...(comparison ? { comparison } : {}) };
}

/** A `results.json` written by an earlier run, to compare with. */
export async function readRun(file: string): Promise<EvalRun> {
  let run: EvalRun;
  try {
    run = JSON.parse(await readFile(file, "utf8")) as EvalRun;
  } catch {
    throw new Error(`${file}: not a results file.`);
  }
  if (run?.schema_version !== EVAL_RESULTS_VERSION || !Array.isArray(run.tasks)) {
    throw new Error(`${file}: not a results file of version ${EVAL_RESULTS_VERSION}.`);
  }
  return run;
}
