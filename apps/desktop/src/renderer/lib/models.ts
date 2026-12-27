/**
 * Model configuration: providers, the models under them, and how they map to
 * Easy Agent's settings.
 *
 * Today Easy Agent stores one flat profile per model:
 *
 *   "models": { "<handle>": { protocol, model, baseURL, apiKey, authentication, maxTokens, headers, capabilities, protocolOptions } }
 *   "model": "<handle>",
 *   "modelRoles": { background, think, longContext }
 *
 * The UI groups profiles by provider so a key and an endpoint are entered once,
 * and writes one profile per enabled model.
 *
 * TODO(config): add a `providers` block that profiles reference by id, so
 *   baseURL / apiKey / headers are not repeated in every profile.
 * TODO(runtime): Azure OpenAI (api-version, deployment names), AWS Bedrock
 *   (SigV4), and Vertex AI (Google Cloud auth) need their own protocols.
 */

import { t } from "../../shared/i18n";
import type { ModelCapabilities, Authentication, ProtocolOptions, EffectiveModelMetadata, ModelProfileConfig } from "eagent/sdk";
import type { BrandId } from "../design/BrandIcon";
import type { WriteScope } from "./scopes";

export type Protocol = "anthropic" | "openai-chat" | "openai-responses" | "gemini";

/** The protocols a provider can speak, with what each is good for. */
export function protocols(): { id: Protocol; label: string; short: string; hint: string }[] {
  return [
    { id: "anthropic", label: "Anthropic Messages", short: "Anthropic", hint: t("Messages API；能力取决于所选模型和端点") },
    { id: "openai-chat", label: "OpenAI Chat Completions", short: "OpenAI Chat", hint: t("兼容面最广，绝大多数服务商和本地推理框架都支持") },
    { id: "openai-responses", label: "OpenAI Responses", short: "Responses", hint: t("OpenAI 新接口，推理模型效果更好") },
    { id: "gemini", label: "Google Gemini", short: "Gemini", hint: t("Gemini 原生协议") },
  ];
}

/** Path the runtime appends to the base URL for a streaming request. */
export function requestPath(protocol: Protocol, model: string): string {
  if (protocol === "anthropic") return "/v1/messages";
  if (protocol === "openai-responses") return "/responses";
  if (protocol === "gemini") return `/models/${model}:streamGenerateContent`;
  return "/chat/completions";
}

export interface Capabilities {
  tools: boolean;
  vision: boolean;
  reasoning: boolean;
  cache: boolean;
}

export interface ModelEntry {
  /** Profile id: the key under `models`, used by `--model` and `/model`. */
  handle: string;
  /** Model name sent to the provider. */
  model: string;
  name: string;
  contextWindow: number;
  /** Written as `maxTokens`. */
  maxOutput: number;
  capabilities: Capabilities;
  /** Explicit overrides survive edits; displayed facts come from the runtime. */
  capabilityOverrides?: ModelCapabilities;
  contextWindowSource?: EffectiveModelMetadata["contextWindowSource"];
  metadata?: EffectiveModelMetadata;
  discovery?: ModelProfileConfig["discovery"];
  /** USD per million tokens. */
  price?: { input: number; output: number; cacheRead?: number };
  enabled: boolean;
  note?: string;
}

export type KeySource =
  /** `${NAME}` in the settings file, resolved from the environment. */
  | { kind: "env"; name: string }
  /** Kept in the OS keychain and passed to the Agent as `${EASY_AGENT_KEY_<name>}`. `value` is a key typed but not stored yet. */
  | { kind: "keychain"; name: string; masked: string; value?: string }
  /** Written into the settings file itself; the Agent never returns it. */
  | { kind: "inline" }
  | { kind: "helper"; command: string }
  | { kind: "none" };

