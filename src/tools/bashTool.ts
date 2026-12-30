import type { Tool } from "./Tool.js";
import { managedShellCall } from "./shellExecution.js";
import { type ShellToolLimits, shellTimeoutProperties, shellToolLimits } from "./shellToolConfig.js";

export {
  analyzeBashCommand,
  isReadOnlyCommand,
  type BashReadOnlyAnalysis,
  type BashReadOnlyAnalysisOptions,
  type BashReadOnlyReason,
  type ParsedBashCommand,
} from "./bashReadOnlyAnalysis.js";

const shellGuidance =
  "Exit 0 can mask earlier failures. Check the requested outcome. " +
  "Only if the user allows temporary files, use mktemp -d under $TMPDIR for a private directory. Otherwise work in memory.";

/** What the model is told about Bash, with the limits of the Agent it runs in. */
export function bashDescription(limits: ShellToolLimits): string {
  return [
    "Run builds, tests, git and shell commands. Prefer file tools for source files. Returns exit code, stdout and stderr.",
    shellGuidance,
    limits.persistCwd
      ? "Fresh shell. Only `cd` carries over to the next call. Results note non-root directories. File tools always resolve from the project root."
      : "Each call starts a new shell in the project root. Use absolute paths or chain cd with your command.",
    `A command is stopped after ${limits.timeoutMs} ms unless you set \`timeout\` (at most ${limits.maxTimeoutMs} ms). Allow time for long jobs.`,
    `Each stream keeps ~${limits.maxOutputBytes} bytes from both ends. For cuts, grep or tail the full output file named in the result.`,
    "No terminal or input. Use noninteractive flags and avoid pagers and editors.",
    limits.background
      ? "For servers or watchers set `run_in_background`. Use the returned id with BashOutput or KillBash."
      : "Do not start servers or watchers that never exit.",
  ].join("\n");
}

export const bashTool: Tool = {
  name: "Bash",
  searchHint: "execute shell commands",
  capabilities: {
    reads: "any",
    writes: "any",
    exec: "shell",
    commandSyntax: "posix",
    network: true,
    planModeAllowed: "read_only_command",
    targets: { commandKey: "command" },
  },
  render: { kind: "terminal", summaryKey: "command" },
  get description() {
    return bashDescription(shellToolLimits("Bash"));
  },
  get compactHelp() {
    const { persistCwd, background, maxOutputBytes } = shellToolLimits("Bash");
    const cwd = persistCwd
      ? "Only cd persists. Output notes non-root working directories. File tools resolve from project root."
      : "Starts at project root each call. Chain cd with the command.";
    const jobs = background
      ? "For servers or watchers use run_in_background. Use the returned ID with BashOutput or KillBash."
      : "Avoid commands that never exit.";
    return {
      description: `Run builds, tests, git or commands. Prefer Read/Edit/Write/Grep/Glob for source files. Fresh shell, no input or terminal. Use noninteractive flags, avoid editors and pagers. ${cwd} Allow enough timeout for long jobs. Returns exit code and stdout/stderr (partial on timeout). ${shellGuidance} Each stream keeps ~${maxOutputBytes} bytes from both ends. For cuts, grep or tail the full output file named in the result. ${jobs}`,
      parameters: {
        command: null,
        idleTimeout: "Silent ms before stopping (default timeout)",
        run_in_background: null,
      },
    };
  },
  get inputSchema() {
    const limits = shellToolLimits("Bash");
    return {
      type: "object" as const,
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        ...shellTimeoutProperties("Bash"),
        ...(limits.background
          ? {
              run_in_background: {
                type: "boolean",
                description: "Start in the background and return a job id.",
              },
            }
          : {}),
        dangerouslyDisableSandbox: {
          type: "boolean",
          description:
            "If true, run this command OUTSIDE the sandbox even when sandboxing is enabled. Only use this when the command genuinely needs unrestricted access (e.g. installing system packages, running docker, accessing devices). Most commands should run inside the sandbox.",
        },
      },
      required: ["command"],
    };
  },
  call: managedShellCall,
  isReadOnly: () => false,
  isEnabled: () => true,
};
