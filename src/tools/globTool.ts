import * as path from "node:path";
import type { Tool } from "./Tool.js";
import { resolveSafePath, withValidatedWorkspacePath, WorkspacePathError } from "./pathUtils.js";
import { searchFiles, searchOptions, SearchPage, statIfPresent } from "./workspaceSearch.js";

interface Match {
  file: string;
  mtime: number;
}

/** Keep only the first page in sort order, even when millions of files match. */
function include(matches: Match[], item: Match, limit: number) {
  let low = 0;
  let high = matches.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const other = matches[middle]!;
    if (item.mtime > other.mtime || (item.mtime === other.mtime && item.file < other.file)) high = middle;
    else low = middle + 1;
  }
  if (low >= limit) return;
  matches.splice(low, 0, item);
  if (matches.length > limit) matches.pop();
}

export const globTool: Tool = {
  name: "Glob",
  searchHint: "find files by name pattern or wildcard",
  capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["path"] } },
  render: { kind: "search", summaryKey: "pattern" },
  description:
    "Find files by glob, e.g. **/*.ts or src/**/test_*.py. Returns a limited list of paths, newest first by default. " +
    "Includes hidden files but skips .git and ignored paths by default. Narrow the pattern or path if truncated. Use instead of find or ls in Bash.",
  compactHelp: {
    description:
      "Find files by glob instead of shell find/ls. Includes hidden files. Defaults to newest first, skipping .git and ignored paths. Narrow path or pattern if truncated.",
    parameters: {
      pattern: "Glob such as **/*.ts",
      path: "Root (default cwd)",
      limit: "File cap within configured limit",
    },
  },
  inputSchema: {
    type: "object" as const,
    properties: {
      pattern: { type: "string", description: "Glob pattern to match, e.g. **/*.ts" },
      path: { type: "string", description: "Directory to search from (default: the working directory)" },
      limit: {
        type: "integer",
        minimum: 1,
        description: "Return at most this many files, within the configured limit",
      },
    },
    required: ["pattern"],
  },
  async call(rawInput, context) {
    const { pattern, path: dir = ".", limit } = rawInput as { pattern: string; path?: string; limit?: number };
    if (!pattern) return { content: "Error: pattern is required", isError: true };
    try {
      const options = await searchOptions("Glob", context, limit);
      const empty = `No files matched ${pattern}`;
      const display = resolveSafePath(dir, context.cwd);
      return await withValidatedWorkspacePath(dir, context.cwd, async (basePath, _stats, _handle, canonicalRoot) => {
        if (options.excludeGit && basePath.split(path.sep).includes(".git")) return { content: empty };
        let total = 0;
        const matches: Match[] = [];
        for await (const file of searchFiles(basePath, pattern, { ...options, cwd: canonicalRoot })) {
          const time = options.sortByMtime ? (await statIfPresent(path.join(basePath, file)))?.mtimeMs : 0;
          if (time === undefined) continue;
          include(matches, { file, mtime: time }, options.maxResults);
          total++;
        }
        const page = new SearchPage(options);
        for (const match of matches) page.add(match.file);
        return { content: page.text(empty, `Matched files under ${display}:`, total) };
      });
    } catch (error) {
      if (error instanceof WorkspacePathError) return { content: `Error: ${error.message}`, isError: true };
      return {
        content: `Error running glob search: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  },
  isReadOnly: () => true,
  isEnabled: () => true,
  isConcurrencySafe: () => true,
};
