/**
 * Evaluation tasks: one directory per task under `evals/<suite>/<id>/`.
 *
 *   task.json        what the Agent is asked and how the result is checked
 *   workspace/       the project the Agent starts in
 *   hidden/          files copied over the workspace after the Agent stops,
 *                    before the check runs; the Agent never sees them
 *   solution.patch   a reference workspace change
 *   solution.txt     a reference final reply for answer or joint delivery
 *
 * Enforce the delivery and file constraints before running the task's hidden check.
 */

import { constants } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { runControlledProcess } from "../../utils/controlledProcess.js";
import { EVAL_SUITES, GENERAL_CATEGORIES } from "./suites.js";

export { EVAL_SUITES, selectTrack } from "./suites.js";

const FilePath = z
  .string()
  .refine(
    (file) =>
      !/[\\:\0]/.test(file) && file.split("/").every((part) => !["", ".", "..", ".git", "eval_checks"].includes(part)),
    "expected an exact workspace-relative file path",
  );

const TaskFileSchema = z
  .strictObject({
    title: z.string().min(1),
    /** The message sent to the Agent. */
    prompt: z.string().min(1),
    /** Separate user turns delivered only when the preceding turn completes. */
    followUps: z.array(z.string().trim().min(1)).min(1).optional(),
    language: z.enum(["node", "typescript", "python"]).optional(),
    category: z.enum(["coding", ...GENERAL_CATEGORIES]).default("coding"),
    delivery: z.enum(["workspace", "answer"]).default("workspace"),
    /** Also require a final reply when checking a constrained workspace. */
    requireAnswer: z.literal(true).optional(),
    allowedChanges: z.array(FilePath).min(1).optional(),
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
  })
  .superRefine((task, ctx) => {
    if (task.category === "coding" && !task.language)
      ctx.addIssue({ code: "custom", path: ["language"], message: "coding tasks require a language" });
    if (task.category !== "coding" && task.language)
      ctx.addIssue({
        code: "custom",
        path: ["language"],
        message: "language describes a coding task, not the checker",
      });
    if (task.delivery === "answer" && task.allowedChanges)
      ctx.addIssue({ code: "custom", path: ["allowedChanges"], message: "answer tasks are read-only" });
    if (task.requireAnswer && (task.delivery !== "workspace" || !task.allowedChanges))
      ctx.addIssue({
        code: "custom",
        path: ["requireAnswer"],
        message: "requires workspace delivery with allowedChanges",
      });
    if (task.category !== "coding" && task.delivery === "workspace" && !task.allowedChanges)
      ctx.addIssue({ code: "custom", path: ["allowedChanges"], message: "declare the files this task may change" });
  });

export interface EvalTask extends z.infer<typeof TaskFileSchema> {
  id: string;
  dir: string;
}

export const needsAnswer = (task: EvalTask) => task.delivery === "answer" || task.requireAnswer === true;
export const referenceFiles = (task: EvalTask) => [
  ...(task.delivery === "workspace" ? ["solution.patch"] : []),
  ...(needsAnswer(task) ? ["solution.txt"] : []),
];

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

/** Load the same manifests for single-suite and combined reports. */
export async function loadSuiteTasks(root: string, suite: string) {
  const selected = EVAL_SUITES.filter(({ directory }) => suite === "all" || suite === directory);
  if (!selected.length) throw new Error(`unknown evaluation suite: ${suite}`);
  const ids = new Set<string>();
  const tasks: (EvalTask & { suite: string })[] = [];
  for (const { directory } of selected) {
    const items = await loadTasks(path.join(root, directory));
    if (!items.length) throw new Error(`${directory}: no tasks`);
    for (const task of items) {
      if (ids.has(task.id)) throw new Error(`duplicate task ID: ${task.id}`);
      ids.add(task.id);
      tasks.push({ ...task, suite: directory });
    }
  }
  return tasks;
}

/**
 * Tasks matching any of `patterns`: an ID, an ID prefix ending in `*`, or
 * `tag:<name>` or `category:<name>`. No patterns selects every task; a pattern that matches
 * nothing is an error, so a typo does not silently run fewer tasks.
 */
