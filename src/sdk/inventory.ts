/**
 * Runtime inventory: everything a workspace runtime has loaded, where each
 * item comes from, whether it is in effect, and what it costs in context.
 *
 * Read-only. It reads the live registries the sessions use, so a reload is
 * visible here right away, plus the settings files for configuration that
 * trust rules keep out of the registries (an untrusted project's hooks and
 * `.mcp.json`), so a frontend can show what was ignored and why.
 */

import * as path from "node:path";
import { formatAgentListingLine } from "../agents/promptInjection.js";
import { getRegisteredAgents, subAgentOffByAgent } from "../agents/registry.js";
import { BUILTIN_COMMAND_HELP } from "../commands/builtinCommandHelp.js";
import { BUILTIN_COMMAND_NAMES } from "../commands/builtinCommandNames.js";
import { getRegisteredUserCommands } from "../commands/userCommands/registry.js";
import { hookOffByAgent, hookSelectionKey, pluginOffByAgent, ruleOffByAgent } from "../harness/resources.js";
import { loadFeatureSettings } from "../config/features.js";
import { isProjectTrusted } from "../config/globalState.js";
import { redactUrlForDisplay } from "../config/redaction.js";
import { isTrustedScopeForSensitiveKeys } from "../config/sources.js";
import { type AgentMdFile, fitAgentMdFiles, listAgentMdFiles } from "../context/agentMd.js";
import { getProjectMemoryDir, MEMORY_ENTRYPOINT, readMemoryEntrypoint } from "../context/memory/memdir.js";
import { buildPluginView } from "../core/queryEngine/commands/pluginView.js";
import { hooksGloballyDisabled, listConfiguredHooks, refreshHookDisableFromSettings } from "../hooks/settings.js";
import { listPermissionSteps } from "../permissions/steps.js";
import { getActivePlugins } from "../plugins/runtime.js";
import { loadProfiles, getProfileBaseURL } from "../services/api/providers/profile.js";
import { mcpServerOffByAgent } from "../services/mcp/bootstrap.js";
import { getProjectMcpJsonPath, loadMcpConfigs } from "../services/mcp/config.js";
import { getMcpRegistry } from "../services/mcp/registry.js";
import { formatSkillListingLines } from "../services/skills/budget.js";
import {
  getModelVisibleSkills,
  getRegisteredSkills,
  listConditionalSkills,
  skillOffByAgent,
} from "../services/skills/registry.js";
import { getActiveOutputStyleName, getAllOutputStyles } from "../styles/registry.js";
import { getRegisteredTools, getToolsForMode, isSdkTool, pluginToolOwner } from "../tools/index.js";
import { pluginExtensionStatus } from "../plugins/extensions.js";
import { codeComponentOf } from "../harness/provenance.js";
import { type Tool, toolToApiParam } from "../tools/Tool.js";
import type { ScopedMcpServerConfig } from "../types/mcp.js";
import { activeHarness, harnessOverridden } from "../harness/active.js";
import { componentId, listBuiltInComponents, PROMPT_SECTIONS, toolOffReason } from "../harness/components.js";
import {
  agentMdMaxChars,
  contextSourceLoaded,
  contextSourceOffReason,
  identityText,
  instructionsText,
  promptSectionOffReason,
  promptSectionSettings,
} from "../harness/prompt.js";
import { BUILT_IN_IDENTITY_TEXT, BUILT_IN_INSTRUCTIONS_TEXT } from "../context/systemPrompt.js";
import { estimateJsonTokens, estimateTextTokens } from "../utils/tokens.js";
import { prepareToolSearchRequest } from "../utils/toolSearch.js";
import type { WorkspaceReport } from "./bootstrap.js";
import type {
  AgentInventoryItem,
  CodeComponentInventoryItem,
  CommandInventoryItem,
  ContextSourceInventoryItem,
  HookInventoryItem,
  InventorySource,
  McpServerInventoryItem,
  McpServerStatus,
  McpToolInfo,
  OutputStyleInventoryItem,
  PluginInventoryItem,
  PermissionStepInventoryItem,
  PromptSectionInventoryItem,
  RuleInventoryItem,
  RuntimeInventory,
  SkillInventoryItem,
  TokenCount,
  ToolInventoryItem,
} from "./types.js";

