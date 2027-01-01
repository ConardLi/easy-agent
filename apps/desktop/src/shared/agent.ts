/**
 * The part of the Easy Agent RPC protocol (`docs/rpc.md`) the desktop client
 * uses. Shapes come from `eagent/sdk` as type-only imports, so nothing from
 * the Agent is bundled into the client.
 */

import type {
  ConfigScope,
  ConfigSnapshot,
  EffortLevel,
  HarnessDiff,
  ImageInput,
  InsertResult,
  McpApprovalResult,
  McpReconnectResult,
  ModelCheckResult,
  ModelConnection,
  ProbeProfile,
  DiscoveryResult,
  ModelProbeResult,
  ModelProfileConfig,
  EffectiveModelMetadata,
  SaveModelsOptions,
  InteractionResponse,
  InterruptOutcome,
  PermissionMode,
  PluginInstallPreview,
  PluginViewData,
  ReloadResult,
  ResolvedHarness,
  RespondOutcome,
  RewindResult,
  RewindScope,
  RuntimeCapabilities,
  RuntimeInventory,
  SessionCheckpoint,
  SessionContext,
  SessionEvent,
  SessionHarnessCheck,
  SessionState,
  SessionProgress,
  ControlReply,
  SessionHistory,
  StoredSession,
  StoredSessionSummary,
  TurnResult,
  WorkspaceReport,
} from "eagent/sdk";
import type { Wording } from "./i18n";
import type {
  HarnessChange,
  HarnessDefinition,
  HarnessExport,
  HarnessImportPreview,
  HarnessListing,
  HarnessPromptFile,
  HarnessRenameResult,
  HarnessWriteResult,
  TraceEvent,
  TracePage,
  TraceQuery,
  TraceRequestSummary,
} from "eagent/sdk/experimental";

export type {
  ToolRenderMetadata,
  ToolRenderKind,
  HarnessChange,
  HarnessDefinition,
  HarnessExport,
  HarnessImportPreview,
  HarnessListing,
  HarnessPromptFile,
  HarnessRenameResult,
  HarnessSummary,
  HarnessWriteResult,
  DecisionKind,
  DecisionRecord,
  RequestStartedInfo,
  TraceContentStatus,
  TraceEntry,
  TraceEntryKind,
  TraceEvent,
  TracePage,
  TraceQuery,
  TraceRequestContent,
  TraceRequestSummary,
} from "eagent/sdk/experimental";

export type {
  SessionProgress,
  ControlReply,
  AgentInventoryItem,
  RequestDiff,
  BackgroundAgentInfo,
  CommandInventoryItem,
  ContextCategory,
  ContextSourceInventoryItem,
  HarnessContribution,
  HarnessIssue,
  HarnessLayerSource,
  ContextCategoryId,
  ContextItem,
  HookInventoryItem,
  InventorySource,
  McpServerInventoryItem,
  McpServerStatus,
  McpToolInfo,
  OutputStyleInventoryItem,
  PluginAvailableRow,
  PluginInstalledRow,
  PluginInstallPreview,
  PluginInventoryItem,
  PluginMarketplaceRow,
  PluginViewData,
  PromptSectionInventoryItem,
  ReloadResult,
  ResolvedHarness,
  ResolvedHarnessValue,
  RewindResult,
  RewindScope,
  RuleInventoryItem,
  RuntimeInventory,
  SessionCheckpoint,
  SessionContext,
  SessionHarnessCheck,
  SkillInventoryItem,
  TokenCount,
  ToolInventoryItem,
  ConfigScope,
  ConfigSnapshot,
  EffectiveSetting,
  ModelCheckResult,
  ModelConnection,
  ProbeProfile,
  DiscoveryResult,
  ModelProbeResult,
  ModelProfileConfig,
  EffectiveModelMetadata,
  SaveModelsOptions,
  ModelProfileInfo,
  EffortLevel,
  ImageInput,
  InteractionRequest,
  InteractionResolution,
  InteractionResponse,
  MessageParam,
  PermissionInteraction,
  PlanApprovalInteraction,
  QuestionInteraction,
  RuntimeCapabilities,
  SubAgentProgress,
  Task,
  TodoItem,
  PermissionMode,
  SessionEvent,
  SessionHistory,
  SessionState,
  SessionUsage,
  StoredSessionSummary,
  ThinkingConfig,
  ToolProgress,
  TurnResult,
} from "eagent/sdk";

