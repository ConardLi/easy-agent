import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { secretEnvName } from "../../shared/contract";
import { t } from "../../shared/i18n";

export interface SecretStore {
  /** Saved keys by the variable name a `${NAME}` reference uses, each with a masked preview. */
  list(): Promise<Record<string, string>>;
  /** Save a key under a variable name, or remove it with null. */
  set(name: string, value: string | null): Promise<void>;
  /** Keys an older version kept that are not in the credential store yet, as environment variables. */
  env(): Record<string, string>;
  /** Move the keys an older version kept in its own file into the credential store, then read the saved keys. */
  migrate(): Promise<void>;
}

/** How to run the bundled `eagent` (its `credentials` command is appended). */
export interface AgentCli {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const TIMEOUT_MS = 30_000;
/** A listing older than this is answered from memory while a fresh one is read, so keys saved from a terminal show up. */
const LIST_MAX_AGE_MS = 5_000;
const mask = (value: string) => (value.length <= 8 ? "••••" : `${value.slice(0, 3)}••••••••${value.slice(-4)}`);

/**
 * API keys live in the Agent's credential store (the macOS Keychain, the
 * Windows Credential Manager, or the Secret Service), which every entry point
 * reads: a key saved here also works for `eagent` in a terminal, and the
 * other way round. A settings file holds only the `${NAME}` reference.
 *
 * The app changes the store through the bundled `eagent credentials`
 * command, with keys on standard input. Older versions kept keys encrypted
 * with `safeStorage` in `legacyFile` (`decrypt` reads one, null when it
 * cannot); `migrate` moves them over, and until it has, `env` passes them to
 * Agent processes as before.
 */
export function createSecretStore(legacyFile: string, cli: () => AgentCli, decrypt: (value: string) => string | null): SecretStore {
  let legacy: Record<string, string> = {};
  try {
    legacy = JSON.parse(readFileSync(legacyFile, "utf8")) as Record<string, string>;
  } catch {
    legacy = {};
  }
  const legacyEntries = () =>
    Object.entries(legacy).flatMap(([name, value]) => {
      const plain = decrypt(value);
      return plain === null ? [] : [[secretEnvName(name), plain, name] as const];
    });
  let writing: Promise<void> = Promise.resolve();
  const persistLegacy = () => {
    const content = `${JSON.stringify(legacy, null, 2)}\n`;
    const empty = Object.keys(legacy).length === 0;
    writing = writing.then(async () => {
      if (empty) {
        await rm(legacyFile, { force: true });
        return;
      }
      await mkdir(dirname(legacyFile), { recursive: true });
      const tmp = `${legacyFile}.${process.pid}.tmp`;
      await writeFile(tmp, content, { mode: 0o600 });
      await rename(tmp, legacyFile);
    });
    return writing;
  };

  const run = (args: string[], input?: string) => credentialsCommand(cli(), args, input);

  // Each listing starts a process, and the settings page lists keys on every
  // reload, so the last listing is kept and changes made here update it.
  let listed: { previews: Record<string, string>; at: number } | null = null;
  let reading: Promise<Record<string, string>> | null = null;
  let changes = 0;
  const read = () => {
    reading ??= (async () => {
      try {
        for (;;) {
          const started = changes;
          const reply = (await run(["list"])) as { credentials?: { name: string; preview: string }[] };
          // A save that finished meanwhile is newer than this listing: read again.
          if (changes !== started) continue;
          const previews: Record<string, string> = {};
          for (const item of reply.credentials ?? []) previews[item.name] = item.preview;
          listed = { previews, at: Date.now() };
          return previews;
        }
      } finally {
        reading = null;
      }
    })();
    return reading;
  };
  const withLegacy = (previews: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const [name, plain] of legacyEntries()) out[name] = mask(plain);
    return { ...out, ...previews };
  };

  return {
    async list() {
      if (!listed) return withLegacy(await read());
      if (Date.now() - listed.at > LIST_MAX_AGE_MS) void read().catch(() => {});
      return withLegacy(listed.previews);
    },
    async set(name, value) {
      if (value === null) await run(["delete", name]);
      else await run(["set", name], value);
      changes++;
      if (listed) {
        const previews = { ...listed.previews };
        if (value === null) delete previews[name];
        else previews[name] = mask(value);
        listed = { previews, at: listed.at };
      }
      const before = Object.keys(legacy).length;
      for (const key of Object.keys(legacy)) if (secretEnvName(key) === name) delete legacy[key];
      if (Object.keys(legacy).length !== before) await persistLegacy();
    },
    env() {
      return Object.fromEntries(legacyEntries().map(([name, plain]) => [name, plain]));
    },
    async migrate() {
      const entries = legacyEntries();
      for (const [name, plain, key] of entries) {
        try {
          await run(["set", name], plain);
          delete legacy[key];
        } catch {
          // Kept in the old file and passed to Agent processes as before; the next start tries again.
        }
      }
      if (entries.length) await persistLegacy();
      // Read the keys once now, so the settings page does not wait for it.
      await read().catch(() => {});
    },
  };
}

/** Run `eagent credentials <args> --json`, the key (if any) on standard input; the reply's JSON. */
function credentialsCommand(cli: AgentCli, args: string[], input?: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli.command, [...cli.args, "credentials", ...args, "--json"], {
      env: cli.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(t("密钥存储不可用：{error}", { error: error.message })));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      let reply: Record<string, unknown> = {};
      try {
        reply = JSON.parse(stdout.trim().split("\n").pop() || "{}") as Record<string, unknown>;
      } catch {
        reply = {};
      }
      if (code === 0) return resolve(reply);
      const message = (reply.error as { message?: string } | undefined)?.message || stderr.trim().split("\n").pop() || `exit ${code}`;
      reject(new Error(t("密钥存储不可用：{error}", { error: message })));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}
