import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { readMergedEnv } from "../utils/settings.js";
import { decideSandboxExecution, loadSandboxSettings } from "../sandbox/index.js";
import { runControlledProcess } from "../utils/controlledProcess.js";
import { foregroundTimeouts, formatShellRun, keepOutputFile, resolveTimeouts } from "./shellExecution.js";
import { OutputSpool } from "./shellSession.js";
import { shellTimeoutProperties, shellToolLimits } from "./shellToolConfig.js";
import { childProcessEnvironment, configurationEnvironment } from "../config/environment.js";
import { configString } from "../config/values.js";
import { powerShellCommandScript } from "../utils/powerShellScript.js";

/**
 * PowerShell registers only on Windows. Windows process isolation is not yet
 * available through Easy Agent, so an enabled fail-closed sandbox policy
 * blocks execution instead of claiming that the command is protected.
 */
interface PowerShellInput {
  command: string;
  timeout?: number;
  idleTimeout?: number;
}

function resolveExecutable(): string {
  // pwsh (PowerShell 7+) if explicitly requested; default to Windows PowerShell.
  return configString(configurationEnvironment().EASY_AGENT_POWERSHELL) ?? "powershell.exe";
}

export const powerShellTool: Tool = {
  name: "PowerShell",
  searchHint: "execute Windows PowerShell commands",
  capabilities: {
    reads: "any",
    writes: "any",
    exec: "shell",
    network: true,
    planModeAllowed: false,
    targets: { commandKey: "command" },
  },
  render: { kind: "terminal", summaryKey: "command" },
  description:
    "Execute a PowerShell command on Windows and return stdout/stderr. Use this instead of Bash on Windows. " +
    "Each call starts in the project root. Long output keeps its beginning and end, and the whole output is written to a file named in the result.",
  // A getter, so the stated default timeout follows the Agent's tools.config.
  get inputSchema() {
    return {
      type: "object" as const,
      properties: {
        command: { type: "string", description: "PowerShell command to execute" },
        ...shellTimeoutProperties("PowerShell"),
      },
      required: ["command"],
    };
  },
  async call(rawInput: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as PowerShellInput;
    if (!input.command) {
      return { content: "Error: command is required", isError: true };
    }
    const limits = shellToolLimits("PowerShell");
    const timeout = resolveTimeouts(input, limits);
    if (typeof timeout === "string") return { content: `Error: ${timeout}`, isError: true };

    let sandboxLabel = "disabled";
    try {
      const sandboxSettings = await loadSandboxSettings(context.cwd);
      const sandboxDecision = decideSandboxExecution({ command: input.command }, sandboxSettings);
      if (sandboxDecision.mode === "blocked") {
        return {
          content:
            `Sandbox is required but unavailable: ${sandboxDecision.reason}\n` +
            "PowerShell was not executed. Set sandbox.failClosed to false explicitly to use normal permission checks on Windows.",
          isError: true,
        };
      }
      if (sandboxDecision.mode === "fallback") {
        sandboxLabel = `unavailable (${sandboxDecision.reason})`;
      }
    } catch (error) {
      return {
        content:
          `Sandbox configuration error: ${error instanceof Error ? error.message : String(error)}\n` +
          "PowerShell was not executed.",
        isError: true,
      };
    }

    let settingsEnv: Record<string, string> = {};
    try {
      settingsEnv = await readMergedEnv(context.cwd);
    } catch {
      settingsEnv = {};
    }

    if (context.abortSignal?.aborted) return { content: "Command aborted", isError: true };
    const budget = foregroundTimeouts(timeout, limits);
    if ("content" in budget) return budget;
    const { timeoutMs, idleTimeoutMs, deadlineLimited } = budget;
    const exe = resolveExecutable();
    const spool = new OutputSpool(limits.maxOutputBytes);
    try {
      const run = await runControlledProcess({
        executable: exe,
        args: ["-NoProfile", "-NonInteractive", "-Command", powerShellCommandScript(input.command)],
        cwd: context.cwd,
        env: { ...childProcessEnvironment(), ...settingsEnv },
        signal: context.abortSignal,
        timeoutMs,
        idleTimeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
        capture: "head-tail",
        onStdout: (chunk) => spool.append(chunk),
        onStderr: (chunk) => spool.append(chunk),
      });
      if (run.reason === "aborted" || run.spawnError) {
        spool.discard();
        return run.spawnError
          ? { content: `Failed to start PowerShell: ${run.spawnError.message}`, isError: true }
          : { content: "Command aborted", isError: true };
      }
      return formatShellRun({
        header: [`Command: ${input.command}`, `Sandbox: ${sandboxLabel}`],
        notes: [timeout.note],
        deadlineLimited,
        run,
        timeoutMs,
        idleTimeoutMs,
        outputFile: keepOutputFile(spool, run, context.shell),
        fileHint: "search it with Select-String, or print a range with Get-Content and Select-Object -Skip/-First.",
      });
    } catch (error) {
      spool.discard();
      return {
        content: `Failed to run PowerShell: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  },
  isReadOnly(): boolean {
    return false;
  },
  isEnabled(): boolean {
    return process.platform === "win32";
  },
};