export const RPC_PROTOCOL_VERSION = 1;

export interface InitializeResult {
  protocolVersion: number;
  sessionProtocolVersion: number;
  serverInfo: { name: "eagent"; version: string };
  workspace: WorkspaceReport & { cwd: string };
  capabilities: RuntimeCapabilities;
}

interface OpenSession {
  model?: string;
  permissionMode?: Exclude<PermissionMode, "yolo">;
  /** Title the session after its first task; `session/updated` reports it. */
  autoTitle?: boolean;
  /**
   * The Agent whose process opens the session; unset means the workspace's
   * default Agent. Read by the main process to pick the process, never sent
   * to the Agent.
   */
  agent?: string;
}

/** Methods the renderer may call; `initialize` and `shutdown` belong to the host. */
export interface AgentMethods {
  "runtime/capabilities": { params: Record<string, never>; result: RuntimeCapabilities };
  /** With `harness`, the components as that Agent has them (the Agent page shows Agents no process runs). */
  "runtime/inventory": { params: { harness?: { name: string } }; result: RuntimeInventory };
  "runtime/harness": { params: { name?: string }; result: ResolvedHarness };
  "runtime/diffHarness": { params: { a: { name: string }; b: { name: string }; prompt: string }; result: HarnessDiff };
  "runtime/reload": { params: Record<string, never>; result: ReloadResult };
  "harness/list": { params: Record<string, never>; result: HarnessListing };
  "harness/read": { params: { name: string }; result: HarnessDefinition };
  "harness/write": { params: { name: string; spec: Record<string, unknown> }; result: HarnessWriteResult & HarnessReload };
  "harness/writePrompt": { params: { name: string; text: string }; result: HarnessPromptFile };
  "harness/delete": { params: { name: string }; result: HarnessChange & { deleted: boolean } & HarnessReload };
  "harness/rename": { params: { from: string; to: string }; result: HarnessRenameResult & HarnessReload };
  "harness/export": { params: { name: string }; result: HarnessExport };
  "harness/previewImport": { params: { data: unknown }; result: HarnessImportPreview };
  "harness/import": {
    params: { data: unknown; fingerprint: string; name?: string; replace?: boolean };
    result: HarnessWriteResult & HarnessReload;
  };
  "harness/setProjectDefault": { params: { name: string | null }; result: { name: string; path: string } };
  "mcp/approve": { params: { name: string; approved: boolean; scope?: ConfigScope }; result: McpApprovalResult };
  "mcp/reconnect": { params: { name: string }; result: McpReconnectResult };
  "plugins/list": { params: Record<string, never>; result: PluginViewData };
  "plugins/preview": { params: { pluginId: string }; result: PluginInstallPreview };
  "plugins/install": { params: { pluginId: string; scope?: ConfigScope; fingerprint: string }; result: PluginViewData };
  "plugins/update": { params: { pluginId: string; scope?: ConfigScope; fingerprint: string }; result: PluginViewData };
  "plugins/enable": { params: { pluginId: string; scope?: ConfigScope }; result: PluginViewData };
  "plugins/disable": { params: { pluginId: string; scope?: ConfigScope }; result: PluginViewData };
  "plugins/uninstall": { params: { pluginId: string; scope?: ConfigScope; keepData?: boolean }; result: PluginViewData };
  "marketplace/add": { params: { source: string }; result: PluginViewData };
  "marketplace/update": { params: { name: string }; result: PluginViewData };
  "marketplace/remove": { params: { name: string }; result: PluginViewData };
  "session/context": { params: { sessionId: string }; result: SessionContext };
  /** A page of the session's request and decision records (experimental). */
  "session/trace": { params: { sessionId: string } & Omit<TraceQuery, "signal">; result: TracePage };
  "session/create": { params: OpenSession & { persist?: boolean }; result: { sessionId: string; state: SessionState } };
  "session/resume": {
    params: OpenSession & { sessionId?: string };
    /** `harness` compares the Agent the session last ran with and the one it continues with. */
    result: { sessionId: string; state: SessionState; harness?: SessionHarnessCheck };
  };
  "session/list": { params: { limit?: number; includeArchived?: boolean }; result: { sessions: StoredSessionSummary[] } };
  "session/history": { params: { sessionId: string }; result: SessionHistory };
  "session/read": { params: { sessionId: string }; result: StoredSession };
  "session/rename": { params: { sessionId: string; title: string }; result: { session: StoredSessionSummary } };
  "session/fork": { params: { sessionId: string; title?: string; fromMessage?: string }; result: { session: StoredSessionSummary } };
  "session/checkpoints": { params: { sessionId: string }; result: { checkpoints: SessionCheckpoint[] } };
  "session/rewind": { params: { sessionId: string; toMessage?: string; scope: RewindScope; paths?: string[]; dryRun?: boolean }; result: RewindResult };
  "session/delete": { params: { sessionId: string }; result: Record<string, never> };
  "session/archive": { params: { sessionId: string; archived: boolean }; result: { session: StoredSessionSummary } };
  "session/send": { params: { sessionId: string; input: string; queue?: boolean; images?: ImageInput[] }; result: TurnResult };
  "session/insert": { params: { sessionId: string; input: string; images?: ImageInput[] }; result: InsertResult };
  "session/command": { params: { sessionId: string; name: string; args?: string[] }; result: TurnResult };
  "session/respond": { params: { sessionId: string; requestId: string; response: InteractionResponse }; result: { outcome: RespondOutcome } };
  "session/progress": { params: { sessionId: string }; result: SessionProgress };
  "session/pause": { params: { sessionId: string }; result: SessionProgress };
  "session/continue": { params: { sessionId: string }; result: SessionProgress };
  "session/cancel": { params: { sessionId: string }; result: SessionProgress };
  "session/control": { params: { sessionId: string; input: string; turnId?: string }; result: ControlReply | { action: "input" } };
  "session/interrupt": { params: { sessionId: string }; result: { outcome: InterruptOutcome } };
  "session/state": { params: { sessionId: string }; result: SessionState };
  "session/close": { params: { sessionId: string }; result: Record<string, never> };
  "session/retryAutoReview": { params: { sessionId: string }; result: Record<string, never> };
  "session/setPermissionMode": {
    params: { sessionId: string; mode: PermissionMode; confirmYolo?: true; scopeRevision?: string };
    result: Record<string, never>;
  };
  "session/revokePermissionGrant": { params: { sessionId: string; grantId: string }; result: Record<string, never> };
  "session/setModel": { params: { sessionId: string; model: string }; result: Record<string, never> };
  "session/setThinking": { params: { sessionId: string; thinking: "on" | "off" | number }; result: Record<string, never> };
  "session/setEffort": { params: { sessionId: string; effort: EffortLevel | null }; result: Record<string, never> };
  "session/stopBackgroundAgent": { params: { sessionId: string; agentId: string }; result: { stopped: boolean } };
  "config/read": { params: Record<string, never>; result: ConfigSnapshot };
  "config/write": { params: { scope: ConfigScope; key: string; value: unknown }; result: { reload: string } };
  "workspace/trust": { params: { trusted: boolean }; result: { trusted: boolean } };
  "models/check": { params: { model: string }; result: ModelCheckResult };
  "models/discover": { params: { connection: ModelConnection; operationId?: string }; result: DiscoveryResult };
  "models/probe": { params: { profile: ProbeProfile; operationId?: string }; result: ModelProbeResult };
  "models/metadata": { params: { profile: ModelProfileConfig }; result: EffectiveModelMetadata };
  "models/save": { params: SaveModelsOptions; result: { saved: string[] } };
  "models/cancel": { params: { operationId: string }; result: { cancelled: boolean } };
  "models/list": { params: { model: string }; result: { models: string[] } };
}

