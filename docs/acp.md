# Editors (Agent Client Protocol)

`eagent --acp` runs Easy Agent as an [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent, so editors that speak ACP, such as Zed and JetBrains IDEs, can use it as an external agent. The editor starts the process and talks JSON-RPC over stdio; prompts, streamed replies, tool calls, diffs, and permission requests appear in the editor's agent panel.

Easy Agent implements ACP protocol version 1. It passes the [ACP Test Compatibility Kit](https://github.com/agentclientprotocol/acp-tck) v1 suite.

## Set up

Install Easy Agent and save a model API key once:

```bash
npm install -g eagent
eagent --login
```

`eagent --login` selects one of the four supported protocols, asks for one API Key and an upstream model, and creates a profile in your private user settings, with the key in the [credential store](./model-profiles.md#credential-store). A saved profile selected with `EASY_AGENT_PROFILE`, or a complete `EASY_AGENT_PROTOCOL` / `EASY_AGENT_MODEL` temporary connection, works without login. Local endpoints explicitly select `authentication.type: "none"`. ACP model lists, authentication state, restores and prompts use the same [profile contract](./model-profiles.md); a missing profile is a configuration error.

### Zed

Add the agent to Zed's `settings.json`:

```json
{
  "agent_servers": {
    "Easy Agent": {
      "type": "custom",
      "command": "eagent",
      "args": ["--acp"]
    }
  }
}
```

Then open the agent panel and start a new Easy Agent thread.

### JetBrains IDEs

Add the agent to `~/.jetbrains/acp.json`:

```json
{
  "agent_servers": {
    "Easy Agent": {
      "command": "eagent",
      "args": ["--acp"]
    }
  }
}
```

### Without a global install

Point the editor at `npx` instead: command `npx`, arguments `["-y", "eagent", "--acp"]`.

## Workspace trust

An editor cannot show Easy Agent's trust prompt, so ACP mode uses the trust decision saved for the workspace. A workspace you have never trusted runs with its project settings, `.env`, hooks, project MCP servers, and plugin executables ignored; user settings and permission rules still apply.

To trust a workspace, either open it once in the terminal with `eagent` and accept the prompt, or add `--trust-project-config` to the agent's arguments to trust whichever workspace the editor opens, for that process only.

Add `--harness <name|file|package>` to the agent's arguments to run another Agent than `default` (see [Agent specs](./configuration.md#agent-specs-harnesses) and [Harness packages](./harness-packages.md)). An Agent that does not resolve makes `session/new` fail with the reason.

## What maps to what

| Easy Agent | ACP |
| --- | --- |
| A session, saved under `~/.easy-agent/projects/` | A session. `session/new`, `session/load` (replays the conversation), `session/resume`, `session/list`, `session/close`, `session/delete` |
| A turn | `session/prompt`. Text, images, and embedded files are accepted; a link to a file is passed as a reference the model can read |
| Streamed text and thinking | `agent_message_chunk`, `agent_thought_chunk` |
| A tool call | `tool_call` and `tool_call_update` with a title, kind, the input, affected files, the output, and a diff for `Write`, `Edit`, and `MultiEdit` |
| A permission prompt | `session/request_permission` with Allow, Always allow this session, and Reject |
| Plan approval when leaving plan mode | `session/request_permission` of kind `switch_mode`, with the plan and the four approval choices |
| `AskUserQuestion` | A form `elicitation/create` when the editor supports forms; otherwise the question is cancelled and the model continues without an answer |
| Permission modes (default, plan, auto) | Session modes: `session/set_mode` and `current_mode_update` |
| The todo list or task list | `plan` |
| Context window usage | `usage_update` |
| Slash commands | `available_commands_update`. Commands that open a terminal view, such as `/resume` or `/diff`, are left out |
| Interrupt | `session/cancel`; the prompt ends with `cancelled` |
| MCP servers configured in the editor | Connected when a session opens, alongside the ones in Easy Agent's settings; a configured server with the same name wins |

ACP streams text and thoughts as they arrive. The editor cannot retract chunks it has already received, so when a model request restarts after sending partial output, Easy Agent displays a short notice separating the attempts. Only the committed reply appears when you reload the session.

If a stream ends or restarts before a tool call is complete, its pending card changes to `failed`. Easy Agent discards the incomplete arguments and leaves the tool unexecuted.

Permission rules, the sandbox, and the Auto Mode classifier decide before a request reaches the editor; the editor cannot approve a call that settings deny. Easy Agent runs tools itself, in the session's directory, and does not use the editor's file system or terminal methods.

## Authentication

When no credentials are configured, `session/new` fails with ACP's `auth_required` error. If the editor supports terminal login, Easy Agent offers it in `authMethods`: the editor runs `eagent --login` in a terminal and reconnects afterwards.

## Limits

- One process serves one workspace. The editor's first session decides the directory; a session for another directory opens once every session of the first one is closed.
- Audio prompts are not supported.
- ACP has no way to add input to a running prompt, so a `session/prompt` sent while another runs waits for it and starts the next turn. The SDK's `insert()` and RPC's `session/insert` are not available over ACP.
- A background agent's result is delivered with the next prompt; it does not start a turn on its own.

## ACP Registry

`npm run acp:registry-entry` writes the registry entry for the current version to `.acp-registry/easy-agent/` (`agent.json` and `icon.svg`). After the version is published to npm, copy that folder into a fork of [agentclientprotocol/registry](https://github.com/agentclientprotocol/registry) and open a pull request; later versions are picked up from npm automatically.
