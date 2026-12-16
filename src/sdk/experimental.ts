/**
 * `eagent/sdk/experimental`: the code-component, Agent, and record-reading
 * APIs as they were published before they moved to `eagent/sdk`. Every
 * export here is the same function or type as the one `eagent/sdk` exports,
 * so a program may import from either entry, or both, and get one module
 * instance. New programs import from `eagent/sdk`.
 */

export type { ToolRenderKind, ToolRenderMetadata } from "./index.js";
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
} from "./index.js";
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
} from "./index.js";
export {
  defineCompactionStrategy,
  type CompactionBudget,
  type CompactionContext,
  type CompactionReport,
  type CompactionResultInput,
  type CompactionStrategyDefinition,
  type CompactionTrigger,
  type DefinedCompactionStrategy,
} from "./index.js";
export {
  definePermissionStep,
  type DefinedPermissionStep,
  type PermissionStepCall,
  type PermissionStepContext,
  type PermissionStepDefinition,
  type PermissionStepVerdict,
  type ReplaceablePermissionStep,
} from "./index.js";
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
} from "./index.js";
export { defineHarness, type DefinedHarness, type HarnessDefinitionInput, type HarnessModelRoles } from "./index.js";
export { loadHarnessPackage, type HarnessPackageApi } from "./index.js";
export type { PluginExtensionApi, PluginExtensionComponents } from "./index.js";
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
} from "./index.js";
export { createTraceReader, type TraceReader } from "./index.js";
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
} from "./index.js";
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
} from "./index.js";
