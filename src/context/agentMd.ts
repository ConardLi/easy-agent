import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getGlobalAgentMdPath } from "../utils/paths.js";
import { loadSettingSources } from "../config/sources.js";

export const AGENT_MD_NAME = "AGENT.md";
export const AGENTS_MD_NAME = "AGENTS.md";
/**
 * Project memory file names, in load order within one directory. `AGENTS.md`
 * is the shared convention across agent tools; `AGENT.md` is Easy Agent's own
 * name. When both exist, both load and the more specific `AGENT.md` comes last.
 */
export const PROJECT_MEMORY_FILE_NAMES = [AGENTS_MD_NAME, AGENT_MD_NAME] as const;

/**
 * Compile a glob pattern (matched against absolute file paths) to a RegExp.
 * Supports `**` (any chars incl. separators), `*` (any non-separator run), and
 * `?` (single non-separator), the picomatch-style subset needed for
 * `agentMdExcludes`.
 */
function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i++;
        if (pattern[i + 1] === "/") i++; // collapse `**/` into `.*`
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * Merge the `agentMdExcludes` glob list across all settings sources. Excludes
 * only ever REMOVE files (fail-safe), so they're read from every source.
 */
async function loadAgentMdExcludes(cwd: string): Promise<string[]> {
  const sources = await loadSettingSources(cwd);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    const arr = src.raw?.["agentMdExcludes"];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function isAgentMdExcluded(filePath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const abs = path.resolve(filePath);
  return patterns.some((pattern) => {
    if (pattern === abs) return true;
    try {
      return globToRegExp(pattern).test(abs);
    } catch {
      return false;
    }
  });
}

function stripHtmlComments(content: string): string {
  return content.replace(/<!--[\s\S]*?-->/g, "").trim();
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return null;
    const raw = await fs.readFile(filePath, "utf-8");
    const stripped = stripHtmlComments(raw).trim();
    return stripped || null;
  } catch {
    return null;
  }
}

