/**
 * Model profiles grouped into providers, the way the Models page shows them.
 *
 * Easy Agent stores one flat profile per model under `models`. Profiles in
 * the same file with the same protocol, endpoint, key, and headers form one
 * provider here, matched to a provider template by endpoint, so a key and an
 * endpoint are entered once. Saving writes the file's `models` map back from
 * the providers in that file.
 */

import { secretEnvName } from "../../../shared/contract";
import type { ModelProfileConfig, EffectiveModelMetadata } from "eagent/sdk";
import type { ConfigSnapshot } from "../../../shared/agent";
import { t } from "../../../shared/i18n";
import { apiKeyEntry, type KeySource, type ModelEntry, type Protocol, type ProviderConfig, templateById, templates } from "../../lib/models";
import { WRITE_SCOPES, type WriteScope } from "../../lib/scopes";
import { scopeValues } from "./agentSettings";

type RawProfile = Partial<ModelProfileConfig>;

const ENV_REFERENCE = /^\$\{([A-Z0-9_]+)\}$/i;
const trimSlash = (url: string) => url.replace(/\/+$/, "");
/** The URL's host name, or null when it is not a URL. */
const hostname = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

function templateFor(protocol: Protocol, baseURL: string) {
  const url = trimSlash(baseURL);
  const all = templates();
  return (
    all.find((x) => x.id !== "custom" && x.baseURL && (trimSlash(x.baseURL) === url || x.endpoints?.some((e) => trimSlash(e.baseURL) === url))) ??
    (!url ? all.find((x) => x.protocol === protocol && x.category === "official") : undefined) ??
    templateById("custom")
  );
}

function keyFrom(apiKey: RawProfile["apiKey"], secrets: Record<string, string>, helper = false): KeySource {
  if (!apiKey) return { kind: "none" };
  if (typeof apiKey === "object") return { kind: "helper", command: apiKey.helper };
  if (helper) return { kind: "helper", command: "[redacted]" };
  const ref = ENV_REFERENCE.exec(apiKey.trim())?.[1];
  if (!ref) return { kind: "inline" };
  if (Object.hasOwn(secrets, ref)) return { kind: "keychain", name: ref, masked: secrets[ref]! };
  return { kind: "env", name: ref };
}

/** A safe name for a provider, used in its ID and its key's variable name. */
export const keyName = (providerId: string) =>
  providerId
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase() || "provider";

/** The variable name a provider's saved key goes under, and its profiles refer to as `${NAME}`. */
export const keyVariable = (providerId: string) => secretEnvName(keyName(providerId));

