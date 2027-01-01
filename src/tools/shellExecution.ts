import { SHELL_OUTCOME, type Tool, type ToolContext, type ToolResult } from "./Tool.js";
import {
  annotateSandboxFailure,
  sandboxProbeNote,
  summarizeSandboxEvents,
  annotateStderrWithSandboxFailures,
  buildSandboxProfile,
  cleanupSandboxCommand,
  decideSandboxExecution,
  loadSandboxSettings,
  wrapWithSandbox,
  type ResolvedSandboxSettings,
  type SandboxedCommand,
} from "../sandbox/index.js";
import { currentDispatch } from "../core/sessionControl.js";
import { appendBashProgress, completeBashProgress, startBashProgress } from "../state/bashProgressStore.js";
import { readMergedEnv } from "../utils/settings.js";
import { childProcessEnvironment, runtimeShell } from "../config/environment.js";
import { analyzeBashCommand, type BashReadOnlyAnalysis } from "./bashReadOnlyAnalysis.js";
import { unsafeDirectoryCleanup, UNSAFE_DIRECTORY_CLEANUP } from "./shellCleanup.js";
import { readBeforeEditActive } from "./fileReads.js";
import { resolveSafePath } from "./pathUtils.js";
import { type ControlledProcessResult, runControlledProcess } from "../utils/controlledProcess.js";
import { type ShellToolLimits, shellToolLimits } from "./shellToolConfig.js";
import { newOutputFile, OutputSpool, readEndDirectory, type ShellSession, withCwdTrap } from "./shellSession.js";
import { extractToolPermissionTargets, resolveToolMetadata } from "./capabilities.js";

interface BashInput {
  command: string;
  timeout?: number;
  idleTimeout?: number;
  /**
   * Per-call escape: if true AND the user's policy allows model escapes
   * (`sandbox.allowUnsandboxedCommands`), this command runs OUTSIDE the
   * sandbox even when sandboxing is enabled. The model is encouraged to
   * leave this off — see the description below.
   */
  dangerouslyDisableSandbox?: boolean;
  /** Start the command and return at once; read it with BashOutput, stop it with KillBash. */
  run_in_background?: boolean;
}

/**
 * Build the SandboxProfile to feed to wrapWithSandbox(). We re-load
 * sandbox settings + permission rules on every call so that the user
 * approving a permission rule mid-session takes effect on the next
 * Bash command — no restart required.
 */
async function buildProfileForCwd(context: ToolContext, settings: ResolvedSandboxSettings) {
  // Load permission settings only when a sandbox profile is required.
  const { loadPermissionSettings } = await import("../permissions/permissions.js");
  const permissionSettings = await loadPermissionSettings(context.cwd);
  return buildSandboxProfile({
    cwd: context.cwd,
    settings,
    permissions: { allow: permissionSettings.allow, deny: permissionSettings.deny },
    tools: context.availableTools,
  });
}

