/**
 * Public types of the Easy Agent session SDK.
 *
 * Everything a frontend sees — options, state snapshots, events, interaction
 * requests and responses — is a plain JSON-serializable object, so the same
 * shapes can cross a process boundary unchanged.
 */

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { LoopTerminationReason } from "../core/agenticLoop.js";
import type {
  ContextBasis,
  ContextBreakdown,
  ContextCategory,
  ContextCategoryId,
  ContextComponent,
  ContextItem,
  ContextPart,
  ContextRequest,
} from "../core/queryEngine/contextBreakdown.js";
import type {
  DiffViewData,
  MemoryPickerItem,
  PermissionsViewData,
  PluginAvailableRow,
  PluginInstalledRow,
  PluginMarketplaceRow,
  PluginViewData,
  ResumeSessionInfo,
} from "../core/queryEngine/types.js";
import type { PluginMutation } from "../core/queryEngine/commands/plugin.js";
import type { PluginInstallPreview } from "../plugins/install.js";
import type { SettingSource } from "../config/sources.js";
import type { TokenWarningResult } from "../context/autoCompact.js";
import type { AutoReviewStatus } from "../permissions/autoModeState.js";
export type { AutoReviewStatus, AutoReviewFailure } from "../permissions/autoModeState.js";
import type { PermissionMode } from "../permissions/permissions.js";
import type { PermissionGrant, PermissionScope } from "../permissions/types.js";
import type { AsyncAgentEntry } from "../state/asyncAgentStore.js";
export type { McpServerConfig } from "../types/mcp.js";
export type { SessionHarnessCheck } from "../harness/session.js";
import type { BashProgress } from "../state/bashProgressStore.js";
import type { McpProgress } from "../state/mcpProgressStore.js";
import type { SubAgentProgress } from "../state/subAgentProgressStore.js";
import type { TaskMode } from "../state/taskModeStore.js";
import type { ToolStatus } from "../state/toolStatusStore.js";
import type { ToolResult, UserQuestion } from "../tools/Tool.js";
import type { ModelProtocol } from "../services/api/providers/profile.js";
import type { Authentication, ProtocolOptions } from "../config/modelSchema.js";
import type { EffectiveModelMetadata } from "../config/modelMetadata.js";
import type { Usage } from "../types/message.js";
import type { Task } from "../types/task.js";
import type { TodoItem } from "../types/todo.js";
import type { EffortLevel, ThinkingConfig } from "../utils/thinking.js";
import type { DefinedHook } from "./defineHook.js";
import type { DefinedPermissionStep } from "./definePermissionStep.js";
import type { DefinedTool } from "./defineTool.js";
import type { DefinedContextSource, DefinedPromptSection } from "./definePrompt.js";

export type {
  BashProgress,
  ContextBasis,
  ContextCategory,
  ContextCategoryId,
  ContextComponent,
  ContextItem,
  ContextPart,
  ContextRequest,
  DiffViewData,
  EffortLevel,
  LoopTerminationReason,
  McpProgress,
  MemoryPickerItem,
  MessageParam,
  PermissionMode,
  PermissionGrant,
  PermissionScope,
  PermissionsViewData,
  PluginAvailableRow,
  PluginInstalledRow,
  PluginInstallPreview,
  PluginMarketplaceRow,
  PluginMutation,
  PluginViewData,
  ResumeSessionInfo,
  SubAgentProgress,
  Task,
  TaskMode,
  ThinkingConfig,
  TodoItem,
  TokenWarningResult,
  ToolStatus,
  Usage,
  UserQuestion,
};

/**
 * Version of the event, state, and interaction shapes. Additive changes keep
 * the number; removing a field or changing its meaning bumps it.
 */
export const SESSION_PROTOCOL_VERSION = 1;

// ─── Runtime ──────────────────────────────────────────────────────────────

/** Destination for startup warnings and bootstrap errors. */
export interface RuntimeLogger {
  warn(message: string): void;
  error(message: string): void;
}

/** How MCP servers and plugin services are brought up. */
export interface StartServicesOptions {
  /** Connect the MCP servers configured in settings. Default true. */
  mcpServers?: boolean;
  /**
   * Wait for plugin services before resolving. When false, MCP and plugin
   * services start in the background and failures are reported as warnings.
   * Default true.
   */
  wait?: boolean;
}

