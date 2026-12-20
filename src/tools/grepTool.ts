import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { withValidatedWorkspacePath, WorkspacePathError } from "./pathUtils.js";
import { harnessSettingFor } from "../harness/active.js";
import { childProcessEnvironment } from "../config/environment.js";

const execFileAsync = promisify(execFile);

interface GrepInput {
  pattern: string;
  path?: string;
  include?: string;
}

/**
 * Whether `command` runs from this process's PATH, the same lookup `execFile`
 * uses below. A login shell would reset PATH on some systems (and Windows has
 * no `sh`), hiding an `rg` the process itself can run.
 */
async function hasCommand(command: string): Promise<boolean> {
  try {
    await execFileAsync(command, ["--version"], { windowsHide: true, env: childProcessEnvironment() });
    return true;
  } catch {
    return false;
  }
}

export const grepTool: Tool = {
  name: "Grep",
  searchHint: "search file contents with regex (ripgrep)",
  capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["path"] } },
  render: { kind: "search", summaryKey: "pattern" },
  description:
    "Search file contents with a regular expression (ripgrep syntax: escape literal parentheses, braces, and dots). " +
    "Searches the working directory, or path (a directory or a file); include limits the files by a glob such as *.ts or *.{ts,tsx}. " +
    "Returns each matching line with its line number, prefixed by the file path relative to the searched directory (no path when path is one file). " +
    "Hidden files are searched, and by default files ignored by git are skipped. Output over 1 MB makes the search fail, so narrow a broad pattern with path or include. " +
    "Use this instead of grep or rg in Bash. Without ripgrep installed it falls back to grep -R, which uses basic regular expressions and ignores include and .gitignore.",
  inputSchema: {
    type: "object" as const,
    properties: {
      pattern: { type: "string", description: "Regular expression to search for" },
      path: { type: "string", description: "Directory or file to search (default: the working directory)" },
      include: { type: "string", description: "Glob that file names must match, e.g. *.ts" },
    },
    required: ["pattern"],
  },
  async call(rawInput: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as GrepInput;
    if (!input.pattern) {
      return { content: "Error: pattern is required", isError: true };
    }

    const respectGitignore =
      (await harnessSettingFor<boolean>(context.cwd, "tools.respectGitignore").catch(() => true)) !== false;

    try {
      return await withValidatedWorkspacePath(input.path ?? ".", context.cwd, async (targetPath, stats) => {
        if (await hasCommand("rg")) {
          const args = ["-n", "--hidden"];
          if (!respectGitignore) args.push("--no-ignore");
          if (input.include) {
            args.push("-g", input.include);
          }
          const targetIsDirectory = stats.isDirectory();
          args.push(input.pattern, targetIsDirectory ? "." : targetPath);
          const { stdout } = await execFileAsync("rg", args, {
            cwd: targetIsDirectory ? targetPath : undefined,
            env: childProcessEnvironment(),
            maxBuffer: 1024 * 1024,
          });
          const output = stdout.trim();
          return {
            content: output ? output : `No matches found for pattern: ${input.pattern}`,
          };
        }

        const grepArgs = ["-RIn", input.pattern, targetPath];
        const { stdout } = await execFileAsync("grep", grepArgs, {
          env: childProcessEnvironment(),
          maxBuffer: 1024 * 1024,
        });
        const output = stdout.trim();
        return {
          content: output ? output : `No matches found for pattern: ${input.pattern}`,
        };
      });
    } catch (error: unknown) {
      if (error instanceof WorkspacePathError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      if ((error as { code?: unknown })?.code === 1) {
        return { content: `No matches found for pattern: ${input.pattern}` };
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("code 1")) {
        return { content: `No matches found for pattern: ${input.pattern}` };
      }
      return { content: `Error running grep search: ${message}`, isError: true };
    }
  },
  isReadOnly(): boolean {
    return true;
  },
  isEnabled(): boolean {
    return true;
  },
  isConcurrencySafe(): boolean {
    // Spawns ripgrep as a child process; no shared state. Multiple
    // concurrent searches just stack subprocesses, which the OS handles.
    return true;
  },
};
