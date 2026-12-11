# Session SDK

`eagent/sdk` runs Easy Agent sessions inside another Node.js program. Programs in other languages and desktop apps can use the same sessions over JSON-RPC with [RPC mode](./rpc.md), and editors through the [Agent Client Protocol](./acp.md). The terminal UI and headless mode (`eagent -p`) are built on the same API, so an embedded session behaves like a terminal session: the same tools, permission rules, sandbox, hooks, skills, sub-agents, transcripts, and resume.

The SDK is **experimental** in the 0.x releases. The event and request shapes carry a protocol version (`SESSION_PROTOCOL_VERSION`); additive changes keep it, removals and changed meanings bump it.

Model selections are saved [profile IDs](./model-profiles.md), with one API Key source per connection. Environment and trust are captured at runtime startup; environment edits require rebuilding it, while supported settings edits apply to the next request. `previewConfigMigration(scope)` and `applyConfigMigration(scope, revision)` expose redacted review and exact-byte private backups. Invalid profiles use the exported `ConfigurationError` (`code`, `field`, optional `source`).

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

A process runs **one runtime at a time**; `createAgentRuntime()` rejects with `runtime_active` otherwise. Environment variables, credentials, execution flags, and provider caches still affect the process. An application that works with several workspaces runs one process per workspace.

Each runtime owns its skills, sub-agents, commands, output styles, plugins, tool registry, MCP connections and reconnect tasks, plugin LSP clients, and Hook/settings snapshots. A runtime can hold **several sessions at once**: they share those workspace resources, while keeping conversation state (file checkpoints, plan file, background notifications, `/think` and `/effort`, task mode, progress of running tools) separate. `reload()` updates the shared registries. Background work and transport callbacks retain their runtime.

Await `dispose()` before creating another runtime. It closes sessions, cancels pending connections and reconnects, stops MCP/LSP services, and releases registry state. Concurrent or repeated calls join the same cleanup. Creation failures also release the resources already initialized; a late connection or plugin refresh cannot refill a disposed runtime or change its successor.

Only one session in a process can lead an Agent Team at a time.

## Runtime

```ts
const runtime = await createAgentRuntime({
  cwd,                       // absolute workspace path
  trust: "persisted",        // or "session": trust this workspace for this process only
  flagSettings: { model: "sonnet" }, // command-line settings layer; omit to leave it unchanged
  pluginDirs: [],            // extra plugin directories
  services: { mcpServers: true, wait: true }, // or false, then call runtime.startServices()
  logger: { warn, error },   // startup warnings; defaults to the console
  harness: { name: "reviewer" }, // experimental: the Agent sessions use, or { spec } or { session }; default: the workspace's default Agent
  tools: [lookupTicket],     // experimental: tools from defineTool(); see Custom tools
  promptSections: [policy],  // experimental: see Prompt sections and context sources
  contextSources: [ticket],
  compaction: recentPrompts, // experimental: a strategy from defineCompactionStrategy(); see Custom compaction
});
```

`runtime.report` tells you whether the workspace is trusted, which project configuration an untrusted workspace ignored, how many project credential overrides were ignored, and why the sandbox is unavailable, if it is.

| Method | Purpose |
| --- | --- |
| `createSession(options?)` | Start a new conversation |
| `resumeSession(sessionId?, options?)` | Reopen a saved conversation; without an id, the most recent one. It runs with this runtime's Agent; `session.harnessCheck` compares that with the Agent it last ran with (see [Sessions and Agents](#sessions-and-agents)) |
| `listSessions(limit?)` / `readSession(id)` | Saved conversations of the workspace, without opening them. Summaries carry the first prompt the user typed, the title, if set, and the Agent the session last ran with (`harness: { name, hash? }`, experimental) |
| `renameSession(id, title)` | Set a saved session's title; an empty title clears it |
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

`getInventory()` returns one list per kind: `skills`, `commands`, `agents`, `outputStyles`, `mcpServers`, `plugins`, `hooks`, `rules` (AGENT.md and AGENTS.md files and the memory index), `tools`, `promptSections`, and `contextSources`. Every item has:

| Field | Meaning |
| --- | --- |
| `id` | Unique within its list |
| `kind`, `name` | What it is |
| `source` | `built-in`, `user`, `project`, `local`, `flag`, `policy`, `plugin`, or `sdk` (a tool from `createAgentRuntime({ tools })`); `pluginId` names the plugin |
| `path` | The file that defines it, when there is one |
| `enabled` | Whether sessions use it: listed to the model, connected, loaded, or run |
| `reason` | Why it is off or limited, such as an untrusted workspace, `agentMdExcludes`, or hooks turned off |

