# Seeing what an Agent sends

An Agent decides what the model receives: the system prompt sections, the context sources, the tools, and the messages. This page lists the ways to see that, before a session starts and after it ran, and to compare two Agents. What an Agent is and how its settings combine is in [Harness concepts](./harness-concepts.md); every key is in the [Harness spec reference](./harness-reference.md).

| Question | Terminal | Programs | Desktop |
|---|---|---|---|
| Which settings does this Agent resolve to, and from which layer? | `eagent harness show`, `/harness` | `runtime.getHarness()`, RPC `runtime/harness` | Agent page |
| How do two Agents differ? | `eagent harness diff <a> <b>`, `/harness diff <a> <b>` | `runtime.diffHarness(a, b)`, RPC `runtime/diffHarness` | — |
| What would each one send for the same input? | `eagent harness diff <a> <b> --prompt <text>` | `runtime.diffHarness(a, b, { prompt })` | Request comparison |
| What did the last request carry? | `/context`, `/context details` | `session.getContext()`, RPC `session/context` | Context tab |
| What happened, request by request and decision by decision? | `eagent trace`, `/trace` | `session.getTrace()`, `createTraceReader()`, RPC `session/trace` | Timeline tab |

None of these calls a model, runs a tool or hook, or changes a session.

## Resolved settings: `harness show`

```sh
eagent harness show                    # the Agent this workspace runs
eagent harness show minimal
eagent harness show ./ci/reviewer.json --json
eagent harness show examples/harness-package
```

`eagent harness show [name|file|package]` resolves the Agent the way a runtime started in this directory would and prints every setting it resolves to, the layer each value comes from (`built-in`, user settings, an Agent of the `extends` chain, project, local, environment, flag, or policy), values a layer set that could not apply and why, the built-in tools, prompt sections, and context sources with their ids (each one that is off with the reason), and the permission steps in each mode's order. For a Harness package it shows the settings the package's Agent resolves to; the code components a running runtime installed, with the definition or plugin that contributed each, are listed by `/harness` and `getInventory().codeComponents`. The first lines name the Agent with its chain (`Agent: minimal (built-in default → minimal)`) and the hash of its values; the same hash is in a Headless run's `result` message (see [Headless output](./headless-output.md#result-message)), so two runs with the same hash ran with the same settings.

An argument with a path separator or a `.json` suffix is read as a spec file, and a `.mjs` or `.js` module, a package directory, or `npm:<name>` as a [Harness package](./harness-packages.md). `--trust-project-config` applies this workspace's project settings for that invocation, and `--settings <file>` adds a flag-layer settings file, as they do for a session. `--json` prints `{ harness, components }`: the resolved Agent as `getHarness()` returns it, and the components. An Agent that does not resolve prints the reason and exits 1.

`eagent harness list` lists the Agents, the ones that do not resolve and why, and this workspace's default Agent. In a session, `/harness [show] [name|file]` and `/harness list` print the same views.

## Comparing two Agents: `harness diff`

```sh
eagent harness diff default reviewer
eagent harness diff default minimal --prompt "Add a .gitignore for a Node project"
eagent harness diff default ./ci/reviewer.json --prompt "Review src/app.ts" --json
```

Without `--prompt`, `eagent harness diff <a> <b>` compares the resolved settings key by key: each key whose value differs, with each side's value and the layer it came from. `/harness diff <a> <b>` in a session prints the same.

With `--prompt <text>` (or `--prompt=<text>`) it also renders the first request a new session of each Agent would send for that text and compares the two:

- the tokens of the system prompt, the tools, and the messages on each side, and their difference;
- the request parameters that differ, such as beta headers, ToolSearch, thinking, and the model;
- component by component, in request order: prompt sections, context sources (rule files, the skill and sub-agent lists), tools, and messages, each `added`, `removed`, or `changed`, with the lines only one side has and the token difference.

