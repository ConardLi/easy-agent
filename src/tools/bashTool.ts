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
    "Run a shell command and return its exit code, stdout, and stderr.",
    "",
    "- " + shellGuidance,
    limits.persistCwd
      ? "- Each call starts a new shell in the directory the last command ended in, so `cd` carries over to the next call; variables and other shell state do not. The result names the working directory when it is not the project root. Read, Edit, Write, Grep, and Glob still resolve relative paths from the project root."
      : "- Each call starts a new shell in the project root. `cd`, variables, and other shell state do not carry over to the next call: use absolute paths, or chain commands in one call (`cd sub && npm test`).",
    `- A command is stopped after ${limits.timeoutMs} ms unless you set \`timeout\` (at most ${limits.maxTimeoutMs} ms). A stopped command returns the output it printed until then; give long builds and test runs a timeout above their expected duration.`,
    `- Each of stdout and stderr keeps about ${limits.maxOutputBytes} bytes: the beginning and the end, with the middle left out. When output is cut, the result names a file with the whole output; search it with grep or print a range with sed -n or tail.`,
    limits.background
      ? "- Commands get no terminal and no input. Pass non-interactive flags (--yes, CI=1) and avoid pagers and editors (git --no-pager). For servers, watchers, and other commands that do not exit, set `run_in_background`: the call returns at once with an id, BashOutput reads what the command has printed since, and KillBash stops it."
      : "- Commands get no terminal and no input. Pass non-interactive flags (--yes, CI=1) and avoid pagers and editors (git --no-pager). Do not start servers or watchers that never exit.",
    "- Use Read, Edit, Write, Grep, and Glob to read, change, and search source files; use Bash for builds, tests, running programs, git, quick looks at large files (wc -l, head), and other commands.",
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
                description:
                  "Start the command and return at once with an id, for servers, watchers, and other commands that do not exit. Read its output with BashOutput and stop it with KillBash.",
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
