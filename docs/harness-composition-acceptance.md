# Harness composition: acceptance of the second milestone

The second milestone of the Harness composition work makes an Agent something you can take apart: code components (tools, prompt sections, context sources, compaction strategies, permission steps, hooks) from the SDK and from plugins, permissions and the sandbox driven by tool capabilities instead of tool names, sub-agents as overlays of the parent's Agent, the built-in `minimal` Agent, and request and decision records you can read back. This page records how each item is accepted: the tests and examples that cover it, the combinations the composition test samples, and what is not covered. It describes what is implemented; the last section lists what is still to come.

Every test named here runs offline against a scripted fake model. Those in the `core` group run in `npm run verify:production` (macOS, Windows, and Linux CI); `test:stage36` and the `platform` group run in `npm run verify:release`. See [Testing](./testing.md).

## Items

| Item | What was delivered | Covered by | Composition rows |
| --- | --- | --- | --- |
| #149 Runtime-owned workspace registries | Registries and service lifecycles belong to a runtime; sessions share them; reload and disposal release them | `test:runtime-registries` (interleaved owners, reload, failed creation, repeated dispose, MCP and LSP processes); `test:harness-composition` (every row ends with a new runtime in the same workspace that has none of the previous one's components) | all |
| #150 Model replay for tests | A replay protocol for recorded model output and a byte-for-byte request check of `default` | `test:model-replay` (multi-turn tool sessions, sub-agents, manual and reactive compaction, retries, aborts; a changed byte fails with a diff; cassettes hold no credentials) | not sampled |
| #151 Tool capability declarations | Every built-in tool declares what it reads, writes, executes, and reaches, and its display | `test:tool-capabilities`; `test:permission-decisions` golden unchanged | tool `sdk`, `plugin` |
| #152 Named permission steps by capability | `checkPermission` runs named steps over a capability-based context; decisions say which step decided | `test:permission-steps`, `test:permission-decisions` (golden), `scripts/verify-permission-regression.ts` (`permission-regression`), `test:bash-readonly`, `test:path-boundary` | all (a deny rule on `git push`, the read-only step, the default ask) |
| #153 Sandbox and display by capability | The sandbox profile and the clients' tool cards follow declarations, not names | `test:sandbox`, `smoke:bash-sandbox` (`platform`), `test:tool-card-format`, desktop unit and e2e tests | not sampled |
| #154 `defineTool` and the public `ToolContext` | SDK tools the model calls like built-in ones | `test:sdk-tools`; `test:stage36` (installed declarations, `examples/custom-tool.mjs`) | tool `sdk`: #2, #3, #9, #15 |
| #155 Prompt sections and context sources in code | `definePromptSection`, `defineContextSource` | `test:sdk-prompt-sections`, `test:context-coverage`; `test:stage36` (`examples/prompt-context.mjs`) | section `sdk`: #2, #5, #8, #10, #16; source `sdk`: #2, #4, #7, #11, #17 |
| #156 Replaceable compaction | `defineCompactionStrategy` for automatic, manual, and reactive compaction | `test:compaction-strategy`; `test:stage36` (`examples/custom-compaction.mjs`) | compaction `sdk`: #2, #4, #7, #12, #16 |
| #157 Inserting and replacing permission steps | `definePermissionStep`; boundaries an allow cannot get past | `test:permission-custom-steps` (deny, ask, pass, allow across rules and modes; boundaries; failures); `test:stage36` (`examples/permission-step.mjs`) | step `sdk`: #2, #5, #9, #11 |
| #158 In-process hooks and request lifecycle events | `defineHook` for `request.before/after`, `permission.decided`, `compaction.before/after`, `session.end` | `test:sdk-hooks`; shell hooks: `test:stage22` (`hooks`), `test:hooks-hardening`; `test:stage36` (`examples/lifecycle-hook.mjs`) | hook `sdk`: #2, #5, #6, #14 |
| #159 Model roles for side requests | `model.roles.classifier`, `.compaction`, `.webFetch` | `test:model-roles` | not sampled |
| #160 `defineHarness` and plugin code components | One handle for an Agent's settings and components; a plugin `extensions` entry | `test:sdk-harness`; `test:stage36` (`examples/define-harness.mjs`, `examples/plugin-extensions/`) | delivery `defineHarness`: #2, #3, #7, #8; plugin components in a trusted workspace: #3, #4, #6, #8, #9, #10, #11, #12, #14, #16, #17; in an untrusted one: #13 |
| #161 Sub-agents as Harness overlays | Every sub-agent runs as an overlay of its parent's Agent and is never wider | `test:subagent-overlay` (golden), `test:agents`, `test:stage20`, `test:stage21` | sub-agent on: #2, #4, #6, #8, #10 (`default`), #12 (`minimal`, which has none) |
| #162 The built-in `minimal` | Read, Write, Edit, and Bash with a short identity | `test:harness-minimal` (golden and the `default`/`minimal` comparison); `test:stage36` (`examples/minimal-agent.mjs`, `examples/support-desk/`) | preset `minimal`: #3, #5, #7, #12, #16 |
| #163 Decision records | Permission, hook, compaction, model route, ToolSearch, skill, and sub-agent decisions | `test:trace-decisions` | all (each row reconciles its permission, hook, compaction, and sub-agent records with what happened) |
| #164 Full request records | `trace.level: full` keeps the redacted bodies, output, and stream events | `test:trace-full`, `test:request-trace`; `perf:trace` (release gate) | not sampled (rows run at `summary`) |
| #165 Reading records from the SDK and RPC | `getTrace`, `subscribeTrace`, `readTrace`, `createTraceReader`, RPC `session/trace` | `test:trace-query`, `test:rpc` | all (read back with `createTraceReader`) |
| #166 `eagent trace` | Requests and decisions of a saved session on the command line | `test:trace-command`; `test:stage36` (the installed command) | not sampled |
| #167 `/trace` in the terminal | The current session's records, full screen | `test:trace-view` | not sampled |
| #168 Desktop timeline | Requests and decisions in the desktop client | `apps/desktop`: unit and e2e `timeline.spec.ts`, and its `npm run test:visual` (timeline scenarios) | not sampled |
| #169 Examples and composition acceptance | Examples for every kind of component, a minimal Agent, a non-coding Agent; the composition test; this page | `test:stage36` (every example type-checked and run from the installed package), `test:harness-composition` | all |