const UNTRUSTED = "The workspace is not trusted.";
const MAX_DESCRIPTION_CHARS = 300;

const estimate = (value: number): TokenCount => ({ value, estimated: true });
const textTokens = (text: string): TokenCount => estimate(estimateTextTokens(text));
const schemaTokens = (tool: Tool): TokenCount => estimate(estimateJsonTokens(JSON.stringify(toolToApiParam(tool))));

/** First paragraph of a description, capped for listing. */
function summary(text: string): string {
  const first =
    text
      .trim()
      .split(/\n\s*\n/)[0]
      ?.replace(/\s+/g, " ") ?? "";
  return first.length > MAX_DESCRIPTION_CHARS ? `${first.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…` : first;
}

export async function buildRuntimeInventory(
  cwd: string,
  report: WorkspaceReport,
  model: string,
): Promise<RuntimeInventory> {
  const workspaceTrusted = await isProjectTrusted(cwd);
  const deferred = await deferredToolNames(cwd, model);
  const pluginView = await buildPluginView(cwd);
  const [mcpServers, hooks, rules] = await Promise.all([
    listMcpServers(cwd, deferred),
    listHooks(cwd, workspaceTrusted, pluginView.installed),
    listRules(cwd),
  ]);
  return {
    workspaceTrusted,
    ignoredProjectConfig: workspaceTrusted ? [] : [...report.ignoredProjectConfig],
    skills: listSkills(),
    commands: listCommands(),
    agents: listAgents(),
    outputStyles: listOutputStyles(),
    mcpServers,
    plugins: listPlugins(pluginView),
    hooks,
    rules,
    tools: listTools(deferred),
    ...listPromptComponents(),
    permissionSteps: listPermissionStepItems(),
    codeComponents: listCodeComponents(),
  };
}

/** Where a code component comes from: the plugin, its entry and hash, or the SDK definition. */
function provenanceFields(
  kind: Parameters<typeof codeComponentOf>[0],
  name: string,
): { pluginId?: string; path?: string; hash?: string; harness?: string } {
  const found = codeComponentOf(kind, name);
  if (!found) return {};
  return {
    ...(found.pluginId ? { pluginId: found.pluginId } : {}),
    ...(found.path ? { path: found.path } : {}),
    ...(found.hash ? { hash: found.hash } : {}),
    ...(found.harness ? { harness: found.harness } : {}),
  };
}

/** Every code component of the runtime with its provenance, on or off for the active Agent. */
function listCodeComponents(): CodeComponentInventoryItem[] {
  return listBuiltInComponents(activeHarness())
    .filter((component) => component.source === "sdk" || component.source === "plugin")
    .map((component) => ({
      kind: component.kind,
      id: component.id,
      name: component.name,
      source: component.source as "sdk" | "plugin",
      ...(component.pluginId ? { pluginId: component.pluginId } : {}),
      ...(component.path ? { path: component.path } : {}),
      ...(component.hash ? { hash: component.hash } : {}),
      ...(component.harness ? { harness: component.harness } : {}),
      enabled: component.enabled,
      ...(component.reason ? { reason: component.reason } : {}),
      description: component.description,
      ...(component.event ? { event: component.event } : {}),
    }));
}

/** Tools ToolSearch defers for the runtime's model in the default mode. */
async function deferredToolNames(cwd: string, model: string): Promise<Set<string>> {
  const loaded = await loadProfiles(cwd);
  const profile = loaded.profiles[model || loaded.defaultModel || ""];
  if (!profile) return new Set();
  const shaped = prepareToolSearchRequest({
    tools: getToolsForMode("default"),
    messages: [],
    model: profile.model,
    env: {
      protocol: profile.protocol,
      baseURL: getProfileBaseURL(profile),
      settings: await loadFeatureSettings(cwd),
    },
    source: "inventory",
  });
  return shaped.deferredToolNames;
}

