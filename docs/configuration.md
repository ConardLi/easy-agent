# Configuration and feature controls

Easy Agent resolves settings from these sources, from lowest to highest priority:

1. built-in defaults
2. user: `~/.easy-agent/settings.json`
3. selected Harness
4. trusted project: `<cwd>/.easy-agent/settings.json`
5. trusted local: `<cwd>/.easy-agent/settings.local.json`
6. environment: the parent process's variables, with `env` settings and a trusted `<cwd>/.env` applied to the runtime's own copy
7. explicit CLI / SDK / session overrides
8. managed policy

Project and local settings that can execute code, redirect providers, or widen resource access are ignored until the workspace is trusted. `/config list` and `/doctor` show effective values, their source, and reload behavior. Secrets, environment values, headers, hooks, MCP definitions, and endpoint credentials are redacted.

[configuration-inventory.md](./configuration-inventory.md) lists every settings key, environment variable, and fixed behavior value, with the layers each key is read from and when each variable takes effect.

## ToolSearch

```json
{
  "toolSearch": "auto",
  "toolSearchAutoThreshold": 10
}
```

- `off`: expose every tool schema inline.
- `auto`: defer schemas when their estimated size reaches the configured percentage of the context window.
- `on`: always defer eligible tool schemas.

`--tool-search off|auto|on` overrides file settings, below managed policy. Unknown settings fields report schema errors. Only documented environment variables and explicit profile references participate in configuration.

## Model roles

`modelRoles` routes specific invocation classes while preserving explicit model overrides:

```json
{
  "modelRoles": {
    "background": "fast-profile",
    "think": "reasoning-profile",
    "longContext": "long-context-profile"
  }
}
```

- `background`: asynchronous sub-agents and teammates without an explicit or agent-defined model.
- `think`: main-agent requests using extended thinking.
- `longContext`: main-agent requests whose current message history exceeds 80% of the fallback model's context window; takes precedence over `think`.
- `classifier`: the Auto Mode classifier. `EASY_AGENT_AUTO_MODE_MODEL` sets it too, above project and local settings. The reviewer requires named tool calls and uses at most 1,024 output tokens, subject to the profile and model limits. After an incompatible request, a configuration failure or three consecutive transient failures, the session pauses review and asks for confirmation. After repairing the connection, use `/auto retry` in the terminal or retry from the desktop permission menu. The next eligible action gets a fresh review. Pending actions still require your decision.
- `compaction`: the summary request of automatic compaction, `/compact`, and the summary after a prompt-too-long error.
- `webFetch`: WebFetch's pass that applies the prompt to the fetched page.

Without `classifier`, `compaction`, or `webFetch`, that request uses the session's model (the main model when the session has none), as before. A role that names a profile that does not exist or does not load fails before anything is sent, with the setting and where it was set, for example `modelRoles.webFetch (user settings): profile "reader" does not exist`: the classifier then asks for confirmation, WebFetch returns the error to the model, and compaction leaves the conversation unchanged. These requests follow the turn's interrupt. Each one's request record has `role`: the role and where its model came from (`harness:<Agent>`, `user:modelRoles.webFetch`, `environment:EASY_AGENT_AUTO_MODE_MODEL`, or `session`/`main` without a role), next to `model` and `parentRequestId`.

Values are saved profile IDs. Per-call and custom-agent profile selections remain authoritative; missing explicit profiles are errors.

## Project memory files

Every session loads `~/.easy-agent/AGENT.md`, then `AGENTS.md` and `AGENT.md` from each directory between the filesystem root and the working directory, outermost first. A directory can hold both files: `AGENTS.md` loads first and `AGENT.md` after it, so Easy Agent-specific notes can extend a shared `AGENTS.md`. A project that only has `AGENT.md` loads exactly as before.

`/init` writes `AGENT.md`. If the repository root has an `AGENTS.md` and no `AGENT.md`, `/init` improves `AGENTS.md` instead of creating a second file. `/memory` lists the files that exist, plus the project `AGENT.md` when the working directory has neither file.

`agentMdExcludes` matches absolute paths, so each name needs its own pattern:

```json
{
  "agentMdExcludes": ["**/AGENTS.md", "/abs/path/to/repo/AGENT.md"]
}
```

## Prompt caching

Providers reuse a cached request prefix only while it stays byte-identical. Easy Agent keeps the prefix stable for the whole session and tells each provider where it ends.

**The system prompt is written once per session.** The environment section holds the date (day precision) and a git snapshot labelled as taken at session start. When AGENTS.md or AGENT.md, the memory index, the response language, the output style, the available skills or agents, or the date change later, the next user message is preceded by a hidden context update that lists only the changed sections. The system prompt is rebuilt from the current state after `/clear`, after compaction, when a session is resumed, and when an output style drops the base coding instructions. Run `git status` (the agent does this itself when it needs to) for the current repository state.

**Anthropic** requests carry four `cache_control` markers: the end of the static system block, the end of the dynamic system block, the last message of the previous request, and the last message. A system prompt without the static/dynamic split gives its spare marker to the last loaded tool. The Auto Mode classifier caches its fixed prompt and tool; other single-shot calls are sent uncached.

**OpenAI** caches matching prefixes automatically. Requests to `api.openai.com` also send the session id as `prompt_cache_key`, which routes requests with the same prefix to the same cache. For an OpenAI-compatible endpoint that documents `prompt_cache_key`, enable it on the profile:

```json
{
  "models": {
    "gateway": {
      "protocol": "openai-chat",
      "model": "gpt-5.5",
      "baseURL": "https://gateway.example/v1",
      "apiKey": "${GATEWAY_API_KEY}",
      "protocolOptions": { "openai-chat": { "promptCacheKey": true } }
    }
  }
}
```

`protocolOptions.<openai-protocol>.promptCacheKey: false` turns it off for an `api.openai.com` profile.

**Gemini** applies implicit caching on its own; nothing extra is sent.

`/cost` and `/status` show cache read and write tokens and the cached share of input once the provider reports cache activity. OpenAI `cached_tokens` and Gemini `cachedContentTokenCount` are reported as cache reads, and input tokens then count only the uncached part, the same as on Anthropic. Headless JSON `usage` follows the same rule.

Set `EASY_AGENT_DISABLE_PROMPT_CACHING=1` for an endpoint that rejects `cache_control` or `prompt_cache_key`. Requests then go out without cache fields; the session-stable system prompt is unaffected.

## Forked Skills

A Skill with `context: fork` executes in a fresh sub-agent context. It inherits the active permission infrastructure but not the parent message history. Its `allowed-tools` narrows the available tool pool and supplies only session-scoped allow rules for the fork. Optional `agent` and `model` frontmatter select an agent definition or model; defaults are `general-purpose` and the active model. Nested forks are rejected.

## Plugin LSP servers

Plugins may declare inline `lspServers` or point `lspServers` at JSON files inside the plugin root. `.lsp.json` is also discovered automatically.

```json
{
  "lspServers": {
    "typescript": {
      "command": "typescript-language-server",
      "args": ["--stdio"],
      "extensionToLanguage": { ".ts": "typescript", ".tsx": "typescriptreact" },
      "transport": "stdio",
      "startupTimeout": 10000,
      "requestTimeout": 10000,
      "restartOnCrash": true,
      "maxRestarts": 2
    }
  }
}
```

LSP processes are executable plugin components: they start only for trusted plugins. Paths cannot escape the plugin root; commands are spawned without a shell; JSON-RPC frames, queues, requests, document size, timeouts, cancellation, restarts, and process-tree cleanup are bounded. The `LSP` tool exposes read-only `definition`, `references`, `hover`, and `documentSymbol` requests. Failed replacements retain the previously ready server.

### Feedback after an edit

With an active language server for the file, `Edit`, `MultiEdit`, and `Write` include up to five new errors in the tool result. The path must be in the workspace and the Agent must allow the LSP tool. Existing errors are compared by source, code, message, and occurrence count so moved lines do not produce duplicate reports. Locations are one-based. Warnings are omitted. If the server is slow or unavailable, the edit still succeeds. An absent report does not guarantee the file is error-free.

These settings belong to the Agent spec. The example opts in to a formatter for TypeScript.

