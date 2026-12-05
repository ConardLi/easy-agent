/**
 * Tool capability declarations, dynamic permission-target extractors, display
 * metadata, MCP hint mapping, and conservative validation.
 *
 * Every built-in tool declares its capabilities and display metadata alongside
 * its definition. Unrecognized, missing, invalid, or conflicting declarations
 * degrade conservatively (treated as side-effecting, non-coordination, blocked
 * in Plan Mode, and rendered with the generic card) and produce structured
 * diagnostics.
 *
 * MCP protocol annotations are mapped as advisory hints only: they never act
 * as an authorization grant and cannot bypass approval or permission rules.
 */

import type { Tool as McpProtocolTool } from "@modelcontextprotocol/sdk/types.js";
import type { Tool } from "./Tool.js";

// ─── Capability & Display Types ──────────────────────────────────────────

export type ToolFileScope = "workspace" | "any";

export type ToolExecCapability = "shell";

/**
 * Syntax of a shell tool's command target. `posix` lets the permission layer
 * parse the command: read-only detection, destructive and high-risk command
 * checks, and command-pattern rules such as `Name(npm install*)`. A shell tool
 * without a declared syntax is treated as opaque: none of those apply and its
 * rules match by tool name only.
 */
export type ToolCommandSyntax = "posix";

export interface ToolNetworkPolicy {
  /** Input key holding a URL whose hostname is used for domain rule matching. */
  readonly urlKey?: string;
  /** Input key holding a bare hostname used for domain rule matching. */
  readonly domainKey?: string;
  /** Whether preapproved documentation hosts are auto-allowed by policy. */
  readonly preapproved?: boolean;
}

export type ToolNetworkCapability = true | ToolNetworkPolicy;

export type ToolPlanModePolicy = boolean | "read_only_command" | "plan_file_only" | "ask";

export interface ToolPermissionTargetsSpec {
  /** Input keys holding file or directory paths targeted by the tool. */
  readonly pathKeys?: readonly string[];
  /** Input key holding a shell command string. */
  readonly commandKey?: string;
  /** Input key holding a URL whose hostname is the network domain target. */
  readonly urlKey?: string;
  /** Input key holding a bare hostname target. */
  readonly domainKey?: string;
  /** Input key holding a named sub-target for parameterized permission rules. */
  readonly ruleTargetKey?: string;
}

export interface ToolPermissionTargets {
  readonly paths: string[];
  readonly command?: string;
  readonly url?: string;
  readonly domain?: string;
  readonly ruleTarget?: string;
}

export interface ToolCapabilityHints {
  readonly source: "mcp";
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
  /** Advisory protocol metadata only; never an authorization grant. */
  readonly authoritative: false;
}

export interface ToolCapabilities {
  /** File read scope. */
  readonly reads?: ToolFileScope;
  /** File write scope. */
  readonly writes?: ToolFileScope;
  /** Shell execution capability. */
  readonly exec?: ToolExecCapability;
  /** Syntax of the shell command target; requires `exec: "shell"`. */
  readonly commandSyntax?: ToolCommandSyntax;
  /** Network access capability. */
  readonly network?: ToolNetworkCapability;
  /** Side effects stay within Easy Agent's own coordination state. */
  readonly coordination?: boolean;
  /** Every call asks for confirmation outside Plan Mode, ahead of rules and read-only status. */
  readonly alwaysAsk?: boolean;
  /** Whether and how this tool may run in Plan Mode. */
  readonly planModeAllowed?: ToolPlanModePolicy;
  /** Declarative mapping from dynamic tool inputs to permission/sandbox targets. */
  readonly targets?: ToolPermissionTargetsSpec;
  /** Advisory protocol hints (e.g. MCP tool annotations). */
  readonly hints?: ToolCapabilityHints;
}

export type ToolRenderKind = "generic" | "terminal" | "diff" | "read" | "search" | "web" | "subagent" | "question";

export interface ToolRenderMetadata {
  readonly kind: ToolRenderKind;
  /** Input field shown as the primary summary in tool cards. */
  readonly summaryKey?: string;
}

export interface ResolvedToolCapabilities {
  readonly reads?: ToolFileScope;
  readonly writes?: ToolFileScope;
  readonly exec?: ToolExecCapability;
  readonly commandSyntax?: ToolCommandSyntax;
  readonly network?: ToolNetworkCapability;
  readonly coordination: boolean;
  readonly alwaysAsk: boolean;
  readonly planModeAllowed: ToolPlanModePolicy;
  readonly targets: ToolPermissionTargetsSpec;
  readonly hints?: ToolCapabilityHints;
}

