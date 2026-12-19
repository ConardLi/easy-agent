import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { bundledAgentScript } from "../../src/main/agent/runtime";
import { type AgentCli, createSecretStore } from "../../src/main/services/secrets";

// The repository's `eagent credentials`, run with this Node, keeping keys in a file under a temporary home.
function world(store = "file") {
  const root = mkdtempSync(join(tmpdir(), "easy-agent-secrets-"));
  const home = join(root, "home");
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  const cli = (): AgentCli => ({
    command: process.execPath,
    args: [bundledAgentScript()],
    env: { ...env, HOME: home, USERPROFILE: home, EASY_AGENT_CREDENTIAL_STORE: store },
  });
  const stored = () => {
    const file = join(home, ".easy-agent", "credentials.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {};
  };
  return { legacy: join(root, "secrets.json"), cli, stored };
}

// Stands in for safeStorage: "enc:<key>" decrypts, anything else does not.
const decrypt = (value: string) => (value.startsWith("enc:") ? value.slice(4) : null);
const KEY = "sk-legacy-0123456789";

test("keys an older version kept move to the credential store, then stop being passed as variables", async () => {
  const w = world();
  writeFileSync(w.legacy, JSON.stringify({ openai: `enc:${KEY}`, broken: "not-decryptable" }));
  const store = createSecretStore(w.legacy, w.cli, decrypt);
  expect(store.env()).toEqual({ EASY_AGENT_KEY_OPENAI: KEY });

  await store.migrate();
  expect(w.stored()).toEqual({ EASY_AGENT_KEY_OPENAI: KEY });
  expect(store.env()).toEqual({});
  // What cannot be read is left where it was.
  expect(JSON.parse(readFileSync(w.legacy, "utf8"))).toEqual({ broken: "not-decryptable" });
  expect(await store.list()).toEqual({ EASY_AGENT_KEY_OPENAI: "sk-••••••••6789" });
});

test("saving and removing a key goes through eagent credentials, and a listing never holds a key", async () => {
  const w = world();
  const store = createSecretStore(w.legacy, w.cli, decrypt);
  await store.set("EASY_AGENT_KEY_GW", "sk-gw-abcdef0123");
  await store.set("OPENAI_API_KEY", "sk-cli-abcdef4567");
  const listed = await store.list();
  expect(listed).toEqual({ EASY_AGENT_KEY_GW: "sk-••••••••0123", OPENAI_API_KEY: "sk-••••••••4567" });
  expect(JSON.stringify(listed)).not.toContain("abcdef");
  await store.set("EASY_AGENT_KEY_GW", null);
  expect(w.stored()).toEqual({ OPENAI_API_KEY: "sk-cli-abcdef4567" });

  // Removing a key an older version kept also clears it from the old file.
  writeFileSync(w.legacy, JSON.stringify({ old: `enc:${KEY}` }));
  const withLegacy = createSecretStore(w.legacy, w.cli, decrypt);
  expect(await withLegacy.list()).toMatchObject({ EASY_AGENT_KEY_OLD: "sk-••••••••6789" });
  await withLegacy.set("EASY_AGENT_KEY_OLD", null);
  await expect.poll(() => existsSync(w.legacy)).toBe(false);
  expect(withLegacy.env()).toEqual({});
});

test("when the store cannot be used, saving says why and old keys keep reaching the Agent", async () => {
  const w = world("vault");
  writeFileSync(w.legacy, JSON.stringify({ openai: `enc:${KEY}` }));
  const store = createSecretStore(w.legacy, w.cli, decrypt);
  await expect(store.set("EASY_AGENT_KEY_GW", "sk-gw-abcdef0123")).rejects.toThrow(/EASY_AGENT_CREDENTIAL_STORE: expected system or file/);
  await store.migrate();
  expect(store.env()).toEqual({ EASY_AGENT_KEY_OPENAI: KEY });
  expect(JSON.parse(readFileSync(w.legacy, "utf8"))).toEqual({ openai: `enc:${KEY}` });
});
