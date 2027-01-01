/**
 * Easy Agent RPC protocol, version 1.
 *
 * JSON-RPC 2.0 over stdio, one message per line. The client calls methods on
 * the server; the server answers each request and pushes session events as
 * `session/event` notifications. Interaction requests (permission, plan
 * approval, question) arrive as `request_opened` events and are answered with
 * `session/respond`, so a client handles one kind of server-to-client message.
 *
 * The zod schemas below validate what clients send, and the published JSON
 * Schema (`docs/rpc-protocol.schema.json`) is generated from them. Server-to-client
 * shapes are described with schemas too, so the published document covers
 * both directions; the server builds those messages from SDK types and the
 * tests validate real traffic against the schema.
 *
 * Versioning follows the session SDK: adding methods, params, result fields,
 * or event fields keeps the version; removing or changing the meaning of any
 * of them bumps it. Unknown params and fields must be ignored by both sides.
 */

import { z } from "zod";
import { SESSION_EVENT_TYPES } from "../sdk/types.js";
import { DECISION_KINDS } from "../trace/decisionTypes.js";
import { REQUEST_PURPOSES, TRACE_ENTRY_KINDS } from "../trace/traceView.js";
import {
  ModelConnectionSchema,
  ProbeProfileSchema,
  DiscoveryResultSchema,
  ModelProbeResultSchema,
} from "../services/api/modelDiscovery.js";
import { EffectiveModelMetadataSchema } from "../config/modelMetadata.js";
import { SaveModelsSchema } from "../sdk/config.js";
import {
  ModelProfileSchema,
  ModelProtocolSchema,
  AuthenticationSchema,
  ProtocolOptionsSchema,
} from "../config/modelSchema.js";

export const RPC_PROTOCOL_VERSION = 1;
export const SUPPORTED_RPC_PROTOCOL_VERSIONS: readonly number[] = [RPC_PROTOCOL_VERSION];

/** JSON-RPC error codes. -32768..-32000 is reserved; the server range is -32099..-32000. */
export const RpcErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** The session SDK rejected the call; `data.code` is the SDK error code. */
  AgentError: -32000,
  /** A method other than `initialize` arrived before `initialize` succeeded. */
  NotInitialized: -32001,
  /** The client's protocol version is not supported; `data.supported` lists the versions. */
  UnsupportedProtocolVersion: -32002,
  /** No open session has this id; `data.sessionId` echoes it. */
  SessionNotFound: -32003,
  /** `initialize` was called twice. */
  AlreadyInitialized: -32004,
} as const;

// ─── Shared shapes ────────────────────────────────────────────────────────

const RequestId = z.union([z.string(), z.number()]);
const SessionId = z.string().min(1);
const InteractionKind = z.enum(["permission", "plan_approval", "question"]);
const InitialPermissionMode = z.enum(["default", "plan", "auto"]);
const PermissionMode = z.enum(["default", "plan", "auto", "yolo"]);
const SessionGrant = z.object({ toolName: z.string(), target: z.string(), cwd: z.string() });
const PermissionScope = z.object({
  revision: z.string(),
  workspace: z.string(),
  fileRoots: z.array(z.string()),
  sandboxEnabled: z.boolean(),
  allowWrite: z.array(z.string()),
  denyWrite: z.array(z.string()),
  denyRead: z.array(z.string()),
  allowedDomains: z.array(z.string()),
  deniedDomains: z.array(z.string()),
  yoloBlockedReason: z.string().optional(),
});

const AutoReviewStatus = z.object({
  status: z.enum(["ready", "degraded", "paused", "off"]),
  reason: z
    .enum(["incompatible", "timeout", "missing_verdict", "malformed_verdict", "configuration", "unavailable"])
    .optional(),
  message: z.string().optional(),
  canRetry: z.boolean(),
});

const PermissionResponse = z.object({ decision: z.enum(["allow_once", "allow_always", "deny"]) });
const PlanApprovalResponse = z.union([
  z.object({
    decision: z.literal("approve"),
    clearContext: z.boolean().optional(),
    acceptEdits: z.boolean().optional(),
  }),
  z.object({ decision: z.literal("reject"), feedback: z.string().optional() }),
]);
const QuestionResponse = z.union([
  z.object({ answers: z.record(z.string(), z.string()) }),
  z.object({ cancelled: z.literal(true) }),
]);
export const InteractionResponseSchema = z.union([PermissionResponse, PlanApprovalResponse, QuestionResponse]);

const ToolRenderSchema = z.object({
  kind: z.enum(["generic", "terminal", "diff", "read", "search", "web", "subagent", "question"]),
  summaryKey: z.string().optional(),
});

const ToolInteractionFields = {
  id: z.string(),
  turnId: z.string().nullable(),
  toolUseId: z.string().nullable(),
  toolName: z.string(),
  render: ToolRenderSchema.optional(),
  input: z.record(z.string(), z.unknown()),
  summary: z.string(),
  risk: z.string(),
  ruleHint: z.string(),
};

export const InteractionRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("permission"),
    sessionGrant: SessionGrant.optional(),
    ...ToolInteractionFields,
    reason: z.string().optional(),
    autoReview: AutoReviewStatus.optional(),
  }),
  z.object({
    kind: z.literal("plan_approval"),
    ...ToolInteractionFields,
    planContent: z.string().nullable(),
    planFilePath: z.string(),
  }),
  z.object({
    kind: z.literal("question"),
    id: z.string(),
    turnId: z.string().nullable(),
    questions: z.array(
      z
        .object({
          question: z.string(),
          header: z.string().optional(),
          options: z.array(z.object({ label: z.string(), description: z.string().optional() }).loose()),
          multiSelect: z.boolean().optional(),
        })
        .loose(),
    ),
  }),
]);

const SessionProgressSchema = z.object({
  turnId: z.string().nullable(),
  state: z.enum(["idle", "running", "paused", "cancelling", "cancelled", "completed", "failed"]),
  models: z.number().int().nonnegative(),
  background: z.number().int().nonnegative(),
  waiting: z.array(z.enum(["permission", "plan_approval", "question"])),
  completed: z.number().int().nonnegative(),
  steps: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      state: z.enum(["queued", "checking", "running", "completed", "failed", "denied", "cancelled", "interrupted"]),
    }),
  ),
});
const ControlReplySchema = z.object({
  action: z.enum(["progress", "pause", "continue", "cancel"]),
  progress: SessionProgressSchema,
});

