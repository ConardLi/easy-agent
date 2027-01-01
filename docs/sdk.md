# Session SDK

`eagent/sdk` runs Easy Agent sessions inside another Node.js program. Programs in other languages and desktop apps can use the same sessions over JSON-RPC with [RPC mode](./rpc.md), and editors through the [Agent Client Protocol](./acp.md). The terminal UI and headless mode (`eagent -p`) are built on the same API, so an embedded session behaves like a terminal session: the same tools, permission rules, sandbox, hooks, skills, sub-agents, transcripts, and resume.

The SDK is **experimental** in the 0.x releases. The event and request shapes carry a protocol version (`SESSION_PROTOCOL_VERSION`); additive changes keep it, removals and changed meanings bump it.

Everything below is exported from `eagent/sdk`: the runtime and sessions, the define functions for code components and Agents (`defineTool()`, `definePromptSection()`, `defineContextSource()`, `defineCompactionStrategy()`, `definePermissionStep()`, `defineHook()`, `defineHarness()`), `loadHarnessPackage()`, the Agent management functions, `createTraceReader()`, and their types. Those functions were first published in `eagent/sdk/experimental`, which still exports them for programs written against it: each is the same function object as the one `eagent/sdk` exports, and the types are the same, so a program may import from either entry or both. New programs import from `eagent/sdk`. Fields and methods marked experimental below may still change in a minor release. What an Agent and its components are is explained in [Harness concepts](./harness-concepts.md); every spec key is in the [Harness spec reference](./harness-reference.md).

Model selections are saved [profile IDs](./model-profiles.md), with one API Key source per connection. Environment and trust are captured at runtime startup; environment edits require rebuilding it, while supported settings edits apply to the next request. `previewConfigMigration(scope)` and `applyConfigMigration(scope, revision)` expose redacted review and exact-byte private backups. Invalid profiles use the exported `ConfigurationError` (`code`, `field`, optional `source`). When no model can be chosen it also has `reason` (`model_not_configured`: no profile exists; `model_selection_required`: several exist and none is selected; `profile_not_found`: the selected ID names none) and `profiles`, the IDs that can be selected. A `turn_failed` event copies `code`, `reason` and `profiles` into its `error`.

## Quick start

```ts
import { createAgentRuntime } from "eagent/sdk";

const runtime = await createAgentRuntime({ cwd: "/path/to/project" });
const session = await runtime.createSession();

session.subscribe((event) => {
  if (event.type === "text_delta") process.stdout.write(event.text);
  if (event.type === "request_opened" && event.request.kind === "permission") {
    // Ask the user, then answer:
    session.respond(event.request.id, { decision: "allow_once" });
  }
});

const result = await session.send("Explain the build setup in this repository.");
console.log("\nstopped:", result.reason);

await runtime.dispose();
```

Requires Node.js 22 or newer. The package is ESM-only. Message types in the declarations come from `@anthropic-ai/sdk`; install it as a dev dependency if you type-check with `skipLibCheck` off.

## Concepts

| Object | Scope | Responsibility |
| --- | --- | --- |
| `AgentRuntime` | One workspace | Bootstraps the workspace (trust, `.env`, skills, agents, output styles, commands, plugins, sandbox, execution settings), starts MCP and plugin services, opens and lists sessions |
| `AgentSession` | One conversation | Runs turns, publishes events, holds pending interaction requests, writes the transcript, runs plan follow-ups, wakes up for background results |

A **turn** is one input and all the work that follows it: model requests, tool calls, and confirmations. `send()` resolves when the turn ends, including follow-up turns the session runs on its own after a plan decision.

### Process model

A process can run **several runtimes at once**, for different workspaces, Agents, or both. Each runtime holds its own environment, settings layers, and execution settings:

