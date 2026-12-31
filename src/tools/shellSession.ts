/**
 * Shell state a session keeps between Bash calls: the working directory the
 * last command ended in, the commands running in the background, and the
 * files that hold full command output.
 *
 * - Working directory: each command runs in a new shell. A trap records the
 *   directory the shell ends in, and the next command starts there. A
 *   directory outside the tools' allowed roots, or one that no longer
 *   exists, sends the next command back to the project root with a note.
 * - Full output: output past the limit kept for the model is written whole
 *   to a private file under the system temp directory, named in the result.
 * - Background commands: started with their output going straight to such a
 *   file; read with BashOutput, stopped with KillBash, and stopped when the
 *   session closes or the process exits.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { signalProcessTree } from "../utils/controlledProcess.js";
import { ensurePrivateDirectorySync, PRIVATE_FILE_MODE } from "../utils/privateData.js";
import { getToolAllowedRoots } from "./pathUtils.js";

/** Directory for this process's shell output files; removed when the process exits. */
const OUTPUT_ROOT = path.join(os.tmpdir(), `easy-agent-shell-${process.pid}-${randomUUID().slice(0, 8)}`);

function outputDirectory(): string {
  installExitHook();
  ensurePrivateDirectorySync(OUTPUT_ROOT);
  return OUTPUT_ROOT;
}

/** A new private file for one command's output. */
export function newOutputFile(prefix: string): string {
  const file = path.join(outputDirectory(), `${prefix}-${randomUUID().slice(0, 8)}.log`);
  fs.writeFileSync(file, "", { mode: PRIVATE_FILE_MODE, flag: "wx" });
  return file;
}

/**
 * Collects a command's combined output in memory and moves it to a file once
 * it passes `thresholdBytes`, so a long output is kept whole without holding
 * it in memory and a short one leaves no file.
 */
export class OutputSpool {
  #chunks: string[] = [];
  #bytes = 0;
  #fd: number | undefined;
  #file: string | undefined;
  #failed = false;

  constructor(private readonly thresholdBytes: number) {}

