/**
 * A plugin's code components: the `extensions` entry of
 * `.easy-agent-plugin/plugin.json`.
 *
 *   eagent --plugin-dir examples/plugin-extensions
 *
 * The default export receives the SDK's define functions and returns the
 * components. Easy Agent names them under the plugin: the tool becomes
 * `word-tools__CountWords`, the section `word-tools:word_counts`, the hook
 * `word-tools:decisions`. `/harness` and the runtime inventory show each
 * with this file's path and hash.
 *
 * The code runs in the Easy Agent process, so it loads only in a trusted
 * workspace and for a trusted, enabled plugin. Calls of its tool still get
 * permission checks and the sandbox. When the file changes, `/reload`
 * aborts `signal`, runs `dispose`, and loads the new version.
 *
 * Imports nothing from Easy Agent: everything comes through `api`.
 */

import { readFile } from "node:fs/promises";

/** @param {import("eagent/sdk/experimental").PluginExtensionApi} api Types only; nothing is imported at run time. */
export default function wordTools(api) {
  const countWords = api.defineTool({
    name: "CountWords",
    description: "Count the words of a text file in the workspace.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "File path, relative to the workspace" } },
      required: ["path"],
      additionalProperties: false,
    },
    capabilities: { reads: "workspace", planModeAllowed: true, targets: { pathKeys: ["path"] } },
    render: { kind: "read", summaryKey: "path" },
    readOnly: true,
    concurrencySafe: true,
    /** @param {{ path: string }} input */
    async call(input, context) {
      const file = await context.services.resolveWorkspacePath(input.path);
      const text = await readFile(file, { encoding: "utf8", signal: context.signal });
      return `${input.path}: ${text.split(/\s+/).filter(Boolean).length} words`;
    },
  });

  return {
    tools: [countWords],
    promptSections: [
      api.definePromptSection({
        name: "word_counts",
        after: "environment",
        text: "For word counts, use the word-tools__CountWords tool instead of a shell command.",
      }),
    ],
    hooks: [
      api.defineHook({
        id: "decisions",
        event: "permission.decided",
        run(event) {
          process.stderr.write(`[${api.plugin.name}] ${event.toolName}: ${event.behavior}\n`);
        },
      }),
    ],
    dispose() {
      // Nothing to release: the tool opens no long-lived resources.
    },
  };
}
