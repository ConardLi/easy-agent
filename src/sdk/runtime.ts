/**
 * AgentRuntime — the workspace-level entry point of the session SDK.
 *
 * One runtime serves one workspace and may hold several sessions at once.
 * Creating it runs the workspace bootstrap (trust, environment, registries,
 * execution settings); sessions created from it share those registries and
 * keep their conversation state in their own session scopes.
 *
 * A process may run several runtimes at once. Each holds its own settings
 * layers, environment (`env` settings and the workspace `.env`, never
 * written to the process environment), trust granted for the session, extra
 * directories, registries, and records. The OS sandbox library is shared:
 * commands from different runtimes take turns, each with its own profile.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAllAgents } from "../agents/registry.js";
import { BUILTIN_COMMAND_NAMES } from "../commands/builtinCommandNames.js";
import { getAllUserCommands } from "../commands/userCommands/registry.js";
import { INTERACTIVE_MAX_TOOL_TURNS } from "../core/agenticLoop.js";
import { loadPermissionSettings, type PermissionSettings } from "../permissions/permissions.js";
import { refreshActivePlugins } from "../plugins/runtime.js";
import { loadProfiles, resolveProfileConfiguration } from "../services/api/providers/profile.js";
import { bootstrapMcp, connectAdditionalMcpServers } from "../services/mcp/bootstrap.js";
import { getAllUserInvocableSkills } from "../services/skills/registry.js";
import { findCheckpoints } from "../session/checkpoints.js";
import { copyFileHistory } from "../session/fileHistory.js";
import {
  appendTranscriptEntry,
  createSessionId,
  deleteSessionTranscript,
  getTracePath,
  initSessionStorage,
  isSessionPersistenceEnabled,
  isValidSessionId,
  listProjectSessions,
  readCompactedHistory,
  recordSessionModel,
  restoreSession,
  type RestoredSession,
  toolUseIdsOf,
  writeSessionArchived,
  writeSessionTitle,
} from "../session/storage.js";
import { getTaskListId, getTasksDir } from "../state/taskStore.js";
import { getEasyAgentHome } from "../utils/paths.js";
import { createSessionScope } from "../state/sessionScope.js";
import {
  bindRuntimeScope,
  createRuntimeScope,
  currentRuntimeScope,
  disposeRuntimeScope,
  runInRuntimeScope,
  addDefaultRuntimeScope,
  processRuntimeScope,
} from "../state/runtimeScope.js";
import { getFlagSettings, setFlagSettings } from "../config/sources.js";
import { getActiveOutputStyleName } from "../styles/registry.js";
import { logWarn } from "../utils/log.js";
import type { McpServerConfig } from "../types/mcp.js";
import { activateWorkspace, agentErrors, consoleLogger, loadWorkspace, type WorkspaceReport } from "./bootstrap.js";
import { effectiveModelMetadata, type EffectiveModelMetadata } from "../config/modelMetadata.js";
import type { ModelProfileConfig } from "../config/modelSchema.js";
import {
  discoverModels,
  probeModel,
  type ModelConnection,
  type ProbeProfile,
  type DiscoveryResult,
  type ModelProbeResult,
} from "../services/api/modelDiscovery.js";
import {
  checkModel,
  listModels,
  saveModels,
  type SaveModelsOptions,
  readConfig,
  setWorkspaceTrust,
  writeConfig,
} from "./config.js";
import { ConfigurationError } from "../config/values.js";
import { registerDefinedHooks } from "./defineHook.js";
import { registerDefinedPermissionSteps } from "./definePermissionStep.js";
import { drainLifecycleEvents } from "../hooks/lifecycle.js";
import { flushRequestTraces } from "../trace/traceStore.js";
import { forgetTraceIndex } from "../trace/traceReader.js";
import type { TracePage, TraceQuery } from "../trace/traceView.js";
import { readSavedTrace, traceQueryOf } from "./trace.js";
import { registerDefinedTools } from "./defineTool.js";
import { registerDefinedPromptSections } from "./definePrompt.js";
import { registerCompactionStrategy } from "./defineCompactionStrategy.js";
import { directComponents, expandDefinedHarness, isDefinedHarness } from "./defineHarness.js";
import { recordSdkComponents } from "../harness/provenance.js";
import { AgentSdkError } from "./errors.js";
import { approveMcpServer, reconnectMcpServer, reloadExtensions } from "./extensions.js";
import { buildRuntimeInventory } from "./inventory.js";
import { refreshHarness, withHarness } from "../harness/active.js";
import { diffHarnesses, type HarnessDiff } from "../harness/diff.js";
import { diffRenderedRequests } from "../harness/requestDiff.js";
import { harnessValue, type ResolvedHarness, resolveHarness } from "../harness/resolve.js";
import { bindSessionHarness, type SessionHarnessCheck, sessionHarnessRecord } from "../harness/session.js";
import { listPlugins, mutatePlugins, previewPlugin } from "./plugins.js";
import { renderFirstRequest } from "./renderRequest.js";
import { AgentSession, reloadSettingsOf } from "./session.js";
import { SessionController } from "./session/controller.js";
import type {
  AgentRuntimeOptions,
  DiffHarnessOptions,
  HarnessTarget,
  AgentSessionOptions,
  ConfigScope,
  ConfigSnapshot,
  McpApprovalResult,
  McpReconnectResult,
  ModelCheckResult,
  PluginInstallPreview,
  PluginMutation,
  PluginViewData,
  ReloadResult,
  RuntimeCapabilities,
  RuntimeInventory,
  RuntimeLogger,
  StartServicesOptions,
  SessionHistory,
  StoredSession,
  StoredSessionSummary,
  ListSessionsOptions,
  SessionListEvent,
} from "./types.js";

/** Tool-turn default interactive frontends use; scripts keep the loop's lower default. */
export const INTERACTIVE_DEFAULT_MAX_TURNS = INTERACTIVE_MAX_TOOL_TURNS;

