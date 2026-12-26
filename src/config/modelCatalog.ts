/** Bundled limits and capabilities, bound to the service that advertises each ID. */
import type { ModelCapabilities, ModelProtocol } from "./modelSchema.js";

export const DEFAULT_PROVIDER_BASE_URLS: Readonly<Record<ModelProtocol, string>> = {
  anthropic: "https://api.anthropic.com",
  "openai-chat": "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

interface ServiceCatalog {
  connections: { protocol: ModelProtocol; baseURL: string }[];
  envKey?: string;
  models: Record<string, ModelCapabilities>;
}

function model(
  contextWindow: number,
  maxOutputTokens: number,
  flags: (keyof Pick<ModelCapabilities, "tools" | "vision" | "reasoning" | "cache">)[],
  pricing?: ModelCapabilities["pricing"],
): ModelCapabilities {
  return {
    contextWindow,
    maxOutputTokens,
    tools: flags.includes("tools"),
    vision: flags.includes("vision"),
    reasoning: flags.includes("reasoning"),
    cache: flags.includes("cache"),
    ...(pricing ? { pricing } : {}),
  };
}

const services: ServiceCatalog[] = [
  {
    connections: [{ protocol: "anthropic", baseURL: "https://api.anthropic.com" }],
    envKey: "ANTHROPIC_API_KEY",
    models: {
      "claude-opus-4-1": model(200_000, 32_000, ["tools", "vision", "reasoning", "cache"], {
        input: 15,
        output: 75,
        cacheRead: 1.5,
      }),
      "claude-sonnet-4-5": model(200_000, 64_000, ["tools", "vision", "reasoning", "cache"], {
        input: 3,
        output: 15,
        cacheRead: 0.3,
      }),
      "claude-haiku-4-5": model(200_000, 64_000, ["tools", "vision", "reasoning", "cache"], {
        input: 1,
        output: 5,
        cacheRead: 0.1,
      }),
    },
  },
  {
    connections: [
      { protocol: "openai-responses", baseURL: "https://api.openai.com/v1" },
      { protocol: "openai-chat", baseURL: "https://api.openai.com/v1" },
    ],
    envKey: "OPENAI_API_KEY",
    models: {
      "gpt-5": model(400_000, 128_000, ["tools", "vision", "reasoning", "cache"], {
        input: 1.25,
        output: 10,
        cacheRead: 0.125,
      }),
      "gpt-5-codex": model(400_000, 128_000, ["tools", "vision", "reasoning", "cache"], {
        input: 1.25,
        output: 10,
        cacheRead: 0.125,
      }),
      "gpt-5-mini": model(400_000, 128_000, ["tools", "vision", "reasoning", "cache"], {
        input: 0.25,
        output: 2,
        cacheRead: 0.025,
      }),
      "gpt-4.1": model(1_000_000, 32_768, ["tools", "vision", "cache"], { input: 2, output: 8, cacheRead: 0.5 }),
    },
  },
  {
    connections: [{ protocol: "gemini", baseURL: "https://generativelanguage.googleapis.com/v1beta" }],
    envKey: "GEMINI_API_KEY",
    models: {
      "gemini-2.5-pro": model(1_048_576, 65_536, ["tools", "vision", "reasoning", "cache"], {
        input: 1.25,
        output: 10,
        cacheRead: 0.31,
      }),
      "gemini-2.5-flash": model(1_048_576, 65_536, ["tools", "vision", "reasoning", "cache"], {
        input: 0.3,
        output: 2.5,
        cacheRead: 0.075,
      }),
    },
  },
  {
    connections: [
      { protocol: "openai-chat", baseURL: "https://api.deepseek.com/v1" },
      { protocol: "anthropic", baseURL: "https://api.deepseek.com/anthropic" },
    ],
    envKey: "DEEPSEEK_API_KEY",
    models: {
      "deepseek-chat": model(128_000, 8_192, ["tools", "cache"], { input: 0.28, output: 0.42, cacheRead: 0.028 }),
      "deepseek-reasoner": model(128_000, 65_536, ["tools", "reasoning", "cache"], {
        input: 0.28,
        output: 0.42,
        cacheRead: 0.028,
      }),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1" }],
    envKey: "DASHSCOPE_API_KEY",
    models: {
      "qwen3-coder-plus": model(1_000_000, 65_536, ["tools", "cache"], { input: 1, output: 5 }),
      "qwen3-max": model(262_144, 32_768, ["tools", "reasoning", "cache"], { input: 1.2, output: 6 }),
      "qwen-vl-max": model(131_072, 8_192, ["tools", "vision"], { input: 0.8, output: 3.2 }),
    },
  },
  {
    connections: [
      { protocol: "openai-chat", baseURL: "https://api.moonshot.cn/v1" },
      { protocol: "anthropic", baseURL: "https://api.moonshot.cn/anthropic" },
    ],
    envKey: "MOONSHOT_API_KEY",
    models: {
      "kimi-k2-0905-preview": model(262_144, 16_384, ["tools", "cache"], { input: 0.6, output: 2.5, cacheRead: 0.15 }),
      "kimi-k2-turbo-preview": model(262_144, 16_384, ["tools", "cache"], { input: 1.15, output: 8 }),
      "kimi-k2-thinking": model(262_144, 16_384, ["tools", "reasoning", "cache"], { input: 0.6, output: 2.5 }),
    },
  },
  {
    connections: [
      { protocol: "openai-chat", baseURL: "https://open.bigmodel.cn/api/paas/v4" },
      { protocol: "anthropic", baseURL: "https://open.bigmodel.cn/api/anthropic" },
    ],
    envKey: "ZHIPU_API_KEY",
    models: {
      "glm-4.6": model(200_000, 128_000, ["tools", "reasoning", "cache"], { input: 0.6, output: 2.2 }),
      "glm-4.5-air": model(131_072, 98_304, ["tools", "reasoning", "cache"], { input: 0.2, output: 1.1 }),
      "glm-4.5v": model(65_536, 16_384, ["tools", "vision", "reasoning"], { input: 0.6, output: 1.8 }),
    },
  },
  {
    connections: [{ protocol: "anthropic", baseURL: "https://api.minimaxi.com/anthropic" }],
    envKey: "MINIMAX_API_KEY",
    models: {
      "MiniMax-M2": model(204_800, 131_072, ["tools", "reasoning", "cache"], { input: 0.3, output: 1.2 }),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "https://ark.cn-beijing.volces.com/api/v3" }],
    envKey: "ARK_API_KEY",
    models: {
      "doubao-seed-code-preview": model(262_144, 32_768, ["tools", "vision", "reasoning", "cache"], {
        input: 0.17,
        output: 1.12,
      }),
      "doubao-seed-1-6": model(262_144, 32_768, ["tools", "vision", "reasoning", "cache"], {
        input: 0.11,
        output: 1.1,
      }),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "https://api.siliconflow.cn/v1" }],
    envKey: "SILICONFLOW_API_KEY",
    models: {
      "deepseek-ai/DeepSeek-V3.2-Exp": model(163_840, 8_192, ["tools"]),
      "Qwen/Qwen3-Coder-480B-A35B-Instruct": model(262_144, 65_536, ["tools"]),
      "moonshotai/Kimi-K2-Instruct-0905": model(262_144, 16_384, ["tools"]),
      "zai-org/GLM-4.6": model(200_000, 128_000, ["tools", "reasoning"]),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "https://openrouter.ai/api/v1" }],
    envKey: "OPENROUTER_API_KEY",
    models: {
      "anthropic/claude-sonnet-4.5": model(1_000_000, 64_000, ["tools", "vision", "reasoning", "cache"], {
        input: 3,
        output: 15,
      }),
      "openai/gpt-5": model(400_000, 128_000, ["tools", "vision", "reasoning", "cache"], { input: 1.25, output: 10 }),
      "x-ai/grok-code-fast-1": model(256_000, 10_000, ["tools", "reasoning", "cache"], { input: 0.2, output: 1.5 }),
      "qwen/qwen3-coder": model(262_144, 262_144, ["tools"], { input: 0.22, output: 0.95 }),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "https://api.x.ai/v1" }],
    envKey: "XAI_API_KEY",
    models: {
      "grok-code-fast-1": model(256_000, 10_000, ["tools", "reasoning", "cache"], { input: 0.2, output: 1.5 }),
      "grok-4": model(256_000, 64_000, ["tools", "vision", "reasoning", "cache"], { input: 3, output: 15 }),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "https://api.mistral.ai/v1" }],
    envKey: "MISTRAL_API_KEY",
    models: {
      "devstral-medium-latest": model(131_072, 32_768, ["tools"], { input: 0.4, output: 2 }),
      "codestral-latest": model(256_000, 32_768, ["tools"], { input: 0.3, output: 0.9 }),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "https://api.groq.com/openai/v1" }],
    envKey: "GROQ_API_KEY",
    models: {
      "moonshotai/kimi-k2-instruct-0905": model(262_144, 16_384, ["tools"], { input: 1, output: 3 }),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "http://localhost:11434/v1" }],
    models: {
      "qwen3-coder:30b": model(262_144, 65_536, ["tools"]),
      "gpt-oss:20b": model(131_072, 32_768, ["tools", "reasoning"]),
      "deepseek-r1:14b": model(131_072, 32_768, ["reasoning"]),
    },
  },
  {
    connections: [{ protocol: "openai-chat", baseURL: "http://localhost:1234/v1" }],
    models: {
      "qwen/qwen3-coder-30b": model(262_144, 65_536, ["tools"]),
    },
  },
];

export function catalogForService(protocol: ModelProtocol, baseURL: string): ServiceCatalog | undefined {
  const trimmed = baseURL.replace(/\/+$/, "");
  const url = protocol === "anthropic" ? trimmed.replace(/\/v1$/i, "") : trimmed;
  return services.find((service) => service.connections.some((c) => c.protocol === protocol && c.baseURL === url));
}