const TurnResultSchema: z.ZodType = z.lazy(() =>
  z.object({
    turnId: z.string().nullable(),
    handled: z.boolean(),
    control: ControlReplySchema.optional(),
    reason: z.enum(["completed", "aborted", "model_error", "max_turns", "blocking_limit"]).optional(),
    toolTurns: z.number().int().optional(),
    stopMessage: z.string().optional(),
    timedOut: z.literal(true).optional(),
    followUps: z.array(TurnResultSchema),
  }),
);

const InsertResultSchema = z.object({
  control: ControlReplySchema.optional(),
  outcome: z.enum(["inserted", "queued", "blocked"]),
  turnId: z.string().nullable(),
  result: TurnResultSchema.optional(),
  reason: z.string().optional(),
});

const StoredSessionSummarySchema = z
  .object({
    sessionId: z.string(),
    cwd: z.string(),
    startedAt: z.string(),
    updatedAt: z.string(),
    model: z.string(),
    /** Experimental. The Agent the session last ran with; `default` without a hash for sessions saved before Agents were recorded. */
    harness: z.object({ name: z.string(), hash: z.string().optional() }),
    messageCount: z.number().int(),
    totalUsage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).loose(),
    firstPrompt: z.string(),
    title: z.string().optional(),
    titleSource: z.enum(["user", "generated"]).optional(),
    archived: z.boolean().optional(),
  })
  .loose();

/** Session state; the fields are those of the SDK's `SessionState`. */
const SessionStateSchema = z
  .object({
    toolDisplay: z.record(z.string(), ToolRenderSchema).optional(),
    sessionId: z.string(),
    cwd: z.string(),
    busy: z.boolean(),
    progress: SessionProgressSchema.optional(),
    turnId: z.string().nullable(),
    model: z.string(),
    permissionMode: PermissionMode,
    permissionGrants: z.array(SessionGrant.extend({ id: z.string() })).optional(),
    permissionScope: PermissionScope.optional(),
    autoReview: AutoReviewStatus.optional(),
    messages: z.array(z.object({ role: z.string(), content: z.unknown() }).loose()),
    pendingRequests: z.array(InteractionRequestSchema),
    revertedToolUses: z.array(z.string()),
  })
  .loose();

const TokenCountSchema = z.object({ value: z.number().int().nonnegative(), estimated: z.boolean() });
const InventorySourceSchema = z.enum(["built-in", "user", "project", "local", "flag", "policy", "plugin", "sdk"]);
const McpServerStatusSchema = z.enum([
  "connected",
  "pending",
  "failed",
  "disabled",
  "awaiting_approval",
  "rejected",
  "ignored",
]);

/** Fields every inventory item has; each list adds the fields of its kind. */
const inventoryItem = <K extends string>(kind: K, fields: z.ZodRawShape = {}) =>
  z
    .object({
      kind: z.literal(kind),
      id: z.string(),
      name: z.string(),
      source: InventorySourceSchema,
      pluginId: z.string().optional(),
      path: z.string().optional(),
      hash: z.string().optional(),
      harness: z.string().optional(),
      enabled: z.boolean(),
      reason: z.string().optional(),
      ...fields,
    })
    .loose();

const PluginScopeSchema = z.enum(["user", "project", "local"]);

const PluginComponentNamesSchema = z
  .object({
    skills: z.array(z.string()),
    agents: z.array(z.string()),
    commands: z.array(z.string()),
    outputStyles: z.array(z.string()),
    hooks: z.array(z.string()),
    mcpServers: z.array(z.string()),
    lspServers: z.array(z.string()).optional(),
  })
  .loose();

const PluginViewSchema = z
  .object({
    installed: z.array(
      z
        .object({
          pluginId: z.string(),
          name: z.string(),
          marketplace: z.string(),
          version: z.string(),
          enabled: z.boolean(),
          scope: PluginScopeSchema.optional(),
          components: z.record(z.string(), z.number().int()),
          componentNames: PluginComponentNamesSchema,
          hasExecutableComponents: z.boolean(),
          warnings: z.array(z.string()),
          errorCount: z.number().int(),
          executablesTrusted: z.boolean(),
        })
        .loose(),
    ),
    available: z.array(z.object({ pluginId: z.string(), name: z.string(), marketplace: z.string() }).loose()),
    marketplaces: z.array(
      z
        .object({
          name: z.string(),
          kind: z.enum(["local", "git"]),
          location: z.string(),
          lastUpdated: z.string(),
          pluginCount: z.number().int().nullable(),
          error: z.string().optional(),
        })
        .loose(),
    ),
    errors: z.array(z.object({ pluginId: z.string(), scope: z.string(), message: z.string() })),
    projectTrusted: z.boolean(),
  })
  .loose();

const PluginPreviewSchema = z
  .object({
    pluginId: z.string(),
    version: z.string(),
    fingerprint: z.string(),
    description: z.string().optional(),
    components: PluginComponentNamesSchema,
    hasExecutableComponents: z.boolean(),
    warnings: z.array(z.string()),
    errors: z.array(z.string()),
  })
  .loose();