export interface AgentRuntimeOptions {
  /** Absolute workspace directory. */
  cwd: string;
  /**
   * `persisted` uses the saved workspace trust decision. `session` trusts the
   * workspace for this process only, without saving the decision.
   */
  trust?: "persisted" | "session";
  /**
   * The command-line settings layer (`--settings` file contents plus inline
   * flags such as model, mode, maxTurns, toolSearch). Installed for the whole
   * process; omit it to keep the layer that is already installed.
   */
  flagSettings?: Record<string, unknown>;
  /** Extra plugin directories to load from disk. */
  pluginDirs?: readonly string[];
  /** Tighten permissions of local data directories at startup. Default true. */
  hardenPrivateData?: boolean;
  /** Start MCP and plugin services during creation, or `false` to call `startServices()` later. */
  services?: StartServicesOptions | false;
  /** Where startup warnings go. Defaults to the console. */
  logger?: RuntimeLogger;
  /**
   * The Agent this runtime's sessions use: a name from `harnesses` in the
   * user settings, a spec object resolved over its `extends`, or a
   * definition from `defineHarness()`,
   * whose components are installed before those of the other options.
   * Defaults to `default`. Creation fails with code `harness` when the Agent
   * does not resolve.
   */
  harness?: HarnessTarget | import("./defineHarness.js").DefinedHarness;
  /**
   * Tools from `defineTool()` that
   * this runtime's sessions can call, next to the built-in ones. The Agent's
   * `tools.include` and `tools.exclude` select among them by name. Creation
   * fails with code `tool` when a name is already taken; no tool is replaced.
   */
  tools?: readonly DefinedTool[];
  /**
   * Prompt sections from `definePromptSection()` that this runtime's sessions put in the
   * dynamic block of their system prompt. The Agent's `prompt.sections`
   * turns them off, replaces their text, or moves them by name. Creation
   * fails with code `prompt` when a name is taken or `after` names no section.
   */
  promptSections?: readonly DefinedPromptSection[];
  /**
   * Context sources from `defineContextSource()`, placed like
   * `promptSections`; each shows what its `load` returns under its title.
   */
  contextSources?: readonly DefinedContextSource[];
  /**
   * A strategy from `defineCompactionStrategy()` that makes this runtime's compaction
   * summaries in place of the built-in one: automatic compaction, `/compact`,
   * and compaction after a prompt-too-long error. `compaction.*` settings
   * still decide when compaction runs. Creation fails with code `compaction`
   * for a value `defineCompactionStrategy()` did not return.
   */
  compaction?: import("./defineCompactionStrategy.js").DefinedCompactionStrategy;
  /**
   * Permission steps from `definePermissionStep()`, placed among the built-in steps for every
   * tool call of this runtime's sessions. Creation fails with code
   * `permission_step` when two steps share an id, two replace one built-in
   * step, or a position names no step.
   */
  permissionSteps?: readonly DefinedPermissionStep[];
  /**
   * Hooks from `defineHook()` that
   * observe this runtime's model requests, permission decisions, compaction,
   * and session ends. Creation fails with code `hook` when two share an id.
   */
  hooks?: readonly DefinedHook[];
}

/**
 * An Agent by name (default `default`), a spec object resolved
 * over its `extends`, or the Agent a saved session last ran with. One of them.
 */
export interface HarnessTarget {
  name?: string;
  spec?: unknown;
  /**
   * A session id, or `true` for the workspace's most recent session: the
   * Agent that session last ran with, `default` for one saved before Agents
   * were recorded. When that Agent no longer exists, or was a spec passed
   * directly, `default` runs with a warning. A session that cannot be read
   * selects nothing, so the workspace's default Agent applies and resuming
   * it reports the error.
   */
  session?: string | true;
}

/** Experimental. Options of `AgentRuntime.diffHarness()`. */
export interface DiffHarnessOptions {
  /** Also render the first request each Agent would send for this input, and compare the two. */
  prompt?: string;
}

/** One saved session of the workspace. */
// ─── Settings ─────────────────────────────────────────────────────────────

/** A settings file a frontend may write. */
export type ConfigScope = "user" | "project" | "local";

export interface ConfigSourceInfo {
  source: SettingSource;
  /** Absolute file path; null for command-line flags. */
  path: string | null;
  exists: boolean;
  /** False for project and local files while the workspace is not trusted. */
  applied: boolean;
  /** Display-safe contents: inline secrets are `[redacted]`, `${VAR}` references stay. */
  values: Record<string, unknown>;
  parseError?: string;
  validationErrors?: string[];
}

export interface EffectiveSetting {
  /** Display-safe value. Lists merge across sources; `env`, `enabledPlugins`, `mcpServers`, `modelRoles` merge by key. */
  value: unknown;
  /** The settings layer that set the value last, or "default". */
  source: SettingSource | "default";
  /** Every source that contributed. */
  sources: SettingSource[];
  /** When a change takes effect: "next turn", "next request", "restart", … */
  reload: string;
}

export interface ModelProfileInfo {
  protocol: ModelProtocol;
  model: string;
  /** Optional user-defined label. Display the upstream model ID when omitted. */
  displayName?: string;
  /** The base URL requests go to. */
  baseURL: string;
  /** The `apiKey` entry as shown: a `${VAR}` reference, `[redacted]`, or null when unset. */
  apiKey: string | null;
  /** Whether a key resolved, after `${VAR}` interpolation. */
  hasApiKey: boolean;
  authentication: Authentication;
  metadata: EffectiveModelMetadata;
  protocolOptions?: ProtocolOptions;
  credentialSource: "helper" | "apiKey" | "none";
  /** Header names; values are not returned. */
  headers: string[];
  maxTokens?: number;
  /** The settings layer that declared the profile. */
  source: SettingSource;
}

export interface ConfigSnapshot {
  workspaceTrusted: boolean;
  /** Every source in priority order, low to high. */
  sources: ConfigSourceInfo[];
  effective: Record<string, EffectiveSetting>;
  models: { profiles: Record<string, ModelProfileInfo>; defaultModel: string | null; warnings: string[] };
  /** Keys a project or local file cannot set. */
  userOnlyKeys: string[];
}