export function providersFromConfig(config: ConfigSnapshot, secrets: Record<string, string>): ProviderConfig[] {
  const providers: ProviderConfig[] = [];
  const ids = new Set<string>();
  for (const scope of WRITE_SCOPES) {
    const models = (scopeValues(config, scope).models as Record<string, RawProfile> | undefined) ?? {};
    const groups = new Map<string, ProviderConfig>();
    for (const [handle, raw] of Object.entries(models)) {
      if (!raw || typeof raw !== "object" || !raw.model) continue;
      if (!["anthropic", "openai-chat", "openai-responses", "gemini"].includes(raw.protocol ?? "")) continue;
      const protocol = raw.protocol as Protocol;
      const effective = config.models.profiles[handle];
      const baseURL = raw.baseURL ?? "";
      const headers = Object.entries(raw.headers ?? {}).map(([name, value]) => ({ name, value: String(value) }));
      const groupKey = JSON.stringify([protocol, trimSlash(baseURL), raw.apiKey ?? "", headers, raw.authentication, raw.protocolOptions]);
      let provider = groups.get(groupKey);
      if (!provider) {
        const template = templateFor(protocol, baseURL);
        let id = template.id === "custom" ? `custom-${keyName(hostname(baseURL || "http://custom") ?? "")}` : template.id;
        if (scope !== "user") id = `${id}-${scope}`;
        while (ids.has(id)) id = `${id}-2`;
        ids.add(id);
        provider = {
          id,
          templateId: template.id,
          name: template.id === "custom" ? (baseURL ? (hostname(baseURL) ?? t("自定义端点")) : t("自定义服务商")) : template.name,
          icon: template.icon,
          protocol,
          baseURL: baseURL || effective?.baseURL || template.baseURL,
          implicitEndpoint: !baseURL,
          key: keyFrom(raw.apiKey, secrets, effective?.credentialSource === "helper"),
          enabled: true,
          headers,
          ...(raw.authentication ? { authentication: raw.authentication } : {}),
          ...(raw.protocolOptions ? { protocolOptions: raw.protocolOptions } : {}),
          ...(protocol === "openai-chat" || protocol === "openai-responses" ? { promptCacheKey: raw.protocolOptions?.[protocol]?.promptCacheKey } : {}),
          ...(protocol === "anthropic" ? { countTokens: raw.protocolOptions?.anthropic?.countTokens } : {}),
          models: [],
          scope,
        };
        groups.set(groupKey, provider);
        providers.push(provider);
      }
      const known = templateById(provider.templateId).catalog.find((m) => m.model === raw.model);
      const entry: ModelEntry = {
        handle,
        model: raw.model,
        name: known?.name ?? raw.model,
        contextWindow: effective?.metadata.contextWindow ?? raw.capabilities?.contextWindow ?? 32_000,
        contextWindowSource: effective?.metadata.contextWindowSource ?? (raw.capabilities?.contextWindow ? "profile" : "estimate"),
        maxOutput: raw.maxTokens ?? 0,
        capabilities: {
          tools: effective?.metadata.tools ?? raw.capabilities?.tools ?? true,
          vision: effective?.metadata.vision ?? raw.capabilities?.vision ?? false,
          reasoning: effective?.metadata.reasoning ?? raw.capabilities?.reasoning ?? false,
          cache: effective?.metadata.cache ?? raw.capabilities?.cache ?? false,
        },
        metadata: effective?.metadata,
        discovery: raw.discovery,
        ...(raw.capabilities ? { capabilityOverrides: raw.capabilities } : {}),
        enabled: true,
        ...(effective?.metadata.pricing ? { price: effective.metadata.pricing } : {}),
        ...(effective?.metadata.contextWindowSource === "estimate" ? { note: t("上下文窗口为估算；价格未知时不计作零成本") } : {}),
      };
      provider.models.push(entry);
    }
  }
  return providers;
}

/** The `models` map a settings file holds for the providers saved to it. */
export function modelsMapFor(providers: ProviderConfig[], scope: WriteScope): Record<string, ModelProfileConfig> {
  const out: Record<string, ModelProfileConfig> = Object.create(null);
  for (const p of providers) {
    if (p.scope !== scope || !p.enabled) continue;
    const apiKey = apiKeyEntry(p.key);
    for (const m of p.models) {
      if (!m.enabled || !m.model.trim()) continue;
      const entry: ModelProfileConfig = { protocol: p.protocol, model: m.model.trim() };
      if (p.baseURL.trim() && !p.implicitEndpoint) entry.baseURL = p.baseURL.trim();
      if (apiKey) entry.apiKey = apiKey;
      if (p.key.kind === "helper") entry.apiKey = p.key.command === "[redacted]" ? "[redacted]" : { helper: p.key.command };
      if (p.authentication) entry.authentication = p.authentication;
      if (m.capabilityOverrides) entry.capabilities = m.capabilityOverrides;
      if (m.discovery) entry.discovery = m.discovery;
      if (m.maxOutput > 0) entry.maxTokens = m.maxOutput;
      const headers = p.headers.filter((h) => h.name.trim());
      if (headers.length) entry.headers = Object.fromEntries(headers.map((h) => [h.name.trim(), h.value]));
      const options = { ...p.protocolOptions };
      if (p.promptCacheKey !== undefined && (p.protocol === "openai-chat" || p.protocol === "openai-responses"))
        options[p.protocol] = { ...options[p.protocol], promptCacheKey: p.promptCacheKey };
      if (p.countTokens !== undefined && p.protocol === "anthropic") options.anthropic = { ...options.anthropic, countTokens: p.countTokens };
      if (Object.keys(options).length) entry.protocolOptions = options;
      out[m.handle] = entry;
    }
  }
  return out;
}

