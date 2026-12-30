/**
 * Optional diagnostic. Capture bounded, stable fixture states during execution.
 * Run the hidden checks only after the Agent exits, each in a fresh directory.
 */
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, opendir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { type EvalTask, runCheck } from "./tasks.js";

const limit = 12;
const intervalMs = 250;
const byteLimit = 2 * 1024 * 1024;
const entryLimit = 256;
const checkBudgetMs = 10_000;

interface Entry {
  name: string;
  directory: boolean;
  mode: number;
  size: number;
  identity: string;
}
type Snapshot = { ms: number; files: (Entry & { bytes?: Buffer })[] };
interface Sample {
  ms: number;
  passed: boolean | null;
  timedOut?: boolean;
  reason?: string;
}

async function inventory(root: string) {
  const files: Entry[] = [];
  let total = 0;
  async function visit(relative: string): Promise<void> {
    for await (const item of await opendir(path.join(root, relative))) {
      if (!relative && item.name === ".git") continue;
      const name = path.join(relative, item.name);
      const stat = await lstat(path.join(root, name));
      if (!stat.isDirectory() && !stat.isFile()) throw new Error("unsupported file type");
      const size = stat.isFile() ? stat.size : 0;
      total += size;
      if (files.length >= entryLimit || total > byteLimit) throw new Error("snapshot limit exceeded");
      files.push({
        name,
        directory: stat.isDirectory(),
        size,
        mode: stat.mode & 0o777,
        identity: [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join("/"),
      });
      if (stat.isDirectory()) await visit(name);
    }
  }
  await visit("");
  return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function readBounded(file: string, size: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const chunk = await handle.read(bytes, offset, size - offset, null);
      if (!chunk.bytesRead) throw new Error("partial read");
      offset += chunk.bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function checkSnapshot(
  task: EvalTask,
  { ms, files }: Snapshot,
  envFor: (home: string) => NodeJS.ProcessEnv,
  seconds: number,
): Promise<Sample> {
  if (seconds <= 0) return { ms, passed: null, reason: "check budget exhausted" };
  const dir = await mkdtemp(path.join(tmpdir(), "eagent-milestone-"));
  try {
    const workspace = path.join(dir, "workspace");
    const home = path.join(dir, "home");
    await mkdir(home);
    await mkdir(workspace);
    for (const file of files) {
      const dest = path.join(workspace, file.name);
      if (file.directory) await mkdir(dest, { recursive: true });
      else await writeFile(dest, file.bytes!, { mode: file.mode });
    }
    const result = await runCheck(
      { ...task, checkTimeoutSeconds: Math.min(2, task.checkTimeoutSeconds, seconds) },
      workspace,
      envFor(home),
    );
    return { ms, passed: result.timedOut ? null : result.passed, timedOut: result.timedOut };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Sampling cannot be used as proof that an earlier state never passed. */
export function observeMilestones(task: EvalTask, workspace: string, started: number) {
  const snapshots: Snapshot[] = [];
  let skipped =
    task.delivery === "workspace" && !task.requireAnswer && task.allowedChanges?.length
      ? undefined
      : "requires constrained workspace delivery without a final reply";
  let dropped = 0;
  let last = "";
  let active: Promise<void> | undefined;
  async function capture() {
    const entries = await inventory(workspace);
    const signature = JSON.stringify(entries);
    if (last === signature) return;
    const files: Snapshot["files"] = [];
    for (const entry of entries) {
      const bytes = entry.directory ? undefined : await readBounded(path.join(workspace, entry.name), entry.size);
      files.push({ ...entry, bytes });
    }
    // A writer may have been mid-update. Never grade a torn copy.
    if (JSON.stringify(await inventory(workspace)) !== signature) {
      dropped++;
      return;
    }
    last = signature;
    snapshots.push({ ms: Math.round(performance.now() - started), files });
  }
  function sample() {
    if (skipped || active || snapshots.length >= limit) return;
    active = capture()
      .catch((e: Error) => {
        dropped++;
        if (e.message === "snapshot limit exceeded" || e.message === "unsupported file type") skipped = e.message;
      })
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(sample, intervalMs);
  timer.unref();
  return {
    sample,
    async stop() {
      clearInterval(timer);
      await active;
      sample();
      await active;
    },
    async report(envFor: (home: string) => NodeJS.ProcessEnv) {
      const deadline = performance.now() + checkBudgetMs;
      const samples: Sample[] = [];
      for (const snapshot of snapshots) {
        const seconds = Math.floor((deadline - performance.now()) / 1000);
        try {
          samples.push(await checkSnapshot(task, snapshot, envFor, seconds));
        } catch {
          samples.push({ ms: snapshot.ms, passed: null, reason: "snapshot check failed" });
        }
      }
      return { firstPassedMs: samples.find((s) => s.passed)?.ms ?? null, samples, limit, intervalMs, dropped, skipped };
    },
  };
}
