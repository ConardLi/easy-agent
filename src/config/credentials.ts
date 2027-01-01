/**
 * The credential store: API Keys kept outside settings files, under the name a
 * profile's `${NAME}` reference uses. A reference whose environment variable
 * is unset is looked up here, so a key saved once (by `eagent credentials
 * set`, `eagent --login`, or the desktop app) works in every entry point.
 *
 * The system store is the macOS Keychain, the Windows Credential Manager, or
 * the Secret Service on Linux (`secret-tool`). Where none is available, and
 * with `EASY_AGENT_CREDENTIAL_STORE=file`, keys go in
 * `~/.easy-agent/credentials.json`, readable only by the user.
 *
 * Values are passed to helper programs on standard input, never as command
 * arguments, and never appear in errors.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { getEasyAgentPath } from "../utils/paths.js";

export type CredentialStoreKind = "keychain" | "credential-manager" | "secret-service" | "file";

export interface CredentialStore {
  readonly kind: CredentialStoreKind;
  /** Where the keys are, for messages: "macOS Keychain", a file path. */
  readonly location: string;
  /** The stored values of these names; names not stored are left out. */
  get(names: readonly string[]): Promise<Record<string, string>>;
  set(name: string, value: string): Promise<void>;
  /** False when nothing was stored under the name. */
  delete(name: string): Promise<boolean>;
  /** Stored names, sorted. */
  list(): Promise<string[]>;
}

/** A store operation failed; the message names the store, never a value. */
export class CredentialStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialStoreError";
  }
}

/** Service and target prefix the system stores file keys under. */
export const CREDENTIAL_SERVICE = "easy-agent";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMMAND_TIMEOUT_MS = 15_000;

/** Names are environment variable names, the same that `${NAME}` references use. */
export function validCredentialName(name: string): boolean {
  return NAME.test(name);
}

function checkName(name: string): void {
  if (!validCredentialName(name)) {
    throw new CredentialStoreError(
      `"${name}" is not a credential name; use letters, digits and underscores, not starting with a digit.`,
    );
  }
}

/** An API Key is one line of printable characters without spaces. */
export function checkCredentialValue(value: string): void {
  if (!value || !/^[\x21-\x7e]+$/.test(value)) {
    throw new CredentialStoreError("a credential is one line of printable characters without spaces.");
  }
}

/** A short preview that identifies a key without revealing it. */
export function maskCredential(value: string): string {
  return value.length <= 8 ? "••••" : `${value.slice(0, 3)}••••••••${value.slice(-4)}`;
}

// ─── Running helper programs ─────────────────────────────────────────

export interface CommandResult {
  code: number | null;
  timedOut?: boolean;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { input?: string; env: Readonly<NodeJS.ProcessEnv>; timeoutMs?: number },
) => Promise<CommandResult>;

