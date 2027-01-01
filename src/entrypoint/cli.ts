#!/usr/bin/env node
// Must stay first: gates the Node version and enables source maps before any
// other module body runs. See preflight.ts for why the ordering matters.
import "./preflight.js";
import type { PermissionMode } from "../permissions/permissions.js";
import { VERSION } from "../version.js";

function parsePermissionMode(argv: string[]): PermissionMode | undefined {
  if (argv.includes("--auto")) return "auto";
  if (argv.includes("--plan")) return "plan";

  const modeIndex = argv.indexOf("--permission-mode");
  const value = modeIndex !== -1 ? argv[modeIndex + 1] : undefined;
  if (value === "default" || value === "plan" || value === "auto") {
    return value;
  }

  return undefined;
}

async function main(): Promise<void> {
  // `eagent trace` reads records only, so it runs before anything is loaded.
  if (process.argv[2] === "trace") {
    const { runTraceCommand } = await import("./traceCommand.js");
    process.exit(await runTraceCommand(process.argv.slice(3)));
  }
  // `eagent credentials` manages the key store only; no workspace is opened.
  if (process.argv[2] === "credentials") {
    const { runCredentialsCommand } = await import("./credentialsCommand.js");
    process.exit(await runCredentialsCommand(process.argv.slice(3)));
  }

  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    console.log(`eagent ${VERSION}`);
    process.exit(0);
  }

  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    const { formatBuiltinCommandHelpColumns } = await import("../commands/builtinCommandHelp.js");
    console.log(`
Easy Agent v${VERSION} — Configurable Agent Harness

Usage:
  eagent [options]            (long alias: easy-agent)

Options:
  -v, --version               Print version and exit
  -h, --help                  Show this help message
  --model <profile-id>        Select a saved model profile. See /model list.
  -p, --print [prompt]        Headless mode: run one non-interactive turn from
                              the prompt and/or piped stdin, print the result to
                              stdout, and exit. (e.g. echo "hi" | eagent -p)
  --output-format <fmt>       Headless output: text (default) | json | stream-json
                              json: one result object; stream-json: NDJSON stream
                              (system/init → assistant/user → result)
  --rpc                       RPC mode: serve the session SDK as JSON-RPC 2.0 over
                              stdin/stdout for editors and desktop apps (docs/rpc.md)
  --acp                       Agent Client Protocol mode for editors such as Zed
                              and JetBrains IDEs (docs/acp.md)
  --login                     Save a model profile as the default, with its API Key
                              in the credential store (see eagent credentials)
  --tool-search <mode>         ToolSearch mode: off | auto | on
  --timeout-ms <n>            Time limit in ms for the turn in -p mode (default: none)
  --deadline-ms <unix-ms>     Host deadline for -p, including startup (instead of --timeout-ms)
  --max-turns <n>             Maximum tool turns per request (default: 200 in
                              the REPL, 50 with -p). Overrides the maxTurns setting.
  --resume [session-id]       Resume the latest or a specific session, with the
                              Agent it last ran with unless --harness picks one
  --plan                      Start in plan mode (read-only tools only)
  --auto                      Start in auto mode: an AI classifier auto-approves
                              safe tool calls and blocks risky ones (uncertain
                              cases fall back to confirmation)
  --permission-mode <mode>    Permission mode: default | plan | auto
  --dangerously-skip-permissions
                              Headless mode only: auto-approve tool calls that
                              would otherwise prompt (deny rules still apply).
                              Without it, -p denies such calls by default.
  --save-session              Headless mode only: keep the transcript and request
                              records of the run (read them with eagent trace).
                              By default, -p does not save the session.
  --settings <path>           Load an external settings.json as the flag layer
                              (inline --model / --permission-mode still win)
  --trust-project-config      Trust project/local settings and .env for this
                              invocation without persisting the decision
  --agent-teams               Enable Agent Teams (TeamCreate / TeamDelete /
                              SendMessage tools). Equivalent
                              to setting EASY_AGENT_TEAMS=1.
  --dump-system-prompt        Print the assembled system prompt and exit
  --harness <name|file|pkg>   Run this Agent: a name from "harnesses" in the user
                              settings, a spec file (path or .json), or a
                              Harness package (.mjs/.js module, package
                              directory, or npm:<name>) used for this run only.
                              Default: the workspace's default Agent, then default

Agents:
  eagent harness init <dir> [--name <name>]
                              Create a Harness package to edit, test, and run
                              with --harness <dir>
  eagent harness show [name|file] [--json]
                              Show every setting an Agent resolves to and where
                              each comes from
  eagent harness diff <a> <b> [--prompt <text>] [--json]
                              Compare the resolved settings of two Agents; with
                              --prompt, also the first request each renders for
                              the text (no model call, no tool runs)

Credentials:
  eagent credentials [list] [--json]
                              The API Keys saved in the credential store, masked
  eagent credentials set <NAME>
                              Save the key a "\${NAME}" API Key reference uses when
                              the environment does not set NAME (typed without
                              echo, or piped on standard input)
  eagent credentials delete <NAME>
                              Remove a saved key

Records:
  eagent trace [session] [--kind ...] [--decision ...] [--all] [--json]
                              A saved session's requests and decisions, read
                              only (eagent trace --help for every option)
  eagent trace [session] --request <id> [--content] [--json]
                              One request in detail and what it led to

Commands (in REPL):
${formatBuiltinCommandHelpColumns()}

Extensions (Markdown + frontmatter):
  Output styles: ~/.easy-agent/output-styles/<name>.md (default/Explanatory/Learning built-in)
  Commands:      ~/.easy-agent/commands/<name>.md → /<name>; team/review.md → /team:review
                 Body supports $ARGUMENTS / $1 / $2; frontmatter: description, argument-hint, model, allowed-tools

Sub-agents:
  Built-in: general-purpose, Explore
  Custom:   add <cwd>/.easy-agent/agents/<name>.md or ~/.easy-agent/agents/<name>.md
  Frontmatter: name, description, tools, disallowedTools, model, maxTurns,
               permissionMode, isolation. The Markdown body is the system prompt.

Agent Teams (requires --agent-teams or EASY_AGENT_TEAMS=1):
  TeamCreate({ team_name })                  Start a team-coordinated session
  Agent({ name, team_name, run_in_background: true, ... })  Spawn a named teammate
  SendMessage({ to, message, summary })      Drop a message in a teammate's inbox
  TeamDelete()                               Disband the active team
  Disabled by default; the model never sees the team tools when off.

Hooks (user-defined shell scripts on lifecycle events):
  Configure in ~/.easy-agent/settings.json or <cwd>/.easy-agent/settings.json:
    {
      "hooks": {
        "PreToolUse":       [{ "matcher": "Bash", "hooks": [{ "command": "..." }] }],
        "PostToolUse":      [{ "matcher": "*",    "hooks": [{ "command": "..." }] }],
        "UserPromptSubmit": [{ "hooks": [{ "command": "..." }] }],
        "SessionStart":     [{ "matcher": "startup", "hooks": [{ "command": "..." }] }],
        "Stop":             [{ "hooks": [{ "command": "..." }] }],
        "SubagentStop":     [{ "matcher": "general-purpose", "hooks": [{ "command": "..." }] }]
      }
    }
  Hook receives the event JSON on stdin; exit 2 + stderr blocks the action.
  Set EASY_AGENT_DISABLE_HOOKS=1 to disable all hooks globally.

Settings keys (in ~/.easy-agent/settings.json or <cwd>/.easy-agent/settings.json):
  env: { "KEY": "value" }        Inject env vars into Bash commands (trusted sources only)
  language: "japanese"           Preferred response language (injected into the system prompt)
  model: "main"                 Default profile ID from models
  models.main: { protocol, model, apiKey }   Explicit connection with one API Key source
  models.main.apiKey: { helper: "vault key" }   Profile-bound credential helper (trusted sources only)
  reasoning: { mode: "auto" }    Reasoning mode (auto/on/off), budgetTokens and effort
  cleanupPeriodDays: 30          Transcript retention in days; 0 disables session persistence
  maxTurns: 200                  Maximum tool turns per request (REPL default 200, -p default 50)
  additionalDirectories: ["..."] Extra dirs the file tools may access beyond cwd (trusted sources only)
  disableAllHooks: true          Master switch — turns off every hook AND the statusLine
  respectGitignore: false        Let Glob/Grep search files .gitignore would hide (default: true)
  syntaxHighlightingDisabled: true   Render code blocks as plain text (no ANSI colors)
  prefersReducedMotion: true     Calm, static spinner (no animation) for reduced-motion users
  agentMdExcludes: ["**/AGENT.md"]   Glob/abs-path list of AGENTS.md/AGENT.md files to skip loading
  enableAllProjectMcpServers: true   Auto-approve every server in <cwd>/.mcp.json (trusted folder)
  enabledMcpjsonServers: ["name"]    Approve specific .mcp.json servers
  disabledMcpjsonServers: ["name"]   Reject specific .mcp.json servers
  sandbox.enabled: true              Enable OS shell isolation on macOS/Linux
  sandbox.failClosed: true           Block shell execution when isolation is unavailable (default)
  sandbox.filesystem: {...}          Configure allowWrite/denyWrite/allowRead/denyRead
  sandbox.network: {...}             Optional domain policy and local IPC settings
`);
    process.exit(0);
  }

  if (process.argv[2] === "harness") {
    const { runHarnessCommand } = await import("./harnessCommand.js");
    process.exit(await runHarnessCommand(process.argv.slice(3)));
  }

  const { hardenPrivateDataStorage } = await import("../utils/privateData.js");
  const privateDataReport = await hardenPrivateDataStorage({ projectCwd: process.cwd() });
  if (privateDataReport.issues.length > 0) {
    const first = privateDataReport.issues[0]!;
    console.warn(
      `[easy-agent] ⚠ Could not fully protect local data: ${first.path}: ${first.message}. ` +
        "Run /doctor for details.",
    );
  }

  if (process.argv.includes("--login")) {
    const { runLogin } = await import("./login.js");
    process.exit(await runLogin());
  }

  const modelIndex = process.argv.indexOf("--model");
  const model = modelIndex !== -1 ? process.argv[modelIndex + 1] : undefined;
  const dumpSystemPrompt = process.argv.includes("--dump-system-prompt");
  const permissionMode = parsePermissionMode(process.argv);

  // Headless / print mode. `-p` / `--print` runs a single
  // non-interactive turn (stdin and/or the following arg → one Agentic Loop →
  // stdout → exit). The prompt argument is optional: when absent, input comes
  // from piped stdin. We only treat the token right after the flag as the
  // prompt when it isn't itself another flag.
  const printIndex = process.argv.findIndex((a) => a === "--print" || a === "-p");
  const isPrintMode = printIndex !== -1;
  const printPromptCandidate = isPrintMode ? process.argv[printIndex + 1] : undefined;
  const printPrompt = printPromptCandidate && !printPromptCandidate.startsWith("-") ? printPromptCandidate : undefined;
  // Bypass permissions (auto-approve `ask` prompts). Honored by the
  // headless callback; `deny` rules still apply. Currently only wired into
  // print mode.
  const bypassPermissions = process.argv.includes("--dangerously-skip-permissions");
  // Headless output format. `text` (default) prints just the final
  // answer; `json` emits a single machine-readable `result` object.
  const outputFormatIndex = process.argv.indexOf("--output-format");
  const outputFormat = outputFormatIndex !== -1 ? process.argv[outputFormatIndex + 1] : undefined;
  const isRpcMode = process.argv.includes("--rpc");
  const isAcpMode = process.argv.includes("--acp");
  const exclusiveModes = [
    isPrintMode && "--print",
    isRpcMode && "--rpc",
    isAcpMode && "--acp",
    dumpSystemPrompt && "--dump-system-prompt",
  ].filter(Boolean);
  if (exclusiveModes.length > 1) {
    console.error(`[easy-agent] ${exclusiveModes.join(" and ")} cannot be combined.`);
    process.exit(1);
  }
  if (
    isPrintMode &&
    outputFormat !== undefined &&
    outputFormat !== "text" &&
    outputFormat !== "json" &&
    outputFormat !== "stream-json"
  ) {
    console.error(`[easy-agent] Unsupported --output-format: ${outputFormat}. Use 'text', 'json', or 'stream-json'.`);
    process.exit(1);
  }

  // Build the in-memory `flag` settings source from argv and install it as the
  // highest-priority file-equivalent source BEFORE any loader runs. This makes
  // `--model` (and `--permission-mode`) part of the unified settings chain
  // rather than one-off props, so "CLI overrides files" holds everywhere.
  //
  // `--settings <path>` loads an external settings file as the *base* of the
  // flag layer; inline flags (`--model` / `--permission-mode`) are merged on
  // top so an explicit flag still wins over the file it was paired with.
  const { setFlagSettings } = await import("../config/sources.js");
  const flagSettings: Record<string, unknown> = {};
  const settingsIndex = process.argv.indexOf("--settings");
  const settingsPath = settingsIndex !== -1 ? process.argv[settingsIndex + 1] : undefined;
  if (settingsPath && !settingsPath.startsWith("--")) {
    const path = await import("node:path");
    const { readJsonSettingsFile } = await import("../utils/settings.js");
    const abs = path.isAbsolute(settingsPath) ? settingsPath : path.resolve(process.cwd(), settingsPath);
    const { raw, parseError } = await readJsonSettingsFile<Record<string, unknown>>(abs);
    if (parseError) {
      console.warn(`[easy-agent] ⚠ --settings ignored: ${parseError}`);
    } else if (raw && typeof raw === "object") {
      Object.assign(flagSettings, raw);
    }
  }
  const searchIndex = process.argv.indexOf("--tool-search");
  if (searchIndex !== -1) {
    const mode = process.argv[searchIndex + 1];
    if (mode !== "off" && mode !== "auto" && mode !== "on") {
      console.error("[easy-agent] --tool-search requires off, auto or on.");
      process.exit(1);
    }
    flagSettings.toolSearch = mode;
  }
  const timeIndex = process.argv.indexOf("--timeout-ms");
  let timeoutMs: number | undefined;
  if (timeIndex !== -1) {
    const raw = process.argv[timeIndex + 1] ?? "";
    timeoutMs = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!isPrintMode || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      console.error("[easy-agent] --timeout-ms requires -p and an integer from 1 to 2147483647.");
      process.exit(1);
    }
  }
  const deadlineIndex = process.argv.indexOf("--deadline-ms");
  let deadlineMs: number | undefined;
  if (deadlineIndex !== -1) {
    const raw = process.argv[deadlineIndex + 1] ?? "";
    deadlineMs = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (
      !isPrintMode ||
      timeoutMs !== undefined ||
      !Number.isSafeInteger(deadlineMs) ||
      deadlineMs <= 0 ||
      deadlineMs - Date.now() > 2_147_483_647
    ) {
      console.error(
        "[easy-agent] --deadline-ms requires -p and a Unix timestamp in ms at most 2147483647 ms ahead. Do not combine with --timeout-ms.",
      );
      process.exit(1);
    }
  }
  const maxTurnsIndex = process.argv.indexOf("--max-turns");
  if (maxTurnsIndex !== -1) {
    const raw = process.argv[maxTurnsIndex + 1] ?? "";
    const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 1) {
      console.error("[easy-agent] --max-turns requires a positive integer.");
      process.exit(1);
    }
    flagSettings.maxTurns = value;
  }
  if (model) flagSettings.model = model;
  if (permissionMode) flagSettings.mode = permissionMode;
  setFlagSettings(flagSettings);

  // `--harness <name|file|package>`: the Agent this run uses. A spec file or
  // a Harness package applies to this run only; nothing is written to the settings.
  let harness: { name: string } | { spec: unknown } | import("../sdk/defineHarness.js").DefinedHarness | undefined;
  const harnessIndex = process.argv.indexOf("--harness");
  if (harnessIndex !== -1) {
    const value = process.argv[harnessIndex + 1];
    if (!value || value.startsWith("-")) {
      console.error("[easy-agent] --harness requires an Agent name, a spec file, or a Harness package.");
      process.exit(1);
    }
    const { harnessTarget } = await import("../harness/target.js");
    const { isHarnessPackageReference, loadHarnessPackage } = await import("../sdk/harnessPackage.js");
    try {
      if (await isHarnessPackageReference(value, process.cwd())) {
        harness = await loadHarnessPackage(value, { cwd: process.cwd() });
      } else {
        const target = await harnessTarget(value, process.cwd());
        harness = "spec" in target ? { spec: target.spec } : { name: target.name };
      }
    } catch (error) {
      console.error(`[easy-agent] --harness: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }

  // Resolve workspace trust before loading project-controlled environment or
  // trust-sensitive settings. Non-interactive invocations use the persisted
  // trust decision unless the caller explicitly opts in for this process.
  const cwd = process.cwd();
  const trustProjectConfig = process.argv.includes("--trust-project-config");
  if (trustProjectConfig) {
    const { trustProjectForSession } = await import("../config/globalState.js");
    await trustProjectForSession(cwd);
  }

  const isNonInteractiveMode = isPrintMode || isRpcMode || isAcpMode || dumpSystemPrompt || !process.stdin.isTTY;
  if (!trustProjectConfig && !isNonInteractiveMode) {
    const { ensureTrusted } = await import("../ui/trustGate.js");
    const trusted = await ensureTrusted(cwd);
    if (!trusted) {
      console.log("Not trusted — exiting. Re-run and choose to trust this folder to continue.");
      process.exit(0);
    }
  }

  const resumeIndex = process.argv.indexOf("--resume");
  const resumeValue = resumeIndex !== -1 ? process.argv[resumeIndex + 1] : undefined;
  const resumeSessionId = resumeIndex !== -1 && resumeValue && !resumeValue.startsWith("--") ? resumeValue : null;
  const shouldResume = resumeIndex !== -1;

  // Plugins: `--plugin-dir <dir>` (repeatable) loads dev plugins from disk.
  const pluginDirs: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === "--plugin-dir" && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) {
      pluginDirs.push(process.argv[i + 1]);
    }
  }
  // Trust and the flag settings layer are already settled above, and local
  // data was hardened first thing, so the workspace bootstrap only loads.
  const workspaceOptions = {
    cwd,
    pluginDirs,
    hardenPrivateData: false,
    services: false,
    ...(harness ? { harness } : {}),
  } as const;

  // RPC mode bootstraps the workspace itself when the client calls
  // `initialize`, so the client can pick the trust mode first.
  if (isRpcMode) {
    const { runRpcOverStdio } = await import("../rpc/stdio.js");
    await runRpcOverStdio({ cwd, pluginDirs, version: VERSION, ...(harness ? { harness } : {}) });
    return;
  }

  // ACP mode creates the runtime for the directory of the editor's first session.
  if (isAcpMode) {
    const { runAcpOverStdio } = await import("../acp/stdio.js");
    await runAcpOverStdio({
      version: VERSION,
      pluginDirs,
      trustWorkspace: trustProjectConfig,
      ...(harness ? { harness } : {}),
    });
    return;
  }

  if (dumpSystemPrompt) {
    // Only the prompt-facing bootstrap: nothing configured by the workspace runs.
    const { loadWorkspace } = await import("../sdk/bootstrap.js");
    const { isDefinedHarness } = await import("../sdk/defineHarness.js");
    if (isDefinedHarness(harness)) {
      console.error("[easy-agent] --dump-system-prompt does not run Harness packages; use eagent harness show.");
      process.exit(1);
    }
    await loadWorkspace(workspaceOptions);
    const { buildSystemPrompt, renderSystemPrompt } = await import("../context/systemPrompt.js");
    const systemParts = await buildSystemPrompt({ cwd });
    const system = renderSystemPrompt(systemParts);
    console.log(system);
    process.exit(0);
  }

  // A resumed session runs with the Agent it last ran with, unless `--harness` picks one.
  let runtime: import("../sdk/runtime.js").AgentRuntime;
  try {
    const { createAgentRuntime } = await import("../sdk/index.js");
    runtime = await createAgentRuntime({
      ...workspaceOptions,
      ...(!harness && shouldResume && !isPrintMode ? { harness: { session: resumeSessionId ?? true } } : {}),
    });
  } catch (error) {
    const { ConfigurationError } = await import("../config/values.js");
    if (
      isPrintMode &&
      error instanceof ConfigurationError &&
      (outputFormat === "json" || outputFormat === "stream-json")
    ) {
      const { writeHeadlessConfigurationError } = await import("./headless.js");
      writeHeadlessConfigurationError(error, outputFormat);
      process.exit(1);
    }
    throw error;
  }

  // Terminal render preferences, read once like the other startup settings.
  {
    const { readMergedBooleanSetting } = await import("../utils/settings.js");
    const { setSyntaxHighlightingDisabled } = await import("../ui/markdown/highlight.js");
    const { setReducedMotion } = await import("../ui/motionPrefs.js");
    setSyntaxHighlightingDisabled(
      (await readMergedBooleanSetting(cwd, "syntaxHighlightingDisabled").catch(() => undefined)) === true,
    );
    setReducedMotion((await readMergedBooleanSetting(cwd, "prefersReducedMotion").catch(() => undefined)) === true);
  }

  // Headless / print mode runs one turn and exits, so it never reaches the
  // interactive REPL below. It has no later UI phase: MCP servers and plugin
  // services connect before the request so their tools are usable.
  if (isPrintMode) {
    await runtime.startServices({ mcpServers: true, wait: true });
    const { runHeadless } = await import("./headless.js");
    await runHeadless({
      runtime,
      promptArg: printPrompt,
      timeoutMs,
      deadlineMs,
      permissionMode,
      bypassPermissions,
      saveSession: process.argv.includes("--save-session"),
      outputFormat: outputFormat === "json" ? "json" : outputFormat === "stream-json" ? "stream-json" : "text",
    });
    return;
  }

  const React = await import("react");
  const { render } = await import("ink");
  const { App } = await import("../ui/App.js");
  // All model selections are profile IDs from the shared connection resolver.
  const resolvedModel = await runtime.resolveModel();

  // MCP servers and plugin services connect in the background: a slow `npx`
  // cold start would otherwise leave the terminal black. If the user submits
  // before MCP tools land, the model sees them on the next turn.
  await runtime.startServices({ mcpServers: true, wait: false });

  // Mark the UI as live BEFORE render() so any background warning that
  // resolves during/after the first frame (e.g. a slow MCP connect failing)
  // is routed into the in-UI notice bus instead of being printed straight to
  // stderr where it would tear through Ink's rendered frame.
  const { setUiActive } = await import("../state/uiNoticeStore.js");
  setUiActive(true);

  const { waitUntilExit } = render(
    React.createElement(App, { runtime, model: resolvedModel, permissionMode, resumeSessionId, shouldResume }),
    { exitOnCtrlC: false },
  );
  await waitUntilExit();
}

main().catch((err) => {
  console.error("Fatal: " + err.message);
  process.exit(1);
});
