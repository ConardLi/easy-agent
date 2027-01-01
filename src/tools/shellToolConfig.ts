/** Limits of the shell tools (Bash, PowerShell): built-in values, or the Agent's `tools.config.<name>`. */

import { activeHarness } from "../harness/active.js";
import { toolConfigOf } from "../harness/selection.js";

export const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
export const DEFAULT_SHELL_MAX_OUTPUT_BYTES = 30_000;
export const DEFAULT_SHELL_MAX_TIMEOUT_MS = 600_000;

export interface ShellToolLimits {
  /** Timeout of a command whose call sets none. */
  timeoutMs: number;
  /** The longest timeout a call may set. */
  maxTimeoutMs: number;
  /** Keep up to this many ms of a timed submission for cleanup and the reply. */
  finishReserveMs: number;
  /** Command output kept for the model. */
  maxOutputBytes: number;
  /** Bash: the next command starts in the directory the last one ended in. */
  persistCwd: boolean;
  /** Bash: commands may run in the background. */
  background: boolean;
}

export function shellToolLimits(name: string): ShellToolLimits {
  const config = toolConfigOf(activeHarness(), name);
  const maxTimeoutMs = config.maxTimeoutMs ?? DEFAULT_SHELL_MAX_TIMEOUT_MS;
  return {
    timeoutMs: Math.min(config.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS, maxTimeoutMs),
    maxTimeoutMs,
    finishReserveMs: config.finishReserveMs ?? 15_000,
    maxOutputBytes: config.maxOutputBytes ?? DEFAULT_SHELL_MAX_OUTPUT_BYTES,
    persistCwd: config.persistCwd ?? true,
    background: config.background ?? true,
  };
}

/** The `timeout` and `idleTimeout` input properties, stating the default the model gets. */
export function shellTimeoutProperties(name: "Bash" | "PowerShell") {
  return {
    timeout: {
      type: "number",
      description: `Timeout in milliseconds (default ${shellToolLimits(name).timeoutMs}, at most ${shellToolLimits(name).maxTimeoutMs})`,
    },
    idleTimeout: {
      type: "number",
      description: "Stop after this many milliseconds without output (default: command timeout)",
    },
  } as const;
}