export type ToolMetadataDiagnosticCode =
  | "missing_capabilities"
  | "invalid_capabilities"
  | "conflicting_capabilities"
  | "missing_render"
  | "invalid_render"
  | "unknown_tool"
  | "mcp_conflicting_hints";

export interface ToolMetadataDiagnostic {
  readonly toolName: string;
  readonly code: ToolMetadataDiagnosticCode;
  readonly field: string;
  readonly message: string;
}

export interface ResolvedToolMetadata {
  readonly toolName: string;
  readonly capabilities: ResolvedToolCapabilities;
  readonly render: ToolRenderMetadata;
  readonly valid: boolean;
  readonly conservativeFallback: boolean;
  readonly diagnostics: readonly ToolMetadataDiagnostic[];
}

// ─── Constants & Conservative Defaults ───────────────────────────────────

export const VALID_FILE_SCOPES: ReadonlySet<string> = new Set<ToolFileScope>(["workspace", "any"]);
export const VALID_PLAN_MODE_POLICIES: ReadonlySet<string> = new Set(["read_only_command", "plan_file_only", "ask"]);
export const VALID_RENDER_KINDS: ReadonlySet<string> = new Set<ToolRenderKind>([
  "generic",
  "terminal",
  "diff",
  "read",
  "search",
  "web",
  "subagent",
  "question",
]);

const KNOWN_CAPABILITY_KEYS = new Set([
  "reads",
  "writes",
  "exec",
  "commandSyntax",
  "network",
  "coordination",
  "alwaysAsk",
  "planModeAllowed",
  "targets",
  "hints",
]);
const KNOWN_NETWORK_KEYS = new Set(["urlKey", "domainKey", "preapproved"]);
const KNOWN_TARGET_KEYS = new Set(["pathKeys", "commandKey", "urlKey", "domainKey", "ruleTargetKey"]);
const KNOWN_RENDER_KEYS = new Set(["kind", "summaryKey"]);

export const DEFAULT_TOOL_RENDER: ToolRenderMetadata = Object.freeze({ kind: "generic" });

/**
 * Conservative capability fallback used whenever a tool is unknown or its
 * declaration is missing, invalid, or contradictory. Never auto-allows as
 * read-only, coordination, or Plan Mode safe.
 */
export const CONSERVATIVE_TOOL_CAPABILITIES: ResolvedToolCapabilities = Object.freeze({
  reads: "any",
  writes: "any",
  network: true,
  coordination: false,
  alwaysAsk: false,
  planModeAllowed: false,
  targets: Object.freeze({}),
});

// ─── Validation Helpers ──────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateRenderMetadata(
  toolName: string,
  raw: unknown,
  diagnostics: ToolMetadataDiagnostic[],
): ToolRenderMetadata {
  if (raw === undefined) {
    diagnostics.push({
      toolName,
      code: "missing_render",
      field: "render",
      message: `Tool "${toolName}" does not declare display metadata; falling back to generic view.`,
    });
    return DEFAULT_TOOL_RENDER;
  }
  if (!isPlainObject(raw)) {
    diagnostics.push({
      toolName,
      code: "invalid_render",
      field: "render",
      message: `Tool "${toolName}" render metadata must be an object; falling back to generic view.`,
    });
    return DEFAULT_TOOL_RENDER;
  }

  let invalid = false;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_RENDER_KEYS.has(key)) {
      invalid = true;
      diagnostics.push({
        toolName,
        code: "invalid_render",
        field: `render.${key}`,
        message: `Tool "${toolName}" has unknown render field "${key}".`,
      });
    }
  }

  if (typeof raw.kind !== "string" || !VALID_RENDER_KINDS.has(raw.kind)) {
    invalid = true;
    diagnostics.push({
      toolName,
      code: "invalid_render",
      field: "render.kind",
      message: `Tool "${toolName}" has unsupported render kind ${JSON.stringify(raw.kind)}; falling back to generic view.`,
    });
  }

  if (raw.summaryKey !== undefined && !isNonEmptyString(raw.summaryKey)) {
    invalid = true;
    diagnostics.push({
      toolName,
      code: "invalid_render",
      field: "render.summaryKey",
      message: `Tool "${toolName}" render.summaryKey must be a non-empty string.`,
    });
  }

  if (invalid) return DEFAULT_TOOL_RENDER;
  return {
    kind: raw.kind as ToolRenderKind,
    ...(raw.summaryKey !== undefined ? { summaryKey: (raw.summaryKey as string).trim() } : {}),
  };
}

