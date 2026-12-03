import type { Tool } from "../tools/Tool.js";
import type { BashReadOnlyAnalysis } from "../tools/bashReadOnlyAnalysis.js";
import { extractBashCommand, extractSkillName, extractUrlHost, isDangerousBashCommand } from "./rules.js";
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

export function summarizePermissionRequest(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "Bash") {
    const command = extractBashCommand(input);
    return command ? `command=${command}` : "command=<empty>";
  }
  if (toolName === "WebFetch") {
    return typeof input.url === "string" ? `url=${input.url}` : "url=<empty>";
  }
  return summarizeInput(input);
}

export function buildPermissionRuleHint(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "Bash") {
    const command = extractBashCommand(input);
    const firstToken = command.split(/\s+/)[0];
    return firstToken ? `Bash(${firstToken} *)` : "Bash";
  }
  if (toolName === "Skill") {
    const skillName = extractSkillName(input);
    return skillName ? `Skill(${skillName})` : "Skill";
  }
  if (toolName === "WebFetch") {
    const host = extractUrlHost(input);
    return host ? `WebFetch(domain:${host})` : "WebFetch";
  }
  return toolName;
}

export function getRiskLabel(tool: Tool, input: Record<string, unknown>, bashAnalysis?: BashReadOnlyAnalysis): string {
  if (tool.name === "Bash") {
    const command = extractBashCommand(input);
    if (isDangerousBashCommand(command)) {
      return "High risk: destructive shell command detected";
    }
    if (bashAnalysis?.isReadOnly) {
      return "Low risk: read-only shell command";
    }
    return "Medium risk: shell command may change files or git state";
  }

  if (tool.isReadOnly()) {
    return "Low risk: read-only tool";
  }

  if (tool.name === "Write" || tool.name === "Edit" || tool.name === "MultiEdit") {
    return "Medium risk: writes files in the workspace";
  }

  return "Medium risk: operation may change local state";
}

export function buildPermissionRequest(
  tool: Tool,
  input: Record<string, unknown>,
  bashAnalysis?: BashReadOnlyAnalysis,
): PermissionRequest {
  return {
    toolName: tool.name,
    input,
    summary: summarizePermissionRequest(tool.name, input),
    risk: getRiskLabel(tool, input, bashAnalysis),
    ruleHint: buildPermissionRuleHint(tool.name, input),
  };
}
