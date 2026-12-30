# Examples

Small programs that use Easy Agent from code. Each one is a complete program: it creates a runtime, runs a session against a configured model, and prints what happened.

| Example | What it shows | APIs |
| --- | --- | --- |
| [custom-tool.mjs](./custom-tool.mjs) | A read-only tool the model calls like a built-in one | `defineTool` |
| [prompt-context.mjs](./prompt-context.mjs) | A fixed prompt section, and a context source read again every turn | `definePromptSection`, `defineContextSource` |
| [custom-compaction.mjs](./custom-compaction.mjs) | A compaction strategy that summarizes without a model request | `defineCompactionStrategy` |
| [permission-step.mjs](./permission-step.mjs) | A permission step that allows file changes only under `docs/` and never pushes | `definePermissionStep` |
| [lifecycle-hook.mjs](./lifecycle-hook.mjs) | Hooks that observe model requests, permission decisions, and the end of a session | `defineHook` |
| [define-harness.mjs](./define-harness.mjs) | One Agent built on `default`: settings, a tool, a prompt section, a permission step, and a hook, with where each comes from | `defineHarness` and the define functions |
| [minimal-agent.mjs](./minimal-agent.mjs) | The smallest complete Agent: the built-in `minimal` plus one prompt section | `defineHarness`, `definePromptSection` |
| [task-harness/](./task-harness/) | Preview a recipe from the initial request or run it once in a new runtime. Includes three JSON specs for the CLI and SDK. | `createAgentRuntime`, `getHarness` |
| [support-desk/](./support-desk/) | An Agent that does not write code: answers a shop's customers from an FAQ and an order list and opens tickets, with its own tools, policy, per-turn context, permission step, and hooks | `defineHarness` and every define function except `defineCompactionStrategy` |
| [harness-package/](./harness-package/) | A Harness package that does not write code: an expense desk that checks travel expenses against the policy file it ships and files the claims it pays, with its own tools, the policy as a prompt section, the filed claims as per-turn context, a permission step, and an offline `node --test` test. Run it with `eagent --harness <dir>` | The package API (`HarnessPackageApi`: the define functions and `root`), `loadHarnessPackage` |
| [plugin-extensions/](./plugin-extensions/) | A plugin that gives a tool, a prompt section, and a hook through its `extensions` entry | Plugin `extensions` entry |
| [rpc-client.mjs](./rpc-client.mjs) | A client for `eagent --rpc` in plain Node.js: one session, streamed reply, confirmations | RPC protocol |

## Stability

- **`eagent/sdk`** is the session SDK (`createAgentRuntime`, runtimes, sessions, events, interaction requests) and the APIs for Agents and code components: the define functions (`defineTool`, `definePromptSection`, `defineContextSource`, `defineCompactionStrategy`, `definePermissionStep`, `defineHook`, `defineHarness`), `loadHarnessPackage`, the Agent management functions, `createTraceReader`, and the plugin `extensions` API types. Event and request shapes carry a protocol version (`SESSION_PROTOCOL_VERSION`): additive changes keep it, removals and changed meanings bump it. The SDK as a whole is still marked experimental in the 0.x releases; see [docs/sdk.md](../docs/sdk.md). Every example except `rpc-client.mjs`, the plugin entry, and the Harness package's module imports from it; those two receive the define functions instead.
- **`eagent/sdk/experimental`** is where the define functions and the other APIs above were first published. It still exports them, as the same function objects and types as `eagent/sdk`, so programs and packages written against it keep working. No example imports it.
- **The RPC protocol** is versioned (`protocolVersion`, currently `1`) and experimental in the 0.x releases; see [docs/rpc.md](../docs/rpc.md). `rpc-client.mjs` uses only Node built-ins.

| Example | `eagent/sdk` | Other |
| --- | --- | --- |
| custom-tool.mjs | `createAgentRuntime`, sessions, `defineTool` | |
| prompt-context.mjs | `createAgentRuntime`, sessions, `getContext`, `definePromptSection`, `defineContextSource` | |
| custom-compaction.mjs | `createAgentRuntime`, sessions, `compacted` event, `defineCompactionStrategy` | |
| permission-step.mjs | `createAgentRuntime`, sessions, `definePermissionStep` | |
| lifecycle-hook.mjs | `createAgentRuntime`, sessions, `defineHook` | |
| define-harness.mjs | `createAgentRuntime`, sessions, `getInventory`, `defineHarness`, `defineTool`, `definePromptSection`, `definePermissionStep`, `defineHook` | |
| minimal-agent.mjs | `createAgentRuntime`, sessions, permission handler, `defineHarness`, `definePromptSection` | built-in `minimal` Agent |
| support-desk/agent.mjs | `createAgentRuntime` with `trust: "session"`, sessions, permission handler, `defineHarness`, `defineTool`, `definePromptSection`, `defineContextSource`, `definePermissionStep`, `defineHook` | built-in `minimal` Agent |
| harness-package/agent.mjs | The `api` its default export receives (`HarnessPackageApi`), types only | `package.json` `eagent.harness`, `--harness <dir>`, built-in `minimal` Agent |
| harness-package/test/ | `createAgentRuntime`, `loadHarnessPackage`, `getInventory` | `node --test` |
| plugin-extensions/ | The `api` its entry receives (`PluginExtensionApi`), types only | Plugin manifest `extensions` |
| rpc-client.mjs | | RPC protocol over `eagent --rpc` |

