# Testing

## Production gate

Run the same offline gate used by pull requests:

```bash
npm ci
npm run verify:production
```

The command runs TypeScript validation, lint, the format check, the source hygiene check, the frontend boundary check, builds the distributable CLI, and executes the `core`, `extensions`, and `ui` test groups. Any failed test or timeout returns a non-zero exit code. `npm run verify:release` runs this gate, then the `platform` group, then the package and installation checks; see [Releasing](./releasing.md).

`npm test` runs only the three test groups, without typecheck, lint, or build. It selects the same tests as the gate; `npm test -- --list` prints them.

## Lint and formatting

[Biome](https://biomejs.dev/) lints and formats `src/`, `scripts/`, and the root configuration files. `step/`, the golden fixtures, and `package-lock.json` are excluded. The configuration is `biome.jsonc`; every rule switched off there has a comment giving the reason.

```bash
npm run lint           # fails on errors and warnings
npm run format         # rewrite files in place
npm run format:check   # report files that differ from the formatter output
```

Lint and the format check are part of `verify:production`. Run `npm run format` before committing.

## Frontend boundaries

The terminal UI, the entry points, the RPC server, and the ACP agent use the session SDK (`src/sdk/`) and never load the modules that hold conversation state or run turns: the QueryEngine and agentic loop, session storage and file history, the `state/` stores, plan files, thinking settings, the teammate mailbox, permission checks, and the Bash tool. `npm run check:frontend-boundaries` enforces this; type-only imports are allowed. The list and the reason for each entry live in `scripts/check-frontend-boundaries.ts`.

## RPC schema

`docs/rpc-protocol.schema.json` is generated from `src/rpc/protocol.ts`. After changing the protocol, run `npm run rpc:schema`; `npm run test:rpc` fails while the checked-in file is stale.

## ACP conformance

`npm run test:acp` covers the ACP mapping offline. Before a release that changes `src/acp/`, also run the [ACP Test Compatibility Kit](https://github.com/agentclientprotocol/acp-tck) against the built agent with the fixture provider, for example:

```bash
uv run acp-tck --agent-cwd /tmp/acp-wd --agent-env HOME=/tmp/acp-home \
  --agent-env EASY_AGENT_PROTOCOL=anthropic --agent-env EASY_AGENT_MODEL=fixture \
  --agent-env EASY_AGENT_BASE_URL=<fixture url> --agent-env EASY_AGENT_API_KEY=fixture \
  -- node dist/eagent.js --acp
```

The verdict must be `CONFORMANT`.

The formatter collapses repeated spaces in JSX text. Write text that needs them, such as indentation inside a `<Text>`, as a string expression: `<Text>{"  ↳ "}{label}</Text>`.

`.git-blame-ignore-revs` lists the bulk formatting commit. GitHub skips it in blame views; run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once to do the same locally.

Each offline test process receives a temporary `HOME`, `USERPROFILE`, XDG directories, and Windows application-data directories. Provider credentials, API endpoints, MCP settings, editor overrides, and `EASY_AGENT_*` feature settings inherited from the developer environment are removed. Tests must create their own configuration and fixtures under the assigned temporary directories.

## Coverage inventory

| Area | Included checks | Execution |
| --- | --- | --- |
| Core flow | CLI and Headless protocols, the session SDK contract (events, interaction requests, plan follow-ups, deny rules and trust under the SDK, multi-session isolation, `/resume` handles, transcripts that restore the model's context), headless sessions (nothing written to disk, settings MCP servers connected), the RPC protocol (initialize and version negotiation, JSON-RPC errors, permission and question round trips, interrupt, busy and queued sends, saved-session management, resume, trust and deny rules under RPC, process exit, the example client, messages validated against the published schema), ACP (driven by the official ACP TypeScript client: initialization and terminal login, session new/load/resume/list/close/delete, streamed replies, tool calls with diffs, permission requests, cancellation, plan approval, form elicitation, modes, slash commands, images, editor MCP servers, deny rules and trust, the registry entry; every agent message validated against the ACP JSON Schema), QueryEngine commands, provider stream adapters, tools, ToolSearch, MCP content and recovery, Skills, tasks, and agents | `core` |
| Permissions | Allow/deny behavior, structured Bash read-only analysis, realpath and symbolic-link boundaries, Auto Mode configuration, Plan Mode paths, and sandbox policy | `core` |
| Storage and configuration | Configuration precedence and source shapes, workspace trust, credential inheritance, headless routing, session JSONL and restore shape, file history, and retention | `core`, `extensions` |
| Extensions | Worktrees, agent teams, hooks, commands, web and multimodal tools, plugins, and resilience | `extensions` |
| UI | Ink rendering, input, transcript, permission prompts, progress, status line, and plugin management | `ui` |
| Release | Package metadata, README contract, bundle hygiene, source map, third-party notices, tarball contents and credential scan, isolated installation, installed Headless and interactive startup, installer behavior, old Node failure path, and every example type-checked and run from the installed package | `verify:release`, `test:stage36` |
| Platform | Host sandbox and Bash sandbox integration | `platform` |
| External | Real provider streaming, ToolSearch, Auto Mode classifier requests, and plugin compatibility against a supplied package | `live`, `verify:plugin` |

The checked-in characterization fixtures are:

- `cli-headless-characterization.golden.txt` for CLI flags, stdin merging, and text, JSON, and stream JSON output.
- `queryengine-characterization.golden.txt` for local commands and orchestration events.
- `interactive-session-characterization.golden.txt` for interactive turns: provider requests, permission and question prompts, interrupt, plan approval, background wake-ups, the session transcript, and resume.
- `providerstream-characterization.golden.txt` for provider request translation and stream events.
- `config-session-characterization.golden.txt` for configuration precedence, session JSONL, and restored session data.
- `request-content-characterization.golden.txt` for what the default configuration sends to the model: every system prompt block, tool definitions in order, cache markers, request parameters, beta headers, and messages, across an empty workspace, project memory, Plan Mode, project skills and sub-agents, an MCP server with and without ToolSearch, the turn after compaction, and the openai-chat and gemini protocols. Each scenario runs in its own process; system text and tool definitions are listed once in a content section at the end. Temp paths, the project memory key, the date, the operating system line, and the Windows-only PowerShell tool are normalized.
- `permission-decisions-characterization.golden.txt` for `checkPermission`: every registered tool plus a read-only and a writing MCP tool, in default, plan, and auto mode, with no rule, an allow rule, or a deny rule; targeted Bash, WebFetch, and session rules; Auto Mode classifier verdicts from the fixture, repeated blocks, and the failure circuit breaker; and project rules with and without workspace trust. Sandbox auto-allow depends on the host, so those cases are asserted against the detected sandbox capability instead.

`npm run test:permission-steps` checks that those decisions come from declared capabilities: every built-in tool copied under another name gets the same decision, reason, and request; a missing, invalid, or contradictory declaration, a shell tool without a parsed command syntax, a path that is not exactly the plan file, and a tool or step that throws never widen what a call may do; and `resolution` on the result names the deciding step, the steps consulted, and the matched rule with its source.

`npm run test:permission-custom-steps` covers steps from `definePermissionStep()`: definition and registration errors (ids, positions, steps that enforce a boundary and cannot be replaced, duplicate ids, two replacements, unknown and later anchors), the composed order in each mode and its inventory and `/harness` views, the matrix of a custom deny, ask, pass, and allow across rules and modes, the boundaries a custom allow or ask cannot get past wherever the step sits (deny rules also per shell subcommand and per domain, Plan Mode, the Auto Mode high-risk list, always-ask tools, an untrusted workspace, a sandbox bypass), failures that deny (a throw, a rejection, a timeout with its signal, invalid results, an attempt to change the input, runtime disposal), the frozen call and public context, `resolution`, and a session whose sub-agent runs under the same steps and the parent's deny rule. The release check (`test:stage36`) type-checks a consumer of the installed declarations and runs `examples/permission-step.mjs` against the installed package.

`npm run test:sdk-hooks` runs Agent turns with hooks from `defineHook()`: definition and registration errors; the order and payload of `request.before`/`after`, `permission.decided`, `compaction.before`/`after` (also a failed compaction), and `session.end`, and that each event is frozen; byte-identical requests with and without hooks, including a hook that tries to change the request; a hook that throws or times out is logged and changes neither the turn's result nor a denied call; a slow hook does not hold up a turn; a retried request (one `request.before` per attempt, one `request.after`) and an interrupted one (`error: "aborted"`); two sessions and a sub-agent, each event naming its session and sub-agent work its agent; no hook runs while `diffHarness` renders requests; and `dispose()` waits for a pending hook. The release check (`test:stage36`) type-checks a consumer of the installed declarations and runs `examples/lifecycle-hook.mjs` against the installed package.

`npm run test:sdk-tools` runs Agent turns with tools from `defineTool()`: definition and registration errors, an approved and a denied call, rules on a declared target, Plan Mode, input that fails the schema, an interrupt reaching the tool's signal, parallel and serial calls in one reply, the result limit, failures inside the tool, the fields of the public context, the Agent's tool selection, ToolSearch deferral, and the `sdk` source in the inventory, `/harness`, and the context breakdown. The release check (`test:stage36`) type-checks a consumer file against the installed declarations and runs `examples/custom-tool.mjs` against the installed package.

`npm run test:sdk-prompt-sections` runs Agent turns with sections from `definePromptSection()` and sources from `defineContextSource()`: definition and registration errors (reserved and repeated names, unknown `after`, cycles), placement, the Agent's `prompt.sections` turning them off, replacing, or moving them, session and per-turn evaluation (a per-turn change becomes a context update and the system prompt stays byte-identical), `/clear` and resume evaluating again, failures, time limits, budgets, an interrupt during evaluation, and disposal. It reconciles the fixture's request with the request record (every byte has a component), the context breakdown, the inventory, `/harness`, and `diffHarness` with a prompt, and checks that showing them evaluates nothing and that a runtime without them sends the same request. The release check (`test:stage36`) type-checks a consumer file against the installed declarations and runs `examples/prompt-context.mjs` against the installed package.

`npm run test:model-roles` sends the Auto Mode classifier, WebFetch's extraction pass, and compaction (reactive and `/compact`) to a fixture profile per role and checks where each request went and what its record says: the model, the role and where it was set (an Agent spec, `modelRoles` in a settings file, `EASY_AGENT_AUTO_MODE_MODEL`), and the request it serves. It also covers the session's model without roles, a role naming an unknown profile, a failing and an interrupted role request, and switches that turn a request off.

`npm run test:compaction-strategy` gives a runtime a strategy from `defineCompactionStrategy()` and drives `/compact`, automatic compaction at a threshold, and compaction after a prompt-too-long error against the fixture: what the strategy receives, that no summary request is sent, the resulting conversation and `compacted` event. It checks definition errors, each kind of invalid output, a thrown error, and an interrupt (also of a strategy that ignores its signal) leave the conversation unchanged, and that an empty conversation, `compaction.auto: false`, and a later runtime without a strategy behave as before.

`npm run test:sdk-harness` covers `defineHarness()` and plugin `extensions` entries. It checks definition errors and inheritance from an Agent name or another definition; a runtime built from a definition that runs a full session with each kind of code component, its provenance in the inventory and `/harness`, an inherited `tools.include` that keeps the definition's own tools, and conflicts with `createAgentRuntime` options. For plugins it runs a session with namespaced components, reloads a changed entry (the old instance is disposed and its tool is gone), rolls back a plugin whose entry fails or conflicts with no partial registration, and checks `requires`, cross-plugin references, and that the SDK caller's compaction strategy takes precedence. It also checks that nothing loads in an untrusted workspace, an entry outside the plugin directory or one that is not a module is rejected, project settings cannot name an entry, an Agent that leaves the plugin out loads none of its code, a sub-agent keeps only its own tools, and an installed plugin asks for confirmation and shows its entry, hash, and components in the inventory.

`npm run test:harness-minimal` covers the built-in `minimal` Agent: its spec (four tools, the short identity, every feature and context source set, nothing about permissions or the sandbox), how it resolves, lists, reads, and exports; a user's `harnesses.minimal` (only the changes stored, restored by writing the shipped values or deleting, no other `extends`, no rename) and how user and project settings layer over it; Agents and `defineHarness()` definitions that extend it; a multi-turn session with a read, a confirmed write, a deny rule, and a declined command, an untrusted workspace's settings, and a saved session that resumes with it; selection through Headless `--harness`, `eagent harness list`/`show`, RPC `initialize` and `harness/list`, and the workspace's default Agent. Its golden (`src/scripts/__golden__/harness-minimal.golden.txt`) holds the first request a `minimal` session sends and the request comparison of `default` and `minimal`; update it with `--update` only for an intended change.

`npm run test:harness-composition` samples the official presets (`default`, `minimal`) with every kind of code component, pairwise, from a fixed table of 17 rows that covers all 303 pairs of values (the test checks the coverage): how SDK components are given (runtime options or `defineHarness()`), workspace trust, a sub-agent, and for the tool, prompt section, context source, compaction strategy, permission step, and hooks none, the SDK caller's, or a plugin extension's. Each row loads (the inventory's provenance, nothing a plugin adds in an untrusted workspace), calls (the tool, a step's allow and deny, a deny rule the allow cannot get past, an untrusted workspace that turns the allow into a confirmation, a sub-agent under the same limits), reloads (components and provenance kept, no entry imported again, `/compact` with the expected strategy), cancels (a running tool or a pending request), and disposes (plugins unloaded once, every component signal aborted, the decision records reconciled with what happened, and a new runtime with none of it). The table, what each row checks, and the combinations it does not cover are in [Harness composition acceptance](./harness-composition-acceptance.md).

`npm run test:stage36` also type-checks every program under `examples/` (`checkJs`, `strict`) against the installed declarations, fails when an example is added without being checked, and runs each one as a complete session against the fake model from the installed package, asserting that its tools, permission steps, and hooks were called and decided as described.

Capability-driven execution and presentation are also covered by the existing suites:

- `test:sandbox` compares profiles from built-in and renamed file tools. `smoke:bash-sandbox` executes a renamed managed shell tool with a different command key and checks mandatory write denies and fail-closed configuration errors on the host.
- `test:tool-capabilities` checks that invalid or throwing display metadata falls back independently of capability validation. SDK and RPC suites check render fields in streamed events, permission requests and snapshots.
- The terminal permission, tool-card-format and transcript suites cover presentation. Desktop tools/projector unit tests cover renamed tools, incomplete input, restored messages and unknown kinds. The interaction e2e runs a real Electron window, renaming tools only at the test IPC boundary while retaining real SDK metadata and permission responses. Set `CAPTURE_UI=1` to capture its permission, command and result views locally.

Both use the scripted Anthropic fixture (`src/scripts/fixtures/anthropicFixture.ts`), which records the whole request body and also answers non-streaming requests such as compaction summaries and classifier calls.

## Execution groups

| Group | Command | Default gate |
| --- | --- | --- |
| `core` | `npm run verify:production:core` | Yes |
| `extensions` | `npm run verify:production:extensions` | Yes |
| `ui` | `npm run verify:production:ui` | Yes |
| `platform` | `npm run verify:production:platform` | macOS and Linux CI |
| `live` | `npm run verify:production:live` | No |

List every test selected by a group without running it:

```bash
node --import tsx scripts/verify-production.ts --group core --list
```

Multiple `--group` options may be combined. Tests in the default gate run sequentially with independent user directories so failures are reproducible and shared process state cannot leak between test files.

Run the Bash read-only security regression suite directly while changing command parsing or permission behavior:

```bash
npm run test:bash-readonly
```

Run the workspace path boundary suite after changing file tools, allowed roots, file history, or path handling:

```bash
npm run test:path-boundary
```

Run the persistence suite after changing settings, runtime state, tasks, teams, sessions, or atomic file writes:

```bash
npm run test:persistence
```

Run the subprocess suite after changing Bash, PowerShell, hooks, the status line, or process cleanup:

```bash
npm run test:controlled-process
```

Run the Hooks suite after changing Hook settings, shell selection, or event handling:

```bash
npm run test:stage22
npm run test:hooks-hardening
```

Run the configuration trust suite after changing settings precedence, environment loading, providers, MCP, plugins, sandbox settings, or headless startup:

```bash
npm run test:config-trust
```

## Source hygiene

`npm run check:source-hygiene` scans production code under `src/` for roadmap stage numbers, development-plan references, pointers to a reference implementation, and tutorial or simplification wording. Comments should describe current behavior, constraints, and reasons.

`src/scripts/` is excluded because it holds test and smoke scripts that are not bundled, and their stage-numbered names are kept for command compatibility. `step/`, `article/`, and historical development documents are outside the scanned tree.

A legitimate match, such as the Explanatory output style's teaching wording, goes into `ALLOWED_MATCHES` in `scripts/check-source-hygiene.ts` with a reason. An allowance that no longer matches any line fails the check, so the list cannot go stale.

## Configuration inventory

`npm run check:config-inventory` parses production code under `src/` (without `src/scripts/`) and fails when it reads something the inventory does not list:

- an environment variable missing from `ENVIRONMENT_VARIABLES` in `src/config/catalog.ts`, read as `process.env.NAME`, `process.env["NAME"]`, or `env.NAME`;
- an environment variable read by a computed name outside the files in `DYNAMIC_ENV_READS`;
- a `process.argv` check outside the CLI parser (`src/entrypoint/`) missing from `ARGV_CHECKS`;
- a settings key missing from `SETTING_CATALOG`, read through the settings helpers or a source's `raw` object.

It also fails when an entry no longer matches the code: a listed variable nobody reads, a `SettingsSchema` key without a catalog entry or the reverse, or a behavior constant whose declaration changed. `docs/configuration-inventory.md` is generated from the same data; run `npm run config:inventory` after changing it. A self-test runs first, so the check cannot pass because the detector stopped finding reads.

## Harness spec reference

`npm run check:harness-reference` (part of `verify:production`) reads the Harness spec schema in `src/harness/spec.ts` and the key table `HARNESS_KEYS` in `src/harness/keys.ts`. It fails when a key of the schema has no entry in the table or the reverse, and when `docs/harness-reference.md` differs from what the two generate; run `npm run harness:reference` after changing either.

The bundle is not minified, so comments from application modules ship in `dist/eagent.js`. The release gate runs `node --import tsx scripts/check-source-hygiene.ts --bundle dist/eagent.js`, which applies the same rules and allowances to every `src/` module in the bundle and fails if a module from an excluded directory was bundled or no module markers were found.

## Platform and external checks

Platform tests exercise the actual host sandbox and therefore run separately from the portable offline gate:

```bash
npm run verify:production:platform
```

Linux host tests require `bubblewrap`, `socat`, `rg`, and permission to create unprivileged user, PID, and network namespaces. The suite verifies real read/write restrictions, allowed and denied network destinations, fail-closed configuration errors, output, and exit-code preservation.

Live tests require valid provider credentials and may consume API quota. They run only when requested explicitly:

```bash
npm run verify:production:live
```

Plugin compatibility verification also requires an explicit package path or repository URL and remains outside the default gate:

```bash
npm run verify:plugin -- /path/to/plugin
```

## Adding coverage

Add deterministic tests to the appropriate group in `scripts/verify-production.ts`. A test included in the offline gate must not read the real user profile, load the repository `.env`, call a public endpoint, require an interactive terminal, or mutate host state. Put host-dependent checks in `platform` and credentialed network checks in `live`.

## Agent Teams lifecycle

Run `npm run test:team-lifecycle` to check concurrent team writes, shared task ownership, control messages and crash recovery. This test is included in `npm run verify:production`.
