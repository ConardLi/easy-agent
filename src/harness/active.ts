/**
 * The harness the running agent uses.
 *
 * A runtime resolves its Agent when it starts and installs the snapshot here,
 * together with a way to resolve the same Agent again. Code that needs an
 * Agent setting reads it through `harnessSetting` rather than reading
 * settings files or environment variables. One runtime is active per
 * process; the snapshot and resolver belong to that runtime.
 *
 * Environment variables and flags are taken when the runtime starts. Settings
 * files can change while it runs: the runtime calls `refreshHarness` before
 * each model request and when it picks a session's model, so an edited
 * settings file applies from the next request. Every read within one request
 * sees the same snapshot.
 *
 * Without a runtime (one-off scripts, tests that drive the engine directly),
 * `harnessSetting` reads the built-in default over the process environment
 * and flags, as of each read.
 *
 * Code that has a workspace directory and reads a key settings files can set
 * uses `harnessFor(cwd)` instead: it returns the runtime's snapshot when the
 * runtime works in that directory, and otherwise resolves that directory's
 * settings files, so no caller ends up with a harness that leaves them out.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { defineRuntimeState, runtimeScopeClosed, withRuntimeScope } from "../state/runtimeScope.js";
import { harnessValue, type ResolvedHarness, resolveHarness, resolveProcessHarness } from "./resolve.js";

/** How a runtime resolves its Agent, for its own workspace or another directory. */
export interface HarnessResolver {
  /** The runtime's workspace. */
  cwd: string;
  /** Resolve the runtime's Agent for `cwd` from current settings files and the runtime's environment snapshot. */
  resolve: (cwd: string) => Promise<ResolvedHarness>;
  /** Resolve another Agent by name for `cwd` with the same environment snapshot (sub-agents that name an Agent). */
  resolveNamed?: (cwd: string, name: string) => Promise<ResolvedHarness>;
}

const state = defineRuntimeState("harness", () => ({
  installed: null as ResolvedHarness | null,
  resolver: null as HarnessResolver | null,
  installation: 0,
  refreshesStarted: 0,
  refreshApplied: 0,
}));

/**
 * Install the runtime's harness and how to resolve its Agent. `resolved` may
 * be null when the first resolution failed; reads then use the process
 * default until a refresh succeeds.
 */
export function installHarness(resolved: ResolvedHarness | null, how?: HarnessResolver): void {
  state().installed = resolved;
  state().resolver = how
    ? {
        cwd: path.resolve(how.cwd),
        resolve: how.resolve,
        ...(how.resolveNamed ? { resolveNamed: how.resolveNamed } : {}),
      }
    : null;
  state().installation += 1;
}

/** Remove the runtime's harness when the runtime is disposed or fails to start. */
export function uninstallHarness(): void {
  installHarness(null);
}

/** A harness that replaces the installed one for the work started inside `withHarness`. */
const overrides = new AsyncLocalStorage<ResolvedHarness>();

/**
 * Run `fn` with `harness` in place of the installed one: every read inside
 * it, and inside the work it starts, sees `harness`, and refreshing returns
 * it unchanged. Work outside, such as the runtime's open sessions, keeps the
 * installed harness. Used to render a request with another Agent.
 */
export function withHarness<T>(harness: ResolvedHarness, fn: () => T): T {
  return overrides.run(harness, fn);
}

/** Whether the current work runs with a harness given to `withHarness`. */
export function harnessOverridden(): boolean {
  return overrides.getStore() !== undefined;
}

/** The installed harness, or the process default when no runtime installed one. */
export function activeHarness(): ResolvedHarness {
  return overrides.getStore() ?? state().installed ?? resolveProcessHarness();
}

/**
 * Resolve the installed Agent again from the current settings files and
 * install the result. Keeps the current snapshot when resolution fails, and
 * returns the active harness either way. Inside `withHarness`, returns the
 * harness given to it and resolves nothing.
 */
export const refreshHarness = withRuntimeScope(async (): Promise<ResolvedHarness> => {
  const override = overrides.getStore();
  if (override) return override;
  const owner = state();
  const how = owner.resolver;
  if (!how) return activeHarness();
  const startedAt = owner.installation;
  const ticket = ++owner.refreshesStarted;
  try {
    const next = await how.resolve(how.cwd);
    if (!runtimeScopeClosed() && owner.installation === startedAt && ticket > owner.refreshApplied) {
      owner.installed = next;
      owner.refreshApplied = ticket;
    }
  } catch {
    // The previous snapshot stays in place; the next refresh tries again.
  }
  return activeHarness();
});

export interface HarnessForOptions {
  /**
   * Read the settings files as they are now, without installing the result.
   * For reads outside a model request (opening a session, starting a turn,
   * showing configuration); the installed snapshot only changes between
   * requests.
   */
  current?: boolean;
}

/**
 * The harness for code working in `cwd`.
 *
 * When the runtime works in `cwd`, this is its installed snapshot (or, with
 * `current`, the same Agent resolved from the settings files as they are
 * now). For another directory, such as a sub-agent's worktree, the runtime's
 * Agent is resolved for that directory. Without a runtime, the `default`
 * Agent is resolved from that directory's settings files and the process
 * environment. When the runtime's own Agent cannot be resolved again, its
 * installed snapshot is returned; otherwise a failure throws, so a caller
 * never falls back to defaults it did not ask for. Inside `withHarness`, the
 * harness given to it, for any directory.
 */
export const harnessFor = withRuntimeScope(
  async (cwd: string, options: HarnessForOptions = {}): Promise<ResolvedHarness> => {
    const override = overrides.getStore();
    if (override) return override;
    const { resolver: how, installed } = state();
    const dir = path.resolve(cwd);
    if (!how) return resolveHarness({ cwd: dir });
    if (dir !== how.cwd) return how.resolve(dir);
    if (installed && !options.current) return installed;
    try {
      return await how.resolve(dir);
    } catch (error) {
      // The last snapshot the runtime installed, never a default.
      if (installed) return installed;
      throw error;
    }
  },
);

/**
 * The Agent `name` (built in, or from `harnesses`) resolved for `cwd` from
 * the settings files as they are now, with the runtime's environment
 * snapshot; without a runtime, with the process environment. Used when a
 * sub-agent call names an Agent. Never returns another Agent: the caller
 * checks the result's issues.
 */
export const harnessNamed = withRuntimeScope(async (cwd: string, name: string): Promise<ResolvedHarness> => {
  const how = state().resolver;
  const dir = path.resolve(cwd);
  return how?.resolveNamed ? how.resolveNamed(dir, name) : resolveHarness({ cwd: dir, name });
});

/** The value of one Harness key in `harnessFor(cwd, options)`. */
export async function harnessSettingFor<T>(cwd: string, keyPath: string, options?: HarnessForOptions): Promise<T> {
  return harnessValue<T>(await harnessFor(cwd, options), keyPath);
}

/** The value of one Harness key in the active harness. Throws on an unknown key. */
export function harnessSetting<T>(keyPath: string): T {
  const entry = activeHarness().values[keyPath];
  if (!entry) throw new Error(`unknown harness key ${keyPath}`);
  return entry.value as T;
}