function getDirectoryChain(cwd: string): string[] {
  const resolved = path.resolve(cwd);
  const chain: string[] = [];
  let current = resolved;

  while (true) {
    chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return chain.reverse();
}

export async function getAgentMdFiles(cwd: string): Promise<string[]> {
  const files: string[] = [getGlobalAgentMdPath()];
  for (const dir of getDirectoryChain(cwd)) {
    for (const name of PROJECT_MEMORY_FILE_NAMES) files.push(path.join(dir, name));
  }
  return files;
}

/** A project memory file that exists, in load order. */
export interface AgentMdFile {
  filePath: string;
  /** `global` is the user-wide file, `project` sits in the workspace, `ancestor` in a parent directory. */
  scope: "global" | "ancestor" | "project";
  /** Matched by `agentMdExcludes`, so it is not loaded. */
  excluded: boolean;
  /** Content as loaded: HTML comments removed, trimmed. */
  content: string;
}

/** Every non-empty project memory file in load order, excluded ones included and marked. */
export async function listAgentMdFiles(cwd: string): Promise<AgentMdFile[]> {
  const [allFiles, excludes] = await Promise.all([getAgentMdFiles(cwd), loadAgentMdExcludes(cwd)]);
  const globalPath = getGlobalAgentMdPath();
  const workspace = path.resolve(cwd);
  const loaded = await Promise.all(
    allFiles.map(async (filePath): Promise<AgentMdFile | null> => {
      const content = await readIfExists(filePath);
      if (!content) return null;
      const scope = filePath === globalPath ? "global" : path.dirname(filePath) === workspace ? "project" : "ancestor";
      return { filePath, scope, excluded: isAgentMdExcluded(filePath, excludes), content };
    }),
  );
  return loaded.filter((entry): entry is AgentMdFile => entry !== null);
}

/** The text one loaded file contributes to the project memory section. */
export function formatAgentMdSection(file: Pick<AgentMdFile, "filePath" | "content">): string {
  return "# Source: " + file.filePath + "\n" + file.content;
}

/** A file that goes into the prompt, with the content it carries there. */
export interface FittedAgentMdFile {
  file: AgentMdFile;
  /** All of the file's content, or its first lines when it was cut to the budget. */
  content: string;
  /** Set when `content` is only the start of the file. */
  cut?: { shownChars: number; totalChars: number };
}

/** Which files fit the project memory budget, in load order. */
export interface FittedAgentMd {
  loaded: FittedAgentMdFile[];
  /** Files whose content equals a file nearer the working directory, with that file's path. */
  duplicates: { file: AgentMdFile; sameAs: string }[];
  /** Files left out because the budget was used up. */
  omitted: AgentMdFile[];
}

/** A cut file keeps at least this much; below it the file is left out instead. */
const MIN_CUT_CHARS = 200;

/**
 * The start of `content` within `maxChars`: up to the last line break, else
 * the last space, else exactly `maxChars` characters. Empty when less than
 * `MIN_CUT_CHARS` would remain.
 */
function cutContent(content: string, maxChars: number): string {
  if (maxChars < MIN_CUT_CHARS) return "";
  const head = content.slice(0, maxChars);
  for (const separator of ["\n", " "]) {
    const at = head.lastIndexOf(separator);
    if (at >= MIN_CUT_CHARS) return head.slice(0, at).trimEnd();
  }
  return head;
}

/**
 * Fit the files to load into `maxChars` characters of content. Files nearer
 * the working directory come first: the last file in load order is the
 * nearest. A file whose content repeats a nearer file that loads whole is
 * loaded once, as the nearer one. The first file that does not fit whole is
 * cut, at a line break where one is close enough; the files beyond it are
 * left out. The result keeps load order.
 */
export function fitAgentMdFiles(files: readonly AgentMdFile[], maxChars: number): FittedAgentMd {
  const nearestFirst = [...files].reverse();
  const loadedWhole = new Map<string, string>();
  const fitted = new Map<AgentMdFile, FittedAgentMdFile>();
  const duplicates: FittedAgentMd["duplicates"] = [];
  const omitted = new Set<AgentMdFile>();
  let remaining = maxChars;
  for (const file of nearestFirst) {
    const sameAs = loadedWhole.get(file.content);
    if (sameAs !== undefined) {
      duplicates.push({ file, sameAs });
      continue;
    }
    if (file.content.length <= remaining) {
      fitted.set(file, { file, content: file.content });
      loadedWhole.set(file.content, file.filePath);
      remaining -= file.content.length;
      continue;
    }
    const shown = cutContent(file.content, remaining);
    if (shown) {
      fitted.set(file, {
        file,
        content: shown,
        cut: { shownChars: shown.length, totalChars: file.content.length },
      });
    } else {
      omitted.add(file);
    }
    remaining = 0;
  }
  return {
    loaded: files.flatMap((file) => fitted.get(file) ?? []),
    duplicates: duplicates.reverse(),
    omitted: files.filter((file) => omitted.has(file)),
  };
}

/**
 * How the model can see the rest of a file: Read reaches files in the
 * working directory, not the user-wide file or a parent directory's.
 */
function whereTheRestIs(files: readonly AgentMdFile[]): string {
  return files.every((file) => file.scope === "project")
    ? "Read them for the rest."
    : "Files outside the working directory cannot be read with Read; ask the user if you need their content.";
}

/** The text a fitted file contributes to the project memory section, with a note when it was cut. */
export function formatFittedAgentMd(entry: FittedAgentMdFile): string {
  const text = formatAgentMdSection({ filePath: entry.file.filePath, content: entry.content });
  if (!entry.cut) return text;
  const rest =
    entry.file.scope === "project" ? `Read ${entry.file.filePath} for the rest.` : whereTheRestIs([entry.file]);
  return `${text}\n\n[Cut to fit the prompt: the first ${entry.cut.shownChars} of ${entry.cut.totalChars} characters are shown. ${rest}]`;
}

/** A line about the files the budget left out or that repeated another file, or "" when there are none. */
export function formatAgentMdLeftOut(fit: Pick<FittedAgentMd, "duplicates" | "omitted">): string {
  const lines: string[] = [];
  if (fit.omitted.length > 0) {
    lines.push(
      `[Not loaded, to keep project memory within its size limit: ${fit.omitted.map((file) => file.filePath).join(", ")}. ${whereTheRestIs(fit.omitted)}]`,
    );
  }
  if (fit.duplicates.length > 0) {
    lines.push(
      `[Loaded once because their content is the same as a file above: ${fit.duplicates.map((entry) => entry.file.filePath).join(", ")}.]`,
    );
  }
  return lines.join("\n");
}

export async function loadAgentMdContext(cwd: string): Promise<string> {
  const files = await listAgentMdFiles(cwd);
  return files
    .filter((file) => !file.excluded)
    .map(formatAgentMdSection)
    .join("\n\n");
}