/** Run a helper with `input` on stdin. A program that cannot start resolves with code null. */
export const runCommand: CommandRunner = (command, args, { input, env, timeoutMs = COMMAND_TIMEOUT_MS }) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(command, args, { env: { ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, timedOut: true, stdout, stderr });
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", (error) => finish({ code: null, stdout, stderr: error.message }));
    child.once("close", (code) => finish({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });

function failed(store: string, action: string, result: CommandResult): CredentialStoreError {
  // Helper output can contain a credential. Report only the termination reason.
  const reason = result.timedOut
    ? "the helper program timed out"
    : result.code === null
      ? "the helper program did not run"
      : `exit ${result.code}`;
  return new CredentialStoreError(`${store}: could not ${action} (${reason}).`);
}

// ─── macOS Keychain ──────────────────────────────────────────────────

/** Not found, from `security`. */
const KEYCHAIN_NOT_FOUND = 44;

export function keychainStore(run: CommandRunner, env: Readonly<NodeJS.ProcessEnv>): CredentialStore {
  const label = "macOS Keychain";
  const security = (args: string[], input?: string) =>
    run("/usr/bin/security", args, input === undefined ? { env } : { input, env });
  return {
    kind: "keychain",
    location: label,
    async get(names) {
      const out: Record<string, string> = {};
      for (const name of names) {
        checkName(name);
        const result = await security(["find-generic-password", "-s", CREDENTIAL_SERVICE, "-a", name, "-w"]);
        if (result.code === 0) {
          const value = result.stdout.replace(/\r?\n$/, "");
          if (value) out[name] = value;
        } else if (result.code !== KEYCHAIN_NOT_FOUND) throw failed(label, `read ${name}`, result);
      }
      return out;
    },
    async set(name, value) {
      checkName(name);
      checkCredentialValue(value);
      // Interactive mode reads the command from stdin; the value goes as hex,
      // so it needs no quoting and never appears in the process list.
      const hex = Buffer.from(value, "utf8").toString("hex");
      const command = `add-generic-password -U -s ${CREDENTIAL_SERVICE} -a ${name} -l "Easy Agent: ${name}" -X ${hex}\n`;
      const result = await security(["-i"], command);
      if (result.code !== 0 || /error|could not/i.test(result.stderr)) throw failed(label, `save ${name}`, result);
    },
    async delete(name) {
      checkName(name);
      const result = await security(["delete-generic-password", "-s", CREDENTIAL_SERVICE, "-a", name]);
      if (result.code === 0) return true;
      if (result.code === KEYCHAIN_NOT_FOUND) return false;
      throw failed(label, `delete ${name}`, result);
    },
    async list() {
      // Attributes only: listing never reads a secret, so it never prompts.
      const result = await security(["dump-keychain"]);
      if (result.code !== 0) throw failed(label, "list the stored keys", result);
      return parseKeychainDump(result.stdout);
    },
  };
}

/** Account names of the generic passwords filed under our service in `security dump-keychain` output. */
export function parseKeychainDump(dump: string): string[] {
  const names = new Set<string>();
  for (const item of dump.split(/^keychain: /m)) {
    if (!/^\s*class: "genp"/m.test(item)) continue;
    const service = /^\s*"svce"<blob>="([^"]*)"/m.exec(item)?.[1];
    const account = /^\s*"acct"<blob>="([^"]*)"/m.exec(item)?.[1];
    if (service === CREDENTIAL_SERVICE && account && validCredentialName(account)) names.add(account);
  }
  return [...names].sort();
}

// ─── Linux Secret Service ────────────────────────────────────────────

export function secretServiceStore(run: CommandRunner, env: Readonly<NodeJS.ProcessEnv>): CredentialStore {
  const label = "Secret Service (secret-tool)";
  const tool = (args: string[], input?: string) =>
    run("secret-tool", args, input === undefined ? { env } : { input, env });
  const get = async (names: readonly string[]) => {
    const out: Record<string, string> = {};
    for (const name of names) {
      checkName(name);
      const result = await tool(["lookup", "service", CREDENTIAL_SERVICE, "account", name]);
      // `lookup` exits 1 with no output when nothing matches.
      if (result.code === 0 && result.stdout) out[name] = result.stdout.replace(/\r?\n$/, "");
      else if (result.code !== 0 && result.code !== 1) throw failed(label, `read ${name}`, result);
    }
    return out;
  };
  return {
    kind: "secret-service",
    location: label,
    get,
    async set(name, value) {
      checkName(name);
      checkCredentialValue(value);
      const result = await tool(
        ["store", `--label=Easy Agent: ${name}`, "service", CREDENTIAL_SERVICE, "account", name],
        value,
      );
      if (result.code !== 0) throw failed(label, `save ${name}`, result);
    },
    async delete(name) {
      checkName(name);
      const present = Object.hasOwn(await get([name]), name);
      if (!present) return false;
      const result = await tool(["clear", "service", CREDENTIAL_SERVICE, "account", name]);
      if (result.code !== 0) throw failed(label, `delete ${name}`, result);
      return true;
    },
    async list() {
      const result = await tool(["search", "--all", "service", CREDENTIAL_SERVICE]);
      if (result.code !== 0 && result.code !== 1) throw failed(label, "list the stored keys", result);
      // Attribute lines go to stdout or stderr depending on the version; secrets are never kept.
      const names = new Set<string>();
      for (const match of `${result.stdout}\n${result.stderr}`.matchAll(/^attribute\.account = (.+)$/gm)) {
        const name = match[1]!.trim();
        if (validCredentialName(name)) names.add(name);
      }
      return [...names].sort();
    },
  };
}