export interface ModelCheckResult {
  ok: boolean;
  protocol: ModelProtocol;
  model: string;
  latencyMs: number;
  /** Why the request failed, with credentials taken out. */
  error?: string;
}

export interface StoredSessionSummary {
  sessionId: string;
  cwd: string;
  startedAt: string;
  updatedAt: string;
  model: string;
  /**
   * Experimental. The Agent the session last ran with and the hash of its
   * settings then; `default` without a hash for sessions saved before
   * Agents were recorded.
   */
  harness: { name: string; hash?: string };
  messageCount: number;
  totalUsage: Usage;
  /** First prompt the user typed; context the engine adds is skipped. */
  firstPrompt: string;
  /** Title set with `renameSession()`, or written by the model after the first turn. */
  title?: string;
  /** `user` for a title set with `renameSession()`, `generated` for one the model wrote. */
  titleSource?: "user" | "generated";
  /** Set with `archiveSession()`; `listSessions()` leaves archived sessions out unless asked. */
  archived?: boolean;
}

/** Options of `runtime.listSessions()`. */
export interface ListSessionsOptions {
  /** At most this many, most recent first. */
  limit?: number;
  /** Also list archived sessions. Default false. */
  includeArchived?: boolean;
}

/**
 * A saved session of the workspace changed: renamed, archived or brought
 * back, or titled after its first turn. From `runtime.subscribeSessions()`.
 */
export interface SessionListEvent {
  type: "session_updated";
  /** The session as `listSessions()` now reports it. */
  session: StoredSessionSummary;
}

/** A saved session read without opening it. */
export interface StoredSession {
  summary: StoredSessionSummary;
  messages: MessageParam[];
}

/** Read-only display segments before the current model context, oldest first. */
export interface SessionHistory {
  segments: MessageParam[][];
  revertedToolUses: string[];
}

/** Commands, skills, and agents the workspace offers. */
export interface RuntimeCapabilities {
  /** Built-in slash command names, sorted. */
  builtinCommands: string[];
  /** Skills a user can invoke as `/<name>`. */
  skills: Array<{ name: string; description: string }>;
  /** User-defined commands loaded from command directories. */
  userCommands: Array<{ name: string; description: string }>;
  /** Sub-agent types available to the Agent tool. */
  agents: string[];
  /** Active output style name. */
  outputStyle: string;
}

// ─── Runtime inventory ────────────────────────────────────────────────────

/**
 * Where an item is configured: built in, a settings layer, a plugin, or the
 * SDK caller (`createAgentRuntime({ tools, promptSections, contextSources })`).
 */
export type InventorySource = "built-in" | SettingSource | "plugin" | "sdk";

/** A token count; `estimated` when it comes from character counts rather than the provider. */
export interface TokenCount {
  value: number;
  estimated: boolean;
}

interface InventoryItemBase {
  /** Unique within its list, e.g. `skill:project:review`. */
  id: string;
  name: string;
  source: InventorySource;
  /** Owning plugin, when `source` is `plugin`. */
  pluginId?: string;
  /** File the item is defined in; for a component of a plugin extension, the extension entry. */
  path?: string;
  /** Experimental. For a component of a plugin extension: SHA-256 (first 16 hex digits) of the entry file as loaded. */
  hash?: string;
  /** Experimental. For a component the SDK caller gave through `defineHarness()`: that definition's name. */
  harness?: string;
  /** Takes part in sessions: listed to the model, connected, loaded, or run. */
  enabled: boolean;
  /** Why the item is off or limited, when that is not plain from the other fields. */
  reason?: string;
}

export interface SkillInventoryItem extends InventoryItemBase {
  kind: "skill";
  description: string;
  whenToUse?: string;
  argumentHint?: string;
  /** `model`: listed to the model; `manual`: only `/name`; `paths`: listed once a matching file is touched. */
  invocation: "model" | "manual" | "paths";
  paths?: string[];
  /** For `paths` skills: a matching file was touched, so the skill is listed now. */
  activated?: boolean;
  allowedTools: string[];
  /** Runs in a forked sub-agent context. */
  fork: boolean;
  /** Its line in the system prompt's skill list; zero when not listed. */
  listing: TokenCount;
  /** The skill body, loaded into the conversation when the skill runs. */
  body: TokenCount;
}

export interface CommandInventoryItem extends InventoryItemBase {
  kind: "command";
  description: string;
  argumentHint?: string;
}

export interface AgentInventoryItem extends InventoryItemBase {
  kind: "agent";
  description: string;
  model?: string;
  tools?: string[];
  /** Its line in the system prompt's sub-agent list. */
  listing: TokenCount;
}

export interface OutputStyleInventoryItem extends InventoryItemBase {
  kind: "output_style";
  description: string;
  active: boolean;
  /** Prompt text the style adds while active. */
  prompt: TokenCount;
}

export type McpServerStatus =
  | "connected"
  | "pending"
  | "failed"
  | "disabled"
  /** A `.mcp.json` server nobody approved or rejected yet. */
  | "awaiting_approval"
  /** A `.mcp.json` server listed in `disabledMcpjsonServers`. */
  | "rejected"
  /** In `.mcp.json` of an untrusted workspace. */
  | "ignored";