/** A changed endpoint needs its own credential declaration and protocol metadata. */
export function changeProviderConnection(p: ProviderConfig, protocol: Protocol, baseURL: string): ProviderConfig {
  // The controlled input must keep intermediate slashes while typing e.g. https://host/v1.
  if (protocol === p.protocol && trimSlash(baseURL) === trimSlash(p.baseURL)) return baseURL === p.baseURL ? p : { ...p, baseURL };
  const changedProtocol = protocol !== p.protocol;
  return {
    ...p,
    protocol,
    baseURL,
    implicitEndpoint: false,
    key: { kind: "none" },
    authentication: p.authentication?.type === "none" ? { type: "none" } : { type: "default" },
    headers: [],
    ...(changedProtocol ? { protocolOptions: undefined, promptCacheKey: undefined, countTokens: undefined } : {}),
    models: p.models.map((m) => ({
      ...m,
      ...(changedProtocol ? { capabilityOverrides: undefined, maxOutput: 0 } : {}),
      discovery: undefined,
      metadata: undefined,
      capabilities: { tools: true, vision: false, reasoning: false, cache: false },
      contextWindow: 32_000,
      contextWindowSource: "estimate",
      price: undefined,
    })),
  };
}

/** Only explicit overrides and provider evidence are persisted. The SDK resolves defaults and their sources. */
export function withMetadata(m: ModelEntry, metadata: EffectiveModelMetadata): ModelEntry {
  const { tools, vision, reasoning, cache, contextWindow, contextWindowSource, pricing } = metadata;
  return { ...m, metadata, contextWindow, contextWindowSource, price: pricing, capabilities: { tools, vision, reasoning, cache } };
}

export function availableHandle(model: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  const base =
    model
      .split("/")
      .pop()
      ?.trim()
      .replace(/[\s:]+/g, "-") || "model";
  let handle = base;
  for (let i = 2; taken.has(handle) || Object.hasOwn(Object.prototype, handle) || handle === "prototype" || handle === "@environment"; i++)
    handle = `${base}-${i}`;
  return handle;
}

/** Keep each provider's identity across reloads by matching its saved handles. */
export function reconcileProviders(previous: ProviderConfig[], next: ProviderConfig[]): ProviderConfig[] {
  const taken = new Set<string>();
  return next.map((p) => {
    const handles = new Set(p.models.map((m) => m.handle));
    const match = previous.find((old) => old.scope === p.scope && !taken.has(old.id) && old.models.some((m) => handles.has(m.handle)));
    if (!match) return p;
    taken.add(match.id);
    const catalog = templateById(match.templateId).catalog;
    const models = p.models.map((m) => {
      const known = catalog.find((c) => c.model === m.model);
      return known && m.name === m.model ? { ...m, name: known.name } : m;
    });
    // A template's name follows the interface language; a custom provider keeps the name it was given.
    const name = match.templateId === "custom" ? match.name : templateById(match.templateId).name;
    return { ...p, id: match.id, templateId: match.templateId, name, icon: match.icon, models };
  });
}

/**
 * Keep one saved default model while any profile exists. With several
 * profiles and no `model`, the Agent cannot choose one and the first message
 * fails, so a save that leaves no valid default picks one: the profile that
 * was already the default by being the only one, else the first enabled
 * model in the list. A default whose profile was removed is replaced, or
 * cleared when no profile is left.
 */
export function nextDefaultModel(
  config: ConfigSnapshot,
  before: ProviderConfig[],
  after: ProviderConfig[],
): { id: string | null; scope: WriteScope } | undefined {
  const applied = config.sources.filter((s) => s.applied !== false);
  const saved = applied
    .map((s) => s.values.model)
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .at(-1);
  const managedBefore = new Set(before.flatMap((p) => Object.keys(modelsMapFor([p], p.scope))));
  const owner = new Map<string, WriteScope>();
  for (const p of after) for (const id of Object.keys(modelsMapFor([p], p.scope))) if (!owner.has(id)) owner.set(id, p.scope);
  const available = [...owner.keys(), ...Object.keys(config.models.profiles).filter((id) => !managedBefore.has(id) && !owner.has(id))];
  if (saved && available.includes(saved)) return undefined;
  if (available.length === 0) return saved ? { id: null, scope: savedScope(config) ?? "user" } : undefined;
  const implicit = config.models.defaultModel;
  const id = implicit && available.includes(implicit) ? implicit : available[0]!;
  return { id, scope: owner.get(id) ?? savedScope(config) ?? "user" };
}

/** The writable file the saved `model` comes from, if any. */
function savedScope(config: ConfigSnapshot): WriteScope | undefined {
  const source = config.sources.filter((s) => s.applied && typeof s.values.model === "string").at(-1)?.source;
  return source === "user" || source === "project" || source === "local" ? source : undefined;
}

