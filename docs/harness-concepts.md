# Harness concepts

Easy Agent is a harness: the program around a model that decides what the model is told, which tools it can call, what it may do without asking, and what is kept. An **Agent** is one set of those decisions. Each session runs one Agent; the terminal UI, Headless mode, the SDK, RPC, ACP, and the desktop client all run Agents the same way. Coding is what the built-in `default` Agent is for, but an Agent can do other work: [examples/support-desk](../examples/support-desk/) and [examples/harness-package](../examples/harness-package/) write no code.

This page explains the parts. Every key is listed in the [Harness spec reference](./harness-reference.md), examples of each group are in [Agent specs](./configuration.md#agent-specs-harnesses), and [Seeing what an Agent sends](./harness-transparency.md) shows how to check the result.

## Agents and specs

An Agent is described by a **spec**: a JSON object whose keys choose the model and model roles, tools, prompt, context sources, compaction, permissions, sandbox, hooks, rule files, skills, sub-agents, commands, output style, MCP servers, plugins, feature switches, session settings, and request records. Every key is optional. A spec names the Agent it builds on with `extends` and states only what differs from it; objects merge with the parent's, and lists and plain values replace them. An unknown key is an error, so a typo is reported instead of ignored.

A spec can come from:

- `harnesses.<name>` in the user settings file `~/.easy-agent/settings.json`, the Agents you keep. Project, local, flag, and policy settings cannot define Agents.
- A spec file given to `--harness ./reviewer.json`, used for that run only.
- A spec object given to `createAgentRuntime({ harness: { spec } })` or RPC `initialize`.
- The `spec` of a `defineHarness()` definition, in a program or a [Harness package](./harness-packages.md).

`--harness <name|file|package>` selects the Agent for one run. Without it a runtime uses the workspace's default Agent (`harness` in `.easy-agent/settings.local.json`, set with `/harness use <name>`), and without that `default`. A resumed session keeps the Agent it ran with. A selected Agent that does not resolve stops the startup with the reason; Easy Agent does not silently run another one.

A runtime resolves its Agent once, when it starts: it walks the `extends` chain, applies the layers below, and records for each key the value, the layer it came from, and values that could not apply. The result has a hash of all values, which `eagent harness show` and Headless `result` messages print, so two runs with the same hash ran with the same settings. Supported edits to settings files made while the runtime runs apply to the next model request.

## Layers and precedence

A value resolves through these layers, lowest first; a higher layer replaces a lower one:

1. The built-in default.
2. User settings (`~/.easy-agent/settings.json`, its top-level keys such as `toolSearch`).
3. The Agent's spec, with its `extends` chain applied.
4. Project settings (`.easy-agent/settings.json`).
5. Local settings (`.easy-agent/settings.local.json`).
6. The process environment.
7. Explicit CLI flags, SDK options, and session overrides.
8. Managed policy.

Some keys are not a single value: `permissions.allow`, `permissions.ask`, and `permissions.deny` join the rule lists of every layer (`adds up` in the reference). The lists that choose what an Agent uses (`tools`, `skills`, `agents`, `mcpServers`) come only from Agent specs, so no settings file adds a tool back that the Agent left out. The reference lists, for each key, the top-level settings key and environment variables that set the same value.

The order has exceptions for trust:

- In an untrusted workspace, project and local settings are ignored except for restrictions such as deny rules.
- Permission `mode` never comes from project or local settings: only from user settings, Agent specs, flags, and policy.
- A spec file or spec object is trusted like `--settings`: whoever starts Easy Agent chose it, so it can set `mode` and allow rules.

## The built-in Agents: `default` and `minimal`

`default` is the Agent you get without a selection: the full coding setup, with every built-in tool, the built-in identity and instructions, every context source, skills, sub-agents, and MCP servers. It has no spec of its own; its values are the defaults of the keys. `harnesses.default` in the user settings changes it for every Agent that extends it.

`minimal` is a built-in spec for building your own Agent. It keeps only Read, Write, Edit, and Bash, replaces the identity with two sentences, turns off memory, Git status, skills, sub-agents, and MCP servers, and sets every feature switch explicitly, so a later release that changes a default does not change an Agent built on it. It sets nothing about permissions, the sandbox, plugins, or the model. Its values are listed in [The minimal Agent](./configuration.md#the-minimal-agent); `eagent harness diff default minimal --prompt <text>` shows what the model stops receiving.

The built-in Agents and every Agent in `harnesses` can also run as sub-agents. A sub-agent is an overlay over the parent's Agent and is never wider than its parent (see [Sub-agents as overlays](./configuration.md#sub-agents-as-overlays)).

## Built-in and code components

What the model receives is built from **components**: prompt sections, context sources (rule files, memory, the environment, Git status, the skill and sub-agent lists), tools, and the messages. The built-in components are in Easy Agent; a spec turns them on or off, replaces texts, and adds prompt sections and rule files, without code.

**Code components** add behavior a spec cannot describe. Each is made by a define function from `eagent/sdk`:

| Define function | Adds |
|---|---|
| `defineTool()` | A tool the model calls like a built-in one |
| `definePromptSection()` | A system prompt section: fixed text, or text your code produces |
| `defineContextSource()` | Content the session should know about, read when the session starts or at every turn |
| `defineCompactionStrategy()` | How the conversation is compacted |
| `definePermissionStep()` | A decision in the permission check every tool call goes through |
| `defineHook()` | Code that observes lifecycle events, such as a model request going out or a permission decision |
| `defineHarness()` | One Agent: a spec plus the components above |

Code components come only from SDK callers (runtime options or a `defineHarness()` definition), Harness packages, and the `extensions` entry of trusted plugins. A settings file cannot name code. Each component has an id (`tool:<name>`, `prompt_section:<name>`, `context_source:<name>`, `compaction_strategy:<id>`, `permission_step:<id>`, `lifecycle_hook:<id>`), the same id the inventory, request records, `/context details`, and `harness diff --prompt` use. The SDK guide describes each function, starting at [Custom tools](./sdk.md#custom-tools).

## Harness packages and plugins

Both put code components into a directory you can share; they differ in what they are.

- A **[Harness package](./harness-packages.md)** is an Agent. Its `package.json` names a module whose default export receives the define functions and returns a `defineHarness()` definition. It is chosen for one run with `--harness <package>` or loaded with `loadHarnessPackage()`; nothing is installed or written to the settings. `eagent harness init <dir>` creates one.
- A **plugin** adds resources to whichever Agent runs: skills, commands, sub-agents, output styles, hooks, MCP and LSP servers, and through its `extensions` entry code components (see [Plugin code components](./sdk.md#plugin-code-components)). It is installed and enabled, its code components load only in a trusted workspace, and an Agent's `plugins` lists decide whether that Agent keeps it.

## Trust boundaries

An Agent chooses what the model may try; it does not widen what is allowed.

- **Permissions and the sandbox apply to every tool call**, a code component's tools included. A permission step's allow cannot pass a deny rule, Plan Mode, or a sandbox boundary, and in an untrusted workspace an allow for a call that changes something becomes a confirmation, which a Headless run, unable to ask, denies. A component that throws or times out denies the call or is skipped.
- **Leaving something out never loosens a check.** An Agent that removes tools, context sources, or MCP servers removes them; permission rules, workspace trust, the sandbox, and hooks work as with `default`.
- **A workspace cannot choose your Agent.** `harnesses` is read only from the user settings file, the workspace's default Agent is a personal local setting that applies only in a trusted workspace, and an untrusted workspace's project settings can only restrict.
- **Code runs with the process's privileges.** Code components are functions in the Easy Agent process, not isolated code. Load only packages and plugins you trust.
- **Sub-agents are never wider than their parent**: they keep the parent's tool pool, directories, permission mode cap, plugins, and sandbox.

[Configuration trust and credentials](./configuration-security.md) lists the settings an untrusted workspace ignores, and [Custom permission steps](./sdk.md#custom-permission-steps) the exact boundaries a step cannot pass.

## Records

Every model request leaves a **request record**: its purpose, the turn and sub-agent, the model and parameters, the outcome, and each component of what was sent as size, estimated tokens, and hash; at `summary` it holds no text from the request. Between requests the runtime writes **decision records**: permission checks with the step that decided, hook runs, compaction, model routing for side requests, ToolSearch, skills, and sub-agents. `trace.level` in the spec decides what is kept: `summary` (the default) writes records to a file next to the session's transcript, `full` adds the redacted request bodies and model output, and `off` writes nothing.

Records are read with `eagent trace`, `/trace`, the SDK, RPC, and the desktop timeline, and are never sent to the model. See [Request records](./configuration.md#request-records) and [Seeing what an Agent sends](./harness-transparency.md).
