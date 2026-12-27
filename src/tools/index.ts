/**
 * Tool Registry — Central registry for all available tools.
 *
 * MCP tools are registered at startup via `registerMcpTools()`.
 * Built-in tools live in BUILTIN_TOOLS (compile-time list); MCP tools are
 * collected separately so they can be reset/refreshed independently when
 * the user runs `/mcp reconnect`.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { pluginMcpOffByAgent, pluginOffByAgent } from "../harness/resources.js";
import type { Tool } from "./Tool.js";
import { toolToApiParam } from "./Tool.js";
import { hasValidToolInputSchema } from "./inputValidation.js";
import { modelInfoTool, connectModelTool } from "./modelTools.js";
import { bashTool } from "./bashTool.js";
import { bashOutputTool, killBashTool } from "./backgroundShellTools.js";
import { fileEditTool } from "./fileEditTool.js";
import { multiEditTool } from "./multiEditTool.js";
import { fileReadTool } from "./fileReadTool.js";
import { fileWriteTool } from "./fileWriteTool.js";
import { globTool } from "./globTool.js";
import { grepTool } from "./grepTool.js";
import { webFetchTool } from "./webFetchTool.js";
import { webSearchTool } from "./webSearchTool.js";
import { listMcpResourcesTool } from "./listMcpResourcesTool.js";
import { readMcpResourceTool } from "./readMcpResourceTool.js";
import { powerShellTool } from "./powerShellTool.js";
import { memoryWriteTool } from "./memoryWriteTool.js";
import { enterPlanModeTool } from "./enterPlanModeTool.js";
import { exitPlanModeTool } from "./exitPlanModeTool.js";
import { todoWriteTool } from "./todoWriteTool.js";
import { taskCreateTool } from "./taskCreateTool.js";
import { taskUpdateTool } from "./taskUpdateTool.js";
import { taskGetTool } from "./taskGetTool.js";
import { taskListTool } from "./taskListTool.js";
import { skillTool } from "./skillTool.js";
import { askUserQuestionTool } from "./askUserQuestionTool.js";
import { agentTool } from "./agentTool.js";
import { teamCreateTool } from "./teamCreateTool.js";
import { teamDeleteTool } from "./teamDeleteTool.js";
import { sendMessageTool } from "./sendMessageTool.js";
import { toolSearchTool } from "./toolSearchTool.js";
import { lspTool } from "./lspTool.js";
import type { PermissionMode } from "../permissions/permissions.js";
import { activeHarness, harnessOverridden } from "../harness/active.js";
import { getMcpRegistry } from "../services/mcp/registry.js";
import { selectionOffReason } from "../harness/selection.js";
import { defineRuntimeState } from "../state/runtimeScope.js";

const BUILTIN_TOOLS: Tool[] = [
  fileReadTool,
  fileWriteTool,
  fileEditTool,
  multiEditTool,
  globTool,
  grepTool,
  bashTool,
  bashOutputTool,
  killBashTool,
  powerShellTool,
  webFetchTool,
  webSearchTool,
  listMcpResourcesTool,
  readMcpResourceTool,
  memoryWriteTool,
  todoWriteTool,
  taskCreateTool,
  taskUpdateTool,
  taskGetTool,
  taskListTool,
  enterPlanModeTool,
  exitPlanModeTool,
  skillTool,
  askUserQuestionTool,
  agentTool,
  // Agent Teams. The three tools below all gate themselves
  // on isAgentTeamsEnabled() in their `isEnabled()` methods, so when
  // the feature flag is off they're filtered out by `getAllTools()`
  // before the model sees the schema. No prompt-side branching needed.
  teamCreateTool,
  teamDeleteTool,
  sendMessageTool,
  // Always registered so a settings hot reload can enable it. Request shaping
  // drops it when the resolved per-request policy disables ToolSearch.
  toolSearchTool,
  lspTool,
  modelInfoTool,
  connectModelTool,
];
const VALID_BUILTIN_TOOLS = BUILTIN_TOOLS.filter(hasValidToolInputSchema);

const toolState = defineRuntimeState("tools", () => ({
  mcpTools: [] as Tool[],
  sdkTools: [] as Tool[],
  /** Tools from plugin extensions, replaced as a whole when plugins reload. */
  pluginTools: [] as Tool[],
  /** Plugin id of each plugin tool, by tool name. */
  pluginToolOwners: new Map<string, string>(),
}));

/** MCP tool names start with this; no other tool may. */
export const MCP_TOOL_PREFIX = "mcp__";

/**
 * Add the tools an SDK caller defined to this runtime, once, before the
 * workspace loads. A name that a built-in tool or another of these tools
 * already has (in any letter case), or that is reserved for MCP tools, is an
 * error: nothing is registered and no tool is replaced.
 */
export function registerSdkTools(tools: readonly Tool[]): void {
  const state = toolState();
  if (state.sdkTools.length > 0) throw new Error("SDK tools are already registered for this runtime.");
  const problem = toolNameProblems(tools, [])[0];
  if (problem) throw new Error(problem);
  state.sdkTools = [...tools];
}

/**
 * Problems with adding `tools` next to the built-in tools and `existing`: a
 * name reserved for MCP tools, a name another tool has (in any letter case),
 * or an invalid input schema. Empty when they can be added.
 */
