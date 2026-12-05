/** Build the effective OS sandbox profile from settings, permission rules, and mandatory paths. */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  getEasyAgentPath,
  getLocalSettingsPath,
  getProjectEasyAgentDir,
  getProjectSettingsPath,
  getUserSettingsPath,
} from "../utils/paths.js";
import type { ResolvedSandboxSettings } from "./settings.js";
import type { SandboxProfile } from "./types.js";
import type { Tool } from "../tools/Tool.js";
import { resolveToolMetadata } from "../tools/capabilities.js";

/**
 * macOS sandbox-exec evaluates rules using CANONICAL paths (after
 * symlink resolution). E.g. `/var/folders/.../T` is actually
 * `/private/var/folders/.../T`, and the subpath rule must use the
 * `/private/...` form for the match to succeed.
 *
 * We canonicalize every path that ends up in the profile. If the
 * path doesn't exist yet (e.g. user added `/foo/bar` to allowWrite
 * proactively), we fall back to the original — the sandbox will
 * accept it as-is for paths that don't exist.
 */
function canonicalize(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export interface PermissionRules {
  allow: string[];
  deny: string[];
}

const PERMISSION_RULE_RE = /^([A-Za-z][A-Za-z0-9_-]*)\(([^)]*)\)$/;

interface ParsedRule {
  toolName: string;
  ruleContent: string;
}

function parseRule(rule: string): ParsedRule | null {
  const m = rule.match(PERMISSION_RULE_RE);
  if (!m) return null;
  const toolName = m[1]!.trim();
  const ruleContent = m[2]!.trim();
  if (!toolName || !ruleContent) return null;
  return { toolName, ruleContent };
}

/** Strip a trailing glob suffix so OS backends receive a path prefix. */
function stripGlobSuffix(p: string): string {
  return p.replace(/[\\/]?\*+$/g, "").replace(/[\\/]$/, "") || p;
}

function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) {
    return path.join(os.homedir(), p.slice(p === "~" ? 1 : 2));
  }
  return p;
}

function resolveRulePath(value: string, cwd: string): string {
  const expanded = expandHome(value);
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return path.resolve(cwd, expanded);
}

/**
 * Hard-coded paths that ALWAYS deny-write, regardless of user settings.
 * These are the "self-modification" attack surfaces — if a sandboxed
 * command can rewrite settings.json or the skill files, the model can
 * exfiltrate by editing its own runtime config and waiting for the
 * next session.
 *
 */
function getCriticalDenyPaths(cwd: string): string[] {
  const denies = [
    getUserSettingsPath(),
    getProjectSettingsPath(cwd),
    getLocalSettingsPath(cwd),
    path.join(cwd, ".mcp.json"),
    path.join(cwd, ".env"),
    path.join(getProjectEasyAgentDir(cwd), "skills"),
    path.join(getProjectEasyAgentDir(cwd), "agents"),
    path.join(getProjectEasyAgentDir(cwd), "commands"),
    getEasyAgentPath("skills"),
    path.join(cwd, "AGENTS.md"),
    path.join(cwd, "AGENT.md"),
    getEasyAgentPath("AGENT.md"),
  ];
  return Array.from(new Set(denies));
}

// System paths we always deny writes to. We deliberately do NOT
// include `/var` or `/private/var` here even though they're "system":
// macOS's tmpdir lives inside /private/var/folders/.../T, and a broad
// `/private/var` deny rule would override our tmpdir allow (SBPL is
// last-match-wins). The remaining paths (`/etc`, `/usr`, plus their
// `/private/...` realpath siblings) are SIP-protected anyway, so the
// explicit deny here is mostly defense-in-depth + documentation.
const SYSTEM_DENY_PATHS_RAW = ["/etc", "/usr", "/private/etc"];

