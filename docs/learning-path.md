# Learning path

> 中文版：[learning-path.zh-CN.md](./learning-path.zh-CN.md)

Easy Agent was developed in 37 milestones, from a single streaming model call to the published CLI. Each milestone after the scaffold has a snapshot under [`step/`](../step) that isolates the core code introduced at that point. Later snapshots import earlier ones, so they read best in order. The snapshots are maintained separately from `src/`; read `src/` for the current product.

The snapshots are useful if you want to study how a terminal coding agent is assembled layer by layer: model communication, the terminal UI, tools, the agentic loop, permissions, sessions, context management, and then the extension systems.

| Milestone | Area | Snapshot |
|---|---|---|
| 0 | Project scaffold | — |
| 1 | LLM communication layer | [`step/step1.js`](../step/step1.js) |
| 2 | React/Ink terminal UI | [`step/step2.js`](../step/step2.js) |
| 3 | Tool interface and first tool | [`step/step3.js`](../step/step3.js) |
| 4 | Core agentic loop | [`step/step4.js`](../step/step4.js) |
| 5 | Complete core toolset | [`step/step5.js`](../step/step5.js) |
| 6 | System prompt and context engineering | [`step/step6.js`](../step/step6.js) |
| 7 | Permission control system | [`step/step7.js`](../step/step7.js) |
| 8 | QueryEngine multi-turn orchestration | [`step/step8.js`](../step/step8.js) |
| 9 | Session persistence and restore | [`step/step9.js`](../step/step9.js) |
| 10 | Project memory system | [`step/step10.js`](../step/step10.js) |
| 11 | Context compaction | [`step/step11.js`](../step/step11.js) |
| 12 | Fine-grained token budget management | [`step/step12.js`](../step/step12.js) |
| 13 | Plan Mode | [`step/step13.js`](../step/step13.js) |
| 14 | TodoWrite session task tracking | [`step/step14.js`](../step/step14.js) |
| 15 | Persistent task graph | [`step/step15.js`](../step/step15.js) |
| 16 | MCP protocol support | [`step/step16.js`](../step/step16.js) |
| 17 | Skills system | [`step/step17.js`](../step/step17.js) |
| 18 | Sandbox | [`step/step18.js`](../step/step18.js) |
| 19 | Sub-agents and agent definitions | [`step/step19.js`](../step/step19.js) |
| 20 | Background agents and worktree isolation | [`step/step20.js`](../step/step20.js) |
| 21 | Agent Teams and multi-agent collaboration | [`step/step21.js`](../step/step21.js) |
| 22 | Hooks lifecycle system | [`step/step22.js`](../step/step22.js) |
| 23 | Output styles and user commands | [`step/step23.js`](../step/step23.js) |
| 24 | Rendering experience upgrades | [`step/step24.js`](../step/step24.js) |
| 25 | Configuration system improvements | [`step/step25.js`](../step/step25.js) |
| 26 | File history and rewind | [`step/step26.js`](../step/step26.js) |
| 27 | Error handling and resilience | [`step/step27.js`](../step/step27.js) |
| 28 | Headless and pipe mode | [`step/step28.js`](../step/step28.js) |
| 29 | Auto Mode classifier | [`step/step29.js`](../step/step29.js) |
| 30 | Multi-provider support | [`step/step30.js`](../step/step30.js) |
| 31 | Web, MultiEdit, MCP resources, and PowerShell | [`step/step31.js`](../step/step31.js) |
| 32 | Multimodal image and screenshot input | [`step/step32.js`](../step/step32.js) |
| 33 | Built-in command completion | [`step/step33.js`](../step/step33.js) |
| 34 | Extended Thinking controls and display | [`step/step34.js`](../step/step34.js) |
| 35 | Plugins and Marketplace | [`step/step35.js`](../step/step35.js) |
| 36 | Packaging, publishing, and documentation | [`step/step36.js`](../step/step36.js) |

After milestone 36 the product went through a hardening pass covering the Bash read-only analysis, path boundaries, configuration trust, the sandbox, local data permissions, atomic persistence, subprocess limits, Agent Teams concurrency, MCP recovery, tool input validation, hooks, configuration, user output, and the release gate. Those changes are in `src/` and the documents under [`docs/`](./); the snapshots were not updated for them.

## Components

The milestones follow the order the code was written. To study one part of the current harness, start from its row: the document that describes it, an example that uses it, and the article of the tutorial series that builds it, named by file. A dash means none exists yet. The articles explain the milestone code, which is older than `src/`, so read the document for current behavior.

