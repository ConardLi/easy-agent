import type { Tool } from "./Tool.js";
import { managedShellCall } from "./shellExecution.js";
import { shellTimeoutProperties } from "./shellToolConfig.js";

export {
  analyzeBashCommand,
  isReadOnlyCommand,
  type BashReadOnlyAnalysis,
  type BashReadOnlyAnalysisOptions,
  type BashReadOnlyReason,
  type ParsedBashCommand,
} from "./bashReadOnlyAnalysis.js";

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
  description: "Execute a shell command in the current working directory and return stdout/stderr.",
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
