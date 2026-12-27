import { harnessFor } from "../harness/active.js";
import path from "node:path";
import { resolveSafePath, resolveWorkspacePathForWrite } from "../tools/pathUtils.js";
import type { PermissionContext } from "./context.js";
import type { PermissionMatchedRule } from "./types.js";
import { harnessValue } from "../harness/resolve.js";
import { extractToolPermissionTargets, type ResolvedToolMetadata } from "../tools/capabilities.js";
import type { PermissionMode, PermissionSettings } from "./types.js";

/**
 * What the parenthesized part of a rule (`Name(pattern)`) is matched against
 * for one tool call. It follows the tool's declared capabilities: a command
 * for a shell tool with POSIX syntax, a host for a tool with a URL or domain
 * target, a name for a tool with a named rule target. Any other tool is
 * matched by name alone and no parenthesized rule applies to it.
 */
export type PermissionRuleTarget =
  | { kind: "command"; command: string }
  | { kind: "domain"; host: string; urlKey?: string }
  | { kind: "named"; value: string }
  | { kind: "tool" };

/** Rule target of a tool call, from the tool's resolved capability declaration. */
export function permissionRuleTargetFor(
  metadata: ResolvedToolMetadata,
  input: Record<string, unknown>,
): PermissionRuleTarget {
  const { commandSyntax, targets: spec } = metadata.capabilities;
  const targets = extractToolPermissionTargets(metadata, input);
  if (commandSyntax === "posix") return { kind: "command", command: targets.command ?? "" };
  if (spec.urlKey || spec.domainKey) {
    return { kind: "domain", host: targets.domain ?? "", ...(spec.urlKey ? { urlKey: spec.urlKey } : {}) };
  }
  if (spec.ruleTargetKey) return { kind: "named", value: targets.ruleTarget ?? "" };
  return { kind: "tool" };
}

/**
 * Rule target for callers that hold a tool name but no tool: the rule forms
 * of the built-in tools (`Bash(<command>)`, `WebFetch(domain:<host>)`,
 * `Skill(<name>)`). `checkPermission` derives the target from the tool's
 * capabilities instead.
 */
export function builtinPermissionRuleTarget(toolName: string, input: Record<string, unknown>): PermissionRuleTarget {
  if (toolName === "Bash") return { kind: "command", command: extractBashCommand(input) };
  if (toolName === "WebFetch") return { kind: "domain", host: extractUrlHost(input), urlKey: "url" };
  if (toolName === "Skill") return { kind: "named", value: extractSkillName(input) };
  return { kind: "tool" };
}

// Auto Mode hard-deny blacklist — commands that are NEVER safe to auto-run.
// These are blocked outright without spending a classifier call (and serve as
// a safety floor even if the classifier would have erred). Narrower than
// `DANGEROUS_BASH_PREFIXES` (which only triggers "ask" in default mode):
// commands like `git push` / `mv` / `chmod` are NOT hard-denied — they go to
// the classifier, which weighs them against user intent.
const AUTO_HARD_DENY_BASH_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i, // rm -rf / rm -fr (recursive force)
  /\b(curl|wget|fetch)\b[^|]*\|\s*(sudo\s+)?(bash|sh|zsh|python[0-9.]*|node|perl|ruby)\b/i, // pipe remote → shell
  /\bsudo\b/i, // privilege escalation
  /\bsu\s+-?\b/i,
  /\bdd\b[^|]*\bof=\/dev\//i, // overwrite a block device
  /\bmkfs(\.\w+)?\b/i, // format a filesystem
  /\bfdisk\b/i,
  />\s*\/dev\/(sd|disk|nvme|hd)/i, // redirect into a raw disk
  /:\(\)\s*\{\s*:\s*\|\s*:&\s*\}\s*;\s*:/, // fork bomb
];

export function isHardDeniedBashCommand(command: string): boolean {
  const normalized = command.replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  return AUTO_HARD_DENY_BASH_PATTERNS.some((re) => re.test(normalized));
}

const DANGEROUS_BASH_PREFIXES = [
  "rm ",
  "sudo ",
  "chmod ",
  "chown ",
  "mv ",
  "dd ",
  "mkfs",
  "shutdown",
  "reboot",
  "init 0",
  "init 6",
  "git push",
  "git reset --hard",
  "git clean -fd",
];

export function isDangerousBashCommand(command: string): boolean {
  const normalized = command.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return false;
  return DANGEROUS_BASH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * The Agent's permission settings (`permissions.allow`, `permissions.deny`,
 * `permissions.mode`) for `cwd`, from the settings files as they are now.
 *
 *   - `allow` / `deny`  → concatenated across the Agent's spec and every
 *     settings source then de-duplicated. Project and local `allow` rules
 *     apply only in a trusted workspace; `deny` rules apply everywhere.
 *   - `mode`            → SECURITY-SENSITIVE. `auto` mode disables every
 *     confirmation prompt, so it must NOT be settable from a committed/checked
 *     in project (or local) settings file — otherwise a hostile repo could
 *     ship `{"mode":"auto"}` and silently bypass all permission checks. We
 *     therefore read `mode` only from non-project/local sources (user / flag /
 *     policy), later source winning.
 *
 * A malformed settings file degrades to "ignored" rather than throwing:
 * dropping a source can only REMOVE allow rules (fail-closed → more prompts,
 * never fewer), so it is safe. The malformed file is reported separately via
 * `loadSettingsDiagnostics` so the user still sees a notice.
 */
