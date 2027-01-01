import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { MemoryEntry, MemoryFrontmatter, MemoryType } from "./memoryTypes.js";
import { isMemoryType } from "./memoryTypes.js";
import { withFileLock } from "../../utils/atomicFile.js";
import { getProjectsRoot } from "../../utils/paths.js";
import { createPrivateFileIfMissing, ensurePrivateDirectory, writePrivateFile } from "../../utils/privateData.js";

export const MEMORY_ENTRYPOINT = "MEMORY.md";
export const MAX_ENTRYPOINT_LINES = 200;
export const MAX_ENTRYPOINT_BYTES = 25_000;

export interface MemoryDocument extends MemoryEntry {
  frontmatter: MemoryFrontmatter;
  body: string;
  relativePath: string;
}

export interface MemoryHeader extends MemoryEntry {
  frontmatter: MemoryFrontmatter;
  relativePath: string;
}

export interface ProjectPathInfo {
  gitRoot: string;
  projectKey: string;
  projectDir: string;
}

function sanitizeSlug(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "project"
  );
}

function normalizeLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

async function findCanonicalGitRoot(cwd: string): Promise<string> {
  let current = path.resolve(cwd);

  while (true) {
    try {
      await fs.stat(path.join(current, ".git"));
      return current;
    } catch {
      // keep walking upward
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(cwd);
    }
    current = parent;
  }
}

export async function getProjectPathInfo(cwd: string): Promise<ProjectPathInfo> {
  const gitRoot = await findCanonicalGitRoot(cwd);
  const slugBase = sanitizeSlug(path.basename(gitRoot));
  const suffix = crypto.createHash("sha256").update(gitRoot).digest("hex").slice(0, 16);
  const projectKey = `${slugBase}-${suffix}`;
  return {
    gitRoot,
    projectKey,
    projectDir: path.join(getProjectsRoot(), projectKey),
  };
}

export async function getProjectMemoryDir(cwd: string): Promise<string> {
  const { projectDir } = await getProjectPathInfo(cwd);
  return path.join(projectDir, "memory");
}

export async function ensureMemoryDirExists(cwd: string): Promise<string> {
  const memoryDir = await getProjectMemoryDir(cwd);
  await ensurePrivateDirectory(memoryDir);
  const entrypoint = path.join(memoryDir, MEMORY_ENTRYPOINT);
  try {
    if (!(await fs.lstat(entrypoint)).isFile()) throw new Error("Expected a regular project memory index.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await createPrivateFileIfMissing(entrypoint, "# Project Memory\n\n");
  }
  return memoryDir;
}

function parseFrontmatter(raw: string): MemoryFrontmatter | null {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) return null;

  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    fields.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }

  const name = fields.get("name");
  const description = fields.get("description");
  const type = fields.get("type");
  if (!name || !description || !type || !isMemoryType(type)) {
    return null;
  }

  return {
    name: normalizeLine(name),
    description: normalizeLine(description),
    type,
  };
}

function stripFrontmatter(raw: string): string {
  return raw.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
}

function truncateEntrypoint(raw: string): { content: string; warning?: string } {
  let content = raw;
  let lineTruncated = false;
  let byteTruncated = false;

  const lines = content.split(/\r?\n/);
  if (lines.length > MAX_ENTRYPOINT_LINES) {
    content = lines.slice(0, MAX_ENTRYPOINT_LINES).join("\n");
    lineTruncated = true;
  }

  while (Buffer.byteLength(content, "utf-8") > MAX_ENTRYPOINT_BYTES && content.length > 0) {
    content = content.slice(0, -1);
    byteTruncated = true;
  }

  const warning =
    lineTruncated || byteTruncated
      ? `> WARNING: MEMORY.md was truncated${lineTruncated ? " by line limit" : ""}${lineTruncated && byteTruncated ? " and" : ""}${byteTruncated ? " by byte limit" : ""}.`
      : undefined;

  return { content: content.trim(), ...(warning ? { warning } : {}) };
}

function buildPointerLine(entry: MemoryEntry): string {
  const title = normalizeLine(entry.title).replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const target = entry.fileName
    .split(path.sep)
    .map(encodeURIComponent)
    .join("/")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  return `- [${title}](${target}) — ${normalizeLine(entry.hook)}`;
}

