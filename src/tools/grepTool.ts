import * as path from "node:path";
import { Script, createContext } from "node:vm";
import type { Tool } from "./Tool.js";
import { withValidatedWorkspaceFile, withValidatedWorkspacePath, WorkspacePathError } from "./pathUtils.js";
import { runControlledProcess } from "../utils/controlledProcess.js";
import { fileMatcher, searchFiles, searchOptions, SearchPage, type SearchOptions } from "./workspaceSearch.js";
import { decodeText } from "./textFormat.js";

interface GrepInput {
  pattern: string;
  path?: string;
  include?: string;
  output_mode?: "content" | "files_with_matches" | "count";
  context?: number;
  ignore_case?: boolean;
  multiline?: boolean;
  limit?: number;
}

/** Parse filename-NUL records as they arrive, keeping neither the full output nor complete long lines. */
async function ripgrep(
  target: string,
  directory: boolean,
  input: GrepInput,
  options: SearchOptions,
  page: SearchPage,
): Promise<boolean> {
  const files = input.output_mode === "files_with_matches";
  const count = input.output_mode === "count";
  const args = [
    "--no-config",
    "--hidden",
    "--no-require-git",
    "--path-separator",
    "/",
    "-H",
    "-n",
    "--null",
    "--no-heading",
    "--no-context-separator",
    "--max-columns",
    "2000",
    "--max-columns-preview",
  ];
  if (files) args.push("--files-with-matches");
  // With multiline enabled rg can still optimize a literal to a line search.
  // Count complete matches consistently, whether or not they span a newline.
  else if (count) args.push(input.multiline ? "--count-matches" : "--count");
  else if (input.context) args.push("--context", String(input.context));
  if (input.ignore_case) args.push("--ignore-case");
  if (input.multiline) args.push("--multiline", "--multiline-dotall");
  if (!options.respectIgnore) args.push("--no-ignore");
  if (options.excludeGit) args.push("--glob", "!.git");
  // A positive --glob bypasses .gitignore. A type filter narrows basenames without overriding ignore rules.
  if (input.include && !/[\\/]/.test(input.include)) args.push("--type-add", `easy:${input.include}`, "--type", "easy");
  args.push("--", input.pattern, directory ? "." : target);
  const included = input.include ? fileMatcher(input.include) : undefined;
  let pending = "";
  let file: string | undefined;
  let accept = true;
  let lastFile: string | undefined;
  const result = await runControlledProcess({
    executable: "rg",
    args,
    cwd: directory ? target : options.cwd,
    signal: options.signal,
    timeoutMs: 120_000,
    maxOutputBytes: 4096,
    onStdout(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(file === undefined ? "\0" : "\n", start);
        if (end < 0) {
          pending += chunk.slice(start);
          break;
        }
        const part = pending + chunk.slice(start, end);
        pending = "";
        start = end + 1;
        if (file === undefined) {
          const name = directory ? part.replace(/^\.\//, "") : path.basename(target);
          if (name !== lastFile) {
            accept = !included || included(name);
            lastFile = name;
          }
          if (files) {
            if (accept) page.add(name);
          } else file = name;
        } else {
          if (accept) page.add(directory || count ? `${file}:${part}` : part);
          file = undefined;
        }
      }
    },
  });
  if ((result.spawnError as NodeJS.ErrnoException)?.code === "ENOENT") return false;
  // Older releases may not recognize the switches for hidden files or context.
  if (
    !page.total &&
    result.exitCode === 2 &&
    /unrecognized flag|unknown option|wasn.t expected|unexpected argument/i.test(result.stderr)
  )
    return false;
  if (result.reason !== "completed" || (result.exitCode !== 0 && result.exitCode !== 1)) {
    throw result.spawnError ?? new Error(result.stderr.trim() || `ripgrep stopped (${result.reason})`);
  }
  return true;
}

/** Walk lines once, retaining only the context before the next match. */
function matchText(
  text: string,
  file: string,
  directory: boolean,
  pattern: RegExp,
  input: GrepInput,
  page: SearchPage,
) {
  const context = Math.min(input.context ?? 0, 1000);
  const prior: string[] = [];
  const matches = input.multiline ? text.matchAll(pattern) : undefined;
  let match = matches?.next().value;
  let trailing = 0;
  let count = 0;
  let number = 0;
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(start, end > start && text[end - 1] === "\r" ? end - 1 : end);
    number++;
    const found = matches ? !!match && match.index <= end : pattern.test(line);
    if (found && input.output_mode === "files_with_matches") {
      page.add(file);
      return;
    }
    if (matches) {
      while (match && match.index <= end && match.index + match[0].length <= end + 1) {
        count++;
        match = matches.next().value;
      }
    } else if (found) count++;
    if (input.output_mode !== "count" && (found || context)) {
      const separator = found ? ":" : "-";
      const row =
        (directory ? file + separator : "") +
        number +
        separator +
        (line.length > 2000 ? line.slice(0, 2000) + "…" : line);
      if (found) {
        for (const previous of prior) page.add(previous);
        prior.length = 0;
        page.add(row);
        trailing = context;
      } else if (trailing > 0) {
        page.add(row);
        trailing--;
      } else {
        prior.push(row);
        if (prior.length > context) prior.shift();
      }
    }
    start = end + 1;
  }
  if (count && input.output_mode === "count") page.add(`${file}:${count}`);
}