/** Display failures fall back independently of capability validation and execution. */
export function resolveToolRenderMetadata(
  tool: Pick<Tool, "name" | "render">,
  diagnostics: ToolMetadataDiagnostic[] = [],
): ToolRenderMetadata {
  try {
    return validateRenderMetadata(tool.name, tool.render, diagnostics);
  } catch {
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_render",
      field: "render",
      message: `Tool "${tool.name}" display metadata could not be read; falling back to generic view.`,
    });
    return DEFAULT_TOOL_RENDER;
  }
}

function validateTargetsSpec(
  toolName: string,
  raw: unknown,
  diagnostics: ToolMetadataDiagnostic[],
): { ok: boolean; value: ToolPermissionTargetsSpec } {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isPlainObject(raw)) {
    diagnostics.push({
      toolName,
      code: "invalid_capabilities",
      field: "capabilities.targets",
      message: `Tool "${toolName}" capabilities.targets must be an object.`,
    });
    return { ok: false, value: {} };
  }

  let ok = true;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_TARGET_KEYS.has(key)) {
      ok = false;
      diagnostics.push({
        toolName,
        code: "invalid_capabilities",
        field: `capabilities.targets.${key}`,
        message: `Tool "${toolName}" has unknown targets field "${key}".`,
      });
    }
  }

  let pathKeys: string[] | undefined;
  if (raw.pathKeys !== undefined) {
    if (!Array.isArray(raw.pathKeys) || raw.pathKeys.length === 0 || !raw.pathKeys.every(isNonEmptyString)) {
      ok = false;
      diagnostics.push({
        toolName,
        code: "invalid_capabilities",
        field: "capabilities.targets.pathKeys",
        message: `Tool "${toolName}" capabilities.targets.pathKeys must be a non-empty array of non-empty strings.`,
      });
    } else {
      pathKeys = raw.pathKeys.map((k) => k.trim());
    }
  }

  for (const field of ["commandKey", "urlKey", "domainKey", "ruleTargetKey"] as const) {
    if (raw[field] !== undefined && !isNonEmptyString(raw[field])) {
      ok = false;
      diagnostics.push({
        toolName,
        code: "invalid_capabilities",
        field: `capabilities.targets.${field}`,
        message: `Tool "${toolName}" capabilities.targets.${field} must be a non-empty string.`,
      });
    }
  }

  if (!ok) return { ok: false, value: {} };
  return {
    ok: true,
    value: {
      ...(pathKeys ? { pathKeys } : {}),
      ...(raw.commandKey !== undefined ? { commandKey: (raw.commandKey as string).trim() } : {}),
      ...(raw.urlKey !== undefined ? { urlKey: (raw.urlKey as string).trim() } : {}),
      ...(raw.domainKey !== undefined ? { domainKey: (raw.domainKey as string).trim() } : {}),
      ...(raw.ruleTargetKey !== undefined ? { ruleTargetKey: (raw.ruleTargetKey as string).trim() } : {}),
    },
  };
}

