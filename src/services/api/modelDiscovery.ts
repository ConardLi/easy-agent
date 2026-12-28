/** Stateless connection checks. Drafts never enter workspace settings or run a credential helper. */
import { z } from "zod";
import { currentDispatch } from "../../core/sessionControl.js";
import { catalogForService } from "../../config/modelCatalog.js";
import { configurationEnvironment, storedCredential } from "../../config/environment.js";
import { effectiveModelMetadata, EffectiveModelMetadataSchema } from "../../config/modelMetadata.js";
import { ModelCapabilitiesSchema, ModelProfileSchema, type ModelCapabilities } from "../../config/modelSchema.js";
import { REDACTED } from "../../config/redaction.js";
import { ConfigurationError, environmentReferences, resolveEnvironmentReferences } from "../../config/values.js";
import { getProfileBaseURL, loadProfiles, type ModelProfile } from "./providers/profile.js";
import { profileRequestHeaders } from "./providers/authentication.js";
import { collectViaProvider } from "./providers/providerStream.js";
import { getAnthropicClientForProfile } from "./client.js";
import type { ApiToolParam } from "../../tools/Tool.js";

const draft = z.strictObject({
  ...ModelProfileSchema.shape,
  apiKey: z.string().optional(),
  savedProfileId: z.string().trim().min(1).optional(),
});
export const ModelConnectionSchema = draft.omit({ model: true, displayName: true });
export type ModelConnection = z.infer<typeof ModelConnectionSchema>;
export const ProbeProfileSchema = draft;
export type ProbeProfile = z.infer<typeof ProbeProfileSchema>;
const Status = z.enum(["ok", "missing", "auth", "unsupported", "timeout", "protocol", "cancelled", "network"]);
export const DiscoveryResultSchema = z.strictObject({
  status: Status.or(z.literal("empty")),
  models: z.array(
    z.strictObject({
      id: z.string(),
      declared: ModelCapabilitiesSchema,
      metadata: EffectiveModelMetadataSchema,
    }),
  ),
  error: z.string().optional(),
});
export type DiscoveryResult = z.infer<typeof DiscoveryResultSchema>;
const ProbeStatusSchema = Status.or(z.enum(["inconclusive", "skipped"]));
export type ProbeStatus = z.infer<typeof ProbeStatusSchema>;
export const ModelProbeResultSchema = z.strictObject({
  model: z.string(),
  chat: ProbeStatusSchema,
  tools: ProbeStatusSchema,
  forcedTools: ProbeStatusSchema,
  verified: ModelCapabilitiesSchema,
  metadata: EffectiveModelMetadataSchema,
  error: z.string().optional(),
});
export type ModelProbeResult = z.infer<typeof ModelProbeResultSchema>;
type Failure = Exclude<z.infer<typeof Status>, "ok">;
const remedies: Record<Failure, string> = {
  missing: "Enter the endpoint and a key for this connection, or explicitly choose no authentication.",
  auth: "Access denied. Check the key and the account's access to this service.",
  unsupported: "This endpoint does not support this operation.",
  protocol: "The response does not match this API. Check the protocol, endpoint and model ID.",
  timeout: "The provider timed out. Retry or check the endpoint.",
  cancelled: "Check cancelled.",
  network: "Could not reach the provider. Check the address and connection.",
};

const TIMEOUT = 20_000;
const missing = () => new ConfigurationError("connection", remedies.missing);
function failure(error: unknown, signal: AbortSignal, action: "list" | "chat" | "tools" | "forcedTools"): Failure {
  if (signal.aborted) return signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
  if (error instanceof ConfigurationError || error instanceof z.ZodError) return "missing";
  if (error instanceof SyntaxError) return "protocol";
  const { status, message } = (error ?? {}) as { status?: number; message?: string };
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 504) return "timeout";
  if (action === "list" && (status === 404 || status === 405 || status === 501)) return "unsupported";
  if (
    (action === "tools" || action === "forcedTools") &&
    (status === 400 || status === 422 || status === 501) &&
    /tool|function.call/i.test(message ?? "") &&
    /unsupported|not supported|not support|doesn.t support|unavailable|not allowed|unknown|unrecognized|not implemented|不支持/i.test(
      message ?? "",
    )
  )
    return "unsupported";
  return status && status < 500 ? "protocol" : "network";
}

/**
 * Reuse stored credentials only for their original endpoint and authentication
 * scheme. A draft can neither expand arbitrary names from the environment nor
 * supply a helper, even when the request comes through a trusted UI.
 */