/** The managed executor owns the subprocess; declarations alone never sandbox arbitrary JavaScript. */
export async function managedShellCall(
  this: Tool,
  rawInput: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> {
  const metadata = resolveToolMetadata(this);
  if (
    metadata.conservativeFallback ||
    metadata.capabilities.exec !== "shell" ||
    metadata.capabilities.commandSyntax !== "posix"
  ) {
    return { content: "Error: managed shell execution requires valid POSIX shell capabilities", isError: true };
  }
  const targets = extractToolPermissionTargets(metadata, rawInput);
  // Target extraction validates the command; retain its exact text for output
  // and execution, including intentional leading/trailing whitespace.
  const commandKey = metadata.capabilities.targets.commandKey ?? "command";
  const input = { ...rawInput, command: targets.command ? rawInput[commandKey] : undefined } as unknown as BashInput;
  if (!input.command) {
    return { content: "Error: command is required", isError: true };
  }
  if (unsafeDirectoryCleanup(input.command)) return { content: UNSAFE_DIRECTORY_CLEANUP, isError: true };
  const readOnlyAnalysis = analyzeBashCommand(input.command);

  const limits = shellToolLimits(this.name);
  const timeout = resolveTimeouts(input, limits);
  if (typeof timeout === "string") return { content: `Error: ${timeout}`, isError: true };

  const background = input.run_in_background === true;
  const session = context.shell;
  if (background && !limits.background) {
    return {
      content: "Error: background commands are turned off for this Agent (tools.config.Bash.background).",
      isError: true,
    };
  }
  if (background && !session) {
    return { content: "Error: background commands need a session to keep them in.", isError: true };
  }

  let sandboxSettings: ResolvedSandboxSettings;
  try {
    sandboxSettings = await loadSandboxSettings(context.cwd);
  } catch (error) {
    return {
      content:
        `Sandbox configuration error: ${error instanceof Error ? error.message : String(error)}\n` +
        "Command was not executed.",
      isError: true,
    };
  }

  const sandboxDecision = decideSandboxExecution(
    {
      command: input.command,
      dangerouslyDisableSandbox: input.dangerouslyDisableSandbox,
    },
    sandboxSettings,
  );

  if (context.preventSandboxFallback && sandboxSettings.enabled && sandboxDecision.mode !== "sandbox") {
    return { content: "Permission denied. An unattended command cannot bypass the configured sandbox.", isError: true };
  }
  if (sandboxDecision.mode === "blocked") {
    return {
      content:
        `Sandbox is required but unavailable: ${sandboxDecision.reason}\n` +
        "Command was not executed. Install the required sandbox dependencies or set sandbox.failClosed to false explicitly.",
      isError: true,
    };
  }
  if (background && sandboxDecision.mode === "sandbox") {
    return {
      content:
        "Error: commands that run in the sandbox cannot run in the background yet. " +
        "Run the command in the foreground with a timeout long enough for it, or leave long-running servers to the user.",
      isError: true,
    };
  }

  // Inject the merged `env` setting (trusted sources only) on top of the
  // process environment. Lets users/projects export vars (PATH additions,
  // tokens, etc.) into every command without a wrapper script. Untrusted
  // project/local env is dropped by readMergedEnv's trust gate. A bad read
  // must not block execution, so we degrade to the bare process env.
  let settingsEnv: Record<string, string> = {};
  try {
    settingsEnv = await readMergedEnv(context.cwd);
  } catch {
    settingsEnv = {};
  }

  // The directory the command starts in, and a file its shell writes the directory it ends in to.
  const keepCwd = session !== undefined && limits.persistCwd;
  const start = keepCwd ? session.startDirectory(context.cwd) : { cwd: context.cwd };
  const cwdFile = keepCwd && !background ? newOutputFile("cwd") : undefined;
  const script = cwdFile ? withCwdTrap(input.command, cwdFile) : input.command;

  const shell = runtimeShell("bash");
  const runtimeEnv = childProcessEnvironment();
  let executable = shell;
  let args = ["-lc", script];
  let spawnEnv: NodeJS.ProcessEnv = { ...runtimeEnv, ...settingsEnv };
  let sandboxCommand: SandboxedCommand | undefined;
  let sandboxLabel = "disabled";

  if (sandboxDecision.mode === "sandbox") {
    try {
      const profile = await buildProfileForCwd(context, sandboxSettings);
      const wrapped = await wrapWithSandbox({
        command: script,
        cwd: start.cwd,
        profile,
        shell,
        abortSignal: context.abortSignal,
        commandId: context.toolUseId,
      });
      const [wrappedExecutable, ...wrappedArgs] = wrapped.argv;
      if (!wrappedExecutable) throw new Error("sandbox runtime returned an empty command");
      executable = wrappedExecutable;
      args = wrappedArgs;
      spawnEnv = { ...wrapped.env, ...settingsEnv };
      sandboxCommand = wrapped;
      sandboxLabel = `enabled (${wrapped.backend})`;
    } catch (error) {
      if (cwdFile) readEndDirectory(cwdFile);
      // Aborted while waiting for the sandbox: the command was cancelled, not refused.
      if (context.abortSignal?.aborted) return { content: "Command aborted", isError: true };
      const reason = error instanceof Error ? error.message : String(error);
      if (sandboxSettings.failClosed || context.preventSandboxFallback) {
        return {
          content: `Sandbox preparation failed: ${reason}\nCommand was not executed.`,
          isError: true,
        };
      }
      sandboxLabel = `unavailable (${reason})`;
    }
  } else if (sandboxDecision.mode === "fallback") {
    sandboxLabel = `unavailable (${sandboxDecision.reason})`;
  } else if (sandboxDecision.mode === "bypass") {
    sandboxLabel = `disabled (${sandboxDecision.reason})`;
  }

  const dispatch = currentDispatch();
  const deadline = dispatch?.deadline;
  if (dispatch?.cancelled || context.abortSignal?.aborted) {
    if (sandboxCommand) cleanupSandboxCommand(sandboxCommand);
    if (cwdFile) readEndDirectory(cwdFile);
    return { content: "Command aborted", isError: true };
  }

  if (background && session) {
    try {
      const started = session.background.start({
        command: input.command,
        executable,
        args,
        cwd: start.cwd,
        env: spawnEnv,
      });
      if (deadline) {
        const release = deadline.onExpiry(() => {
          void session.background.kill(started.id).catch(() => {});
        });
        void started.exited.then(release);
      }
      return {
        content: [
          `Command: ${input.command}`,
          `Sandbox: ${sandboxLabel}`,
          start.cwd !== context.cwd ? `Working directory: ${start.cwd}` : "",
          start.note ?? "",
          `Started in the background as ${started.id}. Its output goes to ${started.outputFile}.`,
          `Read new output with BashOutput (shell_id "${started.id}") or look at the file with tail or grep; stop it with KillBash. ` +
            "It is stopped when the session ends.",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    } catch (error) {
      return {
        content: `Failed to start command: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  }

  // Publish output only after command preparation succeeds. This prevents a
  // failed fail-closed setup from leaving a stale running indicator.
  const budget = foregroundTimeouts(timeout, limits);
  if ("content" in budget) {
    if (sandboxCommand) cleanupSandboxCommand(sandboxCommand);
    if (cwdFile) readEndDirectory(cwdFile);
    return budget;
  }
  const { timeoutMs, idleTimeoutMs, deadlineLimited } = budget;
  const progressId = context.toolUseId;
  if (progressId) startBashProgress(progressId, timeoutMs);
  const spool = new OutputSpool(limits.maxOutputBytes);

  try {
    const run = await runControlledProcess({
      executable,
      args,
      cwd: start.cwd,
      env: spawnEnv,
      signal: context.abortSignal,
      timeoutMs,
      idleTimeoutMs,
      maxOutputBytes: limits.maxOutputBytes,
      capture: "head-tail",
      onStdout: (chunk) => {
        spool.append(chunk);
        if (progressId) appendBashProgress(progressId, chunk);
      },
      onStderr: (chunk) => {
        spool.append(chunk);
        if (progressId) appendBashProgress(progressId, chunk);
      },
    });
    const endDirectory = cwdFile ? readEndDirectory(cwdFile) : undefined;
    if (run.reason === "aborted") {
      spool.discard();
      return { content: "Command aborted", isError: true };
    }
    if (run.spawnError) {
      spool.discard();
      return { content: `Failed to start command: ${run.spawnError.message}`, isError: true };
    }
    // A stopped command's shell may not get to write where it ended; keep the old directory then.
    const cwdNote = run.reason === "completed" && session ? session.remember(endDirectory, context.cwd) : undefined;

    // Tag sandbox denials for the model while retaining bounded stderr.
    const { stderr, audit } = sandboxCommand
      ? shellDiagnostics(run, annotateSandboxFailure(sandboxCommand.commandId, "", run.exitCode), session)
      : { stderr: run.stderr };
    return formatShellRun({
      readOnly: readOnlyAnalysis.isReadOnly,
      header: [
        `Command: ${input.command}`,
        `Read-only: ${readOnlyAnalysis.isReadOnly}`,
        `Sandbox: ${sandboxLabel}`,
        start.cwd !== context.cwd ? `Working directory: ${start.cwd}` : "",
      ],
      notes: [
        start.note,
        timeout.note,
        cwdNote,
        audit,
        run.reason === "completed" &&
        run.exitCode === 0 &&
        !run.signal &&
        run.stdout &&
        !stderr &&
        !run.stdoutTruncated &&
        !run.stderrTruncated
          ? readReminder(context, start.cwd, input.command, readOnlyAnalysis)
          : undefined,
      ],
      deadlineLimited,
      run: { ...run, stderr },
      timeoutMs,
      idleTimeoutMs,
      outputFile: keepOutputFile(spool, run, session),
    });
  } catch (error) {
    spool.discard();
    return {
      content: `Failed to run command: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  } finally {
    if (progressId) completeBashProgress(progressId);
    if (sandboxCommand) cleanupSandboxCommand(sandboxCommand);
  }
}

/**
 * A shell view does not satisfy the file tools' Read guard. Use parsed input
 * only to decide when to offer guidance, never as evidence of a read.
 */
function readReminder(
  context: ToolContext,
  cwd: string,
  command: string,
  analysis: BashReadOnlyAnalysis,
): string | undefined {
  const { availableTools, fileReads, shell } = context;
  if (!fileReads || !shell || !availableTools) return;
  // A parsed command may have been skipped, or run in a different directory.
  // Only handle simple chains whose exit status and starting cwd are useful.
  const { commands, reason } = analysis;
  if (
    reason === "unsupported_syntax" ||
    reason === "invalid_syntax" ||
    command.includes("||") ||
    (command.includes("&&") && /[;\n]/.test(command)) ||
    commands.some(({ name }) => /^(cd|pushd|popd|exec|exit|if|while|until|for|case|return)$/.test(name))
  )
    return;
  const viewed = commands.some(
    ({ name, args }) =>
      (name === "cat" || name === "head" || name === "tail") &&
      args.some(
        (arg, index) =>
          arg &&
          !arg.startsWith("-") &&
          (name === "cat" || !/^(?:-n|-c|--lines|--bytes)$/.test(args[index - 1] ?? "")) &&
          fileReads.readAt(resolveSafePath(arg, cwd)) === undefined,
      ),
  );
  if (!viewed || !readBeforeEditActive() || context.getPermissionMode?.() === "plan") return;
  if (
    !availableTools.some((tool) => tool.name === "Read") ||
    !availableTools.some((tool) => ["Write", "Edit", "MultiEdit"].includes(tool.name))
  )
    return;
  if (shell.takeReadReminder(context.messageId))
    return "Shell output does not count as Read. Before changing existing files, call Read on just those targets in parallel using project-relative paths.";
}

/**
 * The timeout and idle timeout of a call: what it sets, or the Agent's
 * default, at most the Agent's longest. Returns an error message for values
 * that are not positive integers.
 */
export function resolveTimeouts(
  input: { timeout?: unknown; idleTimeout?: unknown },
  limits: ShellToolLimits,
): { timeoutMs: number; idleTimeoutMs: number; note?: string } | string {
  const requested = typeof input.timeout === "number" ? input.timeout : limits.timeoutMs;
  const idle = typeof input.idleTimeout === "number" ? input.idleTimeout : undefined;
  if (
    !Number.isSafeInteger(requested) ||
    requested <= 0 ||
    (idle !== undefined && (!Number.isSafeInteger(idle) || idle <= 0))
  ) {
    return "timeout and idleTimeout must be positive integer milliseconds";
  }
  const timeoutMs = Math.min(requested, limits.maxTimeoutMs);
  return {
    timeoutMs,
    idleTimeoutMs: Math.min(idle ?? timeoutMs, timeoutMs),
    ...(timeoutMs < requested
      ? { note: `The timeout was lowered from ${requested} ms to ${timeoutMs} ms, the longest this Agent allows.` }
      : {}),
  };
}

/** Evaluate after environment and sandbox preparation, immediately before starting a foreground process. */
export function foregroundTimeouts(
  command: { timeoutMs: number; idleTimeoutMs: number },
  limits: ShellToolLimits,
): { timeoutMs: number; idleTimeoutMs: number; deadlineLimited: boolean } | ToolResult {
  const dispatch = currentDispatch();
  if (dispatch?.cancelled) return { content: "Command aborted", isError: true };
  const available = dispatch?.deadline?.remainingForWorkMs(limits.finishReserveMs) ?? Infinity;
  if (available === 0) {
    return {
      content:
        "Command not started. The remaining time before the turn deadline is reserved for reporting. Identify any unfinished work.",
      isError: true,
    };
  }
  const timeoutMs = Math.min(command.timeoutMs, available);
  return {
    timeoutMs,
    idleTimeoutMs: Math.min(command.idleTimeoutMs, timeoutMs),
    deadlineLimited: timeoutMs < command.timeoutMs,
  };
}

/** The whole-output file of a cut run, kept until the session closes; no file when nothing was cut. */
export function keepOutputFile(
  spool: OutputSpool,
  run: { stdoutTruncated: boolean; stderrTruncated: boolean },
  session: ShellSession | undefined,
): string | undefined {
  if (!run.stdoutTruncated && !run.stderrTruncated) {
    spool.discard();
    return undefined;
  }
  const file = spool.finish();
  if (file) session?.keepOutputFile(file);
  return file;
}

/** Keep real stderr separate from runtime events, even for successful commands. */
export function shellDiagnostics(
  run: Pick<
    ControlledProcessResult,
    "stderr" | "exitCode" | "reason" | "signal" | "stderrTruncated" | "stdoutTruncated"
  >,
  events: string,
  session?: ShellSession,
): { stderr: string; audit?: string } {
  const { stderr, exitCode } = run;
  if (!events) return { stderr: annotateStderrWithSandboxFailures(stderr, exitCode) };
  const audit = new OutputSpool(0);
  audit.append(events);
  const file = audit.finish();
  if (!file) return { stderr: stderr + events };
  session?.keepOutputFile(file);
  const log = "Full sandbox log: " + file;
  if (
    run.reason === "completed" &&
    exitCode === 0 &&
    !run.signal &&
    !stderr &&
    !run.stdoutTruncated &&
    !run.stderrTruncated
  ) {
    const probes = sandboxProbeNote(events);
    if (probes) return { stderr, audit: probes + "\n" + log };
  }
  return {
    stderr: [
      stderr,
      summarizeSandboxEvents(events),
      log,
      "<sandbox_violations>See sandbox summary above.</sandbox_violations>",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

/** A shell tool's result: header lines, the exit or how the command was stopped, notes, and the output. */
export function formatShellRun(params: {
  readOnly?: boolean;
  header: string[];
  deadlineLimited?: boolean;
  notes: (string | undefined)[];
  run: ControlledProcessResult;
  timeoutMs: number;
  idleTimeoutMs: number;
  outputFile: string | undefined;
  /** How to look into the whole-output file with this shell. */
  fileHint?: string;
}): ToolResult {
  const { run } = params;
  const stopped =
    run.reason === "timeout"
      ? `Timed out after ${params.timeoutMs} ms; the command was stopped. Output up to then is below.`
      : run.reason === "idle_timeout"
        ? `No output for ${params.idleTimeoutMs} ms; the command was stopped. Output up to then is below.`
        : undefined;
  const output = [
    ...params.header,
    stopped ?? `Exit code: ${run.exitCode ?? -1}`,
    !stopped && run.signal ? `Signal: ${run.signal}` : "",
    stopped
      ? "Execution interrupted. Check partial changes before retrying."
      : run.exitCode !== 0
        ? "Execution failed. Check earlier steps and any partial changes."
        : run.stderr
          ? "Review stderr for earlier steps that may have failed despite exit 0."
          : "",
    (run.stdoutTruncated || run.stderrTruncated) && !params.outputFile
      ? "Output truncated. Check any missing evidence before relying on this result."
      : "",
    run.reason === "timeout" && params.deadlineLimited
      ? "The turn deadline limited this command. Report unfinished checks and avoid repeating work with uncertain effects."
      : "",
    ...params.notes,
    run.stdout ? `\nSTDOUT:\n${run.stdout}` : "",
    run.stderr ? `\nSTDERR:\n${run.stderr}` : "",
    params.outputFile
      ? `\nThe output was too long and part of it is left out above. The whole output is in ${params.outputFile}; ` +
        (params.fileHint ?? "search it with grep, or print a range with sed -n or tail.")
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    content: output,
    isError: stopped !== undefined || (run.exitCode ?? 1) !== 0,
    [SHELL_OUTCOME]: {
      readOnly: params.readOnly === true,
      exitCode: run.exitCode,
      stopped: stopped !== undefined,
      stderr: Boolean(run.stderr),
      truncated: run.stdoutTruncated || run.stderrTruncated,
    },
  };
}

export function usesManagedShell(tool: Tool): boolean {
  return tool.call === managedShellCall;
}