async function nodeSearch(
  target: string,
  directory: boolean,
  input: GrepInput,
  options: SearchOptions,
  page: SearchPage,
) {
  const pattern = new RegExp(input.pattern, (input.ignore_case ? "i" : "") + (input.multiline ? "gms" : ""));
  const files = directory ? searchFiles(target, input.include, options) : [path.basename(target)];
  // The only code evaluated here is a static call. A timeout bounds backtracking on untrusted regular expressions.
  const scope = createContext({});
  const script = new Script("scan()");
  let skipped = 0;
  for await (const file of files) {
    options.signal?.throwIfAborted();
    if (!directory && input.include && !fileMatcher(input.include)(file)) continue;
    await withValidatedWorkspaceFile(
      directory ? path.join(target, file) : target,
      options.cwd,
      async (handle, _resolution, stats) => {
        if (stats.size > options.maxFallbackBytes) {
          skipped++;
          return;
        }
        const data = await handle.readFile({ signal: options.signal });
        const { text } = decodeText(data);
        if (text.includes("\0")) return;
        scope.scan = () => matchText(text, file, directory, pattern, input, page);
        script.runInContext(scope, { timeout: 2000 });
        scope.scan = undefined;
      },
    );
  }
  return skipped
    ? `\n[Skipped ${skipped} files over ${options.maxFallbackBytes} bytes. Install ripgrep or raise tools.config.Grep.maxFallbackBytes.]`
    : "";
}

export const grepTool: Tool = {
  name: "Grep",
  searchHint: "search file contents with regex (ripgrep)",
  capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["path"] } },
  render: { kind: "search", summaryKey: "pattern" },
  description:
    "Search files by regular expression (ripgrep, or JavaScript if unavailable). Use instead of grep or rg in Bash. " +
    "Returns numbered matching lines by default. Hidden files are searched, skipping .git and ignored paths by default. Narrow large results with path (file or directory) or include.",
  compactHelp: {
    description:
      "Search with regex (ripgrep or JS) instead of shell grep/rg. Default numbered lines. Includes hidden files, skips .git and ignored paths by default. Narrow with path or include.",
    parameters: {
      pattern: null,
      path: "File or directory (default cwd)",
      include: "Glob filter",
      output_mode: null,
      ignore_case: null,
      context: "Surrounding lines in content mode",
      limit: "Row cap within configured limit",
    },
  },
  inputSchema: {
    type: "object" as const,
    properties: {
      pattern: { type: "string", description: "Regular expression to search for" },
      path: { type: "string", description: "Directory or file to search (default: the working directory)" },
      include: { type: "string", description: "Restrict to a glob, e.g. *.ts or *.{ts,tsx}" },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description: "Matching lines, file paths only, or count by file",
      },
      context: {
        type: "integer",
        minimum: 0,
        maximum: 1000,
        description: "Lines before and after matches in content mode",
      },
      ignore_case: { type: "boolean", description: "Case-insensitive search" },
      multiline: { type: "boolean", description: "Match across lines, including newlines in ." },
      limit: { type: "integer", minimum: 1, description: "Return at most this many rows, within the configured limit" },
    },
    required: ["pattern"],
  },
  async call(rawInput, context) {
    const input = rawInput as unknown as GrepInput;
    if (!input.pattern) return { content: "Error: pattern is required", isError: true };
    try {
      const options = await searchOptions("Grep", context, input.limit);
      return await withValidatedWorkspacePath(
        input.path ?? ".",
        context.cwd,
        async (target, stats, _handle, canonicalRoot) => {
          const page = new SearchPage(options);
          const empty = `No matches found for pattern: ${input.pattern}`;
          if (options.excludeGit && target.split(path.sep).includes(".git")) return { content: empty };
          const searched = await ripgrep(target, stats.isDirectory(), input, options, page);
          const notice = searched
            ? ""
            : await nodeSearch(target, stats.isDirectory(), input, { ...options, cwd: canonicalRoot }, page);
          return { content: page.text(empty) + notice };
        },
      );
    } catch (error) {
      if (error instanceof WorkspacePathError) return { content: `Error: ${error.message}`, isError: true };
      return {
        content: `Error running grep search: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  },
  isReadOnly: () => true,
  isEnabled: () => true,
  isConcurrencySafe: () => true,
};