export interface McpToolInfo {
  name: string;
  description: string;
  readOnly: boolean;
  /** Offered by name only until ToolSearch loads it. */
  deferred: boolean;
  schema: TokenCount;
}

export interface McpServerInventoryItem extends InventoryItemBase {
  kind: "mcp_server";
  transport: "stdio" | "http" | "sse";
  /** stdio command line, without environment values. */
  command?: string;
  url?: string;
  status: McpServerStatus;
  error?: string;
  tools: McpToolInfo[];
}

export interface PluginInventoryItem extends InventoryItemBase {
  kind: "plugin";
  marketplace: string;
  version: string;
  description?: string;
  author?: string;
  /** Settings layer that enabled it. */
  scope?: "user" | "project" | "local";
  components: {
    skills: string[];
    commands: string[];
    agents: string[];
    outputStyles: string[];
    hooks: string[];
    mcpServers: string[];
    lspServers: string[];
  };
  /** Ships hooks, MCP, or LSP servers. */
  hasExecutableComponents: boolean;
  /** False when enabled from a project or local file of an untrusted workspace: its executables do not run. */
  executablesTrusted: boolean;
  /**
   * Experimental. The plugin's extension entry (`extensions` in plugin.json),
   * its hash, whether its code components are loaded, why not, and their ids.
   */
  extensions?: { entry: string; hash: string; loaded: boolean; reason?: string; components: string[] };
  errors: string[];
  warnings: string[];
}

export interface HookInventoryItem extends InventoryItemBase {
  kind: "hook";
  /** Stable key for hooks.include/exclude; independent of array position. */
  selectionKey?: string;
  event: string;
  matcher?: string;
  command: string;
  /** Seconds. */
  timeout: number;
  shell?: string;
}

export interface RuleInventoryItem extends InventoryItemBase {
  kind: "rule";
  /** `global`: user-wide AGENT.md; `ancestor`: a parent directory; `project`: the workspace; `memory`: the memory index. */
  scope: "global" | "ancestor" | "project" | "memory";
  /** Matched by `agentMdExcludes`. */
  excluded: boolean;
  lines: number;
  tokens: TokenCount;
}

export interface ToolInventoryItem extends InventoryItemBase {
  kind: "tool";
  description: string;
  readOnly: boolean;
  /** MCP server that provides the tool. */
  mcpServer?: string;
  /** Offered by name only until ToolSearch loads it, for the runtime's default model. */
  deferred: boolean;
  schema: TokenCount;
}

/**
 * A section of the system prompt: built in (`source: "built-in"`) or added by
 * the Agent (`source: "user"`, since Agents live in the user settings).
 */
export interface PromptSectionInventoryItem extends InventoryItemBase {
  kind: "prompt_section";
  description: string;
  /** `static`: identity and coding instructions; `dynamic`: the sections after them. */
  block: "static" | "dynamic";
  /** Present when the Agent supplies the text: which setting it comes from, as a sentence. */
  replacedBy?: string;
  /** The file the Agent's text is read from, when the spec references one. */
  file?: string;
  /** For a dynamic section the Agent places: the section it follows. */
  after?: string;
  /**
   * The section's text when it does not depend on the session: the identity
   * (built in or the Agent's), and a section the Agent replaces or adds.
   */
  text?: string;
  /** The Agent setting that turns it off or replaces it. */
  specKey?: string;
  /** For a section the SDK caller defined: evaluated once per session prompt, or every turn. */
  evaluation?: "session" | "turn";
  /** For a section the SDK caller defined: the characters its text may hold. */
  maxChars?: number;
}

/**
 * A permission step: built in, or added by the SDK caller (`source: "sdk"`).
 * `order` is its index in each permission mode's evaluation order, absent for
 * a mode that does not run it; a replaced built-in step has `enabled: false`
 * and names the step in its place.
 */
export interface PermissionStepInventoryItem extends InventoryItemBase {
  kind: "permission_step";
  description: string;
  /** For a built-in step: a custom step may take its place. */
  replaceable: boolean;
  /** For a custom step: where it was placed. */
  position?: { before?: string; after?: string; replace?: string };
  /** For a replaced built-in step: the id of the custom step in its place. */
  replacedBy?: string;
  order: { default?: number; plan?: number; auto?: number; yolo?: number };
}

/** Where dynamic context comes from: AGENT.md files, memory, the environment, git status, the skill and sub-agent listings. */
export interface ContextSourceInventoryItem extends InventoryItemBase {
  kind: "context_source";
  description: string;
  /** The Agent setting that turns it off, such as `context.gitStatus`; `prompt.sections` for one the SDK caller defined. */
  specKey: string;
  /** For a source the SDK caller defined: where the Agent's text replaces it, the section it follows, when it is evaluated, and its size limit. */
  replacedBy?: string;
  after?: string;
  evaluation?: "session" | "turn";
  maxChars?: number;
}

