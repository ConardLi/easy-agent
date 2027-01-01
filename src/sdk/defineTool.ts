/**
 * Tools an SDK caller adds to a runtime (`eagent/sdk`).
 *
 * `defineTool()` validates a definition and returns a handle; the runtime
 * created with `tools: [handle]` owns the tool. The model calls it like a
 * built-in tool: the Agent's tool selection, input validation, permission
 * steps, cancellation, and result limits all apply. The function runs in
 * this Node process as trusted code. Its capability declaration decides how
 * calls are scheduled and which permission checks they get; it does not
 * confine what the function can do.
 */

import type { ContentBlock } from "../types/message.js";
import { currentRuntimeScope } from "../state/runtimeScope.js";
import {
  resolveToolMetadata,
  type ToolCapabilities,
  type ToolRenderKind,
  type ToolRenderMetadata,
} from "../tools/capabilities.js";
import { MCP_TOOL_PREFIX, registerSdkTools } from "../tools/index.js";
import { toolInputSchemaProblem } from "../tools/inputValidation.js";
import { resolveWorkspacePathForWrite, WorkspacePathError } from "../tools/pathUtils.js";
import {
  toolInvocationError,
  type Tool,
  type ToolContext as RuntimeToolContext,
  type ToolResult,
} from "../tools/Tool.js";
import { AgentSdkError } from "./errors.js";
import type { RuntimeLogger } from "./types.js";

/** JSON Schema of a tool's input: an object schema. */
export interface ToolInputSchema {
  type: "object";
  properties?: Record<string, unknown>;
  required?: readonly string[];
  [keyword: string]: unknown;
}

/**
 * What a tool may touch, and where its targets are in the input. Permission
 * rules, Plan Mode, and sandbox file rules read this declaration.
 */
export type ToolCapabilityDeclaration = Omit<ToolCapabilities, "coordination" | "hints">;

export type ToolResultBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export interface ToolCallResult {
  /** What the model sees: text, or text and image blocks. */
  content: string | readonly ToolResultBlock[];
  /** The call failed; the model is told so. */
  isError?: boolean;
}

/** Services a runtime lets its tools use. */
export interface ToolServices {
  /** The runtime's logger. */
  readonly logger: { warn(message: string): void; error(message: string): void };
  /**
   * The absolute path of `path` with symbolic links resolved (relative paths
   * start at `cwd`); the file itself may not exist yet. Rejects when the
   * path is outside the directories the built-in file tools may touch. A
   * check to make before reading or writing, not a confinement.
   */
  resolveWorkspacePath(path: string): Promise<string>;
}

/** What a tool's `call` receives besides its input. */
export interface ToolContext {
  /** Workspace directory of the session that makes the call. */
  readonly cwd: string;
  /** Aborted when the turn is interrupted or the runtime is disposed. */
  readonly signal: AbortSignal;
  /** Session that makes the call; a sub-agent's calls carry its own id. */
  readonly sessionId: string | null;
  /** Id of this call; `tool_started` and `tool_completed` events carry the same id. */
  readonly toolUseId: string | null;
  readonly services: ToolServices;
}

export interface ToolDefinition<Input extends Record<string, unknown> = Record<string, unknown>> {
  /** Starts with a letter; letters, digits, `_`, `-`; at most 64 characters; not `mcp__…`. */
  name: string;
  /** Tells the model what the tool does and when to use it. */
  description: string;
  inputSchema: ToolInputSchema;
  capabilities: ToolCapabilityDeclaration;
  /** How clients show a call. Default `generic`. */
  render?: ToolRenderKind | ToolRenderMetadata;
  /**
   * The tool has no side effects, so calls run without confirmation. It
   * cannot declare `writes` or `exec`. Default false.
   */
  readOnly?: boolean;
  /** Calls in one model reply may run in parallel with other parallel-safe calls. Default false. */
  concurrencySafe?: boolean | ((input: Input) => boolean);
  /** A few words ToolSearch matches when the tool's schema is deferred. */
  searchHint?: string;
  /** With ToolSearch on, send the schema only after the model searches for the tool. Default false. */
  deferLoading?: boolean;
  /** Longer text results are cut to this many characters. Default 100,000. */
  maxResultChars?: number;
  /**
   * Runs one call. `input` matches `inputSchema`. Return text, or a result
   * object; a thrown error becomes an error result with its message.
   */
  call(input: Input, context: ToolContext): string | ToolCallResult | Promise<string | ToolCallResult>;
}

