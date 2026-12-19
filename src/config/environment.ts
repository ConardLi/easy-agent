import type { SettingSource } from "./sources.js";
import { defineRuntimeState } from "../state/runtimeScope.js";
import { environmentReferences } from "./values.js";

export const CONNECTION_ENVIRONMENT_NAMES = [
  "EASY_AGENT_PROFILE",
  "EASY_AGENT_PROTOCOL",
  "EASY_AGENT_MODEL",
  "EASY_AGENT_BASE_URL",
  "EASY_AGENT_API_KEY",
] as const;

export function environmentDeclaresConnection(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return CONNECTION_ENVIRONMENT_NAMES.some((name) => name !== "EASY_AGENT_API_KEY" && env[name]?.trim());
}

export type EnvironmentConfigSource = SettingSource | "dotenv";

export interface EnvironmentLoadReport {
  projectTrusted: boolean;
  effectiveSources: Record<string, EnvironmentConfigSource>;
  ignoredBySource: Partial<Record<EnvironmentConfigSource, number>>;
  protectedCredentialOverrides: Partial<Record<EnvironmentConfigSource, number>>;
}

const state = defineRuntimeState("configurationEnvironment", () => ({
  inherited: null as Readonly<NodeJS.ProcessEnv> | null,
  report: null as EnvironmentLoadReport | null,
  snapshot: null as Readonly<NodeJS.ProcessEnv> | null,
  /** The environment `loadEnv` built for this runtime; null until it runs. */
  runtime: null as NodeJS.ProcessEnv | null,
  credentialReferences: new Set<string>(),
  /** Keys from the credential store for references the environment leaves unset. Never in a child's environment. */
  storedCredentials: new Map<string, string>(),
  /** Why the credential store could not be read, if it could not. */
  credentialStoreIssue: null as string | null,
}));

/** Names in `env` that refer to `key`: on Windows variable names ignore case. */
function sameNames(env: Readonly<NodeJS.ProcessEnv>, key: string): string[] {
  if (process.platform !== "win32") return Object.hasOwn(env, key) ? [key] : [];
  const upper = key.toUpperCase();
  return Object.keys(env).filter((name) => name.toUpperCase() === upper);
}

/** Read one variable, ignoring the letter case of its name on Windows. */
export function environmentValue(env: Readonly<NodeJS.ProcessEnv>, key: string): string | undefined {
  const name = sameNames(env, key)[0];
  return name === undefined ? undefined : env[name];
}

/** Set or remove one variable in `env` the way the process environment would. */
function assign(env: NodeJS.ProcessEnv, key: string, value: string | undefined): void {
  const names = sameNames(env, key);
  for (const name of names) delete env[name];
  // Windows keeps the spelling the variable already had ("Path").
  if (value !== undefined) env[names[0] ?? key] = value;
}

/**
 * Set one variable in this runtime's environment. The process environment is
 * never changed: child processes and model configuration read the runtime's.
 */
export function writeRuntimeEnvironment(key: string, value: string | undefined): void {
  const cell = state();
  cell.runtime ??= { ...captureInheritedEnvironment() };
  assign(cell.runtime, key, value);
}

/** Begin this runtime's environment again from the parent process's. */
export function startRuntimeEnvironment(): void {
  state().runtime = { ...captureInheritedEnvironment() };
}

/** The runtime's environment as built so far (the parent's when none was started). */
export function runtimeEnvironment(): Readonly<NodeJS.ProcessEnv> {
  return state().runtime ?? captureInheritedEnvironment();
}

/**
 * On Windows, read names regardless of letter case, as `process.env` does
 * there: `env.PATH` finds the inherited `Path`. Keys keep their spelling, so
 * a copy passed to a child process has one entry per variable.
 */
function readIgnoringCaseOnWindows(env: Readonly<NodeJS.ProcessEnv>): Readonly<NodeJS.ProcessEnv> {
  if (process.platform !== "win32") return env;
  return new Proxy(env, {
    get: (target, key, receiver) =>
      typeof key === "string" && !Object.hasOwn(target, key)
        ? environmentValue(target, key)
        : Reflect.get(target, key, receiver),
  });
}

/**
 * An environment for a library that puts inherited variables under upper-case
 * names before the ones it is given; the MCP SDK adds `PATH`, `SYSTEMROOT`,
 * and others from `process.env`. A Windows child keeps one of the names that
 * differ only in case (the first in sorted order), so on Windows every name is
 * written in upper case and the runtime's value replaces the library's.
 * Windows ignores the case of variable names, so nothing else changes.
 */