/** Runtimes of this process that are running, in creation order. */
const liveRuntimes = new Set<AgentRuntime>();

/**
 * @internal After Agent definitions changed: every runtime in this process
 * that uses one of `agents` (its Agent or one it extends) resolves it again
 * and reloads the permission settings of its open sessions. Returns whether
 * any did.
 */
export async function reloadRuntimeUsing(agents: readonly string[]): Promise<boolean> {
  if (agents.length === 0) return false;
  const reloaded = await Promise.all(
    [...liveRuntimes].map(async (runtime) => {
      const current = await runtime.getHarness().catch(() => null);
      if (!current || ![current.name, ...current.chain].some((name) => agents.includes(name))) return false;
      await Promise.all(runtime.listOpenSessions().map((session) => reloadSettingsOf(session)));
      return true;
    }),
  );
  return reloaded.some(Boolean);
}

export class AgentRuntime {
  readonly cwd: string;
  readonly report: WorkspaceReport;
  readonly #options: AgentRuntimeOptions;
  readonly #logger: RuntimeLogger;
  readonly #sessions = new Map<string, AgentSession>();
  readonly #sessionListeners = new Set<(event: SessionListEvent) => void>();
  #disposed = false;
  #disposal?: Promise<void>;
  readonly #scope = currentRuntimeScope();

  /** @internal Use `createAgentRuntime()`. */
  constructor(options: AgentRuntimeOptions, report: WorkspaceReport) {
    this.cwd = options.cwd;
    this.report = report;
    this.#options = options;
    this.#logger = options.logger ?? consoleLogger;
    // SDK calls originate outside ALS (RPC, UI, consumers). Bind the boundary,
    // including callbacks passed elsewhere and calls made from another runtime.
    this.startServices = bindRuntimeScope(this.startServices.bind(this));
    this.resolveModel = bindRuntimeScope(this.resolveModel.bind(this));
    this.createSession = bindRuntimeScope(this.createSession.bind(this));
    this.resumeSession = bindRuntimeScope(this.resumeSession.bind(this));
    this.forkSession = bindRuntimeScope(this.forkSession.bind(this));
    this.connectMcpServers = bindRuntimeScope(this.connectMcpServers.bind(this));
    this.hasModelCredentials = bindRuntimeScope(this.hasModelCredentials.bind(this));
    this.readConfig = bindRuntimeScope(this.readConfig.bind(this));
    this.writeConfig = bindRuntimeScope(this.writeConfig.bind(this));
    this.setWorkspaceTrust = bindRuntimeScope(this.setWorkspaceTrust.bind(this));
    this.checkModel = bindRuntimeScope(this.checkModel.bind(this));
    this.listModels = bindRuntimeScope(this.listModels.bind(this));
    this.discoverModels = bindRuntimeScope(this.discoverModels.bind(this));
    this.probeModel = bindRuntimeScope(this.probeModel.bind(this));
    this.saveModels = bindRuntimeScope(this.saveModels.bind(this));
    this.modelMetadata = bindRuntimeScope(this.modelMetadata.bind(this));
    this.getInventory = bindRuntimeScope(this.getInventory.bind(this));
    this.getHarness = bindRuntimeScope(this.getHarness.bind(this));
    this.diffHarness = bindRuntimeScope(this.diffHarness.bind(this));
    this.reload = bindRuntimeScope(this.reload.bind(this));
    this.approveMcpServer = bindRuntimeScope(this.approveMcpServer.bind(this));
    this.reconnectMcpServer = bindRuntimeScope(this.reconnectMcpServer.bind(this));
    this.listPlugins = bindRuntimeScope(this.listPlugins.bind(this));
    this.previewPlugin = bindRuntimeScope(this.previewPlugin.bind(this));
    this.mutatePlugin = bindRuntimeScope(this.mutatePlugin.bind(this));
    this.getCapabilities = bindRuntimeScope(this.getCapabilities.bind(this));
    this.readTrace = bindRuntimeScope(this.readTrace.bind(this));
    this.archiveSession = bindRuntimeScope(this.archiveSession.bind(this));
    this.dispose = bindRuntimeScope(this.dispose.bind(this));
  }