## The composition test

`npm run test:harness-composition` (`src/scripts/test-harness-composition.ts`, in `core`) samples the official presets with every kind of code component. Its table is fixed, so every run tests the same combinations. It was made with a greedy pairwise search, and the test computes again that the rows cover every pair of values.

Each row chooses:

| Factor | Values |
| --- | --- |
| Preset | `default`, `minimal` |
| How SDK components are given | separate runtime options, one `defineHarness()` that extends the preset |
| Workspace | trusted (for the process), untrusted |
| Sub-agent | the model starts none, or starts `general-purpose` |
| Tool, prompt section, context source, compaction strategy, permission step, hooks | each: none, the SDK caller's, or a plugin extension's |

The SDK and plugin versions of a component come from the same factory, so they differ only in where they come from. A pair counts as covered in a row where both values take effect, or where one turns the other off: a plugin in an untrusted workspace (its code never loads), a tool `minimal` leaves out, a sub-agent under `minimal`. The 17 rows cover all 303 pairs:

| # | Preset | Given as | Workspace | Sub-agent | Tool | Section | Source | Compaction | Step | Hooks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | default | options | trusted | off | – | – | – | – | – | – |
| 2 | default | defineHarness | untrusted | on | sdk | sdk | sdk | sdk | sdk | sdk |
| 3 | minimal | defineHarness | trusted | off | sdk | plugin | plugin | plugin | plugin | plugin |
| 4 | default | options | trusted | on | plugin | – | sdk | sdk | plugin | plugin |
| 5 | minimal | options | untrusted | off | – | sdk | – | – | sdk | sdk |
| 6 | default | options | trusted | on | plugin | plugin | plugin | plugin | – | sdk |
| 7 | minimal | defineHarness | untrusted | off | – | – | sdk | sdk | – | – |
| 8 | default | defineHarness | trusted | on | plugin | sdk | – | – | plugin | – |
| 9 | default | options | trusted | off | sdk | – | plugin | plugin | sdk | – |
| 10 | default | options | trusted | on | – | sdk | – | plugin | – | plugin |
| 11 | default | options | trusted | off | plugin | plugin | sdk | – | sdk | plugin |
| 12 | minimal | options | trusted | on | – | plugin | – | sdk | plugin | – |
| 13 | default | options | untrusted | off | plugin | plugin | plugin | plugin | plugin | plugin |
| 14 | default | options | trusted | off | – | – | plugin | – | plugin | sdk |
| 15 | default | options | trusted | off | sdk | – | – | – | – | – |
| 16 | minimal | options | trusted | off | plugin | sdk | plugin | sdk | – | – |
| 17 | default | options | trusted | off | – | – | sdk | plugin | – | – |

Every row runs five phases in one runtime, under a user deny rule `Bash(git push*)`:

- **Load.** The inventory lists exactly the components that loaded, each with its source (`sdk` or `plugin`), the definition or plugin it came from, the entry's hash, and whether the Agent keeps it. An untrusted workspace imports no plugin entry. The inventory also passes the RPC result schema.
- **Call.** One turn sends a tool call to the component tool (when there is one), a write the step allows, a write it denies, and `git push`; a row with a sub-agent then has the sub-agent try the denied write and the push. The tool runs once when the Agent keeps it and is refused otherwise. The step's allow writes without asking only in a trusted workspace; in an untrusted one it becomes a confirmation (denied here). The deny rule wins over the step's allow for the parent and the sub-agent, and nothing asks about the push. The section and source are in the request only when they loaded.
- **Reload.** `runtime.reload()` keeps every component and its provenance and imports no entry again. The next turn offers the same tools and prompt, and evaluates the per-turn source again. `/compact` uses the component strategy without a summary request, or the built-in summary when there is none.
- **Cancel.** An interrupt reaches the running component tool through its signal, or ends a pending model request; the session then completes another turn.
- **Dispose.** Each plugin is aborted and disposed once; every signal a component received is aborted; a closed runtime refuses new sessions. Read back with `createTraceReader`, the records explain the turn: one permission decision per call, naming the deciding step, `stepSource: "sdk"` for a caller's or plugin's step, and the boundary that overrode its allow (`deny-rules`, `workspace-trust`); one hook decision per hook run, matching what the hooks saw; one compaction decision naming the strategy; one sub-agent decision whose tools are all kept by the parent's Agent and never include `Agent`. The first request's record names the section, source, and tool as components. A new runtime in the same workspace then lists no code components, sends none of their text, asks about the write the old step denied, and no hook or component of the old runtime runs.

