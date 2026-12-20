import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Tool, ToolContext, ToolResult } from "./Tool.js";
import { resolveSafePath, withValidatedWorkspacePath, WorkspacePathError } from "./pathUtils.js";
import { harnessSettingFor } from "../harness/active.js";
import { childProcessEnvironment } from "../config/environment.js";

const execFileAsync = promisify(execFile);

interface GlobInput {
  pattern: string;
  path?: string;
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

function matchesGlob(candidate: string, pattern: string): boolean {
  const normalizedCandidate = candidate.split(path.sep).join("/");
  const normalizedPattern = pattern.split("\\").join("/");
  if (path.posix.matchesGlob(normalizedCandidate, normalizedPattern)) return true;

  const withoutLeadingDots = normalizedCandidate
    .split("/")
    .map((segment) => (segment.startsWith(".") ? segment.slice(1) : segment))
    .join("/");
  return path.posix.matchesGlob(withoutLeadingDots, normalizedPattern);
}

async function findFilesWithNode(basePath: string, pattern: string): Promise<string[]> {
  const entries = await readdir(basePath, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((filePath) => matchesGlob(path.relative(basePath, filePath), pattern))
    .sort((left, right) => left.localeCompare(right));
}

export const globTool: Tool = {
  name: "Glob",
  searchHint: "find files by name pattern or wildcard",
  capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["path"] } },
  render: { kind: "search", summaryKey: "pattern" },
  description:
    "Find files whose path matches a glob pattern, such as **/*.ts or src/**/test_*.py, under path (default: the working directory). " +
    "Returns the matching file paths. Hidden files are included; by default, files ignored by git are skipped when ripgrep is installed. " +
    "Use this instead of find or ls in Bash.",
  inputSchema: {
    type: "object" as const,
    properties: {
      pattern: { type: "string", description: "Glob pattern to match, e.g. **/*.ts" },
      path: { type: "string", description: "Directory to search from (default: the working directory)" },
    },
    required: ["pattern"],
  },
  async call(rawInput: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const input = rawInput as unknown as GlobInput;
    if (!input.pattern) {
      return { content: "Error: pattern is required", isError: true };
    }

    const respectGitignore =
      (await harnessSettingFor<boolean>(context.cwd, "tools.respectGitignore").catch(() => true)) !== false;
    const displayBasePath = resolveSafePath(input.path ?? ".", context.cwd);

    try {
      return await withValidatedWorkspacePath(input.path ?? ".", context.cwd, async (basePath) => {
        if (await hasCommand("rg")) {
          const rgArgs = ["--files", "--hidden", "-g", input.pattern];
          if (!respectGitignore) rgArgs.push("--no-ignore");
          const { stdout } = await execFileAsync("rg", rgArgs, {
            cwd: basePath,
            env: childProcessEnvironment(),
            maxBuffer: 1024 * 1024,
          }).catch((error: unknown) => {
            // rg exits with 1 when no file matches.
            if ((error as { code?: unknown })?.code === 1) return { stdout: "" };
            throw error;
          });
          const output = stdout.trim();
          return {
            content: output
              ? `Matched files under ${displayBasePath}:\n${output}`
              : `No files matched ${input.pattern}`,
          };
        }

        const output = (await findFilesWithNode(basePath, input.pattern)).join("\n");
        return {
          content: output ? `Matched files under ${displayBasePath}:\n${output}` : `No files matched ${input.pattern}`,
        };
      });
    } catch (error: unknown) {
      if (error instanceof WorkspacePathError) {
        return { content: `Error: ${error.message}`, isError: true };
      }
      return {
        content: `Error running glob search: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  },
  isReadOnly(): boolean {
    return true;
  },
  isEnabled(): boolean {
    return true;
  },
  isConcurrencySafe(): boolean {
    // Pure directory walk via fast-glob; no shared state.
    return true;
  },
};
