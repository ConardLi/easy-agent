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

/** What the model is told about Bash, with the limits of the Agent it runs in. */
export function bashDescription(limits: ShellToolLimits): string {
  return [
    "Run a shell command and return its exit code, stdout, and stderr.",
    "",
    "- Each call starts a new shell in the session's working directory. `cd`, variables, and other shell state do not carry over to the next call: use absolute paths, or chain commands in one call (`cd sub && npm test`).",
    `- A command is stopped after ${limits.timeoutMs} ms unless you set \`timeout\`; a stopped command returns no output, so give long builds and test runs a timeout above their expected duration.`,
    `- Each of stdout and stderr keeps only its last ${limits.maxOutputBytes} bytes. To see a particular part of long output, filter it (grep, head, tail) or redirect it to a file and Read the part you need.`,
    "- Commands get no terminal and no input. Pass non-interactive flags (--yes, CI=1) and avoid pagers and editors (git --no-pager). Do not start servers or watchers that never exit.",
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
  get inputSchema() {
    return {
      type: "object" as const,
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        ...shellTimeoutProperties("Bash"),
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