/** Everything the workspace runtime has loaded, with sources and state. */
export interface RuntimeInventory {
  workspaceTrusted: boolean;
  /** Project configuration ignored because the workspace is not trusted. */
  ignoredProjectConfig: string[];
  skills: SkillInventoryItem[];
  commands: CommandInventoryItem[];
  agents: AgentInventoryItem[];
  outputStyles: OutputStyleInventoryItem[];
  mcpServers: McpServerInventoryItem[];
  plugins: PluginInventoryItem[];
  hooks: HookInventoryItem[];
  rules: RuleInventoryItem[];
  tools: ToolInventoryItem[];
  promptSections: PromptSectionInventoryItem[];
  contextSources: ContextSourceInventoryItem[];
  /** Experimental. Built-in permission steps and the ones `createAgentRuntime({ permissionSteps })` added. */
  permissionSteps: PermissionStepInventoryItem[];
  /**
   * Experimental. Every code component: those the SDK caller gave (directly
   * or through `defineHarness()`) and those of plugin extensions, with where
   * each comes from. Tools, sections, and steps are also in their own lists.
   */
  codeComponents: CodeComponentInventoryItem[];
}

/** Experimental. A component given as code: by the SDK caller or a plugin's extension entry. */
export interface CodeComponentInventoryItem extends InventoryItemBase {
  kind: "tool" | "prompt_section" | "context_source" | "compaction_strategy" | "permission_step" | "hook";
  source: "sdk" | "plugin";
  description: string;
  /** For a hook: the event it observes. */
  event?: string;
}

export interface ReloadResult {
  plugins: { enabled: number; disabled: number };
  /** Registry sizes after the reload. */
  skills: number;
  commands: number;
  agents: number;
  outputStyles: number;
  /** Plugin MCP servers started and stopped. */
  mcpStarted: string[];
  mcpStopped: string[];
  errors: string[];
}

export interface McpApprovalResult {
  name: string;
  approved: boolean;
  /** Settings file the decision went to. */
  scope: ConfigScope;
  /** Connection state afterwards; null when the server is not running. */
  status: McpServerStatus | null;
  error?: string;
}

export interface McpReconnectResult {
  name: string;
  status: McpServerStatus;
  error?: string;
  toolCount: number;
}

// ─── Session context ──────────────────────────────────────────────────────

export type SessionContext = ContextBreakdown;

// ─── Session options ──────────────────────────────────────────────────────

export type InteractionKind = "permission" | "plan_approval" | "question";

/**
 * Automatic answers for interaction requests. A handler takes precedence over
 * delivering the request to the frontend.
 */
export interface InteractionHandlers {
  permission?: (request: PermissionInteraction) => PermissionResponse | Promise<PermissionResponse>;
  plan_approval?: (request: PlanApprovalInteraction) => PlanApprovalResponse | Promise<PlanApprovalResponse>;
  question?: (request: QuestionInteraction) => QuestionResponse | Promise<QuestionResponse>;
}

export interface AgentSessionOptions {
  /** Model name or profile id. Defaults to the workspace model setting. */
  model?: string;
  /** Initial permission mode. Defaults to the `mode` setting. */
  permissionMode?: PermissionMode;
  /**
   * Tool-turn limit used when neither `--max-turns` nor the `maxTurns` setting
   * is set. Defaults to the agentic loop limit.
   */
  defaultMaxTurns?: number;
  /**
   * Request kinds the frontend answers through `respond()`. Kinds that are
   * neither listed nor handled get the safe default: permission and plan
   * approval are denied, questions are cancelled. Default: all kinds.
   */
  interactions?: readonly InteractionKind[];
  handlers?: InteractionHandlers;
  /**
   * Start a turn automatically when the session is idle and a background
   * agent result or team message arrives. Default true.
   */
  autoWake?: boolean;
  /** Write the session transcript and file-history checkpoints. Default true. */
  persist?: boolean;
  /**
   * After the first task (skipping standalone greetings), have the background model (`modelRoles.background`,
   * else the session's model) write a short title for a session that has
   * none; `runtime.subscribeSessions()` reports it. The Agent's
   * `session.autoTitle: false` turns it off. Default false.
   */
  autoTitle?: boolean;
}

// ─── Interactions ─────────────────────────────────────────────────────────

interface InteractionBase {
  /** Unique id; pass it to `respond()`. */
  id: string;
  /** Turn that raised the request. */
  turnId: string | null;
}

interface ToolInteraction extends InteractionBase {
  /** The tool call awaiting the decision; matches `tool_started.toolUseId`. */
  toolUseId: string | null;
}

/** A tool call that needs the user's confirmation. */
export interface PermissionInteraction extends ToolInteraction {
  /** Display metadata for ConnectModel. Only the runtime can authorize the operation. */
  connection?: import("../permissions/types.js").ModelConnectionPreview;
  kind: "permission";
  /** Only this exact scope can be remembered by an allow_always response. */
  sessionGrant?: Omit<PermissionGrant, "id">;
  /** Why this request needs human confirmation. */
  reason?: string;
  /** Review status at the time of the decision, for reviewer prompts only. */
  autoReview?: AutoReviewStatus;
  toolName: string;
  /** Presentation only; never an authorization grant. */
  render?: import("./toolDisplay.js").ToolRenderMetadata;
  input: Record<string, unknown>;
  summary: string;
  risk: string;
  /** Legacy display hint. Never a rule or authorization token. */
  ruleHint: string;
}