function validateNetworkCapability(
  toolName: string,
  raw: unknown,
  diagnostics: ToolMetadataDiagnostic[],
): { ok: boolean; value?: ToolNetworkCapability } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === true) return { ok: true, value: true };
  if (!isPlainObject(raw)) {
    diagnostics.push({
      toolName,
      code: "invalid_capabilities",
      field: "capabilities.network",
      message: `Tool "${toolName}" capabilities.network must be true or a policy object.`,
    });
    return { ok: false };
  }

  let ok = true;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_NETWORK_KEYS.has(key)) {
      ok = false;
      diagnostics.push({
        toolName,
        code: "invalid_capabilities",
        field: `capabilities.network.${key}`,
        message: `Tool "${toolName}" has unknown network capability field "${key}".`,
      });
    }
  }

  if (raw.urlKey !== undefined && !isNonEmptyString(raw.urlKey)) {
    ok = false;
    diagnostics.push({
      toolName,
      code: "invalid_capabilities",
      field: "capabilities.network.urlKey",
      message: `Tool "${toolName}" capabilities.network.urlKey must be a non-empty string.`,
    });
  }
  if (raw.domainKey !== undefined && !isNonEmptyString(raw.domainKey)) {
    ok = false;
    diagnostics.push({
      toolName,
      code: "invalid_capabilities",
      field: "capabilities.network.domainKey",
      message: `Tool "${toolName}" capabilities.network.domainKey must be a non-empty string.`,
    });
  }
  if (raw.preapproved !== undefined && typeof raw.preapproved !== "boolean") {
    ok = false;
    diagnostics.push({
      toolName,
      code: "invalid_capabilities",
      field: "capabilities.network.preapproved",
      message: `Tool "${toolName}" capabilities.network.preapproved must be a boolean.`,
    });
  }
  if (raw.urlKey === undefined && raw.domainKey === undefined && raw.preapproved === undefined) {
    ok = false;
    diagnostics.push({
      toolName,
      code: "invalid_capabilities",
      field: "capabilities.network",
      message: `Tool "${toolName}" capabilities.network object must specify urlKey, domainKey, or preapproved.`,
    });
  }

  if (!ok) return { ok: false };
  return {
    ok: true,
    value: {
      ...(raw.urlKey !== undefined ? { urlKey: (raw.urlKey as string).trim() } : {}),
      ...(raw.domainKey !== undefined ? { domainKey: (raw.domainKey as string).trim() } : {}),
      ...(raw.preapproved !== undefined ? { preapproved: raw.preapproved as boolean } : {}),
    },
  };
}

function validateHints(
  toolName: string,
  raw: unknown,
  diagnostics: ToolMetadataDiagnostic[],
): { ok: boolean; conflict: boolean; value?: ToolCapabilityHints } {
  if (raw === undefined) return { ok: true, conflict: false };
  if (!isPlainObject(raw) || raw.source !== "mcp" || raw.authoritative !== false) {
    diagnostics.push({
      toolName,
      code: "invalid_capabilities",
      field: "capabilities.hints",
      message: `Tool "${toolName}" capabilities.hints must be non-authoritative MCP advisory metadata.`,
    });
    return { ok: false, conflict: false };
  }
  for (const field of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== "boolean") {
      diagnostics.push({
        toolName,
        code: "invalid_capabilities",
        field: `capabilities.hints.${field}`,
        message: `Tool "${toolName}" capabilities.hints.${field} must be a boolean.`,
      });
      return { ok: false, conflict: false };
    }
  }
  const hints: ToolCapabilityHints = {
    source: "mcp",
    authoritative: false,
    ...(raw.readOnlyHint !== undefined ? { readOnlyHint: raw.readOnlyHint as boolean } : {}),
    ...(raw.destructiveHint !== undefined ? { destructiveHint: raw.destructiveHint as boolean } : {}),
    ...(raw.idempotentHint !== undefined ? { idempotentHint: raw.idempotentHint as boolean } : {}),
    ...(raw.openWorldHint !== undefined ? { openWorldHint: raw.openWorldHint as boolean } : {}),
  };
  const conflict = hints.readOnlyHint === true && hints.destructiveHint === true;
  if (conflict) {
    diagnostics.push({
      toolName,
      code: "mcp_conflicting_hints",
      field: "capabilities.hints",
      message: `MCP tool "${toolName}" declared both readOnlyHint=true and destructiveHint=true; applying conservative capabilities.`,
    });
  }
  return { ok: true, conflict, value: hints };
}

// ─── Resolution & Validation ─────────────────────────────────────────────

/**
 * Validate and resolve a tool's capabilities and display metadata.
 * Any missing, invalid, or contradictory capability declaration degrades
 * conservatively and records diagnostics.
 */