Items that occupy context carry token counts as `{ value, estimated }`: a skill's line in the skill list and its body, a sub-agent's line, an output style's prompt, a rule file, a tool's schema. Counts come from character lengths, so `estimated` is `true`. MCP servers report `status` (`connected`, `pending`, `failed`, `disabled`, `awaiting_approval`, `rejected`, or `ignored` in an untrusted workspace), their tools, and the error when connecting failed; a server the Agent's `mcpServers` lists leave out is `disabled` with the reason. Tools report whether ToolSearch defers them for the runtime's model, and a tool the Agent's `tools` lists leave out has `enabled: false` with the reason (see [Tools and MCP servers](./configuration.md#tools-and-mcp-servers)), and so do skills and sub-agents its `skills` and `agents` lists leave out (see [Skills and sub-agents](./configuration.md#skills-and-sub-agents)). Project configuration an untrusted workspace ignores still appears, disabled, with the reason.

`promptSections` lists the sections of the system prompt in order: the static `identity` and `instructions` (`block: "static"`), the built-in dynamic sections, and the sections the Agent adds (`source: "user"`, since Agents live in the user settings file). A section `prompt.sections` turns off has `enabled: false` with the reason. `text` is the identity text (the Agent's, or the built-in one) and the text of a section the Agent replaces or adds; the other sections depend on the session and carry none. `file` is the file that text is read from, `after` the section an added or moved one follows, and `specKey` the Agent setting that controls it. `contextSources` lists where dynamic context comes from (`agent_md`, `memory`, `environment`, `git_status`, `skills`, `agents`), each with its `specKey` (`context.agentMd`, …) and `enabled: false` when the Agent turns it off.

Experimental: `getInventory({ harness: { name } })` (or `{ spec }`) lists everything as that Agent has it, for a frontend that shows or edits an Agent this runtime does not run. Nothing about the runtime or its sessions changes. MCP servers are the ones this process started: a running server that Agent leaves out has `enabled: false` with the reason, and a configured server it keeps that this process did not start has status `disabled` and a reason that says so. An Agent that does not resolve rejects with `harness`.

### Agents

`createAgentRuntime({ harness })` selects the Agent this runtime's sessions use: `{ name }` from the `harnesses` key of the user settings file, `{ spec }`, a spec object resolved over its `extends`, or `{ session }`, the Agent a saved session last ran with (see [Sessions and Agents](#sessions-and-agents)); without it, the workspace's default Agent (see [Agent management](#agent-management)), then `default`. Every Agent setting the sessions read comes from that Agent. A selection that does not resolve (unknown name, invalid spec, broken `extends`) rejects with code `harness`; passing more than one of `name`, `spec`, and `session` rejects with `invalid_argument`. Keys the Agent sets that this version does not apply yet go to the `logger` as warnings.

`getHarness()` returns the Agent this runtime's sessions use, with the settings files as they are now and the environment variables as they were when the runtime started; `{ name }` resolves an Agent from the `harnesses` key of the user settings file, and `{ spec }` resolves a spec object over its `extends` (see [Agent specs](./configuration.md#agent-specs-harnesses)). The result has the Agent `name`, the `chain` of specs applied over the built-in default, a `hash` of all values, `issues` (unknown names, `extends` cycles, invalid specs, keys this version does not apply yet), and `values`: for each key such as `model.main` or `permissions.deny`, the `value`, the layer it came from (`source`: `built-in`, `user`, `harness`, `project`, `local`, `environment`, `flag`, `policy`) with a `detail` such as the settings key, whether this version `applied` it, every accepted `contribution`, the `ignored` values with a `reason`, and `overridesHarness` when a project or local setting replaced the Agent's value. `diffHarness(a, b)` lists the keys whose values differ.

`diffHarness(a, b, { prompt })` also compares what the model would receive: for each Agent it runs the prompt as the first turn of a temporary session and stops where the first request would go out, then compares the two requests component by component (`request`). Nothing is sent to a provider, no tool or hook runs, and nothing is saved; the runtime's open sessions keep their Agent. The turn takes the path a real one does, so a `/skill` prompt renders with the skill's instructions, and the request is the one the provider would get: the same system prompt sections, tool schemas after ToolSearch shaping, and messages. MCP tools are those of the servers the runtime connected; a server an Agent leaves out drops out of its rendering.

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

`eagent/sdk/experimental` creates, edits, renames, deletes, exports, and imports the Agents in `harnesses`, and sets the workspace's default Agent. These exports may change in a minor release. They work with or without a runtime, and share the module instance of `eagent/sdk`, so a change to the Agent of the runtime in the same process reloads it.

```ts
import { listHarnesses, writeHarness, setProjectHarness } from "eagent/sdk/experimental";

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

Experimental. `defineTool()` from `eagent/sdk/experimental` describes a tool your code implements, and `createAgentRuntime({ tools })` adds it to that runtime. The model calls it like a built-in tool. A complete program is in [examples/custom-tool.mjs](../examples/custom-tool.mjs).

```ts
import { createAgentRuntime } from "eagent/sdk";
import { defineTool } from "eagent/sdk/experimental";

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

Experimental. `definePromptSection()` and `defineContextSource()` from `eagent/sdk/experimental` add text your code produces to the system prompt; `createAgentRuntime({ promptSections, contextSources })` gives them to that runtime. A prompt section is instruction text. A context source is content the session should know about, shown under its title (`Current ticket:` and the content on the next line). A complete program is in [examples/prompt-context.mjs](../examples/prompt-context.mjs).

```ts
import { createAgentRuntime } from "eagent/sdk";
import { defineContextSource, definePromptSection } from "eagent/sdk/experimental";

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

Experimental. `defineCompactionStrategy()` from `eagent/sdk/experimental` describes how your code shortens a conversation, and `createAgentRuntime({ compaction })` makes every session of that runtime use it in place of the built-in summary request: automatic compaction at the threshold, `/compact`, and compaction after the model rejects a request as too long. A complete program is in [examples/custom-compaction.mjs](../examples/custom-compaction.mjs).

```ts
import { defineCompactionStrategy } from "eagent/sdk/experimental";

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
| `send(input, { images? })` | Run a turn. Text goes to the model; `/command` runs a local command, a skill, or a user command. `images` are base64 `{ data, mimeType }` (PNG, JPEG, GIF, WebP) the model sees after the text. Rejects with `busy` while a turn runs |
| `waitForIdle()` | Resolves once no turn runs; use it to queue input |
| `interrupt()` | Stop the running turn. A pending permission request is denied, or a pending question cancelled, so the tool call gets a result; the model is not called again. Returns what it did |
| `respond(requestId, response)` | Answer a pending request; returns `stale` if it was already settled |
| `runCommand(name, args)` | Local commands without building strings |
| `setPermissionMode(mode)` | Switch the permission mode right away, also while a turn runs; the next tool call uses it |
| `setModel(model)` | Switch the model right away, also while a turn runs; `"default"` clears the override |
| `setThinking("on" \| "off" \| budget)`, `setEffort(level \| null)` | Extended thinking and reasoning effort for the session, right away; `thinking_changed` reports the result |
| `runShell(command)` | Run a shell command without the model, under the usual Bash permission and sandbox rules |
| `stopBackgroundAgent(agentId)` | Stop a background agent this session started |
| `getState()` | Snapshot: messages, usage and context size, model, modes, thinking, pending requests, todos, tasks, background agents |
| `getContext()` | How the latest request filled the context window, component by component, see [Context breakdown](#context-breakdown) |
| `listCheckpoints()` | Prompts the conversation can go back to, see [Checkpoints and rewind](#checkpoints-and-rewind) |
| `rewind({ to?, scope, dryRun? })` | Restore the files, the conversation, or both to just before a checkpoint's prompt. Rejects with `busy` while a turn runs |
| `subscribe(listener)` / `events(signal?)` | Event stream, as a callback or an async iterator |
| `close()` | Abort the running turn, settle pending requests, release the session |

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

Without `to`, a `files` rewind restores the files to before the first edit the session tracked. `dryRun: true` returns the same result without changing anything: the checkpoint, `messagesRemoved`, and `files` with the paths (relative to the workspace when inside it) and the lines added and removed by restoring them. Show it to the user before rewinding.

Only edits made by the Write, Edit, and MultiEdit tools of the session are tracked. Changes made by shell commands, by sub-agents, or outside the agent are not restored, and a files rewind overwrites later manual edits to the tracked files. The conversation cannot be restored once rewound; `forkSession(id, { fromMessage })` keeps the original and starts a copy instead.

A rewind emits `session_rewound` with the scope, the checkpoint id and `messageIndex`, the remaining `messages`, and the restored `files`; a conversation rewind is followed by `messages_changed` and `usage_changed`. Todos return to the last list in the remaining conversation. A persisted session writes a new transcript segment, so resume continues from the rewound conversation and its checkpoints.

A `files` rewind leaves the undone Write, Edit, and MultiEdit calls in the conversation. `SessionState.revertedToolUses` lists them, so a frontend that shows the session's changes can leave them out. The list is recorded in the transcript and survives resume and forks; calls that later leave the conversation drop out of it.

### Events

Every event carries `sessionId` and `seq`, a per-session sequence number. A new subscriber first receives `state_snapshot` with the current state, so it never has to replay history.

| Group | Events |
| --- | --- |
| Turn lifecycle | `turn_started` (with `source`: `user`, `background`, `plan_followup`, `feedback_followup`), `turn_completed` (stop `reason`, `toolTurns`, `continuation`), `turn_failed` |
| Model output | `text_delta`, `thinking_started`, `thinking_delta`, `thinking_completed`, `redacted_thinking`, `assistant_message` |
| Tools | `tool_started`, `tool_input_delta`, `tool_progress` (execution status, Bash output, MCP progress, sub-agent progress), `tool_completed`, `tool_results` |
| Interaction | `request_opened`, `request_resolved` |
| Conversation | `messages_changed`, `usage_changed`, `compacted`, `token_warning`, `api_retry`, `stream_restart`, `error`, `notice` |
| Session settings | `mode_changed`, `model_changed`, `thinking_changed`, `task_mode_changed`, `todos_changed`, `tasks_changed`, `background_agents_changed`, `session_cleared`, `session_replaced`, `session_rewound` |
| Local commands | `command_progress`, `command_output`, `command_view` (session picker, diff, memory files, permission rules, plugins), `editor_requested` |

`tool_started` arrives as soon as the model begins a tool call, before its input exists. While the model writes the input, `tool_input_delta` events carry it as JSON fragments (`partialJson`); concatenated in order, the fragments of one `toolUseId` make up the input. A frontend can parse the unfinished JSON leniently to show a path or command early. The committed input is in the `assistant_message` that follows, and tools run only after it. Calls streamed before a `stream_restart` are never committed; the restarted request streams new ones.

Tool display metadata is experimental (`ToolRenderMetadata` and `ToolRenderKind` types in `eagent/sdk/experimental`). `tool_started`, `tool_completed`, and permission interactions carry optional `render: { kind, summaryKey? }`. Kinds are `generic`, `terminal`, `diff`, `read`, `search`, `web`, `subagent`, and `question`; `summaryKey` names the input field to show as the primary target. Diff cards use `content`, `old_string`/`new_string`, or `edits` for the preview. `SessionState.toolDisplay` maps tool names to their current declarations so a restored conversation can render without importing tool implementations. Metadata is not written into model messages or tool schemas. Clients should use a readable generic view for unknown kinds, and retain their legacy rendering when metadata is absent. Presentation never grants permission or selects an execution path.

Stop reasons are `completed`, `aborted`, `model_error`, `max_turns`, and `blocking_limit`.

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

### Transcripts

A persisted session's transcript holds the conversation exactly as the model sees it, including hidden context such as plan-mode reminders and background-agent notifications, so `resumeSession()` continues from the same context. Each message records the turn that added it, which is how checkpoints survive resume. `/clear`, compaction, a conversation rewind, and a plan implemented in a fresh context start a new segment; resume reads from the last one.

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

Errors raised by the SDK are `AgentSdkError` with a stable `code`: `busy`, `closed`, `replaced`, `permission_settings`, `session_restore`, `session_storage`, `already_open`, `runtime_active`, `not_found` (no saved session, `.mcp.json` server, or MCP server with that name), `invalid_argument` (for example a session id that is not one), `provider` (a model provider request failed), `untrusted` (the call needs project configuration an untrusted workspace ignores), `plugin` (a plugin or marketplace operation failed: not found, invalid, changed since the preview), `harness` (the Agent selected with `createAgentRuntime({ harness })` does not resolve), `tool` (a tool definition is invalid, or a tool given to `createAgentRuntime({ tools })` has a name that is taken), `prompt` (a prompt section or context source definition is invalid, or `createAgentRuntime({ promptSections, contextSources })` cannot place it), `compaction` (a compaction strategy definition is invalid, or `createAgentRuntime({ compaction })` was given a value `defineCompactionStrategy()` did not return). Use `isAgentSdkError(error, code)` to check. A turn that fails for any other reason rejects `send()` with the original error and emits `turn_failed`.