Rendering runs the turn the way a real one runs up to the point where the request would go out, so the request is what the provider would get: the same sections, the tool schemas after ToolSearch shaping, and the messages. It calls no model, runs no tool or hook, and saves nothing. It needs no model profile; with none configured, the output says the requests take the Anthropic protocol's shape. Token figures are estimated from the text of each component, so the same text has the same figure on both sides and a run gives the same result every time. `--prompt` takes Agent names and spec files only, because rendering a package's request would run its code. Field by field, the result is described under [Agents](./sdk.md#agents) in the SDK guide.

## The last request: `/context`

`/context` shows how the context window is used, by category (system, tools, MCP, skills, plugins, rules, messages). `/context details` adds every component of the latest main-loop request, with its id (`prompt_section:identity`, `rule:<path>`, `tool:Read`, `message:tool_result`, …), size, and tokens. After the first request the figures come from that request's record and include the messages added since; before it, and after `/clear`, compaction, rewind, or resume, they are an estimate of the next request. When the provider counted the request, its counts replace the estimates. Programs read the same data with `session.getContext()` or RPC `session/context` (see [Context breakdown](./sdk.md#context-breakdown)).

The component ids are the same everywhere: in the inventory (`eagent harness show`, `getInventory()`), in `diff --prompt`, in `/context details`, and in request records. A component found in one view can be looked up in the others.

## What happened: request and decision records

Every model request leaves a record: its purpose, the parent request, the turn and sub-agent, the model and parameters, and each part of what was sent as size, estimated tokens, and hash. The runtime also records its decisions between requests: permission checks with the step that decided, hook runs, compaction, the model chosen for a side request, ToolSearch, skills, and sub-agents. `trace.level` decides what is kept: `summary` (default) writes records without request text to `<session-id>.trace.ndjson`, `full` adds the redacted request bodies and model output, and `off` writes nothing. The format, the decision kinds, and redaction are described in [Request records](./configuration.md#request-records) and [Decision records](./configuration.md#decision-records).

```sh
eagent trace                                     # the latest session of this workspace
eagent trace sessions                            # the saved sessions to choose from
eagent trace 3f2a1c9e --kind decision --decision permission,hook
eagent trace 3f2a1c9e --request 1b2c3d4e --content
```

`eagent trace [session]` prints a saved session's records as a timeline, oldest first, with each sub-agent's requests and decisions under the request that started it. It filters by `--kind`, `--decision`, `--purpose`, `--turn`, and `--agent`; `--limit`, `--cursor`, and `--all` page through the records; `--request <id>` prints one request in full with what it led to, and `--content` adds its body as recorded at `full`; `--json` prints the pages as the SDK returns them. It reads files only: it starts no runtime and writes nothing. In the terminal UI, `/trace` opens the same timeline for the current session, full screen, and adds records while a turn runs. Flags, keys, and exit codes are in [Reading records](./configuration.md#reading-records-eagent-trace).

Programs read records with `session.getTrace()` and `runtime.readTrace()`, follow them with `session.subscribeTrace()`, and read saved sessions without a runtime with `createTraceReader()` (see [Request and decision records](./sdk.md#request-and-decision-records)). Over RPC, `session/trace` reads a page and `initialize` with `traceEvents: true` sends `session/traceEvent` notifications (see [Records](./rpc.md#records)).

Records are never sent to the model: reading them does not change the conversation or the next request.

## The desktop client

The desktop client shows the same data through RPC; its labels are in Chinese.

- **The Agent page** (Agent in the sidebar) shows an Agent by area: prompt (提示词), context (上下文), tools (工具), skills (技能), sub-agents (子 Agent), MCP, plugins and rules (插件与规则), compaction (压缩), features (功能), and other settings (其他). Each value is tagged with the layer it comes from (内置, 全局设置, Agent, 项目设置, 本机设置, 环境变量, 命令行, 托管策略). A value a higher layer decides is locked and says so: overridden by a layer (被…覆盖) with the file or variable, or restricted by managed policy (被托管策略收紧). The page reads `harness/read`, `runtime/harness`, and `runtime/inventory` for that Agent.
- **Request comparison** (请求对比, on the Agent page and in the context tab) picks two Agents and a common input (共同输入) and shows what `eagent harness diff <a> <b> --prompt` shows: each side's tokens and components, the parameters that differ, and each added, removed, or changed component with its lines. It calls RPC `runtime/diffHarness`; nothing is sent to a model.
- **The context tab** (上下文, right panel) shows `session/context` for the current session: the latest request (最近实际请求) or an estimate of the next one, the categories and components, where each component comes from, and the prompt cache reads and writes.
- **The timeline tab** (时间线, right panel) shows the session's records from `session/trace`, filtered by kind, request purpose, and decision kind, and adds new records as the session's `session/traceEvent` notifications arrive. A request opens with its sizes, provider counts, parent request, and what it led to.

From a component in the context tab, or a request in the timeline, "在 Harness 中配置" opens the setting on the Agent page that controls it.