export function resolveToolMetadata(
  tool: Pick<Tool, "name" | "isReadOnly" | "capabilities" | "render">,
): ResolvedToolMetadata {
  const diagnostics: ToolMetadataDiagnostic[] = [];
  const render = resolveToolRenderMetadata(tool, diagnostics);

  const raw = tool.capabilities as unknown;
  if (raw === undefined) {
    diagnostics.push({
      toolName: tool.name,
      code: "missing_capabilities",
      field: "capabilities",
      message: `Tool "${tool.name}" does not declare capabilities; applying conservative fallback.`,
    });
    return {
      toolName: tool.name,
      capabilities: CONSERVATIVE_TOOL_CAPABILITIES,
      render,
      valid: false,
      conservativeFallback: true,
      diagnostics,
    };
  }

  if (!isPlainObject(raw)) {
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities",
      message: `Tool "${tool.name}" capabilities must be an object; applying conservative fallback.`,
    });
    return {
      toolName: tool.name,
      capabilities: CONSERVATIVE_TOOL_CAPABILITIES,
      render,
      valid: false,
      conservativeFallback: true,
      diagnostics,
    };
  }

  let capabilityError = false;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_CAPABILITY_KEYS.has(key)) {
      capabilityError = true;
      diagnostics.push({
        toolName: tool.name,
        code: "invalid_capabilities",
        field: `capabilities.${key}`,
        message: `Tool "${tool.name}" has unknown capability field "${key}".`,
      });
    }
  }

  if (raw.reads !== undefined && (typeof raw.reads !== "string" || !VALID_FILE_SCOPES.has(raw.reads))) {
    capabilityError = true;
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities.reads",
      message: `Tool "${tool.name}" capabilities.reads must be "workspace" or "any".`,
    });
  }

  if (raw.writes !== undefined && (typeof raw.writes !== "string" || !VALID_FILE_SCOPES.has(raw.writes))) {
    capabilityError = true;
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities.writes",
      message: `Tool "${tool.name}" capabilities.writes must be "workspace" or "any".`,
    });
  }

  if (raw.exec !== undefined && raw.exec !== "shell") {
    capabilityError = true;
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities.exec",
      message: `Tool "${tool.name}" capabilities.exec must be "shell".`,
    });
  }

  if (raw.commandSyntax !== undefined && raw.commandSyntax !== "posix") {
    capabilityError = true;
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities.commandSyntax",
      message: `Tool "${tool.name}" capabilities.commandSyntax must be "posix".`,
    });
  }

  const network = validateNetworkCapability(tool.name, raw.network, diagnostics);
  if (!network.ok) capabilityError = true;

  if (raw.coordination !== undefined && typeof raw.coordination !== "boolean") {
    capabilityError = true;
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities.coordination",
      message: `Tool "${tool.name}" capabilities.coordination must be a boolean.`,
    });
  }

  if (raw.alwaysAsk !== undefined && typeof raw.alwaysAsk !== "boolean") {
    capabilityError = true;
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities.alwaysAsk",
      message: `Tool "${tool.name}" capabilities.alwaysAsk must be a boolean.`,
    });
  }

  if (
    raw.planModeAllowed !== undefined &&
    typeof raw.planModeAllowed !== "boolean" &&
    (typeof raw.planModeAllowed !== "string" || !VALID_PLAN_MODE_POLICIES.has(raw.planModeAllowed))
  ) {
    capabilityError = true;
    diagnostics.push({
      toolName: tool.name,
      code: "invalid_capabilities",
      field: "capabilities.planModeAllowed",
      message: `Tool "${tool.name}" capabilities.planModeAllowed must be a boolean, "read_only_command", "plan_file_only", or "ask".`,
    });
  }

  const targets = validateTargetsSpec(tool.name, raw.targets, diagnostics);
  if (!targets.ok) capabilityError = true;

  const hints = validateHints(tool.name, raw.hints, diagnostics);
  if (!hints.ok || hints.conflict) capabilityError = true;

  if (capabilityError) {
    return {
      toolName: tool.name,
      capabilities: {
        ...CONSERVATIVE_TOOL_CAPABILITIES,
        ...(hints.value ? { hints: hints.value } : {}),
      },
      render,
      valid: false,
      conservativeFallback: true,
      diagnostics,
    };
  }

  const reads = raw.reads as ToolFileScope | undefined;
  const writes = raw.writes as ToolFileScope | undefined;
  const exec = raw.exec as ToolExecCapability | undefined;
  const commandSyntax = raw.commandSyntax as ToolCommandSyntax | undefined;
  const coordination = raw.coordination === true;
  const alwaysAsk = raw.alwaysAsk === true;
  const planModeAllowed: ToolPlanModePolicy = (raw.planModeAllowed as ToolPlanModePolicy | undefined) ?? false;

  // Cross-field consistency checks: conflicts always degrade conservatively.
  let conflict = false;

  if (coordination && (writes !== undefined || exec !== undefined || network.value !== undefined)) {
    conflict = true;
    diagnostics.push({
      toolName: tool.name,
      code: "conflicting_capabilities",
      field: "capabilities.coordination",
      message: `Tool "${tool.name}" cannot combine coordination=true with writes, exec, or network capabilities.`,
    });
  }

  if (commandSyntax !== undefined && exec !== "shell") {
    conflict = true;
    diagnostics.push({
      toolName: tool.name,
      code: "conflicting_capabilities",
      field: "capabilities.commandSyntax",
      message: `Tool "${tool.name}" declares commandSyntax without exec="shell".`,
    });
  }

  if (coordination && alwaysAsk) {
    conflict = true;
    diagnostics.push({
      toolName: tool.name,
      code: "conflicting_capabilities",
      field: "capabilities.alwaysAsk",
      message: `Tool "${tool.name}" cannot combine coordination=true with alwaysAsk=true.`,
    });
  }

  if (planModeAllowed === "read_only_command" && exec !== "shell") {
    conflict = true;
    diagnostics.push({
      toolName: tool.name,
      code: "conflicting_capabilities",
      field: "capabilities.planModeAllowed",
      message: `Tool "${tool.name}" declares planModeAllowed="read_only_command" without exec="shell".`,
    });
  }

  if (planModeAllowed === "plan_file_only" && writes === undefined) {
    conflict = true;
    diagnostics.push({
      toolName: tool.name,
      code: "conflicting_capabilities",
      field: "capabilities.planModeAllowed",
      message: `Tool "${tool.name}" declares planModeAllowed="plan_file_only" without a writes capability.`,
    });
  }

  if (planModeAllowed === true && (writes !== undefined || exec !== undefined)) {
    conflict = true;
    diagnostics.push({
      toolName: tool.name,
      code: "conflicting_capabilities",
      field: "capabilities.planModeAllowed",
      message: `Tool "${tool.name}" cannot declare unconditional planModeAllowed=true alongside writes or exec.`,
    });
  }

  if (tool.isReadOnly() && (writes !== undefined || exec !== undefined)) {
    conflict = true;
    diagnostics.push({
      toolName: tool.name,
      code: "conflicting_capabilities",
      field: "capabilities",
      message: `Tool "${tool.name}" reports isReadOnly()=true while declaring writes or exec capabilities.`,
    });
  }

  if (conflict) {
    return {
      toolName: tool.name,
      capabilities: {
        ...CONSERVATIVE_TOOL_CAPABILITIES,
        ...(hints.value ? { hints: hints.value } : {}),
      },
      render,
      valid: false,
      conservativeFallback: true,
      diagnostics,
    };
  }

  const mergedTargets: ToolPermissionTargetsSpec = {
    ...targets.value,
    ...(exec === "shell" && !targets.value.commandKey ? { commandKey: "command" } : {}),
    ...(network.value && network.value !== true && network.value.urlKey && !targets.value.urlKey
      ? { urlKey: network.value.urlKey }
      : {}),
    ...(network.value && network.value !== true && network.value.domainKey && !targets.value.domainKey
      ? { domainKey: network.value.domainKey }
      : {}),
  };

  return {
    toolName: tool.name,
    capabilities: {
      ...(reads !== undefined ? { reads } : {}),
      ...(writes !== undefined ? { writes } : {}),
      ...(exec !== undefined ? { exec } : {}),
      ...(commandSyntax !== undefined ? { commandSyntax } : {}),
      ...(network.value !== undefined ? { network: network.value } : {}),
      coordination,
      alwaysAsk,
      planModeAllowed,
      targets: mergedTargets,
      ...(hints.value ? { hints: hints.value } : {}),
    },
    render,
    valid: diagnostics.length === 0,
    conservativeFallback: false,
    diagnostics,
  };
}