export function selectTasks(tasks: readonly EvalTask[], patterns: readonly string[]): EvalTask[] {
  if (patterns.length === 0) return [...tasks];
  const selected = new Set<EvalTask>();
  for (const pattern of patterns) {
    const matches = tasks.filter((task) =>
      pattern.startsWith("category:")
        ? task.category === pattern.slice(9)
        : pattern.startsWith("tag:")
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

/** Each JSON member has one unquoted colon. Parsing discards repeated names, including escaped aliases. */
function hasDuplicateJsonKey(text: string): boolean {
  const pending: unknown[] = [];
  try {
    pending.push(JSON.parse(text.trim()));
  } catch {
    // Replies may be prose. The task's checker owns its formatting rules.
    return false;
  }
  let members = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members++;
  }
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== "object") continue;
    const children = Array.isArray(item) ? item : Object.values(item);
    if (!Array.isArray(item)) members -= children.length;
    for (const child of children) pending.push(child);
  }
  return members > 0;
}

async function fileHasDuplicateJsonKey(file: string): Promise<boolean> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const text = await handle.readFile("utf8");
    // JSON Lines uses LF. A bare CR can be whitespace inside a record.
    return /\.jsonl$/i.test(file) ? text.split("\n").some(hasDuplicateJsonKey) : hasDuplicateJsonKey(text);
  } finally {
    await handle.close();
  }
}

/** Compare the final tree to the original fixture, including ignored files and committed edits.
 * Git's index belongs to the trial. Never follow an agent-created symlink to score an artifact.
 */
async function unexpectedChanges(task: EvalTask, workspace: string): Promise<string[]> {
  const allowed = new Set(task.allowedChanges);
  const parents = new Set<string>();
  for (const file of allowed) {
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) parents.add(dir);
  }
  const original = path.join(task.dir, "workspace");
  const problems: string[] = [];
  async function visit(rel: string, left: boolean, right: boolean): Promise<void> {
    const before = path.join(original, rel);
    const after = path.join(workspace, rel);
    const a = left ? await lstat(before) : null;
    const b = right ? await lstat(after) : null;
    if (a?.isDirectory() || b?.isDirectory()) {
      if ((a && !a.isDirectory()) || (b && !b.isDirectory()) || ((!a || !b) && !parents.has(rel))) {
        problems.push(rel || ".");
        return;
      }
      const old = new Set(a ? await readdir(before) : []);
      const current = new Set(b ? await readdir(after) : []);
      for (const name of new Set([...old, ...current])) {
        if (!rel && name === ".git") continue;
        await visit(path.posix.join(rel, name), old.has(name), current.has(name));
      }
    } else if ((a && !a.isFile()) || (b && !b.isFile())) {
      problems.push(rel);
    } else if (allowed.has(rel)) {
      if (b && task.category !== "coding" && /\.jsonl?$/i.test(rel) && (await fileHasDuplicateJsonKey(after))) {
        problems.push(rel + " (duplicate JSON key)");
      }
    } else if (
      !a ||
      !b ||
      a.size !== b.size ||
      (a.mode & 0o111) !== (b.mode & 0o111) ||
      !(await readFile(before)).equals(await readFile(after))
    ) {
      problems.push(rel);
    }
  }
  await visit("", true, true);
  return problems;
}

/** Only the final reply can be delivered on stdin. It never becomes shell syntax or a workspace file. */
export async function runCheck(
  task: EvalTask,
  workspace: string,
  env: NodeJS.ProcessEnv,
  answer?: string,
): Promise<CheckResult> {
  const start = Date.now();
  const fail = (output: string): CheckResult => ({
    passed: false,
    exitCode: null,
    timedOut: false,
    durationMs: Date.now() - start,
    output,
  });
  let answerError: string | undefined;
  if (needsAnswer(task)) {
    if (!answer?.trim()) answerError = "missing final answer";
    else if (task.category !== "coding" && hasDuplicateJsonKey(answer))
      answerError = "duplicate JSON key in final answer";
    if (answerError && !task.requireAnswer) return fail(answerError);
  }
  if (task.delivery === "answer" || task.allowedChanges) {
    const unexpected = await unexpectedChanges(task, workspace);
    if (unexpected.length) return fail(`unexpected workspace changes: ${unexpected.join(", ")}`);
  }
  // A missing reply still permits independent observations about the artifact.
  // Send no ambiguous or incomplete answer to the checker and never award a pass.
  const check = await checkCommand(task, workspace, env, answerError ? undefined : answer);
  return answerError ? { ...check, passed: false, output: answerError + "\n" + check.output } : check;
}

