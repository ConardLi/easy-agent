import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { AgentCli } from "../services/secrets";
import type { LaunchCommand } from "./host";

/**
 * The `eagent` entry script the desktop app runs with Electron's Node. A
 * packaged app runs the copy in its resources (`<resources>/eagent`, staged
 * from the repository at build time, so its version is the one the app was
 * built with). In development it is the repository's own build (`npm run
 * build` at the repository root), linked as the `eagent` dependency.
 */
export function bundledAgentScript(resourcesDir?: string): string {
  const manifest = resourcesDir ? join(resourcesDir, "eagent", "package.json") : createRequire(import.meta.url).resolve("eagent/package.json");
  const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: string | Record<string, string> };
  const entry = typeof bin === "string" ? bin : bin.eagent;
  if (!entry) throw new Error("eagent/package.json has no eagent bin entry");
  return join(dirname(manifest), entry);
}

/** The folder holding the ripgrep (`rg`) the packaged app ships; development runs use the system's. */
export const bundledRipgrepDir = (resourcesDir?: string): string | null => (resourcesDir ? join(resourcesDir, "ripgrep") : null);

export interface RuntimePrefs {
  agentRuntime: "bundled" | "system";
  agentPath: string;
  extraSettingsFile: string;
  debugLogging: boolean;
}

/** The bundled `eagent` run with Electron's Node, for one-off commands such as `eagent credentials`. */
export function bundledAgentCli(resourcesDir?: string): AgentCli {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return { command: process.execPath, args: [bundledAgentScript(resourcesDir)], env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
}

/**
 * The command line for one `eagent --rpc` process: the bundled build run with
 * Electron's Node, or an `eagent` the user installed. The Agent finds saved
 * keys in the credential store itself; `secrets` are keys an older version of
 * the app kept that are not there yet, passed as environment variables, which
 * `${VAR}` references in settings files resolve.
 * `resourcesDir` is the packaged app's resources folder; there the bundled
 * Agent is the app's own copy, and the bundled ripgrep comes first on `PATH`
 * so the Grep tool finds it whichever Agent runs.
 */
export function launchCommand(prefs: RuntimePrefs, secrets: Record<string, string>, resourcesDir?: string): LaunchCommand {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  delete env.ELECTRON_RUN_AS_NODE;
  const ripgrep = bundledRipgrepDir(resourcesDir);
  if (ripgrep) {
    // Windows spells it `Path`; keep whichever name the environment uses.
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = env[pathKey] ? `${ripgrep}${delimiter}${env[pathKey]}` : ripgrep;
  }
  Object.assign(env, secrets);
  if (prefs.debugLogging) env.EASY_AGENT_DEBUG = "1";
  const args = ["--rpc", ...(prefs.extraSettingsFile.trim() ? ["--settings", expandHome(prefs.extraSettingsFile.trim())] : [])];
  if (prefs.agentRuntime === "system") return { command: expandHome(prefs.agentPath.trim() || "eagent"), args, env };
  return { command: process.execPath, args: [bundledAgentScript(resourcesDir), ...args], env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
}

const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);
