import { expect, test } from "@playwright/test";
import { agentFromConfig, writesFor } from "../../src/renderer/features/settings/agentSettings";
import {
  providerPlan,
  availableHandle,
  draftKeyName,
  changeProviderConnection,
  modelsMapFor,
  nextDefaultModel,
  providersFromConfig,
  reconcileProviders,
  visibleProviders,
} from "../../src/renderer/features/settings/providers";
import type { ConfigSnapshot } from "../../src/shared/agent";

function config(user: Record<string, unknown>, project: Record<string, unknown> = {}, trusted = true): ConfigSnapshot {
  const source = (name: string, values: Record<string, unknown>, applied = true) => ({ source: name, path: `/${name}.json`, exists: true, applied, values });
  return {
    workspaceTrusted: trusted,
    sources: [source("user", user), source("project", project, trusted), source("local", {}, trusted), source("flag", {}), source("policy", {})],
    effective: {
      maxTurns: { value: user.maxTurns ?? 200, source: user.maxTurns ? "user" : "default", sources: [], reload: "next turn" },
    },
    models: { profiles: {}, defaultModel: null, warnings: [] },
    userOnlyKeys: ["mode", "autoMode"],
  } as unknown as ConfigSnapshot;
}

test("settings read rules and env per file, and the sandbox field by field", () => {
  const { agent, sources } = agentFromConfig(
    config(
      { maxTurns: 50, deny: ["WebFetch"], env: { A: "1" }, sandbox: { enabled: true, network: { allowedDomains: ["a.com"] } } },
      { allow: ["Edit"], sandbox: { network: { allowedDomains: ["b.com"] } } },
    ),
  );
  expect(agent.maxTurns).toBe(50);
  expect(sources.maxTurns).toBe("user");
  expect(agent.rules).toEqual([
    { rule: "WebFetch", effect: "deny", scope: "user" },
    { rule: "Edit", effect: "allow", scope: "project" },
  ]);
  expect(agent.env).toEqual([{ key: "A", value: "1", scope: "user" }]);
  expect(agent.sandbox.enabled).toBe(true);
  expect(agent.sandbox.allowedDomains).toEqual(["a.com", "b.com"]);
  expect(sources["sandbox.allowedDomains"]).toBe("project");
});

test("an edit writes only the keys it changed, for the file being edited", () => {
  const cfg = config({ deny: ["WebFetch"], sandbox: { enabled: true } }, { allow: ["Edit"] });
  const { agent } = agentFromConfig(cfg);
  const next = {
    ...agent,
    rules: [...agent.rules, { rule: "Bash(rm:*)", effect: "deny" as const, scope: "user" as const }],
    sandbox: { ...agent.sandbox, allowedDomains: ["c.com"] },
  };
  expect(writesFor(cfg, "user", agent, next, ["rules", "sandbox.allowedDomains"])).toEqual([
    { key: "deny", value: ["WebFetch", "Bash(rm:*)"] },
    { key: "sandbox", value: { enabled: true, network: { allowedDomains: ["c.com"] } } },
  ]);
  expect(writesFor(cfg, "project", agent, { ...agent, statusLine: "" }, ["statusLine"])).toEqual([{ key: "statusLine", value: null }]);
});

test("profiles group into providers and write back unchanged", () => {
  const models = {
    "deepseek-v3.2": {
      protocol: "openai-chat",
      model: "deepseek-chat",
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "${DEEPSEEK_API_KEY}",
      maxTokens: 8192,
    },
    "deepseek-reasoner": { protocol: "openai-chat", model: "deepseek-reasoner", baseURL: "https://api.deepseek.com/v1", apiKey: "${DEEPSEEK_API_KEY}" },
    gw: { protocol: "openai-chat", model: "gpt-5", baseURL: "https://gw.example.com/v1", apiKey: "${EASY_AGENT_KEY_GW}" },
  };
  const providers = providersFromConfig(config({ models }), { EASY_AGENT_KEY_GW: "sk-••••1234" });
  expect(providers.map((p) => [p.id, p.templateId, p.models.length, p.key.kind])).toEqual([
    ["deepseek", "deepseek", 2, "env"],
    ["custom-gw_example_com", "custom", 1, "keychain"],
  ]);
  expect(providers[0]?.models[0]?.displayName).toBeUndefined();
  expect(providers[0]?.models[0]?.model).toBe("deepseek-chat");
  expect(modelsMapFor(providers, "user")).toEqual(models);

  // Fields the page does not edit survive a save.
  const counted = {
    gateway: { protocol: "anthropic", model: "claude-sonnet-4-6", baseURL: "https://gw.example.com", protocolOptions: { anthropic: { countTokens: true } } },
  };
  expect(modelsMapFor(providersFromConfig(config({ models: counted }), {}), "user")).toEqual(counted);

  // A provider whose endpoint changed keeps its identity.
  const moved = providersFromConfig(config({ models: { ...models, "deepseek-v3.2": { ...models["deepseek-v3.2"], baseURL: "http://localhost:9/v1" } } }), {});
  const kept = reconcileProviders(providers, moved);
  expect(kept.find((p) => p.models.some((m) => m.handle === "deepseek-v3.2"))?.id).toBe("deepseek");
});