export function buildSandboxProfile(params: {
  cwd: string;
  settings: ResolvedSandboxSettings;
  permissions: PermissionRules;
  /** Runtime tool declarations; only file targets contribute filesystem rules. */
  tools?: readonly Tool[];
}): SandboxProfile {
  const { cwd, settings, permissions } = params;
  const fileRuleAccess = (name: string): "read" | "write" | undefined => {
    const tool = params.tools?.find((candidate) => candidate.name === name);
    if (tool) {
      const metadata = resolveToolMetadata(tool);
      const caps = metadata.capabilities;
      if (metadata.conservativeFallback || caps.exec || !caps.targets.pathKeys?.length) return undefined;
      if (caps.targets.ruleTargetKey || caps.targets.urlKey || caps.targets.domainKey) return undefined;
      return caps.writes ? "write" : caps.reads ? "read" : undefined;
    }
    // Direct callers without a registry retain the established rule forms.
    if (name === "Edit" || name === "Write") return "write";
    if (name === "Read") return "read";
    return undefined;
  };

  // 1. Filesystem writable seed: always cwd + tmpdir.
  const allowWrite = new Set<string>([
    canonicalize(path.resolve(cwd)),
    canonicalize(os.tmpdir()),
    canonicalize(path.join(os.tmpdir(), "easy-agent")),
  ]);

  const denyWrite = new Set<string>(SYSTEM_DENY_PATHS_RAW.map(canonicalize));
  for (const p of getCriticalDenyPaths(cwd)) denyWrite.add(canonicalize(p));

  const allowRead = new Set<string>();
  const denyRead = new Set<string>();

  // 2. Filesystem from sandbox.filesystem.* settings (verbatim).
  for (const p of settings.filesystem.allowWrite) {
    allowWrite.add(canonicalize(resolveRulePath(p, cwd)));
  }
  for (const p of settings.filesystem.denyWrite) {
    denyWrite.add(canonicalize(resolveRulePath(p, cwd)));
  }
  for (const p of settings.filesystem.allowRead) {
    allowRead.add(canonicalize(resolveRulePath(p, cwd)));
  }
  for (const p of settings.filesystem.denyRead) {
    denyRead.add(canonicalize(resolveRulePath(p, cwd)));
  }

  // 3. Network from sandbox.network.*
  const allowedDomains = new Set<string>(settings.network.allowedDomains);
  const deniedDomains = new Set<string>(settings.network.deniedDomains);

  // Filesystem permission rules contribute to the OS boundary. Network rules
  // remain explicit sandbox settings so a WebFetch approval cannot
  // accidentally turn Bash networking into a restrictive allowlist.
  for (const rule of permissions.allow) {
    const parsed = parseRule(rule);
    if (!parsed) continue;
    if (fileRuleAccess(parsed.toolName) === "write") {
      const p = canonicalize(stripGlobSuffix(resolveRulePath(parsed.ruleContent, cwd)));
      allowWrite.add(p);
    } else if (fileRuleAccess(parsed.toolName) === "read") {
      const p = canonicalize(stripGlobSuffix(resolveRulePath(parsed.ruleContent, cwd)));
      allowRead.add(p);
    }
  }

  for (const rule of permissions.deny) {
    const parsed = parseRule(rule);
    if (!parsed) continue;
    if (fileRuleAccess(parsed.toolName) === "write") {
      const p = canonicalize(stripGlobSuffix(resolveRulePath(parsed.ruleContent, cwd)));
      denyWrite.add(p);
    } else if (fileRuleAccess(parsed.toolName) === "read") {
      const p = canonicalize(stripGlobSuffix(resolveRulePath(parsed.ruleContent, cwd)));
      denyRead.add(p);
    }
  }

  return {
    filesystem: {
      allowWrite: Array.from(allowWrite),
      denyWrite: Array.from(denyWrite),
      allowRead: Array.from(allowRead),
      denyRead: Array.from(denyRead),
    },
    network: {
      allowedDomains: Array.from(allowedDomains),
      deniedDomains: Array.from(deniedDomains),
      allowUnixSockets: settings.network.allowUnixSockets,
      allowAllUnixSockets: settings.network.allowAllUnixSockets,
      allowLocalBinding: settings.network.allowLocalBinding,
    },
  };
}