  /**
   * Bring up MCP servers and plugin services. Awaited startup reports
   * failures to the logger; background startup reports them as warnings.
   */
  async startServices(options: StartServicesOptions = {}): Promise<void> {
    this.#assertActive();
    const { mcpServers = true, wait = true } = options;
    const pluginDirs = [...(this.#options.pluginDirs ?? [])];
    const message = (error: unknown): string => (error as Error).message;
    if (wait) {
      if (mcpServers) {
        await bootstrapMcp(this.cwd).catch((error) => {
          this.#logger.error(`[easy-agent] MCP bootstrap failed: ${message(error)}`);
        });
      }
      await refreshActivePlugins(this.cwd, { pluginDirs }).catch((error) => {
        this.#logger.error(`[easy-agent] plugin services bootstrap failed: ${message(error)}`);
      });
      return;
    }
    // Slow servers (an `npx` cold start can take tens of seconds) must not
    // block the first frame; their tools appear once they connect.
    if (mcpServers) {
      void bootstrapMcp(this.cwd).catch((error) => {
        logWarn(`MCP bootstrap failed: ${message(error)}`);
      });
    }
    void refreshActivePlugins(this.cwd, { pluginDirs }).catch((error) => {
      logWarn(`plugin MCP bootstrap failed: ${message(error)}`);
    });
  }

  /**
   * The model handle sessions use when none is given: the Agent's main model
   * as of the current settings and runtime environment snapshot.
   */
  async resolveModel(): Promise<string> {
    this.#assertActive();
    const configured = harnessValue<string>(await refreshHarness(), "model.main");
    return configured || (await loadProfiles(this.cwd)).defaultModel || "";
  }

  async createSession(options: AgentSessionOptions = {}): Promise<AgentSession> {
    this.#assertActive();
    const permissionSettings = await this.#loadPermissionSettings();
    const harness = await refreshHarness();
    const loaded = await loadProfiles(this.cwd);
    const model = options.model ?? (harnessValue<string>(harness, "model.main") || loaded.defaultModel || "");
    const sessionId = createSessionId();
    if (options.persist !== false) {
      const startedAt = new Date().toISOString();
      try {
        await initSessionStorage({
          sessionId,
          cwd: this.cwd,
          startedAt,
          updatedAt: startedAt,
          model,
          harness: sessionHarnessRecord(harness),
        });
      } catch (error) {
        throw new AgentSdkError("session_storage", (error as Error).message, { cause: error });
      }
    }
    return this.#open({
      sessionId,
      model,
      options,
      permissionSettings,
      restored: null,
    });
  }