## Trust

- **Code you give the SDK runs in your process.** Tools, sections, sources, strategies, steps, and hooks are functions in the Node process that creates the runtime, with that process's privileges; they are not sandboxed. Give a runtime only code you would run yourself.
- **What the Agent does still goes through the checks.** Every tool call, an added tool's included, goes through the permission steps, deny rules, and the sandbox. A permission step's allow never gets past a deny rule, Plan Mode, a tool that always asks, an untrusted workspace (for calls that change something), or a request to leave the sandbox; a step that throws or times out denies. Hooks only observe.
- **Workspace trust.** A runtime uses the saved trust decision for its directory unless it is created with `trust: "session"`, which trusts the directory for this process only. `support-desk/agent.mjs` does so because its workspace is its own data directory. In an untrusted workspace project settings are ignored, and a step's allow for a call that changes something becomes a confirmation.
- **Plugin code loads only where it is trusted.** A plugin's `extensions` entry runs in the Easy Agent process, so it loads only when the workspace is trusted, the plugin is trusted and enabled where it is installed (or given with `--plugin-dir`/`pluginDirs`), and the Agent's `plugins` lists keep it. Project settings cannot name code.
- **Harness packages run as the Agent.** `eagent --harness <package>` and `loadHarnessPackage()` import the package's module into the Easy Agent process, like code given to `createAgentRuntime()`. Load only packages you trust. In an untrusted workspace, `harness-package/`'s step cannot approve a claim, and Headless (`-p`) denies the confirmation instead.
- **Confirmations.** `minimal-agent.mjs` approves confirmations only with `--yes` and denies them otherwise; `rpc-client.mjs` approves with `--yes` and asks on the terminal otherwise; `support-desk/agent.mjs` denies every confirmation. The other examples answer none: a call that needs confirmation waits until the turn is interrupted, so give them prompts their tools and steps decide on their own, or add a `handlers.permission` as `minimal-agent.mjs` does.

## Running

In a checkout of this repository, build the package first so `eagent/sdk` resolves to `dist/`:

```bash
npm install
npm run build
```

The examples need a configured model: a profile in your settings, or `EASY_AGENT_PROTOCOL`, `EASY_AGENT_MODEL`, and its credentials (see [docs/model-profiles.md](../docs/model-profiles.md)). Run them from the directory the Agent should work in:

```bash
node examples/custom-tool.mjs "How many lines does README.md have?"
```

```bash
node examples/prompt-context.mjs "What should I work on next?"
```

```bash
node examples/custom-compaction.mjs "What is in README.md?" "And in package.json?"
```

```bash
node examples/permission-step.mjs "Fix the typo in src/app.js"
```

```bash
node examples/lifecycle-hook.mjs "Summarize README.md"
```

```bash
node examples/define-harness.mjs "How many lines does README.md have?"
```

```bash
node examples/minimal-agent.mjs --yes "Add a .gitignore for a Node project"
```

The support desk works in its own `data/` directory (or the one `SUPPORT_DESK_DATA` names) wherever you run it from, and writes tickets to `data/tickets/`:

```bash
node examples/support-desk/agent.mjs "My desk lamp from order A-1001 has not arrived. Where is it?"
```

The Harness package is the Agent of a run. Its tests need the package installed next to it (`npm install eagent` in its directory, or a link to this checkout), and call no model. Filing a claim writes `claims/` in the working directory, so the step's allow counts only in a trusted workspace; `--trust-project-config` trusts it for one run:

```bash
(cd examples/harness-package && npm test)
eagent --harness examples/harness-package --trust-project-config -p "My taxi to the airport on 1 December was 42 EUR; I kept the receipt."
```

The plugin is loaded by the CLI or by a runtime's `pluginDirs`:

```bash
eagent --plugin-dir examples/plugin-extensions
```

The RPC client starts `eagent --rpc`; set `EAGENT_COMMAND` to run another binary, such as the build in this checkout:

```bash
EAGENT_COMMAND="node dist/eagent.js" node examples/rpc-client.mjs --yes "Create notes.txt"
```

Outside this repository, install the package (`npm install eagent`) next to a copy of an example; the imports are the same.

## Tests

`npm run test:stage36` packs and installs the package in a temporary directory, type-checks every example (`checkJs`, `strict`) against the installed declarations, and runs each one as a complete session against a scripted fake model. It checks that the tools, permission steps, and hooks of each example are called and decide as described, not only that the program exits. It runs `harness-package/`'s own tests (`node --test`) against the installed package, and runs the package with `eagent --harness <dir> -p` in a trusted and an untrusted workspace. `npm run test:rpc` also runs `rpc-client.mjs` against the source checkout.