/**
 * Look up and resolve metadata for a tool name against a tool list.
 * Unknown tools receive conservative capabilities and an `unknown_tool` diagnostic.
 */
export function resolveToolMetadataByName(toolName: string, tools: readonly Tool[]): ResolvedToolMetadata {
  const tool = tools.find((candidate) => candidate.name === toolName);
  if (!tool) {
    return {
      toolName,
      capabilities: CONSERVATIVE_TOOL_CAPABILITIES,
      render: DEFAULT_TOOL_RENDER,
      valid: false,
      conservativeFallback: true,
      diagnostics: [
        {
          toolName,
          code: "unknown_tool",
          field: "tool",
          message: `Tool "${toolName}" is not registered; applying conservative capabilities.`,
        },
      ],
    };
  }
  return resolveToolMetadata(tool);
}

// ─── MCP Hint Mapping ────────────────────────────────────────────────────

/**
 * Derive advisory capabilities from MCP tool annotations.
 *
 * Protocol hints are never treated as an authorization grant:
 * - `planModeAllowed` stays `false` and `coordination` stays `false` regardless
 *   of hints so MCP tools never bypass approval or permission rules.
 * - Conflicting hints (`readOnlyHint: true` + `destructiveHint: true`) keep
 *   conservative `writes: "any"` and emit an `mcp_conflicting_hints` diagnostic
 *   during resolution.
 * - Missing `openWorldHint` defaults conservatively to `network: true` per MCP
 *   tool annotation semantics.
 */