export function upperCaseNamesOnWindows(
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform !== "win32") return { ...env };
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) result[name.toUpperCase()] = value;
  return result;
}

/** Model configuration reads this immutable runtime snapshot, never ambient mutations. */
export function installConfigurationEnvironment(env: Readonly<NodeJS.ProcessEnv>): Readonly<NodeJS.ProcessEnv> {
  state().snapshot = readIgnoringCaseOnWindows(Object.freeze({ ...env }));
  return state().snapshot!;
}

export function configurationEnvironment(): Readonly<NodeJS.ProcessEnv> {
  return state().snapshot ?? installConfigurationEnvironment(process.env);
}

/**
 * The environment a child process of this runtime starts with: the parent
 * process's environment with the runtime's `env` settings and trusted `.env`
 * applied. Outside a runtime that loaded its environment, the current process
 * environment. Returns a copy the caller may extend.
 */
export function childProcessEnvironment(): NodeJS.ProcessEnv {
  const runtime = state().runtime;
  return { ...(runtime ? configurationEnvironment() : process.env) };
}

/** The shell a runtime's commands run in: `SHELL` from its environment. */
export function runtimeShell(fallback: string): string {
  return environmentValue(childProcessEnvironment(), "SHELL") || fallback;
}

export function registerCredentialReferences(models: unknown): void {
  if (!models || typeof models !== "object") return;
  for (const profile of Object.values(models)) {
    if (!profile || typeof profile !== "object") continue;
    for (const name of environmentReferences((profile as Record<string, unknown>).apiKey)) {
      state().credentialReferences.add(name);
    }
  }
}

/** `${NAME}` references in trusted profiles' API Key sources. */
export function credentialReferenceNames(): string[] {
  return [...state().credentialReferences];
}

/** Record what the credential store holds for this runtime's unset references. */
export function setStoredCredentials(values: Readonly<Record<string, string>>, issue?: string): void {
  state().storedCredentials = new Map(Object.entries(values));
  state().credentialStoreIssue = issue ?? null;
}

/** A key the credential store holds for an unset `${name}` API Key reference. */
export function storedCredential(name: string): string | undefined {
  return state().storedCredentials.get(name);
}

export function credentialStoreIssue(): string | undefined {
  return state().credentialStoreIssue ?? undefined;
}

/** Capture the environment supplied by the parent process before settings are applied. */
export function captureInheritedEnvironment(): Readonly<NodeJS.ProcessEnv> {
  const cell = state();
  cell.inherited ??= Object.freeze({ ...process.env });
  return cell.inherited;
}

/** Credential-shaped variables require an explicit parent-process override. */
export function isCredentialEnvironmentKey(key: string): boolean {
  return /(?:^|_)(?:API_?KEY|AUTH(?:ORIZATION)?|ACCESS_?TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY|CLIENT_?SECRET)(?:_|$)/i.test(
    key,
  );
}

/** Project configuration cannot replace a credential already supplied by the parent process. */
export function isInheritedCredentialProtected(key: string): boolean {
  const inherited = captureInheritedEnvironment();
  const value = inherited[key];
  return (
    (isCredentialEnvironmentKey(key) || state().credentialReferences.has(key)) && value !== undefined && value !== ""
  );
}

export function setEnvironmentLoadReport(report: EnvironmentLoadReport): void {
  state().report = {
    projectTrusted: report.projectTrusted,
    effectiveSources: { ...report.effectiveSources },
    ignoredBySource: { ...report.ignoredBySource },
    protectedCredentialOverrides: { ...report.protectedCredentialOverrides },
  };
}

export function getEnvironmentLoadReport(): EnvironmentLoadReport | null {
  const lastLoadReport = state().report;
  if (!lastLoadReport) return null;
  return {
    projectTrusted: lastLoadReport.projectTrusted,
    effectiveSources: { ...lastLoadReport.effectiveSources },
    ignoredBySource: { ...lastLoadReport.ignoredBySource },
    protectedCredentialOverrides: { ...lastLoadReport.protectedCredentialOverrides },
  };
}

export function resetEnvironmentStateForTests(): void {
  state().inherited = null;
  state().report = null;
  state().snapshot = null;
  state().runtime = null;
  state().credentialReferences.clear();
  state().storedCredentials.clear();
  state().credentialStoreIssue = null;
}