export function formatMemorySystemLocation(memoryDir: string): string[] {
  const entrypointPath = path.join(memoryDir, MEMORY_ENTRYPOINT);
  return [
    `You have a persistent, file-based project memory system at \`${memoryDir}\`.`,
    `The memory index file is \`${entrypointPath}\`.`,
    `The index points to topic memory files stored under \`${memoryDir}\` (including subdirectories).`,
  ];
}

export async function readMemoryEntrypoint(cwd: string): Promise<string | null> {
  const memoryDir = await ensureMemoryDirExists(cwd);
  const entrypoint = path.join(memoryDir, MEMORY_ENTRYPOINT);
  const raw = await fs.readFile(entrypoint, "utf-8");
  const truncated = truncateEntrypoint(raw);
  return [truncated.content, truncated.warning].filter(Boolean).join("\n\n") || null;
}

async function collectMemoryMarkdownFiles(memoryDir: string, currentDir = memoryDir): Promise<string[]> {
  const dirents = await fs.readdir(currentDir, { withFileTypes: true });
  const nested = await Promise.all(
    dirents.map(async (entry) => {
      if (currentDir === memoryDir && entry.name === `${MEMORY_ENTRYPOINT}.lock`) return [];
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        return collectMemoryMarkdownFiles(memoryDir, fullPath);
      }
      if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== MEMORY_ENTRYPOINT) {
        return [path.relative(memoryDir, fullPath)];
      }
      return [];
    }),
  );

  return nested.flat();
}