function listSkills(): SkillInventoryItem[] {
  const visible = getModelVisibleSkills();
  const lines = formatSkillListingLines(visible);
  const listing = new Map(visible.map((skill, index) => [skill.name, lines[index] ?? ""]));
  const latent = new Set(listConditionalSkills().map((skill) => skill.name));
  return getRegisteredSkills().map((skill) => {
    const { frontmatter } = skill;
    const offByAgent = skillOffByAgent(skill.name);
    const invocation = frontmatter.disableModelInvocation ? "manual" : frontmatter.paths?.length ? "paths" : "model";
    const activated = invocation === "paths" && !offByAgent ? !latent.has(skill.name) : undefined;
    const reason =
      offByAgent ??
      (invocation === "manual"
        ? `Hidden from the model; run it with /${skill.name}.`
        : activated === false
          ? "Listed to the model once a matching file is read or edited."
          : undefined);
    return {
      kind: "skill",
      id: componentId.skill(skill.source, skill.name),
      name: skill.name,
      source: skill.source,
      ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
      path: skill.filePath,
      enabled: !offByAgent,
      ...(reason ? { reason } : {}),
      description: skill.description,
      ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
      ...(frontmatter.argumentHint ? { argumentHint: frontmatter.argumentHint } : {}),
      invocation,
      ...(frontmatter.paths?.length ? { paths: [...frontmatter.paths] } : {}),
      ...(activated !== undefined ? { activated } : {}),
      allowedTools: [...frontmatter.allowedTools],
      fork: frontmatter.hasForkContext,
      listing: textTokens(listing.get(skill.name) ?? ""),
      body: textTokens(skill.body),
    };
  });
}

function listCommands(): CommandInventoryItem[] {
  const help = (name: string): string =>
    BUILTIN_COMMAND_HELP.find(({ usage }) => usage === `/${name}` || usage.startsWith(`/${name} `))?.description ?? "";
  const builtins = [...BUILTIN_COMMAND_NAMES].sort().map(
    (name): CommandInventoryItem => ({
      kind: "command",
      id: componentId.command("built-in", name),
      name,
      source: "built-in",
      enabled: true,
      description: help(name),
    }),
  );
  const custom = getRegisteredUserCommands().map(
    (command): CommandInventoryItem => ({
      kind: "command",
      id: componentId.command(command.source, command.name),
      name: command.name,
      source: command.source,
      ...(command.pluginId ? { pluginId: command.pluginId } : {}),
      path: command.filePath,
      enabled: !pluginOffByAgent(command.pluginId),
      ...(pluginOffByAgent(command.pluginId) ? { reason: pluginOffByAgent(command.pluginId) } : {}),
      description: command.description,
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
    }),
  );
  return [...builtins, ...custom];
}

function listAgents(): AgentInventoryItem[] {
  return getRegisteredAgents().map((agent) => {
    const reason = subAgentOffByAgent(agent.agentType);
    return {
      kind: "agent",
      id: componentId.agent(agent.source, agent.agentType),
      name: agent.agentType,
      source: agent.source,
      ...(agent.pluginId ? { pluginId: agent.pluginId } : {}),
      ...(agent.filePath ? { path: agent.filePath } : {}),
      enabled: !reason,
      ...(reason ? { reason } : {}),
      description: agent.whenToUse,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.tools ? { tools: [...agent.tools] } : {}),
      listing: textTokens(reason ? "" : formatAgentListingLine(agent)),
    };
  });
}

function listOutputStyles(): OutputStyleInventoryItem[] {
  const active = getActiveOutputStyleName();
  return getAllOutputStyles().map((style) => ({
    kind: "output_style",
    id: componentId.outputStyle(style.source, style.name),
    name: style.name,
    source: style.source,
    ...(style.pluginId ? { pluginId: style.pluginId } : {}),
    enabled: style.name === active,
    description: style.description,
    active: style.name === active,
    prompt: textTokens(style.prompt),
  }));
}

function transportOf(config: ScopedMcpServerConfig): Pick<McpServerInventoryItem, "transport" | "command" | "url"> {
  if (config.type === "http" || config.type === "sse") {
    return { transport: config.type, url: redactUrlForDisplay(config.url) };
  }
  return { transport: "stdio", command: [config.command, ...(config.args ?? [])].join(" ") };
}

function mcpToolInfo(tool: Tool, deferred: Set<string>): McpToolInfo {
  return {
    name: tool.name,
    description: summary(tool.description),
    readOnly: tool.isReadOnly(),
    deferred: deferred.has(tool.name),
    schema: schemaTokens(tool),
  };
}