```json
{
  "tools": {
    "editDiagnostics": true,
    "diagnosticLimit": 5,
    "diagnosticTimeoutMs": 800,
    "formatters": { ".ts": ["/usr/local/bin/prettier", "--parser", "typescript"] },
    "formatterTimeoutMs": 2000
  }
}
```

- `tools.editDiagnostics` defaults to `true`. The time budget covers both the original and edited revisions. The client accepts pushed reports for the document and requests diagnostics directly from servers that advertise pull support. Set the switch to `false` to disable both. Sub-agents respect the parent’s switch.
- Formatting is off until you configure an extension. Use a trusted executable with an absolute path and fixed arguments. It runs in the project directory and can load project configuration. It receives the edited text on standard input and must write the complete UTF-8 text to standard output. There is no shell or filename substitution. The result keeps the file’s encoding, byte-order mark, and line ending convention. A timeout, failed command, oversized output, or empty replacement for nonblank input leaves the original edit intact with a note. Input and output are limited to 2 MiB each.
- Sub-agents inherit the parent's formatter commands. Commands run only in trusted workspaces with command hooks allowed and the shell sandbox off. Hook selections use the key `formatter:.ts` for this example. Plan mode skips formatting and diagnostic feedback.

## Session approvals

Use Shift+Tab or `/mode` to select the approval mode. The startup setting accepts `default`, `plan`, or `auto`. Explicit deny rules take priority, including for read-only operations and documentation sites.

| Mode | Reads | Writes and commands |
| --- | --- | --- |
| Default | Recognized safe reads run directly. New web origins can require approval. | Ask unless a rule, a session grant or the sandbox policy allows the operation. |
| Plan | Only tools declared safe for planning run. | Allow the plan file and permitted planning operations. Block other edits and commands that are not read-only. |
| Auto | Safe reads and explicit rules apply first. | The reviewer can approve, ask or deny. Failed reviews ask for confirmation. High-risk shell restrictions apply even when review pauses. |
| YOLO | Routine reads and fetches run without approval. | Skip routine confirmations. High-risk shell restrictions, explicit approvals such as connecting a model, and interactive questions remain in force. |

In a trusted workspace, `/mode yolo` previews the scope and consequences. Enter `/mode yolo confirm` after reviewing it. Use `/mode default` to exit. A managed mode prevents activation. Mode changes leave pending decisions open. YOLO and temporary approvals end when the session closes or is replaced. Headless keeps its separate `--dangerously-skip-permissions` option.

The file tools stay within `permissionScope.fileRoots`. For example, `Write(blocked.txt)` in `deny` blocks that workspace file by relative or absolute path. File deny rules cover the named directory and its descendants, and accept `*` patterns. A file rule applies to the named tool. Configure shell isolation separately.

With the shell sandbox on, `allowWrite`, `denyWrite`, `denyRead`, `allowedDomains`, and `deniedDomains` describe the managed shell. An empty domain allowlist permits unlisted public destinations unless denied. YOLO refuses to approve a sandbox escape or fallback. With the sandbox off, commands can access files and networks available to the operating-system account. Other tools have their own access controls.

A one-time approval applies to just that request. A session approval covers the displayed operation and working directory. An edit targets one file, a fetch one origin including scheme and port, and a simple command its exact arguments. A line continuation can match the same simple command. Compound commands, substitutions and unrecognized programs get one-time decisions only. Session grants apply in Default and Auto. Use `/grants` to list them and `/grants revoke <id>` to remove one.

## Tool turn limit

One request stops after a fixed number of model calls that end in tool use. The default is 200 in the interactive REPL and 50 for Headless runs (`-p`).

```json
{
  "maxTurns": 400
}
```

In print mode, `--timeout-ms 60000` gives the submitted turn one minute, including approval waits, tool calls and automatic plan follow-ups. The timer starts after startup and input collection. Use an integer from 1 to 2147483647. Hosts can instead use `--deadline-ms` with an absolute Unix timestamp in milliseconds, at most 2147483647 ms ahead. Startup and input collection consume that budget. The CLI checks the remaining time before submitting, then uses a monotonic clock. A host can still enforce an independent hard stop. Omit both flags for no time limit. A timed-out turn exits with status 1. Cancellation cannot roll back work already done. See [SDK submission limits](sdk.md) for details.

`--max-turns <n>` overrides the setting for one invocation, and managed policy overrides both. The value must be a positive integer; anything else is ignored. The limit applies to the main session only: sub-agents keep the `maxTurns` from their own definition.

When the REPL reaches the limit, the conversation so far is kept. Send another message, for example `continue`, to resume. Headless runs end with `error_max_turns` and exit code 1, as before.

## Agent specs (`harnesses`)

[Harness concepts](./harness-concepts.md) explains what an Agent is and how its layers combine, the [Harness spec reference](./harness-reference.md) lists every key, and [Seeing what an Agent sends](./harness-transparency.md) shows how to inspect and compare Agents.

`eagent harness list` lists the Agents, which ones do not resolve and why, and this workspace's default Agent; `--json` prints the same data. `eagent harness show [name|file]` prints every setting an Agent resolves to, where each value comes from, values a layer set but could not apply, and the built-in tools, prompt sections, and context sources with their ids; `--json` prints the same data. `eagent harness diff <a> <b>` compares two Agents key by key; with `--prompt <text>` it also renders the first request a new session of each Agent would send for that text and lists, component by component, which prompt sections, context sources, tools, and messages one has and the other does not, the lines that changed, and the token difference of each (estimated from the text). Rendering calls no model, runs no tool or hook, and saves nothing; it starts a runtime with `<a>`'s Agent, connecting its MCP servers as a session would, so MCP tools are those servers'. It needs no model profile: when none is configured, the requests take the Anthropic protocol's shape and the output says so, while a real session still asks for a profile. An argument with a path separator or a `.json` suffix is read as a spec file. In a session, `/harness [show] [name|file]`, `/harness diff <a> <b>`, and `/harness list` show the same views, and `/harness use <name>` sets this workspace's default Agent (see below). Programs create, edit, rename, delete, export, and import Agents through the [SDK](./sdk.md#agent-management) or the `harness/*` [RPC methods](./rpc.md#methods); those writes validate every Agent before they change the file.

An Agent is a Harness spec: the model, tools, prompt, context sources, compaction, permissions, skills, sub-agents, commands, output style, MCP servers, plugins, and feature switches it uses. User-defined Agents live only in the user settings file; `harnesses` in project, local, flag, or policy settings is ignored with a warning, and the SDK and RPC refuse to write it to a project or local file.

```json
{
  "harnesses": {
    "default": { "outputStyle": "Explanatory" },
    "reviewer": {
      "extends": "default",
      "model": { "main": "sonnet" },
      "prompt": { "identity": { "file": "prompts/reviewer.md" } },
      "permissions": { "deny": ["Write", "Edit", "Bash"] }
    }
  }
}
```

- `extends` names a built-in Agent (`default` or `minimal`) or another one in `harnesses`; it defaults to `default`. Objects merge with their parent, and lists and plain values replace it. Cycles and unknown names are errors.
- `harnesses.default` overrides the built-in default and extends nothing else, so it only records what you changed. Editing it through the SDK or RPC drops values the built-in default and the top-level user settings already give; deleting it restores the built-in default.
- `harnesses.minimal` works the same way for the built-in `minimal` (see below): it extends nothing else, stores only what differs from `minimal` as it ships, and deleting it restores the shipped `minimal`.
- Text fields accept a string, `{ "text": "…" }`, or `{ "file": "…" }`. Relative paths resolve against `~/.easy-agent/`, and `~/` against the home directory.
- Unknown keys are errors, so a typo is reported instead of ignored.

### The minimal Agent

`minimal` is a built-in Agent for building your own: it keeps only Read, Write, Edit, and Bash, replaces the identity with two sentences, and sets every feature and context source explicitly, so a later release that changes a default does not change it. Run it with `eagent --harness minimal`, `-p --harness minimal`, `createAgentRuntime({ harness: { name: "minimal" } })`, RPC `initialize` with `harness: { name: "minimal" }`, or pick it in the desktop Agent list; `/harness use minimal` makes it the workspace's default Agent. `eagent harness show minimal` lists its values, each from `Agent "minimal (built-in)"`, and `eagent harness diff default minimal --prompt <text>` shows what the model stops receiving.