/** A validated tool, to pass in `createAgentRuntime({ tools })`. */
export interface DefinedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ToolInputSchema;
  readonly capabilities: ToolCapabilityDeclaration;
  readonly render: ToolRenderMetadata;
  readonly readOnly: boolean;
}

interface Definition {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  capabilities: ToolCapabilities;
  render: ToolRenderMetadata;
  readOnly: boolean;
  concurrencySafe: boolean | ((input: Record<string, unknown>) => boolean);
  searchHint?: string;
  deferLoading: boolean;
  maxResultChars?: number;
  call: ToolDefinition["call"];
}

const definitions = new WeakMap<DefinedTool, Definition>();

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const DEFINITION_KEYS = new Set([
  "name",
  "description",
  "inputSchema",
  "capabilities",
  "render",
  "readOnly",
  "concurrencySafe",
  "searchHint",
  "deferLoading",
  "maxResultChars",
  "call",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** A copy without functions, accessors, or shared references to the caller's objects. */
function copyOf<T>(value: T): T | undefined {
  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
}

/** Input keys the declaration reads targets and the card summary from. */
function declaredInputKeys(capabilities: ToolCapabilities, render: ToolRenderMetadata): [field: string, key: string][] {
  const keys: [string, string][] = [];
  const targets = capabilities.targets ?? {};
  for (const key of targets.pathKeys ?? []) keys.push(["capabilities.targets.pathKeys", key]);
  for (const field of ["commandKey", "urlKey", "domainKey", "ruleTargetKey"] as const) {
    if (targets[field] !== undefined) keys.push([`capabilities.targets.${field}`, targets[field]]);
  }
  if (capabilities.network && capabilities.network !== true) {
    for (const field of ["urlKey", "domainKey"] as const) {
      const key = capabilities.network[field];
      if (key !== undefined) keys.push([`capabilities.network.${field}`, key]);
    }
  }
  if (render.summaryKey !== undefined) keys.push(["render.summaryKey", render.summaryKey]);
  return keys;
}

/**
 * Validate a tool definition and return its handle. Throws an `AgentSdkError`
 * with code `tool` that lists every problem: the name, the input schema, the
 * capability declaration, the display metadata, or the call function.
 *
 * The declaration is copied, so later changes to the objects passed in have
 * no effect. A permission target or summary key must name a property of the
 * input schema: a key the schema does not know would never hold a target, so
 * rules and Plan Mode checks on it could not match.
 */
export function defineTool<Input extends Record<string, unknown> = Record<string, unknown>>(
  definition: ToolDefinition<Input>,
): DefinedTool {
  // Read every field once: a getter cannot answer differently after validation.
  const raw: Record<string, unknown> = isPlainObject(definition) ? { ...definition } : {};
  const label = typeof raw.name === "string" && raw.name ? `tool "${raw.name}"` : "tool";
  const problems: string[] = [];
  if (!isPlainObject(definition)) problems.push("the definition must be an object");
  for (const key of Object.keys(raw)) {
    if (!DEFINITION_KEYS.has(key)) problems.push(`unknown field "${key}"`);
  }

  if (typeof raw.name !== "string" || !NAME.test(raw.name)) {
    problems.push("name must start with a letter and use at most 64 letters, digits, underscores, or hyphens");
  } else if (raw.name.startsWith(MCP_TOOL_PREFIX)) {
    problems.push(`names starting with "${MCP_TOOL_PREFIX}" are reserved for MCP tools`);
  }
  if (typeof raw.description !== "string" || !raw.description.trim()) problems.push("description must be text");
  if (typeof raw.call !== "function") problems.push("call must be a function");

  const inputSchema = copyOf(raw.inputSchema) as ToolInputSchema | undefined;
  const properties = isPlainObject(inputSchema?.properties) ? inputSchema.properties : {};
  if (!isPlainObject(inputSchema) || inputSchema.type !== "object") {
    problems.push('inputSchema must be a JSON Schema with type "object"');
  } else if (inputSchema.properties !== undefined && !isPlainObject(inputSchema.properties)) {
    problems.push("inputSchema.properties must be an object");
  } else {
    const schemaProblem = toolInputSchemaProblem(inputSchema);
    if (schemaProblem) problems.push(`inputSchema is not a usable JSON Schema: ${schemaProblem}`);
  }

  const readOnly = raw.readOnly ?? false;
  if (typeof readOnly !== "boolean") problems.push("readOnly must be a boolean");
  const concurrencySafe = raw.concurrencySafe ?? false;
  if (typeof concurrencySafe !== "boolean" && typeof concurrencySafe !== "function") {
    problems.push("concurrencySafe must be a boolean or a function");
  }
  if (raw.searchHint !== undefined && (typeof raw.searchHint !== "string" || !raw.searchHint.trim())) {
    problems.push("searchHint must be text");
  }
  const deferLoading = raw.deferLoading ?? false;
  if (typeof deferLoading !== "boolean") problems.push("deferLoading must be a boolean");
  if (
    raw.maxResultChars !== undefined &&
    !(Number.isSafeInteger(raw.maxResultChars) && Number(raw.maxResultChars) > 0)
  ) {
    problems.push("maxResultChars must be a positive integer");
  }

  const capabilities = copyOf(raw.capabilities) as ToolCapabilities | undefined;
  const declaredRender =
    typeof raw.render === "string"
      ? { kind: raw.render }
      : raw.render === undefined
        ? { kind: "generic" }
        : copyOf(raw.render);
  if (declaredRender === undefined) problems.push("render must be a kind or { kind, summaryKey }");
  let render: ToolRenderMetadata = { kind: "generic" };
  if (!isPlainObject(capabilities)) {
    problems.push("capabilities must be an object; declare {} for a tool that touches nothing");
  } else {
    if (capabilities.coordination !== undefined)
      problems.push("capabilities.coordination is reserved for built-in tools");
    if (capabilities.hints !== undefined) problems.push("capabilities.hints is reserved for MCP tools");
    // The checks every tool's declaration gets; here a problem is an error, not a fallback.
    const { coordination: _coordination, hints: _hints, ...declared } = capabilities;
    const metadata = resolveToolMetadata({
      name: typeof raw.name === "string" ? raw.name : "tool",
      isReadOnly: () => false,
      capabilities: declared,
      render: (declaredRender ?? render) as ToolRenderMetadata,
    });
    render = metadata.render;
    for (const diagnostic of metadata.diagnostics) {
      problems.push(diagnostic.message.replace(/^Tool "[^"]*" /, "").replace(/\.$/, ""));
    }
    if (readOnly === true && (declared.writes !== undefined || declared.exec !== undefined)) {
      problems.push("a readOnly tool cannot declare writes or exec");
    }
    if (metadata.valid) {
      for (const [field, key] of declaredInputKeys(declared, render)) {
        if (!Object.hasOwn(properties, key))
          problems.push(`${field} names "${key}", which inputSchema.properties does not declare`);
      }
    }
  }

  if (problems.length > 0) throw new AgentSdkError("tool", `Invalid ${label}: ${problems.join("; ")}.`);

  const stored: Definition = {
    name: raw.name as string,
    description: raw.description as string,
    inputSchema: inputSchema!,
    capabilities: deepFreeze(capabilities!),
    render: deepFreeze({ ...render }),
    readOnly: readOnly as boolean,
    concurrencySafe: concurrencySafe as Definition["concurrencySafe"],
    ...(raw.searchHint !== undefined ? { searchHint: (raw.searchHint as string).trim() } : {}),
    deferLoading: deferLoading as boolean,
    ...(raw.maxResultChars !== undefined ? { maxResultChars: raw.maxResultChars as number } : {}),
    call: raw.call as ToolDefinition["call"],
  };
  const handle: DefinedTool = Object.freeze({
    name: stored.name,
    description: stored.description,
    inputSchema: deepFreeze(structuredClone(stored.inputSchema)),
    capabilities: stored.capabilities,
    render: stored.render,
    readOnly: stored.readOnly,
  });
  definitions.set(handle, stored);
  return handle;
}

function resultOf(name: string, returned: unknown, readOnly: boolean): ToolResult {
  if (typeof returned === "string") return { content: returned };
  const invalid = (detail: string): ToolResult =>
    toolInvocationError(`tool "${name}" returned an invalid result: ${detail}`, !readOnly);
  if (!isPlainObject(returned)) return invalid("expected text or { content, isError? }");
  const isError = returned.isError === true;
  if (typeof returned.content === "string") return { content: returned.content, ...(isError ? { isError } : {}) };
  if (!Array.isArray(returned.content)) return invalid("content must be text or an array of blocks");
  const blocks: ContentBlock[] = [];
  for (const block of returned.content as unknown[]) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else if (
      isPlainObject(block) &&
      block.type === "image" &&
      isPlainObject(block.source) &&
      block.source.type === "base64" &&
      typeof block.source.media_type === "string" &&
      typeof block.source.data === "string"
    ) {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: block.source.media_type, data: block.source.data },
      });
    } else {
      return invalid("content blocks must be text or base64 image blocks");
    }
  }
  return { content: blocks, ...(isError ? { isError } : {}) };
}

