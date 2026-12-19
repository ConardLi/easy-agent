/**
 * `eagent credentials`: the API Keys in the credential store.
 *
 * Keys are saved under the name a profile's `${NAME}` reference uses, so
 * `"apiKey": "${OPENAI_API_KEY}"` finds a saved `OPENAI_API_KEY` when the
 * environment does not set one. A key is read from standard input or typed
 * without echo, never taken from the command line, and never printed: the
 * list shows a masked preview.
 */

import {
  CredentialStoreError,
  checkCredentialValue,
  credentialStore,
  maskCredential,
  validCredentialName,
  type CredentialStore,
} from "../config/credentials.js";

export const CREDENTIALS_USAGE = `Usage:
  eagent credentials [list] [--json]    The saved keys, masked, and where they are kept
  eagent credentials set <NAME> [--json]
                                        Save a key: typed without echo, or read from
                                        standard input (echo "$KEY" | eagent credentials set NAME)
  eagent credentials delete <NAME> [--json]
                                        Remove a saved key

  NAME is the variable a profile's API Key refers to: a profile with
  "apiKey": "\${OPENAI_API_KEY}" uses the saved OPENAI_API_KEY when the
  environment does not set it. The environment always wins.

  Keys are kept in the macOS Keychain, the Windows Credential Manager, or the
  Secret Service on Linux; where none is available, and with
  EASY_AGENT_CREDENTIAL_STORE=file, in ~/.easy-agent/credentials.json,
  readable only by you.

Exit status: 0 done, 1 the store could not be read or changed, 2 the command
line is not valid.`;

class UsageError extends Error {}

interface Output {
  json: boolean;
  out: (text: string) => void;
  err: (text: string) => void;
}

export interface CredentialsCommandOptions {
  store?: CredentialStore;
  /** The key for `set`; defaults to standard input or a hidden prompt. */
  readSecret?: (prompt: string) => Promise<string>;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

export async function runCredentialsCommand(
  argv: readonly string[],
  options: CredentialsCommandOptions = {},
): Promise<number> {
  const json = argv.includes("--json");
  const output: Output = {
    json,
    out: options.out ?? ((text) => process.stdout.write(text)),
    err: options.err ?? ((text) => process.stderr.write(text)),
  };
  const args = argv.filter((arg) => arg !== "--json");
  if (args.includes("--help") || args.includes("-h")) {
    output.out(`${CREDENTIALS_USAGE}\n`);
    return 0;
  }
  const [action = "list", name, ...rest] = args;
  try {
    const unknown = [...rest, ...(action === "list" && name !== undefined ? [name] : [])].find(Boolean);
    if (unknown !== undefined) throw new UsageError(`unexpected argument: ${unknown}`);
    if (action === "list") return await list(options.store ?? credentialStore(), output);
    if (action !== "set" && action !== "delete") throw new UsageError(`unknown action: ${action}`);
    if (!name) throw new UsageError(`eagent credentials ${action} needs a NAME`);
    if (!validCredentialName(name)) {
      throw new UsageError(
        `"${name}" is not a credential name; use letters, digits and underscores, not starting with a digit`,
      );
    }
    const store = options.store ?? credentialStore();
    if (action === "delete") {
      const deleted = await store.delete(name);
      if (json) output.out(`${JSON.stringify({ name, deleted })}\n`);
      else output.out(deleted ? `Removed ${name} from ${store.location}.\n` : `${store.location} has no ${name}.\n`);
      return 0;
    }
    const value = (await (options.readSecret ?? readSecret)(`Key for ${name}: `)).trim();
    checkCredentialValue(value);
    await store.set(name, value);
    if (json) output.out(`${JSON.stringify({ name, preview: maskCredential(value) })}\n`);
    else output.out(`Saved ${name} (${maskCredential(value)}) in ${store.location}.\n`);
    return 0;
  } catch (error) {
    return fail(error, output);
  }
}

async function list(store: CredentialStore, output: Output): Promise<number> {
  const names = await store.list();
  const values = await store.get(names);
  const credentials = names
    .filter((name) => values[name] !== undefined)
    .map((name) => ({ name, preview: maskCredential(values[name]!) }));
  if (output.json) {
    output.out(`${JSON.stringify({ store: store.kind, location: store.location, credentials })}\n`);
  } else if (credentials.length === 0) {
    output.out(`No keys saved in ${store.location}.\n`);
  } else {
    output.out(`${store.location}:\n${credentials.map((item) => `  ${item.name}  ${item.preview}`).join("\n")}\n`);
  }
  return 0;
}

function fail(error: unknown, output: Output): number {
  const usage = error instanceof UsageError;
  const message =
    error instanceof UsageError || error instanceof CredentialStoreError
      ? error.message
      : "the credential store could not be used.";
  if (output.json) output.out(`${JSON.stringify({ error: { code: usage ? "usage" : "store", message } })}\n`);
  else output.err(`eagent credentials: ${message}${usage ? `\n\n${CREDENTIALS_USAGE}` : ""}\n`);
  return usage ? 2 : 1;
}

/** Standard input when it is piped; a prompt without echo in a terminal. */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    let text = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
    return text.replace(/\r?\n$/, "");
  }
  const { askHidden } = await import("./login.js");
  return askHidden(prompt);
}