| Setting | `minimal` |
| --- | --- |
| `tools.include` | `["Read", "Write", "Edit", "Bash"]` (on Windows, add `PowerShell` in an Agent that extends it) |
| `prompt.identity` | A short identity |
| `prompt.instructions` | The coding instructions `default` had when `minimal` was introduced, so changes to the default instructions do not reach it (set `prompt.instructions` in an Agent that extends it to replace them) |
| `prompt.sections` | `{ "memory": false }` |
| `context` | `agentMd: true`, `agentMdMaxChars: 50000`, `memory: false`, `environment: true`, `gitStatus: false`, `skills: false`, `agents: false` |
| `skills.include`, `agents.include`, `mcpServers.include` | `[]` |
| `features` | `agentTeams: false`, `tasks: "todo"`, `autoModeClassifier: true`, `planReminder: false`, `toolSearch: "off"`, `promptCaching: true`, `experimentalBetas: true`, `retryInterruptedStreams: true`, `coerceToolInput: true`, `pairTruncatedCalls: true`, `repeatedFailureLimit: 3`, `progressRecovery: true`, `verificationReminderRounds: 4`, `subagentMaxTurns: 30` |
| `compaction` | `auto: true`, `microcompact: true` |
| `hooks.enabled`, `session.checkpoints` | `true` |

It sets nothing about permissions, the sandbox, plugins, or the model: allow and deny rules, permission modes, workspace trust, the sandbox, and hooks work as with `default`. Leaving tools out never loosens a check.

It extends `default`: a key it does not set comes from `default`, including your changes in `harnesses.default`. Its values sit at the Agent's layer, so the usual order decides what applies:

- **Top-level user settings** (the global `~/.easy-agent/settings.json` keys such as `toolSearch`) sit below the Agent: for a key `minimal` sets, its value wins. A key it does not set (the model, permission rules, `env`) comes from the user settings as before. To change one of its values for yourself, edit `harnesses.minimal`.
- **Project and local settings** of a trusted workspace, environment variables, and CLI flags sit above it and still apply, for example `toolSearch: "auto"` in `.easy-agent/settings.json`. An untrusted workspace's project settings are ignored. Lists the Agent selects (`tools`, `skills`, `agents`, `mcpServers`) come only from Agent specs, so no settings file adds a tool back.
- **Managed policy** applies over everything.

An Agent can start from it: `{ "extends": "minimal", "tools": { "exclude": ["Bash"] } }` in `harnesses`, or `defineHarness({ extends: "minimal", tools: [...] })` in the SDK, whose own tools are added to the kept list. Changes in `harnesses.minimal` reach every Agent that extends it.

### Tools and MCP servers

`tools.include` and `tools.exclude` choose the built-in and MCP tools the Agent uses, `tools.config` sets single tools, and `mcpServers.include` and `mcpServers.exclude` choose which configured MCP servers it starts.

```json
{
  "harnesses": {
    "reviewer": {
      "tools": {
        "exclude": ["Write", "Edit", "MultiEdit", "PowerShell", "mcp__github__create_*"],
        "config": { "Bash": { "timeoutMs": 300000, "maxOutputBytes": 60000 }, "Read": { "maxResultChars": 50000 } }
      },
      "mcpServers": { "include": ["github", "plugin:docs:*"] }
    }
  }
}
```

