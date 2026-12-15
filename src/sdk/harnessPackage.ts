/**
 * Harness packages (`eagent/sdk/experimental`).
 *
 * A Harness package is an ES module whose default export is a function. The
 * loader calls it with the define functions of the Easy Agent that loads it
 * and gets back one `defineHarness()` definition. The module receives the
 * define functions instead of importing them, so its definition is valid
 * for whichever Easy Agent runs it (the CLI, the SDK, RPC, or ACP).
 *
 * A reference is a module file (`.mjs` or `.js`), a package directory whose
 * package.json names the module in `eagent.harness`, or `npm:<package>`,
 * looked up in `node_modules` from the working directory upwards. The module
 * runs in this process with its privileges, like code passed to
 * `createAgentRuntime()`; what its components do still goes through
 * permissions, workspace trust, and the sandbox. Load only packages you trust.
 */

import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { defineCompactionStrategy } from "./defineCompactionStrategy.js";
import { type DefinedHarness, defineHarness, isDefinedHarness } from "./defineHarness.js";
import { defineHook } from "./defineHook.js";
import { definePermissionStep } from "./definePermissionStep.js";
import { defineContextSource, definePromptSection } from "./definePrompt.js";
import { defineTool } from "./defineTool.js";
import { AgentSdkError } from "./errors.js";

/** What the default export of a Harness package receives. */
export interface HarnessPackageApi {
  readonly defineHarness: typeof defineHarness;
  readonly defineTool: typeof defineTool;
  readonly definePromptSection: typeof definePromptSection;
  readonly defineContextSource: typeof defineContextSource;
  readonly defineCompactionStrategy: typeof defineCompactionStrategy;
  readonly definePermissionStep: typeof definePermissionStep;
  readonly defineHook: typeof defineHook;
  /** The package directory (the module's directory for a lone module file), for files the package ships. */
  readonly root: string;
}

const NPM_PREFIX = "npm:";
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

const fail = (message: string): never => {
  throw new AgentSdkError("harness", message);
};

async function isDirectory(file: string): Promise<boolean> {
  return (await stat(file).catch(() => undefined))?.isDirectory() === true;
}

/** The module `eagent.harness` of a package directory names, which must stay inside the directory. */
async function packageEntry(dir: string): Promise<string> {
  const manifest = path.join(dir, "package.json");
  let parsed: { eagent?: { harness?: unknown } };
  try {
    parsed = JSON.parse(await readFile(manifest, "utf8"));
  } catch (error) {
    return fail(`${manifest} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const entry = parsed.eagent?.harness;
  if (typeof entry !== "string" || !entry.trim()) {
    return fail(`${manifest} has no "eagent": { "harness": "<module>" } entry.`);
  }
  const file = path.resolve(dir, entry);
  const relative = path.relative(dir, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return fail(`${manifest}: eagent.harness must name a module inside the package.`);
  }
  return file;
}

/** The module file and package root a reference names. */
export async function resolveHarnessPackage(reference: string, cwd: string): Promise<{ file: string; root: string }> {
  if (reference.startsWith(NPM_PREFIX)) {
    const name = reference.slice(NPM_PREFIX.length);
    if (!PACKAGE_NAME.test(name)) return fail(`Not an npm package name: ${JSON.stringify(name)}.`);
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, "node_modules", ...name.split("/"));
      if (await isDirectory(candidate)) return { file: await packageEntry(candidate), root: candidate };
      if (path.dirname(dir) === dir) break;
    }
    return fail(`Package ${name} is not installed in node_modules of ${cwd} or a directory above it.`);
  }
  const target = path.resolve(cwd, reference);
  if (await isDirectory(target)) return { file: await packageEntry(target), root: target };
  return { file: target, root: path.dirname(target) };
}

/**
 * Experimental. Load a Harness package: import its module, call its default
 * export with this Easy Agent's define functions, and return the definition,
 * ready for `createAgentRuntime({ harness })`. Rejects with `harness` when the
 * reference names no package or the module does not return a definition.
 */
export async function loadHarnessPackage(reference: string, options: { cwd: string }): Promise<DefinedHarness> {
  const { file, root } = await resolveHarnessPackage(reference, options.cwd);
  let module: { default?: unknown };
  try {
    module = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (error) {
    return fail(`${file} cannot be loaded: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof module.default !== "function") {
    return fail(`${file}: the default export must be a function that returns a defineHarness() definition.`);
  }
  const api: HarnessPackageApi = Object.freeze({
    defineHarness,
    defineTool,
    definePromptSection,
    defineContextSource,
    defineCompactionStrategy,
    definePermissionStep,
    defineHook,
    root,
  });
  const definition = await (module.default as (api: HarnessPackageApi) => unknown)(api);
  if (!isDefinedHarness(definition)) {
    return fail(`${file}: the default export must return the value of the defineHarness() it is given.`);
  }
  return definition;
}

/** Whether a command-line argument names a Harness package rather than an Agent or a spec file. */
export async function isHarnessPackageReference(argument: string, cwd: string): Promise<boolean> {
  if (argument.startsWith(NPM_PREFIX)) return true;
  if (/\.m?js$/.test(argument)) return true;
  const looksLikePath = argument.includes("/") || argument.includes("\\") || argument === ".";
  return looksLikePath && (await isDirectory(path.resolve(cwd, argument)));
}
