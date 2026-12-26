/** Shared model facts. Unknown values stay unknown; context estimates are labelled. */
import { z } from "zod";
import { catalogForService, DEFAULT_PROVIDER_BASE_URLS } from "./modelCatalog.js";
import {
  ModelCapabilitiesSchema,
  type ModelCapabilities,
  type ModelProfileConfig,
  type ModelProtocol,
} from "./modelSchema.js";
import { defineRuntimeState } from "../state/runtimeScope.js";

export const UNKNOWN_CONTEXT_WINDOW = 32_000;
const Source = z.enum(["catalog", "provider", "verified", "profile", "unknown", "estimate"]);
export const EffectiveModelMetadataSchema = ModelCapabilitiesSchema.extend({
  tools: z.boolean(),
  vision: z.boolean(),
  cache: z.boolean(),
  reasoning: z.boolean(),
  adaptiveReasoning: z.boolean(),
  interleavedReasoning: z.boolean(),
  effort: z.boolean(),
  contextWindow: z.number().int().positive(),
  contextWindowSource: z.enum(["profile", "provider", "catalog", "estimate"]),
  sources: z.record(z.string(), Source),
  conflicts: z.array(z.string()),
});
export type EffectiveModelMetadata = z.infer<typeof EffectiveModelMetadataSchema>;

export function canonicalModelName(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^.*(?:anthropic\.|\/models\/)/, "")
    .replace(/[@:].*$/, "");
}

export function claudeVersion(model: string): { family: string; major: number; minor: number } | undefined {
  const match = canonicalModelName(model).match(/^claude-(opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2})(?=-|$))?/);
  return match ? { family: match[1]!, major: Number(match[2]), minor: Number(match[3] ?? 0) } : undefined;
}

export function catalogCapabilities(model: string, protocol?: ModelProtocol): ModelCapabilities {
  const name = canonicalModelName(model);
  const version = claudeVersion(name);
  if (protocol === undefined || protocol === "anthropic") {
    if (version?.major === 4) {
      const adaptive = version.family !== "haiku" && version.minor >= 6;
      return {
        tools: true,
        vision: true,
        cache: true,
        reasoning: true,
        adaptiveReasoning: adaptive,
        interleavedReasoning: version.family !== "haiku",
        effort: adaptive,
        contextWindow: 200_000,
        // Price tables apply only to explicitly catalogued versions.
        ...(version.minor === 0 && version.family === "sonnet"
          ? {
              pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            }
          : {}),
      };
    }
    if (/^claude-3-/.test(name))
      return { tools: true, vision: true, cache: true, reasoning: false, contextWindow: 200_000 };
  }
  if (protocol === undefined || protocol === "openai-chat" || protocol === "openai-responses") {
    if (/^gpt-5(?:[.-]|$)/.test(name))
      return {
        tools: true,
        vision: true,
        cache: true,
        reasoning: true,
        effort: true,
        contextWindow: 400_000,
        maxOutputTokens: 128_000,
      };
    if (/^o[134](?:-|$)/.test(name)) return { reasoning: true, effort: true, contextWindow: 200_000 };
    if (/^gpt-4o(?:-|$)/.test(name))
      return { tools: true, vision: true, cache: true, reasoning: false, contextWindow: 128_000 };
    if (/^gpt-4\.1(?:-|$)/.test(name))
      return { tools: true, vision: true, cache: true, reasoning: false, contextWindow: 1_047_576 };
  }
  if (protocol === undefined || protocol === "gemini") {
    if (/^gemini-2\.5-/.test(name))
      return {
        tools: true,
        vision: true,
        reasoning: true,
        effort: false,
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
      };
    if (/^gemini-3(?:[.-]|$)/.test(name))
      return {
        tools: true,
        vision: true,
        reasoning: true,
        effort: true,
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
      };
  }
  return {};
}

type MetadataInput = Pick<ModelProfileConfig, "model" | "protocol" | "baseURL" | "capabilities" | "discovery">;

/** The catalog describes the upstream model, never a user's profile handle. */
function knownCapabilities({ model, protocol, baseURL }: MetadataInput): ModelCapabilities {
  const items = catalogForService(protocol, baseURL ?? DEFAULT_PROVIDER_BASE_URLS[protocol])?.models;
  const exact = items && Object.hasOwn(items, model) ? items[model] : undefined;
  // Only recognized upstream IDs and their version suffixes qualify. In
  // particular, a name beginning with a known family can be a proxy alias.
  const name = /^(?:(?:us|eu|apac|global)\.anthropic\.|publishers\/anthropic\/models\/)/i.test(model)
    ? canonicalModelName(model)
    : model;
  const canonical =
    /^(?:claude-(?:sonnet|opus|haiku)-4(?:[-.]\d{1,2})?(?:-v\d+)?|claude-3(?:-5|-7)?-(?:sonnet|opus|haiku))(?:-\d{8})?$/i.test(
      name,
    ) ||
    /^(?:gpt-[\d.]+(?:-mini|-nano|-codex|-pro)?|gpt-4o(?:-mini)?|o[134](?:-mini)?)(?:-\d{4}-\d{2}-\d{2})?$/i.test(
      name,
    ) ||
    /^gemini-[\d.]+-(?:pro|flash)(?:-lite)?(?:-preview(?:-\d{2}-\d{2})?)?$/i.test(name);
  const family = canonical ? catalogCapabilities(model, protocol) : {};
  return { ...family, ...exact };
}