### Combinations not covered

- **Modes.** Rows run in the default permission mode. Plan Mode and Auto Mode with code components are covered per component (`test:permission-custom-steps`, `test:sdk-tools`), not in combination.
- **Record level.** Rows record at `summary`. `full` is covered by `test:trace-full` without code components.
- **Model roles.** No row sets `model.roles`. A compaction strategy makes no summary request, so the compaction role does not apply to it; `test:model-roles` covers routing on its own.
- **Kinds of sub-agents.** Rows use the built-in `general-purpose` in the foreground. Markdown definitions, Agents from `harnesses`, background runs, worktrees, and teammates with code components are covered by `test:subagent-overlay`, `test:trace-decisions`, `test:stage20`, and `test:stage21`, not in combination.
- **The same kind from the SDK and a plugin at once.** No row gives both. Precedence (the caller's strategy wins) and name conflicts are covered by `test:sdk-harness`.
- **Changed plugin entries.** Reload in the rows keeps entries unchanged. A changed entry, a failing one, and requirements between plugins are covered by `test:sdk-harness`.
- **Automatic and reactive compaction.** Rows use `/compact`. Automatic compaction at the threshold and after a prompt-too-long error are covered by `test:compaction-strategy`.
- **Cancellation elsewhere.** Rows interrupt a running tool or a pending request. Cancellation during a permission step, a hook, a context source evaluation, or a compaction strategy is covered by each component's contract test.
- **Agents other than the presets.** Rows use `default` and `minimal`. Agents in the user's `harnesses` are covered by the `test:harness-*` suites.
- **Other entry points.** Rows use the SDK. Plugin components through the CLI, RPC, and ACP, and MCP servers and skills, are not sampled with code components.
- **Random sampling.** Only the fixed table runs; there is no extra randomly sampled batch.

## Regression set

These existing tests guard the same contracts as the composition test. All are in the `core` group of `verify:production` unless noted.

| Contract | Tests |
| --- | --- |
| `default` and `minimal` request goldens | `test:request-content`, `test:harness-minimal`, `test:harness-request-diff`, `test:subagent-overlay` |
| Request replay | `test:model-replay` |
| Attribution coverage | `test:context-coverage`, `test:request-trace` |
| Trust and permission boundaries | `test:config-trust` (with `config-trust-cli`), `test:permission-decisions`, `test:permission-steps`, `test:permission-custom-steps`, `scripts/verify-permission-regression.ts` (`permission-regression`), `test:bash-readonly`, `test:path-boundary`, `test:private-data` |
| Extension contracts | `test:sdk-tools`, `test:sdk-prompt-sections`, `test:compaction-strategy`, `test:sdk-hooks`, `test:model-roles`, `test:sdk-harness`, `test:runtime-registries`, `test:tool-capabilities`, `test:trace-decisions`, `test:trace-full`, `test:trace-query`, `test:trace-command`, `test:trace-view` |
| Examples from the installed package | `test:stage36` (`verify:release`) |

## Known limits of the delivered items

- **Shell hooks** have the same events as before (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `Stop`, `SubagentStop`). The request, permission-decision, and compaction events exist only for in-process hooks, and `examples/` has no shell hook program; [Hooks](./hooks.md) shows the settings.
- **Coding guidance in the prompt.** `prompt.identity` replaces the identity paragraph only. The built-in coding guidance stays in the system prompt of every Agent, including `examples/support-desk/`, unless an output style with `keep-coding-instructions: false` is active; no Agent setting removes it.
- **Desktop checks** compare behavior and layout; there are no pixel baselines. Cancelling a timeline read drops its result; the read itself is not aborted.

## Not delivered yet

These are planned for the next milestone and are not part of what is described above:

- Isolation of the process environment, API client caches, and global execution settings between runtimes.
- Several runtimes at once in one process. `createAgentRuntime()` still fails with `runtime_active` while another runtime is active.
- Agents as npm packages, the `eagent harness init` scaffold, and a packaging guide.
- Moving the experimental APIs (`eagent/sdk/experimental`) into `eagent/sdk`.
- Concept and reference pages for Agents on the documentation site, and a map from components to documents, examples, and articles in the learning path.