/** A default in a shared file must also resolve outside this workspace. */
export function visibleProviders(providers: ProviderConfig[], scope: WriteScope) {
  return providers.filter((p) => WRITE_SCOPES.indexOf(p.scope) <= WRITE_SCOPES.indexOf(scope));
}

function defaultPlan(config: ConfigSnapshot, after: ProviderConfig[], scope: WriteScope, selection: ReturnType<typeof nextDefaultModel>, remove: string[]) {
  const applied = config.sources.filter((s) => s.applied);
  const enabled = after.filter((p) => applied.some((s) => s.source === p.scope));
  const handles = (providers: ProviderConfig[]) => new Set(providers.flatMap((p) => Object.keys(modelsMapFor([p], p.scope))));
  const available = handles(enabled);
  const visible = handles(visibleProviders(enabled, scope));
  const target = scopeValues(config, scope).model;
  let defaultModel = selection?.id;
  let blocked: string | undefined;
  const beforeDefault = config.models.defaultModel;
  const external = beforeDefault === "@environment" || (!!beforeDefault && ["flag", "policy"].includes(config.models.profiles[beforeDefault]?.source));
  if (defaultModel && !visible.has(defaultModel)) {
    // Removing a global default may leave just one project profile. It is implicit, never a global ID.
    if ((available.size <= 1 && remove.length) || external) {
      defaultModel = typeof target === "string" && remove.includes(target) ? null : undefined;
    } else {
      blocked = t("不能把「{model}」写成这个位置的默认模型。请返回并点星标选择其他默认模型，或在高级设置中更改保存位置。", { model: defaultModel });
      defaultModel = undefined;
    }
  }
  if (defaultModel === undefined && typeof target === "string" && remove.includes(target)) defaultModel = null;
  const otherDefault = applied.find(
    (s) => s.source !== scope && typeof s.values.model === "string" && remove.includes(s.values.model) && !available.has(s.values.model),
  );
  if (otherDefault) blocked = t("「{model}」仍是另一份配置的默认模型。请先在那份配置中更改默认模型，再移除它。", { model: String(otherDefault.values.model) });

  // Resolve the preview in configuration order, including a higher-priority default that shadows this write.
  let effective: string | undefined;
  for (const layer of applied) {
    const value = layer.source === scope && defaultModel !== undefined ? defaultModel : layer.values.model;
    if (typeof value === "string" && value.trim()) effective = value.trim();
  }
  const implicit = available.size === 1 ? [...available][0] : null;
  const afterDefault = external || blocked ? beforeDefault : (effective ?? implicit);
  return { defaultModel, beforeDefault, afterDefault, blocked };
}

/** Preview and commit share this plan, including changes to the implicit default. */
export function providerPlan(config: ConfigSnapshot, current: ProviderConfig[], draft: ProviderConfig, preferred?: string) {
  const saved = current.find((item) => item.id === draft.id);
  const before = saved ? modelsMapFor([saved], saved.scope) : {};
  const profiles = modelsMapFor([draft], draft.scope);
  const after = saved ? current.map((p) => (p.id === draft.id ? draft : p)) : [...current, draft];
  const selection = preferred && Object.hasOwn(profiles, preferred) ? { id: preferred, scope: draft.scope } : nextDefaultModel(config, current, after);
  const remove = Object.keys(before).filter((id) => !Object.hasOwn(profiles, id));
  const add = Object.keys(profiles).filter((id) => !Object.hasOwn(before, id));
  const update = Object.keys(profiles).filter((id) => Object.hasOwn(before, id) && JSON.stringify(before[id]) !== JSON.stringify(profiles[id]));
  const changed = draft.key.kind === "keychain" && !!draft.key.value;
  return {
    scope: draft.scope,
    profiles,
    add,
    update: changed ? Object.keys(profiles).filter((id) => Object.hasOwn(before, id)) : update,
    remove,
    ...defaultPlan(config, after, draft.scope, selection, remove),
    after,
  };
}

/** A typed key never replaces an existing credential, even when the provider name is reused. */
export function draftKeyName(id: string, used: Record<string, string>): string {
  const base = keyVariable(id).slice(0, 100);
  let name = base;
  for (let i = 2; Object.hasOwn(used, name); i++) name = `${base}_${i}`;
  return name;
}