async function connectionProfile(cwd: string, input: ProbeProfile): Promise<ModelProfile> {
  const { savedProfileId, ...raw } = ProbeProfileSchema.parse(input);
  const { apiKey, ...fields } = ModelProfileSchema.parse(raw);
  const profile: ModelProfile = { ...fields, id: "draft" };
  const baseURL = getProfileBaseURL(profile);
  const url = URL.parse(baseURL);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    environmentReferences(baseURL).length
  )
    throw missing();
  if (apiKey && typeof apiKey !== "string") throw missing();
  const ref = environmentReferences(apiKey);
  const reuse =
    savedProfileId &&
    (!apiKey ||
      apiKey === REDACTED ||
      ref.length ||
      Object.values(profile.headers ?? {}).some((h) => h === REDACTED || environmentReferences(h).length));
  if (reuse && savedProfileId) {
    const loaded = await loadProfiles(cwd);
    const saved = Object.hasOwn(loaded.profiles, savedProfileId) ? loaded.profiles[savedProfileId] : undefined;
    if (
      !saved ||
      saved.apiKeyHelper ||
      getProfileBaseURL(saved) !== baseURL ||
      saved.protocol !== profile.protocol ||
      JSON.stringify(saved.authentication ?? { type: "default" }) !==
        JSON.stringify(profile.authentication ?? { type: "default" })
    )
      throw missing();
    if (!apiKey || apiKey === REDACTED || ref.length) {
      if (
        ref.length &&
        resolveEnvironmentReferences(apiKey!, configurationEnvironment(), "apiKey", storedCredential) !== saved.apiKey
      )
        throw missing();
      profile.apiKey = saved.apiKey;
    } else profile.apiKey = apiKey;
    for (const [name, value] of Object.entries(profile.headers ?? {})) {
      if (value !== REDACTED && !environmentReferences(value).length) continue;
      const header = saved.headers?.[name];
      if (
        !header ||
        (value !== REDACTED && resolveEnvironmentReferences(value, configurationEnvironment(), "headers") !== header)
      )
        throw missing();
      profile.headers![name] = header;
    }
  } else {
    if (
      apiKey === REDACTED ||
      Object.values(profile.headers ?? {}).some((h) => h === REDACTED || environmentReferences(h).length)
    )
      throw missing();
    if (apiKey && ref.length) {
      const name = catalogForService(profile.protocol, baseURL)?.envKey;
      if (!name || apiKey !== "${" + name + "}" || profile.authentication?.type === "header") throw missing();
      profile.apiKey = resolveEnvironmentReferences(apiKey, configurationEnvironment(), "apiKey", storedCredential);
    } else if (apiKey) profile.apiKey = apiKey;
  }
  profileRequestHeaders(profile);
  return profile;
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : {};
}
function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((v) => v.toLowerCase())
    : undefined;
}
function modalityList(value: unknown): ModelCapabilities["inputModalities"] {
  const valid = ModelCapabilitiesSchema.shape.inputModalities.unwrap().element;
  const modes = new Set<z.infer<typeof valid>>();
  for (const entry of stringList(value) ?? []) {
    const result = valid.safeParse(entry);
    if (result.success) modes.add(result.data);
  }
  return modes.size ? [...modes] : undefined;
}
function limit(...values: unknown[]): number | undefined {
  const limits = values.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0);
  return limits.length ? Math.min(...limits) : undefined;
}
function supported(...values: unknown[]): boolean | undefined {
  for (const item of values) {
    const value = typeof item === "boolean" ? item : object(item).supported;
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

/** Normalize service-specific limits and modalities without trusting arbitrary provider fields. */
function parseEntry(raw: unknown): { id: string; declared: ModelCapabilities } | undefined {
  const item = object(raw);
  const rawID = typeof raw === "string" ? raw : (item.id ?? item.name);
  if (typeof rawID !== "string") return;
  const id = rawID.replace(/^models\//, "").trim();
  const methods = stringList(item.supportedGenerationMethods);
  const architecture = object(item.architecture);
  const modalities = object(item.modalities);
  const output = modalityList(
    architecture.output_modalities ?? item.output_modalities ?? modalities.output ?? item.outputModalities,
  );
  if (
    !id ||
    /[\x00-\x1F]/.test(id) ||
    id.length > 512 ||
    (methods && !methods.includes("generatecontent")) ||
    (output?.length && !output.includes("text")) ||
    /(^|[-_./])(embed(?:ding)?s?|rerank(?:er)?|moderation|whisper|tts|dall-e|imagen|audio-transcription)([-_./]|$)/i.test(
      id,
    ) ||
    /embedding|rerank|moderation|image.generation|transcription|speech/i.test(String(item.type ?? item.task ?? ""))
  )
    return;
  const caps = object(item.capabilities);
  const top = object(item.top_provider);
  const bounds = object(item.limit);
  const input = modalityList(
    architecture.input_modalities ?? item.input_modalities ?? modalities.input ?? item.inputModalities,
  );
  const parameters = stringList(item.supported_parameters);
  const tags = stringList(item.capabilities);
  const declared: ModelCapabilities = {
    inputModalities: input,
    outputModalities: output,
    contextWindow: limit(
      item.context_window,
      item.context_length,
      item.context_window_size,
      item.max_context_length,
      item.max_model_len,
      item.contextWindow,
      top.context_length,
      bounds.context,
      caps.contextWindow,
    ),
    maxInputTokens: limit(
      item.inputTokenLimit,
      item.input_token_limit,
      item.max_input_tokens,
      item.maxInputTokens,
      bounds.input,
      caps.maxInputTokens,
    ),
    maxOutputTokens: limit(
      item.outputTokenLimit,
      item.output_token_limit,
      item.max_output_tokens,
      item.max_tokens,
      item.maxOutputTokens,
      top.max_completion_tokens,
      bounds.output,
      caps.maxOutputTokens,
    ),
    tools: supported(
      caps.tools,
      caps.tool_calling,
      item.tools,
      item.supports_tools,
      item.supports_tool_calling,
      item.supports_function_calling,
      item.tool_call,
      parameters?.includes("tools"),
      tags?.includes("tools"),
    ),
    forcedTools: supported(
      caps.forcedTools,
      caps.tool_choice,
      item.supports_tool_choice,
      parameters?.includes("tool_choice"),
    ),
    vision: supported(
      caps.vision,
      caps.image,
      caps.image_input,
      item.vision,
      item.supports_vision,
      item.supports_image_input,
      input?.includes("image"),
      tags?.includes("vision"),
    ),
    reasoning: supported(
      caps.reasoning,
      caps.thinking,
      item.reasoning,
      item.supports_reasoning,
      parameters?.includes("reasoning"),
      tags?.includes("thinking"),
    ),
    cache: supported(caps.cache, caps.prompt_caching),
  };
  return { id, declared: Object.fromEntries(Object.entries(declared).filter(([, v]) => v !== undefined)) };
}

export async function discoverModels(
  cwd: string,
  connection: ModelConnection,
  signal?: AbortSignal,
): Promise<DiscoveryResult> {
  const requestSignal = AbortSignal.any([AbortSignal.timeout(TIMEOUT), ...(signal ? [signal] : [])]);
  try {
    requestSignal.throwIfAborted();
    const profile = await connectionProfile(cwd, { ...ModelConnectionSchema.parse(connection), model: "list" });
    const anthropic = profile.protocol === "anthropic";
    const gemini = profile.protocol === "gemini";
    const headers = profileRequestHeaders(profile);
    if (anthropic) headers["anthropic-version"] ??= "2023-06-01";
    const url = new URL(
      getProfileBaseURL(profile) + (anthropic ? "/v1/models?limit=100" : gemini ? "/models?pageSize=1000" : "/models"),
    );
    const entries = new Map<string, DiscoveryResult["models"][number]>();
    const pages = new Set<string>();
    for (;;) {
      if (pages.has(url.href) || pages.size >= 100) throw new SyntaxError();
      pages.add(url.href);
      const dispatch = currentDispatch();
      while (dispatch?.paused && !requestSignal.aborted) await dispatch.wait(requestSignal);
      if (dispatch?.cancelled) return { status: "cancelled", models: [], error: remedies.cancelled };
      requestSignal.throwIfAborted();
      const res = await fetch(url, { headers, signal: requestSignal, redirect: "error" });
      if (!res.ok) {
        await res.body?.cancel();
        throw Object.assign(new Error("Provider rejected model discovery."), { status: res.status });
      }
      const body = object(await res.json());
      const list = gemini ? body.models : body.data;
      if (!Array.isArray(list)) throw new SyntaxError();
      for (const raw of list) {
        const row = parseEntry(raw);
        if (!row || entries.has(row.id)) continue;
        if (
          [profile.apiKey, ...Object.values(profile.headers ?? {})].some(
            (secret) => secret && secret.length >= 6 && row.id.includes(secret),
          )
        )
          continue;
        const metadata = effectiveModelMetadata({
          protocol: profile.protocol,
          baseURL: profile.baseURL,
          model: row.id,
          discovery: { declared: row.declared },
        });
        entries.set(row.id, { ...row, metadata });
      }
      if (anthropic && body.has_more && typeof body.last_id === "string")
        url.searchParams.set("after_id", body.last_id);
      else if (gemini && typeof body.nextPageToken === "string" && body.nextPageToken)
        url.searchParams.set("pageToken", body.nextPageToken);
      else break;
    }
    const models = [...entries.values()];
    return { status: models.length ? "ok" : "empty", models };
  } catch (error) {
    const status = failure(error, requestSignal, "list");
    return { status, models: [], error: remedies[status] };
  }
}

const probeTool: ApiToolParam = {
  name: "check_connection",
  description: "Return a connection check. No action is performed.",
  input_schema: { type: "object", properties: {}, additionalProperties: false },
};

/** No tool runs. A text-only response to an optional tool is inconclusive. */
export async function probeModel(cwd: string, input: ProbeProfile, signal?: AbortSignal): Promise<ModelProbeResult> {
  const requestSignal = AbortSignal.any([AbortSignal.timeout(TIMEOUT), ...(signal ? [signal] : [])]);
  const result: ModelProbeResult = {
    model: input.model,
    chat: "skipped",
    tools: "skipped",
    forcedTools: "skipped",
    verified: {},
    metadata: effectiveModelMetadata(input),
  };
  let profile: ModelProfile;
  try {
    requestSignal.throwIfAborted();
    profile = await connectionProfile(cwd, input);
  } catch (error) {
    const status = failure(error, requestSignal, "chat");
    return { ...result, chat: status, error: remedies[status] };
  }
  // A previous result must not prevent an explicit retest or raise its budget.
  delete profile.discovery;
  delete profile.maxTokens;
  profile.capabilities = { tools: true };
  for (const step of ["chat", "tools", "forcedTools"] as const) {
    const messages = [
      {
        role: "user" as const,
        content: step === "tools" ? "Call check_connection exactly once with an empty object." : "Reply with OK.",
      },
    ];
    const tools = step === "chat" ? undefined : [probeTool];
    const toolChoice = step === "forcedTools" ? { type: "tool" as const, name: probeTool.name } : undefined;
    try {
      const dispatch = currentDispatch();
      while (dispatch?.paused && !requestSignal.aborted) await dispatch.wait(requestSignal);
      if (dispatch?.cancelled) {
        result[step] = "cancelled";
        result.error = remedies.cancelled;
        break;
      }
      requestSignal.throwIfAborted();
      const maxTokens = Math.min(256, result.metadata.maxOutputTokens ?? Infinity);
      const response =
        profile.protocol === "anthropic"
          ? await getAnthropicClientForProfile(profile, { cache: false }).messages.create(
              { model: profile.model, max_tokens: maxTokens, messages, tools, tool_choice: toolChoice },
              { signal: requestSignal, maxRetries: 0, fetchOptions: { redirect: "error" } },
            )
          : await collectViaProvider(profile, {
              connectionProbe: true,
              model: profile.model,
              messages,
              maxTokens,
              tools,
              toolChoice,
              signal: requestSignal,
            });
      const stop = "stopReason" in response ? response.stopReason : response.stop_reason;
      if (stop === "max_tokens") {
        result[step] = "inconclusive";
        if (step === "chat") break;
        continue;
      }
      if (step === "chat") {
        if (!response.content.some((block) => block.type === "text" && block.text.trim())) {
          result.chat = "inconclusive";
          break;
        }
        result.chat = "ok";
      } else {
        const valid = response.content.some(
          (block) =>
            block.type === "tool_use" &&
            block.name === probeTool.name &&
            block.input &&
            typeof block.input === "object" &&
            !Array.isArray(block.input) &&
            Object.keys(block.input).length === 0,
        );
        result[step] = valid ? "ok" : "inconclusive";
        if (valid) result.verified[step] = true;
      }
    } catch (error) {
      const status = failure(error, requestSignal, step);
      result[step] = status;
      result.error = remedies[status];
      if (step !== "chat" && status === "unsupported") result.verified[step] = false;
      if (status !== "unsupported" || step !== "tools") break;
    }
  }
  result.metadata = effectiveModelMetadata({
    ...input,
    discovery: { declared: input.discovery?.declared, verified: { ...input.discovery?.verified, ...result.verified } },
  });
  return result;
}