test("profile authentication, helper, capabilities and protocol options survive a desktop save", () => {
  const models = {
    gateway: {
      protocol: "openai-responses",
      model: "gateway-model",
      baseURL: "https://gw.example.com/v1",
      apiKey: { helper: "vault read key" },
      authentication: { type: "header", name: "X-Gateway", prefix: "Key " },
      capabilities: { reasoning: true, effort: true, contextWindow: 120000, pricing: { input: 2, output: 8 } },
      protocolOptions: { "openai-responses": { promptCacheKey: false, reasoningOff: "none" } },
      headers: { "X-Project": "test" },
    },
    local: { protocol: "openai-chat", model: "local-model", baseURL: "http://localhost:8000/v1", authentication: { type: "none" } },
  };
  const providers = providersFromConfig(config({ models }), {});
  expect(providers[0]?.key.kind).toBe("helper");
  expect(modelsMapFor(providers, "user")).toEqual(models);
  expect(providers.find((p) => p.models[0]?.handle === "local")?.authentication?.type).toBe("none");
});

test("default and reasoning edits write only canonical fields and preserve the saved budget", () => {
  const cfg = config({ reasoning: { mode: "auto", budgetTokens: 4096 } });
  const { agent } = agentFromConfig(cfg);
  const next = { ...agent, defaultModel: "gateway", reasoningMode: "off" as const, effortLevel: "high" as const };
  expect(writesFor(cfg, "user", agent, next, ["defaultModel", "reasoningMode", "effortLevel"])).toEqual([
    { key: "model", value: "gateway" },
    { key: "reasoning", value: { mode: "off", budgetTokens: 4096, effort: "high" } },
  ]);
});

test("the editor does not invent a protocol or a known window for incomplete profiles", () => {
  const providers = providersFromConfig(
    config({
      models: {
        invalid: { model: "no-protocol" },
        custom: { protocol: "gemini", model: "unlisted" },
      },
    }),
    {},
  );
  expect(providers.flatMap((p) => p.models.map((m) => m.handle))).toEqual(["custom"]);
  expect(providers[0]?.models[0]?.contextWindow).toBe(32000);
  expect(providers[0]?.models[0]?.contextWindowSource).toBe("estimate");
  expect(providers[0]?.models[0]?.price).toBeUndefined();
});

test("changing a connection clears its credential and incompatible protocol declarations", () => {
  const [provider] = providersFromConfig(
    config({
      models: {
        gateway: {
          protocol: "anthropic",
          model: "custom",
          baseURL: "https://old.example",
          apiKey: "${SAVED_KEY}",
          authentication: { type: "header", name: "X-Gateway" },
          capabilities: { reasoning: true, adaptiveReasoning: true, contextWindow: 200000 },
          protocolOptions: { anthropic: { countTokens: true } },
          headers: { "X-Endpoint": "old" },
        },
      },
    }),
    {},
  );
  expect(changeProviderConnection(provider!, provider!.protocol, provider!.baseURL)).toBe(provider);
  const slash = changeProviderConnection(provider!, provider!.protocol, "https://old.example/");
  expect(slash.baseURL).toBe("https://old.example/");
  expect(slash.key).toBe(provider!.key);
  const typed = [..."https://new.example/v1"].reduce(
    (p, char) => changeProviderConnection(p, p.protocol, p.baseURL + char),
    changeProviderConnection(provider!, provider!.protocol, ""),
  );
  expect(typed.baseURL).toBe("https://new.example/v1");
  expect(typed.key.kind).toBe("none");
  const changed = changeProviderConnection(provider!, "openai-chat", "https://new.example/v1");
  expect(changed.key.kind).toBe("none");
  expect(changed.protocolOptions).toBeUndefined();
  expect(changed.headers).toEqual([]);
  expect(changed.models[0]?.capabilityOverrides).toBeUndefined();
  const profile = modelsMapFor([changed], "user").gateway;
  expect(profile).toEqual({
    protocol: "openai-chat",
    model: "custom",
    baseURL: "https://new.example/v1",
    authentication: { type: "default" },
  });
});