export interface ProviderConfig {
  id: string;
  templateId: string;
  name: string;
  icon: BrandId | null;
  protocol: Protocol;
  baseURL: string;
  /** The loaded profile relies on the protocol default. Show its endpoint without changing the stored declaration. */
  implicitEndpoint?: boolean;
  key: KeySource;
  enabled: boolean;
  headers: { name: string; value: string }[];
  authentication?: Authentication;
  protocolOptions?: ProtocolOptions;
  promptCacheKey?: boolean;
  /** Anthropic protocol: count requests with the token-counting endpoint; kept as the settings file has it. */
  countTokens?: boolean;
  models: ModelEntry[];
  /** Settings file the provider's profiles are written to. */
  scope: WriteScope;
  check?: { state: "ok" | "error" | "checking"; latency?: number; message?: string; model?: string };
}

export type ProviderCategory = "official" | "china" | "aggregator" | "cloud" | "local" | "custom";

export interface ProviderTemplate {
  id: string;
  name: string;
  icon: BrandId | null;
  category: ProviderCategory;
  protocol: Protocol;
  baseURL: string;
  envKey?: string;
  keyUrl?: string;
  /** Other endpoints the provider offers, e.g. an Anthropic-compatible one. */
  endpoints?: { label: string; protocol: Protocol; baseURL: string }[];
  /** Models the provider's `/models` returns, with catalog metadata. */
  catalog: ModelEntry[];
  local?: boolean;
  unsupported?: string;
  description: string;
}

/** Names for the picker only. Capability values come from models/metadata, never from the display name. */
export function modelEntry(handle: string, model: string, name = model, note?: string): ModelEntry {
  return {
    handle,
    model,
    name,
    enabled: true,
    contextWindow: 32000,
    contextWindowSource: "estimate",
    maxOutput: 0,
    capabilities: { tools: true, vision: false, reasoning: false, cache: false },
    note,
  };
}
const m = modelEntry;

