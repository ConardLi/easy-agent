/**
 * Easy Agent session SDK.
 *
 *   const runtime = await createAgentRuntime({ cwd: process.cwd() });
 *   const session = await runtime.createSession();
 *   session.subscribe((event) => { ... });
 *   await session.send("Explain this repository");
 *
 * Code components and Agents (`defineTool()`, `defineHarness()`, ...), Agent
 * management, Harness packages, and the record reader are exported here too.
 * `eagent/sdk/experimental` re-exports the same functions for programs
 * written against it.
 *
 * See docs/sdk.md for the stability guarantees of each export.
 */

export { AgentRuntime, createAgentRuntime, INTERACTIVE_DEFAULT_MAX_TURNS } from "./runtime.js";
export { AgentSession } from "./session.js";
export { AgentSdkError, isAgentSdkError, type AgentSdkErrorCode } from "./errors.js";
export { ConfigurationError, type ConfigurationReason } from "../config/values.js";
export type {
  ModelConnection,
  ProbeProfile,
  DiscoveryResult,
  ModelProbeResult,
} from "../services/api/modelDiscovery.js";
export type { SaveModelsOptions } from "./config.js";
export type { EffectiveModelMetadata } from "../config/modelMetadata.js";
export type { WorkspaceReport } from "./bootstrap.js";
export * from "./types.js";
export type {
  ModelProfileConfig,
  ModelCapabilities,
  Authentication,
  ProtocolOptions,
  ReasoningSettings,
} from "../config/modelSchema.js";
export type {
  HarnessContribution,
  HarnessIgnoredValue,
  HarnessIssue,
  HarnessLayerSource,
  ResolvedHarness,
  ResolvedHarnessValue,
} from "../harness/index.js";
export type { HarnessDiff, HarnessDifference, HarnessDiffSide } from "../harness/diff.js";
export type {
  RenderedRequestSummary,
  RequestComponentDifference,
  RequestComponentKind,
  RequestComponentSide,
  RequestDiff,
} from "../harness/requestDiff.js";
export type { RequestParamsRecord } from "../trace/requestTrace.js";
export type { ToolRenderKind, ToolRenderMetadata } from "./toolDisplay.js";
export {
  defineTool,
  type DefinedTool,
  type ToolCallResult,
  type ToolCapabilityDeclaration,
  type ToolContext,
  type ToolDefinition,
  type ToolInputSchema,
  type ToolResultBlock,
  type ToolServices,
} from "./defineTool.js";
export {
  defineContextSource,
  definePromptSection,
  type ContextSourceDefinition,
  type DefinedContextSource,
  type DefinedPromptSection,
  type PromptEvaluation,
  type PromptSectionContext,
  type PromptSectionDefinition,
  type PromptText,
} from "./definePrompt.js";
export {
  defineCompactionStrategy,
  type CompactionBudget,
  type CompactionContext,
  type CompactionReport,
  type CompactionResultInput,
  type CompactionStrategyDefinition,
  type CompactionTrigger,
  type DefinedCompactionStrategy,
} from "./defineCompactionStrategy.js";
export {
  definePermissionStep,
  type DefinedPermissionStep,
  type PermissionStepCall,
  type PermissionStepContext,
  type PermissionStepDefinition,
  type PermissionStepVerdict,
  type ReplaceablePermissionStep,
} from "./definePermissionStep.js";
export {
  type CompactionAfterEvent,
  type CompactionBeforeEvent,
  type DefinedHook,
  defineHook,
  type HookAgent,
  type HookContext,
  type HookDefinition,
  type HookEventBase,
  type HookEventName,
  type HookEvents,
  type PermissionDecidedEvent,
  type RequestAfterEvent,
  type RequestBeforeEvent,
  type SessionEndEvent,
} from "./defineHook.js";
export {
  defineHarness,
  type DefinedHarness,
  type HarnessDefinitionInput,
  type HarnessModelRoles,
} from "./defineHarness.js";
export { loadHarnessPackage, type HarnessPackageApi } from "./harnessPackage.js";
export type { PluginExtensionApi, PluginExtensionComponents } from "../plugins/extensions.js";
export {
  deleteHarness,
  exportHarness,
  type HarnessChange,
  type HarnessDefinition,
  type HarnessExport,
  type HarnessImportOptions,
  type HarnessImportPreview,
  type HarnessListing,
  type HarnessManagementOptions,
  type HarnessPromptFile,
  type HarnessReload,
  type HarnessRenameResult,
  type HarnessSummary,
  type HarnessWriteResult,
  importHarness,
  listHarnesses,
  previewHarnessImport,
  readHarness,
  renameHarness,
  setProjectHarness,
  writeHarness,
  writeHarnessPrompt,
} from "./harnessManagement.js";
export { createTraceReader, type TraceReader } from "./trace.js";
export type {
  RequestStartedInfo,
  TraceContentStatus,
  TraceEntry,
  TraceEntryKind,
  TraceEvent,
  TraceEventBody,
  TracePage,
  TraceQuery,
  TraceRedaction,
  TraceRequestContent,
  TraceRequestSummary,
} from "../trace/traceView.js";
export type {
  CompactionDecisionDetail,
  DecisionKind,
  DecisionRecord,
  HookDecisionDetail,
  InputSummary,
  ModelRouteDecisionDetail,
  PermissionDecisionDetail,
  SkillDecisionDetail,
  SubAgentDecisionDetail,
  ToolSearchDecisionDetail,
} from "../trace/decisionTypes.js";
