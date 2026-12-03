import { harnessFor } from "../harness/active.js";
import { harnessValue } from "../harness/resolve.js";
import type { PermissionMode, PermissionSettings } from "./types.js";

// Read-only tools that are safe to use while planning: the local inspection
// trio plus the read-only web/MCP tools (WebSearch and the MCP resource
// readers). WebFetch is intentionally NOT here — it is gated
// per-domain by resolveWebFetchDecision, which runs before this branch.
export const PLAN_ALLOWED_TOOLS = new Set(["Read", "Grep", "Glob", "WebSearch", "ListMcpResources", "ReadMcpResource"]);

// Coordination-only tools — their side effects are confined to Easy Agent's
// own ~/.easy-agent state directory (planning state, team file + mailbox) and
// never touch the user's workspace. Auto-approved in every mode, including
// Auto Mode (they never reach the classifier).
export const COORDINATION_TOOLS = new Set([
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskGet",
  "TaskList",
  "TeamCreate",
  "TeamDelete",
  "SendMessage",
]);

export function isCoordinationTool(toolName: string): boolean {
  return COORDINATION_TOOLS.has(toolName);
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

export function matchesPermissionRule(rule: string, toolName: string, input: Record<string, unknown>): boolean {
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

  const match = normalizedRule.match(/^([A-Za-z]+)\((.*)\)$/);
  if (!match) return false;

  const [, ruleToolName, pattern] = match;
  if (ruleToolName !== toolName) return false;

  if (toolName === "Bash") {
    const command = extractBashCommand(input);
    return wildcardToRegExp(pattern.trim()).test(command);
  }

  // WebFetch rules: `WebFetch(domain:example.com)` matches that host and any
  // subdomain. A bare
  // `WebFetch(example.com)` form is also accepted for convenience.
  if (toolName === "WebFetch") {
    const host = extractUrlHost(input);
    if (!host) return false;
    const trimmed = pattern.trim();
    const domain = trimmed.startsWith("domain:") ? trimmed.slice("domain:".length).trim() : trimmed;
    if (!domain) return false;
    if (domain.includes("*")) return wildcardToRegExp(domain).test(host);
    return host === domain || host.endsWith(`.${domain}`);
  }

  // Skill rules: `Skill(my-skill)` exact, `Skill(review:*)` prefix-glob.
  // The argument is the skill `name` (NOT the dirname or any args).
  if (toolName === "Skill") {
    const skillName = extractSkillName(input);
    if (!skillName) return false;
    const trimmedPattern = pattern.trim();
    if (trimmedPattern.includes("*")) {
      return wildcardToRegExp(trimmedPattern).test(skillName);
    }
    return trimmedPattern === skillName;
  }

  return false;
}

export function matchesAnyRule(rules: string[], toolName: string, input: Record<string, unknown>): boolean {
  return rules.some((rule) => matchesPermissionRule(rule, toolName, input));
}

export function findFirstMatchingRule(
  rules: string[],
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  return rules.find((rule) => matchesPermissionRule(rule, toolName, input));
}