/** The providers the Models page offers and the models known for each, with their text in the current language. */
export function templates(): ProviderTemplate[] {
  return [
    {
      id: "anthropic",
      name: "Anthropic",
      icon: "anthropic",
      category: "official",
      protocol: "anthropic",
      baseURL: "https://api.anthropic.com",
      envKey: "ANTHROPIC_API_KEY",
      keyUrl: "console.anthropic.com/settings/keys",
      description: t("Claude 系列，通过 Anthropic Messages 连接"),
      catalog: [
        m("claude-opus-4-1", "claude-opus-4-1", "Claude Opus 4.1"),
        m("claude-sonnet-4-5", "claude-sonnet-4-5", "Claude Sonnet 4.5", t("推荐")),
        m("claude-haiku-4-5", "claude-haiku-4-5", "Claude Haiku 4.5"),
      ],
    },
    {
      id: "openai",
      name: "OpenAI",
      icon: "openai",
      category: "official",
      protocol: "openai-responses",
      baseURL: "https://api.openai.com/v1",
      envKey: "OPENAI_API_KEY",
      keyUrl: "platform.openai.com/api-keys",
      description: t("GPT-5 和 Codex 系列"),
      endpoints: [{ label: "Chat Completions", protocol: "openai-chat", baseURL: "https://api.openai.com/v1" }],
      catalog: [
        m("gpt-5", "gpt-5", "GPT-5"),
        m("gpt-5-codex", "gpt-5-codex", "GPT-5 Codex"),
        m("gpt-5-mini", "gpt-5-mini", "GPT-5 mini"),
        m("gpt-4.1", "gpt-4.1", "GPT-4.1"),
      ],
    },
    {
      id: "google",
      name: "Google Gemini",
      icon: "gemini",
      category: "official",
      protocol: "gemini",
      baseURL: "https://generativelanguage.googleapis.com/v1beta",
      envKey: "GEMINI_API_KEY",
      keyUrl: "aistudio.google.com/apikey",
      description: t("Gemini 2.5 系列，百万级上下文"),
      catalog: [m("gemini-2.5-pro", "gemini-2.5-pro", "Gemini 2.5 Pro"), m("gemini-2.5-flash", "gemini-2.5-flash", "Gemini 2.5 Flash")],
    },
    {
      id: "deepseek",
      name: "DeepSeek",
      icon: "deepseek",
      category: "china",
      protocol: "openai-chat",
      baseURL: "https://api.deepseek.com/v1",
      envKey: "DEEPSEEK_API_KEY",
      keyUrl: "platform.deepseek.com/api_keys",
      description: t("{models}，也提供 Anthropic 兼容接口", { models: "DeepSeek V3.2" }),
      endpoints: [{ label: t("Anthropic 兼容"), protocol: "anthropic", baseURL: "https://api.deepseek.com/anthropic" }],
      catalog: [
        m("deepseek-v3.2", "deepseek-chat", "DeepSeek V3.2"),
        m("deepseek-reasoner", "deepseek-reasoner", t("{model} 思考模式", { model: "DeepSeek V3.2" })),
      ],
    },
    {
      id: "bailian",
      name: t("阿里云百炼"),
      icon: "bailian",
      category: "china",
      protocol: "openai-chat",
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      envKey: "DASHSCOPE_API_KEY",
      keyUrl: "bailian.console.aliyun.com",
      description: t("通义千问 Qwen3 系列"),
      catalog: [
        m("qwen3-coder-plus", "qwen3-coder-plus", "Qwen3 Coder Plus"),
        m("qwen3-max", "qwen3-max", "Qwen3 Max"),
        m("qwen-vl-max", "qwen-vl-max", "Qwen VL Max"),
      ],
    },
    {
      id: "moonshot",
      name: "Moonshot",
      icon: "kimi",
      category: "china",
      protocol: "openai-chat",
      baseURL: "https://api.moonshot.cn/v1",
      envKey: "MOONSHOT_API_KEY",
      keyUrl: "platform.moonshot.cn/console/api-keys",
      description: t("{models}，也提供 Anthropic 兼容接口", { models: "Kimi K2" }),
      endpoints: [{ label: t("Anthropic 兼容"), protocol: "anthropic", baseURL: "https://api.moonshot.cn/anthropic" }],
      catalog: [
        m("kimi-k2", "kimi-k2-0905-preview", "Kimi K2"),
        m("kimi-k2-turbo", "kimi-k2-turbo-preview", "Kimi K2 Turbo"),
        m("kimi-k2-thinking", "kimi-k2-thinking", "Kimi K2 Thinking"),
      ],
    },
    {
      id: "zhipu",
      name: t("智谱 BigModel"),
      icon: "zhipu",
      category: "china",
      protocol: "openai-chat",
      baseURL: "https://open.bigmodel.cn/api/paas/v4",
      envKey: "ZHIPU_API_KEY",
      keyUrl: "bigmodel.cn/usercenter/apikeys",
      description: t("{models}，也提供 Anthropic 兼容接口", { models: "GLM-4.6" }),
      endpoints: [{ label: t("Anthropic 兼容"), protocol: "anthropic", baseURL: "https://open.bigmodel.cn/api/anthropic" }],
      catalog: [m("glm-4.6", "glm-4.6", "GLM-4.6"), m("glm-4.5-air", "glm-4.5-air", "GLM-4.5 Air"), m("glm-4.5v", "glm-4.5v", "GLM-4.5V")],
    },
    {
      id: "minimax",
      name: "MiniMax",
      icon: "minimax",
      category: "china",
      protocol: "anthropic",
      baseURL: "https://api.minimaxi.com/anthropic",
      envKey: "MINIMAX_API_KEY",
      description: t("MiniMax-M2，推荐走 Anthropic 兼容接口"),
      catalog: [m("minimax-m2", "MiniMax-M2", "MiniMax M2")],
    },
    {
      id: "volcengine",
      name: t("火山方舟"),
      icon: "volcengine",
      category: "china",
      protocol: "openai-chat",
      baseURL: "https://ark.cn-beijing.volces.com/api/v3",
      envKey: "ARK_API_KEY",
      description: t("豆包 Seed 系列"),
      catalog: [m("doubao-seed-code", "doubao-seed-code-preview", "Doubao Seed Code"), m("doubao-seed-1.6", "doubao-seed-1-6", "Doubao Seed 1.6")],
    },
    {
      id: "siliconflow",
      name: t("硅基流动"),
      icon: "siliconcloud",
      category: "aggregator",
      protocol: "openai-chat",
      baseURL: "https://api.siliconflow.cn/v1",
      envKey: "SILICONFLOW_API_KEY",
      description: t("国内的开源模型托管平台"),
      catalog: [
        m("sf-deepseek-v3.2", "deepseek-ai/DeepSeek-V3.2-Exp", "DeepSeek V3.2"),
        m("sf-qwen3-coder", "Qwen/Qwen3-Coder-480B-A35B-Instruct", "Qwen3 Coder 480B"),
        m("sf-kimi-k2", "moonshotai/Kimi-K2-Instruct-0905", "Kimi K2"),
        m("sf-glm-4.6", "zai-org/GLM-4.6", "GLM-4.6"),
      ],
    },
    {
      id: "openrouter",
      name: "OpenRouter",
      icon: "openrouter",
      category: "aggregator",
      protocol: "openai-chat",
      baseURL: "https://openrouter.ai/api/v1",
      envKey: "OPENROUTER_API_KEY",
      keyUrl: "openrouter.ai/keys",
      description: t("一个 Key 调用几百个模型"),
      catalog: [
        m("or-claude-sonnet-4.5", "anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5"),
        m("or-gpt-5", "openai/gpt-5", "GPT-5"),
        m("or-grok-code-fast", "x-ai/grok-code-fast-1", "Grok Code Fast 1"),
        m("or-qwen3-coder", "qwen/qwen3-coder", "Qwen3 Coder"),
      ],
    },
    {
      id: "xai",
      name: "xAI",
      icon: "xai",
      category: "official",
      protocol: "openai-chat",
      baseURL: "https://api.x.ai/v1",
      envKey: "XAI_API_KEY",
      description: t("Grok 系列"),
      catalog: [m("grok-code-fast-1", "grok-code-fast-1", "Grok Code Fast 1"), m("grok-4", "grok-4", "Grok 4")],
    },
    {
      id: "mistral",
      name: "Mistral",
      icon: "mistral",
      category: "official",
      protocol: "openai-chat",
      baseURL: "https://api.mistral.ai/v1",
      envKey: "MISTRAL_API_KEY",
      description: t("Devstral 和 Codestral"),
      catalog: [m("devstral-medium", "devstral-medium-latest", "Devstral Medium"), m("codestral", "codestral-latest", "Codestral")],
    },
    {
      id: "groq",
      name: "Groq",
      icon: "groq",
      category: "aggregator",
      protocol: "openai-chat",
      baseURL: "https://api.groq.com/openai/v1",
      envKey: "GROQ_API_KEY",
      description: t("极快的推理速度"),
      catalog: [m("groq-kimi-k2", "moonshotai/kimi-k2-instruct-0905", "Kimi K2")],
    },
    {
      id: "azure",
      name: "Azure OpenAI",
      icon: "azure",
      category: "cloud",
      protocol: "openai-responses",
      baseURL: "https://<resource>.openai.azure.com/openai/v1",
      envKey: "AZURE_OPENAI_API_KEY",
      description: t("用 v1 兼容地址接入；模型名填部署名"),
      catalog: [],
    },
    {
      id: "bedrock",
      name: "AWS Bedrock",
      icon: "bedrock",
      category: "cloud",
      protocol: "anthropic",
      baseURL: "",
      description: t("通过 AWS 账号调用 Claude"),
      unsupported: t("需要 SigV4 签名，Easy Agent 暂不支持"),
      catalog: [],
    },
    {
      id: "vertex",
      name: "Vertex AI",
      icon: "vertexai",
      category: "cloud",
      protocol: "gemini",
      baseURL: "",
      description: t("通过 Google Cloud 调用 Gemini 和 Claude"),
      unsupported: t("需要 Google Cloud 认证，Easy Agent 暂不支持"),
      catalog: [],
    },
    {
      id: "ollama",
      name: "Ollama",
      icon: "ollama",
      category: "local",
      protocol: "openai-chat",
      baseURL: "http://localhost:11434/v1",
      local: true,
      description: t("在本机运行开源模型"),
      catalog: [
        m("qwen3-coder-30b", "qwen3-coder:30b", "Qwen3 Coder 30B"),
        m("gpt-oss-20b", "gpt-oss:20b", "gpt-oss 20B"),
        m("deepseek-r1-14b", "deepseek-r1:14b", "DeepSeek R1 14B", t("不支持工具调用")),
      ],
    },
    {
      id: "lmstudio",
      name: "LM Studio",
      icon: "lmstudio",
      category: "local",
      protocol: "openai-chat",
      baseURL: "http://localhost:1234/v1",
      local: true,
      description: t("图形化的本地模型管理"),
      catalog: [m("lms-qwen3-coder", "qwen/qwen3-coder-30b", "Qwen3 Coder 30B")],
    },
    {
      id: "vllm",
      name: "vLLM",
      icon: "vllm",
      category: "local",
      protocol: "openai-chat",
      baseURL: "http://localhost:8000/v1",
      local: true,
      description: t("自建推理服务"),
      catalog: [],
    },
    {
      id: "custom",
      name: t("自定义服务商"),
      icon: null,
      category: "custom",
      protocol: "openai-chat",
      baseURL: "",
      description: t("任何 OpenAI、Anthropic 或 Gemini 兼容的接口"),
      catalog: [],
    },
  ];
}