  append(chunk: string): void {
    if (this.#failed) return;
    try {
      if (this.#fd !== undefined) {
        fs.writeSync(this.#fd, chunk);
        return;
      }
      this.#chunks.push(chunk);
      this.#bytes += Buffer.byteLength(chunk);
      if (this.#bytes <= this.thresholdBytes) return;
      this.#file = newOutputFile("output");
      this.#fd = fs.openSync(this.#file, "a");
      fs.writeSync(this.#fd, this.#chunks.join(""));
      this.#chunks = [];
    } catch {
      // The model still gets the kept output; only the whole copy is lost.
      this.#failed = true;
    }
  }

  /** Close the file and return its path, when output passed the threshold. */
  finish(): string | undefined {
    if (this.#fd !== undefined) {
      try {
        fs.closeSync(this.#fd);
      } catch {
        /* Already closed. */
      }
      this.#fd = undefined;
    }
    this.#chunks = [];
    return this.#failed ? undefined : this.#file;
  }

  /** Remove the file, for output that was not cut after all. */
  discard(): void {
    const file = this.finish();
    if (file) fs.rmSync(file, { force: true });
  }
}

// ─── Working directory ────────────────────────────────────────────────

function isContained(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The path with symlinks resolved, or as given when it does not exist. */
function realPath(value: string): string {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

/**
 * Whether `directory` is inside one of the allowed roots of `projectRoot`.
 * The shell reports a physical path, and the project root may sit behind a
 * symlink (macOS /tmp, for example), so both sides are compared resolved.
 */
function insideAllowedRoots(directory: string, projectRoot: string): boolean {
  const resolved = realPath(directory);
  return getToolAllowedRoots(projectRoot).some(
    (root) => isContained(root, directory) || isContained(realPath(root), resolved),
  );
}

/** Whether two paths name the same directory. */
export function sameDirectory(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b) || realPath(a) === realPath(b);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * `command` preceded by a trap that writes the directory the shell exits in
 * to `cwdFile`, keeping the command's exit status. Git Bash on Windows
 * prints a Windows path with `pwd -W`; other shells reject the flag and use
 * `pwd -P`.
 */
export function withCwdTrap(command: string, cwdFile: string): string {
  const write = `{ pwd -W 2>/dev/null || pwd -P; } >| ${shellQuote(cwdFile)} 2>/dev/null`;
  return `trap '__easy_agent_status=$?; ${write.replaceAll("'", `'\\''`)}; exit $__easy_agent_status' EXIT\n${command}`;
}

/** Where a command's shell should start, and why it is not the remembered directory when it is not. */
export interface StartDirectory {
  cwd: string;
  note?: string;
}

/** Read and remove the directory a trapped command ended in. */
export function readEndDirectory(cwdFile: string): string | undefined {
  try {
    const value = fs.readFileSync(cwdFile, "utf8").trim();
    return value ? path.resolve(value) : undefined;
  } catch {
    return undefined;
  } finally {
    fs.rmSync(cwdFile, { force: true });
  }
}

// ─── Background commands ──────────────────────────────────────────────

export type BackgroundStatus = "running" | "completed" | "failed" | "killed";

export interface BackgroundCommand {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly outputFile: string;
  readonly startedAt: number;
  status: BackgroundStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Bytes of the output file already returned by BashOutput. */
  readOffset: number;
  /** Set once the process has exited. */
  readonly exited: Promise<void>;
}

interface RunningProcess {
  entry: BackgroundCommand;
  child: ChildProcess;
  killRequested: boolean;
}

const allRunning = new Set<RunningProcess>();
let exitHookInstalled = false;

/** Stop every background command and remove the output files when the process exits. */
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const running of allRunning) {
      if (running.child.pid === undefined) continue;
      try {
        if (process.platform === "win32") running.child.kill();
        else process.kill(-running.child.pid, "SIGKILL");
      } catch {
        /* Already gone. */
      }
    }
    try {
      fs.rmSync(OUTPUT_ROOT, { recursive: true, force: true });
    } catch {
      /* Best effort. */
    }
  });
}

export interface BackgroundStart {
  command: string;
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Whether the command exits within `ms`. The timer keeps the process alive
 * while it waits: the child itself is unreferenced.
 */
async function exitedWithin(entry: BackgroundCommand, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      entry.exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The background commands of one session and its sub-agents. */
export class BackgroundCommands {
  readonly #running = new Map<string, RunningProcess>();
  readonly #entries = new Map<string, BackgroundCommand>();
  #next = 1;

  start(request: BackgroundStart): BackgroundCommand {
    installExitHook();
    const id = `bash_${this.#next++}`;
    const outputFile = newOutputFile(id);
    const fd = fs.openSync(outputFile, "a");
    let child: ChildProcess;
    try {
      child = spawn(request.executable, request.args, {
        cwd: request.cwd,
        env: request.env,
        stdio: ["ignore", fd, fd],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } finally {
      fs.closeSync(fd);
    }
    let settle!: () => void;
    const exited = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const entry: BackgroundCommand = {
      id,
      command: request.command,
      cwd: request.cwd,
      outputFile,
      startedAt: Date.now(),
      status: "running",
      exitCode: null,
      signal: null,
      readOffset: 0,
      exited,
    };
    const running: RunningProcess = { entry, child, killRequested: false };
    this.#entries.set(id, entry);
    this.#running.set(id, running);
    allRunning.add(running);
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (!this.#running.has(id)) return;
      entry.exitCode = exitCode;
      entry.signal = signal;
      entry.status = running.killRequested ? "killed" : exitCode === 0 ? "completed" : "failed";
      this.#running.delete(id);
      allRunning.delete(running);
      settle();
    };
    child.once("error", (error) => {
      try {
        fs.appendFileSync(outputFile, `Failed to start command: ${error.message}\n`);
      } catch {
        /* Best effort. */
      }
      finish(null, null);
    });
    child.once("exit", (code, signal) => finish(code, signal));
    // A background command must not keep the process alive on its own.
    child.unref();
    return entry;
  }

  get(id: string): BackgroundCommand | undefined {
    return this.#entries.get(id);
  }

  list(): BackgroundCommand[] {
    return [...this.#entries.values()];
  }

  /** Stop one command and its children; resolves once it has exited. */
  async kill(id: string): Promise<BackgroundCommand | undefined> {
    const entry = this.#entries.get(id);
    const running = this.#running.get(id);
    if (!entry || !running) return entry;
    running.killRequested = true;
    await signalProcessTree(running.child, "SIGTERM");
    if (!(await exitedWithin(entry, 2_000))) {
      await signalProcessTree(running.child, "SIGKILL");
      await exitedWithin(entry, 2_000);
    }
    return entry;
  }

  /** Stop every running command, and remove the output files of all of them. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.#running.keys()].map((id) => this.kill(id)));
    for (const entry of this.#entries.values()) fs.rmSync(entry.outputFile, { force: true });
    this.#entries.clear();
  }

  get runningCount(): number {
    return this.#running.size;
  }
}

/**
 * What a session keeps between Bash calls. Sub-agents share the session's
 * background commands and keep their own working directory.
 */
export class ShellSession {
  /** The directory the last command ended in, when it is not the project root. */
  cwd: string | undefined;
  /** Output files of cut foreground output, removed when the session closes. */
  readonly #outputFiles = new Set<string>();

  #lastReadReminder?: string;

  /** Keep the read guard reminder local to this shell and show it once per user turn. */
  takeReadReminder(messageId = ""): boolean {
    if (this.#lastReadReminder === messageId) return false;
    this.#lastReadReminder = messageId;
    return true;
  }

  constructor(readonly background: BackgroundCommands = new BackgroundCommands()) {}

  /** A session for a sub-agent: the same background commands, its own directory. */
  child(): ShellSession {
    return new ShellSession(this.background);
  }

  /**
   * The directory the next command starts in: the remembered one while it
   * exists and is inside the allowed roots of `projectRoot`, otherwise the
   * project root with a note saying why.
   */
  startDirectory(projectRoot: string): StartDirectory {
    const remembered = this.cwd;
    if (!remembered) return { cwd: projectRoot };
    if (!insideAllowedRoots(remembered, projectRoot)) {
      this.cwd = undefined;
      return {
        cwd: projectRoot,
        note: `The last command ended in ${remembered}, outside the allowed directories, so this command ran in ${projectRoot}.`,
      };
    }
    try {
      if (!fs.statSync(remembered).isDirectory()) throw new Error("not a directory");
    } catch {
      this.cwd = undefined;
      return {
        cwd: projectRoot,
        note: `The directory the last command ended in, ${remembered}, no longer exists, so this command ran in ${projectRoot}.`,
      };
    }
    return { cwd: remembered };
  }

  /**
   * Remember where a command ended. A directory outside the allowed roots is
   * not kept; the returned note says so.
   */
  remember(endDirectory: string | undefined, projectRoot: string): string | undefined {
    if (!endDirectory) return undefined;
    if (!insideAllowedRoots(endDirectory, projectRoot)) {
      this.cwd = undefined;
      return `The command ended in ${endDirectory}, outside the allowed directories; the next command starts in ${projectRoot}.`;
    }
    this.cwd = sameDirectory(endDirectory, projectRoot) ? undefined : endDirectory;
    return undefined;
  }

  /** Start the next command in the project root, for a cleared or switched conversation. Background commands keep running. */
  forgetDirectory(): void {
    this.cwd = undefined;
    this.#lastReadReminder = undefined;
  }

  keepOutputFile(file: string): void {
    this.#outputFiles.add(file);
  }

  /** Stop the background commands and remove the output files. */
  async close(): Promise<void> {
    await this.background.stopAll();
    for (const file of this.#outputFiles) fs.rmSync(file, { force: true });
    this.#outputFiles.clear();
  }
}