/** The runtime's tool for a definition. The caller's function sees only copies and the public context. */
function runtimeTool(
  definition: Definition,
  logger: RuntimeLogger,
  runtimeSignal: AbortSignal,
  name: string = definition.name,
): Tool {
  const toolLogger = Object.freeze({
    warn: (message: string) => logger.warn(`[${name}] ${String(message)}`),
    error: (message: string) => logger.error(`[${name}] ${String(message)}`),
  });
  return {
    name,
    description: definition.description,
    inputSchema: definition.inputSchema as Tool["inputSchema"],
    capabilities: definition.capabilities,
    render: definition.render,
    ...(definition.maxResultChars !== undefined ? { maxResultSizeChars: definition.maxResultChars } : {}),
    ...(definition.searchHint !== undefined ? { searchHint: definition.searchHint } : {}),
    ...(definition.deferLoading ? { shouldDefer: true } : {}),
    isReadOnly: () => definition.readOnly,
    isEnabled: () => true,
    isConcurrencySafe(input?: Record<string, unknown>): boolean {
      const safe = definition.concurrencySafe;
      return typeof safe === "function" ? safe(structuredClone(input ?? {})) === true : safe;
    },
    async call(input: Record<string, unknown>, context: RuntimeToolContext): Promise<ToolResult> {
      const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, runtimeSignal]) : runtimeSignal;
      if (signal.aborted)
        return { content: `Error: the call to "${name}" was cancelled before it started.`, isError: true };
      const cwd = context.cwd;
      const publicContext: ToolContext = Object.freeze({
        cwd,
        signal,
        sessionId: context.sessionId ?? null,
        toolUseId: context.toolUseId ?? null,
        services: Object.freeze({
          logger: toolLogger,
          resolveWorkspacePath: async (target: string) => {
            try {
              return (await resolveWorkspacePathForWrite(String(target), cwd)).resolvedPath;
            } catch (error) {
              throw error instanceof WorkspacePathError ? new Error(error.message) : error;
            }
          },
        }),
      });
      // A function that ignores the signal must not hold a cancelled turn open:
      // the call ends when the signal fires, and what the function returns later is dropped.
      let stopWaiting = () => {};
      const cancelled = new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(new Error(`the call to "${name}" was cancelled`));
        signal.addEventListener("abort", onAbort, { once: true });
        stopWaiting = () => signal.removeEventListener("abort", onAbort);
      });
      try {
        const returned = Promise.resolve().then(() => definition.call(structuredClone(input), publicContext));
        returned.catch(() => {});
        return resultOf(name, await Promise.race([returned, cancelled]), definition.readOnly);
      } catch (error) {
        return toolInvocationError(error instanceof Error ? error.message : String(error), !definition.readOnly);
      } finally {
        stopWaiting();
      }
    },
  };
}