test("saving providers keeps one default model while any profile exists", () => {
  const ds = { protocol: "openai-chat", model: "deepseek-chat", baseURL: "https://api.deepseek.com/v1", apiKey: "${DEEPSEEK_API_KEY}" };
  const dr = { protocol: "openai-chat", model: "deepseek-reasoner", baseURL: "https://api.deepseek.com/v1", apiKey: "${DEEPSEEK_API_KEY}" };
  const withProfiles = (user: Record<string, unknown>, defaultModel: string | null) => {
    const cfg = config(user);
    const models = (user.models ?? {}) as Record<string, unknown>;
    cfg.models = { profiles: Object.fromEntries(Object.keys(models).map((id) => [id, {}])), defaultModel, warnings: [] } as never;
    return cfg;
  };

  // A first provider adds two enabled models and no default: the first one becomes the default.
  const empty = withProfiles({}, null);
  const added = providersFromConfig(config({ models: { "deepseek-v3.2": ds, "deepseek-reasoner": dr } }), {});
  expect(nextDefaultModel(empty, [], added)).toEqual({ id: "deepseek-v3.2", scope: "user" });

  // One profile is the default without a saved `model`; adding a second keeps it by saving it.
  const single = withProfiles({ models: { "deepseek-reasoner": dr } }, "deepseek-reasoner");
  const before = providersFromConfig(config({ models: { "deepseek-reasoner": dr } }), {});
  expect(nextDefaultModel(single, before, added)).toEqual({ id: "deepseek-reasoner", scope: "user" });

  // A saved default that still exists is left alone.
  const chosen = withProfiles({ models: { "deepseek-v3.2": ds, "deepseek-reasoner": dr }, model: "deepseek-reasoner" }, "deepseek-reasoner");
  const both = providersFromConfig(config({ models: { "deepseek-v3.2": ds, "deepseek-reasoner": dr } }), {});
  expect(nextDefaultModel(chosen, both, both)).toBeUndefined();

  // Removing the default's model picks another one.
  const remaining = providersFromConfig(config({ models: { "deepseek-v3.2": ds } }), {});
  expect(nextDefaultModel(chosen, both, remaining)).toEqual({ id: "deepseek-v3.2", scope: "user" });

  // Removing every model clears the saved default.
  expect(nextDefaultModel(chosen, both, [])).toEqual({ id: null, scope: "user" });
});

test("provider declarations, test evidence and manual overrides remain separate, including across metadata refreshes", () => {
  const models = {
    deployment: {
      protocol: "openai-chat",
      model: "alias-B",
      baseURL: "http://localhost:8800/v1",
      authentication: { type: "none" },
      discovery: { declared: { contextWindow: 64000, vision: true, maxOutputTokens: 8192 }, verified: { tools: true, forcedTools: false } },
      capabilities: { contextWindow: 48000 },
    },
  };
  const cfg = config({ models });
  cfg.models.profiles.deployment = {
    metadata: {
      contextWindow: 48000,
      contextWindowSource: "profile",
      tools: true,
      vision: true,
      reasoning: false,
      cache: false,
      sources: { tools: "verified", vision: "provider" },
      conflicts: [],
    },
  } as never;
  const [provider] = providersFromConfig(cfg, {});
  expect(provider.models[0].metadata?.sources.tools).toBe("verified");
  expect(provider.models[0].capabilities.vision).toBe(true);
  expect(modelsMapFor([provider], "user")).toEqual(models);
  const changed = changeProviderConnection(provider, provider.protocol, "http://other.local/v1");
  expect(modelsMapFor([changed], "user").deployment.discovery).toBeUndefined();
  expect(changed.models[0].metadata).toBeUndefined();
  expect(changed.models[0].capabilityOverrides).toEqual({ contextWindow: 48000 });
});

