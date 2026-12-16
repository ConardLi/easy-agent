# Harness packages

A Harness package puts an Agent — its settings and its code components — into an npm package, so it can be versioned, tested, shared, and run with `eagent --harness <package>`. [Harness concepts](./harness-concepts.md) explains how packages, plugins, and Agents relate, and [examples/harness-package](../examples/harness-package/) is a complete package that writes no code.

## Create one

```sh
eagent harness init word-counter
cd word-counter
npm install
npm test
eagent --harness .
```

`eagent harness init <dir> [--name <name>]` writes four files and nothing else:

| File | What it holds |
|---|---|
| `package.json` | `"eagent": { "harness": "./agent.mjs" }` names the module; `eagent` is a peer dependency |
| `agent.mjs` | The Agent: one tool (`CountWords`) and one prompt section, built on `minimal` |
| `test/agent.test.mjs` | Offline checks with `node --test`: the tool's logic, and that a runtime offers the tool and section. No model is called |
| `README.md` | How to run and change it |

The Agent's name is the directory's name unless `--name` gives one; it must be lowercase letters, digits, `.`, `_`, or `-`, so it is also a valid npm package name. When any of the four files exists, the command fails and writes nothing.

## The module

The module's default export is a function. Easy Agent calls it with its define functions and runs the `defineHarness()` definition it returns:

```js
/** @param {import("eagent/sdk").HarnessPackageApi} api */
export default function agent({ defineHarness, defineTool, definePromptSection }) {
  const countWords = defineTool({
    name: "CountWords",
    description: "Count the words of a text.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    capabilities: { planModeAllowed: true },
    readOnly: true,
    async call(input) {
      return `${input.text.split(/\s+/).filter(Boolean).length} words`;
    },
  });
  return defineHarness({
    name: "word-counter",
    extends: "minimal",
    spec: {
      tools: { include: ["CountWords"] },
      prompt: { identity: "You are word-counter, a concise assistant." },
    },
    tools: [countWords],
  });
}
```

The function receives `defineHarness`, `defineTool`, `definePromptSection`, `defineContextSource`, `defineCompactionStrategy`, `definePermissionStep`, `defineHook`, and `root` (the package directory, for files the package ships). It may be `async`. It gets the define functions instead of importing them, so the definition belongs to whichever Easy Agent loads it: the globally installed CLI, a project's `eagent` dependency, or a desktop client. It must return the value of the `defineHarness()` it was given; any other value is rejected.

Everything [Agents defined in code](./sdk.md#agents-defined-in-code) describes applies: `spec` takes the same settings as an Agent in `harnesses`, `extends` names a built-in or configured Agent, and the components are validated and frozen.

## Run one

`--harness` takes a package wherever it takes an Agent name:

| Argument | Read as |
|---|---|
| `./agent.mjs`, `dist/agent.js` | A module file (`.mjs` or `.js`) |
| `.`, `./word-counter`, `../agents/reviewer` | A package directory; `eagent.harness` in its `package.json` names the module, which must be inside the directory |
| `npm:word-counter`, `npm:@team/reviewer` | A package in `node_modules`, looked up from the working directory upwards |
| `reviewer` | An Agent name from `harnesses`, as before |
| `./reviewer.json` | A spec file, as before |

It works for the terminal UI, Headless (`-p`), RPC (the default for `initialize`), and ACP. The package applies to that run only; nothing is written to the settings. `eagent harness show <package>` lists the settings the Agent resolves to, and `eagent harness diff <a> <b>` compares them with another Agent (see [Seeing what an Agent sends](./harness-transparency.md)). `diff --prompt` and `--dump-system-prompt` take Agent names and spec files only, because rendering a package's request would run its code.

From the SDK, `loadHarnessPackage(reference, { cwd })` returns the definition for `createAgentRuntime({ harness })`:

```js
import { createAgentRuntime, loadHarnessPackage } from "eagent/sdk";

const harness = await loadHarnessPackage("npm:word-counter", { cwd: process.cwd() });
const runtime = await createAgentRuntime({ cwd: process.cwd(), harness });
```

It rejects with code `harness` when the reference names no package, the module cannot be loaded, or the default export does not return a definition.

## Trust

The module runs in the Easy Agent process with that process's privileges, like code passed to `createAgentRuntime()` or any package you install. Load only packages you trust. What the model asks the package's tools to do still goes through permission rules, Plan Mode, workspace trust, and the sandbox: a deny rule in the settings stops a call whatever a package's permission step decides, and in an untrusted workspace a step's "allow" for a call that changes something becomes a confirmation.

A package is not a [plugin](./sdk.md#plugin-code-components): a plugin adds components to whichever Agent runs, after you enable it; a Harness package is the Agent, chosen for one run with `--harness`.

## Publish one

The scaffold's `package.json` sets `"private": true`. Remove it, set `version`, and publish as usual. Keep `eagent` a peer dependency so the package runs with the user's Easy Agent; the `devDependencies` entry is for `npm test`.

## Limits

- The define functions, `loadHarnessPackage()`, and `HarnessPackageApi` are exports of `eagent/sdk`; `eagent/sdk/experimental` exports the same functions for packages and programs written against it. The SDK as a whole is still marked experimental in the 0.x releases (see [Session SDK](./sdk.md)).
- The desktop client has no picker for packages yet; start it with an Agent from `harnesses`, or run `eagent --rpc --harness <package>` yourself.
- One runtime runs at a time in a process, so a package cannot run beside another Agent in the same process.
