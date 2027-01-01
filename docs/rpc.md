# RPC mode

`eagent --rpc` serves the [session SDK](./sdk.md) over JSON-RPC 2.0 on stdin and stdout, for editors, desktop apps, and programs not written in Node.js. One process serves one workspace, its current directory, and can hold several sessions at once.

The protocol is **experimental** in the 0.x releases. It carries a version (`protocolVersion`, currently `1`): adding methods, params, result fields, or event fields keeps the version; removing or changing the meaning of any of them bumps it. Both sides must ignore fields they do not know.

The machine-readable definition is [rpc-protocol.schema.json](./rpc-protocol.schema.json). It is generated from `src/rpc/protocol.ts` (`npm run rpc:schema`), and the protocol tests validate every message the server sends against it.

Configuration uses the shared [model profile contract](./model-profiles.md). `config/read` returns redacted values and diagnostics; `config/write` validates and saves a canonical setting. Configuration errors retain `data.code: "configuration"`, `field` and optional `source`. When no model can be chosen they add `reason` (`model_not_configured`, `model_selection_required`, or `profile_not_found`) and `profiles`, the profile IDs that can be selected, so a client can word the remedy its own way; a `turn_failed` event carries the same fields in its `error`. API Keys and helper output are not included in RPC state or request records.

A complete client in about 80 lines of plain Node.js is in [examples/rpc-client.mjs](../examples/rpc-client.mjs).

## Transport

- One JSON-RPC 2.0 message per line, UTF-8, in both directions. Every message carries `"jsonrpc": "2.0"`. Batches are not supported.
- stdout carries protocol messages only. Diagnostics go to stderr; anything else in the process that writes to stdout is redirected there too.
- Requests are handled concurrently: a long `session/send` does not hold up `session/interrupt` or `session/respond`. Responses can arrive in any order; match them by `id`.
- A request without `id` is a notification: it runs, and nothing is sent back.
- The server never sends requests. Everything it needs from the client, such as permission decisions, arrives as an event the client answers with `session/respond`.
- The process exits with 0 after answering `shutdown` or when stdin closes. Before exiting it closes every session, which ends running turns, and answers the requests still in flight. An internal failure exits with 1 after writing the error to stderr.

## Lifecycle

```text
client                                   server
  │  initialize {protocolVersion: 1}        │  bootstraps the workspace
  │ ─────────────────────────────────────▶ │
  │ ◀───────────────────────────────────── │  {protocolVersion, workspace, capabilities}
  │  session/create                         │
  │ ─────────────────────────────────────▶ │
  │ ◀── session/event (state_snapshot) ─── │
  │ ◀───────────────────────────────────── │  {sessionId, state}
  │  session/send {sessionId, input}        │
  │ ─────────────────────────────────────▶ │
  │ ◀── session/event (turn_started, text_delta, tool_started, …) ──
  │ ◀── session/event (request_opened) ─── │  a tool needs confirmation
  │  session/respond {requestId, response}  │
  │ ─────────────────────────────────────▶ │
  │ ◀── session/event (…, turn_completed) ─│
  │ ◀───────────────────────────────────── │  TurnResult for session/send
  │  shutdown                               │
  │ ─────────────────────────────────────▶ │  exits 0
```

Requests sent while `initialize` is running wait for it to finish, so a client may pipeline them. The workspace bootstrap (trust, `.env`, skills, agents, plugins, sandbox) runs during `initialize`, so the client chooses the trust mode before anything configured by the workspace executes.

## Methods