- An entry is a tool or server name, or a pattern where `*` matches any characters. MCP tools are named `mcp__<server>__<tool>`; a plugin's servers are named `plugin:<plugin>:<server>`. Names are case-sensitive.
- Without `include` everything is kept; with it, only matching names, and `"include": []` keeps nothing. `exclude` is applied after `include` and wins over it.
- A tool the Agent leaves out is not sent to the model, not listed for ToolSearch, and refused if the model calls it anyway. Sub-agents, forked skills, and teammates start from the same tools, so a sub-agent definition that lists the tool does not get it back, and neither does an `allow` rule.
- `include` applies to ToolSearch and the plan mode tools too: an `include` without `ToolSearch` sends the kept tools' schemas directly, and one without `EnterPlanMode`/`ExitPlanMode` leaves the model without them (`/mode plan` and `/mode default` still switch).
- `tools.defer` lists additional tools to load on demand. The default is `["Agent", "TaskCreate", "TaskUpdate", "MemoryWrite"]`. When ToolSearch is active, the model first sees these tools by name. Each tool's schema joins the request after discovery and stays available for that conversation, including after compaction or resume. Normal tool selection and permission checks still apply.
- Use exact, case-sensitive names in `defer`. For example, `"tools": { "defer": ["MemoryWrite"] }` keeps delegation and task creation and updates available from the first request. A child's list replaces its parent's. Set `"defer": []` to use only the tools' built-in loading rules. MCP and other tools marked for discovery stay deferred, and tools marked `alwaysLoad` always take precedence. If ToolSearch is disabled or unavailable for a request, all selected schemas are sent directly.
- A server the Agent leaves out is not started: servers from settings and `.mcp.json`, plugin servers, servers an editor passes over ACP, and ones added with `runtime.connectMcpServers()` (reported as skipped). `.mcp.json` approval still applies to the servers the Agent keeps.
- The lists come only from the Agent's spec, so project and local settings cannot add a tool or server back. As with other lists, a child's list replaces its parent's along `extends`.
- `/harness`, `eagent harness show`, and `runtime/inventory` show left-out tools as off and left-out servers with status `disabled`, each with the list and Agent that turned it off. Names in the tool lists that match no built-in tool are printed as a warning when the runtime starts (MCP tool names are not checked, since servers connect later).
- Set `tools.compactShellResults` to `true` to omit a repeated command from the start of a matching shell result sent to the model. This applies to multiline commands and commands longer than 256 UTF-16 code units. The original tool call, output, status and saved history remain available. The default is `false`. This setting is independent of the tool descriptions.
- Set `tools.compactDescriptions` to `true` for shorter built-in tool and parameter descriptions in model requests. The default is `false`. This leaves the same tools available, preserves parameter validation and permissions, and keeps full descriptions for search. Tools without concise help, including MCP and SDK tools, retain their original descriptions. Compare the first request with `eagent harness diff default <agent> --prompt <text>` and check tool use over a full session before adopting it.
- `tools.config.Bash.finishReserveMs` and `tools.config.PowerShell.finishReserveMs` cap time reserved for reporting on a timed submission. The reserve is the smaller of 15% of the submission time and this cap (default 15000 ms, integer 0–2147483647). A foreground command can run until its own limit or the start of the reserve, whichever comes first. Once in the reserve, new foreground commands return an error without starting. Zero disables the reserve. The hard deadline still applies. Background commands and unlimited submissions have no reserve.
- `tools.config` is keyed by exact tool name. `timeoutMs` is the timeout of a Bash or PowerShell command whose call sets none (built-in 120000; the tool's description tells the model the value), `maxTimeoutMs` the longest timeout a call may set (built-in 600000; a longer one is lowered to it, with a note in the result), `maxOutputBytes` the output of each stream kept for the model, its beginning and end (built-in 30000; when more was printed, the whole output goes to a private file under the system temp directory, named in the result and removed when the session closes), `persistCwd` whether a Bash command starts in the directory the last one ended in (built-in true; a directory outside the allowed roots, or one that no longer exists, sends the next command back to the project root with a note), `background` whether Bash may run commands in the background with `run_in_background`, read with BashOutput and stopped with KillBash (built-in true; commands that would run in the sandbox are refused, and background commands are stopped when the session closes), `maxResultChars` the characters of any tool's result before it is truncated (built-in 100000 unless the tool sets its own), `maxLines` the lines Read returns when the call sets no `limit` (built-in 2000; the result of a longer file gives its line count and the offset to read on from), and `maxLineChars` the characters of one line Read keeps before it cuts the rest (built-in 2000). A Read result also ends at the last whole line within its size: `maxResultChars` when the Agent sets it for Read, otherwise an eighth of the main model's context window at four characters a token, at most 100000 (16000 characters for a model whose window is unknown). The tool's description tells the model these Read limits. A name that matches no built-in tool, `timeoutMs`/`maxTimeoutMs`/`finishReserveMs`/`maxOutputBytes` on another tool than Bash and PowerShell, `persistCwd`/`background` on another tool than Bash, or `maxLines`/`maxLineChars` on another tool than Read, is printed as a warning when the runtime starts; an invalid value is a spec error. A child's `tools.config` replaces its parent's as a whole.
- Read streams text in chunks. Even a small page scans the file to count lines and check for later edits. `tools.config.Read.rejectBinary` defaults to `true` and refuses NULs and invalid text encodings. UTF-8 and UTF-16 with a byte-order mark are supported. `readNotebooks` defaults to `true` and shows Jupyter cell types and source without outputs. Use `false` for the raw JSON. `maxNotebookBytes` limits parsed notebooks to 16 MiB by default.
- Read returns small images unchanged. When `tools.config.Read.resizeImages` is enabled (default), Read can return a PNG preview of a JPEG, non-interlaced PNG or the first frame of a GIF exceeding 3.75 MiB. `maxImageBytes` limits source files to 32 MiB by default. Previews accept up to 16 megapixels and preserve the original file. Other oversized images, including WebP, need to be resized before reading. Images attached to a user message are unaffected.
- `tools.config.Grep.maxResults` defaults to 200 output lines and `tools.config.Glob.maxResults` to 100 paths. Both tools accept a smaller `limit` per call and default to 16000 characters per result (`maxResultChars`). A truncated result gives the total. Both skip `.git` by default, even with `tools.respectGitignore` disabled. Set `excludeGit` to `false` on a tool to include it. Glob sorts by modification time, newest first. Set `tools.config.Glob.sortByMtime` to `false` for path order.
- Grep supports `output_mode` values `content` (default), `files_with_matches` and `count`. Use `ignore_case`, `multiline` (dot matches newlines) and `context` (up to 1000 lines on either side). The count is the number of matching lines per file, or the number of matches per file when `multiline` is enabled. Without compatible ripgrep, Grep uses JavaScript regular expressions and still applies `include`, `.gitignore` and `.ignore`. In this fallback, `tools.config.Grep.maxFallbackBytes` limits each file to 16 MiB by default. The result reports skipped oversized files.
- `tools.readBeforeEdit` (default `true`) makes Edit and MultiEdit change a file, and Write overwrite one, only after the session has read it with Read and only while its content is unchanged since; the tools' own changes count as reads. Creating a file, or writing over an empty one, needs no Read. A sub-agent starts with the reads of the Agent that started it, `/clear` and switching sessions forget them, and `false` turns the check off. With or without it, Edit, MultiEdit, and Write keep a file's line breaks, byte-order mark, and UTF-8 or UTF-16 encoding, and Edit and MultiEdit refuse a file that is not valid text in its encoding.
- Tool lists and tool settings apply from the next model request after an edit; server lists apply when servers start, so restart after changing them.

### Prompt and context sources

`prompt.identity` replaces the identity text, `prompt.sections` turns the dynamic sections off, replaces their text, moves them, or adds new ones, and `context` chooses which sources the built-in sections load.

```json
{
  "harnesses": {
    "reviewer": {
      "prompt": {
        "identity": { "file": "prompts/reviewer.md" },
        "sections": {
          "memory": false,
          "review-rules": { "file": "prompts/review-rules.md", "after": "agent_md" },
          "language": { "after": "instructions" }
        }
      },
      "context": { "gitStatus": false, "skills": false }
    }
  }
}
```

- The system prompt has a static block (`identity`, then `instructions`, the coding instructions) and a dynamic block with the sections `output_style`, `language`, `environment`, `agent_md`, `memory`, `session_instructions`, `skills`, `agents`, and `team`, in that order. `eagent harness show` lists them as `prompt_section:<name>`.
- `prompt.identity` takes the text forms above and replaces the two built-in identity paragraphs; an empty string leaves the identity out.
- `prompt.instructions` takes the same forms and replaces the built-in coding instructions (how to work on code, which tools to prefer, how to verify); an empty string leaves them out. An Agent that is not about code, such as a support desk, sets its own. An output style that sets `keepCodingInstructions: false` leaves out the instructions, the Agent's included.
- A `prompt.sections` entry is `false` (leave the section out), `true` (keep it), or an object. In an object, `text` or `file` (not both) replaces a built-in section's text, or adds a section under a new name; `after` names the section it follows, and `"after": "instructions"` puts it first in the dynamic block. An added section without `after` goes last, and several sections after the same one keep the built-in order, then the order in the spec. `identity` and `instructions` cannot be listed here; set `prompt.identity` and `prompt.instructions` instead.
- A name that is neither a built-in section nor an added one, an `after` that names no section or the section itself, and `after` entries that form a cycle are printed as warnings when the runtime starts; those sections keep their own place.
- `context.agentMd`, `context.memory`, `context.environment`, `context.gitStatus`, `context.skills`, and `context.agents` (all `true` by default) turn off one source each: the AGENTS.md and AGENT.md files, the memory index (the memory instructions stay; turn the `memory` section off to drop both), the working directory, date, and operating system, the git branch, status, and latest commit, the skill listing, and the sub-agent listing. A section the Agent turns off or replaces does not read its source.
- `context.agentMdMaxChars` (default `50000`) bounds the characters of AGENTS.md and AGENT.md content in the prompt. A file whose content repeats a file nearer the working directory loads once, as the nearer file. Files nearest the working directory are kept first; the first file that does not fit is cut, at a line break where possible, with a note naming the file, and the files beyond it are named as not loaded. The note tells the model to Read the rest only for files in the working directory; Read cannot reach the user-wide file or a parent directory's. `/context` and `runtime/inventory` follow the same limit, and the inventory gives the reason for a file left out.
- `context.gitStatusMaxChars` (default `2000`) bounds the changed-file list of the git snapshot. A longer list is cut to whole lines and followed by the number of changed paths; the branch and the latest commit stay. A status too long for Easy Agent to read whole is reported as a lower bound.
- `/context` and `runtime/inventory` leave out rule files and the memory index the Agent does not load, and the inventory gives the reason. `/harness` shows each section and source as on or off with the reason, and which text replaces a section.
- The session builds its system prompt once and keeps it so the provider can cache it. A change to a dynamic section (an edit to the Agent, or to AGENTS.md or the memory index) reaches the model from the next turn as a context update at the end of the conversation, and the prompt itself stays. A change to `prompt.identity` or `prompt.instructions` rebuilds the prompt, so the next request writes the prompt cache again. A section whose text changes every turn would add an update every turn; text from `file` is read when the Agent is resolved, so edit the file and the next turn picks it up.
- `--dump-system-prompt --harness <name|file>` prints the prompt an Agent sends.
- A child's `prompt.sections` replaces its parent's as a whole, as `tools.config` does.

### Compaction

```json
{
  "harnesses": {
    "long-runs": { "compaction": { "autoThreshold": 0.6, "keepRecentMessages": 12 } },
    "manual": { "compaction": { "auto": false, "microcompact": false } }
  }
}
```

- `compaction.auto` (default `true`) checks the conversation before a turn and before each subsequent model request in that turn. Each check clears eligible old results first, then summarizes at most once if the conversation still exceeds the threshold. A model rejection for excessive input can trigger one additional compaction. Setting this to `false` disables automatic summaries. You can still run `/compact`. To keep all tool results as well, turn off `compaction.microcompact`.
- `compaction.autoThreshold` accepts a fraction greater than 0 and at most 1 of the effective window, which reserves space for the model's output. The default leaves a buffer of 13000 tokens, scaled down for windows under 200000. The threshold cannot exceed the blocking limit. Both `runtime/inventory` and `/context` show the effective threshold.
- `compaction.microcompact` (default `true`) clears old successful results of Read, Grep, Glob, Bash, PowerShell, BashOutput, WebFetch, WebSearch, and LSP from the model's view. It replaces text results with a short note identifying the call. Older images, including image reads with captions, can also be cleared. Failed calls and results of operations such as Edit and Write stay visible. The session, transcript and clients retain the original results until a full summary. Resuming a session starts with no results cleared.
- `compaction.microcompactThreshold` (default `0.5`) sets the share of the effective window that triggers clearing. The auto-compaction threshold caps it. `compaction.microcompactIdleMinutes` (default `60`) also triggers clearing on the first turn after that much idle time. Set it to `0` to disable idle clearing.
- `compaction.microcompactMinMessages` (default `10`) sets the minimum history length for clearing. `compaction.microcompactMinChars` (default `1000`) sets the minimum text length. Clearing skips results when the replacement note would be at least as long as the result.
- `compaction.keepRecentMessages` (default `8`) protects the newest messages from clearing. A summary keeps that many recent messages when the history is longer. It keeps tool calls and results together and drops older pairs if the tail is too large. Unanswered user prompts and their attachments stay verbatim even in a short conversation.
- `compaction.summaryMaxTokens` (default `8000`) caps summary output within the model's limits. The built-in summarizer requests a single summary and discards analysis drafts. A response that hits its output limit or has an incomplete summary tag gets one retry with a shorter summary requested. A second failure leaves the history intact.
- `compaction.summaryResultChars` (default `4000`, minimum `4`) controls how much text to keep from the beginning and end of each tool result in the summary request. Images and documents become placeholders. Reasoning blocks are omitted. The oldest messages are removed if needed to fit the summary model's window. If the model still rejects the input as too long, `compaction.summaryTrimRetries` (default `3`, range `0` to `10`) allows progressively smaller requests. The summary states how many messages it does not cover.
- `compaction.restorePlan` (default `true`) brings back open plan items and the current plan file after a built-in summary. `compaction.restoreFiles` (default `5`, `0` for none) adds the most recently read or edited files, newest first. Only successful Read, Edit, MultiEdit and Write calls in the summarized portion qualify. Files still present in the retained tail are skipped. Each file must pass the current read permission and workspace checks. Notebooks contribute cell sources only.
- `compaction.restoreFileBytes` (default `1000000`, maximum `10000000`) excludes larger files. Binary files are skipped. `compaction.restoreTokens` (default `20000`) bounds restored content including headings and separators. Restored content can use at most a quarter of the auto-compaction threshold and must fit beside the summary and preserved messages. A partial file includes a note with the next line to read.
- `compaction.contextWindow` sets the window size, as `EASY_AGENT_MAX_CONTEXT_TOKENS` does; the variable wins over the spec.
- An SDK runtime can replace the summary request with its own strategy (`createAgentRuntime({ compaction })`, see [Custom compaction](./sdk.md#custom-compaction)). The settings above still decide whether and when it runs. The strategy is code of the SDK caller and runs in that process, not a setting: no settings file, Agent spec, or environment variable selects one.
- The settings apply from the next turn after an edit.

### Feature switches

Each canonical switch resolves through the same priority order above. A process variable does not override explicit session settings or managed policy. General reasoning is shared by settings and Harness under `reasoning`; protocol-specific options belong to the profile.

| Key | Default | Same as | Order against the spec |
|---|---|---|---|
| `features.agentTeams` | `false` | `EASY_AGENT_TEAMS`, `--agent-teams` | the variable and the flag can turn it on over the spec |
| `features.tasks` | `"task"` | `/tasks task\|todo` in a session | the session's `/tasks` changes it for that session |
| `features.toolSearch`, `features.toolSearchAutoThreshold` | `"on"`, `10` | `toolSearch`, `toolSearchAutoThreshold`, `--tool-search` | files, explicit flags, then policy |
| `reasoning.mode` | `"auto"` | `reasoning.mode`, `EASY_AGENT_REASONING` | environment, explicit overrides, then policy |
| `reasoning.budgetTokens` | unset | `reasoning.budgetTokens`, `EASY_AGENT_REASONING_BUDGET_TOKENS` | same order; positive integer |
| `reasoning.effort` | unset | `reasoning.effort` | explicit overrides, then policy |
| `features.promptCaching` | `true` | `EASY_AGENT_DISABLE_PROMPT_CACHING` | environment, explicit overrides, then policy |
| `features.experimentalBetas` | `true` | `EASY_AGENT_DISABLE_EXPERIMENTAL_BETAS` | environment, explicit overrides, then policy |
| `features.maxRetries` | `10` | `EASY_AGENT_MAX_RETRIES` | environment, explicit overrides, then policy; 0 disables retries |
| `features.maxTurns` | unset | `maxTurns`, `--max-turns` | project and local settings and the flag win. Defaults are 50 for Headless and SDK and 200 for the REPL. |
| `features.subagentMaxTurns` | `30` | none | A sub-agent's own turn limit takes precedence. |
| `features.retryInterruptedStreams` | `true` | none | Retry a transient failure after text or thinking within the existing retry budget. A tool call or an interrupt prevents replay. |
| `features.repeatedFailureLimit` | `3` | none | Warn the model on the second consecutive failure with the same tool, arguments and error. Stop on reaching this limit after the warning. Use 0 to disable or an integer of 3 or more. |
| `features.progressRecovery` | `true` | none | Remind the model to focus extended investigation and verification on the requested outcome. A successful Edit, MultiEdit or Write may renew the three-continuation budget once per request. Output and total turn limits stay unchanged. Set to false to omit these prompts and keep one budget throughout. |
| `features.verificationReminderRounds` | `4` | none | Set the first verification reminder to 1–9 inspection rounds after a successful file edit. Requires `progressRecovery` and `planReminder`. This timing leaves required checks, the output budget and retries unchanged. |
| `features.coerceToolInput` | `true` | none | Accept JSON boolean and numeric strings in explicitly typed fields before schema checks and permissions. String fields and ambiguous types stay unchanged. |
| `features.pairTruncatedCalls` | `true` | none | On an output cutoff, retain earlier complete tool calls paired with error results. The final potentially partial call is discarded. No tool in that response executes. |
| `features.autoModeClassifier` | `true` | none | |
| `features.planReminder` | `true` | none | |
| `session.checkpoints` | `true` | `checkpointingEnabled`, `EASY_AGENT_DISABLE_CHECKPOINTING` | environment, explicit overrides, then policy |
| `session.autoTitle` | `true` | `autoTitle` | explicit overrides, then policy |

- `features.tasks` selects either `"task"` for a persistent task list (TaskCreate, TaskList, TaskGet, TaskUpdate) or `"todo"` for a session-only list (TodoWrite). `/tasks` marks the Agent's choice as the default. When ToolSearch is active, the default Agent offers TodoWrite directly in todo mode and loads the persistent task tools on demand in task mode. The Agent can adjust when TaskCreate and TaskUpdate load through `tools.defer`.
- Progress reminders count a batch of Read, Grep, Glob, Bash or PowerShell calls as one round. After three successful rounds including a Read, an Agent with editing tools can be prompted to implement a requested change. After eight rounds a second prompt asks what is still missing. Read-only Agents get a neutral prompt. After a successful file edit the count restarts. The first reminder asks the Agent to check for missing requirements and concrete failures. For a short task, try `"features": { "verificationReminderRounds": 2 }` to ask after two rounds instead of four. At ten rounds a separate reminder asks the Agent to stop expanding optional tests. Each reminder is sent at most once per request. A command's exit status never establishes that the task is complete. If the model exhausts its output during verification, the continuation asks it to report what it verified and any remaining gaps.
- Plan Mode, an open plan, a plan update or `features.planReminder: false` suppresses the extra round reminders. A failed edit does not trigger verification or a new edit prompt.
- `features.planReminder` adds a hidden `[plan-reminder]` message after eight tool rounds in which the model did not update its plan while items are still open. It lists up to ten open items and names the tool that updates them. The count restarts after each plan update or reminder, it skips a team's shared task list, and `false` turns it off.
- `session.autoTitle` names a session after the first task. The background model (`modelRoles.background`, else the session's model) skips standalone greetings and slash commands, then reads the first task and answer to write a short title, recorded in the trace as a `title` request. A title the user gave is never replaced, and a failed request leaves the session listed by its first prompt. It applies to sessions the terminal UI and the desktop client open, and to SDK and RPC sessions created with `autoTitle: true`.
- `features.autoModeClassifier: false` keeps Auto Mode from calling the classifier. Deny rules, the blocked shell commands, read-only tools and commands, and `allow` rules decide as before, and an action none of them decides asks you instead of the classifier.
- `eagent harness show` lists each switch with the layer its value came from.

### Skills and sub-agents

`skills.include` and `skills.exclude` choose the skills the Agent uses, and `agents.include` and `agents.exclude` the sub-agents it can start. They apply to built-in sub-agents and to skills and sub-agents from the user and project directories and from plugins.

```json
{
  "harnesses": {
    "reviewer": {
      "skills": { "exclude": ["deploy", "docs:*"] },
      "agents": { "include": ["Explore", "code-reviewer"] }
    }
  }
}
```

- Entries match names exactly or by `*` patterns, with the rules of the tool lists above. A plugin's skills and sub-agents are named `<plugin>:<name>`.
- A skill the Agent leaves out is not listed to the model, not activated by a matching file, and refused when the model calls it with the Skill tool or you type `/<name>`; the message names the list that left it out. A sub-agent it leaves out is not listed, and the Agent tool refuses it, including the default `general-purpose` when the call names no type and a forked skill's agent.
- The lists come only from the Agent's spec. A project skill or sub-agent with a left-out name stays out.
- `/skills` and `/agents` list the kept ones and name the ones left out, `/harness` lists them with the reason, and `runtime/inventory` returns them with `enabled: false` and the reason. `getCapabilities()` returns only the kept ones. Names that match no loaded skill or sub-agent are printed as a warning when the runtime starts.
- The lists apply from the next turn after an edit; the listing change reaches the model as a context update.

### Sub-agents as overlays

Every sub-agent runs as a Harness overlay: values over a base Agent, composed with the parent's Agent into one snapshot it uses for its whole run.

- Built-in `Explore` receives only Read, Grep, Glob and Bash from the parent's tools. It checks Bash commands against the [read-only rules](./bash-read-only-security.md) and rejects background execution and requests to bypass the sandbox before checking permissions.
- A Markdown definition (built in, `~/.easy-agent/agents/`, `.easy-agent/agents/`, or a plugin) is an overlay over the parent's Agent. Its frontmatter maps to Harness keys: `model` to `model.main`, `tools` and `disallowedTools` to `tools.include` and `tools.exclude` (by exact name, in the listed order), `maxTurns` to `features.maxTurns`, `permissionMode` to `permissions.mode`, and the body to `prompt.identity`, which stays the whole system prompt. `isolation` stays the default the Agent tool's `isolation` can override. What a Markdown sub-agent sends to the model is unchanged.
- An Agent can run as a sub-agent too: `default`, `minimal`, and every Agent in `harnesses`. `Agent({ subagent_type: "minimal", ... })` runs with the prompt, tools, model, and settings that Agent would have as the main Agent, except that its prompt lists no sub-agents and no team (a sub-agent starts neither) and it never gets the Agent tool. Its spec's `model.main`, `features.maxTurns`, and `permissions.mode` apply the way the frontmatter fields do; a value it only inherits from settings files does not. A forked skill's `agent` can name an Agent the same way.
- Names: a Markdown definition wins over an Agent of the same name, so existing definitions keep their meaning; `harness:<name>` always names the Agent. `agents.include` and `agents.exclude` apply to Agents by their name as well. An Agent is listed to the model only when the parent's `agents.include` names it exactly (listing every Agent would change every prompt); listed Agents show `[agent]` and the spec's `description`. An Agent that does not resolve is refused with the reason.
- A sub-agent is never wider than its parent:
  - Tools: only tools in the parent's pool that its own lists keep. A tool, MCP server, skill, or rule file the parent's Agent leaves out stays out, and a call to it is refused with "Left out by the parent Agent".
  - Directories: it works in the parent's working directory or a worktree made from it, with the parent's additional directories; no overlay key adds one, and a worktree's own settings files are not read.
  - Permissions: its mode is the one it asks for, capped at the parent's current mode (`plan` < `default` < `auto`). It gets the parent's `allow` rules only; its own `deny` rules are added to the parent's.
  - Plugins, command hooks, the sandbox, request records, and checkpoints are the parent's. So are code components: SDK tools only through the tool pool, plugin code (tools, prompt sections, permission steps, hooks, compaction strategies) only for plugins the parent keeps, and a code prompt section the parent turns off or replaces never runs in the sub-agent.
  - The Auto Mode classifier and Agent Teams are on only when they are on for the parent.
- Whatever a sub-agent asked for beyond those limits is narrowed, not refused: the result the parent model sees lists each one under `warnings` ("Limited to the parent's: …"), and the `subagent` decision record names them in `narrowed`.
- The snapshot is taken when the sub-agent starts and is the same in the foreground, in the background, in a worktree, and as a teammate. A sub-agent does not pick up settings edits made while it runs.

### Request records

Every model request leaves a record: the main loop, sub-agents, the Auto Mode classifier, WebFetch and WebSearch, and compaction. `trace.level` decides whether records are written to disk:

- `summary` (default) appends them to `<session-id>.trace.ndjson`, next to the session's transcript in `~/.easy-agent/projects/<project>/`. The file has the transcript's permissions (owner only), is never uploaded, follows `cleanupPeriodDays` (a file older than the period is removed at startup, and `0` removes every file and writes none), and goes away with `deleteSession()`. A session that keeps no transcript (Headless, `persist: false`) writes none either.
- `off` writes nothing. The latest record of each session stays in memory either way.
- `full` writes what `summary` writes and adds, for each request, the body actually sent, the model's output, and the raw stream events, redacted (see [Full records](#full-records)).

```json
{ "harnesses": { "default": { "trace": { "level": "off" } } } }
```

A record never holds text from the request. It lists each part of what was sent, measured after prompt-cache markers are placed: the system prompt by section (`prompt_section:identity`, `prompt_section:environment`, a sub-agent's prompt as `agent:<source>:<type>`), with each loaded rule file (`rule:<path>`), the memory index (`rule:memory`), and each line of the skill and sub-agent lists (`skill:<source>:<name>`, `agent:<source>:<name>`) as parts of their own; each tool schema (`tool:<name>`); and each message with its source (`user_input`, `assistant`, `tool_result`, `plan_attachment`, `background_notification`, `context_update`, `hook_output`, `compaction_summary`, ...). A message that holds more than one source has `parts`: the deferred tool list ToolSearch puts in front of the first message, and the context a UserPromptSubmit hook puts before the prompt, are split from the rest. For the Anthropic protocol `bodyBytes` is the size of the body sent and `envelopeBytes` the part of it outside the system prompt, tools, and messages, so every byte is accounted for. `/context` and `session/context` read the latest main-loop record (see [Context breakdown](./sdk.md#context-breakdown)). Each part has its size in UTF-8 bytes, an estimated token count, and the first 16 hex digits of its SHA-256. The record adds the purpose, the request it was made for (a sub-agent's or the classifier's parent), the session and turn ids (the turn id is the `messageId` of the turn's transcript messages), the model, the request parameters (max tokens, thinking, effort, beta headers, tool choice, ToolSearch, prompt caching and its markers), and the outcome: stop reason, the usage the provider reported, duration, time to the first event, attempts, and retries. For OpenAI and Gemini profiles the parts are measured on the request before it is translated, and `wireBytes` gives the size of the body actually sent. Retries the Anthropic SDK makes inside one attempt are not counted.

Main-loop requests are also counted by the provider when it can: Anthropic-protocol requests to `api.anthropic.com`, or to a profile with `"countTokens": true`. Beside each request, Easy Agent asks the token-counting endpoint (`/v1/messages/count_tokens`) for the request as sent, and for the system prompt and the tool list against a one-message probe; those two counts are kept while the system prompt and tools stay the same, so a session mostly makes one counting call per request. The record's `tokenCount` then holds the provider's input tokens for the system prompt, the tools, and the messages, which add up to its `total` for the request: whatever the tools add besides their schemas counts with the tools, and the request's own framing with the messages. Counting never delays or fails a request. An endpoint that rejects it (most compatible gateways answer 404) has `tokenCount: { "status": "unsupported" }` and is not asked again for that model until Easy Agent restarts; a count that fails otherwise has `"failed"` and the next request is counted again. Requests of other purposes, OpenAI and Gemini profiles, and an Agent with `trace.level` `off` are not counted, and their records have no `tokenCount`. Counting is free on the Anthropic API but has its own rate limit; turn it off for a profile with `"countTokens": false`:

```json
{
  "models": {
    "sonnet": { "protocol": "anthropic", "model": "claude-sonnet-4-6", "apiKey": "${EASY_AGENT_API_KEY}", "protocolOptions": { "anthropic": { "countTokens": false } } },
    "gateway": {
      "protocol": "anthropic",
      "model": "claude-sonnet-4-6",
      "baseURL": "https://gateway.example",
      "apiKey": "${GATEWAY_API_KEY}",
      "protocolOptions": { "anthropic": { "countTokens": true } }
    }
  }
}
```

The file is JSON lines. A `trace_meta` line starts it; `segments` lines give the sections of a system prompt or the tools of a tool list once, under the hash a request names; each `request` line is one finished request, whose `messages.segments` lists only the messages that differ from the previous request of the same main loop or sub-agent, with `messages.reused` naming that request and how many leading messages are the same. A request whose count settled after the request line was written gets a `token_count` line with its `requestId`. Each `decision` line is one decision (see [Decision records](#decision-records)). At `full`, `content` lines come before the request that first names them. A `dropped` line says how many records before it were not written because too many were waiting (at most 2000 wait per file). Readers skip line types they do not know. The name does not end in `.jsonl`, so earlier versions, which read every `*.jsonl` there as a transcript, leave it alone.

#### Full records

`trace.level: full` is for debugging providers and prompts. It replaces the `EASY_AGENT_DEBUG_STREAM` log: every request of the session is kept with its context in the session's record file instead of one process-wide log. The variable still works for now; it warns once per process that it is deprecated.

```json
{ "harnesses": { "debug": { "trace": { "level": "full" } } } }
```

What a `full` request line adds is `content`:

- `body`: the body as sent on the wire, key by key in order. For OpenAI and Gemini profiles this is the translated body, not the Anthropic shape the summary measures. Small values are inline (`{ "value": … }`); a large one names a `content` line (`{ "blob": "<hash>" }`), and a conversation array (`messages`, `input`, `contents`) names one line per item (`{ "items": ["<hash>", …] }`). `bodyHash` is the first 16 hex digits of the SHA-256 of the body text sent: when nothing was redacted, left out, or cut, joining the parts reproduces that text byte for byte.
- `output`: the model's output as content blocks; `events`: the raw stream events of the last attempt (at most 10,000 events or 2 MiB; `eventsTruncated` when more came).
- `endpoint` (OpenAI, Gemini) and `headers`: the request headers Easy Agent sets. Credential headers and every header the profile adds keep their name with the value `[redacted]`; query values in the endpoint are redacted.
- `redactions`, `omitted`, `truncated`: how many values were redacted, how many images and other inline data were replaced by `[omitted <type>: <bytes> bytes, sha256 <hash>]`, and how many content lines were cut.

Each `content` line holds one value under the hash of its JSON as sent and is written once per file, before the first request that names it, so the messages a request repeats from the previous one, the system prompt, and the tool list cost one line each. A value whose JSON exceeds 1 MiB keeps its first 64 KiB (`truncated: true`, `head`) and its full size (`bytes`), and the body of a request that names it no longer rebuilds. A file stops taking `content` lines at 128 MiB; later requests have `content.skipped: "budget"` and keep their summary. Sessions without a record file (`persist: false`, `cleanupPeriodDays: 0`) keep no content.

Redaction runs before anything is written: the profile's API key and header values (and their URL and JSON encodings) wherever they appear; string values under sensitive names (`apiKey`, `authorization`, `password`, `token`, `secret`, `credentials`, …); values assigned to such a name in text (`"password": "…"`, `API_KEY=…`); and known secret formats in text (Anthropic and OpenAI style API keys, AWS access keys, GitHub and Slack tokens, Google API keys, JSON Web Tokens, `Bearer`/`Basic` credentials, PEM private keys). Free text can hold a secret in any shape, so redaction cannot find all of them: a password typed into a prompt or a key in an unknown format is written as it was. Treat a `full` file as sensitive, and turn `full` off where that matters. The transcript itself is never redacted.

Cost: on a 30-turn session against the fixture model (`npm run perf:trace`), `summary` writes 0.8× the transcript's size and `full` 3.5×. The content is built after the request finishes, never before it is sent: about 8 ms for a 240-message request seen for the first time (a resumed session) and about 1 ms for each following request, whose earlier messages were built before. Requests are byte-identical at `summary` and `full`.

#### Decision records

Besides requests, the record file holds the decisions the runtime made between them, one `decision` line each, at `summary` and `full` (never at `off`):

- `permission`: every tool call's permission check: the tool, the mode, what the check returned (`checked`), the deciding step and the steps consulted (`path`), the rule that matched, a boundary that overrode a step, a PreToolUse hook's override, and for an ask how it was answered (`allow_once`, `allow_always`, `deny`, or `auto_deny` when the session cannot ask). `outcome` is `allow` or `deny`, the same verdict as the `permission.decided` event and the tool result.
- `hook`: every hook run, settings (`hookType: "shell"`, with the program it runs and the hash of its command, never the command) or SDK (`"sdk"`, with its id): the event, the tool it matched, the exit code, the outcome (`success`, `blocking`, `non_blocking_error`, `cancelled`, `timeout`, `failed`), its duration, and what its output did (a permission, a block, the bytes of context it added, a stop).
- `compaction`: what started it (`auto`, `reactive`, `manual`, or `micro` for clearing old tool results), the strategy (`built-in` or the runtime's), the messages and estimated tokens before, the threshold, the messages after, the results cleared (`clearedResults`) and the messages left out of the summary request (`droppedForSummary`), and the summary request it made (`requestId`), or the error when it failed. Clearing gives `idle` or `threshold reached` as its reason.
- `model_route`: which model a side request (compaction summary, Auto Mode classifier, WebFetch) used: the role, the candidates in the order they are considered (the role's profile, the session's model, the main model) and whether each was set, the one chosen, and its `requestId`, the id of the request record it led to. A role that names a profile that does not resolve is `failed` with the error.
- `tool_search`: the mode (`select` or `keyword`), the query as size and hash (its text only at `full`, redacted), the deferred tools whose schemas it loaded, how many names it asked for do not exist, and the MCP servers still connecting.
- `skill`: a conditional skill that became visible (`activated`, with the paths that matched) and a skill whose instructions entered the context (`invoked`, through the Skill tool or a slash command, inline or in a forked sub-agent); `outcome` is `activated` or `loaded`, and a Skill call that was turned down is `rejected` with the reason.
- `subagent`: a sub-agent starting: its name, where its definition comes from (`built-in`, `user`, `project`, `plugin`, or `harness`) and its file, the Agent it runs with and the parent's (name and hash), how it runs (`foreground`, `background`, or `teammate`, and `isolation`), its model, permission mode, turn limit, and tools, and what it asked for beyond the parent's limits (`narrowed`). `agent` names the sub-agent; its request records and decisions carry the same `agent`, and its first request's parent is the request that started it.

Every decision has an id, its kind, the component that decided (`source`), the time, the session and turn ids, the sub-agent it ran in (`agent`), the tool call it was about (`toolUseId`), and `parentRequestId`: the model request whose work led to it, such as the request that made the tool call, so it can be placed among the requests. A decision never holds the text of the conversation, of tool input, or of hook output; the input it was about is given as its size, hash, and field names (`input`). Recording a decision never changes it: the record is copied, and a failure to build or write it is dropped. A recorded decision costs a few microseconds.

#### Reading records (`eagent trace`)

`eagent trace` prints a saved session's requests and decisions, oldest first. It reads through the SDK's trace reader (see [Request and decision records](./sdk.md#request-and-decision-records)) and nothing else: it starts no runtime, applies no settings, runs no retention cleanup, and calls no model, tool, hook, or recorded command. It writes nothing.

```sh
eagent trace                                  # the latest session of this workspace
eagent trace 3f2a1c9e --kind decision --decision permission,hook
eagent trace 3f2a1c9e --agent general-purpose:1765432100000 --all
eagent trace 3f2a1c9e --request 1b2c3d4e      # one request, and what it led to
eagent trace 3f2a1c9e --request 1b2c3d4e --content --json
eagent trace sessions                         # the saved sessions to choose from
```

A session or request can be given by the start of its id. Filters are those of the query: `--kind` (`request`, `decision`, `token_count`), `--decision` (decision kinds), `--purpose` (request purposes), `--turn`, and `--agent`; each list flag takes comma-separated values or repeats. `--limit` sets the records per page (default 50, at most 500); a page that has more ends with the `--cursor` to read on, and `--all` reads every page. `--json` prints the page as `runtime.readTrace()` returns it (with `--all`, the pages joined: entries in order, `skippedLines` and `dropped` added up, the last `cursor`), so a script gets the same fields as the SDK.

The text timeline has one line per record: the time (UTC), the id's first eight characters, the kind, the sub-agent (`<type id>`), and what happened, with the component that decided in brackets. Records whose parent request is on the page are indented under it, so a sub-agent's requests and decisions sit under the request that started it; a record whose parent is on another page shows `↳ <parent>`. A second line holds notes on where each figure comes from and what is missing:

- `prompt ~N tok (estimate)`: the runtime's estimate of the system prompt, tools, and messages. `in N / out N tok` is the usage the provider reported, and `(provider count)` a count from the token-counting endpoint.
- The body: `no body (recorded at summary)`, `no body (content budget spent)`, `body incomplete` (a content line is missing or cut), `body left out of this page` (too large; `--request` reads it), or `body recorded`. `content N redacted, N left out, N cut before writing` says what redaction changed.
- Under the timeline, what the page could not read: no record file (nothing was recorded at `off`, or the file was removed by `cleanupPeriodDays`), damaged lines that were skipped, records that could not be written, and a last line still being written.

`--request` prints every field of the request (sizes by part, parameters, result, retries, the provider count) and each decision it led to in full. With `--content` it adds the body as recorded at `full`: after redaction, so it is what the record holds, not what was typed.

Exit status 0 means the records were read, also when there are none; 1 means they cannot be read, and the error code is printed (`[easy-agent] trace: <message> (<code>)`, or `{ "error": { "code", "message" } }` with `--json`): `not_found` (no such session or request, or a workspace with no saved sessions), `invalid_argument` (an invalid filter or limit, or an id prefix that fits more than one), or `trace` (the record file cannot be read as the session's). 2 means the command line is not valid (`usage`).

In the terminal UI, `/trace` opens the same timeline for the current session, full screen, also while a turn runs: ↑/↓ select a record, PgUp/PgDn page, `g`/`G` go to the first or last, Enter (or →) opens a record's details (a request with the requests and decisions it led to, read when opened; a decision in full), Esc or ← goes back, `r` reads again, and Esc or `q` closes the view. It reads with `getTrace()` 100 records at a time and reads the next page as the selection nears the end; records a running turn finishes appear while the view is open. After `/resume` it shows the resumed session's records. The view is never sent: the conversation, the token budget, and the next request are the same as without it. A permission or question the turn waits on shows over the view, which keeps its place. Other clients get a pointer to `eagent trace`, `getTrace()`, and RPC `session/trace` instead.

`--harness <name|file|package>` selects the Agent for one run: a name from `harnesses`, a spec file (an argument with a path separator or a `.json` suffix), or a [Harness package](./harness-packages.md) (a `.mjs`/`.js` module, a package directory, or `npm:<name>`). A spec file or package is used for that run only and never written to the settings. It works for the terminal UI, Headless (`-p`), `--dump-system-prompt`, RPC (as the default for `initialize`), and ACP. The SDK takes `createAgentRuntime({ harness: { name } })` or `{ spec }`, and RPC `initialize` takes the same `harness` parameter. Headless `result` messages name the Agent a run used and the hash of its settings in `harness` (see [Headless output](./headless-output.md#result-message)).

Without a selection the runtime uses the workspace's default Agent: `harness` in `.easy-agent/settings.local.json`, a name from `harnesses`. It is a personal choice, so it lives only in the local file, which is not committed; `/harness use <name>`, `setProjectHarness()`, and RPC `harness/setProjectDefault` write it, and `/harness use default` removes it. It applies only in a trusted workspace, and `harness` in the user, project, flag, or policy settings is ignored with a warning, so a repository cannot pick an Agent for you. A runtime binds the Agent when it starts, so a change applies to the next one. A name that no Agent has any more is reported and the runtime uses `default`; an Agent that does not resolve stops the startup as a selected one does. Without the key the runtime uses `default`, as before.

```json
{ "harness": "reviewer" }
```

A session remembers the Agent it ran with. `eagent --resume [id]` without `--harness` reopens it with that Agent, ahead of the workspace's default Agent; a session saved before Agents were recorded reopens with `default`. When that Agent no longer exists, the session continues with `default` and a warning. The resume notice says when the Agent's settings changed since the session last ran, and lists them, or when another Agent runs it (`--harness` picked one, or `/resume` switched to it inside a session that runs another Agent). From then on the session remembers the Agent it now runs with. A fork keeps the Agent of the session it copies.

A selected Agent must resolve: an unknown name, an invalid spec, a broken `extends` chain, or an unreadable `file` reference stops the startup with the reason (exit code 1, SDK error code `harness`) instead of running another Agent. Keys the Agent sets that this version does not apply yet are printed as warnings when the runtime starts. If the definition stops resolving while the runtime runs (it was edited or removed), the runtime keeps the Agent's last good settings and warns once. A spec file or spec object is trusted like `--settings`: it can set permission `mode` and `allow` rules, because whoever starts Easy Agent chose it.

A value resolves through these layers, lowest first: the built-in default, user settings, the Agent's spec, project settings, local settings, process environment, explicit CLI / SDK / session overrides, and managed policy. In an untrusted workspace project and local settings can only add deny rules and other restrictions; permission `mode` comes only from user settings, flags and policy. Restrictive exclusions and hook disabling still use safety merges. Each resolved value records its source and values that could not apply.

A runtime resolves its Agent (`default` unless one is selected) when it starts, after the workspace environment is loaded, and every Agent setting in the table above is read from the resolved Agent: models and model roles, ToolSearch, `respectGitignore`, `language`, `outputStyle`, `maxTurns`, checkpoints, permission rules and mode, thinking, effort, retries, prompt caching, experimental betas, the context window, the skill listing budget, the WebSearch backend, Agent Teams, the tools and MCP servers it keeps, its prompt sections and context sources, compaction, the task mode, the Auto Mode classifier switch, the skills and sub-agents it keeps, and its request record level. Environment variables and flags are taken when the runtime starts, so change them and restart; [configuration-inventory.md](./configuration-inventory.md) marks each environment variable read this way as `runtime`.

Settings files can change while the runtime runs. Before a model request the runtime refreshes the Agent and resolves one complete connection and request snapshot. Supported hot updates apply to the next request; retries keep the current request's profile. A session reads `model`, `mode` and checkpoints when it opens, and a turn reads `maxTurns` and `language` when it starts. Environment and `.env` changes require a new runtime. The runtime keeps these values in its own environment and never writes them to the process environment: model profiles, shell commands, hooks, MCP and LSP servers, and plugin `git` calls read the runtime's copy, so two runtimes in one process can use different `.env` credentials (see [SDK process model](./sdk.md#process-model)). Helpers refresh only their profile's credential. A sub-agent uses the snapshot it started with, in a worktree too (see [Sub-agents as overlays](#sub-agents-as-overlays)). `/harness` shows the active Agent; `/config list` shows each key's reload behavior. See [Model profiles](./model-profiles.md).

## Reload behavior

ToolSearch, model roles, hooks, and most request-time settings refresh on the next relevant operation. Settings files publish one complete source snapshot at a time. If a previously valid file becomes unreadable or invalid during a live update, Easy Agent reports the problem and retains that source's last valid snapshot until the file is corrected.
