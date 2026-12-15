/**
 * `eagent harness list [--json]`, `eagent harness show [name|file|package] [--json]`,
 * `eagent harness diff <a> <b> [--prompt <text>] [--json]`, and
 * `eagent harness init <dir> [--name <name>]`.
 *
 * Read-only. The workspace environment is loaded the way a session loads it
 * (settings `env` and `.env` for a trusted workspace), so environment-backed
 * values match what a session would see. `diff --prompt` starts a runtime
 * with `<a>`'s Agent, as a session would (MCP servers included), and renders
 * the first request of each Agent without sending it. `init` writes a new
 * Harness package and nothing else.
 */

import { trustProjectForSession } from "../config/globalState.js";
import { listBuiltInComponents } from "../harness/components.js";
import { diffHarnesses } from "../harness/diff.js";
import { formatHarness, formatHarnessDiff, formatHarnessList, formatRequestDiff } from "../harness/format.js";
import { listHarnesses } from "../harness/manage.js";
import { type ResolvedHarness, resolveHarness } from "../harness/resolve.js";
import { type HarnessTarget, harnessTarget } from "../harness/target.js";
import { expandDefinedHarness } from "../sdk/defineHarness.js";
import { isHarnessPackageReference, loadHarnessPackage } from "../sdk/harnessPackage.js";
import { initHarnessPackage } from "./harnessInit.js";
import { loadEnv } from "../utils/loadEnv.js";
import { setFlagSettings } from "../config/sources.js";
import { readJsonSettingsFile } from "../utils/settings.js";
import * as path from "node:path";

const USAGE = `Usage:
  eagent harness list [--json]               List the Agents and this workspace's default Agent
  eagent harness show [name|file] [--json]   Resolve an Agent and show every setting and where it comes from
  eagent harness diff <a> <b> [--json]       Compare the resolved settings of two Agents
  eagent harness diff <a> <b> --prompt <text> [--json]
                                             Also compare the first request each Agent renders for <text>;
                                             no model is called and no tool runs
  eagent harness init <dir> [--name <name>]  Create a Harness package in <dir>; existing files are kept
  An argument with a path separator or a .json suffix is read as a spec file; a .mjs or .js
  module, a package directory, or npm:<name> is loaded as a Harness package (show and diff
  compare its settings; diff --prompt takes Agent names and spec files only).
  --trust-project-config trusts project settings for this invocation.`;

/** The target an argument names; a Harness package is loaded and expanded to the settings it runs with. */
async function targetOf(argument: string, cwd: string): Promise<HarnessTarget & { package?: true }> {
  if (!(await isHarnessPackageReference(argument, cwd))) return harnessTarget(argument, cwd);
  const definition = await loadHarnessPackage(argument, { cwd });
  const { options } = await expandDefinedHarness(definition, { cwd });
  const target = options.harness as { name?: string; spec?: unknown };
  return target.spec !== undefined
    ? { spec: target.spec, file: argument, package: true }
    : { name: target.name!, package: true };
}

async function resolveArgument(argument: string | undefined, cwd: string): Promise<ResolvedHarness> {
  if (argument === undefined) return resolveHarness({ cwd });
  const target = await targetOf(argument, cwd);
  return resolveHarness({ cwd, ...("spec" in target ? { spec: target.spec } : { name: target.name }) });
}

const hasErrors = (...resolved: ResolvedHarness[]) =>
  resolved.some((harness) => harness.issues.some((issue) => issue.level === "error"));

interface ParsedArgs {
  positional: string[];
  json: boolean;
  trust: boolean;
  prompt?: string;
  settings?: string;
  name?: string;
}

/** Flags and positional arguments; `--prompt` takes the next argument (or `--prompt=<text>`). */
function parseArgs(args: readonly string[]): ParsedArgs | null {
  const parsed: ParsedArgs = { positional: [], json: false, trust: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--json") parsed.json = true;
    else if (arg === "--trust-project-config") parsed.trust = true;
    else if (arg === "--settings") {
      const value = args[++index];
      if (!value || value.startsWith("--")) return null;
      parsed.settings = value;
    } else if (arg === "--name") {
      const value = args[++index];
      if (!value || value.startsWith("--")) return null;
      parsed.name = value;
    } else if (arg === "--prompt") {
      const value = args[++index];
      if (value === undefined) return null;
      parsed.prompt = value;
    } else if (arg.startsWith("--prompt=")) parsed.prompt = arg.slice("--prompt=".length);
    else if (!arg.startsWith("--")) parsed.positional.push(arg);
  }
  return parsed;
}

const stderrLogger = {
  warn: (message: string) => process.stderr.write(`${message}\n`),
  error: (message: string) => process.stderr.write(`${message}\n`),
};