/** Plugin that owns each running MCP server, by registry name. */
function pluginOfServer(): Map<string, string> {
  const owners = new Map<string, string>();
  for (const plugin of getActivePlugins()) {
    for (const server of plugin.mcpServers) owners.set(server.namespacedName, plugin.pluginId);
  }
  return owners;
}

const NOT_STARTED = "Not started in this process; a process that runs this Agent starts it.";

/** Listing another Agent: a running server it leaves out is off for it. */
function offFor(name: string): Partial<Pick<McpServerInventoryItem, "enabled" | "reason">> {
  if (!harnessOverridden()) return {};
  const reason = mcpServerOffByAgent(name);
  return reason ? { enabled: false, reason } : {};
}

async function listMcpServers(cwd: string, deferred: Set<string>): Promise<McpServerInventoryItem[]> {
  const { servers: configured, projectServers = [] } = await loadMcpConfigs(cwd, { quiet: true });
  const projectFile = getProjectMcpJsonPath(cwd);
  const fromProjectFile = new Set(projectServers.filter((s) => s.state === "approved").map((s) => s.name));
  const owners = pluginOfServer();

  const items: McpServerInventoryItem[] = getMcpRegistry().map(({ connection, tools }) => {
    const pluginId = owners.get(connection.name);
    const status: McpServerStatus = connection.type;
    const source: InventorySource = pluginId ? "plugin" : connection.config.scope;
    return {
      kind: "mcp_server",
      id: componentId.mcpServer(connection.name),
      name: connection.name,
      source,
      ...(pluginId ? { pluginId } : {}),
      ...(!pluginId && connection.config.scope === "project" && fromProjectFile.has(connection.name)
        ? { path: projectFile }
        : {}),
      enabled: status === "connected" || status === "pending",
      ...offFor(connection.name),
      ...transportOf(connection.config),
      status,
      ...(connection.type === "failed" ? { error: connection.error } : {}),
      tools: tools.map((tool) => mcpToolInfo(tool, deferred)),
    };
  });

  const registered = new Set(items.map((item) => item.name));
  for (const server of projectServers) {
    if (server.state === "approved" || registered.has(server.name)) continue;
    const status: McpServerStatus =
      server.state === "pending" ? "awaiting_approval" : server.state === "rejected" ? "rejected" : "ignored";
    const reason =
      status === "awaiting_approval"
        ? "Not approved yet."
        : status === "rejected"
          ? "Rejected in disabledMcpjsonServers."
          : UNTRUSTED;
    items.push({
      kind: "mcp_server",
      id: componentId.mcpServer(server.name),
      name: server.name,
      source: "project",
      path: projectFile,
      enabled: false,
      reason,
      ...transportOf(server.config),
      status,
      tools: [],
    });
  }

  // Configured servers the Agent leaves out are never started.
  const leftOut: { name: string; config: ScopedMcpServerConfig; pluginId?: string }[] = [
    ...Object.entries(configured).map(([name, config]) => ({ name, config })),
    ...getActivePlugins().flatMap((plugin) =>
      plugin.mcpServers.map((server) => ({
        name: server.namespacedName,
        config: server.config,
        pluginId: plugin.pluginId,
      })),
    ),
  ];
  for (const server of leftOut) {
    if (registered.has(server.name)) continue;
    const reason = mcpServerOffByAgent(server.name);
    // Listing another Agent: a server it keeps that this process's Agent did not start.
    if (!reason && !harnessOverridden()) continue;
    registered.add(server.name);
    items.push({
      kind: "mcp_server",
      id: componentId.mcpServer(server.name),
      name: server.name,
      source: server.pluginId ? "plugin" : server.config.scope,
      ...(server.pluginId ? { pluginId: server.pluginId } : {}),
      ...(!server.pluginId && server.config.scope === "project" && fromProjectFile.has(server.name)
        ? { path: projectFile }
        : {}),
      enabled: !reason,
      ...(reason ? { reason } : { reason: NOT_STARTED }),
      ...transportOf(server.config),
      status: "disabled",
      tools: [],
    });
  }
  return items;
}

type PluginView = Awaited<ReturnType<typeof buildPluginView>>;