  /**
   * Reopen a saved session; without an id, the most recent one. It runs with
   * this runtime's Agent; `session.harnessCheck` compares that with the
   * Agent the session last ran with, and the session records the runtime's
   * Agent when they differ. Start the runtime with `harness: { session }` to
   * reopen it with the Agent it last ran with.
   */
  async resumeSession(sessionId?: string, options: AgentSessionOptions = {}): Promise<AgentSession> {
    this.#assertActive();
    const permissionSettings = await this.#loadPermissionSettings();
    const restored = await this.#restore(sessionId);
    if (this.#sessions.has(restored.summary.sessionId)) {
      throw new AgentSdkError("already_open", `Session ${restored.summary.sessionId} is already open.`);
    }
    const harness = await refreshHarness();
    const loaded = await loadProfiles(this.cwd);
    if (loaded.configurationErrors?.length) {
      throw new ConfigurationError("configuration", loaded.configurationErrors.join(" "));
    }
    const savedModel = restored.summary.model;
    const explicitHarness = harness.values["model.main"]?.source;
    const override =
      options.model ??
      (explicitHarness === "policy" || explicitHarness === "flag" || explicitHarness === "harness"
        ? harnessValue<string>(harness, "model.main")
        : undefined);
    const model = override ?? (savedModel || (await this.resolveModel()));
    if (model && loaded.errors?.[model]?.length) {
      throw new ConfigurationError(`models.${model}`, loaded.errors[model]!.join(" "));
    }
    if (!model || !loaded.profiles[model]) {
      throw new ConfigurationError(
        "session.model",
        "the saved profile ID is missing; pass a configured profile ID when resuming. Raw historical model names are not resolved automatically.",
      );
    }
    const harnessCheck = await this.#bindHarness(restored, harness, options.persist !== false);
    const session = await this.#open({
      sessionId: restored.summary.sessionId,
      model,
      options,
      permissionSettings,
      restored,
      harnessCheck,
    });
    if (options.model && model !== savedModel && options.persist !== false) {
      try {
        await recordSessionModel({ ...restored.summary, cwd: this.cwd }, model);
      } catch (error) {
        await session.close();
        throw new AgentSdkError("session_storage", (error as Error).message, { cause: error });
      }
    }
    return session;
  }

  getSession(sessionId: string): AgentSession | undefined {
    return this.#sessions.get(sessionId);
  }

  /** Sessions currently open in this runtime. */
  listOpenSessions(): AgentSession[] {
    return [...this.#sessions.values()];
  }

  /**
   * Saved sessions of this workspace, most recent first. Archived sessions
   * are left out unless `includeArchived` asks for them. A number is the limit.
   */
  listSessions(options?: number | ListSessionsOptions): Promise<StoredSessionSummary[]> {
    return listProjectSessions(this.cwd, typeof options === "number" ? { limit: options } : (options ?? {}));
  }

  /**
   * Listen for changes to the workspace's saved sessions made through this
   * runtime: a rename, archiving, or a title written after the first turn.
   * Returns the function that stops listening.
   */
  subscribeSessions(listener: (event: SessionListEvent) => void): () => void {
    this.#sessionListeners.add(listener);
    return () => this.#sessionListeners.delete(listener);
  }

  /** Read earlier, compacted turns for display only, without opening the session. */
  async readSessionHistory(sessionId: string): Promise<SessionHistory> {
    this.#assertActive();
    this.#assertSessionId(sessionId);
    try {
      return await readCompactedHistory(this.cwd, sessionId);
    } catch (error) {
      throw toStorageError(error, sessionId, "session_restore");
    }
  }

  /** Read a saved session without opening it. */
  async readSession(sessionId: string): Promise<StoredSession> {
    const restored = await this.#restore(sessionId);
    return { summary: restored.summary, messages: restored.messages };
  }

  /**
   * Experimental. A page of a session's request and decision records: an
   * open session's as `AgentSession.getTrace()` reads them, or a saved
   * session's from its record file. Only sessions of this workspace are
   * read. Fails with `not_found` when the workspace has no such session.
   */
  async readTrace(sessionId: string, query?: TraceQuery): Promise<TracePage> {
    this.#assertActive();
    this.#assertSessionId(sessionId);
    const open = this.#sessions.get(sessionId);
    if (open && !open.closed && open.replacedBy === null) return open.getTrace(query);
    return readSavedTrace(this.cwd, sessionId, traceQueryOf(query));
  }

  /** Give a saved session a title; an empty title clears it. */
  async renameSession(sessionId: string, title: string): Promise<StoredSessionSummary> {
    this.#assertActive();
    this.#assertSessionId(sessionId);
    try {
      await writeSessionTitle(this.cwd, sessionId, title);
    } catch (error) {
      throw toStorageError(error, sessionId);
    }
    return this.#announce(sessionId);
  }

  /**
   * Archive a saved session, or with `archived: false` bring it back. An
   * archived session keeps its transcript and can still be read, resumed,
   * and opened; only `listSessions()` leaves it out by default.
   */
  async archiveSession(sessionId: string, archived = true): Promise<StoredSessionSummary> {
    this.#assertActive();
    this.#assertSessionId(sessionId);
    try {
      await writeSessionArchived(this.cwd, sessionId, archived);
    } catch (error) {
      throw toStorageError(error, sessionId);
    }
    return this.#announce(sessionId);
  }

  /** The session's summary, after telling the listeners it changed. */
  async #announce(sessionId: string): Promise<StoredSessionSummary> {
    const { summary } = await this.readSession(sessionId);
    for (const listener of [...this.#sessionListeners]) {
      try {
        listener({ type: "session_updated", session: summary });
      } catch (error) {
        this.#logger.warn(`A session listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return summary;
  }

  /**
   * Delete a saved session: its transcript, title, file checkpoints, and task
   * list. An open session must be closed first.
   */
  async deleteSession(sessionId: string): Promise<void> {
    this.#assertActive();
    this.#assertSessionId(sessionId);
    if (this.#sessions.has(sessionId)) {
      throw new AgentSdkError("already_open", `Close session ${sessionId} before deleting it.`);
    }
    try {
      await deleteSessionTranscript(this.cwd, sessionId);
      forgetTraceIndex(await getTracePath(this.cwd, sessionId));
    } catch (error) {
      throw toStorageError(error, sessionId);
    }
    await Promise.all([
      fs.rm(path.join(getEasyAgentHome(), "file-history", sessionId), { recursive: true, force: true }),
      fs.rm(getTasksDir(getTaskListId(sessionId)), { recursive: true, force: true }),
    ]);
  }

  /**
   * Copy a saved session's conversation into a new session and return the
   * copy. With `fromMessage`, a checkpoint id, the copy ends just before that
   * prompt. The copy keeps the file checkpoints of the turns it holds, so it
   * can restore files to them; the files themselves are not touched.
   */
  async forkSession(
    sessionId: string,
    options: { title?: string; fromMessage?: string } = {},
  ): Promise<StoredSessionSummary> {
    this.#assertActive();
    const source = await this.#restore(sessionId);
    if (!isSessionPersistenceEnabled()) {
      throw new AgentSdkError("session_storage", "Session persistence is disabled (cleanupPeriodDays is 0).");
    }
    let end = source.messages.length;
    if (options.fromMessage !== undefined) {
      const position = findCheckpoints(source.messages, source.messageIds).find(
        (candidate) => candidate.id === options.fromMessage,
      );
      if (!position) {
        throw new AgentSdkError("not_found", `No checkpoint ${options.fromMessage} in session ${sessionId}.`);
      }
      end = position.start;
    }
    const messageIds = source.messageIds.slice(0, end);
    const turns = new Set(messageIds.filter((id): id is string => id !== null));
    const forkId = createSessionId();
    const startedAt = new Date().toISOString();
    try {
      await initSessionStorage({
        sessionId: forkId,
        cwd: this.cwd,
        startedAt,
        updatedAt: startedAt,
        model: source.summary.model,
        // A fork keeps the Agent the forked session last ran with.
        ...(source.harness ? { harness: source.harness } : {}),
      });
      const kept = source.messages.slice(0, end);
      for (const [index, message] of kept.entries()) {
        const messageId = messageIds[index];
        await appendTranscriptEntry(this.cwd, forkId, {
          type: "message",
          timestamp: new Date().toISOString(),
          role: message.role === "assistant" ? "assistant" : "user",
          message,
          ...(messageId ? { messageId } : {}),
        });
      }
      const keptCalls = new Set(toolUseIdsOf(kept));
      const reverted = source.revertedToolUses.filter((id) => keptCalls.has(id));
      if (reverted.length > 0) {
        await appendTranscriptEntry(this.cwd, forkId, {
          type: "files_rewound",
          timestamp: new Date().toISOString(),
          toolUseIds: reverted,
        });
      }
      await copyFileHistory(
        this.cwd,
        source.summary.sessionId,
        forkId,
        source.fileHistorySnapshots.filter((snapshot) => turns.has(snapshot.messageId)),
      );
      if (options.title?.trim()) await writeSessionTitle(this.cwd, forkId, options.title);
    } catch (error) {
      throw new AgentSdkError("session_storage", (error as Error).message, { cause: error });
    }
    return (await this.readSession(forkId)).summary;
  }

  /**
   * Connect MCP servers the caller supplies, in addition to the configured
   * ones; their tools are available to every session of the runtime. A name
   * that is already registered keeps its server and is reported as skipped.
   * Call after `startServices()` has finished.
   */
  async connectMcpServers(servers: Record<string, McpServerConfig>): Promise<{ added: string[]; skipped: string[] }> {
    this.#assertActive();
    const scoped = Object.fromEntries(
      Object.entries(servers).map(([name, config]) => [name, { ...config, scope: "flag" as const }]),
    );
    return connectAdditionalMcpServers(scoped);
  }

  /**
   * Whether the selected profile declares an API Key source or explicitly
   * disables authentication. This checks presence without executing helpers.
   */
  async hasModelCredentials(model?: string): Promise<boolean> {
    const problems = (await loadProfiles(this.cwd)).configurationErrors;
    if (problems?.length) throw new ConfigurationError("configuration", problems.join(" "));
    const id = model ?? (await this.resolveModel());
    if (!id.trim()) return false;
    const profile = await resolveProfileConfiguration(id, this.cwd);
    return Boolean(profile.authentication?.type === "none" || profile.apiKey || profile.apiKeyHelper);
  }

  // ─── Settings ───────────────────────────────────────────────────────────

  /** Every settings source, the effective value of each key and where it came from, and the model profiles. */
  readConfig(): Promise<ConfigSnapshot> {
    this.#assertActive();
    return readConfig(this.cwd);
  }

  /**
   * Set one top-level setting in a user, project, or local file, or delete it
   * with `null`. Validated before writing; open sessions pick up permission
   * rules and mode right away, other keys per the returned `reload`.
   */
  async writeConfig(scope: ConfigScope, key: string, value: unknown): Promise<{ reload: string }> {
    this.#assertActive();
    const result = await writeConfig(this.cwd, scope, key, value);
    await Promise.all(this.listOpenSessions().map((session) => reloadSettingsOf(session)));
    return result;
  }

  /** Save or revoke workspace trust. Trust is applied when a runtime starts, so restart to use it. */
  setWorkspaceTrust(trusted: boolean): Promise<{ trusted: boolean }> {
    this.#assertActive();
    return setWorkspaceTrust(this.cwd, trusted);
  }

  /** Send the smallest possible request with a model handle and report whether it went through. */
  checkModel(model: string): Promise<ModelCheckResult> {
    this.#assertActive();
    return checkModel(this.cwd, model);
  }

  /** Model ids offered by the provider behind a model handle. */
  listModels(model: string): Promise<{ models: string[] }> {
    this.#assertActive();
    return listModels(this.cwd, model);
  }

  discoverModels(connection: ModelConnection, signal?: AbortSignal): Promise<DiscoveryResult> {
    this.#assertActive();
    return discoverModels(
      this.cwd,
      connection,
      signal ? AbortSignal.any([signal, this.#scope.signal]) : this.#scope.signal,
    );
  }

  probeModel(profile: ProbeProfile, signal?: AbortSignal): Promise<ModelProbeResult> {
    this.#assertActive();
    return probeModel(this.cwd, profile, signal ? AbortSignal.any([signal, this.#scope.signal]) : this.#scope.signal);
  }

  modelMetadata(profile: ModelProfileConfig): EffectiveModelMetadata {
    this.#assertActive();
    return effectiveModelMetadata(profile);
  }

  async saveModels(options: SaveModelsOptions): Promise<{ saved: string[] }> {
    this.#assertActive();
    const result = await saveModels(this.cwd, options);
    await Promise.all(this.listOpenSessions().map((session) => reloadSettingsOf(session)));
    return result;
  }

  // ─── Extensions ─────────────────────────────────────────────────────────

  /**
   * Skills, commands, sub-agents, output styles, MCP servers, plugins, hooks,
   * rule files, tools, prompt sections, and context sources, each with its
   * source, state, and token estimate.
   *
   * Experimental: `harness` lists them as another Agent would have them (a
   * name, or a spec over its `extends`), without changing this runtime's
   * sessions. MCP servers are the ones this process started; a server that
   * Agent keeps but this process did not start has status `disabled`.
   * Rejects with `harness` when that Agent does not resolve.
   */
  async getInventory(options: { harness?: HarnessTarget } = {}): Promise<RuntimeInventory> {
    this.#assertActive();
    if (options.harness === undefined) return buildRuntimeInventory(this.cwd, this.report, await this.resolveModel());
    const harness = await this.getHarness(options.harness);
    const errors = agentErrors(harness);
    if (errors) throw new AgentSdkError("harness", `Agent "${harness.name}" does not resolve: ${errors}`);
    return withHarness(harness, async () => buildRuntimeInventory(this.cwd, this.report, await this.resolveModel()));
  }

  /**
   * Experimental. Resolve an Agent for this workspace: every Harness setting,
   * the layer it came from, and values a layer set but could not apply.
   * Without a target, the Agent this runtime's sessions use, as of the
   * current settings files. `name` resolves another Agent and `spec` a spec
   * object over its `extends`; sessions do not use those.
   */
  async getHarness(target: HarnessTarget = {}): Promise<ResolvedHarness> {
    this.#assertActive();
    if (target.spec === undefined && target.name === undefined) return refreshHarness();
    return resolveHarness({
      cwd: this.cwd,
      ...(target.spec !== undefined ? { spec: target.spec } : target.name !== undefined ? { name: target.name } : {}),
    });
  }

  /**
   * Experimental. Compare the resolved settings of two Agents, key by key.
   * With `prompt`, also render the first request a new session of each Agent
   * would send for it and compare the two by component (`request`). Rendering
   * calls no model, runs no tool or hook, and saves nothing; token figures
   * are estimated from sizes. Rejects with `harness` when either Agent does
   * not resolve, and with `invalid_argument` when the prompt makes no model
   * request (a local command).
   */
  async diffHarness(a: HarnessTarget, b: HarnessTarget, options: DiffHarnessOptions = {}): Promise<HarnessDiff> {
    const [left, right] = await Promise.all([this.getHarness(a), this.getHarness(b)]);
    const diff = diffHarnesses(left, right);
    if (options.prompt === undefined) return diff;
    for (const harness of [left, right]) {
      const errors = agentErrors(harness);
      if (errors) throw new AgentSdkError("harness", `Agent "${harness.name}" does not resolve: ${errors}`);
    }
    const prompt = options.prompt;
    // One after the other: each rendering runs a turn, and the output must not depend on timing.
    const renderedA = await renderFirstRequest(this.cwd, left, prompt);
    const renderedB = await renderFirstRequest(this.cwd, right, prompt);
    return {
      ...diff,
      request: diffRenderedRequests(
        prompt,
        { harness: diff.a, request: renderedA },
        { harness: diff.b, request: renderedB },
      ),
    };
  }

  /** Reload skills, commands, sub-agents, output styles, and plugins; open sessions use them from their next turn. */
  async reload(): Promise<ReloadResult> {
    this.#assertActive();
    const result = await reloadExtensions(this.cwd);
    await Promise.all(this.listOpenSessions().map((session) => reloadSettingsOf(session)));
    return result;
  }

  /**
   * Approve or reject a `.mcp.json` server in a trusted workspace. The decision
   * is saved in `scope` (default `local`); an approved server connects now.
   */
  approveMcpServer(name: string, approved: boolean, scope: ConfigScope = "local"): Promise<McpApprovalResult> {
    this.#assertActive();
    return approveMcpServer(this.cwd, name, approved, scope);
  }

  /** Reconnect a registered MCP server and report the new state. */
  reconnectMcpServer(name: string): Promise<McpReconnectResult> {
    this.#assertActive();
    return reconnectMcpServer(name);
  }

  /** Installed plugins, what the registered marketplaces offer, the marketplaces, and load errors. */
  listPlugins(): Promise<PluginViewData> {
    this.#assertActive();
    return listPlugins(this.cwd);
  }

  /** Fetch and validate a plugin without installing it. Pass the returned fingerprint to install or update it. */
  previewPlugin(pluginId: string): Promise<PluginInstallPreview> {
    this.#assertActive();
    return previewPlugin(pluginId);
  }

  /**
   * Install, update, enable, disable, or uninstall a plugin, or add, update,
   * or remove a marketplace. Registries reload right away; open sessions use
   * the change from their next turn. Returns the new plugin view.
   */
  mutatePlugin(action: PluginMutation): Promise<PluginViewData> {
    this.#assertActive();
    return mutatePlugins(this.cwd, action);
  }

  getCapabilities(): RuntimeCapabilities {
    this.#assertActive();
    return {
      builtinCommands: [...BUILTIN_COMMAND_NAMES].sort(),
      skills: getAllUserInvocableSkills().map(({ name, description }) => ({ name, description })),
      userCommands: getAllUserCommands().map(({ name, description }) => ({ name, description })),
      agents: getAllAgents().map((agent) => agent.agentType),
      outputStyle: getActiveOutputStyleName(),
    };
  }

  /** Close every open session and release the process for another runtime. */
  dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal;
    this.#disposed = true;
    this.#disposal = (async () => {
      try {
        await Promise.all([...this.#sessions.values()].map((session) => session.close()));
        await drainLifecycleEvents();
        // Hook runs delivered during the drain are recorded as decisions.
        await flushRequestTraces();
      } finally {
        try {
          await disposeRuntimeScope(this.#scope);
        } finally {
          liveRuntimes.delete(this);
        }
      }
    })();
    return this.#disposal;
  }

  /**
   * Compare the Agent a session last ran with and the one it opens with, and
   * record the new one when they differ (persisted sessions only).
   */
  async #bindHarness(
    restored: RestoredSession,
    harness: ResolvedHarness,
    persist: boolean,
  ): Promise<SessionHarnessCheck> {
    try {
      return await bindSessionHarness(this.cwd, restored, harness, persist);
    } catch (error) {
      throw new AgentSdkError("session_storage", (error as Error).message, { cause: error });
    }
  }

  async #restore(sessionId?: string): Promise<RestoredSession> {
    if (sessionId !== undefined) this.#assertSessionId(sessionId);
    try {
      return await restoreSession(this.cwd, sessionId);
    } catch (error) {
      throw toStorageError(error, sessionId, "session_restore");
    }
  }

  #assertSessionId(sessionId: string): void {
    if (!isValidSessionId(sessionId)) {
      throw new AgentSdkError("invalid_argument", `Not a session id: ${JSON.stringify(sessionId)}`);
    }
  }

  async #loadPermissionSettings(): Promise<PermissionSettings> {
    try {
      return await loadPermissionSettings(this.cwd);
    } catch (error) {
      throw new AgentSdkError("permission_settings", (error as Error).message, { cause: error });
    }
  }

  async #open(params: {
    sessionId: string;
    model: string;
    options: AgentSessionOptions;
    permissionSettings: PermissionSettings;
    restored: RestoredSession | null;
    harnessCheck?: SessionHarnessCheck;
  }): Promise<AgentSession> {
    this.#assertActive();
    const controller = await SessionController.create({
      scope: createSessionScope(),
      cwd: this.cwd,
      sessionId: params.sessionId,
      model: params.model,
      options: params.options,
      permissionSettings: params.permissionSettings,
      initialMessages: params.restored?.messages ?? [],
      initialMessageIds: params.restored?.messageIds ?? [],
      initialUsage: params.restored?.summary.totalUsage ?? { input_tokens: 0, output_tokens: 0 },
      fileHistorySnapshots: params.restored?.fileHistorySnapshots ?? [],
      revertedToolUses: params.restored?.revertedToolUses ?? [],
      onSessionReplaced: (previousId, nextId) => {
        this.#sessions.get(previousId)?.markReplaced(nextId);
        this.#sessions.delete(previousId);
        this.#sessions.set(nextId, new AgentSession(nextId, controller));
      },
      onClosed: (sessionId) => {
        this.#sessions.delete(sessionId);
      },
      onTitled: (sessionId) => {
        if (!this.#disposed) void this.#announce(sessionId).catch(() => {});
      },
    });
    if (this.#disposed) {
      await controller.close();
      this.#assertActive();
    }
    const session = new AgentSession(params.sessionId, controller, params.harnessCheck ?? null);
    this.#sessions.set(params.sessionId, session);
    return session;
  }

  #assertActive(): void {
    if (this.#disposed) throw new AgentSdkError("closed", "The runtime was disposed.");
  }
}

/**
 * Bootstrap a workspace and return its runtime. Other runtimes of this
 * process keep running alongside it.
 */
export async function createAgentRuntime(options: AgentRuntimeOptions): Promise<AgentRuntime> {
  if (!path.isAbsolute(options.cwd)) throw new TypeError("AgentRuntimeOptions.cwd must be an absolute path.");
  const scope = createRuntimeScope();
  // The command line installs its flag layer before any runtime starts; a
  // runtime starts with a copy of it unless its options carry their own.
  const processFlags = runInRuntimeScope(processRuntimeScope(), getFlagSettings);
  return runInRuntimeScope(scope, async () => {
    let runtime: AgentRuntime | undefined;
    try {
      // A definition from defineHarness() stands for an Agent target and components.
      let effective = options;
      const provenance = directComponents(options);
      if (isDefinedHarness(options.harness)) {
        const expanded = await expandDefinedHarness(options.harness, options);
        effective = expanded.options;
        provenance.unshift(...expanded.provenance);
      }
      // Before the workspace loads: a bad tool list fails creation without side
      // effects, and the Agent's tool selection is checked against these names too.
      const logger = effective.logger ?? consoleLogger;
      if (effective.tools !== undefined) registerDefinedTools(effective.tools, logger);
      registerDefinedPromptSections(effective.promptSections, effective.contextSources, logger);
      if (effective.compaction !== undefined) registerCompactionStrategy(effective.compaction);
      if (effective.permissionSteps !== undefined) registerDefinedPermissionSteps(effective.permissionSteps);
      if (effective.hooks !== undefined) registerDefinedHooks(effective.hooks, logger);
      recordSdkComponents(provenance);
      setFlagSettings(effective.flagSettings ? { ...effective.flagSettings } : processFlags);
      const report = await loadWorkspace(effective);
      await activateWorkspace(effective);
      runtime = new AgentRuntime(effective, report);
      liveRuntimes.add(runtime);
      addDefaultRuntimeScope(scope);
      if (options.services !== false) await runtime.startServices(options.services ?? {});
      return runtime;
    } catch (error) {
      if (runtime) await runtime.dispose();
      else await disposeRuntimeScope(scope);
      throw error;
    }
  });
}

/** A missing transcript is `not_found`; anything else keeps the caller's code. */
function toStorageError(
  error: unknown,
  sessionId: string | undefined,
  fallback: "session_restore" | "session_storage" = "session_storage",
): AgentSdkError {
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
    return new AgentSdkError("not_found", `No saved session ${sessionId ?? ""}`.trim() + ".", { cause: error });
  }
  return new AgentSdkError(fallback, (error as Error).message, { cause: error });
}