| Method | Params | Result |
| --- | --- | --- |
| `initialize` | `protocolVersion`, `clientInfo?`, `trust?`, `interactions?`, `services?`, `harness?`, `traceEvents?` | `protocolVersion`, `sessionProtocolVersion`, `serverInfo`, `workspace`, `capabilities` |
| `runtime/capabilities` | | built-in commands, skills, user commands, sub-agent types, output style |
| `runtime/inventory` | `harness?` (`name?` or `spec?`) | skills, commands, sub-agents, output styles, MCP servers, plugins, hooks, rule files, tools, prompt sections, and context sources, each with its source, path, whether it is in effect and why not, and token estimates; see the [SDK inventory](./sdk.md#inventory). With `harness` (experimental), as that Agent has them; data code `harness` when it does not resolve |
| `runtime/harness` | `name?`, `spec?` | an Agent resolved like `getHarness()`: every setting with its value and source, ignored values and reasons, issues, and a hash; see the [SDK](./sdk.md#agents). Experimental |
| `runtime/diffHarness` | `a`, `b` (each `name?` or `spec?`; neither is `default`), `prompt?` | `a`, `b` (name and hash), `differences` (the settings that differ), and with `prompt` `request`: the first request each Agent renders for it, compared by component, like [`diffHarness()`](./sdk.md#agents). Rendering sends nothing and runs no tool or hook. Data code `harness` when an Agent does not resolve, `invalid_argument` for a prompt that makes no model request. Experimental |
| `runtime/reload` | | registry sizes after reloading skills, commands, sub-agents, output styles, and plugins from disk, plugin MCP servers started and stopped, plugin errors; open sessions use the new set from their next turn |
| `harness/list` | | `harnesses` (each with `builtIn`, `defined`, `description?`, `extends?`, `dependents`, `projectDefault`, `errors`), `projectDefault` (`name`, `path`, `applied`, `reason?`, or null), and `path` of the user settings file; see [Agent management](./sdk.md#agent-management). Experimental, like every `harness/*` method |
| `harness/read` | `name` | the Agent's stored `spec` (`{}` for an unchanged built-in) with the `harness/list` fields; data code `not_found` for an unknown name |
| `harness/write` | `name`, `spec` | `name`, `spec` as stored, `created`, `affected` (the Agent and every Agent that extends it), `reloaded` (this server's runtime uses an affected Agent and reloaded it). A spec that would break an Agent (invalid, `extends` missing or in a cycle, unreadable `file`) fails with data code `harness` and nothing is written. `default` stores only its changes |
| `harness/writePrompt` | `name`, `text` | `file` (`prompts/<name>`, for a spec's `{ "file": ... }`) and `path`: the text written to `prompts/<name>` next to the user settings file. `name` ends in `.md` without directories; otherwise data code `invalid_argument` |
| `harness/delete` | `name` | `deleted`, `affected`, `reloaded`; `default` goes back to the built-in. An Agent others extend fails with data code `harness` |
| `harness/rename` | `from`, `to` | `from`, `updatedExtends`, `updatedProjectDefault`, `affected`, `reloaded` |
| `harness/export` | `name` | `{ format: "easy-agent-harness", version: 1, name, spec }`: the spec over the built-in default, its whole `extends` chain and its text files inline |
| `harness/previewImport` | `data` (an export) | `name`, `spec`, `exists`, the built-in `tools` and configured `mcpServers` it keeps here, `permissions` (`mode` here, the rules the spec adds), `sets` (the spec keys it sets), `errors`, and `fingerprint`. Show it to the user before importing |
| `harness/import` | `data`, `fingerprint`, `name?`, `replace?` | as `harness/write`; content that differs from the confirmed preview, or an existing name without `replace`, fails with data code `invalid_argument` |
| `harness/setProjectDefault` | `name` (`null` or `"default"` goes back to `default`) | `name`, `path` of the local settings file; needs a trusted workspace (data code `untrusted`), and applies to processes started afterwards |
| `mcp/approve` | `name`, `approved`, `scope?` (`user`, `project`, `local`; default `local`) | `name`, `approved`, `scope`, `status` (null when not running), `error?`; saves the decision for a `.mcp.json` server and connects or stops it. Fails with data code `untrusted` in an untrusted workspace |
| `mcp/reconnect` | `name` | `name`, `status`, `error?`, `toolCount` |
| `plugins/list` | | `installed` (version, `enabled`, `scope`, components, `hasExecutableComponents`, `executablesTrusted`, warnings), `available` from the registered marketplaces, `marketplaces`, `errors`, `projectTrusted` |
| `plugins/preview` | `pluginId` (`name@marketplace`) | `pluginId`, `version`, `fingerprint`, `description?`, `components`, `hasExecutableComponents`, `warnings`, `errors`; fetches and validates without installing. Show it to the user before installing |
| `plugins/install` | `pluginId`, `scope?` (default `user`), `fingerprint` | the `plugins/list` view; `fingerprint` comes from the preview the user confirmed, and content that changed since fails with data code `plugin` |
| `plugins/update` | `pluginId`, `scope?`, `fingerprint` | the `plugins/list` view |
| `plugins/enable`, `plugins/disable` | `pluginId`, `scope?` (default `user`) | the `plugins/list` view. In an untrusted workspace the `project` and `local` scopes fail with data code `untrusted` (also for install and update), since those settings would not apply |
| `plugins/uninstall` | `pluginId`, `scope?`, `keepData?` | the `plugins/list` view; the plugin's files go when no scope still has it installed |
| `marketplace/add` | `source`: a local directory, a Git URL, or GitHub `owner/repo` | the `plugins/list` view |
| `marketplace/update`, `marketplace/remove` | `name` | the `plugins/list` view |
| `config/read` | | every settings source (path, whether it applies, display-safe values), the effective value, source, and reload policy of each key, the model profiles, and the keys only user settings may set |
| `config/write` | `scope` (`user`, `project`, `local`), `key`, `value` (`null` deletes) | `reload`; validated before writing, `[redacted]` inside the value keeps the stored secret, `mode` and `autoMode` only in `user` |
| `workspace/trust` | `trusted` | `trusted`; saved trust applies when the next process starts |
| `models/check` | `model` (profile ID) | `ok`, `protocol`, `model`, `latencyMs`, and `error` without credentials |
| `models/list` | `model` | `models`: ids from the provider's model list |
| `models/discover` | `connection`, optional `operationId` | `status`, `models` with IDs, provider declarations and effective metadata, optional `error` |
| `models/probe` | `profile`, optional `operationId` | One model's `chat`, `tools`, `forcedTools` results, `verified`, `metadata` and optional `error` |
| `models/cancel` | `operationId` | `cancelled` indicates whether an in-flight discovery or probe was found on this connection. Use a distinct ID for each concurrent request. |
| `models/metadata` | `profile` | Effective capabilities, `sources` by field, and `conflicts`. No provider request. |
| `models/save` | `scope`, `profiles`, optional `remove`, `replace`, `defaultModel` | `saved` lists the written IDs. Review the changes before sending this call. See [model setup](./model-profiles.md#model-setup). |
| `session/create` | `model?`, `permissionMode?`, `persist?`, `autoTitle?` | `sessionId`, `state` |
| `session/resume` | `sessionId?` (default: latest), `model?`, `permissionMode?`, `autoTitle?` | `sessionId`, `state`, `harness` (experimental): the Agent the session last ran with compared with this server's, `recorded`, `current`, `status` (`same`, `changed`, `deleted`, `other`), `changed` (setting keys), `message`; see [Sessions and Agents](./sdk.md#sessions-and-agents). When they differ, the session records this server's Agent |
| `session/list` | `limit?`, `includeArchived?` | `sessions`: saved sessions, most recent first, archived ones only with `includeArchived: true`; each has `title?` with `titleSource?` (`user` or `generated`), `archived?`, and `harness: { name, hash? }` (experimental), the Agent it last ran with, `default` for sessions saved before Agents were recorded |
| `session/history` | `sessionId` | Display-only `segments` of earlier compacted messages, oldest first, and their `revertedToolUses`. See [SDK](./sdk.md) for clear, rewind and attachment handling. The current context comes separately from `session/read` or `session/resume`. |
| `session/read` | `sessionId` | `summary`, `messages` of a saved session, without opening it |
| `session/rename` | `sessionId`, `title` (empty clears it) | `session`: the updated summary |
| `session/fork` | `sessionId`, `title?`, `fromMessage?` (a checkpoint id: the copy ends just before that prompt) | `session`: summary of the copy, which keeps the file checkpoints of its turns |
| `session/archive` | `sessionId`, `archived` (`false` brings it back) | `session`: the updated summary; an archived session can still be read, resumed, and opened |
| `session/delete` | `sessionId` | `{}`; the session must not be open |
| `session/send` | `sessionId`, `input`, `queue?`, `images?`, `timeoutMs?` | `TurnResult`, once the turn and its follow-up turns end |
| `session/insert` | `sessionId`, `input`, `images?` | `outcome`: `inserted` (with `turnId`), `queued` (with the `result` of the turn the input ran as), or `blocked` (with the hook or cancellation `reason`) |
| `session/command` | `sessionId`, `name`, `args?` | `TurnResult` of a local command such as `mode` or `compact` |
| `session/respond` | `sessionId`, `requestId`, `response` | `outcome`: `resolved` or `stale` |
| `session/progress` | `sessionId` | Current `SessionProgress` snapshot |
| `session/pause` / `session/continue` | `sessionId` | Pause new calls or continue the held work. Returns `SessionProgress` |
| `session/cancel` | `sessionId` | Cancel pending work and signal this session’s running agents. Returns `SessionProgress` |
| `session/control` | `sessionId`, `input`, `turnId?` | `{ action: "input" }` for ordinary text, otherwise `{ action, progress }` for `progress`, `pause`, `continue` or `cancel` |
| `session/interrupt` | `sessionId` | `outcome`: `permission_denied`, `question_cancelled`, `turn_aborted`, or `idle` |
| `session/state` | `sessionId` | `SessionState` |
| `session/shell` | `sessionId`, `command` | `output`, `isError`: a shell command run without the model, under the Bash tool rules |
| `session/retryAutoReview` | `sessionId` | `{}` resets automatic review for the next eligible call. Pending requests stay open |
| `session/setPermissionMode` | `sessionId`, `mode`, `confirmYolo?`, `scopeRevision?` | `{}` applies the mode to subsequent calls. Open approvals stay pending |
| `session/revokePermissionGrant` | `sessionId`, `grantId` | `{}` removes one live-session approval and emits `permission_grants_changed` |
| `session/setModel` | `sessionId`, `model` (`"default"` clears the override) | `{}`; right away, emits `model_changed` |
| `session/setThinking` | `sessionId`, `thinking`: `"on"`, `"off"`, or a token budget | `{}`; emits `thinking_changed` |
| `session/setEffort` | `sessionId`, `effort`: `low`, `medium`, `high`, `max`, or `null` for the model default | `{}`; emits `thinking_changed` |
| `session/stopBackgroundAgent` | `sessionId`, `agentId` | `stopped`: false when the session did not start that agent |
| `session/context` | `sessionId` | context window, `used`, `free`, and `categories` (system, tools, mcp, skills, plugins, rules, messages) with items; the totals match `/context`. After the first request it is read from the latest request (`basis: "request"`) and adds `components`, every part of the request body with its bytes, and `request` with the provider's usage, cache reads and writes, and the input tokens by part (counted by the provider when it can, `estimated: false`); before, an estimate (`basis: "estimate"`). See the [SDK context breakdown](./sdk.md#context-breakdown) |
| `session/trace` | `sessionId`, `cursor?`, `limit?`, `maxBytes?`, `kinds?`, `decisionKinds?`, `purposes?`, `requestId?`, `turnId?`, `agentId?`, `content?` | Experimental. A page of the session's request and decision records, oldest first: `entries`, `cursor` to read on, `hasMore`, and what could not be read (`skippedLines`, `incompleteTail`, `dropped`, `writeErrors`, `missing`). Works for a session open in this process and for a saved session of the workspace. See [Records](#records) |
| `session/checkpoints` | `sessionId` | `checkpoints`: the prompts the conversation can go back to, oldest first, each with `id`, `messageIndex` in `SessionState.messages`, `prompt`, and `files` (whether the files can be restored) |
| `session/rewind` | `sessionId`, `toMessage?` (checkpoint id), `scope` (`files`, `conversation`, `both`), `paths?` (limits a `files` rewind to these files), `dryRun?` | `scope`, `dryRun`, `checkpoint`, `messagesRemoved`, `files` (`paths`, `insertions`, `deletions`); restores to just before the checkpoint's prompt and emits `session_rewound`. Without `toMessage`, a `files` rewind undoes every edit the session tracked. Fails with data code `busy` while a turn runs, `not_found` for an unknown checkpoint or one without file checkpoints. See the [SDK rewind](./sdk.md#checkpoints-and-rewind) |
| `session/close` | `sessionId` | `{}` |
| `shutdown` | | `{}`, then the process exits |

`initialize` params:

- `protocolVersion` (required): the version the client speaks. An unsupported version fails with `-32002` and `data.supported`.
- `trust`: `"persisted"` (default) uses the trust decision saved for the workspace. `"session"` trusts it for this process only, like `--trust-project-config`. An untrusted workspace ignores project settings, `.env` credentials, hooks, project MCP servers, plugin executables, and model profiles; `workspace.ignoredProjectConfig` lists what was ignored.
- `interactions`: the request kinds the client answers, from `permission`, `plan_approval`, `question`. Default: all three. Kinds left out get the safe default without being published: permission and plan approval are denied, questions are cancelled.
- `services`: `"background"` (default) connects MCP servers and plugin services after answering, so a slow server does not delay startup; their tools appear once connected. `"wait"` connects them before answering.
- `harness` (experimental): the Agent the sessions use, `{ name }` from `harnesses` in the user settings, `{ spec }` resolved over its `extends`, or `{ session }` (a session id, or `true` for the latest), the Agent that saved session last ran with (`default` when it was deleted, with a `runtime/log` warning); only one. A client that reopens a session starts a server this way, so the session continues with its Agent. Defaults to the `--harness` the server was started with, then the workspace's default Agent (`harness/setProjectDefault`), then `default`. An Agent that does not resolve fails `initialize` with `-32000` and data code `harness`; the client can call `initialize` again. See [Agent specs](./configuration.md#agent-specs-harnesses).
- `traceEvents` (experimental): `true` sends `session/traceEvent` notifications for the sessions this connection opens (see [Records](#records)). Default: none are sent, so existing clients see no new messages.

Use `session/progress` for a local snapshot or follow the `progress_changed` events. Pass the displayed turn ID to `session/control` to protect a newer turn from stale controls. A standalone control during an active task also returns immediately in the `control` field of `session/send` or `session/insert`. See [Task progress and controls](./sdk.md#task-progress-and-controls) for the snapshot fields and cancellation behavior. `session/continue` releases paused work. `session/resume` opens a saved conversation.

When a turn reaches its tool-turn limit or stops after repeated identical tool failures, `TurnResult` and the `turn_completed` event can include a `stopMessage` with the reason and a next step. On `stream_restart` with reason `stream_retry`, discard provisional text and thinking. The next `api_retry` reports the delay before the new attempt.

`session/send` accepts `images`, a list of `{ data, mimeType }` with base64 PNG, JPEG, GIF, or WebP data; the model sees them after the text. With `queue: true` it waits for a running turn to finish instead of failing with `busy`. Without it, ordinary input while the session is busy fails with error data code `busy`.

An optional `timeoutMs` (integer from 1 to 2,147,483,647) limits one `session/send` from the time the SDK receives it. The limit includes queue time, pauses, approvals and automatic plan follow-ups. Omit it for no time limit. Clients with an overall deadline should pass the remaining budget on each send.

On expiry the affected `TurnResult` reports `reason: "aborted"`, `timedOut: true` and a `stopMessage`. Check `followUps` for a timeout during automatic plan execution. A submission that expires in the queue has `turnId: null` and leaves the active turn running. Explicit cancellation omits `timedOut`. Cleanup can outlast the limit. Check the effects of an interrupted action before retrying it.

`session/insert` adds input to the running turn instead: the turn's next model request carries it, after the results of the tools running now. When the turn makes no further request (it ended, was interrupted, or ran a local command), the input runs as the next turn, ahead of `queue: true` sends. Commands, and input sent while nothing runs, are sent like `queue: true`. The response comes once the input joined the turn, or when the turn it ran as ended. See [Input during a turn](./sdk.md#input-during-a-turn).

`/resume <id>` sent as input switches the session to another saved conversation: a `session_replaced` event carries the new id, which addresses the session from then on. The old id answers every call with data code `replaced` and `data.replacedBy`.

Sessions opened on a connection run in this process. Tool-turn budgets follow the terminal: 200 by default, or the `maxTurns` setting.

## Events

The server sends `session/event` notifications; `params` is one session event exactly as the SDK produces it, with `type`, `sessionId`, and a per-session sequence number `seq`. Each session's events start with a `state_snapshot`, sent before the response that opened the session. The event types and their fields are listed in the [SDK documentation](./sdk.md#events).

`session/updated` notifications carry `{ session }`, a saved session's summary as `session/list` reports it, after it was renamed, archived, brought back, or titled. A session opened with `autoTitle: true` gets a title from the background model after the first task (greetings alone are skipped) (see [`session.autoTitle`](./configuration.md)), unless it has one; the request is recorded with the purpose `title`.

`runtime/log` notifications carry startup warnings and errors: `{ level: "warn" | "error", message }`. They are also written to stderr.

### Records

`session/trace` reads a session's [request and decision records](./configuration.md#request-records) the way [`AgentSession.getTrace()`](./sdk.md#request-and-decision-records) does, with the same params (without `signal`) and the same page. A session open in this process is read after its pending records are written; another `sessionId` is read from the workspace's saved record file, and fails with data code `not_found` when the workspace has no such session. Failures: `invalid_argument` (a malformed cursor or filter; schema violations are `-32602`), and `trace` (the record file cannot be read as that session's).

With `traceEvents: true`, each session the connection opens also sends `session/traceEvent` notifications: `{ type: "request_started", sessionId, request }` when a model request goes out (its id, purpose, parent, turn, sub-agent, protocol, model), `{ type: "request_completed", sessionId, request }` with the request's summary when it finishes, and `{ type: "decision", sessionId, decision }`. They are separate from `session/event`, carry no `seq`, and are not replayed: read what came before with `session/trace`.

## Interaction requests

A request the client must answer arrives as a `request_opened` event:

```json
{"jsonrpc":"2.0","method":"session/event","params":{"type":"request_opened","sessionId":"…","seq":12,
 "request":{"kind":"permission","id":"…","turnId":"…","toolUseId":"toolu_…","toolName":"Write",
            "input":{"file_path":"notes.txt","content":"…"},"summary":"…","risk":"…","ruleHint":"Write"}}}
```

`toolUseId` matches the `toolUseId` of the `tool_started` event for the same call.

Tool start/completion events and permission requests also carry optional experimental `render` metadata (`kind`, `summaryKey`). `session/state` includes `toolDisplay`, the current tool-name-to-render map for restored messages. The client selects a display from these fields and falls back to a generic view for unknown kinds; neither field affects permissions. See [SDK tool events](sdk.md) for the display contract.

Answer with `session/respond`:

| `kind` | `response` |
| --- | --- |
| `permission` | `{ "decision": "allow_once" \| "allow_always" \| "deny" }` |
| `plan_approval` | `{ "decision": "approve", "clearContext"?: true, "acceptEdits"?: true }` or `{ "decision": "reject", "feedback"?: "…" }` |
| `question` | `{ "answers": { "<question>": "<label>" } }` or `{ "cancelled": true }` |

A `request_resolved` event follows when the request stops being pending, whether by a response, `session/interrupt`, the end of the turn, or the session closing. A response to a request that is no longer pending returns `outcome: "stale"`. Pending requests are also listed in `SessionState.pendingRequests`, so a client that reconnects its UI can call `session/state` and show them again.

`session/state` reports the selected `permissionMode` separately from `autoReview`. The `auto_review_changed` event carries the updated `autoReview` object. Display its `status` and `message`, and offer `session/retryAutoReview` when `canRetry` is true. A permission prompt includes its own `reason` and, when it came from the reviewer, its `autoReview` snapshot. See [automatic review](./sdk.md#automatic-review).

A model connection request can carry a structured `connection` preview. Show the destination, credential source, scope, possible cost of up to three checks and change to the default. Use the supplied `summary` when the structured field is absent.

The client can offer `allow_always` only when a permission request includes `sessionGrant`. Show the tool, target, directory, and session lifetime. The server derives the grant and sends its ID in `permission_grants_changed.permissionGrants` and `session/state.permissionGrants`. Denied calls cannot be approved.

`session/create` and `session/resume` accept `default`, `plan`, and `auto`. Read the live `permissionScope` through `session/state` and show the [execution scope and consequences](./configuration.md#session-approvals). A `yoloBlockedReason` prevents activation. After explicit user confirmation send `session/setPermissionMode` with `mode: "yolo"`, `confirmYolo: true`, and the displayed `permissionScope.revision` as `scopeRevision`. A stale revision fails activation. Changing the scope during execution disables YOLO. Exit by switching to a regular mode. A restart or session replacement clears this choice and its temporary grants.

## Errors

| Code | Meaning | `data` |
| --- | --- | --- |
| `-32700` | The line is not valid JSON | |
| `-32600` | Not a JSON-RPC 2.0 request | |
| `-32601` | Unknown method | |
| `-32602` | Invalid params, or a response that does not answer the request's kind | `issues` for schema failures |
| `-32603` | Internal error | |
| `-32000` | The session SDK rejected the call | `code`: `busy`, `closed`, `replaced`, `not_found`, `invalid_argument`, `already_open`, `session_restore`, `session_storage`, `permission_settings`, `provider`, `untrusted`, `plugin`, `trace` |
| `-32001` | Called before `initialize` | |
| `-32002` | Unsupported protocol version | `supported` |
| `-32003` | No open session with this id on this connection | `sessionId` |
| `-32004` | `initialize` called twice | |

## Example

```bash
cd /path/to/project
node /path/to/easy-agent/examples/rpc-client.mjs "Explain the build setup"
```

The example starts `eagent --rpc`, initializes, opens a session, sends the prompt, prints the streamed reply, asks on the terminal when a tool needs confirmation (or approves everything with `--yes`), and shuts the server down.
