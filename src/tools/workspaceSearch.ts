/** Shared search policy, including directory traversal on systems without ripgrep. */
import { lstat, readdir } from "node:fs/promises";
import * as path from "node:path";
import ignore from "ignore";
import picomatch from "picomatch";
import { harnessFor } from "../harness/active.js";
import { toolConfigOf } from "../harness/selection.js";
import type { ToolContext } from "./Tool.js";
import { withValidatedWorkspaceFile } from "./pathUtils.js";

export async function searchOptions(tool: "Grep" | "Glob", context: ToolContext, limit?: number) {
  const harness = await harnessFor(context.cwd);
  const config = toolConfigOf(harness, tool);
  const maxResults = config.maxResults ?? (tool === "Grep" ? 200 : 100);
  return {
    cwd: context.cwd,
    signal: context.abortSignal,
    respectIgnore: harness.values["tools.respectGitignore"]?.value !== false,
    excludeGit: config.excludeGit !== false,
    sortByMtime: config.sortByMtime !== false,
    maxResults: Math.min(maxResults, limit ?? maxResults),
    maxFallbackBytes: config.maxFallbackBytes ?? 16 * 1024 * 1024,
    maxChars: config.maxResultChars ?? 16_000,
  };
}

export type SearchOptions = Awaited<ReturnType<typeof searchOptions>>;

/** Count all results but keep only the first page, including when a single line is huge. */
export class SearchPage {
  readonly rows: string[] = [];
  total = 0;
  #chars = 0;

  constructor(private readonly options: SearchOptions) {}

  add(row: string) {
    this.total++;
    const remaining = this.options.maxChars - this.#chars;
    if (this.rows.length >= this.options.maxResults || remaining < 1) return;
    const shown = row.length <= remaining ? row : row.slice(0, remaining - 1) + "…";
    // A short substring can otherwise retain its entire source file in V8.
    this.rows.push(Buffer.from(shown).toString());
    this.#chars += shown.length + 1;
  }

  text(empty: string, header = "", total = this.total): string {
    if (!total) return empty;
    const budget = this.options.maxChars;
    const prefix = header && header.length + 64 < budget ? header + "\n" : "";
    let count = this.rows.length;
    let note = "";
    let body = this.rows.join("\n");
    // Reserve room for the final count, even when the character budget fills first.
    while (count > 0) {
      note = total > count ? `\n[Showing ${count} of ${total} rows. Narrow the search.]` : "";
      const space = budget - prefix.length - note.length;
      if (body.length <= space) break;
      if (count === 1) {
        if (space <= 1) return `[${total} rows]`.slice(0, budget);
        body = body.slice(0, space - 1) + "…";
        break;
      }
      body = body.slice(0, body.length - this.rows[--count]!.length - 1);
    }
    return prefix + body + note;
  }
}

/** A plain filename glob applies at every depth, with dot files participating in wildcards. */
export function fileMatcher(pattern: string) {
  const glob = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  return picomatch(glob, { dot: true, basename: !glob.includes("/"), nonegate: true, noext: true });
}

export async function statIfPresent(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

interface Rules {
  dir: string;
  matcher: ignore.Ignore;
}

async function rulesAt(dir: string, inherited: Rules[], options: SearchOptions): Promise<Rules[]> {
  if (!options.respectIgnore) return inherited;
  const matcher = ignore({ ignorecase: process.platform === "win32" });
  let hasRules = false;
  for (const name of [".gitignore", ".ignore"]) {
    const file = path.join(dir, name);
    if (!(await statIfPresent(file))?.isFile()) continue;
    const rules = await withValidatedWorkspaceFile(file, options.cwd, (handle) => handle.readFile("utf8"));
    matcher.add(rules);
    hasRules = true;
  }
  return hasRules ? [...inherited, { dir, matcher }] : inherited;
}

function ignored(file: string, directory: boolean, rules: Rules[]): boolean {
  for (let i = rules.length - 1; i >= 0; i--) {
    const { dir, matcher } = rules[i]!;
    const name = path.relative(dir, file).split(path.sep).join("/") + (directory ? "/" : "");
    const match = matcher.test(name);
    if (match.ignored || match.unignored) return match.ignored;
  }
  return false;
}

/** Descend only into real directories. A link is never a way to search outside the requested tree. */
export async function* searchFiles(
  root: string,
  pattern: string | undefined,
  options: SearchOptions,
): AsyncGenerator<string> {
  const matches = pattern ? fileMatcher(pattern) : undefined;
  async function* walk(dir: string, inherited: Rules[]): AsyncGenerator<string> {
    options.signal?.throwIfAborted();
    const rules = await rulesAt(dir, inherited, options);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      options.signal?.throwIfAborted();
      if (entry.isSymbolicLink() || (options.excludeGit && entry.name === ".git")) continue;
      const file = path.join(dir, entry.name);
      if (ignored(file, entry.isDirectory(), rules)) continue;
      if (entry.isDirectory()) yield* walk(file, rules);
      else if (entry.isFile()) {
        const relative = path.relative(root, file).split(path.sep).join("/");
        if (!matches || matches(relative)) yield relative;
      }
    }
  }
  let rules: Rules[] = [];
  // A search rooted at src/ still uses the workspace's ignore rules.
  const parents: string[] = [];
  for (let dir = root; dir !== options.cwd && path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (!dir.startsWith(options.cwd + path.sep)) break;
    parents.unshift(path.dirname(dir));
  }
  for (const parent of parents) rules = await rulesAt(parent, rules, options);
  yield* walk(root, rules);
}
