import type { ResolvedToolCapabilities } from "../tools/capabilities.js";
import type { BashReadOnlyAnalysis } from "../tools/bashReadOnlyAnalysis.js";
import { builtinPermissionRuleTarget, isDangerousBashCommand, type PermissionRuleTarget } from "./rules.js";
import type { PermissionRequest } from "./types.js";

function summarizeInput(input: Record<string, unknown>): string {
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .slice(0, 3)
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      const compact = (text ?? "").replace(/\s+/g, " ").trim();
      return `${key}=${compact.length > 80 ? `${compact.slice(0, 77)}...` : compact}`;
    });

  return entries.length > 0 ? entries.join(", ") : "No arguments";
}

export function summarizePermissionRequest(
  toolName: string,
  input: Record<string, unknown>,
  target: PermissionRuleTarget = builtinPermissionRuleTarget(toolName, input),
): string {
  if (target.kind === "command") {
    return target.command ? `command=${target.command}` : "command=<empty>";
  }
  if (target.kind === "domain" && target.urlKey) {
    const url = input[target.urlKey];
    return typeof url === "string" ? `url=${url}` : "url=<empty>";
  }
  return summarizeInput(input);
}

export function buildPermissionRuleHint(
  toolName: string,
  input: Record<string, unknown>,
  target: PermissionRuleTarget = builtinPermissionRuleTarget(toolName, input),
): string {
  if (target.kind === "command") {
    // This legacy field is only a display hint. Never synthesize a broad
    // first-word rule from an assignment, interpreter or compound command.
    return target.command ? `${toolName}(${target.command})` : toolName;
  }
  if (target.kind === "named") {
    return target.value ? `${toolName}(${target.value})` : toolName;
  }
  if (target.kind === "domain") {
    return target.host ? `${toolName}(domain:${target.host})` : toolName;
  }
  return toolName;
}

/** The parts of a tool call the permission request describes. */
export interface PermissionRequestSubject {
  toolName: string;
  input: Record<string, unknown>;
  capabilities: ResolvedToolCapabilities;
  ruleTarget: PermissionRuleTarget;
  shell?: { command: string; analysis: BashReadOnlyAnalysis };
  readOnlyTool: boolean;
}

export function getRiskLabel(subject: PermissionRequestSubject): string {
  if (subject.shell) {
    if (isDangerousBashCommand(subject.shell.command)) {
      return "High risk: destructive shell command detected";
    }
    if (subject.shell.analysis.isReadOnly) {
      return "Low risk: read-only shell command";
    }
    return "Medium risk: shell command may change files or git state";
  }

  if (subject.readOnlyTool) {
    return "Low risk: read-only tool";
  }

  if (subject.capabilities.writes === "workspace" && subject.capabilities.targets.pathKeys?.length) {
    return "Medium risk: writes files in the workspace";
  }

  return "Medium risk: operation may change local state";
}

export function buildPermissionRequest(subject: PermissionRequestSubject): PermissionRequest {
  return {
    toolName: subject.toolName,
    input: subject.input,
    summary: summarizePermissionRequest(subject.toolName, subject.input, subject.ruleTarget),
    risk: getRiskLabel(subject),
    ruleHint: buildPermissionRuleHint(subject.toolName, subject.input, subject.ruleTarget),
  };
}

/** Request for a call whose capabilities could not be resolved; describes it by name and input only. */
export function buildFallbackPermissionRequest(toolName: string, input: Record<string, unknown>): PermissionRequest {
  return {
    toolName,
    input,
    summary: summarizeInput(input),
    risk: "Medium risk: operation may change local state",
    ruleHint: toolName,
  };
}