function listPlugins(view: PluginView): PluginInventoryItem[] {
  return view.installed.map((row) => {
    const limited = row.enabled && row.hasExecutableComponents && !row.executablesTrusted;
    const reason =
      pluginOffByAgent(row.pluginId) ??
      (limited ? `${UNTRUSTED} Its hooks, MCP servers, and LSP servers do not run.` : undefined);
    return {
      kind: "plugin",
      id: componentId.plugin(row.pluginId),
      name: row.name,
      source: row.scope ?? "user",
      pluginId: row.pluginId,
      enabled: row.enabled && !pluginOffByAgent(row.pluginId),
      ...(reason ? { reason } : {}),
      marketplace: row.marketplace,
      version: row.version,
      ...(row.description ? { description: row.description } : {}),
      ...(row.author ? { author: row.author } : {}),
      ...(row.scope ? { scope: row.scope } : {}),
      components: {
        skills: [...row.componentNames.skills],
        commands: [...row.componentNames.commands],
        agents: [...row.componentNames.agents],
        outputStyles: [...row.componentNames.outputStyles],
        hooks: [...row.componentNames.hooks],
        mcpServers: [...row.componentNames.mcpServers],
        lspServers: [...(row.componentNames.lspServers ?? [])],
      },
      hasExecutableComponents: row.hasExecutableComponents,
      executablesTrusted: row.executablesTrusted,
      ...extensionsOf(row.pluginId),
      errors: view.errors.filter((error) => error.pluginId === row.pluginId).map((error) => error.message),
      warnings: [...row.warnings],
    };
  });
}

function extensionsOf(pluginId: string): Pick<PluginInventoryItem, "extensions"> {
  const status = pluginExtensionStatus().get(pluginId);
  if (!status) return {};
  return {
    extensions: {
      entry: status.entry,
      hash: status.hash,
      loaded: status.loaded,
      ...(status.reason ? { reason: status.reason } : {}),
      components: [...status.components],
    },
  };
}

async function listHooks(
  cwd: string,
  workspaceTrusted: boolean,
  plugins: PluginView["installed"],
): Promise<HookInventoryItem[]> {
  await refreshHookDisableFromSettings(cwd);
  const globallyDisabled = hooksGloballyDisabled(cwd);
  const off = "Hooks are turned off (disableAllHooks or EASY_AGENT_DISABLE_HOOKS).";
  const items: HookInventoryItem[] = [];
  const counters = new Map<string, number>();
  const nextId = (prefix: string): string => {
    const index = counters.get(prefix) ?? 0;
    counters.set(prefix, index + 1);
    return `${prefix}:${index}`;
  };

  for (const entry of await listConfiguredHooks(cwd)) {
    const applies = isTrustedScopeForSensitiveKeys(entry.source) || workspaceTrusted;
    const selectionKey = hookSelectionKey(entry.source, entry.event, entry.matcher, entry.hook);
    const reason = globallyDisabled
      ? off
      : !applies
        ? UNTRUSTED
        : entry.source === "policy"
          ? undefined
          : hookOffByAgent(selectionKey);
    items.push({
      kind: "hook",
      selectionKey,
      id: nextId(componentId.hookPrefix(entry.source, entry.event)),
      name: entry.matcher ? `${entry.event} ${entry.matcher}` : entry.event,
      source: entry.source,
      ...(entry.path ? { path: entry.path } : {}),
      enabled: !reason,
      ...(reason ? { reason } : {}),
      event: entry.event,
      ...(entry.matcher ? { matcher: entry.matcher } : {}),
      command: entry.hook.command,
      timeout: entry.hook.timeout ?? 60,
      ...(entry.hook.shell ? { shell: entry.hook.shell } : {}),
    });
  }

  const trustedPlugins = new Map(plugins.map((row) => [row.pluginId, row.executablesTrusted]));
  for (const plugin of getActivePlugins()) {
    for (const entry of plugin.hooks) {
      for (const hook of entry.hooks) {
        const selectionKey = hookSelectionKey(`plugin:${plugin.pluginId}`, entry.event, entry.matcher, hook);
        const reason = globallyDisabled
          ? off
          : trustedPlugins.get(plugin.pluginId) === false
            ? UNTRUSTED
            : (pluginOffByAgent(plugin.pluginId) ?? hookOffByAgent(selectionKey));
        items.push({
          kind: "hook",
          selectionKey,
          id: nextId(componentId.pluginHookPrefix(plugin.pluginId, entry.event)),
          name: entry.matcher ? `${entry.event} ${entry.matcher}` : entry.event,
          source: "plugin",
          pluginId: plugin.pluginId,
          enabled: !reason,
          ...(reason ? { reason } : {}),
          event: entry.event,
          ...(entry.matcher ? { matcher: entry.matcher } : {}),
          command: hook.command,
          timeout: hook.timeout ?? 60,
          ...(hook.shell ? { shell: hook.shell } : {}),
        });
      }
    }
  }
  return items;
}