/** The process that handled an Agent change uses an affected Agent and reloaded it. */
interface HarnessReload {
  reloaded: boolean;
}

export type AgentMethod = keyof AgentMethods;
export type ParamsOf<M extends AgentMethod> = AgentMethods[M]["params"];
export type ResultOf<M extends AgentMethod> = AgentMethods[M]["result"];

export const AGENT_METHODS = [
  "runtime/capabilities",
  "runtime/inventory",
  "runtime/harness",
  "runtime/diffHarness",
  "runtime/reload",
  "harness/list",
  "harness/read",
  "harness/write",
  "harness/writePrompt",
  "harness/delete",
  "harness/rename",
  "harness/export",
  "harness/previewImport",
  "harness/import",
  "harness/setProjectDefault",
  "mcp/approve",
  "mcp/reconnect",
  "plugins/list",
  "plugins/preview",
  "plugins/install",
  "plugins/update",
  "plugins/enable",
  "plugins/disable",
  "plugins/uninstall",
  "marketplace/add",
  "marketplace/update",
  "marketplace/remove",
  "session/context",
  "session/trace",
  "session/create",
  "session/resume",
  "session/list",
  "session/read",
  "session/history",
  "session/rename",
  "session/fork",
  "session/checkpoints",
  "session/rewind",
  "session/delete",
  "session/archive",
  "session/send",
  "session/insert",
  "session/command",
  "session/respond",
  "session/progress",
  "session/pause",
  "session/continue",
  "session/cancel",
  "session/control",
  "session/interrupt",
  "session/state",
  "session/close",
  "session/retryAutoReview",
  "session/setPermissionMode",
  "session/revokePermissionGrant",
  "session/setModel",
  "session/setThinking",
  "session/setEffort",
  "session/stopBackgroundAgent",
  "config/read",
  "config/write",
  "workspace/trust",
  "models/check",
  "models/discover",
  "models/probe",
  "models/metadata",
  "models/save",
  "models/cancel",
  "models/list",
] as const satisfies readonly AgentMethod[];