test("review changes only one provider and preserves a saved default and existing credentials", () => {
  const models = {
    a: { protocol: "openai-chat", model: "a", baseURL: "http://localhost:8000/v1", authentication: { type: "none" } },
    b: { protocol: "openai-chat", model: "b", baseURL: "http://localhost:8001/v1", apiKey: "${EASY_AGENT_KEY_CUSTOM_LOCALHOST_2}" },
  };
  const cfg = config({ models, model: "a" });
  cfg.models.defaultModel = "a";
  const current = providersFromConfig(cfg, { EASY_AGENT_KEY_CUSTOM_LOCALHOST_2: "masked" });
  const draft = { ...current[1], models: [{ ...current[1].models[0], model: "alias", handle: "other" }] };
  const plan = providerPlan(cfg, current, draft);
  expect(plan).toMatchObject({ add: ["other"], update: [], remove: ["b"], beforeDefault: "a", afterDefault: "a" });
  expect(Object.keys(plan.profiles)).toEqual(["other"]);
  expect(providerPlan(cfg, current, draft, "other").defaultModel).toBe("other");
  expect(draftKeyName("custom-localhost-2", { EASY_AGENT_KEY_CUSTOM_LOCALHOST_2: "masked" })).toBe("EASY_AGENT_KEY_CUSTOM_LOCALHOST_2_2");
  expect(availableHandle("org/m", ["m", "m-2"])).toBe("m-3");
  expect(availableHandle("__proto__", [])).toBe("__proto__-2");
});

test("a preview never turns an implicit local default into a broader default, or hides a stronger selection", () => {
  const profile = { protocol: "openai-chat", model: "model", baseURL: "http://localhost:8000/v1", authentication: { type: "none" } };
  const cfg = config({});
  const local = cfg.sources.find((s) => s.source === "local")!;
  local.values = { models: { "local-a": profile } };
  cfg.models.defaultModel = "local-a";
  const current = providersFromConfig(cfg, {});
  const [global] = providersFromConfig(config({ models: { "global-b": profile } }), {});
  expect(visibleProviders(current, "user")).toEqual([]);
  expect(visibleProviders(current, "project")).toEqual([]);
  expect(visibleProviders(current, "local")).toEqual(current);
  for (const scope of ["user", "project"] as const) {
    const draft = { ...global, scope };
    const plan = providerPlan(cfg, current, draft);
    expect(plan.blocked).toContain("local-a");
    expect(plan.defaultModel).toBeUndefined();
    expect(providerPlan(cfg, current, draft, "global-b")).toMatchObject({ blocked: undefined, defaultModel: "global-b", afterDefault: "global-b" });
  }
  expect(providerPlan(cfg, current, { ...global, scope: "local" })).toMatchObject({ blocked: undefined, defaultModel: "local-a", afterDefault: "local-a" });
  local.values.model = "local-a";
  expect(providerPlan(cfg, current, global, "global-b")).toMatchObject({ blocked: undefined, defaultModel: "global-b", afterDefault: "local-a" });
  expect(providerPlan(cfg, current, global)).toMatchObject({ blocked: undefined, defaultModel: undefined, afterDefault: "local-a" });
});

test("deleting a model clears its own default without leaving another layer with a missing selection", () => {
  const profile = { protocol: "openai-chat", model: "model", baseURL: "http://localhost:8000/v1", authentication: { type: "none" } };
  const cfg = config({ models: { global: profile }, model: "global" }, { models: { project: profile } });
  cfg.models.defaultModel = "global";
  const current = providersFromConfig(cfg, {});
  const draft = { ...current[0], enabled: false };
  expect(providerPlan(cfg, current, draft)).toMatchObject({ blocked: undefined, defaultModel: null, afterDefault: "project" });
  cfg.sources.find((s) => s.source === "project")!.values.model = "global";
  expect(providerPlan(cfg, current, draft).blocked).toContain("global");
});