// ─── Windows Credential Manager ──────────────────────────────────────

// Cold PowerShell startup includes compiling the Win32 bindings with Add-Type.
const CREDENTIAL_MANAGER_TIMEOUT_MS = 45_000;

/**
 * Generic credentials named `easy-agent:<NAME>`, through the Win32
 * credential API from PowerShell. The request (and any value) is JSON on
 * stdin; the reply is JSON on stdout.
 */
const CREDENTIAL_MANAGER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class EasyAgentCredentials {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredEnumerateW(string filter, int flags, out int count, out IntPtr credentials);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr buffer);
  public static string Read(string target) {
    IntPtr pointer;
    if (!CredReadW(target, 1, 0, out pointer)) return null;
    try {
      CREDENTIAL credential = (CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL));
      byte[] bytes = new byte[credential.CredentialBlobSize];
      if (bytes.Length > 0) Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
      return Encoding.UTF8.GetString(bytes);
    } finally { CredFree(pointer); }
  }
  public static void Write(string target, string user, string secret) {
    byte[] bytes = Encoding.UTF8.GetBytes(secret);
    CREDENTIAL credential = new CREDENTIAL();
    credential.Type = 1; credential.TargetName = target; credential.UserName = user; credential.Persist = 2;
    credential.CredentialBlobSize = bytes.Length;
    credential.CredentialBlob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, credential.CredentialBlob, bytes.Length);
      if (!CredWriteW(ref credential, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(credential.CredentialBlob); }
  }
  public static bool Delete(string target) { return CredDeleteW(target, 1, 0); }
  public static string[] List(string filter) {
    int count; IntPtr pointer;
    if (!CredEnumerateW(filter, 0, out count, out pointer)) return new string[0];
    try {
      string[] names = new string[count];
      for (int i = 0; i < count; i++) {
        IntPtr item = Marshal.ReadIntPtr(pointer, i * IntPtr.Size);
        names[i] = ((CREDENTIAL)Marshal.PtrToStructure(item, typeof(CREDENTIAL))).TargetName;
      }
      return names;
    } finally { CredFree(pointer); }
  }
}
'@
$prefix = 'easy-agent:'
switch ($request.op) {
  'get' {
    $values = @{}
    foreach ($name in $request.names) {
      $value = [EasyAgentCredentials]::Read($prefix + $name)
      if ($value) { $values[$name] = $value }
    }
    @{ values = $values } | ConvertTo-Json -Compress
  }
  'set' { [EasyAgentCredentials]::Write($prefix + $request.name, $request.name, $request.value); '{}' }
  'delete' { @{ deleted = [EasyAgentCredentials]::Delete($prefix + $request.name) } | ConvertTo-Json -Compress }
  'list' {
    $names = @([EasyAgentCredentials]::List($prefix + '*') | ForEach-Object { $_.Substring($prefix.Length) })
    ConvertTo-Json -InputObject @{ names = $names } -Compress
  }
}
`;

export function credentialManagerStore(run: CommandRunner, env: Readonly<NodeJS.ProcessEnv>): CredentialStore {
  const label = "Windows Credential Manager";
  const encoded = Buffer.from(CREDENTIAL_MANAGER_SCRIPT, "utf16le").toString("base64");
  const call = async (request: Record<string, unknown>, action: string): Promise<Record<string, unknown>> => {
    const result = await run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { input: JSON.stringify(request), env, timeoutMs: CREDENTIAL_MANAGER_TIMEOUT_MS },
    );
    if (result.code !== 0) throw failed(label, action, result);
    try {
      return JSON.parse(result.stdout.trim() || "{}") as Record<string, unknown>;
    } catch {
      throw new CredentialStoreError(`${label}: could not ${action} (unexpected reply).`);
    }
  };
  return {
    kind: "credential-manager",
    location: label,
    async get(names) {
      names.forEach(checkName);
      if (names.length === 0) return {};
      const reply = await call({ op: "get", names }, `read ${names.join(", ")}`);
      const values = (reply.values ?? {}) as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !!entry[1]),
      );
    },
    async set(name, value) {
      checkName(name);
      checkCredentialValue(value);
      await call({ op: "set", name, value }, `save ${name}`);
    },
    async delete(name) {
      checkName(name);
      return (await call({ op: "delete", name }, `delete ${name}`)).deleted === true;
    },
    async list() {
      const names = (await call({ op: "list" }, "list the stored keys")).names;
      return (Array.isArray(names) ? names : [names])
        .filter((name): name is string => typeof name === "string" && validCredentialName(name))
        .sort();
    },
  };
}

// ─── File ─────────────────────────────────────────────────────────────

export function fileStore(file: string): CredentialStore {
  const read = async (): Promise<Record<string, string>> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new CredentialStoreError(`${file}: could not read the credential file.`);
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => validCredentialName(entry[0]) && typeof entry[1] === "string",
        ),
      );
    } catch {
      throw new CredentialStoreError(`${file}: the credential file is not a JSON object of names and keys.`);
    }
  };
  const write = async (values: Record<string, string>): Promise<void> => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
    await writeFile(tmp, `${JSON.stringify(sorted, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, file);
  };
  return {
    kind: "file",
    location: file,
    async get(names) {
      names.forEach(checkName);
      const values = await read();
      return Object.fromEntries(names.filter((name) => values[name]).map((name) => [name, values[name]!]));
    },
    async set(name, value) {
      checkName(name);
      checkCredentialValue(value);
      await write({ ...(await read()), [name]: value });
    },
    async delete(name) {
      checkName(name);
      const values = await read();
      if (!Object.hasOwn(values, name)) return false;
      delete values[name];
      await write(values);
      return true;
    },
    async list() {
      return Object.keys(await read()).sort();
    },
  };
}