const lineCount = (text: string): number => (text ? text.split("\n").length : 0);

async function listRules(cwd: string): Promise<RuleInventoryItem[]> {
  const harness = activeHarness();
  const agentMdOff = contextSourceLoaded(harness, "agent_md")
    ? undefined
    : (contextSourceOffReason(harness, "agent_md") ?? promptSectionOffReason(harness, "agent_md") ?? REPLACED);
  const files = await listAgentMdFiles(cwd);
  const maxChars = agentMdMaxChars(harness);
  const fit = fitAgentMdFiles(
    files.filter((file) => !file.excluded && !agentMdOff && !ruleOffByAgent(file.filePath, harness)),
    maxChars,
  );
  const budgetReason = (file: AgentMdFile): string | undefined => {
    const duplicate = fit.duplicates.find((entry) => entry.file === file);
    if (duplicate) return `Same content as ${duplicate.sameAs}, which is loaded instead.`;
    if (fit.omitted.includes(file))
      return `Left out to keep project memory within context.agentMdMaxChars (${maxChars} characters).`;
    return undefined;
  };
  const items: RuleInventoryItem[] = files.map((file) => {
    const reason = file.excluded
      ? "Matched by agentMdExcludes."
      : (agentMdOff ?? ruleOffByAgent(file.filePath, harness) ?? budgetReason(file));
    return {
      kind: "rule",
      id: componentId.rule(file.filePath),
      name: path.basename(file.filePath),
      source: file.scope === "global" ? "user" : "project",
      path: file.filePath,
      enabled: !reason,
      ...(reason ? { reason } : {}),
      scope: file.scope,
      excluded: file.excluded,
      lines: lineCount(file.content),
      tokens: textTokens(file.content),
    };
  });
  const memory = await readMemoryEntrypoint(cwd).catch(() => null);
  if (memory) {
    const reason = contextSourceLoaded(harness, "memory")
      ? ruleOffByAgent("memory", harness)
      : (contextSourceOffReason(harness, "memory") ?? promptSectionOffReason(harness, "memory") ?? REPLACED);
    items.push({
      kind: "rule",
      id: componentId.memoryRule(),
      name: MEMORY_ENTRYPOINT,
      source: "project",
      path: path.join(await getProjectMemoryDir(cwd), MEMORY_ENTRYPOINT),
      enabled: !reason,
      ...(reason ? { reason } : {}),
      scope: "memory",
      excluded: false,
      lines: lineCount(memory),
      tokens: textTokens(memory),
    });
  }
  return items;
}

const REPLACED = "The Agent replaces the section that would show it (prompt.sections).";