/** The model asks to leave plan mode with the plan below. */
export interface PlanApprovalInteraction extends ToolInteraction {
  kind: "plan_approval";
  toolName: string;
  input: Record<string, unknown>;
  summary: string;
  risk: string;
  ruleHint: string;
  planContent: string | null;
  planFilePath: string;
}

/** AskUserQuestion: one or more multiple-choice questions. */
export interface QuestionInteraction extends InteractionBase {
  kind: "question";
  questions: UserQuestion[];
}

export type InteractionRequest = PermissionInteraction | PlanApprovalInteraction | QuestionInteraction;

export type PermissionResponse = { decision: "allow_once" } | { decision: "allow_always" } | { decision: "deny" };

export type PlanApprovalResponse =
  | {
      decision: "approve";
      /** Drop the planning conversation and start a fresh turn that implements the plan. */
      clearContext?: boolean;
      /**
       * Allow Write, Edit, and npm/npx commands for the rest of the session.
       * Defaults to true when `clearContext` is set, false otherwise.
       */
      acceptEdits?: boolean;
    }
  | {
      decision: "reject";
      /** When given, a follow-up turn asks the model to revise the plan. */
      feedback?: string;
    };

export type QuestionResponse = { answers: Record<string, string> } | { cancelled: true };

export type InteractionResponse = PermissionResponse | PlanApprovalResponse | QuestionResponse;

/** Why a pending request stopped being pending. */
export type InteractionResolution = "response" | "handler" | "interrupt" | "turn_end" | "closed";

export type RespondOutcome = "resolved" | "stale";

// ─── State ────────────────────────────────────────────────────────────────

export interface ContextUsage {
  /** Estimated tokens of the conversation in the context window. */
  tokens: number;
  window: number;
  /** Rounded percentage of the window in use. */
  percent: number;
}

/**
 * Why a turn failed. Configuration errors add `code: "configuration"` and,
 * when no model can be chosen, the `reason` and the selectable profile IDs, so
 * a frontend can word the remedy its own way.
 */
export interface TurnFailure {
  name: string;
  message: string;
  code?: "configuration";
  reason?: import("../config/values.js").ConfigurationReason;
  profiles?: string[];
}

export interface SessionUsage {
  /** Cumulative usage of the session. */
  total: Usage;
  /** Usage of the most recent turn, null before the first turn completes. */
  turn: Usage | null;
  /** Usage of the most recent model request. */
  lastCall: Usage | null;
  context: ContextUsage | null;
}

/** A background agent as seen by frontends. */
export type BackgroundAgentInfo = Omit<AsyncAgentEntry, "abortController" | "ownerScopeId">;

export type { SessionProgress, ProgressStep } from "../core/sessionControl.js";
export type { ControlReply } from "./session/controlInput.js";

export interface SessionState {
  progress?: import("../core/sessionControl.js").SessionProgress;
  /** Current tool display declarations, including tools in restored messages. */
  toolDisplay?: Record<string, import("./toolDisplay.js").ToolRenderMetadata>;
  sessionId: string;
  cwd: string;
  /** A turn (model run or local command) is in progress. */
  busy: boolean;
  turnId: string | null;
  model: string;
  modelSource: "default" | "session";
  permissionMode: PermissionMode;
  permissionScope?: PermissionScope;
  permissionGrants?: PermissionGrant[];
  autoReview?: AutoReviewStatus;
  taskMode: TaskMode;
  /** Thinking configuration the next request will use. */
  thinking: ThinkingConfig;
  /** Reasoning effort override, null for the model default. */
  effort: EffortLevel | null;
  messages: MessageParam[];
  usage: SessionUsage;
  pendingRequests: InteractionRequest[];
  todos: TodoItem[];
  tasks: Task[];
  backgroundAgents: BackgroundAgentInfo[];
  /**
   * Write, Edit, and MultiEdit calls in `messages` whose file changes a
   * `files` rewind restored; the conversation still holds them. Kept in the
   * transcript, so it survives resume and forks.
   */
  revertedToolUses: string[];
}

// ─── Checkpoints ──────────────────────────────────────────────────────────

/** A prompt the conversation can go back to. */
export interface SessionCheckpoint {
  /** Pass to `rewind()` or `forkSession({ fromMessage })`. */
  id: string;
  /** Index of the prompt in `SessionState.messages`. */
  messageIndex: number;
  /** The prompt as typed; a skill or command reads `/name args`. */
  prompt: string;
  /** Whether the files can be restored to how they were before this prompt. */
  files: boolean;
}

/** What a rewind restores: the files, the conversation, or both. */
export type RewindScope = "files" | "conversation" | "both";

export interface RewindOptions {
  /**
   * Checkpoint id to go back to: the state just before that prompt. Without
   * it, a `files` rewind restores the files to before the first edit the
   * session tracked; the other scopes need it.
   */
  to?: string;
  scope: RewindScope;
  /**
   * Limit a `files` rewind to these files, relative to the session's working
   * directory or absolute; the other tracked files stay as they are.
   */
  paths?: string[];
  /** Report what would change without changing anything. */
  dryRun?: boolean;
}