/** The settings diff and the request diff of two Agents for a prompt, rendered in a runtime of `<a>`. */
async function diffWithPrompt(a: HarnessTarget, b: HarnessTarget, prompt: string, cwd: string, trust: boolean) {
  const { createAgentRuntime } = await import("../sdk/runtime.js");
  const runtime = await createAgentRuntime({
    cwd,
    ...(trust ? { trust: "session" as const } : {}),
    hardenPrivateData: false,
    services: { mcpServers: true, wait: true },
    logger: stderrLogger,
    harness: "spec" in a ? { spec: a.spec } : { name: a.name },
  });
  try {
    return await runtime.diffHarness(
      "spec" in a ? { spec: a.spec } : { name: a.name },
      "spec" in b ? { spec: b.spec } : { name: b.name },
      { prompt },
    );
  } finally {
    await runtime.dispose();
  }
}

export async function runHarnessCommand(args: readonly string[], cwd = process.cwd()): Promise<number> {
  const parsed = parseArgs(args);
  if (!parsed) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }
  const { json, prompt } = parsed;
  const [subcommand, ...rest] = parsed.positional;
  if (parsed.trust) await trustProjectForSession(cwd);
  if ((prompt !== undefined && subcommand !== "diff") || (parsed.name !== undefined && subcommand !== "init")) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }

  try {
    if (parsed.settings) {
      const file = path.resolve(cwd, parsed.settings);
      const { raw, parseError } = await readJsonSettingsFile<Record<string, unknown>>(file);
      if (!raw || parseError) throw new Error("--settings could not be read; check the file path and JSON syntax.");
      setFlagSettings(raw);
    }
    if (subcommand === "init" && rest.length === 1) {
      const created = await initHarnessPackage(path.resolve(cwd, rest[0]!), parsed.name);
      if (json) process.stdout.write(`${JSON.stringify(created, null, 2)}\n`);
      else {
        const relative = path.relative(cwd, created.dir) || ".";
        const shown = /\s/.test(relative) ? `"${relative}"` : relative;
        process.stdout.write(
          `Created the Harness package "${created.name}" in ${created.dir}:\n${created.files.map((file) => `  ${file}`).join("\n")}\n\n` +
            `Next:\n  cd ${shown}\n  npm install\n  npm test\n  eagent --harness .\n`,
        );
      }
      return 0;
    }
    if (subcommand === "list" && rest.length === 0) {
      const listing = await listHarnesses(cwd);
      process.stdout.write(json ? `${JSON.stringify(listing, null, 2)}\n` : `${formatHarnessList(listing)}\n`);
      return 0;
    }
    if (subcommand === "show" && rest.length <= 1) {
      await loadEnv(cwd);
      const resolved = await resolveArgument(rest[0], cwd);
      const components = listBuiltInComponents(resolved);
      process.stdout.write(
        json
          ? `${JSON.stringify({ harness: resolved, components }, null, 2)}\n`
          : `${formatHarness(resolved, components)}\n`,
      );
      return hasErrors(resolved) ? 1 : 0;
    }
    if (subcommand === "diff" && rest.length === 2) {
      await loadEnv(cwd);
      const targets = await Promise.all([targetOf(rest[0]!, cwd), targetOf(rest[1]!, cwd)]);
      if (prompt !== undefined && targets.some((target) => target.package)) {
        throw new Error("diff --prompt takes Agent names and spec files; it does not run Harness packages.");
      }
      const [a, b] = await Promise.all(
        targets.map((target) =>
          resolveHarness({ cwd, ...("spec" in target ? { spec: target.spec } : { name: target.name }) }),
        ),
      );
      for (const issue of [...a!.issues, ...b!.issues].filter((entry) => entry.level === "error")) {
        process.stderr.write(`[easy-agent] ${issue.harness ? `Agent "${issue.harness}": ` : ""}${issue.message}\n`);
      }
      if (prompt === undefined || hasErrors(a!, b!)) {
        const diff = diffHarnesses(a!, b!);
        process.stdout.write(json ? `${JSON.stringify(diff, null, 2)}\n` : `${formatHarnessDiff(diff)}\n`);
        return hasErrors(a!, b!) ? 1 : 0;
      }
      const diff = await diffWithPrompt(targets[0]!, targets[1]!, prompt, cwd, parsed.trust);
      process.stdout.write(
        json
          ? `${JSON.stringify(diff, null, 2)}\n`
          : `${formatHarnessDiff(diff)}\n\n${diff.request ? formatRequestDiff(diff.request) : ""}\n`,
      );
      return 0;
    }
  } catch (error) {
    process.stderr.write(`[easy-agent] ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  process.stderr.write(`${USAGE}\n`);
  return 1;
}