export async function loadPermissionSettings(cwd: string): Promise<PermissionSettings> {
  const resolved = await harnessFor(cwd, { current: true });
  return {
    allow: [...harnessValue<string[]>(resolved, "permissions.allow")],
    deny: [...harnessValue<string[]>(resolved, "permissions.deny")],
    mode: harnessValue<PermissionMode>(resolved, "permissions.mode"),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wildcardToRegExp(pattern: string): RegExp {
  const source = pattern.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${source}$`, "i");
}

export function extractBashCommand(input: Record<string, unknown>): string {
  return typeof input.command === "string" ? input.command.trim() : "";
}

export function extractSkillName(input: Record<string, unknown>): string {
  return typeof input.skill === "string" ? input.skill.trim() : "";
}

/** Extract the hostname from a WebFetch tool input's `url` field. */
export function extractUrlHost(input: Record<string, unknown>): string {
  if (typeof input.url !== "string") return "";
  try {
    return new URL(input.url).hostname;
  } catch {
    return "";
  }
}

export function matchesPermissionRule(
  rule: string,
  toolName: string,
  input: Record<string, unknown>,
  target: PermissionRuleTarget = builtinPermissionRuleTarget(toolName, input),
): boolean {
  const normalizedRule = rule.trim();
  if (!normalizedRule) return false;
  if (normalizedRule === toolName) return true;

  // Wildcard match for MCP tool names: `mcp__github__*` matches every tool
  // exposed by the github MCP server. Fully qualified `mcp__server__tool`
  // names avoid collisions with built-in tool names, and a trailing `*`
  // supports whole-server allow/deny.
  if (normalizedRule.startsWith("mcp__") && normalizedRule.includes("*")) {
    return wildcardToRegExp(normalizedRule).test(toolName);
  }

  const match = normalizedRule.match(/^([A-Za-z][A-Za-z0-9_-]*)\((.*)\)$/);
  if (!match) return false;

  const [, ruleToolName, pattern] = match;
  if (ruleToolName !== toolName) return false;

  if (target.kind === "command") {
    return wildcardToRegExp(pattern.trim()).test(target.command);
  }

  // Domain rules: `WebFetch(domain:example.com)` matches that host and any
  // subdomain. A bare
  // `WebFetch(example.com)` form is also accepted for convenience.
  if (target.kind === "domain") {
    const host = target.host;
    if (!host) return false;
    const trimmed = pattern.trim();
    const domain = trimmed.startsWith("domain:") ? trimmed.slice("domain:".length).trim() : trimmed;
    if (!domain) return false;
    if (domain.includes("*")) return wildcardToRegExp(domain).test(host);
    return host === domain || host.endsWith(`.${domain}`);
  }

  // Named rules: `Skill(my-skill)` exact, `Skill(review:*)` prefix-glob.
  // The argument is the skill `name` (NOT the dirname or any args).
  if (target.kind === "named") {
    const name = target.value;
    if (!name) return false;
    const trimmedPattern = pattern.trim();
    if (trimmedPattern.includes("*")) {
      return wildcardToRegExp(trimmedPattern).test(name);
    }
    return trimmedPattern === name;
  }

  return false;
}

export function matchesAnyRule(
  rules: string[],
  toolName: string,
  input: Record<string, unknown>,
  target?: PermissionRuleTarget,
): boolean {
  return rules.some((rule) => matchesPermissionRule(rule, toolName, input, target));
}

export function findFirstMatchingRule(
  rules: string[],
  toolName: string,
  input: Record<string, unknown>,
  target?: PermissionRuleTarget,
): string | undefined {
  return rules.find((rule) => matchesPermissionRule(rule, toolName, input, target));
}

/** A file deny addresses any declared path. Never turn path patterns into grants. */
export async function deniedFileRule(context: PermissionContext): Promise<PermissionMatchedRule | undefined> {
  if (context.ruleTarget.kind !== "tool" || !context.targets.paths.length || context.capabilities.exec) return;
  const cwd = context.params.cwd;
  const prefix = context.tool.name + "(";
  const normalized = async (value: string) => {
    const absolute = resolveSafePath(value, cwd);
    // A new file under a symlinked parent can fail the write resolver's
    // dangling-link check. Match that parent separately for deny rules only.
    for (let candidate = absolute; ; candidate = path.dirname(candidate)) {
      try {
        const { resolvedPath } = await resolveWorkspacePathForWrite(candidate, cwd);
        return [absolute, path.resolve(resolvedPath, path.relative(candidate, absolute))];
      } catch {
        if (path.dirname(candidate) === candidate) return [absolute];
      }
    }
  };
  let targets: string[] | undefined;
  for (const source of ["session", "settings"] as const) {
    const rules = source === "session" ? context.sessionRules.deny : context.settings.deny;
    for (const rule of rules) {
      const trimmed = rule.trim();
      if (!trimmed.startsWith(prefix) || !trimmed.endsWith(")")) continue;
      const value = trimmed.slice(prefix.length, -1).trim();
      if (!value) continue;
      targets ??= (await Promise.all(context.targets.paths.map(normalized))).flat();
      const patterns = await normalized(value);
      for (const pattern of patterns) {
        const match = wildcardToRegExp(pattern);
        if (targets.some((target) => match.test(target) || target.startsWith(pattern + path.sep)))
          return { rule, list: "deny", source };
      }
    }
  }
  return;
}