/** Prompt sections and context sources, on or off for the active Agent. */
function listPromptComponents(): Pick<RuntimeInventory, "promptSections" | "contextSources"> {
  const harness = activeHarness();
  const sections = promptSectionSettings(harness);
  const blocks = new Map(PROMPT_SECTIONS.map((section) => [section.name, section.block]));
  const promptSections: PromptSectionInventoryItem[] = [];
  const contextSources: ContextSourceInventoryItem[] = [];
  for (const component of listBuiltInComponents(harness)) {
    const base = {
      id: component.id,
      name: component.name,
      enabled: component.enabled,
      ...(component.reason ? { reason: component.reason } : {}),
      description: component.description,
    };
    const code =
      component.source === "sdk" || component.source === "plugin"
        ? {
            ...(component.replacedBy ? { replacedBy: component.replacedBy } : {}),
            ...(component.after ? { after: component.after } : {}),
            evaluation: component.evaluation!,
            maxChars: component.maxChars!,
          }
        : undefined;
    if (component.kind === "context_source") {
      contextSources.push({
        kind: "context_source",
        ...base,
        source: code ? (component.source as "sdk" | "plugin") : "built-in",
        ...(code ? provenanceFields("context_source", component.name) : {}),
        specKey: component.specKey!,
        ...code,
      });
      continue;
    }
    if (component.kind !== "prompt_section") continue;
    if (code) {
      // The text of an SDK-defined section is known only once a session evaluates it.
      const own = sections[component.name];
      const replaced = typeof own === "object" ? own : undefined;
      promptSections.push({
        kind: "prompt_section",
        ...base,
        source: component.source as "sdk" | "plugin",
        ...provenanceFields("prompt_section", component.name),
        block: "dynamic",
        ...code,
        ...(replaced?.text !== undefined ? { text: replaced.text } : {}),
        ...(replaced?.file ? { file: replaced.file } : {}),
        specKey: component.specKey!,
      });
      continue;
    }
    const setting = sections[component.name];
    const own = typeof setting === "object" ? setting : undefined;
    const staticKey = component.name === "identity" || component.name === "instructions" ? component.name : undefined;
    const staticValue = staticKey
      ? (harness.values[`prompt.${staticKey}`]?.value as { file?: string } | undefined)
      : undefined;
    const text =
      staticKey === "identity"
        ? (identityText(harness) ?? BUILT_IN_IDENTITY_TEXT)
        : staticKey === "instructions"
          ? (instructionsText(harness) ?? BUILT_IN_INSTRUCTIONS_TEXT)
          : (own?.text ?? undefined);
    const file = staticKey ? staticValue?.file : own?.file;
    promptSections.push({
      kind: "prompt_section",
      ...base,
      // Agents live in the user settings file, so a section an Agent adds comes from there.
      source: component.source === "harness" ? "user" : "built-in",
      block: blocks.get(component.name) ?? "dynamic",
      ...(component.replacedBy ? { replacedBy: component.replacedBy } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(file ? { file } : {}),
      ...(own?.after ? { after: own.after } : {}),
      ...(component.specKey ? { specKey: component.specKey } : {}),
    });
  }
  return { promptSections, contextSources };
}

function listTools(deferred: Set<string>): ToolInventoryItem[] {
  const servers = new Map<string, { name: string; source: InventorySource; pluginId?: string }>();
  const owners = pluginOfServer();
  for (const { connection, tools } of getMcpRegistry()) {
    const pluginId = owners.get(connection.name);
    for (const tool of tools) {
      servers.set(tool.name, {
        name: connection.name,
        source: pluginId ? "plugin" : connection.config.scope,
        ...(pluginId ? { pluginId } : {}),
      });
    }
  }
  const harness = activeHarness();
  return getRegisteredTools().map((tool) => {
    const server = servers.get(tool.name);
    const owner = pluginToolOwner(tool.name);
    const reason = pluginOffByAgent(server?.pluginId ?? owner, harness) ?? toolOffReason(tool, harness);
    return {
      kind: "tool",
      id: componentId.tool(tool.name),
      name: tool.name,
      source: server?.source ?? (owner ? "plugin" : isSdkTool(tool.name) ? "sdk" : "built-in"),
      ...(server?.pluginId ? { pluginId: server.pluginId } : {}),
      ...(server ? {} : provenanceFields("tool", tool.name)),
      enabled: !reason,
      ...(reason ? { reason } : {}),
      description: summary(tool.description),
      readOnly: tool.isReadOnly(),
      ...(server ? { mcpServer: server.name } : {}),
      deferred: deferred.has(tool.name),
      schema: schemaTokens(tool),
    };
  });
}

/** Permission steps in evaluation order, with the ones the SDK caller added. */
function listPermissionStepItems(): PermissionStepInventoryItem[] {
  return listPermissionSteps().map((step) => ({
    kind: "permission_step",
    id: componentId.permissionStep(step.name),
    name: step.name,
    source: step.source,
    ...(step.source === "built-in" ? {} : provenanceFields("permission_step", step.name)),
    enabled: !step.replacedBy,
    ...(step.replacedBy ? { reason: `Replaced by the permission step "${step.replacedBy}".` } : {}),
    description: step.description,
    replaceable: step.replaceable,
    ...(step.position ? { position: step.position } : {}),
    ...(step.replacedBy ? { replacedBy: step.replacedBy } : {}),
    order: step.order,
  }));
}