export interface RewindResult {
  scope: RewindScope;
  dryRun: boolean;
  /** The checkpoint gone back to; null for a `files` rewind to the start. */
  checkpoint: SessionCheckpoint | null;
  /** Messages removed from the conversation; 0 when the conversation stays. */
  messagesRemoved: number;
  /**
   * Files restored, or that would be restored, relative to the workspace when
   * inside it, with the lines added and removed by restoring them. Only edits
   * made by the Write, Edit, and MultiEdit tools of this session are tracked.
   */
  files: { paths: string[]; insertions: number; deletions: number };
}

// ─── Turns ────────────────────────────────────────────────────────────────

/** An image sent with a turn. */
export interface ImageInput {
  /** Base64-encoded bytes. */
  data: string;
  /** `image/png`, `image/jpeg`, `image/gif`, or `image/webp`. */
  mimeType: string;
}

export interface SendOptions {
  /** Time limit for send(), in integer milliseconds. Includes queueing and plan follow-ups.
   * Omit for no time limit. Does not roll back side effects. */
  timeoutMs?: number;
  /** Wait for this session to become idle before sending ordinary input. */
  queue?: boolean;
  /** Images the model sees with the input, after the text. */
  images?: readonly ImageInput[];
}

/**
 * What started a turn: user input, a background result that woke the idle
 * session, or a follow-up the session runs after a plan decision.
 */
export type TurnSource = "user" | "background" | "plan_followup" | "feedback_followup";

export type TurnContinuation = "plan_followup" | "feedback_followup";

export interface TurnResult {
  /** Standalone control handled locally without sending a model message. */
  control?: import("./session/controlInput.js").ControlReply;
  /** Null when nothing ran, including a timeout in the queue. */
  turnId: string | null;
  /** False when there was nothing to do. */
  handled: boolean;
  /** How the agentic loop stopped; absent for local commands. */
  reason?: LoopTerminationReason;
  /** Explanation and next step when a time, turn or repeated failure limit was reached. */
  stopMessage?: string;
  /** Tool turns the agentic loop ran. */
  toolTurns?: number;
  /** The submission deadline expired. User cancellation also aborts a turn but omits this flag. */
  timedOut?: true;
  /** Turns the session ran afterwards on its own (plan follow-ups). */
  followUps: TurnResult[];
}

/** What became of input given to `insert()`. */
export interface InsertResult {
  /** Standalone control handled locally without sending a model message. */
  control?: import("./session/controlInput.js").ControlReply;
  /**
   * `inserted`: it joined the running turn before the turn's next model
   * request. `queued`: the turn made no further request (it ended, was
   * interrupted, or ran a local command), or no turn was running, so the
   * input ran as a turn of its own. `blocked`: a UserPromptSubmit hook
   * stopped it and nothing was added.
   */
  outcome: "inserted" | "queued" | "blocked";
  /** The turn it joined or ran as. */
  turnId: string | null;
  /** For `queued`: the result of the turn it ran as. */
  result?: TurnResult;
  /** For `blocked`: the hook's reason. */
  reason?: string;
}

export type InterruptOutcome = "permission_denied" | "question_cancelled" | "turn_aborted" | "idle";

/** Extended thinking for the session: adaptive or budgeted (`"on"`), off, or a token budget. */
export type ThinkingSetting = "on" | "off" | number;

export interface ShellResult {
  output: string;
  isError: boolean;
}

// ─── Events ───────────────────────────────────────────────────────────────

export type ToolProgress =
  | { kind: "status"; status: ToolStatus | null }
  | { kind: "bash"; progress: BashProgress | null }
  | { kind: "mcp"; progress: McpProgress | null }
  | { kind: "subagent"; progress: SubAgentProgress | null };

/** Structured result of a local command that opens a view. */
export type CommandView =
  | { type: "resume_picker"; sessions: ResumeSessionInfo[] }
  | { type: "diff"; data: DiffViewData }
  | { type: "memory_picker"; items: MemoryPickerItem[] }
  | { type: "permissions"; data: PermissionsViewData }
  | { type: "plugins"; data: PluginViewData };

