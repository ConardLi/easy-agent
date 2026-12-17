import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import type { Prefs } from "../../src/shared/contract";
import type { AgentWorld } from "./agent";
import { answerFolderDialog, type LaunchedApp, launchApp } from "./app";

/** Error and empty states set up through real configuration, for the e2e and visual suites. */

const settingsFile = (world: AgentWorld) => join(world.home, ".easy-agent", "settings.json");

function patchSettings(world: AgentWorld, patch: (settings: Record<string, unknown>) => Record<string, unknown>): void {
  const file = settingsFile(world);
  writeFileSync(file, JSON.stringify(patch(JSON.parse(readFileSync(file, "utf8")))));
}

/** Preferences that run an `eagent` that does not exist, so the Agent process cannot start. */
export const missingAgent = (world: AgentWorld): Partial<Prefs> => ({ agentRuntime: "system", agentPath: join(world.home, "no-such-eagent") });

/** The fixture profile without its API Key. */
export function removeApiKey(world: AgentWorld): void {
  patchSettings(world, (settings) => {
    const models = settings.models as Record<string, Record<string, unknown>>;
    const { apiKey: _, ...profile } = models["fixture-model"]!;
    return { ...settings, models: { ...models, "fixture-model": profile } };
  });
}

/** A global MCP server whose command does not exist. */
export function addBrokenMcpServer(world: AgentWorld, name = "broken"): void {
  patchSettings(world, (settings) => ({ ...settings, mcpServers: { [name]: { command: join(world.home, "no-such-mcp-server") } } }));
}

/**
 * A context window far smaller than what the fixture reports a request
 * carries, with automatic compaction off: the second model call of a turn is
 * refused at the blocking limit.
 */
export function smallContext(world: AgentWorld): Record<string, string> {
  patchSettings(world, (settings) => ({ ...settings, harnesses: { default: { compaction: { auto: false } } } }));
  world.fixture.countTokens("on");
  return { ...world.env, EASY_AGENT_MAX_CONTEXT_TOKENS: "4000" };
}

/** Launch, open the world's project, and return without waiting for its Agent to be ready. */
export async function openWithoutWaiting(world: AgentWorld, prefs: Partial<Prefs>, env = world.env): Promise<LaunchedApp> {
  const launched = await launchApp({ prefs, env });
  await answerFolderDialog(launched.app, world.project);
  await launched.page.getByRole("button", { name: /^打开文件夹/ }).click();
  await expect(launched.page.getByRole("textbox", { name: "消息" })).toBeVisible({ timeout: 20_000 });
  return launched;
}