export function capabilitiesFromMcpAnnotations(annotations?: McpProtocolTool["annotations"]): ToolCapabilities {
  const readOnlyHint = typeof annotations?.readOnlyHint === "boolean" ? annotations.readOnlyHint : undefined;
  const destructiveHint = typeof annotations?.destructiveHint === "boolean" ? annotations.destructiveHint : undefined;
  const idempotentHint = typeof annotations?.idempotentHint === "boolean" ? annotations.idempotentHint : undefined;
  const openWorldHint = typeof annotations?.openWorldHint === "boolean" ? annotations.openWorldHint : undefined;

  const hints: ToolCapabilityHints = {
    source: "mcp",
    authoritative: false,
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(destructiveHint !== undefined ? { destructiveHint } : {}),
    ...(idempotentHint !== undefined ? { idempotentHint } : {}),
    ...(openWorldHint !== undefined ? { openWorldHint } : {}),
  };

  const conflictingReadOnly = readOnlyHint === true && destructiveHint === true;
  const advisoryReadOnly = readOnlyHint === true && !conflictingReadOnly;
  const mayReachNetwork = openWorldHint !== false;

  return {
    reads: "any",
    ...(!advisoryReadOnly ? { writes: "any" as const } : {}),
    ...(mayReachNetwork ? { network: true as const } : {}),
    coordination: false,
    planModeAllowed: false,
    hints,
  };
}

// ─── Dynamic Target Extraction ───────────────────────────────────────────

function extractHostname(rawUrl: string): string | undefined {
  try {
    const hostname = new URL(rawUrl).hostname.trim().toLowerCase();
    return hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract dynamic permission and sandbox targets (paths, shell command,
 * URL/domain, or parameterized rule target) from a tool invocation's input
 * according to the tool's validated metadata.
 */
export function extractToolPermissionTargets(
  toolOrMetadata: Pick<Tool, "name" | "isReadOnly" | "capabilities" | "render"> | ResolvedToolMetadata,
  input: Record<string, unknown>,
): ToolPermissionTargets {
  const metadata = "conservativeFallback" in toolOrMetadata ? toolOrMetadata : resolveToolMetadata(toolOrMetadata);
  const spec = metadata.capabilities.targets;

  const paths: string[] = [];
  for (const key of spec.pathKeys ?? []) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      const trimmed = value.trim();
      if (!paths.includes(trimmed)) paths.push(trimmed);
    }
  }

  let command: string | undefined;
  if (spec.commandKey) {
    const raw = input[spec.commandKey];
    if (typeof raw === "string" && raw.trim()) command = raw.trim();
  }

  let url: string | undefined;
  let domain: string | undefined;
  if (spec.urlKey) {
    const raw = input[spec.urlKey];
    if (typeof raw === "string" && raw.trim()) {
      url = raw.trim();
      domain = extractHostname(url);
    }
  }
  if (!domain && spec.domainKey) {
    const raw = input[spec.domainKey];
    if (typeof raw === "string" && raw.trim()) {
      domain = raw.trim().toLowerCase();
    }
  }

  let ruleTarget: string | undefined;
  if (spec.ruleTargetKey) {
    const raw = input[spec.ruleTargetKey];
    if (typeof raw === "string" && raw.trim()) ruleTarget = raw.trim();
  }

  return {
    paths,
    ...(command !== undefined ? { command } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(ruleTarget !== undefined ? { ruleTarget } : {}),
  };
}