export type SessionEventBody =
  // Session
  | { type: "state_snapshot"; state: SessionState }
  | { type: "messages_changed"; messages: MessageParam[] }
  | { type: "usage_changed"; usage: SessionUsage }
  | { type: "progress_changed"; progress: import("../core/sessionControl.js").SessionProgress }
  | { type: "auto_review_changed"; autoReview: AutoReviewStatus }
  | { type: "mode_changed"; mode: PermissionMode; previousMode: PermissionMode }
  | { type: "permission_grants_changed"; permissionGrants: PermissionGrant[] }
  | { type: "model_changed"; model: string; source: "default" | "session" }
  /** Extended thinking or reasoning effort changed, from `setThinking()`, `setEffort()`, `/think`, or `/effort`. */
  | { type: "thinking_changed"; thinking: ThinkingConfig; effort: EffortLevel | null }
  | { type: "task_mode_changed"; mode: TaskMode }
  | { type: "todos_changed"; todos: TodoItem[] }
  | { type: "tasks_changed"; tasks: Task[] }
  | { type: "background_agents_changed"; agents: BackgroundAgentInfo[] }
  | { type: "session_cleared" }
  | { type: "session_replaced"; sessionId: string; messages: MessageParam[]; totalUsage: Usage }
  /**
   * `rewind()` restored the files, the conversation, or both. `messages` is the
   * conversation afterwards; `messageIndex` is where the checkpoint's prompt
   * was, null for a files rewind to the start; `files` are the restored paths.
   * `paths` is set when the rewind was limited to some files.
   * `revertedToolUses` are the Write, Edit, and MultiEdit calls whose edits a
   * files rewind undid while the conversation kept them.
   * A conversation rewind is followed by `messages_changed`.
   */
  | {
      type: "session_rewound";
      scope: RewindScope;
      checkpointId: string | null;
      messageIndex: number | null;
      messages: MessageParam[];
      files: string[];
      paths?: string[];
      revertedToolUses: string[];
    }
  | { type: "notice"; tone: "info" | "error"; title: string; body: string }
  // Turns
  | { type: "turn_started"; turnId: string; input: string; source: TurnSource; runsModel: boolean }
  | {
      type: "turn_completed";
      turnId: string;
      handled: boolean;
      reason?: LoopTerminationReason;
      toolTurns?: number;
      stopMessage?: string;
      continuation?: TurnContinuation;
    }
  | { type: "turn_failed"; turnId: string; error: TurnFailure }
  | { type: "text_delta"; text: string }
  | { type: "thinking_started" }
  | { type: "thinking_delta"; thinking: string }
  | { type: "thinking_completed"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "assistant_message"; message: MessageParam }
  | {
      type: "tool_started";
      toolUseId: string;
      name: string;
      render?: import("./toolDisplay.js").ToolRenderMetadata;
      subAgentProgress?: SubAgentProgress;
    }
  /**
   * The next fragment of a tool call's input JSON while the model writes it.
   * Concatenated in order, the fragments of one `toolUseId` make up its input;
   * they arrive after `tool_started` and before the `assistant_message` that
   * commits the call.
   */
  | { type: "tool_input_delta"; toolUseId: string; partialJson: string }
  | { type: "tool_progress"; toolUseId: string; progress: ToolProgress }
  | {
      type: "tool_completed";
      toolUseId: string;
      name: string;
      render?: import("./toolDisplay.js").ToolRenderMetadata;
      input: Record<string, unknown>;
      result: ToolResult;
    }
  | { type: "tool_results"; message: MessageParam }
  | { type: "request_opened"; request: InteractionRequest }
  | { type: "request_resolved"; requestId: string; kind: InteractionKind; resolution: InteractionResolution }
  | { type: "api_retry"; attempt: number; maxRetries: number; delayMs: number; message: string }
  | { type: "stream_restart"; reason: "max_tokens_escalation" | "reactive_compact" | "stream_retry" }
  | { type: "token_warning"; warning: TokenWarningResult }
  | {
      type: "compacted";
      trigger: "auto" | "manual" | "micro";
      summary?: string;
      /** Set when the runtime's compaction strategy made the summary. */
      strategy?: import("./defineCompactionStrategy.js").CompactionReport;
    }
  | { type: "error"; message: string }
  // Local commands
  | { type: "command_progress"; title: string; message: string; spinnerLabel: string }
  | { type: "command_output"; kind: "info" | "error"; message: string }
  | { type: "command_view"; view: CommandView }
  | { type: "editor_requested"; filePath: string; label: string };

/** Every event type, for consumers that validate or route events by type. */
export const SESSION_EVENT_TYPES = [
  "state_snapshot",
  "messages_changed",
  "usage_changed",
  "progress_changed",
  "auto_review_changed",
  "mode_changed",
  "permission_grants_changed",
  "model_changed",
  "thinking_changed",
  "task_mode_changed",
  "todos_changed",
  "tasks_changed",
  "background_agents_changed",
  "session_cleared",
  "session_replaced",
  "session_rewound",
  "notice",
  "turn_started",
  "turn_completed",
  "turn_failed",
  "text_delta",
  "thinking_started",
  "thinking_delta",
  "thinking_completed",
  "redacted_thinking",
  "assistant_message",
  "tool_started",
  "tool_input_delta",
  "tool_progress",
  "tool_completed",
  "tool_results",
  "request_opened",
  "request_resolved",
  "api_retry",
  "stream_restart",
  "token_warning",
  "compacted",
  "error",
  "command_progress",
  "command_output",
  "command_view",
  "editor_requested",
] as const satisfies readonly SessionEventBody["type"][];

// Fails to compile when an event type is missing from the list above.
type MissingEventTypes = Exclude<SessionEventBody["type"], (typeof SESSION_EVENT_TYPES)[number]>;
const _everyEventTypeListed: [MissingEventTypes] extends [never] ? true : MissingEventTypes = true;
void _everyEventTypeListed;

/** Every event carries the session id and a per-session sequence number. */
export type SessionEvent = SessionEventBody & {
  sessionId: string;
  /** Increases by one per event; a snapshot carries the sequence it reflects. */
  seq: number;
};

export type SessionEventListener = (event: SessionEvent) => void;
