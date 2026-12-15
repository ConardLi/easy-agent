/**
 * `eagent harness init <dir> [--name <name>]`: create a Harness package.
 *
 * The package is an ES module whose default export receives the define
 * functions and returns a `defineHarness()` definition (see
 * `src/sdk/harnessPackage.ts`), a package.json that names it, an offline
 * test, and a README. Nothing is overwritten: when any of the files exists,
 * nothing is written.
 */

import { mkdir, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { VERSION } from "../version.js";

/** Lowercase so the name is also a valid npm package name. */
const PACKAGE_AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface HarnessInitResult {
  dir: string;
  name: string;
  /** Relative to `dir`, with `/` separators. */
  files: string[];
}

function agentModule(name: string): string {
  return `/**
 * ${name}: an Agent for Easy Agent, packaged as an ES module.
 *
 * Easy Agent calls the default export with its define functions and runs the
 * definition it returns:
 *
 *   eagent --harness .                     # in this directory
 *   eagent --harness ./path/to/${name}     # from anywhere
 *   eagent --harness npm:${name}           # once installed in node_modules
 *
 * The module runs in the Easy Agent process with its privileges. What the
 * model does with the components still goes through permissions, workspace
 * trust, and the sandbox.
 */

/**
 * Count the words of a text. Kept apart from the tool so the test can call it.
 * @param {string} text
 */
export function countWords(text) {
  return text.split(/\\s+/).filter(Boolean).length;
}

/** @param {import("eagent/sdk/experimental").HarnessPackageApi} api */
export default function agent({ defineHarness, defineTool, definePromptSection }) {
  const countWordsTool = defineTool({
    name: "CountWords",
    description: "Count the words of a text.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    // Reads nothing and changes nothing, so it runs without a confirmation.
    capabilities: { planModeAllowed: true },
    readOnly: true,
    /** @param {{ text: string }} input */
    async call(input) {
      return \`\${countWords(input.text)} words\`;
    },
  });

  return defineHarness({
    name: ${JSON.stringify(name)},
    description: "Answers questions and counts words.",
    // \`minimal\` is a short general prompt; \`default\` is the built-in coding Agent.
    extends: "minimal",
    spec: {
      // Only this package's tool. Leave it out to also offer minimal's Read, Write, Edit, and Bash.
      tools: { include: ["CountWords"] },
      prompt: {
        identity: "You are ${name}, a concise assistant.",
        instructions: "Answer briefly. Use CountWords whenever the user asks how long a text is.",
      },
    },
    tools: [countWordsTool],
    promptSections: [
      definePromptSection({
        name: "house_rules",
        title: "House rules",
        text: "Say so when you are not sure. Never invent a number.",
      }),
    ],
  });
}
`;
}

function packageJson(name: string): string {
  const range = /^\d+\.\d+\.\d+$/.test(VERSION) ? `^${VERSION}` : "*";
  return `${JSON.stringify(
    {
      name,
      version: "0.1.0",
      private: true,
      type: "module",
      description: "An Agent for Easy Agent.",
      eagent: { harness: "./agent.mjs" },
      files: ["agent.mjs"],
      scripts: { test: "node --test" },
      peerDependencies: { eagent: range },
      devDependencies: { eagent: range },
    },
    null,
    2,
  )}\n`;
}

function testModule(name: string): string {
  return `// Offline checks: no model is called. Run with \`npm test\` after \`npm install\`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentRuntime } from "eagent/sdk";
import { loadHarnessPackage } from "eagent/sdk/experimental";
import { countWords } from "../agent.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

test("countWords counts words", () => {
  assert.equal(countWords("  one two\\nthree "), 3);
  assert.equal(countWords(""), 0);
});

test("the runtime offers the package's tool and prompt section", async () => {
  const harness = await loadHarnessPackage(root, { cwd: root });
  assert.equal(harness.name, ${JSON.stringify(name)});
  const runtime = await createAgentRuntime({ cwd: root, harness, services: false });
  try {
    const inventory = await runtime.getInventory();
    // The inventory lists every tool; the ones the Agent leaves out are not enabled.
    const offered = inventory.tools.filter((tool) => tool.enabled).map((tool) => tool.name);
    assert.deepEqual(offered, ["CountWords"]);
    assert.ok(inventory.promptSections.some((section) => section.name === "house_rules" && section.enabled));
  } finally {
    await runtime.dispose();
  }
});
`;
}

function readme(name: string): string {
  return `# ${name}

An Agent for [Easy Agent](https://github.com/ConardLi/easy-agent), packaged as
an ES module. \`agent.mjs\` exports a function; Easy Agent calls it with its
define functions and runs the \`defineHarness()\` definition it returns.

## Run

\`\`\`sh
npm install
npm test                      # offline checks, no model call
eagent --harness .            # interactive, in this directory
eagent --harness . -p "How many words are in 'to be or not to be'?"
eagent harness show .         # the settings the Agent resolves to
\`\`\`

A configured model profile is needed to run a session (see the Easy Agent
model profile guide). From another directory, pass the path of this
directory; once the package is installed in a project's \`node_modules\`,
\`--harness npm:${name}\` finds it.

## Change

- \`spec\`: the same settings as an Agent in \`harnesses\` (prompt, tools,
  context, permissions, model roles).
- \`tools\`, \`promptSections\`, \`contextSources\`, \`permissionSteps\`, \`hooks\`,
  \`compaction\`: components written as code, with the \`define*\` functions the
  default export receives.

The module runs in the Easy Agent process with its privileges, like any
package you install. Permissions, workspace trust, and the sandbox still apply
to what the model asks the tools to do.
`;
}

/** Write the package into `dir`; throws without writing anything when a file is already there. */
export async function initHarnessPackage(dir: string, name?: string): Promise<HarnessInitResult> {
  const target = path.resolve(dir);
  const agentName = name ?? path.basename(target);
  if (!PACKAGE_AGENT_NAME.test(agentName)) {
    throw new Error(
      `"${agentName}" cannot name the Agent: use lowercase letters, digits, ".", "_", or "-" (at most 64), or pass --name.`,
    );
  }
  const files: Array<[string, string]> = [
    ["package.json", packageJson(agentName)],
    ["agent.mjs", agentModule(agentName)],
    ["test/agent.test.mjs", testModule(agentName)],
    ["README.md", readme(agentName)],
  ];
  const existing: string[] = [];
  for (const [file] of files) {
    if (await stat(path.join(target, ...file.split("/"))).catch(() => undefined)) existing.push(file);
  }
  if (existing.length > 0) {
    throw new Error(`${target} already has ${existing.join(", ")}; nothing was written.`);
  }
  await mkdir(path.join(target, "test"), { recursive: true });
  // `wx`: a file created since the check above is not overwritten.
  for (const [file, content] of files) {
    await writeFile(path.join(target, ...file.split("/")), content, { flag: "wx" });
  }
  return { dir: target, name: agentName, files: files.map(([file]) => file) };
}
