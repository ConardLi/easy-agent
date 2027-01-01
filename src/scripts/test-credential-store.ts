/**
 * The credential store: each backend's commands and parsing (with a fake
 * runner), the file backend for real, how a runtime finds a stored key for an
 * unset `${NAME}` reference, and `eagent credentials`.
 *
 * No test here touches the system store of the machine it runs on, except the
 * Windows Credential Manager on GitHub Actions and, when CREDENTIAL_STORE_SYSTEM_TEST=1,
 * the store of this platform; both use a unique name and remove it.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  CredentialStoreError,
  checkCredentialValue,
  credentialManagerStore,
  credentialStore,
  fileStore,
  keychainStore,
  maskCredential,
  parseKeychainDump,
  runCommand,
  secretServiceStore,
  type CommandResult,
  type CommandRunner,
} from "../config/credentials.js";
import { runCredentialsCommand } from "../entrypoint/credentialsCommand.js";

const SECRET = "sk-test-0123456789abcdef";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface Call {
  command: string;
  args: readonly string[];
  input?: string;
}

/** A runner that records each call and answers from `reply`. */
function fakeRunner(reply: (call: Call) => Partial<CommandResult>): { run: CommandRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: CommandRunner = async (command, args, { input }) => {
    const call = { command, args, ...(input !== undefined ? { input } : {}) };
    calls.push(call);
    return { code: 0, stdout: "", stderr: "", ...reply(call) };
  };
  return { run, calls };
}

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const keyOutOfArgs = (calls: Call[]) =>
  assert.ok(
    calls.every((call) => !call.args.some((arg) => arg.includes(SECRET))),
    "a key is never a command argument",
  );

test("names and keys are checked and keys are shown masked", () => {
  assert.equal(maskCredential(SECRET), "sk-••••••••cdef");
  assert.equal(maskCredential("short"), "••••");
  assert.throws(() => checkCredentialValue(""), CredentialStoreError);
  assert.throws(() => checkCredentialValue("two words"), CredentialStoreError);
  assert.throws(() => checkCredentialValue("line\nbreak"), CredentialStoreError);
  checkCredentialValue(SECRET);
});