/**
 * @internal Register the tools of `createAgentRuntime({ tools })` with the
 * runtime being created. Fails with code `tool` for a value `defineTool()`
 * did not return and for a name another tool already has.
 */
export function registerDefinedTools(tools: readonly DefinedTool[], logger: RuntimeLogger): void {
  if (!Array.isArray(tools)) throw new AgentSdkError("tool", "AgentRuntimeOptions.tools must be an array.");
  const signal = currentRuntimeScope().signal;
  const runtimeTools = tools.map((handle, index) => {
    const definition = definitions.get(handle);
    if (!definition) {
      throw new AgentSdkError("tool", `AgentRuntimeOptions.tools[${index}] was not created by defineTool().`);
    }
    return runtimeTool(definition, logger, signal);
  });
  try {
    registerSdkTools(runtimeTools);
  } catch (error) {
    throw new AgentSdkError("tool", (error as Error).message, { cause: error });
  }
}

/** @internal The name of a tool handle, or undefined for a value `defineTool()` did not return. */
export function definedToolName(handle: unknown): string | undefined {
  return handle !== null && typeof handle === "object" ? definitions.get(handle as DefinedTool)?.name : undefined;
}

/**
 * @internal The runtime tool of a handle under `name` (a plugin's tools are
 * namespaced), cancelled by `signal`. Undefined for a value `defineTool()`
 * did not return.
 */
export function buildDefinedTool(
  handle: unknown,
  options: { name: string; logger: RuntimeLogger; signal: AbortSignal },
): Tool | undefined {
  const definition = handle !== null && typeof handle === "object" ? definitions.get(handle as DefinedTool) : undefined;
  return definition ? runtimeTool(definition, options.logger, options.signal, options.name) : undefined;
}
