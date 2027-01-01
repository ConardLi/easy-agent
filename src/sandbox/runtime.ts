import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { getSandboxCapability } from "./availability.js";
import type { SandboxBackend, SandboxProfile } from "./types.js";
import { annotateStderrWithSandboxFailures } from "./violations.js";
import { childProcessEnvironment, runtimeShell } from "../config/environment.js";

export class SandboxInitializationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SandboxInitializationError";
  }
}

export interface SandboxedCommand {
  argv: string[];
  env: NodeJS.ProcessEnv;
  commandId: string;
  backend: SandboxBackend;
  cleanup(): void;
}

let initialized = false;
let initialization: Promise<void> | null = null;
let activeConfigSignature = "";
let leaseTail = Promise.resolve();

// Called only after explicit deny/allow rules. The runtime's resolved-address
// guard still rejects loopback, link-local, metadata, and other protected IPs.
const allowUnlistedPublicDestination = async (): Promise<boolean> => true;

/**
 * Wait for the sandbox library, which one command at a time may use, and
 * return the function that hands it to the next waiter. A waiter whose
 * `signal` aborts stops waiting at once; its place still passes the library
 * on in order once the holder before it is done. Exported for tests.
 */
export async function acquireRuntimeLease(signal?: AbortSignal): Promise<() => void> {
  const previous = leaseTail;
  let releaseNext!: () => void;
  leaseTail = new Promise<void>((resolve) => {
    releaseNext = resolve;
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseNext();
  };

  const giveUp = () => {
    void previous.then(release);
    return new SandboxInitializationError("sandbox command preparation was aborted");
  };
  if (!signal) {
    await previous;
    return release;
  }
  if (signal.aborted) throw giveUp();
  let onAbort!: () => void;
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const outcome = await Promise.race([previous.then(() => "acquired" as const), aborted]);
  signal.removeEventListener("abort", onAbort);
  if (outcome === "aborted") throw giveUp();
  return release;
}

export function toSandboxRuntimeConfig(profile: SandboxProfile): SandboxRuntimeConfig {
  return {
    filesystem: {
      allowWrite: profile.filesystem.allowWrite,
      denyWrite: profile.filesystem.denyWrite,
      allowRead: profile.filesystem.allowRead,
      denyRead: profile.filesystem.denyRead,
    },
    network: {
      allowedDomains: profile.network.allowedDomains,
      deniedDomains: profile.network.deniedDomains,
      allowUnixSockets: profile.network.allowUnixSockets,
      allowAllUnixSockets: profile.network.allowAllUnixSockets,
      allowLocalBinding: profile.network.allowLocalBinding,
      strictAllowlist: profile.network.allowedDomains.length > 0,
    },
  };
}

async function initialize(config: SandboxRuntimeConfig, signature: string): Promise<void> {
  try {
    await SandboxManager.initialize(config, allowUnlistedPublicDestination, process.platform === "darwin");
    initialized = true;
    activeConfigSignature = signature;
  } catch (error) {
    initialized = false;
    activeConfigSignature = "";
    await SandboxManager.reset().catch(() => {});
    throw new SandboxInitializationError(
      `sandbox initialization failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    initialization = null;
  }
}

async function ensureInitialized(profile: SandboxProfile): Promise<void> {
  const config = toSandboxRuntimeConfig(profile);
  const signature = JSON.stringify(config);
  if (initialization) await initialization;
  if (!initialized) {
    initialization = initialize(config, signature);
    await initialization;
    return;
  }
  if (signature !== activeConfigSignature) {
    try {
      SandboxManager.updateConfig(config);
      activeConfigSignature = signature;
    } catch (error) {
      throw new SandboxInitializationError(
        `sandbox configuration update failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

/**
 * The sandbox library hands back the process environment plus what it adds.
 * A command starts from its runtime's environment instead, keeping the
 * library's additions.
 */
function runtimeSpawnEnvironment(descriptorEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = childProcessEnvironment();
  for (const [key, value] of Object.entries(descriptorEnv)) {
    if (process.env[key] !== value && value !== undefined) env[key] = value;
  }
  return env;
}

// The POSIX wrapper assigns TMPDIR after spawn. Keep a usable override, but
// fall back inside the sandbox if the wrapper points tools at a missing or
// unwritable directory. buildSandboxProfile already includes the host temp
// directory. Don't create a shared directory or change the process environment.
function withTempDirectoryFallback(command: string): string {
  const hostTemp = os.tmpdir().replaceAll("'", `'\\''`);
  return `if [ ! -d "\${TMPDIR:-}" ] || [ ! -w "$TMPDIR" ] || [ ! -x "$TMPDIR" ]; then export TMPDIR='${hostTemp}'; fi\n${command}`;
}

/**
 * Prepare one command. The library is process-wide, so runtimes take turns:
 * the lease is held from preparation until the command's cleanup, and each
 * command applies its own runtime's profile before it is wrapped.
 */
export async function wrapWithSandbox(params: {
  command: string;
  cwd: string;
  profile: SandboxProfile;
  shell?: string;
  abortSignal?: AbortSignal;
  commandId?: string;
}): Promise<SandboxedCommand> {
  const releaseLease = await acquireRuntimeLease(params.abortSignal);
  try {
    if (params.abortSignal?.aborted) {
      throw new SandboxInitializationError("sandbox command preparation was aborted");
    }
    const capability = getSandboxCapability();
    if (!capability.available || !capability.backend) {
      throw new SandboxInitializationError(
        `sandbox unavailable: ${capability.errors.join("; ") || capability.platform}`,
      );
    }
    await ensureInitialized(params.profile);
    const commandId = params.commandId ?? randomUUID();
    const shell = params.shell ?? runtimeShell("/bin/bash");
    const descriptor = await SandboxManager.wrapWithSandboxArgv(
      withTempDirectoryFallback(params.command),
      shell,
      undefined,
      params.abortSignal,
      params.cwd,
      { commandId, commandText: params.command },
    );
    const env = runtimeSpawnEnvironment(descriptor.env);
    // zsh uses /tmp/zsh for here-documents regardless of TMPDIR. Seatbelt can
    // deny that write after a redirect already truncated the destination.
    // Use the host temp directory already allowed by buildSandboxProfile.
    if (capability.backend === "seatbelt" && path.basename(shell) === "zsh") {
      env.TMPPREFIX ??= path.join(os.tmpdir(), "zsh");
    }
    let cleaned = false;
    return {
      argv: descriptor.argv,
      env,
      commandId,
      backend: capability.backend,
      cleanup() {
        if (cleaned) return;
        cleaned = true;
        try {
          SandboxManager.cleanupAfterCommand();
        } catch {
          // Runtime reset and process-exit cleanup remain as safety nets.
        } finally {
          releaseLease();
        }
      },
    };
  } catch (error) {
    try {
      SandboxManager.cleanupAfterCommand();
    } catch {}
    releaseLease();
    if (error instanceof SandboxInitializationError) throw error;
    throw new SandboxInitializationError(
      `sandbox command preparation failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export function annotateSandboxFailure(commandId: string, stderr: string, exitCode: number | null): string {
  const runtimeAnnotated = SandboxManager.annotateStderrWithSandboxFailures(commandId, stderr);
  return annotateStderrWithSandboxFailures(runtimeAnnotated, exitCode);
}

export function cleanupSandboxCommand(command: SandboxedCommand): void {
  command.cleanup();
}

export async function resetSandboxRuntime(): Promise<void> {
  const releaseLease = await acquireRuntimeLease();
  try {
    initialized = false;
    initialization = null;
    activeConfigSignature = "";
    await SandboxManager.reset();
  } finally {
    releaseLease();
  }
}