export function effectiveModelMetadata(profile: MetadataInput): EffectiveModelMetadata {
  const catalog = knownCapabilities(profile);
  const declared = profile.discovery?.declared ?? {};
  const verified: ModelCapabilities = profile.discovery?.verified ?? {};
  const manual = profile.capabilities ?? {};
  const sources: EffectiveModelMetadata["sources"] = {};
  const conflicts: string[] = [];
  const selected: ModelCapabilities = {};
  for (const key of Object.keys(ModelCapabilitiesSchema.shape) as (keyof ModelCapabilities)[]) {
    const observed = verified[key];
    const endpoint = observed ?? declared[key];
    const override = manual[key];
    const fact = endpoint ?? catalog[key];
    const source =
      observed !== undefined
        ? "verified"
        : declared[key] !== undefined
          ? "provider"
          : catalog[key] !== undefined
            ? "catalog"
            : "unknown";
    const capped =
      endpoint !== undefined &&
      override !== undefined &&
      ((endpoint === false && override === true) ||
        (Array.isArray(endpoint) && Array.isArray(override) && override.some((mode) => !endpoint.includes(mode))) ||
        (typeof endpoint === "number" && typeof override === "number" && override > endpoint));
    const value = capped ? endpoint : (override ?? fact);
    sources[key] = override !== undefined && !capped ? "profile" : source;
    if (value !== undefined) Object.assign(selected, { [key]: value });
    if (capped) conflicts.push(`${key}: service limit ${endpoint} takes precedence over override ${override}.`);
    if (observed !== undefined && declared[key] !== undefined && declared[key] !== observed)
      conflicts.push(`${key}: probe result ${observed} differs from the provider declaration.`);
    else if (endpoint !== undefined && catalog[key] !== undefined && endpoint !== catalog[key] && key !== "pricing")
      conflicts.push(`${key}: service value ${endpoint} differs from the catalog.`);
  }
  // An input limit alone is a safe upper bound when no total limit was given.
  let contextWindow = selected.contextWindow ?? UNKNOWN_CONTEXT_WINDOW;
  let contextWindowSource = (
    selected.contextWindow === undefined ? "estimate" : sources.contextWindow
  ) as EffectiveModelMetadata["contextWindowSource"];
  if (
    selected.maxInputTokens !== undefined &&
    (selected.maxInputTokens < contextWindow || contextWindowSource === "estimate")
  ) {
    if (sources.contextWindow === "profile" && sources.maxInputTokens === "provider")
      conflicts.push(
        `contextWindow: service input limit ${selected.maxInputTokens} takes precedence over override ${contextWindow}.`,
      );
    contextWindow = selected.maxInputTokens;
    contextWindowSource = sources.maxInputTokens as EffectiveModelMetadata["contextWindowSource"];
  }
  sources.contextWindow = contextWindowSource;
  const anthropic = profile.protocol === "anthropic";
  if (selected.tools === false && selected.forcedTools !== false) {
    if (selected.forcedTools) conflicts.push("forcedTools: tool calls are disabled for this connection.");
    selected.forcedTools = false;
    sources.forcedTools = sources.tools!;
  }
  return {
    ...selected,
    tools: selected.tools ?? true,
    vision: selected.vision ?? false,
    cache: selected.cache ?? false,
    reasoning: selected.reasoning ?? false,
    adaptiveReasoning: anthropic && (selected.adaptiveReasoning ?? false),
    interleavedReasoning: anthropic && (selected.interleavedReasoning ?? false),
    effort: selected.effort ?? false,
    contextWindow,
    contextWindowSource,
    sources,
    conflicts,
  };
}

const metadata = defineRuntimeState(
  "modelMetadata",
  () => new Map<string, { value: EffectiveModelMetadata; serviceLimit: number }>(),
);
/** Snapshot metadata by profile ID for synchronous budget calculations. Never stores secrets. */
export function registerModelMetadata(id: string, profile: ModelProfileConfig): void {
  const limits = profile.discovery?.declared;
  metadata().set(id, {
    value: effectiveModelMetadata(profile),
    serviceLimit: Math.min(limits?.contextWindow ?? Infinity, limits?.maxInputTokens ?? Infinity),
  });
}
export function replaceModelMetadata(profiles: Record<string, ModelProfileConfig>): void {
  metadata().clear();
  for (const [id, profile] of Object.entries(profiles)) registerModelMetadata(id, profile);
}
/** A Harness may adjust a budget, but cannot exceed a provider's explicit limit. */
export function modelContextBudget(id: string, configured?: number): number {
  return configured === undefined
    ? getModelMetadata(id).contextWindow
    : Math.min(configured, metadata().get(id)?.serviceLimit ?? Infinity);
}
export function getModelMetadata(id: string): EffectiveModelMetadata {
  const saved = metadata().get(id);
  if (saved) return saved.value;
  const name = canonicalModelName(id);
  return effectiveModelMetadata({
    model: id,
    protocol: name.startsWith("claude-") ? "anthropic" : name.startsWith("gemini-") ? "gemini" : "openai-chat",
  });
}

/**
 * The cost of `usage` at `pricing` (US dollars per million tokens), or null
 * when the model has no price. Cache reads and writes use their own price
 * where one is declared and the input price otherwise.
 */
export function usageCostUsd(
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  },
  pricing: EffectiveModelMetadata["pricing"],
): number | null {
  if (!pricing) return null;
  const dollars =
    usage.input_tokens * pricing.input +
    usage.output_tokens * pricing.output +
    (usage.cache_read_input_tokens ?? 0) * (pricing.cacheRead ?? pricing.input) +
    (usage.cache_creation_input_tokens ?? 0) * (pricing.cacheWrite ?? pricing.input);
  return Math.round((dollars / 1_000_000) * 1e8) / 1e8;
}