async function checkCommand(
  task: EvalTask,
  workspace: string,
  env: NodeJS.ProcessEnv,
  answer?: string,
): Promise<CheckResult> {
  const hidden = path.join(task.dir, "hidden");
  if (await exists(hidden)) await cp(hidden, workspace, { recursive: true, force: true });
  const windows = process.platform === "win32";
  const result = await runControlledProcess({
    executable: windows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh",
    args: windows ? ["/d", "/s", "/c", task.check] : ["-c", task.check],
    cwd: workspace,
    env,
    ...(needsAnswer(task) ? { stdin: answer ?? "", requireFullStdin: true } : {}),
    timeoutMs: task.checkTimeoutSeconds * 1000,
    maxOutputBytes: 256 * 1024,
  });
  const timedOut = result.reason === "timeout";
  return {
    passed: result.reason === "completed" && result.exitCode === 0 && !result.stdinError,
    exitCode: result.exitCode,
    timedOut,
    durationMs: result.durationMs,
    output: [
      result.stdout,
      result.stderr,
      result.stdinError?.message,
      timedOut ? `check timed out after ${task.checkTimeoutSeconds}s` : "",
    ]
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
 * on the reference solution. No model is involved.
 */
export async function validateTask(task: EvalTask, env: NodeJS.ProcessEnv = process.env): Promise<TaskValidation> {
  const problems: string[] = [];
  const references = referenceFiles(task);
  for (const required of ["workspace", "hidden", ...references]) {
    if (!(await exists(path.join(task.dir, required)))) problems.push(`${required} is missing`);
  }
  if (problems.length > 0) return { id: task.id, ok: false, problems };
  const root = await mkdtemp(path.join(tmpdir(), "eagent-eval-validate-"));
  try {
    const untouched = path.join(root, "untouched");
    await prepareWorkspace(task, untouched, env);
    const solved = path.join(root, "solved");
    const answer = needsAnswer(task) ? await readFile(path.join(task.dir, "solution.txt"), "utf8") : undefined;
    // Copy the clean Git tree before either check adds hidden files or mutates the project.
    await cp(untouched, solved, { recursive: true });
    if (task.requireAnswer) {
      const answerOnly = path.join(root, "answer-only");
      await cp(untouched, answerOnly, { recursive: true });
      if ((await checkCommand(task, answerOnly, env, answer)).passed)
        problems.push("the check accepts the answer without the required files");
    }
    // Exercise the hidden checker itself with empty stdin, even for read-only tasks.
    const before = await checkCommand(task, untouched, env);
    if (before.passed) problems.push("the check passes on the untouched workspace, so it does not measure the task");

    if (task.delivery === "workspace") {
      try {
        await git(solved, ["apply", "--whitespace=nowarn", path.resolve(task.dir, "solution.patch")], env);
      } catch (error) {
        problems.push(`solution.patch does not apply: ${(error as Error).message}`);
        return { id: task.id, ok: false, problems };
      }
      if (task.requireAnswer) {
        const filesOnly = path.join(root, "files-only");
        await cp(solved, filesOnly, { recursive: true });
        if ((await checkCommand(task, filesOnly, env)).passed)
          problems.push("the check accepts the files without the required answer");
      }
    }
    const after = await runCheck(task, solved, env, answer);
    if (!after.passed) {
      problems.push(`the check fails with ${references.join(" and ")} applied:\n${tail(after.output, 30)}`);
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
