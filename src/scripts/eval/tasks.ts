/**
 * Evaluation tasks: one directory per task under `evals/tasks/<id>/`.
 *
 *   task.json        what the Agent is asked and how the result is checked
 *   workspace/       the project the Agent starts in
 *   hidden/          files copied over the workspace after the Agent stops,
 *                    before the check runs; the Agent never sees them
 *   solution.patch   a reference solution, which proves the task can be
 *                    solved and that the check accepts a correct result
 *
 * A task passes when its check command exits 0 in the workspace.
 */

import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { runControlledProcess } from "../../utils/controlledProcess.js";

const TaskFileSchema = z.strictObject({
  title: z.string().min(1),
  /** The message sent to the Agent. */
  prompt: z.string().min(1),
  language: z.enum(["node", "typescript", "python"]),
  tags: z.array(z.string().min(1)).min(1),
  /** What the task measures, in a sentence. */
  capability: z.string().min(1),
  /** Issues a failure of this task points to. */
  issues: z.array(z.number().int().positive()).default([]),
  /** Wall-clock limit for the Agent. */
  timeoutSeconds: z.number().int().positive().default(600),
  maxTurns: z.number().int().positive().default(40),
  /** Run in the workspace through the shell after `hidden/` is copied in; exit 0 passes. */
  check: z.string().min(1),
  checkTimeoutSeconds: z.number().int().positive().default(120),
});

export interface EvalTask extends z.infer<typeof TaskFileSchema> {
  id: string;
  dir: string;
}

export const TASK_ID = /^[a-z0-9][a-z0-9-]*$/;

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** Every task under `root`, sorted by ID. A directory without `task.json` is not a task. */
export async function loadTasks(root: string): Promise<EvalTask[]> {
  let entries: string[];
  try {
    entries = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    throw new Error(`${root}: no task directory.`);
  }
  const tasks: EvalTask[] = [];
  for (const id of entries.sort()) {
    const dir = path.join(root, id);
    const file = path.join(dir, "task.json");
    if (!(await exists(file))) continue;
    if (!TASK_ID.test(id)) throw new Error(`${dir}: a task ID uses lowercase letters, digits and hyphens.`);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file, "utf8"));
    } catch {
      throw new Error(`${file}: not valid JSON.`);
    }
    const parsed = TaskFileSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new Error(`${file}: ${issue.path.join(".") || "task"}: ${issue.message}`);
    }
    tasks.push({ ...parsed.data, id, dir });
  }
  return tasks;
}

/**
 * Tasks matching any of `patterns`: an ID, an ID prefix ending in `*`, or
 * `tag:<name>`. No patterns selects every task; a pattern that matches
 * nothing is an error, so a typo does not silently run fewer tasks.
 */
export function selectTasks(tasks: readonly EvalTask[], patterns: readonly string[]): EvalTask[] {
  if (patterns.length === 0) return [...tasks];
  const selected = new Set<EvalTask>();
  for (const pattern of patterns) {
    const matches = tasks.filter((task) =>
      pattern.startsWith("tag:")
        ? task.tags.includes(pattern.slice(4))
        : pattern.endsWith("*")
          ? task.id.startsWith(pattern.slice(0, -1))
          : task.id === pattern,
    );
    if (matches.length === 0) throw new Error(`no task matches "${pattern}".`);
    for (const task of matches) selected.add(task);
  }
  return tasks.filter((task) => selected.has(task));
}

// ─── Workspaces ──────────────────────────────────────────────────────

const GIT_IDENTITY = [
  "-c",
  "user.name=Easy Agent Eval",
  "-c",
  "user.email=eval@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "init.defaultBranch=main",
];

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await runControlledProcess({
    executable: "git",
    args: [...GIT_IDENTITY, ...args],
    cwd,
    env: env ?? process.env,
    timeoutMs: 60_000,
    maxOutputBytes: 8 * 1024 * 1024,
  });
  if (result.reason !== "completed" || result.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed in ${cwd}: ${result.stderr.trim() || result.reason}`);
  }
  return result.stdout;
}

/** Copy the task's workspace to `dest` and commit it, so the Agent starts in a clean repository. Returns the commit. */
export async function prepareWorkspace(task: EvalTask, dest: string, env?: NodeJS.ProcessEnv): Promise<string> {
  await mkdir(dest, { recursive: true });
  await cp(path.join(task.dir, "workspace"), dest, { recursive: true });
  await git(dest, ["init", "--quiet"], env);
  await git(dest, ["add", "--all"], env);
  await git(dest, ["commit", "--quiet", "--allow-empty", "-m", "Initial state"], env);
  return (await git(dest, ["rev-parse", "HEAD"], env)).trim();
}

export interface CheckResult {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Combined output, the end of it when long. */
  output: string;
}

/** Copy `hidden/` over the workspace and run the task's check there. */
export async function runCheck(task: EvalTask, workspace: string, env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const hidden = path.join(task.dir, "hidden");
  if (await exists(hidden)) await cp(hidden, workspace, { recursive: true, force: true });
  const windows = process.platform === "win32";
  const result = await runControlledProcess({
    executable: windows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh",
    args: windows ? ["/d", "/s", "/c", task.check] : ["-c", task.check],
    cwd: workspace,
    env,
    timeoutMs: task.checkTimeoutSeconds * 1000,
    maxOutputBytes: 256 * 1024,
  });
  const timedOut = result.reason === "timeout";
  return {
    passed: result.reason === "completed" && result.exitCode === 0,
    exitCode: result.exitCode,
    timedOut,
    durationMs: result.durationMs,
    output: [result.stdout, result.stderr, timedOut ? `check timed out after ${task.checkTimeoutSeconds}s` : ""]
      .filter(Boolean)
      .join("\n"),
  };
}

// ─── Validation ──────────────────────────────────────────────────────

export interface TaskValidation {
  id: string;
  ok: boolean;
  problems: string[];
}

/**
 * A task is sound when its check fails on the untouched workspace and passes
 * once `solution.patch` is applied. No model is involved.
 */
export async function validateTask(task: EvalTask, env: NodeJS.ProcessEnv = process.env): Promise<TaskValidation> {
  const problems: string[] = [];
  for (const required of ["workspace", "hidden", "solution.patch"]) {
    if (!(await exists(path.join(task.dir, required)))) problems.push(`${required} is missing`);
  }
  if (problems.length > 0) return { id: task.id, ok: false, problems };
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-validate-"));
  try {
    const untouched = path.join(root, "untouched");
    await prepareWorkspace(task, untouched, env);
    const solved = path.join(root, "solved");
    // Copy the clean Git tree before either check adds hidden files or mutates the project.
    await cp(untouched, solved, { recursive: true });
    const before = await runCheck(task, untouched, env);
    if (before.passed) problems.push("the check passes on the untouched workspace, so it does not measure the task");

    try {
      await git(solved, ["apply", "--whitespace=nowarn", path.join(task.dir, "solution.patch")], env);
    } catch (error) {
      problems.push(`solution.patch does not apply: ${(error as Error).message}`);
    }
    if (problems.length === 0 || before.passed) {
      const after = await runCheck(task, solved, env);
      if (!after.passed) {
        problems.push(`the check fails with solution.patch applied:\n${tail(after.output, 30)}`);
      }
    }
  } catch (error) {
    problems.push((error as Error).message);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
  return { id: task.id, ok: problems.length === 0, problems };
}

export function tail(text: string, lines: number): string {
  const all = text.trimEnd().split(/\r?\n/);
  return all.slice(-lines).join("\n");
}