- **Environment.** `env` settings and a trusted workspace `.env` are applied to a copy of the process environment that belongs to the runtime. `process.env` is not modified: model profiles (`${VAR}` references, API key helpers), Bash and PowerShell commands, hooks, MCP and LSP servers, plugin `git` calls, and the sandbox read the runtime's copy. Credential protection is unchanged: project settings and `.env` cannot replace a credential the parent process supplies. Before this change a runtime wrote these values into `process.env` and restored them on `dispose()`; code that read them from `process.env` reads them from its own configuration now.
- **Settings and execution.** The command-line settings layer (`flagSettings`), `additionalDirectories`, the session persistence switch (`cleanupPeriodDays: 0`), API clients, and the active Agent team belong to the runtime.
- **Trust.** `trust: "session"` trusts the workspace for that runtime only. Another runtime, even one for the same directory, uses the saved trust decision. Trust granted before any runtime starts (the command line's `--trust-project-config`) applies to the runtimes started afterwards.
- **Sandbox.** The OS sandbox is shared by the process. Commands from different runtimes take turns preparing it, and each command runs with its own runtime's sandbox settings.

`dispose()` closes one runtime and leaves the others running. Code that calls internal modules without a runtime reaches the runtime only while exactly one is running; with several it uses the process defaults. `runtime_active` is no longer thrown.

Each runtime owns its skills, sub-agents, commands, output styles, plugins, tool registry, MCP connections and reconnect tasks, plugin LSP clients, and Hook/settings snapshots. A runtime can hold **several sessions at once**: they share those workspace resources, while keeping conversation state (file checkpoints, plan file, background notifications, `/think` and `/effort`, task mode, progress of running tools) separate. `reload()` updates the shared registries. Background work and transport callbacks retain their runtime.

Await `dispose()` before creating another runtime. It closes sessions, cancels pending connections and reconnects, stops MCP/LSP services, and releases registry state. Concurrent or repeated calls join the same cleanup. Creation failures also release the resources already initialized; a late connection or plugin refresh cannot refill a disposed runtime or change its successor.

Only one session in a process can lead an Agent Team at a time.

## Runtime

```ts
const runtime = await createAgentRuntime({
  cwd,                       // absolute workspace path
  trust: "persisted",        // or "session": trust this workspace for this runtime only
  flagSettings: { model: "sonnet" }, // command-line settings layer of this runtime; omit to start from the process's
  pluginDirs: [],            // extra plugin directories
  services: { mcpServers: true, wait: true }, // or false, then call runtime.startServices()
  logger: { warn, error },   // startup warnings; defaults to the console
  harness: { name: "reviewer" }, // the Agent sessions use, or { spec }, { session }, or a defineHarness() definition; default: the workspace's default Agent
  tools: [lookupTicket],     // tools from defineTool(); see Custom tools
  promptSections: [policy],  // see Prompt sections and context sources
  contextSources: [ticket],
  compaction: recentPrompts, // a strategy from defineCompactionStrategy(); see Custom compaction
  permissionSteps: [noPush], // steps from definePermissionStep(); see Custom permission steps
  hooks: [usage],            // hooks from defineHook(); see Lifecycle hooks
});
```

`runtime.report` tells you whether the workspace is trusted, which project configuration an untrusted workspace ignored, how many project credential overrides were ignored, and why the sandbox is unavailable, if it is.

| Method | Purpose |
| --- | --- |
| `createSession(options?)` | Start a new conversation |
| `resumeSession(sessionId?, options?)` | Reopen a saved conversation; without an id, the most recent one. It runs with this runtime's Agent; `session.harnessCheck` compares that with the Agent it last ran with (see [Sessions and Agents](#sessions-and-agents)) |
| `listSessions(options?)` / `readSession(id)` | Saved conversations of the workspace, without opening them; `options` is `{ limit?, includeArchived? }` or a limit. Archived sessions are listed only with `includeArchived: true`. Summaries carry the first prompt the user typed, the title, if set, with `titleSource` (`user` or `generated`), `archived`, and the Agent the session last ran with (`harness: { name, hash? }`, experimental) |
| `renameSession(id, title)` | Set a saved session's title; an empty title clears it. A title the user set is never replaced by a generated one |
| `readSessionHistory(id)` | Read earlier compacted turns for display. Returns `segments` in chronological order and `revertedToolUses` for those segments. Prepend them to the active conversation for display only. A clear starts a new history and a rewind replaces the affected segment. Retained recent messages are shown once. User attachments remain available, while inline tool media and opaque reasoning payloads are omitted. These messages have no live checkpoints and must never be passed back to the model. |
| `archiveSession(id, archived?)` | Archive a saved session, or with `false` bring it back. It keeps its transcript and can still be read, resumed, and opened |
| `subscribeSessions(listener)` | Called with `{ type: "session_updated", session }` after this runtime renamed, archived, brought back, or titled a saved session. Returns the function that stops listening |
| `forkSession(id, { title?, fromMessage? })` | Copy a saved conversation into a new session. With `fromMessage`, a checkpoint id from `listCheckpoints()`, the copy ends just before that prompt. The copy keeps the file checkpoints of the turns it holds; the files on disk are not touched |
| `deleteSession(id)` | Delete a saved session's transcript, title, file checkpoints, and task list; close it first |
| `getSession(id)` / `listOpenSessions()` | Sessions currently open |
| `getCapabilities()` | Built-in commands, invocable skills, user commands, sub-agent types, output style; skills and sub-agent types the Agent leaves out are not listed |
| `resolveModel()` | The model a session uses when none is given |
| `startServices(options?)` | Connect MCP servers and plugin services |
| `connectMcpServers(servers)` | Connect more MCP servers, such as the ones an editor supplies; a name that is already configured keeps its server, and a server the Agent's `mcpServers` lists leave out is not started; both are returned in `skipped` |
| `hasModelCredentials(model?)` | Whether requests for the model have an API key, an auth header, or a custom endpoint |
| `readConfig()` | Settings sources, effective values with their source and reload policy, and model profiles; inline secrets come back as `[redacted]`, `${VAR}` references as written |
| `writeConfig(scope, key, value)` | Set or (with `null`) delete one key in user, project, or local settings, after validation; open sessions pick up permission rules right away |
| `setWorkspaceTrust(trusted)` | Save or revoke trust for the workspace; it applies to the next runtime |
| `checkModel(model)`, `listModels(model)` | Send a one-token request through a model handle; list the models its provider offers |
| `discoverModels(connection, signal?)` | List models from a `ModelConnection` before saving. Returns a `DiscoveryResult` including provider declarations. |
| `probeModel(profile, signal?)` | Check one `ProbeProfile` with up to three billable calls. Returns a `ModelProbeResult`. No tools run. |
| `modelMetadata(profile)` | Resolve `EffectiveModelMetadata` locally, including sources and conflicts. |
| `saveModels(options)` | Apply a reviewed `SaveModelsOptions` batch in one scope and return the saved IDs. See [model setup](./model-profiles.md#model-setup). |
| `getInventory({ harness? })` | Everything the runtime has loaded, see [Inventory](#inventory) |
| `getHarness({ name?, spec? })` / `diffHarness(a, b, { prompt? })` | Resolve an Agent; compare two, and with a prompt the first request each sends; see [Agents](#agents). Experimental |
| `reload()` | Reload skills, commands, sub-agents, output styles, and plugins from disk. Open sessions use the new set from their next turn; returns the registry sizes, plugin MCP servers started and stopped, and plugin errors |
| `approveMcpServer(name, approved, scope?)` | Approve or reject a server from the project's `.mcp.json`. The decision is saved in `enabledMcpjsonServers` or `disabledMcpjsonServers` of `scope` (default `local`); an approved server connects right away, a rejected one stops. Rejects with `untrusted` in an untrusted workspace |
| `reconnectMcpServer(name)` | Drop a registered MCP server's connection and connect again; returns the status, the error if it failed, and the tool count |
| `listPlugins()` | Installed plugins (version, whether enabled and in which scope, components, whether their hooks and servers may run here, warnings), what the registered marketplaces offer, the marketplaces, and plugin load errors |
| `previewPlugin(pluginId)` | Fetch and validate `name@marketplace` without installing it: version, components, whether it runs local processes (hooks, MCP, LSP), warnings, errors, and a content `fingerprint` |
| `mutatePlugin(action)` | `install` and `update` (with the confirmed preview's `fingerprint` as `expectedFingerprint` and `confirmedExecutableComponents: true`), `enable`, `disable`, `uninstall` (`keepData?`) in `user`, `project`, or `local` scope, and `marketplace-add` (local path, Git URL, or `owner/repo`), `marketplace-update`, `marketplace-remove`. Registries reload right away and open sessions use the change from their next turn; returns the new `listPlugins()` view. Content that changed since the preview fails with `plugin`; the `project` and `local` scopes fail with `untrusted` in an untrusted workspace, except `uninstall` |
| `dispose()` | Close sessions, cancel pending connections and reconnects, stop MCP/LSP services, and release the runtime |

### Inventory

`getInventory()` returns one list per kind: `skills`, `commands`, `agents`, `outputStyles`, `mcpServers`, `plugins`, `hooks`, `rules` (AGENT.md and AGENTS.md files and the memory index), `tools`, `promptSections`, `contextSources`, and (experimental) `permissionSteps`, see [Custom permission steps](#custom-permission-steps). Every item has:

| Field | Meaning |
| --- | --- |
| `id` | Unique within its list |
| `kind`, `name` | What it is |
| `source` | `built-in`, `user`, `project`, `local`, `flag`, `policy`, `plugin`, or `sdk` (a tool from `createAgentRuntime({ tools })`); `pluginId` names the plugin |
| `path` | The file that defines it, when there is one |
| `enabled` | Whether sessions use it: listed to the model, connected, loaded, or run |
| `reason` | Why it is off or limited, such as an untrusted workspace, `agentMdExcludes`, or hooks turned off |

Items that occupy context carry token counts as `{ value, estimated }`: a skill's line in the skill list and its body, a sub-agent's line, an output style's prompt, a rule file, a tool's schema. Counts come from character lengths, so `estimated` is `true`. MCP servers report `status` (`connected`, `pending`, `failed`, `disabled`, `awaiting_approval`, `rejected`, or `ignored` in an untrusted workspace), their tools, and the error when connecting failed; a server the Agent's `mcpServers` lists leave out is `disabled` with the reason. Tools report whether ToolSearch defers them for the runtime's model, and a tool the Agent's `tools` lists leave out has `enabled: false` with the reason (see [Tools and MCP servers](./configuration.md#tools-and-mcp-servers)), and so do skills and sub-agents its `skills` and `agents` lists leave out (see [Skills and sub-agents](./configuration.md#skills-and-sub-agents)). Project configuration an untrusted workspace ignores still appears, disabled, with the reason.

`promptSections` lists the sections of the system prompt in order: the static `identity` and `instructions` (`block: "static"`), the built-in dynamic sections, and the sections the Agent adds (`source: "user"`, since Agents live in the user settings file). A section `prompt.sections` turns off has `enabled: false` with the reason. `text` is the identity and instructions text (the Agent's, or the built-in one) and the text of a section the Agent replaces or adds; the other sections depend on the session and carry none. `file` is the file that text is read from, `after` the section an added or moved one follows, and `specKey` the Agent setting that controls it. `contextSources` lists where dynamic context comes from (`agent_md`, `memory`, `environment`, `git_status`, `skills`, `agents`), each with its `specKey` (`context.agentMd`, …) and `enabled: false` when the Agent turns it off.

Experimental: `getInventory({ harness: { name } })` (or `{ spec }`) lists everything as that Agent has it, for a frontend that shows or edits an Agent this runtime does not run. Nothing about the runtime or its sessions changes. MCP servers are the ones this process started: a running server that Agent leaves out has `enabled: false` with the reason, and a configured server it keeps that this process did not start has status `disabled` and a reason that says so. An Agent that does not resolve rejects with `harness`.

### Agents

`createAgentRuntime({ harness })` selects the Agent this runtime's sessions use: `{ name }` from the `harnesses` key of the user settings file, `{ spec }`, a spec object resolved over its `extends`, or `{ session }`, the Agent a saved session last ran with (see [Sessions and Agents](#sessions-and-agents)); without it, the workspace's default Agent (see [Agent management](#agent-management)), then `default`. Every Agent setting the sessions read comes from that Agent. A selection that does not resolve (unknown name, invalid spec, broken `extends`) rejects with code `harness`; passing more than one of `name`, `spec`, and `session` rejects with `invalid_argument`. Keys the Agent sets that this version does not apply yet go to the `logger` as warnings.

`getHarness()` returns the Agent this runtime's sessions use, with the settings files as they are now and the environment variables as they were when the runtime started; `{ name }` resolves an Agent from the `harnesses` key of the user settings file, and `{ spec }` resolves a spec object over its `extends` (see [Agent specs](./configuration.md#agent-specs-harnesses)). The result has the Agent `name`, the `chain` of specs applied over the built-in default, a `hash` of all values, `issues` (unknown names, `extends` cycles, invalid specs, keys this version does not apply yet), and `values`: for each key such as `model.main` or `permissions.deny`, the `value`, the layer it came from (`source`: `built-in`, `user`, `harness`, `project`, `local`, `environment`, `flag`, `policy`) with a `detail` such as the settings key, whether this version `applied` it, every accepted `contribution`, the `ignored` values with a `reason`, and `overridesHarness` when a project or local setting replaced the Agent's value. `diffHarness(a, b)` lists the keys whose values differ.

`diffHarness(a, b, { prompt })` also compares what the model would receive: for each Agent it runs the prompt as the first turn of a temporary session and stops where the first request would go out, then compares the two requests component by component (`request`). Nothing is sent to a provider, no tool or hook runs, and nothing is saved; the runtime's open sessions keep their Agent. The turn takes the path a real one does, so a `/skill` prompt renders with the skill's instructions, and the request is the one the provider would get: the same system prompt sections, tool schemas after ToolSearch shaping, and messages. MCP tools are those of the servers the runtime connected; a server an Agent leaves out drops out of its rendering. Rendering needs no model profile: with none configured, each side's `model` is `(no model profile)` and `protocol` is `anthropic`, the shape the requests take.

```ts
const { request } = await runtime.diffHarness({}, { name: "reviewer" }, { prompt: "Review the change in src/app.ts" });
for (const c of request!.components) console.log(c.change, c.id, c.tokens);
```

`request.a` and `request.b` give each side's Agent, `protocol`, `model`, request `params`, the tokens of the system prompt, tools, and messages with their `total`, and the number of components. `request.params` lists the model, protocol, and parameters that differ. `request.components` lists the components that differ, prompt sections first (`prompt_section:*`, `prompt:*`), then context sources (`rule:*`, `skill:*`, `agent:*`), tools (`tool:*`), and messages by source (`message:*`), each in request order: `change` is `added`, `removed`, or `changed`; `a` and `b` hold the `bytes`, `tokens`, and `hash` of each side's text; `tokens` is the difference; a changed component has the `lines` only one side has (`-` for `a`, `+` for `b`; a tool's schema is compared one JSON key per line). `unchanged` counts the components both carry with the same text. Tokens are estimated from each component's text (`estimated: true`), so the same text has the same figure on both sides, the listed differences add up to the difference of the totals, and the result is the same on every run with the same files. A prompt that runs a local command (`/help`) rejects with `invalid_argument`, and an Agent that does not resolve with `harness`.

`getHarness({ name })` and `getHarness({ spec })` resolve other Agents for comparison; they do not change what the runtime's sessions use. When the workspace's default Agent chose the runtime's Agent, the result has `selectedBy: { source: "local", path }`; when a saved session did, `selectedBy: { source: "session", sessionId }`.

### Sessions and Agents

Experimental. A runtime runs one Agent, and every session it opens runs with that Agent. A saved session records the Agent it ran with: its name, the `hash` of its resolved settings, and a digest of each setting. `listSessions()`, `readSession()`, and `forkSession()` return the name and hash as `summary.harness`; sessions saved before Agents were recorded read as `{ name: "default" }`. A fork keeps the Agent of its source.

To reopen a session with the Agent it last ran with, start the runtime for it, as `eagent --resume` does:

```ts
const runtime = await createAgentRuntime({ cwd, harness: { session: sessionId } }); // or { session: true } for the latest
const session = await runtime.resumeSession(sessionId);
if (session.harnessCheck?.message) console.warn(session.harnessCheck.message);
```

`{ session }` selects the session's Agent by name, `default` for a session saved before Agents were recorded (the workspace's default Agent does not apply). When that Agent no longer exists, or was a spec passed directly, the runtime runs `default` and warns through the `logger`. When it exists but does not resolve, creation rejects with `harness`. A session that cannot be read selects nothing, so `resumeSession()` reports the error.

`resumeSession()` sets `session.harnessCheck` (null for new sessions):

| Field | Meaning |
| --- | --- |
| `recorded` | `{ name, hash? }`: the Agent the session last ran with |
| `current` | `{ name, hash }`: the runtime's Agent, which the session runs with now |
| `status` | `same`; `changed` (the same Agent, with the settings listed in `changed` resolving to other values; settings a newer version added do not count); `deleted` (the recorded Agent no longer exists); `other` (the runtime runs another Agent) |
| `changed` | With `changed`, the setting keys, such as `model.main` or `permissions.deny` |
| `message` | A sentence for the user, absent with `same` |

When the Agent or its settings differ from the record, or there was no record, the session records the Agent it now runs with (unless it was opened with `persist: false`), so the next resume compares with that. `/resume` inside a session does the same and reports the check in its notice. The record is an extra field of the transcript's first record type, so earlier versions read the session and ignore it.

### Agent management

These functions create, edit, rename, delete, export, and import the Agents in `harnesses`, and set the workspace's default Agent. They work with or without a runtime, so a change to the Agent of the runtime in the same process reloads it.

```ts
import { listHarnesses, writeHarness, setProjectHarness } from "eagent/sdk";

await writeHarness("reviewer", { description: "Reviews code", tools: { exclude: ["Write", "Edit"] } });
await setProjectHarness("reviewer", { cwd }); // runtimes started in cwd now use it
const { harnesses, projectDefault } = await listHarnesses({ cwd });
```

| Function | Purpose |
| --- | --- |
| `listHarnesses({ cwd? })` | The built-in Agents and those in `harnesses`, each with `builtIn`, `defined` (has an entry; for `default`, whether you changed it), `description`, `extends`, `dependents` (Agents that extend it), `projectDefault`, and `errors`; the workspace's `projectDefault` (`name`, `path`, `applied`, `reason`); the settings file `path` |
| `readHarness(name)` | The stored `spec` (`{}` for an unchanged built-in) with the same fields. Unknown names reject with `not_found` |
| `writeHarness(name, spec)` | Create or replace an Agent. Returns the stored `spec`, `created`, `affected`, and `reloaded` |
| `deleteHarness(name)` | Delete an Agent; `default` goes back to the built-in. An Agent others extend rejects with `harness` |
| `renameHarness(from, to, { cwd? })` | Rename an Agent; the Agents that extend it and the workspace's default Agent follow (`updatedExtends`, `updatedProjectDefault`) |
| `exportHarness(name)` | `{ format: "easy-agent-harness", version: 1, name, spec }` |
| `previewHarnessImport(data, { cwd? })` | What an export would do in the workspace, and the `fingerprint` that confirms it |
| `importHarness(data, { fingerprint, name?, replace? })` | Write an export into `harnesses` |
| `setProjectHarness(name \| null, { cwd? })` | Set the workspace's default Agent, or go back to `default` with `null` |
| `writeHarnessPrompt(name, text)` | Write identity or prompt-section text to `~/.easy-agent/prompts/<name>` and return `{ file, path }`; put `file` (`prompts/<name>`) in a spec's `{ "file": ... }`. `name` ends in `.md` and has no directories; text up to 256 KiB. Agents that already reference the file use the new text from their next request |

- **Writes.** Each change is one locked read-modify-write of the user settings file: only the `harnesses` key changes, concurrent writers (other processes too) keep each other's Agents, and the file is replaced atomically. Before writing, every Agent is resolved against the new definitions; when the change would give one an error it did not have (an invalid spec, an `extends` that names no Agent or forms a cycle, an unreadable `file`), it rejects with `harness` and the file stays as it was. Agents that were already broken do not block other writes. Specs have no credential fields, and the functions return nothing else from the file.
- **`default`.** `writeHarness("default", spec)` writes `harnesses.default` with only what differs from the built-in default and the top-level user settings; a spec without differences removes the entry, and so does `deleteHarness("default")`. It cannot extend another Agent.
- **Reloading.** `affected` lists the Agent and every Agent that extends it (for `default`, every Agent). When the runtime in this process uses one of them (its Agent or one it extends), it resolves its Agent again and reloads the permission rules of its open sessions, and `reloaded` is `true`; other runtimes pick the change up before their next model request. Servers an Agent's `mcpServers` lists choose are started at startup, so restart for those. A frontend that runs one process per Agent restarts or reloads only the processes whose Agent is in `affected`.
- **Export and import.** An export holds every value along the Agent's `extends` chain (the changes to `default` included), with `file` references replaced by their text, so it resolves the same on another machine. `previewHarnessImport` lists the built-in tools and the workspace's configured MCP servers the Agent keeps, the permission mode it runs in, the `allow`, `ask`, and `deny` rules it adds, every key it sets, and the errors that would make the import fail; show this to the user. `importHarness` needs the preview's `fingerprint` and rejects content that differs from it, an existing name without `replace`, and a spec that reads a `file` (an import carries its text inline).
- **The workspace's default Agent** is `harness` in `<cwd>/.easy-agent/settings.local.json`, which is personal and not committed. `setProjectHarness` needs a trusted workspace (`untrusted` otherwise) and an Agent that resolves. A runtime started without `harness` uses it and keeps it until it stops. When it names an Agent that no longer exists, the runtime warns and uses `default`; when that Agent does not resolve, startup rejects with `harness`. The key is ignored with a warning in an untrusted workspace and in every other settings file.

Errors carry the SDK codes `not_found`, `invalid_argument`, `harness`, and `untrusted`. RPC offers the same operations as `harness/*` methods.

### Custom tools

`defineTool()` describes a tool your code implements, and `createAgentRuntime({ tools })` adds it to that runtime. The model calls it like a built-in tool. A complete program is in [examples/custom-tool.mjs](../examples/custom-tool.mjs).

```ts
import { createAgentRuntime, defineTool } from "eagent/sdk";

const lookupTicket = defineTool<{ id: string }>({
  name: "LookupTicket",
  description: "Read a ticket from the issue tracker.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  capabilities: { network: true },
  readOnly: true,
  async call(input, context) {
    return await fetchTicket(input.id, context.signal);
  },
});

const runtime = await createAgentRuntime({ cwd, tools: [lookupTicket] });
```

| Field | Meaning |
| --- | --- |
| `name` | Starts with a letter; letters, digits, `_`, `-`; at most 64 characters. Names starting with `mcp__` belong to MCP tools |
| `description` | What the model reads to decide when to call the tool |
| `inputSchema` | A JSON Schema with `type: "object"`. Input that does not match is rejected before the permission check and before `call` |
| `capabilities` | Required. What the tool touches: `reads` and `writes` (`"workspace"` or `"any"`), `exec: "shell"` with `commandSyntax: "posix"`, `network` (`true`, or `{ urlKey }` / `{ domainKey }` for per-domain rules), `alwaysAsk`, `planModeAllowed`, and `targets` (`pathKeys`, `commandKey`, `urlKey`, `domainKey`, `ruleTargetKey`), which name the input fields that hold the call's targets. `{}` declares a tool that touches nothing. `coordination` and `hints` are reserved |
| `render` | A kind (`"generic"`, `"terminal"`, `"diff"`, `"read"`, `"search"`, `"web"`) or `{ kind, summaryKey }`; see [Events](#events). Default `generic` |
| `readOnly` | The tool has no side effects, so calls run without confirmation. It cannot declare `writes` or `exec`. Default `false`: every call asks unless a rule allows it |
| `concurrencySafe` | `true`, or a function of the input: calls in one model reply may run at the same time as other such calls. Default `false` |
| `deferLoading`, `searchHint` | With ToolSearch on, the schema is sent only after the model searches for the tool; the hint adds words the search matches |
| `maxResultChars` | Text results are cut to this length. Default 100,000; the Agent's `tools.config.<name>.maxResultChars` overrides it |
| `call(input, context)` | Returns text, or `{ content, isError? }` where `content` is text or an array of text and base64 image blocks. A thrown error becomes an error result carrying its message |

`defineTool` rejects an invalid definition with code `tool` and lists every problem. An input field named by `targets`, `network`, or `render.summaryKey` must be a property of `inputSchema`. The declaration is copied; the returned handle is read-only and does not carry the function.

`context` holds only these fields:

| Field | Meaning |
| --- | --- |
| `cwd` | Workspace directory of the session that makes the call |
| `signal` | Aborted when the turn is interrupted or the runtime is disposed. Pass it to whatever the tool waits on. A call still running when it fires ends with an error result, and what the function returns afterwards is dropped |
| `sessionId`, `toolUseId` | The calling session (a sub-agent has its own id) and this call; `tool_started` and `tool_completed` carry the same `toolUseId` |
| `services.logger` | `warn(message)` and `error(message)` on the runtime's logger |
| `services.resolveWorkspacePath(path)` | The absolute path with symbolic links resolved; rejects when it is outside the directories the built-in file tools may touch. The file may not exist yet |

`input` is a copy, so changing it does not change the conversation.

How a defined tool takes part in a session:

- **Selection.** The Agent's `tools.include` and `tools.exclude` select it by name, and `tools.config.<name>` applies. A tool the Agent leaves out is not sent to the model, and a call to it is refused.
- **Permissions.** The declaration goes through the same permission steps as a built-in tool with the same declaration: deny and allow rules (`Name`, and `Name(pattern)` for a command, domain, or `ruleTargetKey` target), Plan Mode (refused unless `planModeAllowed` permits it), Auto Mode, and the confirmation request, which carries the tool's `render`. A denied call never reaches `call`.
- **Sandbox.** `call` is not sandboxed. Sandbox auto-allow applies only to commands the built-in shell executor runs, so it never applies to a defined tool. Rules for a tool that declares file `targets.pathKeys` add to the sandbox profile of Bash commands as `Read`, `Write`, and `Edit` rules do.
- **Names.** A name that a built-in tool or another tool in the list already has, in any letter case, fails `createAgentRuntime` with code `tool`. So does a value `defineTool()` did not return. Nothing is replaced, and no runtime is left behind.
- **Source.** `getInventory().tools`, `/harness`, and the context breakdown list it with `source: "sdk"`; request records carry it as `tool:<name>`.

Trust boundary: the function runs in your Node process with your process's rights. The capability declaration decides how calls are scheduled and which permission checks they get. It does not confine the function, and Easy Agent cannot verify that the function does only what it declares. File changes a defined tool makes are not recorded for `/rewind`.

### Prompt sections and context sources

`definePromptSection()` and `defineContextSource()` add text your code produces to the system prompt; `createAgentRuntime({ promptSections, contextSources })` gives them to that runtime. A prompt section is instruction text. A context source is content the session should know about, shown under its title (`Current ticket:` and the content on the next line). A complete program is in [examples/prompt-context.mjs](../examples/prompt-context.mjs).

```ts
import { createAgentRuntime, defineContextSource, definePromptSection } from "eagent/sdk";

const releasePolicy = definePromptSection({
  name: "release_policy",
  after: "environment",
  text: "Release only from the main branch.",
});

const currentTicket = defineContextSource({
  name: "ticket",
  title: "Current ticket",
  evaluation: "turn",
  maxChars: 2_000,
  async load(context) {
    return await fetchTicketSummary(context.signal);
  },
});

const runtime = await createAgentRuntime({ cwd, promptSections: [releasePolicy], contextSources: [currentTicket] });
```

| Field | Meaning |
| --- | --- |
| `name` | Starts with a letter; letters, digits, `_`, `-`; at most 64 characters. Built-in section and context source names (`identity`, `instructions`, `environment`, `agent_md`, `git_status`, …) are reserved in any letter case |
| `title`, `description` | How `/context`, the inventory, and context updates label it, and what it holds. Default title: the name |
| `text` (section) | Fixed text, or a function of the context that returns text |
| `load(context)` (source) | Returns the content |
| `after` | The section it follows: `instructions` (first in the dynamic block), a built-in dynamic section (`output_style`, `language`, `environment`, `agent_md`, `memory`, `session_instructions`, `skills`, `agents`, `team`), or another section or source given to the same runtime. Several behind one section keep the order given. Without `after` it goes after the built-in sections |
| `evaluation` | `"session"` (default): evaluated when a session's prompt is built. `"turn"`: evaluated at the start of every turn. Fixed text is always `"session"` |
| `maxChars` | Characters the text (for a source, its content) may hold. Default 4,000, at most 200,000. Longer text is cut and ends with a line that says so |
| `timeoutMs` | How long one evaluation may take. Default 5,000, at most 60,000 |

The function receives `cwd`, `sessionId`, `signal`, `evaluation`, and `rendering` (true while `diffHarness` renders a request without sending it). It returns text, or `null`/`undefined` to leave the section out this time. `signal` is aborted when the turn is interrupted, the time limit passes, or the runtime is disposed.

Behavior:

- **Errors.** `definePromptSection` and `defineContextSource` reject an invalid definition with code `prompt` and list every problem. `createAgentRuntime` fails with code `prompt` for a value they did not return, a name given twice (prompt sections and context sources share names), an `after` that names no section, and an `after` cycle; nothing is registered and no runtime is left behind.
- **Failures.** A function that throws, returns something other than text, or runs past `timeoutMs` leaves its section out of that prompt, and the runtime logger gets a warning. Text over `maxChars` is cut to it, with a warning. The request never carries more than the limit, and nothing a section returns changes permissions, tools, or the Agent's settings.
- **Cancellation.** An interrupt while sections are evaluated aborts their signal and ends the turn before any request is sent. The next turn evaluates again.
- **Caching.** A `session` section is part of the system prompt, which stays the same for the session so the provider can reuse its cached prefix. It is evaluated again only when the prompt is built again: after `/clear`, compaction, a resume, or a change to the Agent's composition settings. A `turn` section is evaluated every turn; when its text changes, the new text reaches the model as a context update at the end of the conversation and the system prompt stays as it was, so the cached prefix stays valid, as for other context that changes during a session. The updates add to the conversation, so keep per-turn text short and stable.
- **The Agent.** `prompt.sections` applies to these by name as to built-in sections: `false` leaves one out (it is not evaluated), `{ text }` or `{ file }` replaces its text (it is not evaluated), and `{ after }` moves it.
- **Where it shows.** Request records carry the text as `prompt_section:<name>` or `context_source:<name>`; `/context` and `getContext()` list it under the system prompt with its title and `source: "sdk"`; `getInventory()` lists it in `promptSections` or `contextSources` with `source: "sdk"`, its `after`, `evaluation`, and `maxChars`; `/harness` lists it on an `sdk:` line; `diffHarness(a, b, { prompt })` compares its text. None of these evaluates a section: before a session's first turn, its sections are empty in the context estimate.

Trust boundary: the functions run in your Node process with your process's rights, before each request they apply to. Easy Agent limits what reaches the request, not what the function does.

### Custom compaction

`defineCompactionStrategy()` describes how your code shortens a conversation, and `createAgentRuntime({ compaction })` makes every session of that runtime use it in place of the built-in summary request: automatic compaction at the threshold, `/compact`, and compaction after the model rejects a request as too long. A complete program is in [examples/custom-compaction.mjs](../examples/custom-compaction.mjs).

```ts
import { defineCompactionStrategy } from "eagent/sdk";

const recentPrompts = defineCompactionStrategy({
  id: "recent-prompts",
  description: "Lists earlier prompts and keeps the last exchange.",
  async compact({ messages, trigger, instructions, budget, signal, estimateTokens }) {
    const start = lastPromptIndex(messages);
    return {
      summary: `Earlier prompts: ${listPrompts(messages.slice(0, start))}`,
      messages: messages.slice(start),
    };
  },
});
```

`defineCompactionStrategy` rejects an invalid definition with code `compaction` and lists every problem. An `id` starts with a letter and has at most 64 letters, digits, `_`, or `-`; `summary` names the built-in strategy and is reserved. The returned handle is read-only and does not carry the function. A value `defineCompactionStrategy()` did not return fails `createAgentRuntime` with code `compaction`. A runtime without `compaction` uses the built-in summary, and its requests are the same as before.

`compact` receives a read-only context:

| Field | Meaning |
| --- | --- |
| `messages` | The conversation, after old tool results were cleared. A copy: changing it does not change the session |
| `trigger` | `auto` (the threshold before a turn), `manual` (`/compact`), or `reactive` (after a prompt-too-long error) |
| `instructions` | The text after `/compact`, if any |
| `budget` | `tokens` (estimate of the conversation with the system prompt), `systemPromptTokens`, `maxTokens` (the auto-compaction threshold the result must fit under), `contextWindow`, and `keepRecentMessages` |
| `signal` | Aborted when the turn is interrupted or the runtime is disposed |
| `cwd` | Workspace directory of the session |
| `estimateTokens(messages)` | The estimate the budget uses |

It returns `{ summary, messages, usage? }`. The session's conversation becomes a message holding `summary`, the compaction boundary marker, and then `messages`, as with the built-in summary. `usage` reports model tokens the strategy spent itself. Before the conversation changes, the result is checked:

- `summary` is non-empty text, and the object has no other fields.
- Each message has role `user` or `assistant` and non-empty content of plain data. Block types are text or ones the conversation already contains.
- Each `tool_use` is in an assistant message with an id used once, and has its `tool_result` in the next message; each `tool_result` has its `tool_use` in the message before.
- When the conversation ends with a user message (the pending prompt, for `reactive`), the result ends with that message unchanged.
- The result, estimated with `estimateTokens` and with the system prompt, is at most `budget.maxTokens`.

An invalid result, a thrown error, and a cancellation leave the conversation as it was, with an error that names the strategy, for example `Compaction strategy "recent-prompts" returned an invalid result: messages[0] has a tool_result for "toolu_1" without its tool_use in the message before. The conversation is unchanged.` `/compact` reports it as command output (`info` when cancelled). Before a turn, the turn fails with it before anything is sent, as it does when the built-in summary request fails. After a prompt-too-long error, the turn ends with the original error. An interrupt aborts `signal` and ends compaction at once, even when the strategy ignores the signal; what it returns afterwards is dropped.

The Agent's `compaction` settings still apply: `compaction.auto: false` turns off automatic and reactive compaction (`/compact` still calls the strategy), `autoThreshold` and `contextWindow` set when it runs and the budget, and `microcompact` clears old tool results before the strategy sees them. An empty conversation is not compacted. The `compacted` event carries `strategy`: `{ id, trigger, tokensBefore, tokensAfter, durationMs, usage? }`; the debug log (`compact` category) records each run with its outcome.

Trust boundary: the function runs in your Node process with your process's rights, like a defined tool. Requests it makes do not go through the session's model profiles, roles, or request records.

### Custom permission steps

`definePermissionStep()` adds a decision of your own to the permission check every tool call goes through, and `createAgentRuntime({ permissionSteps })` installs it in that runtime. A complete program is in [examples/permission-step.mjs](../examples/permission-step.mjs).

```ts
import { createAgentRuntime, definePermissionStep } from "eagent/sdk";

const noPush = definePermissionStep({
  id: "no-push",
  description: "Never push from this agent.",
  before: "deny-rules",
  decide(call) {
    if (call.targets.command?.startsWith("git push")) return { behavior: "deny", reason: "pushing is off here" };
    // Nothing returned: the next step decides.
  },
});

const runtime = await createAgentRuntime({ cwd, permissionSteps: [noPush] });
```

| Field | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits, and `-`, starting with a letter; at most 64 characters; not the name of a built-in step |
| `description` | One line the inventory shows |
| `before`, `after`, `replace` | Exactly one. `before`/`after` name a built-in step or a custom step listed earlier in `permissionSteps`; `replace` names one of the built-in steps that only decide what is otherwise allowed or asked: `read-only`, `allow-rules`, `safe-allow-rules`, `auto-classifier`, `dangerous-shell`, `default-ask` |
| `timeoutMs` | How long `decide` may take. Default 10,000; at most 120,000 |
| `decide(call, context)` | Returns `"allow"`, `"ask"`, `"deny"`, `{ behavior, reason? }`, or nothing to leave the call to the next step. May be async |

The built-in checks begin with `network-domain` and `shell-deny-rules`. Explicit deny rules prevail in every mode. Each mode then uses its own sequence.

| Mode | Permission steps |
| --- | --- |
| `default` | `coordination`, `always-ask`, `read-only`, `deny-rules`, `allow-rules`, `sandbox-auto-allow`, `dangerous-shell`, `default-ask` |
| `plan` | `coordination`, `plan-mode` |
| `auto` | `coordination`, `always-ask`, `deny-rules`, `shell-hard-deny`, `read-only`, `safe-allow-rules`, `auto-classifier` |
| `yolo` | `deny-rules`, `shell-hard-deny`, `always-ask`, `coordination`, `read-only`, `yolo` |

A custom step runs in the modes that run its anchor. For example, `before: "network-domain"` runs first in every mode and `after: "plan-mode"` only in Plan Mode. Steps with the same anchor keep the order of the list. Every consulted step appears in `resolution.path`, and the deciding step appears in `resolution.step`.

`call` is a frozen copy: `toolName`, `input`, `mode`, `readOnly`, the declared `capabilities` (`reads`, `writes`, `exec`, `commandSyntax`, and whether it uses the `network`, always asks, or is a `coordination` tool), the `targets` read from the input (`paths`, `command`, `url`, `domain`, `ruleTarget`), `readOnlyCommand` for a parsed shell command, and the `summary` and `risk` a confirmation request would show. `context` has `cwd`, `sessionId` (a sub-agent's calls carry its own id), `toolUseId`, and `signal`, which aborts when the step's time runs out or the runtime is disposed. A step gets nothing else from the permission layer: no rules, no settings, no callbacks.

What a step can and cannot change:

- **A deny always stands**, wherever the step sits, and so does a deny that comes from a failure: a step that throws, rejects, times out, returns anything but the forms above, or is still running when the runtime is disposed denies the call. The reason says why, and the runtime's log gets a warning.
- **An allow or an ask never gets past these boundaries**, wherever the step sits: deny rules of the session and the settings (for a shell command, a deny rule matching any of its subcommands; for a fetch, a domain deny rule), Plan Mode (what Plan Mode denies stays denied, what it asks stays asked), and in Auto Mode the high-risk shell commands it never runs. The call gets the built-in decision instead.
- **An allow also becomes an ask** for a tool that always asks (such as `EnterPlanMode`), for a call that is not read-only in an untrusted workspace, and for a shell command that asks to run outside an enabled sandbox (`dangerouslyDisableSandbox`).
- **Sub-agents** go through the same steps, with the parent's rules and mode; a background sub-agent turns an ask into a deny, as it does for built-in decisions.
- **Without custom steps** the decisions are the built-in ones, unchanged.

`resolution` on the result of the permission check names the deciding step: `step` is the custom step's id with `source: "sdk"`, `path` lists every step consulted, custom ones included, and when a boundary overrode what the step returned, `boundary` gives its name (`deny-rules`, `plan-mode`, `shell-hard-deny`, `always-ask`, `workspace-trust`, or `sandbox`) and the behavior it overrode, with the deny rule in `rule` when one matched.

`definePermissionStep` rejects an invalid definition with code `permission_step` and lists every problem; a position that names a step that enforces a boundary (`deny-rules`, `plan-mode`, `sandbox-auto-allow`, …) cannot be replaced. `createAgentRuntime` rejects with the same code a value `definePermissionStep()` did not return, two steps with one id, two steps replacing the same built-in step, and a position naming no step or a custom step listed later; nothing is installed and no runtime is left behind. `getInventory().permissionSteps` and `/harness` show every step with its source and its index in each mode's order (`order.default`, `order.plan`, `order.auto`); a replaced built-in step has `enabled: false` and `replacedBy`.

Trust boundary: `decide` runs in your Node process as trusted code. Only an SDK caller can add steps; settings files, project configuration, and plugins cannot.

### Lifecycle hooks

`defineHook()` defines a function that observes one kind of event, and `createAgentRuntime({ hooks })` registers it with that runtime. Hooks run in your process; they are separate from the shell hooks in the settings files, which keep working as before. A complete program is in [examples/lifecycle-hook.mjs](../examples/lifecycle-hook.mjs).

```ts
import { createAgentRuntime, defineHook } from "eagent/sdk";

const usage = defineHook({
  id: "usage",
  event: "request.after",
  run(event) {
    metrics.record(event.sessionId, event.purpose, event.usage, event.durationMs);
  },
});

const runtime = await createAgentRuntime({ cwd, hooks: [usage] });
```

| Field | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits, and `-`, starting with a letter; at most 64 characters; unique among the runtime's hooks |
| `event` | One of the events below |
| `timeoutMs` | How long the runtime waits for `run`. Default 5,000; at most 60,000 |
| `run(event, context)` | Observes the event; may be async. `context.signal` aborts when the time runs out or the runtime is disposed |

Every event has `event`, `time`, `sessionId` (the SDK session whose work produced it; a sub-agent's and a background task's events carry their parent session), and `agent` (`{ id, type }`) when a sub-agent did the work.

| Event | When | Fields |
| --- | --- | --- |
| `request.before` | A model request goes out; once per attempt | `requestId`, `attempt` (1, then 2, … for retries of the same request), `purpose` (`main`, `subagent`, `compaction`, `classifier`, `webFetch`, `webSearch`), `protocol`, `model`, `request` (`system`, `tools`, `messages`, `params`, and for the Anthropic protocol the `body` sent; for other protocols the Anthropic shape before translation) |
| `request.after` | A request that went out finished: once per request, after its retries | `requestId`, `purpose`, `model`, `outcome` (`completed` or `failed`), `attempts`, `stopReason`, `usage`, `error` for a failed request (`aborted` when the turn was interrupted), `durationMs` |
| `permission.decided` | The permission check decided a tool call, before any confirmation request | `toolName`, `toolUseId`, `input`, `behavior` (`allow`, `ask`, `deny`), `reason`, `resolution` (see [Custom permission steps](#custom-permission-steps)). The user's answer to an `ask` comes as an interaction, see [Interaction requests](#interaction-requests) |
| `compaction.before` | A full compaction starts (automatic, `/compact`, or after a prompt-too-long error) | `trigger` (`auto`, `manual`, `reactive`), `messageCount`, `messages` |
| `compaction.after` | It finished | `trigger`, `outcome` (`compacted`, or `failed` with `error`: the conversation is unchanged), `messageCountBefore`, `messageCountAfter`, `summary`, `durationMs` |
| `session.end` | A session closed, also when `dispose()` closes it | — |

How hooks run:

- **Observation only.** The event is a frozen copy made when it happens. Changing it throws inside the hook, and a hook cannot change a request (the request that goes out is the same byte for byte with or without hooks), a permission decision, a compaction, or a turn's result. Hooks are not a way to approve or deny anything; use a permission step for that.
- **After the fact, in order.** The code that emits an event does not wait for hooks, so a slow hook never holds up a turn. A session's events reach the hooks in the order they happened, one at a time, and the hooks for one event run in the order of the `hooks` list. Events of different sessions are delivered independently.
- **Failures are isolated.** A hook that throws or rejects is logged as a warning on the runtime's `logger` and the next hook runs. A hook still running when its time is up is logged too; the runtime stops waiting for it (it is not killed) and its `signal` aborts.
- **Requests and retries.** A retried request has one `request.before` per attempt with the same `requestId`, and one `request.after`. A request the provider never received (an error before it was sent) has neither. Compaction's summary request comes between `compaction.before` and `compaction.after`.
- **Rendering.** `diffHarness(a, b, { prompt })` renders requests without sending them and runs no hook.
- **Shutdown.** `dispose()` closes the sessions (each emits `session.end`) and waits until every event emitted so far has reached the hooks, each bounded by its timeout, before the runtime is released. A disposed runtime's hooks receive nothing more.

`defineHook` rejects an invalid definition with code `hook` and lists every problem; `createAgentRuntime` rejects with the same code a value `defineHook()` did not return and two hooks with one id. Hooks see the full requests and tool inputs of the runtime's sessions, which may hold secrets the model was given; treat what they receive accordingly.

### Agents defined in code

`defineHarness()` puts an Agent's settings and its code components into one handle, and `createAgentRuntime({ harness })` takes it in place of `{ name }` or `{ spec }`. A complete program is in [examples/define-harness.mjs](../examples/define-harness.mjs).

```ts
import { createAgentRuntime, defineHarness } from "eagent/sdk";

const reviewer = defineHarness({
  name: "reviewer",
  extends: "default",
  spec: { tools: { exclude: ["WebFetch", "WebSearch"] } },
  modelRoles: { compaction: "small" },
  tools: [countLines],
  promptSections: [reviewStyle],
  permissionSteps: [noPush],
  hooks: [decisions],
});
const strict = defineHarness({ name: "strict", extends: reviewer, spec: { permissions: { deny: ["Bash"] } } });

const runtime = await createAgentRuntime({ cwd, harness: strict });
```

| Field | Meaning |
| --- | --- |
| `name` | Letters, digits, `.`, `_`, `-`; at most 64 characters. Labels the definition in the inventory and errors; it is not an Agent in `harnesses` |
| `description` | Optional |
| `extends` | The Agent this one builds on: a name (`default`, `minimal`, or one in `harnesses`), or another definition. Default `default` (or `spec.extends`; set one of the two) |
| `spec` | Agent settings, as in a spec (see [Agent specs](./configuration.md#agent-specs-harnesses)) |
| `modelRoles` | Models for side requests by role; the same as `spec.model.roles`, so set a role in one of the two |
| `tools`, `promptSections`, `contextSources`, `compaction`, `permissionSteps`, `hooks` | Handles from `defineTool()`, `definePromptSection()`, `defineContextSource()`, `defineCompactionStrategy()`, `definePermissionStep()`, `defineHook()` |

What it does:

- **Settings resolve like a spec.** The settings of a definition, and of every definition it extends, resolve over its base Agent exactly like `{ spec }` with that `extends`: project, local, environment, flag, and policy layers still apply over them, and `getHarness()` reports them with `source: "harness"`. A definition that sets no settings runs its base Agent by name. When the base Agent's `tools.include` lists the tools it keeps, the definition's own tools are added to that list, so inheriting from a narrow Agent does not hide them.
- **Components install like the runtime options.** A definition's components are registered as if given in `tools`, `promptSections`, and the other options, with the same checks and errors. A child's component replaces the parent's of the same name or id; its compaction strategy replaces the parent's. Options given next to `harness` add to the definition's components and must not collide with them; a compaction strategy in both rejects with `harness`.
- **One validated, frozen handle.** `defineHarness` rejects an invalid definition with code `harness` and lists every problem: unknown fields, invalid spec values, a component that a define function did not return, two of the same name. The handle and its `spec` are frozen; inheritance is already applied, so `extends` is the base Agent's name and the lists hold the inherited components.
- **Where components come from.** `getInventory()` lists every component given as code in `codeComponents`: `id` (`tool:<name>`, `prompt_section:<name>`, `context_source:<name>`, `compaction_strategy:<id>`, `permission_step:<id>`, `lifecycle_hook:<id>`), `kind`, `name`, `source` (`sdk` or `plugin`), `harness` (the definition that contributed it), and for plugin components `pluginId`, `path`, and `hash`. `eagent harness show`, `/harness`, and `runtime/inventory` over RPC show the same.

To share an Agent defined in code as an npm package, and run it with `eagent --harness <package>`, see [Harness packages](./harness-packages.md); `loadHarnessPackage()` loads one for `createAgentRuntime({ harness })`.

### Plugin code components

A plugin may give code components through an `extensions` entry in `.easy-agent-plugin/plugin.json`: `"extensions": "extensions.mjs"`, or `{ "entry": "extensions.mjs", "requires": ["other-plugin"] }`. The entry is an ES module (`.mjs` or `.js`) inside the plugin directory; its default export is a function that receives the define functions and returns the components. A complete plugin is in [examples/plugin-extensions](../examples/plugin-extensions/).

```js
export default function (api) {
  return {
    tools: [api.defineTool({ name: "CountWords", /* … */ })],
    hooks: [api.defineHook({ id: "decisions", event: "permission.decided", run: (event) => { /* … */ } })],
    dispose() { /* release what the function opened */ },
  };
}
```

`api` holds `plugin` (`id`, `name`, `root`, `dataDir`), `signal`, and `defineTool`, `definePromptSection`, `defineContextSource`, `defineCompactionStrategy`, `definePermissionStep`, `defineHook`. The result may hold `tools`, `promptSections`, `contextSources`, `compaction`, `permissionSteps`, `hooks`, and `dispose`; any other key fails the plugin. The entry needs no import from Easy Agent.

- **Names.** Components are named under their plugin: `<plugin>:<id>`, except tools, whose names model APIs restrict: `<plugin>__<name>`. `after` and a permission step's position may name the plugin's own components without the prefix; another plugin's component is named in full, and that plugin must be in `requires`.
- **Order.** The SDK caller's components come first, then plugins: installed plugins by id, then `--plugin-dir` plugins, each after the plugins it requires. A missing or disabled requirement, or a cycle, fails the plugin. At most one plugin gives a compaction strategy, and the SDK caller's strategy takes precedence over it.
- **All or nothing.** A plugin's components register together. An entry that fails to import or throws (10 seconds at most), an invalid result, a name another component already has, or a failed requirement registers none of them and shows as a plugin error (`listPlugins().errors`, `/plugin`); the other plugins load as before.
- **Reload and disposal.** Each refresh (`reload()`, `/reload`, enabling or disabling a plugin) replaces every plugin component in one step. A plugin whose entry file, hash, and requirements are unchanged keeps its components; otherwise its `signal` aborts, `dispose` runs (5 seconds at most), and the new version loads. Disposing the runtime unloads every plugin. A changed file is imported anew, so no closure of the old version stays registered.
- **Trust.** Plugin code runs in the Easy Agent process with its privileges, so it loads only when the workspace is trusted, the plugin is trusted where it is enabled (as for its hooks and MCP servers), and the runtime's Agent keeps the plugin (`plugins` lists). Installing a plugin with an entry asks for the same confirmation as one with hooks or servers. Project settings cannot name code: only SDK callers, user settings, and trusted plugins give code components.

What code components cannot change, from the SDK or a plugin:

- **Permissions and the sandbox.** Every tool call, an added tool's included, goes through the permission steps, deny rules, and the sandbox. A permission step's allow cannot pass a deny rule, Plan Mode, an untrusted workspace, or a sandbox bypass (see [Custom permission steps](#custom-permission-steps)). A component that throws or times out denies or is skipped; it never widens what is allowed.
- **Sub-agents.** A sub-agent keeps only the tools its definition lists, plugin tools included, and runs under the parent's permission steps.
- **The process.** Components are functions in the caller's process, not isolated code: they can do whatever Node allows. Give a runtime only code you would run yourself.

## Sessions

```ts
const session = await runtime.createSession({
  model: "claude-sonnet-4-5",          // default: the workspace model setting
  permissionMode: "default",           // "default" | "plan" | "auto"
  interactions: ["permission", "plan_approval", "question"], // what your UI answers
  handlers: {},                        // automatic answers, see below
  autoWake: true,                      // run a turn when a background result arrives
  persist: true,                       // write the transcript and file checkpoints; false keeps nothing on disk
});
```

| Method | Purpose |
| --- | --- |
| `send(input, { images?, queue?, timeoutMs? })` | Run a turn. Text goes to the model; `/command` runs a local command, a skill, or a user command. `images` are base64 `{ data, mimeType }` (PNG, JPEG, GIF, WebP) the model sees after the text. Ordinary text rejects with `busy` while a turn runs unless `queue: true` is set |
| `insert(input, { images? })` | Add input to the running turn; see [Input during a turn](#input-during-a-turn). Resolves with `outcome`: `inserted`, `queued` (with the `result` of the turn it ran as), or `blocked` (with the hook or cancellation `reason`) |
| `waitForIdle()` | Resolves once no turn runs; use it to queue input |
| `getProgress()` | Read the live turn, its outstanding work and recent steps locally |
| `pause()` / `resume()` | Hold new calls or release the same pending calls, returning the current progress |
| `cancel()` | Cancel this session’s pending work, dismiss interaction requests and signal its running background agents |
| `control(input, turnId?)` | Handle a standalone task control locally. Returns `{ action, progress }` or `null` for ordinary input |
| `interrupt()` | Stop the running turn. A pending permission request is denied, or a pending question cancelled, so the tool call gets a result; the model is not called again. Returns what it did |
| `respond(requestId, response)` | Answer a pending request; returns `stale` if it was already settled |
| `runCommand(name, args)` | Local commands without building strings |
| `refreshPermissionScope()` | Reload the workspace and sandbox boundaries before displaying the approval dialog |
| `setPermissionMode(mode, options?)` | Apply the mode to future tool calls. Await YOLO activation while the SDK checks the user's confirmed scope |
| `revokePermissionGrant(grantId)` | Revoke a temporary approval by its ID from `getState().permissionGrants` |
| `setModel(model)` | Switch the model right away, also while a turn runs; `"default"` clears the override |
| `setThinking("on" \| "off" \| budget)`, `setEffort(level \| null)` | Extended thinking and reasoning effort for the session, right away; `thinking_changed` reports the result |
| `runShell(command)` | Run a shell command without the model, under the usual Bash permission and sandbox rules |
| `stopBackgroundAgent(agentId)` | Stop a background agent this session started |
| `getState()` | Snapshot: messages, usage and context size, model, modes, thinking, pending requests, todos, tasks, background agents |
| `getContext()` | How the latest request filled the context window, component by component, see [Context breakdown](#context-breakdown) |
| `listCheckpoints()` | Prompts the conversation can go back to, see [Checkpoints and rewind](#checkpoints-and-rewind) |
| `rewind({ to?, scope, paths?, dryRun? })` | Restore the files, the conversation, or both to just before a checkpoint's prompt; `paths` limits a files rewind to some files. Rejects with `busy` while a turn runs |
| `subscribe(listener)` / `events(signal?)` | Event stream, as a callback or an async iterator |
| `close()` | Abort the running turn, settle pending requests, release the session |

### Task progress and controls

`session.getProgress()` and `session.getState().progress` report the turn ID, state, active model calls, background agent count, waiting interaction kinds, completed step count and tool steps. Steps contain an ID, name and state. The list includes all active calls and the latest 32 settled calls. Pair it with the session’s tasks or todos to show outstanding goals. Subscribe to `progress_changed` to follow changes without polling the provider.

`pause()` prevents further tools and main model requests from starting. Already running operations can finish. Approval during a pause still requires `resume()` before the tool runs. Resuming releases held work at its current position. It does not replay successful writes. The pause belongs to the live session and is not restored from disk.

Use `session.send(input, { timeoutMs: 60_000 })` to limit a submission. The limit is an integer from 1 to 2,147,483,647 ms. The clock starts when you send, including time queued, paused, waiting for approvals or running automatic plan follow-ups. A queued timeout returns `turnId: null` without interrupting the active turn. A timed-out turn reports `reason: "aborted"`, `timedOut: true` and a time limit in `stopMessage`. Check `followUps` for a timeout during implementation of an approved plan. Inserted text that starts a separate turn has its own lifetime.

Foreground Bash and PowerShell commands reserve up to 15% of the submission for processing partial output and reporting unfinished work. The default cap is 15 seconds. Set the tool’s [`finishReserveMs`](configuration.md) to change the cap. A command can time out while the submission still completes normally.

Expiry stops further dispatch and requests cancellation of the current work, including associated background commands and child agents. Work already sent to a tool or external service may still finish. Cleanup can take longer than the limit. Check the result before retrying a write. Omitting `timeoutMs` leaves the submission unlimited in time.

`cancel()` also removes unsent insertions and sends waiting with `queue: true`. An insertion still waiting for a request resolves with `outcome: "blocked"`. A queued send that never started returns `turnId: null`, `handled: false` and `reason: "aborted"`. The same result appears in `result` for insertions already queued as a separate turn. Cancellation suppresses automatic background wakeups until new user input. Work that has started receives a cancellation signal. A task may remain `cancelling` until that work settles. Existing changes stay in place. Inspect the final progress for operations that completed, were cancelled before starting or ended without a confirmed outcome. Use `interrupt()` for the original foreground-only behavior.

### Input during a turn

During an active task, standalone text such as “进度如何？” or “status?” returns local progress immediately. “暂停” or “pause” pauses the task, “继续” or “resume” resumes a paused task, and “停下来” or “stop” cancels it. Both `send()` and `insert()` return the reply in `control`. These inputs create no model request or transcript message. Longer instructions such as “stop the server”, attachments and ordinary idle chat keep their usual meaning. Clients with a local queue can call `control(input, turnId)` first. Passing the displayed turn ID protects a newer turn from a stale control.

Ordinary `send()` input rejects with `busy` while a turn runs. Choose how to deliver it.

- **Queue.** Use `send(input, { queue: true })` or wait with `waitForIdle()` and send the input yourself. The input starts the next turn.
- **Insert.** `insert()` adds the input to the running turn. The engine takes it before the turn's next model request: after the results of the tools that are running, or, when the model has just finished its answer, as one more request in the same turn. It goes through the `UserPromptSubmit` hooks like typed input, is written to the transcript as a user message of that turn, and the request that carries it shows it in the request record.

When the turn makes no further request (it ended, was interrupted, or ran a local command), inserted input that no request took runs as the next turn, before anything queued with `waitForIdle()`. Commands (`/...`), and input given while no turn runs, wait for the session to be idle and are sent then. Several inserts that miss a turn run as one: the first starts the turn and the others join it before its first request.

```ts
const running = session.send("Refactor the parser.");
const { outcome } = await session.insert("Leave src/legacy alone.");
// "inserted": the model sees it before its next request in this turn.
await running;
```

### Context breakdown

After the session's first model request, `getContext()` reads the record of the latest main-loop request (`basis: "request"`, see [Request records](./configuration.md#request-records)): what that request carried, plus the messages the conversation gained since (at least the reply to it). Before the first request, and when the conversation no longer starts with the request's (after `/clear`, compaction, a rewind, or resume), it falls back to an estimate of what the next request would carry (`basis: "estimate"`): the system prompt the session has fixed, the tool list after ToolSearch, and the conversation. It returns the context window, `used` and `free` tokens, the conversation size and the auto-compact threshold, and `categories` in a fixed order:

| Category | Contents |
| --- | --- |
| `system` | Instructions, environment, output style, memory instructions, and the framing of the skill and sub-agent lists |
| `tools` | Built-in tool schemas, one item per tool |
| `mcp` | MCP tool schemas, one item per server |
| `skills` | Lines of the skill list |
| `plugins` | Skills, sub-agents, and MCP tools that plugins contribute, one item per plugin |
| `rules` | AGENT.md and AGENTS.md files and the memory index |
| `messages` | User messages, assistant replies, and tool results; from a request also commands, skill instructions, plan mode attachments, background notifications, team messages, context updates, hook output, the compaction summary, the deferred tool list, and hidden notes |

Each category's items add up to the category, and the categories add up to `used`. `totals` holds the four figures `/context` prints, so the two always agree. Token figures are estimates from sizes (`estimated: true`), except when the provider counted the latest request (see [Request records](./configuration.md#request-records)): then the system prompt, the tools, and the messages it carried are the provider's counts, each spread over its components by size, and `estimated` is `false`. The messages added since the request are estimated either way.

From a request, `components` lists every part of the request body in request order:

| Component | Part |
| --- | --- |
| `prompt_section:<name>`, `prompt:marker` | System prompt sections and block markers |
| `rule:<path>`, `rule:memory` | Each loaded AGENT.md or AGENTS.md file, and the memory index |
| `skill:<source>:<name>`, `agent:<source>:<name>` | Each line of the skill and sub-agent lists |
| `tool:<name>` | Each tool schema |
| `message:<source>` | Messages by source, with `count`; a message that holds more than one source (the deferred tool list ToolSearch puts in front of the first message, the context a UserPromptSubmit hook puts before the prompt) is split |
| `request:envelope`, `request:framing` | The model, parameters, and field names, and the JSON around the system prompt text and between tools and messages; no tokens |

Each component has its `part`, the `category` and `item` it counts toward (null for the envelope and framing), `bytes`, `tokens`, and `count`. The ids are the [component ids](#agents) of the Agent's inventory. For the Anthropic protocol the bytes of the components, without the messages since the request, are exactly the body sent. `request` describes that request: `requestId`, `startedAt`, `turnId`, `protocol`, `model`, `bytes` of the body, `inputTokens` the provider reported (uncached, cache reads, and cache writes), `outputTokens`, `cacheReadTokens` and `cacheWriteTokens` (absent when the provider reported no cache activity), `tokens`, and `unsent` (messages, bytes, and tokens added since). `tokens` gives the input tokens of the system prompt, the tools, and the messages, with `method: "count"` when the provider counted them (they then add up to its count of the request, which normally equals `inputTokens`) or `"estimate"`; `countError` is `unsupported` or `failed` when a request that was to be counted was not. For OpenAI and Gemini profiles the components measure the request before translation and `bytes` is the translated body. Hook context that Pre- and PostToolUse hooks add to a tool result counts as the tool result. An estimate has empty `components` and no `request`.

### Checkpoints and rewind

Every prompt a person typed is a checkpoint. `listCheckpoints()` returns them oldest first, each with an `id`, the `messageIndex` of the prompt in `getState().messages`, the `prompt` as typed (a skill or command reads `/name args`), and `files`: whether a file checkpoint was taken before it. Prompts removed by `/clear` or summarized by compaction are no longer checkpoints.

`rewind({ to, scope })` goes back to just before the prompt of checkpoint `to`:

| `scope` | Effect |
| --- | --- |
| `files` | Files edited since then return to their content at that point; files created since then are deleted. The conversation stays, and the next prompt tells the model which files were restored |
| `conversation` | The prompt and everything after it leave the conversation, including hidden context the turn added before the prompt. The files stay |
| `both` | Both of the above |

Without `to`, a `files` rewind restores the files to before the first edit the session tracked. `paths` limits a `files` rewind to those files, relative to the session's working directory or absolute; the other files stay as they are, and paths the session never edited are skipped. Passing `paths` with another scope fails with `invalid_argument`. `dryRun: true` returns the same result without changing anything: the checkpoint, `messagesRemoved`, and `files` with the paths (relative to the workspace when inside it) and the lines added and removed by restoring them. Show it to the user before rewinding.

Only edits made by the Write, Edit, and MultiEdit tools of the session are tracked. Changes made by shell commands, by sub-agents, or outside the agent are not restored, and a files rewind overwrites later manual edits to the tracked files. The conversation cannot be restored once rewound; `forkSession(id, { fromMessage })` keeps the original and starts a copy instead.

A rewind emits `session_rewound` with the scope, the checkpoint id and `messageIndex`, the remaining `messages`, the restored `files`, the `paths` it was limited to (when it was), and `revertedToolUses`, the calls a files rewind undid; a conversation rewind is followed by `messages_changed` and `usage_changed`. Todos return to the last list in the remaining conversation. A persisted session writes a new transcript segment, so resume continues from the rewound conversation and its checkpoints.

A `files` rewind leaves the undone Write, Edit, and MultiEdit calls in the conversation. `SessionState.revertedToolUses` lists them, so a frontend that shows the session's changes can leave them out. The list is recorded in the transcript and survives resume and forks; calls that later leave the conversation drop out of it.

### Request and decision records

Experimental. A session's [request and decision records](./configuration.md#request-records) can be read and followed without parsing its record file. The types (`TraceQuery`, `TracePage`, `TraceEntry`, `TraceEvent`, `DecisionRecord`, ...) come from `eagent/sdk`.

```ts
let cursor: string | undefined;
do {
  const page = await session.getTrace({ cursor, kinds: ["request", "decision"], limit: 200 });
  for (const entry of page.entries) {
    if (entry.kind === "request") console.log(entry.request.purpose, entry.request.result?.usage);
    if (entry.kind === "decision") console.log(entry.decision.kind, entry.decision.outcome);
  }
  cursor = page.cursor;
  if (!page.hasMore) break;
} while (true);

const stop = session.subscribeTrace((event) => console.log(event.type));
```

`getTrace(query?)` returns a page of records, oldest first. A session that keeps a transcript is read from its record file, after the records it has already made are written (`source: "file"`); one that keeps none (`persist: false`, `cleanupPeriodDays: 0`) is read from its latest 1,000 records in memory (`source: "memory"`, with `missed` counting records dropped before they were read). `runtime.readTrace(sessionId, query?)` reads an open session the same way and a saved session of the workspace from its file; it fails with `not_found` when the workspace has no such session, and never reads another workspace's records.

Each entry is a `request` (its summary: purpose, parent request, session, turn, sub-agent, model, parameters, the sizes and hashes of the system prompt, tools, and messages, messages by source, and the result; no segments), a `decision` (see [Decision records](./configuration.md#decision-records)), or a `token_count` (the provider's count of a request written before the count settled). Every entry has a `cursor`: pass the page's `cursor`, or an entry's, to read what follows. Cursors are opaque; a file cursor is a position in the file, which only grows, so a page read while records are added neither repeats nor skips one, and the last page's `cursor` picks up records added later. `hasMore` says more records were there when the page was read.

| Query field | Effect |
| --- | --- |
| `cursor` | Start after this position; omit to start at the first record |
| `limit` | Entries per page, 1 to 500 (default 100) |
| `maxBytes` | Size of the page's entries as JSON, 1 KiB to 8 MiB (default 1 MiB); a page holds at least one entry |
| `kinds` | `request`, `decision`, `token_count` |
| `decisionKinds` | Only these decisions (`permission`, `hook`, `compaction`, `model_route`, `tool_search`, `skill`, `subagent`); requests are not affected |
| `purposes` | Only requests of these purposes; decisions are not affected |
| `requestId` | The request, the requests and decisions that name it as their parent (or, for a decision, the request it made), and its token count |
| `turnId`, `agentId` | Requests and decisions of one turn, or of one sub-agent; token counts are left out |
| `content` | Read back the content of `full` requests |
| `signal` | Cancel the read; it fails with `aborted` |

A request entry says what its record holds about the request's content in `contentStatus`: `none` (recorded at `summary`), `skipped` (the file's content budget was spent), `recorded`, `incomplete` (a content line is missing or was cut, so the body does not rebuild), or `omitted` (left out of this page because it does not fit in `maxBytes`; read it with a smaller page). `redaction` counts what was redacted, replaced, and cut before writing. With `content: true`, `content` holds the body as sent after redaction (`body`, null when it does not rebuild), `bodyHash`, `endpoint`, `headers`, the model's `output`, and the raw stream `events`.

The page also says what could not be read: `skippedLines` (lines that are not valid records), `incompleteTail` (the file ends in a line still being written or cut short; it is read once complete), `dropped` (records the writer reported it could not write), `writeErrors` (for an open session: records not written since it opened, and the last error), and `missing` (no record file). `level` is the session's `trace.level`.

`createTraceReader({ cwd? })` reads a workspace's saved sessions and their records without a runtime: `listSessions(limit?)` returns the saved sessions, most recent first, and `readTrace(sessionId, query?)` reads a saved session as `runtime.readTrace()` does, with the same query, page, and error codes. It applies no settings, runs no retention cleanup or command, and writes nothing; a session another process is writing is read as far as its records are written. `eagent trace` is built on it (see [Reading records](./configuration.md#reading-records-eagent-trace)).

```ts
import { createTraceReader } from "eagent/sdk";

const reader = createTraceReader({ cwd: "/path/to/project" });
const [latest] = await reader.listSessions(1);
if (latest) console.log((await reader.readTrace(latest.sessionId, { kinds: ["decision"] })).entries.length);
```

`subscribeTrace(listener)` calls `listener` with `request_started` (a request goes out: its id, purpose, parent, turn, sub-agent, protocol, and model), `request_completed` (its summary, as `getTrace()` returns it), and `decision` events, each with `sessionId`. Events are copies, delivered while the session works, so keep the listener quick; they are separate from `subscribe()`, have no `seq`, and are not replayed. Nothing is recorded or sent while `trace.level` is `off`. It returns an unsubscribe function; listening ends when the session closes.

### Events

Every event carries `sessionId` and `seq`, a per-session sequence number. A new subscriber first receives `state_snapshot` with the current state, so it never has to replay history.

| Group | Events |
| --- | --- |
| Progress | `progress_changed` (with a `progress` snapshot, see [Task progress and controls](#task-progress-and-controls)) |
| Turn lifecycle | `turn_started` (with `source`: `user`, `background`, `plan_followup`, `feedback_followup`), `turn_completed` (stop `reason`, `toolTurns`, `continuation`), `turn_failed` |
| Model output | `text_delta`, `thinking_started`, `thinking_delta`, `thinking_completed`, `redacted_thinking`, `assistant_message` |
| Tools | `tool_started`, `tool_input_delta`, `tool_progress` (execution status, Bash output, MCP progress, sub-agent progress), `tool_completed`, `tool_results` |
| Interaction | `request_opened`, `request_resolved` |
| Conversation | `messages_changed`, `usage_changed`, `compacted`, `token_warning`, `api_retry`, `stream_restart`, `error`, `notice` |
| Session settings | `mode_changed`, `model_changed`, `thinking_changed`, `task_mode_changed`, `todos_changed`, `tasks_changed`, `background_agents_changed`, `session_cleared`, `session_replaced`, `session_rewound` |
| Local commands | `command_progress`, `command_output`, `command_view` (session picker, diff, memory files, permission rules, plugins), `editor_requested` |

`tool_started` arrives as soon as the model begins a tool call, before its input exists. While the model writes the input, `tool_input_delta` events carry it as JSON fragments (`partialJson`); concatenated in order, the fragments of one `toolUseId` make up the input. A frontend can parse the unfinished JSON leniently to show a path or command early. The committed input is in the `assistant_message` that follows, and tools run only after it. Calls streamed before a `stream_restart` are never committed; the restarted request streams new ones.

Tool display metadata is experimental (`ToolRenderMetadata` and `ToolRenderKind` types in `eagent/sdk`). `tool_started`, `tool_completed`, and permission interactions carry optional `render: { kind, summaryKey? }`. Kinds are `generic`, `terminal`, `diff`, `read`, `search`, `web`, `subagent`, and `question`; `summaryKey` names the input field to show as the primary target. Diff cards use `content`, `old_string`/`new_string`, or `edits` for the preview. `SessionState.toolDisplay` maps tool names to their current declarations so a restored conversation can render without importing tool implementations. Metadata is not written into model messages or tool schemas. Clients should use a readable generic view for unknown kinds, and retain their legacy rendering when metadata is absent. Presentation never grants permission or selects an execution path.

Stop reasons are `completed`, `aborted`, `model_error`, `max_turns`, and `blocking_limit`. An optional `stopMessage` on both `TurnResult` and `turn_completed` explains how to proceed when the tool-turn limit is reached or a repeated tool failure stops the model loop (`model_error`).

A `stream_restart` with reason `stream_retry` discards the provisional text and thinking from an interrupted response. Clear the in-progress display before processing the next deltas. The following `api_retry` uses the same retry budget as a connection failure. Once any tool call starts, the runtime surfaces a stream failure directly.

Tool arguments in the wire transcript keep their original representation. The `tool_completed.input` field and the permission request carry the validated values used for execution. For example, a numeric field sent as `"10"` can appear as `10` when `features.coerceToolInput` is enabled. On an output cutoff, earlier complete calls can be committed with an error result indicating truncation. None of those tools run.

All events, states, and requests are plain JSON, so they can be forwarded to another process unchanged.

### Interaction requests

| Kind | Raised when | Answers |
| --- | --- | --- |
| `permission` | A tool call resolves to "ask" | `{ decision: "allow_once" \| "allow_always" \| "deny" }` |
| `plan_approval` | The model asks to leave plan mode (includes the plan text) | `{ decision: "approve", clearContext?, acceptEdits? }` or `{ decision: "reject", feedback? }` |
| `question` | The model asks multiple-choice questions | `{ answers: { [question]: label } }` or `{ cancelled: true }` |

Permission and plan-approval requests carry `toolUseId`, the id of the tool call they guard; it matches the `toolUseId` of that call's `tool_started` event.

A request is answered in one of three ways:

1. A **handler** for its kind answers automatically.
2. Otherwise, if the kind is listed in `interactions`, the request is published with `request_opened` and waits for `respond()`, `interrupt()` (which also ends the turn), the end of the turn, or `close()`.
3. Otherwise the safe default applies at once: permission and plan approval are **denied**, questions are **cancelled**.

Approving a plan with `clearContext` stops the planning turn and starts a fresh turn that implements the plan; it also allows Write, Edit, and npm/npx commands for the rest of the session unless `acceptEdits: false`. Rejecting with `feedback` starts a turn that asks the model to revise the plan.

### Session titles

A session created or resumed with `autoTitle: true` gets a title after the first task reaches the model. The background model (`modelRoles.background`, else the session's model) reads the first substantive prompt, skipping standalone greetings and slash commands, and the answer and writes a few words. The request runs beside the next turn and is recorded with the purpose `title`. A session that already has a title, one that keeps no transcript, and an Agent with `session.autoTitle: false` get none; a failed request leaves the session untitled, listed by its first prompt. `subscribeSessions()` reports the new title.

### Transcripts

A persisted session's transcript holds the conversation exactly as the model sees it, including hidden context such as plan-mode reminders and background-agent notifications, so `resumeSession()` continues from the same context. Each message records the turn that added it, which is how checkpoints survive resume. `/clear`, compaction, a conversation rewind, and a plan implemented in a fresh context start a new segment; resume reads from the last one.

### Session approvals

For a validated `ConnectModel` request, display the redacted `connection` preview or its `summary`. The preview names the endpoint, credential source, target model if known, destination and default change. For a known target, explain that approval covers the three checks and saving when chat and forced tool calls work. An inconclusive ordinary tool check stays unverified and is covered by the same approval. A new selection, explicit lack of support, a failed forced call or conflicting capability limits can require a separate decision before saving.

A `PermissionInteraction` includes a `reason` and may include `sessionGrant`. Offer `allow_once` and `deny` for any approval. Only offer `allow_always` when `sessionGrant` describes the tool, target and working directory. This choice lasts for the live session. The SDK derives the scope and rejects an unavailable grant. `ruleHint` is display text. Read `getState().permissionGrants` or subscribe to `permission_grants_changed` to list grant IDs. Revocation affects subsequent checks.

Call `await session.refreshPermissionScope()` and read `const scope = session.getState().permissionScope` before offering YOLO. A `yoloBlockedReason` explains why the mode is unavailable. Show the [file and shell boundaries](./configuration.md#session-approvals) and ask the user explicitly before calling `await session.setPermissionMode("yolo", { confirmYolo: true, scopeRevision: scope.revision })`. The SDK checks the scope again before activation and before executing tools. A changed scope requires another confirmation.

Use `session.setPermissionMode("default")` to leave. Pending requests still need individual replies. New, resumed and replacement sessions do not inherit grants or YOLO. Delegating a task does not enable YOLO in the child.

### Automatic review

`session.getState().permissionMode` is the user's selection. The separate `autoReview` object reports reviewer availability. Subscribe to `auto_review_changed` for changes. Its `status` is `ready`, `degraded` (transient failure, the next eligible action retries), `paused` (incompatible request, bad configuration or three consecutive failures), or `off` (disabled by the Agent). A failure includes a stable `reason` and a short `message`. A reviewer can approve, ask for confirmation immediately, or deny a call. A failed review requires confirmation. Auto Mode's deny rules and restrictions on allow rules remain in force.

When `canRetry` is true, fix the connection and call `session.retryAutoReview()`. This resets the reviewer for the next eligible action. Pending permission requests still need a response and no tool is replayed. A different reviewer profile and a newly resumed session start with fresh review state. Review prompts include `reason` and the `autoReview` snapshot that also appears in the permission trace.

### `/resume`

A session handle's `id` never changes. When `/resume <id>` switches the conversation, the session emits `session_replaced` with the new id; `runtime.getSession(newId)` returns the handle to use from then on, and calls on the old handle reject with `replaced`. Existing subscriptions keep receiving events.

## Security

The SDK uses the same checks as the terminal:

- Settings allow and deny rules, the sandbox auto-allow gate, and the Auto Mode classifier decide before any request is raised. A deny rule cannot be overridden by `respond()` or a handler.
- Workspace trust is never assumed: an untrusted workspace ignores project settings, `.env` credentials, hooks, project MCP servers, plugin executables, and model profiles unless you pass `trust: "session"`.
- Extra file roots come from trusted settings only; the sandbox and `failClosed` behave as in the terminal.
- Background agents never raise confirmation requests.
- `runShell()` runs through the Bash tool and its sandbox.

## Errors

Errors raised by the SDK are `AgentSdkError` with a stable `code`: `busy`, `closed`, `replaced`, `permission_settings`, `session_restore`, `session_storage`, `already_open`, `runtime_active` (no longer thrown; kept so existing checks compile), `not_found` (no saved session, `.mcp.json` server, or MCP server with that name), `invalid_argument` (for example a session id that is not one), `provider` (a model provider request failed), `untrusted` (the call needs project configuration an untrusted workspace ignores), `plugin` (a plugin or marketplace operation failed: not found, invalid, changed since the preview), `harness` (the Agent selected with `createAgentRuntime({ harness })` does not resolve), `tool` (a tool definition is invalid, or a tool given to `createAgentRuntime({ tools })` has a name that is taken), `prompt` (a prompt section or context source definition is invalid, or `createAgentRuntime({ promptSections, contextSources })` cannot place it), `compaction` (a compaction strategy definition is invalid, or `createAgentRuntime({ compaction })` was given a value `defineCompactionStrategy()` did not return), `permission_step` (a permission step definition is invalid, or the steps given to `createAgentRuntime({ permissionSteps })` conflict), `hook` (a hook definition is invalid, or two hooks given to `createAgentRuntime({ hooks })` share an id), `aborted` (a call was cancelled through its `signal`), `trace` (a session's record file cannot be read as that session's: unreadable, not a regular file, a symbolic link, or another session's). Use `isAgentSdkError(error, code)` to check. A turn that fails for any other reason rejects `send()` with the original error and emits `turn_failed`.
