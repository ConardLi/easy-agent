import { expect, test } from "@playwright/test";
import { failedMcpServers, modelProblem } from "../../src/renderer/features/workspace/attention";
import type { ConfigSnapshot, RuntimeInventory } from "../../src/shared/agent";

function config(
  profiles: Record<string, Partial<{ hasApiKey: boolean; authentication: { type: string } }>>,
  defaultModel: string | null,
  warnings: string[] = [],
) {
  const full = Object.fromEntries(
    Object.entries(profiles).map(([id, p]) => [id, { protocol: "anthropic", model: id, hasApiKey: true, authentication: { type: "default" }, ...p }]),
  );
  return { models: { profiles: full, defaultModel, warnings } } as unknown as ConfigSnapshot;
}

test("no profile, a profile without a key, and a broken profile are reported before sending", () => {
  expect(modelProblem(undefined, undefined)).toBeNull();
  expect(modelProblem(config({}, null), undefined)?.title).toContain("还没有可用的模型");
  expect(modelProblem(config({ a: {} }, "a"), undefined)).toBeNull();
  expect(modelProblem(config({ a: { hasApiKey: false } }, "a"), undefined)?.title).toBe("模型「a」还没有 API Key，发送消息前先在模型设置里填写。");
  expect(modelProblem(config({ a: { hasApiKey: false, authentication: { type: "none" } } }, "a"), undefined)).toBeNull();
  // The session's own profile decides, not the default.
  expect(modelProblem(config({ a: {}, b: { hasApiKey: false } }, "a"), "b")?.title).toContain("「b」");
  expect(modelProblem(config({ a: {} }, "a", ["models.gone: environment reference KEY is unset"]), "gone")).toEqual({
    title: "模型「gone」的连接配置读不出来。",
    detail: "models.gone: environment reference KEY is unset",
  });
  // Several profiles and no default: nothing would run until one is chosen.
  expect(modelProblem(config({ a: {}, b: {} }, null), undefined)?.title).toBe("有 2 个模型，但还没有选定默认模型。选一个后才能发送消息。");
  expect(modelProblem(config({ a: {}, b: {} }, null), "b")).toBeNull();
  // An unknown profile with no diagnostic is left to the model picker.
  expect(modelProblem(config({ a: {} }, "a"), "other")).toBeNull();
});

test("failed MCP servers come with the Agent's error", () => {
  const inventory = {
    mcpServers: [
      { name: "ok", status: "connected" },
      { name: "broken", status: "failed", error: "spawn nope ENOENT" },
      { name: "slow", status: "pending" },
    ],
  } as unknown as RuntimeInventory;
  expect(failedMcpServers(inventory)).toEqual([{ name: "broken", error: "spawn nope ENOENT" }]);
  expect(failedMcpServers(undefined)).toEqual([]);
});