| Component | Document | Example | Article |
|---|---|---|---|
| Agent spec, layers, and precedence | [Harness concepts](./harness-concepts.md), [spec reference](./harness-reference.md) | [minimal-agent.mjs](../examples/minimal-agent.mjs) | `25-config-system.md`, `P04-project-config-trust.md` |
| The `minimal` Agent | [The minimal Agent](./configuration.md#the-minimal-agent) | [minimal-agent.mjs](../examples/minimal-agent.mjs) | — |
| Model profiles and roles | [Model profiles](./model-profiles.md), [Model roles](./configuration.md#model-roles) | — | `01-llm-api-streaming.md`, `30-multi-provider.md` |
| Tools | [Tools and MCP servers](./configuration.md#tools-and-mcp-servers), [Custom tools](./sdk.md#custom-tools) | [custom-tool.mjs](../examples/custom-tool.mjs) | `03-tool-interface.md`, `05-core-tools-file-shell-search.md` |
| Prompt sections | [Prompt and context sources](./configuration.md#prompt-and-context-sources), [Prompt sections and context sources](./sdk.md#prompt-sections-and-context-sources) | [prompt-context.mjs](../examples/prompt-context.mjs) | `06-system-prompt-dynamic-assembly.md` |
| Context sources and rule files | [Prompt and context sources](./configuration.md#prompt-and-context-sources), [Prompt sections and context sources](./sdk.md#prompt-sections-and-context-sources) | [prompt-context.mjs](../examples/prompt-context.mjs) | `10-project-memory.md` |
| Compaction | [Compaction](./configuration.md#compaction), [Custom compaction](./sdk.md#custom-compaction) | [custom-compaction.mjs](../examples/custom-compaction.mjs) | `11-context-compaction.md` |
| Permissions and permission steps | [Configuration trust](./configuration-security.md), [Custom permission steps](./sdk.md#custom-permission-steps) | [permission-step.mjs](../examples/permission-step.mjs) | `07-permission-model-allow-ask-deny.md`, `29-auto-mode.md` |
| Sandbox | [Sandbox security](./sandbox-security.md) | — | `18-sandbox-mechanism.md` |
| Hooks | [Hooks](./hooks.md), [Lifecycle hooks](./sdk.md#lifecycle-hooks) | [lifecycle-hook.mjs](../examples/lifecycle-hook.mjs) | `22-hooks-lifecycle.md` |
| Skills and sub-agents | [Skills and sub-agents](./configuration.md#skills-and-sub-agents), [Sub-agents as overlays](./configuration.md#sub-agents-as-overlays) | — | `17-skills-system.md`, `19-sub-agent.md` |
| MCP servers | [MCP servers](./mcp.md) | — | `16-mcp-protocol.md` |
| Commands and output styles | [Resource library](./resource-library.md), [`commands`](./harness-reference.md#commands), [`outputStyle`](./harness-reference.md#outputstyle) | — | `23-output-styles-commands.md` |
| Plugins and plugin code components | [Resource library](./resource-library.md), [Plugin code components](./sdk.md#plugin-code-components) | [plugin-extensions/](../examples/plugin-extensions/) | `35-plugin-system.md` |
| Feature switches: ToolSearch, prompt caching | [Feature switches](./configuration.md#feature-switches), [ToolSearch](./configuration.md#toolsearch), [Prompt caching](./configuration.md#prompt-caching) | — | `bonus-tool-search.md`, `P08-prompt-caching.md` |
| Agents defined in code | [Agents defined in code](./sdk.md#agents-defined-in-code) | [define-harness.mjs](../examples/define-harness.mjs), [support-desk/](../examples/support-desk/) | — |
| Harness packages | [Harness packages](./harness-packages.md) | [harness-package/](../examples/harness-package/) | — |
| Request and decision records | [Request records](./configuration.md#request-records), [Seeing what an Agent sends](./harness-transparency.md) | — | — |
| Runtime and sessions (SDK) | [Session SDK](./sdk.md) | [minimal-agent.mjs](../examples/minimal-agent.mjs) | `P09-session-sdk.md` |
| Headless mode | [Headless output](./headless-output.md) | — | `28-pipe-mode.md` |
| RPC and ACP | [RPC mode](./rpc.md), [ACP](./acp.md) | [rpc-client.mjs](../examples/rpc-client.mjs) | `P10-rpc-mode.md`, `P11-acp-editors.md` |