export async function loadMemoryHeaders(cwd: string): Promise<MemoryHeader[]> {
  const memoryDir = await ensureMemoryDirExists(cwd);
  const relativePaths = await collectMemoryMarkdownFiles(memoryDir);
  const headers = await Promise.all(
    relativePaths.map(async (relativePath) => {
      const filePath = path.join(memoryDir, relativePath);
      const raw = await fs.readFile(filePath, "utf-8");
      const frontmatter = parseFrontmatter(raw);
      if (!frontmatter) return null;
      return {
        fileName: relativePath,
        relativePath,
        filePath,
        title: frontmatter.name,
        hook: frontmatter.description,
        frontmatter,
      } satisfies MemoryHeader;
    }),
  );

  return headers
    .filter((header): header is MemoryHeader => header !== null)
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export function formatMemoryManifest(headers: readonly MemoryHeader[]): string {
  return headers
    .map((header) => `- [${header.frontmatter.type}] ${header.relativePath}: ${header.title} — ${header.hook}`)
    .join("\n");
}

export async function loadMemoryDocumentBodies(
  cwd: string,
  relativePaths: readonly string[],
): Promise<MemoryDocument[]> {
  const memoryDir = await ensureMemoryDirExists(cwd);
  const uniquePaths = [...new Set(relativePaths)];
  const docs = await Promise.all(
    uniquePaths.map(async (relativePath) => {
      const filePath = path.join(memoryDir, relativePath);
      const raw = await fs.readFile(filePath, "utf-8");
      const frontmatter = parseFrontmatter(raw);
      if (!frontmatter) return null;
      return {
        fileName: relativePath,
        relativePath,
        filePath,
        title: frontmatter.name,
        hook: frontmatter.description,
        frontmatter,
        body: stripFrontmatter(raw),
      } satisfies MemoryDocument;
    }),
  );

  return docs.filter((doc): doc is MemoryDocument => doc !== null);
}

export async function listMemoryFiles(cwd: string): Promise<MemoryDocument[]> {
  const headers = await loadMemoryHeaders(cwd);
  return loadMemoryDocumentBodies(
    cwd,
    headers.map((header) => header.relativePath),
  );
}

async function rewriteEntrypoint(memoryDir: string, entries: MemoryEntry[]): Promise<string> {
  const entrypointPath = path.join(memoryDir, MEMORY_ENTRYPOINT);
  const unique = new Map<string, string>();
  for (const entry of entries) {
    unique.set(entry.fileName, buildPointerLine(entry));
  }

  const bodyLines = ["# Project Memory", "", ...[...unique.values()]];
  const truncated = truncateEntrypoint(bodyLines.join("\n"));
  const finalText = [truncated.content, truncated.warning].filter(Boolean).join("\n\n") + "\n";
  await writePrivateFile(entrypointPath, finalText);
  return finalText;
}

// Keep topic names portable and distinct from the managed index, including on
// case-insensitive filesystems. A tool-supplied name must be a single leaf.
function validTopicFile(name: string): boolean {
  return (
    name.length > 3 &&
    name.endsWith(".md") &&
    !/[<>:"/\\|?*\p{Cc}\p{Zl}\p{Zp}]/u.test(name) &&
    name.toLowerCase() !== MEMORY_ENTRYPOINT.toLowerCase() &&
    !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *\./i.test(name)
  );
}

async function newTopicFile(memoryDir: string, name: string, requested?: string): Promise<string> {
  // Include non-memory files, directories and links, which the index skips.
  const taken = new Set((await fs.readdir(memoryDir)).map((entry) => entry.normalize().toLowerCase()));
  if (requested !== undefined) {
    if (taken.has(requested.normalize().toLowerCase())) {
      throw new Error("That memory file is occupied. Omit file_name for automatic naming.");
    }
    return requested;
  }
  const slug = sanitizeSlug(name).replace(/\.+/g, "-").replace(/^-+/, "") || "topic";
  let fileName = `${slug}.md`;
  // A numeric suffix always avoids the reserved names. Only existing entries
  // can occupy one of the remaining candidates.
  for (let n = 2; !validTopicFile(fileName) || taken.has(fileName); n++) fileName = `${slug}-${n}.md`;
  return fileName;
}

export async function writeProjectMemory(input: {
  cwd: string;
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  fileName?: string;
}): Promise<{ filePath: string; fileName: string; updatedExisting: boolean; indexed: boolean }> {
  if (input.fileName !== undefined && !validTopicFile(input.fileName)) {
    throw new Error("Use a plain .md file name other than MEMORY.md, or omit file_name.");
  }
  const title = normalizeLine(input.name);
  const description = normalizeLine(input.description);
  if (!title || !description || !isMemoryType(input.type)) throw new Error("Missing or invalid memory metadata.");
  const header = ["---", `name: ${title}`, `description: ${description}`, `type: ${input.type}`, "---"].join("\n");
  // A client may repeat the exact generated header. Preserve unrelated Markdown.
  let content = input.content.trim();
  if (content === header || content.startsWith(header + "\n")) content = content.slice(header.length).trim();
  if (!content) throw new Error("Provide a non-empty memory body.");

  const memoryDir = await ensureMemoryDirExists(input.cwd);
  return withFileLock(path.join(memoryDir, MEMORY_ENTRYPOINT), async () => {
    const matches = (await loadMemoryHeaders(input.cwd)).filter(
      (doc) => doc.title.toLowerCase() === title.toLowerCase() && doc.frontmatter.type === input.type,
    );
    const existing = input.fileName
      ? matches.find((doc) => doc.fileName.normalize() === input.fileName?.normalize())
      : matches.length === 1
        ? matches[0]
        : undefined;
    if (matches.length && !existing) throw new Error("This topic exists. Specify its exact file_name to update.");
    const fileName = existing?.fileName ?? (await newTopicFile(memoryDir, title, input.fileName));
    const filePath = path.join(memoryDir, fileName);
    await writePrivateFile(filePath, `${header}\n\n${content}\n`);
    const docs = await loadMemoryHeaders(input.cwd);
    const saved = docs.find((doc) => doc.fileName.normalize() === fileName.normalize());
    if (!saved) throw new Error("Memory was written but could not be verified.");
    const index = await rewriteEntrypoint(memoryDir, docs);
    const indexed = index.split("\n").includes(buildPointerLine(saved));
    return { filePath, fileName, updatedExisting: !!existing, indexed };
  });
}

export function shouldIgnoreMemory(query: string): boolean {
  const normalized = query.toLowerCase();
  return ["ignore memory", "don't use memory", "do not use memory", "忽略记忆", "不要用记忆", "别用记忆"].some((term) =>
    normalized.includes(term),
  );
}

export function buildMemoryPromptInstructions(): string[] {
  return [
    "Use memory only for information that will be useful in future conversations and cannot be derived directly from the current repo state.",
    "Supported memory types: user, feedback, project, reference.",
    "Only persist information within the user's scope. A correction limited to this task stays in the conversation.",
    "To save, use MemoryWrite when available. Give the Markdown body only. The tool adds frontmatter, maintains MEMORY.md and reports the result. Do not manage its files with shell or workspace tools.",
    "Use the provided index to identify a topic. Reuse its exact name and type to replace the topic, preserving relevant prior details.",
  ];
}
