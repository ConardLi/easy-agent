/**
 * Keeps `docs/harness-reference.md` in step with the Harness spec.
 *
 * The page lists every key an Agent spec can carry. Types and limits come
 * from the zod schema in `src/harness/spec.ts`; defaults, summaries, the
 * settings keys and environment variables that set the same value, how
 * layers combine, and whether this build applies the key come from
 * `HARNESS_KEYS` in `src/harness/keys.ts`. The check fails when a schema
 * leaf has no key entry (or the reverse), or when the page is out of date.
 *
 * Run: node --import tsx scripts/generate-harness-reference.ts [--write]
 */

import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { HARNESS_KEY_BY_PATH, HARNESS_KEYS, type HarnessKey } from "../src/harness/keys.js";
import { HarnessSpecSchema } from "../src/harness/spec.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC_FILE = "docs/harness-reference.md";

/** Spec keys that describe the spec itself rather than a setting. */
const SPEC_FIELDS: Record<string, string> = {
  extends:
    "The Agent this one builds on: `default`, `minimal`, or another name in `harnesses`. Defaults to `default`. `harnesses.default` and `harnesses.minimal` extend only their built-in Agent.",
  description: "One line that `eagent harness list`, the desktop Agent list, and sub-agent listings show.",
};

interface JsonSchema {
  type?: string;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
}

interface Leaf {
  path: string;
  component: string;
  schema: JsonSchema;
}

/** The spec's settings, in schema order: a strict object is walked into, anything else is a leaf. */
function leavesOf(schema: JsonSchema, prefix = "", component = ""): Leaf[] {
  const leaves: Leaf[] = [];
  for (const [name, child] of Object.entries(schema.properties ?? {})) {
    const keyPath = prefix ? `${prefix}.${name}` : name;
    const owner = component || name;
    if (child.type === "object" && child.properties && child.additionalProperties === false) {
      leaves.push(...leavesOf(child, keyPath, owner));
    } else leaves.push({ path: keyPath, component: owner, schema: child });
  }
  return leaves;
}

function numberType(node: JsonSchema): string {
  const limits: string[] = [];
  if (node.exclusiveMinimum !== undefined) limits.push(`> ${node.exclusiveMinimum}`);
  if (node.minimum !== undefined) limits.push(`≥ ${node.minimum}`);
  if (node.maximum !== undefined && node.maximum < Number.MAX_SAFE_INTEGER) limits.push(`≤ ${node.maximum}`);
  return [node.type, ...limits].join(" ").replace(/ (≤)/, ", $1");
}

/** A short type: `string`, `"a" | "b"`, `integer > 0`, `string[]`, `{ text }`, `{ [name]: … }`. */
function typeOf(node: JsonSchema): string {
  if (node.anyOf) return node.anyOf.map(typeOf).join(" | ");
  if (node.enum) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
  switch (node.type) {
    case "integer":
    case "number":
      return numberType(node);
    case "array":
      return `${node.items ? typeOf(node.items) : "unknown"}[]`;
    case "object": {
      if (node.properties) {
        const required = new Set(node.required ?? []);
        const fields = Object.keys(node.properties).map((name) => (required.has(name) ? name : `${name}?`));
        return `{ ${fields.join(", ")} }`;
      }
      if (node.additionalProperties && typeof node.additionalProperties === "object") {
        return `{ [name]: ${typeOf(node.additionalProperties)} }`;
      }
      return "object";
    }
    default:
      return node.type ?? "unknown";
  }
}

const SCOPE: Record<string, string> = {
  trusted: "project and local need trust",
  any: "every layer, also untrusted",
  user: "user, flag, and policy only",
};

const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/\n/g, " ");
const code = (value: string) => `\`${cell(value)}\``;

function defaultOf(key: HarnessKey): string {
  return key.defaultValue === undefined ? "unset" : code(JSON.stringify(key.defaultValue));
}

function alsoSetBy(key: HarnessKey): string {
  const parts: string[] = [];
  if (key.settings) parts.push(`${code(key.settings.key)} (${SCOPE[key.settings.scope] ?? key.settings.scope})`);
  if (key.env) parts.push(key.env.names.map(code).join(", "));
  if (key.argvAgentTeams) parts.push(code("--agent-teams"));
  return parts.join("; ");
}

/** Leaves without a key entry, and key entries that are not a leaf of the schema. */
function coverageProblems(leaves: Leaf[], keys: readonly HarnessKey[]): string[] {
  const leafPaths = new Set(leaves.map((leaf) => leaf.path));
  const problems: string[] = [];
  for (const leaf of leaves) {
    if (leaf.path in SPEC_FIELDS) continue;
    if (!HARNESS_KEY_BY_PATH.has(leaf.path)) {
      problems.push(`${leaf.path} is in HarnessSpecSchema but not in HARNESS_KEYS`);
    }
  }
  for (const key of keys) {
    if (!leafPaths.has(key.path)) problems.push(`${key.path} is in HARNESS_KEYS but not in HarnessSpecSchema`);
    const leaf = leaves.find((entry) => entry.path === key.path);
    if (leaf && leaf.component !== key.component) {
      problems.push(`${key.path} belongs to ${leaf.component} in the schema but to ${key.component} in HARNESS_KEYS`);
    }
  }
  for (const field of Object.keys(SPEC_FIELDS)) {
    if (!leafPaths.has(field)) problems.push(`${field} is described here but is not in HarnessSpecSchema`);
  }
  return problems;
}