export function templateById(id: string): ProviderTemplate {
  const all = templates();
  return all.find((template) => template.id === id) ?? all[all.length - 1];
}

/** What a provider's `apiKey` entry says in the settings file. */
export function apiKeyEntry(key: KeySource): string | undefined {
  if (key.kind === "env") return `\${${key.name}}`;
  if (key.kind === "keychain") return `\${${key.name}}`;
  if (key.kind === "inline") return "[redacted]";
  if (key.kind === "helper") return "[redacted]";
  return undefined;
}

/** The `models.<handle>` entries a provider writes, indented for the `models` object. */
export function profileEntryLines(p: ProviderConfig): string[] {
  const key = apiKeyEntry(p.key);
  const lines: string[] = [];
  const enabled = p.models.filter((x) => x.enabled);
  enabled.forEach((x, i) => {
    const entry: Record<string, unknown> = { protocol: p.protocol, model: x.model };
    if (p.baseURL && !p.implicitEndpoint) entry.baseURL = p.baseURL;
    if (key) entry.apiKey = p.key.kind === "helper" && p.key.command !== "[redacted]" ? { helper: p.key.command } : key;
    if (p.authentication) entry.authentication = p.authentication;
    if (x.capabilityOverrides) entry.capabilities = x.capabilityOverrides;
    if (x.discovery) entry.discovery = x.discovery;
    if (x.maxOutput) entry.maxTokens = x.maxOutput;
    if (p.headers.length) entry.headers = Object.fromEntries(p.headers.filter((h) => h.name).map((h) => [h.name, h.value]));
    const options = { ...p.protocolOptions };
    if (p.promptCacheKey !== undefined && (p.protocol === "openai-chat" || p.protocol === "openai-responses"))
      options[p.protocol] = { ...options[p.protocol], promptCacheKey: p.promptCacheKey };
    if (p.countTokens !== undefined && p.protocol === "anthropic") options.anthropic = { ...options.anthropic, countTokens: p.countTokens };
    if (Object.keys(options).length) entry.protocolOptions = options;
    const body = JSON.stringify(entry, null, 2)
      .split("\n")
      .slice(1, -1)
      .map((l) => `    ${l}`);
    lines.push(`    "${x.handle}": {`, ...body);
    lines.push(`    }${i === enabled.length - 1 ? "" : ","}`);
  });
  return lines;
}

/** The provider's canonical profiles as a settings file fragment. */
export function profileJson(p: ProviderConfig, scopeFile: string): string {
  const head = [`// ${scopeFile}`];
  if (p.key.kind === "keychain") head.push(`// ${t("密钥存在系统凭据存储里，命令行 eagent 也读得到")}`);
  return [...head, "{", '  "models": {', ...profileEntryLines(p), "  }", "}"].join("\n");
}