const RuntimeInventorySchema = z
  .object({
    workspaceTrusted: z.boolean(),
    ignoredProjectConfig: z.array(z.string()),
    skills: z.array(
      inventoryItem("skill", {
        description: z.string(),
        invocation: z.enum(["model", "manual", "paths"]),
        listing: TokenCountSchema,
        body: TokenCountSchema,
      }),
    ),
    commands: z.array(inventoryItem("command", { description: z.string() })),
    agents: z.array(inventoryItem("agent", { description: z.string(), listing: TokenCountSchema })),
    outputStyles: z.array(inventoryItem("output_style", { active: z.boolean(), prompt: TokenCountSchema })),
    mcpServers: z.array(
      inventoryItem("mcp_server", {
        transport: z.enum(["stdio", "http", "sse"]),
        status: McpServerStatusSchema,
        error: z.string().optional(),
        tools: z.array(
          z
            .object({ name: z.string(), readOnly: z.boolean(), deferred: z.boolean(), schema: TokenCountSchema })
            .loose(),
        ),
      }),
    ),
    plugins: z.array(
      inventoryItem("plugin", {
        marketplace: z.string(),
        version: z.string(),
        executablesTrusted: z.boolean(),
        extensions: z
          .object({
            entry: z.string(),
            hash: z.string(),
            loaded: z.boolean(),
            reason: z.string().optional(),
            components: z.array(z.string()),
          })
          .optional(),
        errors: z.array(z.string()),
      }),
    ),
    hooks: z.array(
      inventoryItem("hook", {
        event: z.string(),
        command: z.string(),
        timeout: z.number(),
        selectionKey: z.string().optional(),
      }),
    ),
    rules: z.array(
      inventoryItem("rule", {
        scope: z.enum(["global", "ancestor", "project", "memory"]),
        excluded: z.boolean(),
        lines: z.number().int(),
        tokens: TokenCountSchema,
      }),
    ),
    tools: z.array(
      inventoryItem("tool", {
        readOnly: z.boolean(),
        mcpServer: z.string().optional(),
        deferred: z.boolean(),
        schema: TokenCountSchema,
      }),
    ),
    promptSections: z.array(
      inventoryItem("prompt_section", {
        description: z.string(),
        block: z.enum(["static", "dynamic"]),
        replacedBy: z.string().optional(),
        text: z.string().optional(),
        file: z.string().optional(),
        after: z.string().optional(),
        specKey: z.string().optional(),
        evaluation: z.enum(["session", "turn"]).optional(),
        maxChars: z.number().int().positive().optional(),
      }),
    ),
    contextSources: z.array(
      inventoryItem("context_source", {
        description: z.string(),
        specKey: z.string(),
        replacedBy: z.string().optional(),
        after: z.string().optional(),
        evaluation: z.enum(["session", "turn"]).optional(),
        maxChars: z.number().int().positive().optional(),
      }),
    ),
    permissionSteps: z.array(
      inventoryItem("permission_step", {
        description: z.string(),
        replaceable: z.boolean(),
        position: z
          .object({ before: z.string().optional(), after: z.string().optional(), replace: z.string().optional() })
          .optional(),
        replacedBy: z.string().optional(),
        order: z.object({
          default: z.number().int().optional(),
          plan: z.number().int().optional(),
          auto: z.number().int().optional(),
          yolo: z.number().int().optional(),
        }),
      }),
    ),
    /** Experimental: components given as code by the SDK caller or a plugin's extension entry. */
    codeComponents: z
      .array(
        z
          .object({
            kind: z.enum([
              "tool",
              "prompt_section",
              "context_source",
              "compaction_strategy",
              "permission_step",
              "hook",
            ]),
            id: z.string(),
            name: z.string(),
            source: z.enum(["sdk", "plugin"]),
            pluginId: z.string().optional(),
            path: z.string().optional(),
            hash: z.string().optional(),
            harness: z.string().optional(),
            enabled: z.boolean(),
            reason: z.string().optional(),
            description: z.string(),
            event: z.string().optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

const ContextItemSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    tokens: z.number().int().nonnegative(),
    source: z.string().optional(),
    pluginId: z.string().optional(),
  })
  .loose();

const ContextCategoryIdSchema = z.enum(["system", "tools", "mcp", "skills", "plugins", "rules", "messages"]);

const ContextComponentSchema = z
  .object({
    id: z.string(),
    part: z.enum(["system", "tools", "messages", "request"]),
    category: ContextCategoryIdSchema.nullable(),
    item: z.string().nullable(),
    bytes: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative(),
    count: z.number().int().positive(),
  })
  .loose();

const SessionContextSchema = z
  .object({
    model: z.string(),
    contextWindow: z.number().int(),
    estimated: z.boolean(),
    basis: z.enum(["request", "estimate"]),
    used: z.number().int().nonnegative(),
    free: z.number().int().nonnegative(),
    conversationTokens: z.number().int().nonnegative(),
    autoCompactThreshold: z.number().int().nonnegative(),
    categories: z.array(
      z.object({
        id: ContextCategoryIdSchema,
        tokens: z.number().int().nonnegative(),
        items: z.array(ContextItemSchema),
      }),
    ),
    totals: z.object({
      systemPrompt: z.number().int(),
      memory: z.number().int(),
      tools: z.number().int(),
      conversation: z.number().int(),
    }),
    toolSearch: z.object({ enabled: z.boolean(), deferred: z.array(z.string()), loaded: z.array(z.string()) }).loose(),
    components: z.array(ContextComponentSchema),
    request: z
      .object({
        requestId: z.string(),
        startedAt: z.string(),
        turnId: z.string().optional(),
        protocol: z.string(),
        model: z.string(),
        bytes: z.number().int().nonnegative(),
        inputTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative(),
        cacheReadTokens: z.number().int().nonnegative().optional(),
        cacheWriteTokens: z.number().int().nonnegative().optional(),
        tokens: z
          .object({
            method: z.enum(["count", "estimate"]),
            countError: z.enum(["unsupported", "failed"]).optional(),
            system: z.number().int().nonnegative(),
            tools: z.number().int().nonnegative(),
            messages: z.number().int().nonnegative(),
          })
          .loose(),
        unsent: z.object({
          messages: z.number().int().nonnegative(),
          bytes: z.number().int().nonnegative(),
          tokens: z.number().int().nonnegative(),
        }),
      })
      .loose()
      .optional(),
  })
  .loose();

// Request and decision records (experimental).

const RequestPurposeSchema = z.enum(REQUEST_PURPOSES);
const DecisionKindSchema = z.enum(DECISION_KINDS);
const TraceEntryKindSchema = z.enum(TRACE_ENTRY_KINDS);
const TraceAgentSchema = z.object({ id: z.string(), type: z.string() }).loose();
const TraceSizeSchema = z
  .object({ bytes: z.number().int().nonnegative(), tokens: z.number().int().nonnegative(), hash: z.string() })
  .loose();

const TraceRequestSummarySchema = z
  .object({
    requestId: z.string(),
    purpose: RequestPurposeSchema,
    parentRequestId: z.string().optional(),
    sessionId: z.string().optional(),
    turnId: z.string().optional(),
    agent: TraceAgentSchema.optional(),
    startedAt: z.string(),
    protocol: z.string(),
    model: z.object({ requested: z.string().optional(), sent: z.string() }).loose(),
    params: z.record(z.string(), z.unknown()),
    system: TraceSizeSchema,
    tools: TraceSizeSchema.extend({ count: z.number().int().nonnegative() }),
    messages: TraceSizeSchema.extend({
      count: z.number().int().nonnegative(),
      bySource: z.record(z.string(), z.unknown()),
    }),
    result: z.record(z.string(), z.unknown()).optional(),
    tokenCount: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

const DecisionRecordSchema = z
  .object({
    decisionId: z.string(),
    kind: DecisionKindSchema,
    source: z.string(),
    time: z.string(),
    sessionId: z.string().optional(),
    parentRequestId: z.string().optional(),
    turnId: z.string().optional(),
    agent: TraceAgentSchema.optional(),
    toolUseId: z.string().optional(),
    requestId: z.string().optional(),
    outcome: z.string(),
    reason: z.string().optional(),
    error: z.string().optional(),
    durationMs: z.number().optional(),
    input: z.object({ bytes: z.number().int(), hash: z.string(), keys: z.array(z.string()).optional() }).optional(),
    detail: z.record(z.string(), z.unknown()),
  })
  .loose();

const TraceEntrySchema = z.union([
  z
    .object({
      kind: z.literal("request"),
      cursor: z.string(),
      request: TraceRequestSummarySchema,
      contentStatus: z.enum(["none", "skipped", "recorded", "incomplete", "omitted"]),
      redaction: z
        .object({
          redactions: z.number().int().nonnegative(),
          omitted: z.number().int().nonnegative(),
          truncated: z.number().int().nonnegative(),
        })
        .optional(),
      content: z
        .object({
          body: z.record(z.string(), z.unknown()).nullable(),
          bodyHash: z.string(),
          endpoint: z.string().optional(),
          headers: z.record(z.string(), z.string()).optional(),
          output: z.array(z.unknown()).nullable().optional(),
          events: z.array(z.unknown()).nullable().optional(),
          eventsTruncated: z.boolean().optional(),
        })
        .loose()
        .optional(),
    })
    .loose(),
  z.object({ kind: z.literal("decision"), cursor: z.string(), decision: DecisionRecordSchema }).loose(),
  z
    .object({
      kind: z.literal("token_count"),
      cursor: z.string(),
      requestId: z.string(),
      tokenCount: z.object({ status: z.enum(["counted", "unsupported", "failed"]) }).loose(),
    })
    .loose(),
]);

const TracePageSchema = z
  .object({
    sessionId: z.string(),
    source: z.enum(["file", "memory"]),
    entries: z.array(TraceEntrySchema),
    cursor: z.string(),
    hasMore: z.boolean(),
    level: z.enum(["off", "summary", "full"]).optional(),
    missing: z.boolean().optional(),
    skippedLines: z.number().int().nonnegative(),
    incompleteTail: z.boolean(),
    dropped: z.number().int().nonnegative(),
    writeErrors: z
      .object({
        dropped: z.number().int().nonnegative(),
        failedWrites: z.number().int().nonnegative(),
        lastError: z.string().optional(),
      })
      .optional(),
    missed: z.number().int().nonnegative().optional(),
  })
  .loose();

/** `session/traceEvent` params: a request going out, a request finished, or a decision. */
export const TraceEventSchema = z.union([
  z
    .object({
      type: z.literal("request_started"),
      sessionId: z.string(),
      request: z
        .object({
          requestId: z.string(),
          purpose: RequestPurposeSchema,
          parentRequestId: z.string().optional(),
          turnId: z.string().optional(),
          agent: TraceAgentSchema.optional(),
          protocol: z.string(),
          model: z.string(),
          startedAt: z.string(),
        })
        .loose(),
    })
    .loose(),
  z.object({ type: z.literal("request_completed"), sessionId: z.string(), request: TraceRequestSummarySchema }).loose(),
  z.object({ type: z.literal("decision"), sessionId: z.string(), decision: DecisionRecordSchema }).loose(),
]);

const RewindScopeSchema = z.enum(["files", "conversation", "both"]);

const SessionCheckpointSchema = z
  .object({ id: z.string(), messageIndex: z.number().int().nonnegative(), prompt: z.string(), files: z.boolean() })
  .loose();

const HarnessLayerSchema = z.enum(["built-in", "user", "harness", "project", "local", "environment", "flag", "policy"]);
const HarnessContributionSchema = z
  .object({ source: HarnessLayerSchema, detail: z.string().optional(), value: z.unknown().optional() })
  .loose();

const HarnessName = z.string().min(1);

/** Experimental: one Agent in `harness/list`. */
const HarnessSummarySchema = z
  .object({
    name: z.string(),
    builtIn: z.boolean(),
    defined: z.boolean(),
    description: z.string().optional(),
    extends: z.string().optional(),
    dependents: z.array(z.string()),
    projectDefault: z.boolean(),
    errors: z.array(z.string()),
  })
  .loose();

/** Experimental: what an Agent change did; `affected` names the Agents whose settings can change. */
const HarnessChangeSchema = z
  .object({
    name: z.string(),
    spec: z.record(z.string(), z.unknown()).nullable(),
    affected: z.array(z.string()),
    /** The server's runtime uses an affected Agent and was reloaded. */
    reloaded: z.boolean(),
  })
  .loose();

/** Experimental: every Harness setting of an Agent and the layer it came from. */
const ResolvedHarnessSchema = z
  .object({
    name: z.string(),
    /** Present when the workspace's default Agent, or the session the runtime was started for, chose `name`. */
    selectedBy: z
      .union([
        z.object({ source: z.literal("local"), path: z.string().nullable() }),
        z.object({ source: z.literal("session"), sessionId: z.string() }),
      ])
      .optional(),
    chain: z.array(z.string()),
    values: z.record(
      z.string(),
      z
        .object({
          /** Absent when the setting is unset. */
          value: z.unknown().optional(),
          source: HarnessLayerSchema,
          detail: z.string().optional(),
          applied: z.boolean(),
          contributions: z.array(HarnessContributionSchema),
          ignored: z.array(HarnessContributionSchema.extend({ reason: z.string() })),
          overridesHarness: z.object({ harness: z.string(), value: z.unknown().optional() }).optional(),
        })
        .loose(),
    ),
    issues: z.array(
      z
        .object({
          level: z.enum(["error", "warning"]),
          message: z.string(),
          harness: z.string().optional(),
          path: z.string().optional(),
        })
        .loose(),
    ),
    hash: z.string(),
  })
  .loose();

const HarnessDiffSideSchema = z
  .object({ value: z.unknown().optional(), source: HarnessLayerSchema, detail: z.string().optional() })
  .loose();
const RequestComponentSideSchema = z
  .object({ bytes: z.number().int().nonnegative(), tokens: z.number().int().nonnegative(), hash: z.string() })
  .loose();
const RenderedRequestSummarySchema = z
  .object({
    harness: z.object({ name: z.string(), hash: z.string() }),
    protocol: z.string(),
    model: z.string(),
    params: z.record(z.string(), z.unknown()),
    tokens: z.object({ system: z.number(), tools: z.number(), messages: z.number(), total: z.number() }).loose(),
    components: z.number().int().nonnegative(),
  })
  .loose();

/** Experimental: two Agents compared key by key, and with a prompt their first requests by component. */
const HarnessDiffSchema = z
  .object({
    a: z.object({ name: z.string(), hash: z.string() }),
    b: z.object({ name: z.string(), hash: z.string() }),
    differences: z.array(z.object({ path: z.string(), a: HarnessDiffSideSchema, b: HarnessDiffSideSchema }).loose()),
    request: z
      .object({
        prompt: z.string(),
        /** Token figures are estimated from sizes; nothing was sent. */
        estimated: z.literal(true),
        a: RenderedRequestSummarySchema,
        b: RenderedRequestSummarySchema,
        params: z.array(z.object({ key: z.string(), a: z.unknown().optional(), b: z.unknown().optional() }).loose()),
        components: z.array(
          z
            .object({
              id: z.string(),
              kind: z.enum(["prompt_section", "context_source", "tool", "message"]),
              change: z.enum(["added", "removed", "changed"]),
              a: RequestComponentSideSchema.optional(),
              b: RequestComponentSideSchema.optional(),
              tokens: z.number().int(),
              lines: z.array(z.object({ op: z.enum(["-", "+"]), text: z.string() })).optional(),
            })
            .loose(),
        ),
        unchanged: z.number().int().nonnegative(),
      })
      .loose()
      .optional(),
  })
  .loose();

// ─── Client → server ──────────────────────────────────────────────────────

const OpenSessionOptions = {
  /** Model name or profile id; defaults to the workspace model setting. */
  model: z.string().min(1).optional(),
  permissionMode: InitialPermissionMode.optional(),
  /** Title the session after its first turn; `session/updated` reports it. Default false. */
  autoTitle: z.boolean().optional(),
};

/** Params of every method, keyed by method name. */
export const MethodParams = {
  initialize: z.object({
    protocolVersion: z.number().int(),
    clientInfo: z.object({ name: z.string(), version: z.string().optional() }).optional(),
    /** "session" trusts the workspace for this process only, like `--trust-project-config`. */
    trust: z.enum(["persisted", "session"]).optional(),
    /** Interaction kinds the client answers; the rest get the safe default. Defaults to all. */
    interactions: z.array(InteractionKind).optional(),
    /** "wait" connects MCP servers and plugin services before answering. Defaults to "background". */
    services: z.enum(["background", "wait"]).optional(),
    /**
     * Experimental. The Agent the runtime's sessions use: a name from `harnesses` in the
     * user settings, a spec over its `extends`, or the Agent a saved session last ran with
     * (`session`: its id, or `true` for the most recent one). Defaults to `--harness`, then
     * the workspace's default Agent, then `default`.
     */
    harness: z
      .object({
        name: z.string().min(1).optional(),
        spec: z.record(z.string(), z.unknown()).optional(),
        session: z.union([z.string().min(1), z.literal(true)]).optional(),
      })
      .refine(
        (target) => [target.name, target.spec, target.session].filter((value) => value !== undefined).length <= 1,
        "name, spec, and session are exclusive",
      )
      .optional(),
    /** Experimental. Send `session/traceEvent` notifications for the requests and decisions of the sessions this connection opens. */
    traceEvents: z.boolean().optional(),
  }),
  "runtime/capabilities": z.object({}),
  /** Experimental `harness`: list the components as that Agent (a name or a spec) would have them. */
  "runtime/inventory": z.object({
    harness: z
      .object({ name: z.string().min(1).optional(), spec: z.record(z.string(), z.unknown()).optional() })
      .optional(),
  }),
  /** Experimental. Resolves an Agent by name (default `default`), or `spec` over its `extends`. */
  "runtime/harness": z.object({
    name: z.string().min(1).optional(),
    spec: z.record(z.string(), z.unknown()).optional(),
  }),
  /**
   * Experimental. Compares two Agents (a name, default `default`, or a spec) like
   * `diffHarness()`. With `prompt`, also renders the first request a new session of
   * each would send for it and compares them by component; calls no model, runs no
   * tool or hook, saves nothing.
   */
  "runtime/diffHarness": z.object({
    a: z.object({ name: z.string().min(1).optional(), spec: z.record(z.string(), z.unknown()).optional() }),
    b: z.object({ name: z.string().min(1).optional(), spec: z.record(z.string(), z.unknown()).optional() }),
    prompt: z.string().min(1).optional(),
  }),
  /** Reloads skills, commands, sub-agents, output styles, and plugins; open sessions use them from their next turn. */
  "runtime/reload": z.object({}),
  /** Experimental. Agent management: the Agents in `harnesses` of the user settings file. */
  "harness/list": z.object({}),
  "harness/read": z.object({ name: HarnessName }),
  /** Validated against the spec schema and every Agent's `extends` chain before anything is written. */
  "harness/write": z.object({ name: HarnessName, spec: z.record(z.string(), z.unknown()) }),
  /** Writes `prompts/<name>` (ending in `.md`) next to the user settings file; reference it from a spec. */
  "harness/writePrompt": z.object({ name: z.string().min(1), text: z.string() }),
  "harness/delete": z.object({ name: HarnessName }),
  "harness/rename": z.object({ from: HarnessName, to: HarnessName }),
  "harness/export": z.object({ name: HarnessName }),
  /** Show the result to the user before importing. */
  "harness/previewImport": z.object({ data: z.unknown() }),
  /** `fingerprint` comes from the preview the user confirmed. */
  "harness/import": z.object({
    data: z.unknown(),
    fingerprint: z.string().min(1),
    name: HarnessName.optional(),
    replace: z.boolean().optional(),
  }),
  /** The workspace's default Agent; `null` or `default` goes back to `default`. Applies to the next runtime. */
  "harness/setProjectDefault": z.object({ name: HarnessName.nullable() }),
  /** Approve or reject a `.mcp.json` server; the decision goes to `scope` (default `local`). Needs a trusted workspace. */
  "mcp/approve": z.object({
    name: z.string().min(1),
    approved: z.boolean(),
    scope: z.enum(["user", "project", "local"]).optional(),
  }),
  "mcp/reconnect": z.object({ name: z.string().min(1) }),
  "plugins/list": z.object({}),
  /** Fetches and validates the plugin without installing it; show the result to the user before installing. */
  "plugins/preview": z.object({ pluginId: z.string().min(1) }),
  /** `fingerprint` comes from the preview the user confirmed; the install fails when the content changed since. */
  "plugins/install": z.object({
    pluginId: z.string().min(1),
    scope: PluginScopeSchema.optional(),
    fingerprint: z.string().min(1),
  }),
  "plugins/update": z.object({
    pluginId: z.string().min(1),
    scope: PluginScopeSchema.optional(),
    fingerprint: z.string().min(1),
  }),
  "plugins/enable": z.object({ pluginId: z.string().min(1), scope: PluginScopeSchema.optional() }),
  "plugins/disable": z.object({ pluginId: z.string().min(1), scope: PluginScopeSchema.optional() }),
  "plugins/uninstall": z.object({
    pluginId: z.string().min(1),
    scope: PluginScopeSchema.optional(),
    keepData: z.boolean().optional(),
  }),
  /** A local directory, a Git URL, or GitHub `owner/repo`. */
  "marketplace/add": z.object({ source: z.string().min(1) }),
  "marketplace/update": z.object({ name: z.string().min(1) }),
  "marketplace/remove": z.object({ name: z.string().min(1) }),
  "config/read": z.object({}),
  /** `value: null` deletes the key. `[redacted]` inside the value keeps what the file already holds there. */
  "config/write": z.object({ scope: z.enum(["user", "project", "local"]), key: z.string().min(1), value: z.unknown() }),
  /** Saved trust applies when the process starts; restart the server to use it. */
  "workspace/trust": z.object({ trusted: z.boolean() }),
  "models/check": z.object({ model: z.string().min(1) }),
  "models/discover": z.object({ connection: ModelConnectionSchema, operationId: z.string().min(1).optional() }),
  "models/probe": z.object({ profile: ProbeProfileSchema, operationId: z.string().min(1).optional() }),
  "models/cancel": z.object({ operationId: z.string().min(1) }),
  "models/metadata": z.object({ profile: ModelProfileSchema }),
  "models/save": SaveModelsSchema,
  "models/list": z.object({ model: z.string().min(1) }),
  "session/create": z.object({ ...OpenSessionOptions, persist: z.boolean().optional() }),
  "session/resume": z.object({ sessionId: SessionId.optional(), ...OpenSessionOptions }),
  /** Archived sessions are left out unless `includeArchived` is true. */
  "session/list": z.object({ limit: z.number().int().positive().optional(), includeArchived: z.boolean().optional() }),
  "session/read": z.object({ sessionId: SessionId }),
  "session/history": z.object({ sessionId: SessionId }),
  "session/rename": z.object({ sessionId: SessionId, title: z.string() }),
  "session/delete": z.object({ sessionId: SessionId }),
  /** `archived: false` brings an archived session back. */
  "session/archive": z.object({ sessionId: SessionId, archived: z.boolean() }),
  /** With `fromMessage`, a checkpoint id from `session/checkpoints`, the copy ends just before that prompt. */
  "session/fork": z.object({
    sessionId: SessionId,
    title: z.string().optional(),
    fromMessage: z.string().min(1).optional(),
  }),
  "session/send": z.object({
    sessionId: SessionId,
    input: z.string(),
    /** Wait for a running turn to finish instead of failing with `busy`. */
    queue: z.boolean().optional(),
    /** Milliseconds for this submission, including queue time and automatic follow-ups. */
    timeoutMs: z.number().int().positive().max(2147483647).optional(),
    /** Base64 images the model sees with the input. */
    images: z.array(z.object({ data: z.string(), mimeType: z.string() })).optional(),
  }),
  /**
   * Add input to the running turn before its next model request. Input no
   * request takes, commands, and input while nothing runs go out as the next turn.
   */
  "session/insert": z.object({
    sessionId: SessionId,
    input: z.string(),
    images: z.array(z.object({ data: z.string(), mimeType: z.string() })).optional(),
  }),
  "session/command": z.object({ sessionId: SessionId, name: z.string().min(1), args: z.array(z.string()).optional() }),
  "session/respond": z.object({ sessionId: SessionId, requestId: z.string(), response: InteractionResponseSchema }),
  "session/progress": z.object({ sessionId: SessionId }),
  "session/pause": z.object({ sessionId: SessionId }),
  "session/continue": z.object({ sessionId: SessionId }),
  "session/cancel": z.object({ sessionId: SessionId }),
  "session/control": z.object({ sessionId: SessionId, input: z.string(), turnId: z.string().optional() }),
  "session/interrupt": z.object({ sessionId: SessionId }),
  "session/state": z.object({ sessionId: SessionId }),
  "session/shell": z.object({ sessionId: SessionId, command: z.string().min(1) }),
  "session/close": z.object({ sessionId: SessionId }),
  /** Takes effect right away, also while a turn runs. */
  "session/retryAutoReview": z.object({ sessionId: SessionId }),
  "session/setPermissionMode": z.object({
    sessionId: SessionId,
    mode: PermissionMode,
    confirmYolo: z.literal(true).optional(),
    scopeRevision: z.string().optional(),
  }),
  "session/revokePermissionGrant": z.object({ sessionId: SessionId, grantId: z.string().min(1) }),
  /** Model name or profile id; `"default"` clears the session override. */
  "session/setModel": z.object({ sessionId: SessionId, model: z.string().min(1) }),
  "session/setThinking": z.object({
    sessionId: SessionId,
    thinking: z.union([z.enum(["on", "off"]), z.number().int().positive()]),
  }),
  /** `null` leaves the effort to the model. */
  "session/setEffort": z.object({ sessionId: SessionId, effort: z.enum(["low", "medium", "high", "max"]).nullable() }),
  "session/stopBackgroundAgent": z.object({ sessionId: SessionId, agentId: z.string().min(1) }),
  "session/context": z.object({ sessionId: SessionId }),
  /**
   * Experimental. A page of a session's request and decision records: a session open in this
   * runtime, or a saved session of the workspace. Pass the page's `cursor` to read on.
   */
  "session/trace": z.object({
    sessionId: SessionId,
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(8 * 1024 * 1024)
      .optional(),
    kinds: z.array(TraceEntryKindSchema).optional(),
    decisionKinds: z.array(DecisionKindSchema).optional(),
    purposes: z.array(RequestPurposeSchema).optional(),
    requestId: z.string().min(1).optional(),
    turnId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    content: z.boolean().optional(),
  }),
  "session/checkpoints": z.object({ sessionId: SessionId }),
  /**
   * Restores to just before the prompt of checkpoint `toMessage`. Without
   * `toMessage`, a `files` rewind goes back to before the session's first
   * tracked edit. `paths` limits a `files` rewind to those files. `dryRun`
   * reports the result without changing anything.
   */
  "session/rewind": z.object({
    sessionId: SessionId,
    toMessage: z.string().min(1).optional(),
    scope: RewindScopeSchema,
    paths: z.array(z.string().min(1)).min(1).optional(),
    dryRun: z.boolean().optional(),
  }),
  shutdown: z.object({}),
} as const;

export type MethodName = keyof typeof MethodParams;
export type ParamsOf<M extends MethodName> = z.infer<(typeof MethodParams)[M]>;

/** Results, keyed by method name; documentation and tests only. */
export const MethodResults = {
  initialize: z.object({
    protocolVersion: z.number().int(),
    sessionProtocolVersion: z.number().int(),
    serverInfo: z.object({ name: z.literal("eagent"), version: z.string() }),
    workspace: z.object({
      cwd: z.string(),
      projectTrusted: z.boolean(),
      ignoredProjectConfig: z.array(z.string()),
      ignoredCredentialOverrides: z.number().int(),
      sandboxUnavailableReason: z.string().nullable(),
    }),
    capabilities: z
      .object({
        builtinCommands: z.array(z.string()),
        skills: z.array(z.object({ name: z.string(), description: z.string() })),
        userCommands: z.array(z.object({ name: z.string(), description: z.string() })),
        agents: z.array(z.string()),
        outputStyle: z.string(),
      })
      .loose(),
  }),
  "runtime/capabilities": z.object({ builtinCommands: z.array(z.string()) }).loose(),
  "runtime/inventory": RuntimeInventorySchema,
  "runtime/harness": ResolvedHarnessSchema,
  "runtime/diffHarness": HarnessDiffSchema,
  "harness/list": z
    .object({
      harnesses: z.array(HarnessSummarySchema),
      projectDefault: z
        .object({ name: z.string(), path: z.string(), applied: z.boolean(), reason: z.string().optional() })
        .loose()
        .nullable(),
      path: z.string(),
    })
    .loose(),
  "harness/read": HarnessSummarySchema.omit({ projectDefault: true }).extend({
    spec: z.record(z.string(), z.unknown()),
    path: z.string(),
  }),
  "harness/write": HarnessChangeSchema.extend({ created: z.boolean() }),
  "harness/writePrompt": z.object({ file: z.string(), path: z.string() }),
  "harness/delete": HarnessChangeSchema.extend({ deleted: z.boolean() }),
  "harness/rename": HarnessChangeSchema.extend({
    from: z.string(),
    updatedExtends: z.array(z.string()),
    updatedProjectDefault: z.boolean(),
  }),
  "harness/export": z
    .object({
      format: z.literal("easy-agent-harness"),
      version: z.literal(1),
      name: z.string(),
      spec: z.record(z.string(), z.unknown()),
    })
    .loose(),
  "harness/previewImport": z
    .object({
      name: z.string(),
      spec: z.record(z.string(), z.unknown()),
      exists: z.boolean(),
      tools: z.array(z.string()),
      mcpServers: z.array(z.string()),
      permissions: z.object({
        mode: z.string(),
        allow: z.array(z.string()),
        ask: z.array(z.string()),
        deny: z.array(z.string()),
      }),
      sets: z.array(z.string()),
      errors: z.array(z.string()),
      fingerprint: z.string(),
    })
    .loose(),
  "harness/import": HarnessChangeSchema.extend({ created: z.boolean() }),
  "harness/setProjectDefault": z.object({ name: z.string(), path: z.string() }),
  "runtime/reload": z
    .object({
      plugins: z.object({ enabled: z.number().int(), disabled: z.number().int() }),
      skills: z.number().int(),
      commands: z.number().int(),
      agents: z.number().int(),
      outputStyles: z.number().int(),
      mcpStarted: z.array(z.string()),
      mcpStopped: z.array(z.string()),
      errors: z.array(z.string()),
    })
    .loose(),
  "mcp/approve": z.object({
    name: z.string(),
    approved: z.boolean(),
    scope: z.enum(["user", "project", "local"]),
    status: McpServerStatusSchema.nullable(),
    error: z.string().optional(),
  }),
  "mcp/reconnect": z.object({
    name: z.string(),
    status: McpServerStatusSchema,
    error: z.string().optional(),
    toolCount: z.number().int(),
  }),
  "plugins/list": PluginViewSchema,
  "plugins/preview": PluginPreviewSchema,
  "plugins/install": PluginViewSchema,
  "plugins/update": PluginViewSchema,
  "plugins/enable": PluginViewSchema,
  "plugins/disable": PluginViewSchema,
  "plugins/uninstall": PluginViewSchema,
  "marketplace/add": PluginViewSchema,
  "marketplace/update": PluginViewSchema,
  "marketplace/remove": PluginViewSchema,
  "config/read": z
    .object({
      workspaceTrusted: z.boolean(),
      sources: z.array(
        z
          .object({ source: z.string(), path: z.string().nullable(), exists: z.boolean(), applied: z.boolean() })
          .loose(),
      ),
      effective: z.record(
        z.string(),
        z.object({ source: z.string(), sources: z.array(z.string()), reload: z.string() }).loose(),
      ),
      models: z.object({
        profiles: z.record(
          z.string(),
          z
            .object({
              protocol: ModelProtocolSchema,
              model: z.string(),
              displayName: ModelProfileSchema.shape.displayName,
              baseURL: z.string(),
              apiKey: z.string().nullable(),
              hasApiKey: z.boolean(),
              authentication: AuthenticationSchema,
              protocolOptions: ProtocolOptionsSchema.optional(),
              credentialSource: z.enum(["helper", "apiKey", "none"]),
              metadata: EffectiveModelMetadataSchema,
              headers: z.array(z.string()),
              source: z.string(),
            })
            .loose(),
        ),
        defaultModel: z.string().nullable(),
        warnings: z.array(z.string()),
      }),
      userOnlyKeys: z.array(z.string()),
    })
    .loose(),
  "config/write": z.object({ reload: z.string() }),
  "workspace/trust": z.object({ trusted: z.boolean() }),
  "models/check": z.object({
    ok: z.boolean(),
    protocol: z.string(),
    model: z.string(),
    latencyMs: z.number(),
    error: z.string().optional(),
  }),
  "models/discover": DiscoveryResultSchema,
  "models/probe": ModelProbeResultSchema,
  "models/cancel": z.object({ cancelled: z.boolean() }),
  "models/metadata": EffectiveModelMetadataSchema,
  "models/save": z.object({ saved: z.array(z.string()) }),
  "models/list": z.object({ models: z.array(z.string()) }),
  "session/create": z.object({ sessionId: z.string(), state: SessionStateSchema }),
  "session/resume": z.object({
    sessionId: z.string(),
    state: SessionStateSchema,
    /** Experimental. The Agent the session last ran with compared with the runtime's; see `SessionHarnessCheck`. */
    harness: z
      .object({
        recorded: z.object({ name: z.string(), hash: z.string().optional() }),
        current: z.object({ name: z.string(), hash: z.string() }),
        status: z.enum(["same", "changed", "deleted", "other"]),
        changed: z.array(z.string()),
        message: z.string().optional(),
      })
      .optional(),
  }),
  "session/list": z.object({ sessions: z.array(StoredSessionSummarySchema) }),
  "session/history": z.object({ segments: z.array(z.array(z.unknown())), revertedToolUses: z.array(z.string()) }),
  "session/read": z.object({ summary: StoredSessionSummarySchema, messages: z.array(z.unknown()) }),
  "session/rename": z.object({ session: StoredSessionSummarySchema }),
  "session/delete": z.object({}),
  "session/archive": z.object({ session: StoredSessionSummarySchema }),
  "session/fork": z.object({ session: StoredSessionSummarySchema }),
  "session/send": TurnResultSchema,
  "session/insert": InsertResultSchema,
  "session/command": TurnResultSchema,
  "session/respond": z.object({ outcome: z.enum(["resolved", "stale"]) }),
  "session/progress": SessionProgressSchema,
  "session/pause": SessionProgressSchema,
  "session/continue": SessionProgressSchema,
  "session/cancel": SessionProgressSchema,
  "session/control": ControlReplySchema.or(z.object({ action: z.literal("input") })),
  "session/interrupt": z.object({
    outcome: z.enum(["permission_denied", "question_cancelled", "turn_aborted", "idle"]),
  }),
  "session/state": SessionStateSchema,
  "session/shell": z.object({ output: z.string(), isError: z.boolean() }),
  "session/close": z.object({}),
  "session/retryAutoReview": z.object({}),
  "session/setPermissionMode": z.object({}),
  "session/revokePermissionGrant": z.object({}),
  "session/setModel": z.object({}),
  "session/setThinking": z.object({}),
  "session/setEffort": z.object({}),
  "session/stopBackgroundAgent": z.object({ stopped: z.boolean() }),
  "session/context": SessionContextSchema,
  "session/trace": TracePageSchema,
  "session/checkpoints": z.object({ checkpoints: z.array(SessionCheckpointSchema) }),
  "session/rewind": z.object({
    scope: RewindScopeSchema,
    dryRun: z.boolean(),
    checkpoint: SessionCheckpointSchema.nullable(),
    messagesRemoved: z.number().int().nonnegative(),
    files: z.object({
      paths: z.array(z.string()),
      insertions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    }),
  }),
  shutdown: z.object({}),
} as const satisfies Record<MethodName, z.ZodType>;

// ─── Server → client ──────────────────────────────────────────────────────

/** `session/event` params: one SDK session event. */
export const SessionEventSchema = z
  .object({
    type: z.enum(SESSION_EVENT_TYPES),
    sessionId: z.string(),
    seq: z.number().int().nonnegative(),
    request: InteractionRequestSchema.optional(),
    autoReview: AutoReviewStatus.optional(),
  })
  .loose();

export const NotificationParams = {
  "session/event": SessionEventSchema,
  /** A saved session was renamed, archived, brought back, or titled after its first turn. */
  "session/updated": z.object({ session: StoredSessionSummarySchema }),
  "runtime/log": z.object({ level: z.enum(["warn", "error"]), message: z.string() }),
  /** Experimental; sent only to a client that passed `traceEvents: true` to `initialize`. */
  "session/traceEvent": TraceEventSchema,
} as const;

export const ErrorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

/** Envelopes of the four JSON-RPC message kinds. */
export const Envelopes = {
  request: z.object({ jsonrpc: z.literal("2.0"), id: RequestId, method: z.string(), params: z.unknown().optional() }),
  notification: z.object({ jsonrpc: z.literal("2.0"), method: z.string(), params: z.unknown().optional() }),
  result: z.object({ jsonrpc: z.literal("2.0"), id: RequestId, result: z.unknown() }),
  error: z.object({ jsonrpc: z.literal("2.0"), id: RequestId.nullable(), error: ErrorObjectSchema }),
} as const;

// ─── Whole messages ───────────────────────────────────────────────────────

const methodNames = Object.keys(MethodParams) as MethodName[];

/** Any message a client may send. */
export const ClientMessageSchema = z.union(
  methodNames.map((method) =>
    z.object({
      jsonrpc: z.literal("2.0"),
      id: RequestId.optional(),
      method: z.literal(method),
      params: MethodParams[method].optional(),
    }),
  ) as unknown as [z.ZodType, z.ZodType, ...z.ZodType[]],
);

/** Any message the server sends. */
export const ServerMessageSchema = z.union([
  Envelopes.result,
  Envelopes.error,
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("session/event"),
    params: NotificationParams["session/event"],
  }),
  z.object({ jsonrpc: z.literal("2.0"), method: z.literal("runtime/log"), params: NotificationParams["runtime/log"] }),
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("session/updated"),
    params: NotificationParams["session/updated"],
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("session/traceEvent"),
    params: NotificationParams["session/traceEvent"],
  }),
]);

/** The published JSON Schema document (docs/rpc-protocol.schema.json). */
export function buildRpcJsonSchema(): Record<string, unknown> {
  const document = z.toJSONSchema(
    z.object({
      ClientMessage: ClientMessageSchema,
      ServerMessage: ServerMessageSchema,
      results: z.object(MethodResults),
    }),
    { target: "draft-2020-12", unrepresentable: "any", io: "input" },
  ) as Record<string, unknown>;
  return {
    $schema: document.$schema,
    title: `Easy Agent RPC protocol v${RPC_PROTOCOL_VERSION}`,
    description:
      "JSON-RPC 2.0 messages exchanged over stdio by `eagent --rpc`, one per line. " +
      "Validate a client message against #/properties/ClientMessage and a server message against " +
      "#/properties/ServerMessage. #/properties/results lists the result of each method.",
    ...Object.fromEntries(Object.entries(document).filter(([key]) => key !== "$schema")),
  };
}
