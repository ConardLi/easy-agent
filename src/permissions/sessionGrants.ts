import { randomUUID } from "node:crypto";
import path from "node:path";
import { analyzeBashCommand } from "../tools/bashReadOnlyAnalysis.js";
import { resolveWorkspacePathForWrite } from "../tools/pathUtils.js";
import type { PermissionContext } from "./context.js";
import type { PermissionGrant } from "./types.js";

type Candidate = Omit<PermissionGrant, "id">;

/** These entries never become glob rules, sandbox exceptions or classifier hints. */
export class SessionGrants {
  readonly #entries = new Map<string, PermissionGrant>();
  constructor(private readonly changed: (entries: PermissionGrant[]) => void) {}

  list(): PermissionGrant[] {
    return Array.from(this.#entries.values(), (value) => ({ ...value }));
  }

  matchingId(candidate: Candidate): string | undefined {
    for (const entry of this.#entries.values()) {
      if (entry.toolName === candidate.toolName && entry.cwd === candidate.cwd && entry.target === candidate.target)
        return entry.id;
    }
    return;
  }

  remember(candidate: Candidate): void {
    if (this.matchingId(candidate)) return;
    const id = randomUUID();
    this.#entries.set(id, { ...candidate, id });
    this.changed(this.list());
  }

  revoke(id: string): boolean {
    if (!this.#entries.delete(id)) return false;
    this.changed(this.list());
    return true;
  }

  clear(): void {
    if (!this.#entries.size) return;
    this.#entries.clear();
    this.changed([]);
  }
}

/**
 * Normalize whitespace only for a single simple command. Never reinterpret
 * quotes, expansions, redirect targets, wildcard characters or shell lists.
 * A line continuation outside quotes is equivalent to deleting both bytes.
 */
function commandTarget(input: Record<string, unknown>): string | undefined {
  if (typeof input.command !== "string" || input.dangerouslyDisableSandbox || input.run_in_background) return;
  const plain = input.command.replace(/\\\n/g, "");
  if (plain.length > 512 || /[^A-Za-z0-9_./:@%+=,\x20\t-]/.test(plain)) return;
  const target = plain.trim().replace(/[ \t]+/g, " ");
  const words = target.split(" ");
  while (/^(?:LC_ALL|LANG|TZ|NO_COLOR|CI)=[A-Za-z0-9_.+-]+$/.test(words[0] ?? "")) words.shift();
  if (!words.length || words[0]!.includes("=")) return;
  const analysis = analyzeBashCommand(words.join(" "));
  if (analysis.isReadOnly && analysis.commands.length === 1) return target;
  // A single path, no flags, recursive operations or directory changes.
  if (/^(?:mkdir|touch) [A-Za-z0-9_./][A-Za-z0-9_./-]*$/.test(target)) return target;
  return;
}

/** Offered only for operations the same matcher can recognize on the next call. */
export async function sessionGrantFor(context: PermissionContext): Promise<Candidate | undefined> {
  const { params, tool, input, capabilities } = context;
  if (!context.sessionRules.grants || context.mode === "plan" || context.mode === "yolo" || capabilities.alwaysAsk)
    return;
  const toolName = tool.name;
  const cwd = path.resolve(params.cwd);
  if (toolName === "Bash" && context.shell) {
    const target = commandTarget(input);
    return target ? { toolName, target, cwd: path.resolve(params.shellCwd ?? cwd) } : undefined;
  }
  if (toolName === "WebFetch" && typeof input.url === "string" && !capabilities.writes && !capabilities.exec) {
    try {
      const url = new URL(input.url);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
      return { toolName, target: url.origin, cwd };
    } catch {
      return;
    }
  }
  if (["Write", "Edit", "MultiEdit"].includes(toolName) && typeof input.file_path === "string") {
    try {
      const { resolvedPath } = await resolveWorkspacePathForWrite(input.file_path, cwd);
      if (!/[\p{Cc}\p{Cf}]/u.test(resolvedPath)) return { toolName, target: resolvedPath, cwd };
    } catch {
      // The tool itself reports invalid paths. Do not offer to remember one.
    }
  }
}