function renderReference(leaves: Leaf[]): string {
  const lines: string[] = [
    "# Harness spec reference",
    "",
    "<!-- Generated by `npm run harness:reference` from src/harness/spec.ts and src/harness/keys.ts; `npm run check:harness-reference` fails when it is out of date. -->",
    "",
    "Every key an Agent spec can carry: an entry in `harnesses` of the user settings file, a spec file passed to `--harness`, a spec object given to `createAgentRuntime({ harness: { spec } })` or RPC `initialize`, and the `spec` of `defineHarness()`. What an Agent is and how its layers combine is in [Harness concepts](./harness-concepts.md); examples of each group are in [Agent specs](./configuration.md#agent-specs-harnesses).",
    "",
    "Every key is optional, so a spec states only what differs from the Agent it extends. Objects are strict: an unknown key is an error, not ignored. Text keys take a string, `{ text }`, or `{ file }`; a relative `file` resolves against `~/.easy-agent/`.",
    "",
    "Columns:",
    "",
    "- **Type**: what the schema accepts. `include` and `exclude` entries are names or `*` patterns.",
    "- **Default**: the value of the built-in `default` Agent when nothing sets the key; `unset` means the code decides, as the summary says.",
    "- **Also set by**: the top-level settings key and environment variables that set the same value. The settings key is read from the user, project, local, flag, and policy layers with the trust rule in brackets; see [Harness concepts](./harness-concepts.md#layers-and-precedence) for the order.",
    "- **Layers**: `last wins` takes the value of the highest layer that sets it; `adds up` joins the rule lists of every layer.",
    "- **Applied**: `no` marks a key the spec may carry but this version does not use yet; setting it prints a warning when the runtime starts.",
    "",
    "## The spec itself",
    "",
    "| Key | Type | Meaning |",
    "|---|---|---|",
  ];
  for (const leaf of leaves.filter((entry) => entry.path in SPEC_FIELDS)) {
    lines.push(`| ${code(leaf.path)} | ${code(typeOf(leaf.schema))} | ${cell(SPEC_FIELDS[leaf.path]!)} |`);
  }
  const components = [
    ...new Set(leaves.filter((entry) => !(entry.path in SPEC_FIELDS)).map((entry) => entry.component)),
  ];
  for (const component of components) {
    lines.push(
      "",
      `## \`${component}\``,
      "",
      "| Key | Type | Default | Also set by | Layers | Applied | Summary |",
      "|---|---|---|---|---|---|---|",
    );
    for (const leaf of leaves.filter((entry) => entry.component === component)) {
      const key = HARNESS_KEY_BY_PATH.get(leaf.path)!;
      lines.push(
        `| ${code(leaf.path)} | ${code(typeOf(leaf.schema))} | ${defaultOf(key)} | ${alsoSetBy(key)} | ${key.merge === "union" ? "adds up" : "last wins"} | ${key.applied ? "yes" : "no"} | ${cell(key.summary)} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const write = args.length === 1 && args[0] === "--write";
  if (args.length > 0 && !write) throw new Error("Usage: generate-harness-reference.ts [--write]");

  const schema = z.toJSONSchema(HarnessSpecSchema, { io: "input", unrepresentable: "any" }) as JsonSchema;
  const leaves = leavesOf(schema);
  const problems = coverageProblems(leaves, HARNESS_KEYS);
  if (problems.length > 0) {
    process.stdout.write(`Harness reference: the spec schema and HARNESS_KEYS disagree (${problems.length}):\n`);
    for (const problem of problems) process.stdout.write(`  ${problem}\n`);
    process.exitCode = 1;
    return;
  }

  const document = renderReference(leaves);
  const docPath = path.join(PROJECT_ROOT, DOC_FILE);
  if (write) {
    await writeFile(docPath, document);
    process.stdout.write(`Wrote ${DOC_FILE}\n`);
    return;
  }
  const current = (await readFile(docPath, "utf8").catch(() => "")).replace(/\r\n/g, "\n");
  if (current !== document) {
    process.stdout.write(`${DOC_FILE} is out of date; run npm run harness:reference\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Harness reference: ${HARNESS_KEYS.length} keys in ${components(leaves)} groups, up to date.\n`);
}

const components = (leaves: Leaf[]) =>
  new Set(leaves.filter((entry) => !(entry.path in SPEC_FIELDS)).map((entry) => entry.component)).size;

await main();