// ─── Choosing a store ────────────────────────────────────────────────

export const CREDENTIAL_STORE_ENV = "EASY_AGENT_CREDENTIAL_STORE";

export function credentialFilePath(): string {
  return getEasyAgentPath("credentials.json");
}

/**
 * The store for this machine: `EASY_AGENT_CREDENTIAL_STORE=file` selects the
 * file; otherwise (`system`, or unset) the platform's store, or the file
 * where the platform has none.
 */
export function credentialStore(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  options: { platform?: NodeJS.Platform; run?: CommandRunner; hasSecretTool?: boolean } = {},
): CredentialStore {
  const choice = env.EASY_AGENT_CREDENTIAL_STORE?.trim().toLowerCase() || "system";
  if (choice !== "system" && choice !== "file") {
    throw new CredentialStoreError(`${CREDENTIAL_STORE_ENV}: expected system or file.`);
  }
  if (choice === "file") return fileStore(credentialFilePath());
  const run = options.run ?? runCommand;
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") return keychainStore(run, env);
  if (platform === "win32") return credentialManagerStore(run, env);
  const secretTool = options.hasSecretTool ?? (!!env.DBUS_SESSION_BUS_ADDRESS && onPath("secret-tool", env));
  return secretTool ? secretServiceStore(run, env) : fileStore(credentialFilePath());
}

function onPath(program: string, env: Readonly<NodeJS.ProcessEnv>): boolean {
  return (env.PATH ?? "").split(path.delimiter).some((dir) => dir && existsSync(path.join(dir, program)));
}