test("the macOS Keychain store files keys under the easy-agent service and passes them on stdin", async () => {
  const dump = [
    'keychain: "/Users/u/Library/Keychains/login.keychain-db"',
    'class: "genp"',
    "attributes:",
    '    "acct"<blob>="OPENAI_API_KEY"',
    '    "svce"<blob>="easy-agent"',
    'keychain: "/Users/u/Library/Keychains/login.keychain-db"',
    'class: "genp"',
    "attributes:",
    '    "acct"<blob>="someone"',
    '    "svce"<blob>="other-app"',
    'keychain: "/Users/u/Library/Keychains/login.keychain-db"',
    'class: "inet"',
    "attributes:",
    '    "acct"<blob>="INET_ITEM"',
    '    "svce"<blob>="easy-agent"',
    'keychain: "/Users/u/Library/Keychains/login.keychain-db"',
    'class: "genp"',
    "attributes:",
    '    "acct"<blob>="ANTHROPIC_API_KEY"',
    '    "svce"<blob>="easy-agent"',
  ].join("\n");
  assert.deepEqual(parseKeychainDump(dump), ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);

  const { run, calls } = fakeRunner((call) => {
    if (call.args[0] === "find-generic-password") {
      return call.args.includes("SAVED") ? { stdout: `${SECRET}\n` } : { code: 44 };
    }
    if (call.args[0] === "delete-generic-password") return { code: call.args.includes("SAVED") ? 0 : 44 };
    if (call.args[0] === "dump-keychain") return { stdout: dump };
    return {};
  });
  const store = keychainStore(run, {});
  assert.equal(store.kind, "keychain");
  assert.deepEqual(await store.get(["SAVED", "MISSING"]), { SAVED: SECRET });
  assert.equal(calls[0]!.command, "/usr/bin/security");
  assert.deepEqual(calls[0]!.args, ["find-generic-password", "-s", "easy-agent", "-a", "SAVED", "-w"]);

  await store.set("SAVED", SECRET);
  const add = calls.at(-1)!;
  assert.deepEqual(add.args, ["-i"]);
  assert.match(add.input!, /^add-generic-password -U -s easy-agent -a SAVED -l "Easy Agent: SAVED" -X [0-9a-f]+\n$/);
  assert.ok(add.input!.includes(Buffer.from(SECRET).toString("hex")));
  assert.ok(!add.input!.includes(SECRET), "the key goes as hex");
  assert.equal(await store.delete("SAVED"), true);
  assert.equal(await store.delete("MISSING"), false);
  assert.deepEqual(await store.list(), ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
  keyOutOfArgs(calls);

  const broken = keychainStore(fakeRunner(() => ({ code: 51, stderr: SECRET })).run, {});
  await assert.rejects(broken.get(["SAVED"]), (error: Error) => {
    assert.ok(error instanceof CredentialStoreError);
    assert.match(error.message, /macOS Keychain: could not read SAVED \(exit 51\)/);
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
  await assert.rejects(keychainStore(fakeRunner(() => ({ stderr: "error: nope" })).run, {}).set("X", SECRET));
  await assert.rejects(store.get(["not a name"]), CredentialStoreError);
});

test("the Secret Service store uses secret-tool attributes and reads the key from stdout", async () => {
  const { run, calls } = fakeRunner((call) => {
    if (call.args[0] === "lookup") return call.args.includes("SAVED") ? { stdout: SECRET } : { code: 1 };
    if (call.args[0] === "search") {
      return {
        stdout: "[/1]\nlabel = Easy Agent: SAVED\nattribute.account = SAVED\nattribute.service = easy-agent\n",
        stderr: "attribute.account = OTHER\n",
      };
    }
    return {};
  });
  const store = secretServiceStore(run, {});
  assert.deepEqual(await store.get(["SAVED", "MISSING"]), { SAVED: SECRET });
  await store.set("SAVED", SECRET);
  const saved = calls.at(-1)!;
  assert.deepEqual(saved.args, ["store", "--label=Easy Agent: SAVED", "service", "easy-agent", "account", "SAVED"]);
  assert.equal(saved.input, SECRET);
  assert.equal(await store.delete("MISSING"), false);
  assert.equal(await store.delete("SAVED"), true);
  assert.deepEqual(calls.at(-1)!.args, ["clear", "service", "easy-agent", "account", "SAVED"]);
  assert.deepEqual(await store.list(), ["OTHER", "SAVED"]);
  keyOutOfArgs(calls);
});

test("the Windows Credential Manager store sends requests and keys as JSON on stdin", async () => {
  const { run, calls } = fakeRunner((call) => {
    const request = JSON.parse(call.input!) as { op: string };
    if (request.op === "get") return { stdout: JSON.stringify({ values: { SAVED: SECRET, EMPTY: "" } }) };
    if (request.op === "delete") return { stdout: '{"deleted":true}' };
    if (request.op === "list") return { stdout: '{"names":"SAVED"}' };
    return { stdout: "{}" };
  });
  const store = credentialManagerStore((command, args, options) => {
    assert.equal(options.timeoutMs, 45_000);
    return run(command, args, options);
  }, {});
  assert.deepEqual(await store.get(["SAVED", "EMPTY"]), { SAVED: SECRET });
  assert.deepEqual(await store.get([]), {});
  await store.set("SAVED", SECRET);
  assert.deepEqual(JSON.parse(calls.at(-1)!.input!), { op: "set", name: "SAVED", value: SECRET });
  assert.equal(await store.delete("SAVED"), true);
  assert.deepEqual(await store.list(), ["SAVED"], "one name comes back as a string");
  assert.equal(calls[0]!.command, "powershell.exe");
  assert.ok(calls[0]!.args.includes("-EncodedCommand"));
  keyOutOfArgs(calls);
  const failing = credentialManagerStore(fakeRunner(() => ({ code: 1, stderr: SECRET })).run, {});
  await assert.rejects(failing.set("SAVED", SECRET), (error: Error) => !error.message.includes(SECRET));
});

test("helper timeouts are distinct from startup failures and never expose credentials", async () => {
  const timeout = await runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    env: process.env,
    timeoutMs: 100,
  });
  assert.equal(timeout.code, null);
  assert.equal(timeout.timedOut, true);
  for (const [result, reason] of [
    [timeout, "timed out"],
    [{ code: null }, "did not run"],
  ] as const) {
    const { run, calls } = fakeRunner(() => ({ ...result, stdout: SECRET, stderr: SECRET }));
    await assert.rejects(credentialManagerStore(run, {}).set("SAVED", SECRET), {
      message: `Windows Credential Manager: could not save SAVED (the helper program ${reason}).`,
    });
    assert.equal(calls.length, 1, "a failed write is not replayed");
  }
});

test("the file store keeps keys in a file only the user can read", async () => {
  const dir = await tempDir("eagent-credentials-file-");
  try {
    const file = path.join(dir, "nested", "credentials.json");
    const store = fileStore(file);
    assert.deepEqual(await store.list(), []);
    await store.set("B_KEY", SECRET);
    await store.set("A_KEY", "another-key-value");
    assert.deepEqual(await store.list(), ["A_KEY", "B_KEY"]);
    assert.deepEqual(await store.get(["B_KEY", "MISSING"]), { B_KEY: SECRET });
    if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal(await store.delete("A_KEY"), true);
    assert.equal(await store.delete("A_KEY"), false);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { B_KEY: SECRET });
    await fs.writeFile(file, `{"B_KEY": "${SECRET}",`);
    await assert.rejects(store.get(["B_KEY"]), (error: Error) => {
      assert.match(error.message, /not a JSON object/);
      assert.ok(!error.message.includes(SECRET));
      return true;
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("each platform gets its system store, and EASY_AGENT_CREDENTIAL_STORE=file chooses the file", () => {
  const run: CommandRunner = async () => ({ code: 0, stdout: "", stderr: "" });
  assert.equal(credentialStore({}, { platform: "darwin", run }).kind, "keychain");
  assert.equal(credentialStore({}, { platform: "win32", run }).kind, "credential-manager");
  assert.equal(credentialStore({}, { platform: "linux", run, hasSecretTool: true }).kind, "secret-service");
  assert.equal(credentialStore({}, { platform: "linux", run, hasSecretTool: false }).kind, "file");
  assert.equal(credentialStore({ EASY_AGENT_CREDENTIAL_STORE: "File" }, { platform: "darwin", run }).kind, "file");
  assert.equal(
    credentialStore({ EASY_AGENT_CREDENTIAL_STORE: "system" }, { platform: "darwin", run }).kind,
    "keychain",
  );
  assert.throws(() => credentialStore({ EASY_AGENT_CREDENTIAL_STORE: "vault" }), /expected system or file/);
});

test("a runtime uses a stored key for an unset reference, keeps it out of commands, and lets the environment win", async () => {
  const root = await tempDir("eagent-credentials-runtime-");
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const saved = { ...process.env };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.EASY_AGENT_CREDENTIAL_STORE = "file";
  delete process.env.STORED_KEY;
  delete process.env.PROJECT_KEY;
  try {
    await fs.mkdir(path.join(home, ".easy-agent"), { recursive: true });
    await fs.mkdir(path.join(project, ".easy-agent"), { recursive: true });
    await fs.writeFile(
      path.join(home, ".easy-agent", "settings.json"),
      JSON.stringify({
        model: "main",
        models: { main: { protocol: "anthropic", model: "upstream", apiKey: "${STORED_KEY}" } },
      }),
    );
    await fs.writeFile(
      path.join(project, ".easy-agent", "settings.json"),
      JSON.stringify({
        models: { fromProject: { protocol: "anthropic", model: "upstream", apiKey: "${PROJECT_KEY}" } },
      }),
    );
    const store = fileStore(path.join(home, ".easy-agent", "credentials.json"));
    await store.set("STORED_KEY", SECRET);
    await store.set("PROJECT_KEY", "project-key-value");

    const { createRuntimeScope, runInRuntimeScope, disposeRuntimeScope } = await import("../state/runtimeScope.js");
    const environment = await import("../config/environment.js");
    const { loadEnv } = await import("../utils/loadEnv.js");
    const { resolveProfile, loadProfiles } = await import("../services/api/providers/profile.js");
    const { resetSettingsCache } = await import("../config/sources.js");

    const load = async () => {
      const scope = createRuntimeScope();
      try {
        return await runInRuntimeScope(scope, async () => {
          environment.resetEnvironmentStateForTests();
          resetSettingsCache();
          await loadEnv(project);
          return {
            apiKey: await resolveProfile("main", project).then(
              (profile) => profile.apiKey,
              (error: Error) => `error: ${error.message}`,
            ),
            child: environment.childProcessEnvironment(),
            projectKey: environment.storedCredential("PROJECT_KEY"),
            warnings: await loadProfiles(project).then(
              (profiles) => profiles.warnings,
              (error: Error) => [`error: ${error.message}`],
            ),
          };
        });
      } finally {
        await disposeRuntimeScope(scope);
      }
    };

    const fromStore = await load();
    assert.equal(fromStore.apiKey, SECRET);
    assert.equal(fromStore.child.STORED_KEY, undefined, "commands and tools do not inherit a stored key");
    assert.equal(fromStore.projectKey, undefined, "an untrusted project's reference is not looked up");

    process.env.STORED_KEY = "from-the-environment";
    assert.equal((await load()).apiKey, "from-the-environment");
    delete process.env.STORED_KEY;

    await store.delete("STORED_KEY");
    const missing = await load();
    assert.match(
      missing.apiKey!,
      /STORED_KEY is unset and the credential store has no key named STORED_KEY; .*eagent credentials set STORED_KEY/,
    );

    await fs.writeFile(path.join(home, ".easy-agent", "credentials.json"), "not json");
    const unreadable = await load();
    assert.ok(
      unreadable.warnings.some((warning) => /^credentials: .*not a JSON object/.test(warning)),
      unreadable.warnings.join("\n"),
    );
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("eagent credentials saves, lists masked, and removes keys", async () => {
  const dir = await tempDir("eagent-credentials-command-");
  try {
    const store = fileStore(path.join(dir, "credentials.json"));
    const run = async (argv: string[], secret = SECRET) => {
      let out = "";
      let err = "";
      const code = await runCredentialsCommand(argv, {
        store,
        readSecret: async () => secret,
        out: (text) => (out += text),
        err: (text) => (err += text),
      });
      return { code, out, err };
    };
    assert.deepEqual(await run(["set", "OPENAI_API_KEY", "--json"]), {
      code: 0,
      out: `${JSON.stringify({ name: "OPENAI_API_KEY", preview: maskCredential(SECRET) })}\n`,
      err: "",
    });
    const listed = await run(["list", "--json"]);
    assert.equal(listed.code, 0);
    assert.deepEqual(JSON.parse(listed.out), {
      store: "file",
      location: path.join(dir, "credentials.json"),
      credentials: [{ name: "OPENAI_API_KEY", preview: maskCredential(SECRET) }],
    });
    const human = await run([]);
    assert.match(human.out, /OPENAI_API_KEY {2}sk-••••••••cdef/);
    assert.ok(!`${listed.out}${human.out}`.includes(SECRET), "a key is never printed");
    assert.equal((await run(["delete", "OPENAI_API_KEY", "--json"])).out, '{"name":"OPENAI_API_KEY","deleted":true}\n');
    assert.match((await run(["delete", "OPENAI_API_KEY"])).out, /has no OPENAI_API_KEY/);
    assert.equal((await run(["set"])).code, 2);
    assert.equal((await run(["set", "1BAD"])).code, 2);
    assert.equal((await run(["rotate", "A"])).code, 2);
    assert.equal((await run(["list", "extra"])).code, 2);
    const empty = await run(["set", "EMPTY", "--json"], "");
    assert.equal(empty.code, 1);
    assert.equal(JSON.parse(empty.out).error.code, "store");
    assert.match((await run(["--help"])).out, /eagent credentials set <NAME>/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("eagent credentials set reads a piped key from standard input", async () => {
  const home = await tempDir("eagent-credentials-cli-");
  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home, EASY_AGENT_CREDENTIAL_STORE: "file" };
    const cli = (args: string[], input: string) =>
      new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "src/entrypoint/cli.ts", "credentials", ...args], {
          cwd: ROOT,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout }));
        child.stdin.end(input);
      });
    const saved = await cli(["set", "PIPED_KEY", "--json"], `${SECRET}\n`);
    assert.equal(saved.code, 0, saved.stdout);
    assert.equal(JSON.parse(saved.stdout).preview, maskCredential(SECRET));
    const stored = JSON.parse(await fs.readFile(path.join(home, ".easy-agent", "credentials.json"), "utf8"));
    assert.deepEqual(stored, { PIPED_KEY: SECRET });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

const systemTest =
  process.env.CREDENTIAL_STORE_SYSTEM_TEST === "1" ||
  (process.platform === "win32" && process.env.GITHUB_ACTIONS === "true");
test("the system store of this machine saves, reads, lists, and removes a key", { skip: !systemTest }, async () => {
  const store = credentialStore({ ...process.env, EASY_AGENT_CREDENTIAL_STORE: "system" }, { run: runCommand });
  const name = `EASY_AGENT_TEST_${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  try {
    await store.set(name, SECRET);
    assert.deepEqual(await store.get([name]), { [name]: SECRET });
    await store.set(name, `${SECRET}-2`);
    assert.deepEqual(await store.get([name]), { [name]: `${SECRET}-2` }, "saving again replaces the key");
    assert.ok((await store.list()).includes(name));
  } finally {
    await store.delete(name).catch(() => false);
  }
  assert.deepEqual(await store.get([name]), {});
});