/** A JSON-RPC error, or a failure of the process behind it (`code` 0). */
export interface RpcErrorInfo {
  code: number;
  message: string;
  data?: unknown;
}

export type CallOutcome<T> = { ok: true; result: T } | { ok: false; error: RpcErrorInfo };

/** One Agent process of a workspace, as the renderer sees it. */
export type HostStatus =
  | { state: "starting" }
  | {
      state: "ready";
      init: InitializeResult;
      trust: "persisted" | "session";
      /** The Agent the process runs, and the hash of its settings when it started. */
      harness: { name: string; hash: string };
    }
  /**
   * `beforeReady`: the process ended (or could not be started) before it finished initializing.
   * `sessions`: the sessions open in the process when it exited; a turn running in one ended with it.
   * `message` is worded when shown, so it follows a change of language.
   */
  | { state: "crashed"; message: Wording; restarting: boolean; beforeReady?: boolean; sessions?: string[] }
  | { state: "stopped" };

/** A session open in one of a workspace's Agent processes. */
export interface OpenSessionInfo {
  sessionId: string;
  /** The Agent of the process that has it open. */
  agent: string;
}

export interface AgentEventMessage {
  workspaceId: string;
  event: SessionEvent;
}

/** A saved session of the workspace was renamed, archived, brought back, or titled. */
export interface AgentSessionUpdatedMessage {
  workspaceId: string;
  session: StoredSessionSummary;
}

export type RequestPurpose = TraceRequestSummary["purpose"];

/** A request going out, a request finished, or a decision, of a session the process has open. */
export interface AgentTraceMessage {
  workspaceId: string;
  event: TraceEvent;
}

export interface AgentLogMessage {
  workspaceId: string;
  level: "warn" | "error";
  message: string;
}