export function toolNameProblems(tools: readonly Tool[], existing: readonly Tool[]): string[] {
  const taken = new Map(BUILTIN_TOOLS.map((tool) => [tool.name.toLowerCase(), `the built-in tool "${tool.name}"`]));
  for (const tool of existing) taken.set(tool.name.toLowerCase(), `another registered tool named "${tool.name}"`);
  const problems: string[] = [];
  for (const tool of tools) {
    if (tool.name.startsWith(MCP_TOOL_PREFIX)) {
      problems.push(
        `Tool name "${tool.name}" is reserved: names starting with "${MCP_TOOL_PREFIX}" belong to MCP tools.`,
      );
      continue;
    }
    const owner = taken.get(tool.name.toLowerCase());
    if (owner) {
      problems.push(`Tool name "${tool.name}" conflicts with ${owner}.`);
      continue;
    }
    if (!hasValidToolInputSchema(tool)) {
      problems.push(`Tool "${tool.name}" has an invalid input schema.`);
      continue;
    }
    taken.set(tool.name.toLowerCase(), `another registered tool named "${tool.name}"`);
  }
  return problems;
}

/** The SDK-defined tools of this runtime. */
export function sdkTools(): readonly Tool[] {
  return toolState().sdkTools;
}

/**
 * Replace the tools plugin extensions provide; `owners` maps each name to its
 * plugin id. The caller checks the names with `toolNameProblems` first.
 */
export function setPluginTools(tools: readonly Tool[], owners: ReadonlyMap<string, string>): void {
  const state = toolState();
  state.pluginTools = [...tools];
  state.pluginToolOwners = new Map(owners);
}

/** The plugin whose extensions provide the tool with this name, if one does. */
export function pluginToolOwner(name: string): string | undefined {
  return toolState().pluginToolOwners.get(name);
}

/** Whether an SDK caller defined the tool with this name in this runtime. */
export function isSdkTool(name: string): boolean {
  return toolState().sdkTools.some((tool) => tool.name === name);
}

/**
 * Replace the registry of MCP-provided tools. Called once at startup after
 * connecting to all MCP servers, and again after `/mcp reconnect`.
 */
export function registerMcpTools(tools: Tool[]): void {
  const state = toolState();
  // A server cannot take the name of a tool the SDK caller or a plugin extension defined.
  const sdkNames = new Set([...state.sdkTools, ...state.pluginTools].map((tool) => tool.name.toLowerCase()));
  state.mcpTools = tools.filter((tool) => hasValidToolInputSchema(tool) && !sdkNames.has(tool.name.toLowerCase()));
}

/** Drop the MCP-provided tools — used before re-registering after reconnect. */
export function clearMcpTools(): void {
  toolState().mcpTools = [];
}

/** Tools the session can use: enabled, and kept by the active Agent's `tools.include` and `tools.exclude`. */
export function getAllTools(): Tool[] {
  const harness = activeHarness();
  const kept = getRegisteredTools().filter(
    (tool) =>
      tool.isEnabled() &&
      !selectionOffReason(harness, "tools", tool.name) &&
      !pluginOffByAgent(pluginToolOwner(tool.name), harness),
  );
  if (!harnessOverridden() && !harness.values["plugins.include"]?.value && !harness.values["plugins.exclude"]?.value)
    return kept;
  // Another Agent than the runtime's may leave out a server the runtime connected.
  const leftOut = new Set(
    getMcpRegistry()
      .filter(
        (entry) =>
          selectionOffReason(harness, "mcpServers", entry.connection.name) ||
          pluginMcpOffByAgent(entry.connection.name, harness),
      )
      .flatMap((entry) => entry.tools.map((tool) => tool.name)),
  );
  return leftOut.size > 0 ? kept.filter((tool) => !leftOut.has(tool.name)) : kept;
}

/** Built-in, SDK-defined, plugin-extension, and MCP tools, including the ones `isEnabled()` or the Agent currently turns off. */
export function getRegisteredTools(): Tool[] {
  const state = toolState();
  return [...VALID_BUILTIN_TOOLS, ...state.sdkTools, ...state.pluginTools, ...state.mcpTools];
}

/** A registered tool the active Agent keeps. */
export function findToolByName(name: string): Tool | undefined {
  const tool = getRegisteredTools().find((candidate) => candidate.name === name);
  return tool && !toolOffByAgent(name) ? tool : undefined;
}

/** Why the active Agent leaves out a registered tool, or undefined when it keeps it or no such tool exists. */
export function toolOffByAgent(name: string): string | undefined {
  if (!getRegisteredTools().some((tool) => tool.name === name)) return undefined;
  const server = getMcpRegistry().find((entry) => entry.tools.some((tool) => tool.name === name));
  return (
    (server ? pluginMcpOffByAgent(server.connection.name) : undefined) ??
    pluginOffByAgent(pluginToolOwner(name)) ??
    selectionOffReason(activeHarness(), "tools", name)
  );
}

/**
 * Get tool API params with mode-aware Enter/Exit visibility.
 *
 * The model always sees all tools (Write, Edit, Bash, etc.) regardless
 * of mode. Enforcement happens in checkPermission at execution time.
 * Only the plan mode transition tools are toggled:
 * - In plan mode: hide EnterPlanMode, show ExitPlanMode
 * - Outside plan mode: show EnterPlanMode, hide ExitPlanMode
 *
 * MCP tools are always included; their visibility-in-plan is handled by
 * `checkPermission()` reading `tool.isReadOnly()` (which maps to MCP's
 * `annotations.readOnlyHint`).
 */
export function getToolsApiParams(mode?: PermissionMode): Anthropic.Tool[] {
  return getToolsForMode(mode).map((t) => toolToApiParam(t));
}

/**
 * Same mode-aware selection as `getToolsApiParams`, but returning the Tool
 * objects. The agentic loop needs the objects (not just API params) so the
 * tool-search layer can read `shouldDefer` / `isMcp` / `alwaysLoad` when
 * shaping each request.
 */
export function getToolsForMode(mode?: PermissionMode): Tool[] {
  const tools = getAllTools();
  if (mode === "plan") {
    return tools.filter((t) => t.name !== "EnterPlanMode");
  }
  return tools.filter((t) => t.name !== "ExitPlanMode");
}
