# Model profiles

All entry points use `models.<id>` as the connection contract. `model`, `modelRoles`, Harness `model.main` / `model.roles`, `--model`, SDK and ACP selections reference the stable profile ID. The upstream `model` is sent only inside that profile's connection. No match is a configuration error. One valid profile can be selected automatically; several require a default. With none, help, configuration editors and other non-model operations remain available.

If a saved session's profile no longer exists, the desktop client asks you to select a configured model before reopening it. The conversation stays intact. With no models configured, the dialog opens model settings and lets you return to recovery afterward. Choosing a new conversation stops automatically reopening the unavailable one; it remains in the session list. An explicit `model` passed to SDK/RPC session resume is saved for later resumes, unless `persist: false`; it does not change the workspace's default model. Historical raw model names are never matched automatically.

```json
{
  "model": "main",
  "models": {
    "main": { "protocol": "openai-chat", "model": "gpt-4.1", "apiKey": "${EASY_AGENT_API_KEY}" },
    "claude": { "protocol": "anthropic", "model": "claude-sonnet-4-20250514", "apiKey": "${CLAUDE_KEY}" },
    "responses": { "protocol": "openai-responses", "model": "gpt-5.1", "apiKey": "${OPENAI_API_KEY}" },
    "gemini": { "protocol": "gemini", "model": "gemini-2.5-pro", "apiKey": "${GEMINI_API_KEY}" },
    "local": {
      "protocol": "openai-chat", "model": "qwen3-coder:30b", "baseURL": "http://localhost:11434/v1",
      "authentication": { "type": "none" }, "capabilities": { "contextWindow": 32768 }
    }
  },
  "reasoning": { "mode": "auto" }
}
```

Set each referenced variable before starting the runtime, or save the key once in the [credential store](#credential-store). Arbitrary variable names work because the profile explicitly declares them; Easy Agent does not automatically read provider variables.

| Field | Meaning |
|---|---|
| `protocol` | Required: `anthropic`, `openai-chat`, `openai-responses`, `gemini` |
| `model` | Required upstream model; custom gateway names work |
| `displayName` | Optional single-line name for the desktop. When omitted, the desktop shows the upstream model ID. |
| `baseURL` | Optional HTTP(S) address; the explicit protocol supplies its official default. No embedded credentials, query or fragment |
| `apiKey` | One credential source: a `${NAME}` reference (the environment, then the credential store), or `{ "helper": "command" }` |
| `authentication` | `{ "type": "default" }`, `{ "type": "header", "name": "X-Gateway-Key", "prefix": "Key " }`, or explicit `{ "type": "none" }` |
| `headers` | Extra non-authentication headers, including declared environment references |
| `maxTokens` | Output limit, separately validated from context and reasoning budgets |
| `capabilities` | Advanced overrides for inputModalities, outputModalities, tools, forcedTools, vision, cache, reasoning, adaptiveReasoning, interleavedReasoning, effort, contextWindow, maxInputTokens, maxOutputTokens and pricing |
| `discovery` | Provider facts in `declared`, confirmed tool capabilities in `verified`. Keep these separate from manual overrides. |
| `protocolOptions` | Options under the selected protocol only |

Anthropic uses `x-api-key`, OpenAI uses Bearer, Gemini uses `x-goog-api-key`. Custom authentication still uses the same `apiKey`. No-auth profiles must omit `apiKey`. Ordinary headers cannot add another authentication secret. Changing a saved profile's protocol or address requires its own explicit credential source or a no-auth policy, so lower-layer keys cannot leak to another destination.

```json
{
  "models": {
    "gateway": {
      "protocol": "anthropic",
      "model": "gateway-name",
      "baseURL": "https://gateway.example.com",
      "apiKey": { "helper": "vault read -field=key secret/agent" },
      "authentication": { "type": "header", "name": "Authorization", "prefix": "Bearer " },
      "headers": { "X-Team": "platform" },
      "capabilities": { "reasoning": true, "contextWindow": 64000 },
      "protocolOptions": { "anthropic": { "countTokens": false, "adaptiveThinking": false, "interleavedThinking": false } }
    }
  }
}
```

The helper belongs to this profile, has a 10-second timeout, and never writes a global provider credential. Failure of an explicitly selected source is reported; another profile's secret is never borrowed. Shared project files use credential references.

If a model stops at its output limit, the Agent retries the same request only when it can raise the effective budget. An explicit `maxTokens` value stays fixed. The Agent can ask for up to three continuations, keeping partial text and discarding unfinished tool calls. If the response is still truncated, the session returns `model_error` and Headless reports `error_during_execution`.

Title generation, classification, web extraction and context compaction each use their own output budget. The profile can lower that budget. These requests omit the conversation's reasoning settings.

## Continuing a conversation after a model change

For Chat Completions with tools, a server can return a dedicated `reasoning_content` field. Easy Agent keeps this field in memory for subsequent tool-enabled requests in the same live session, matching the profile, endpoint, upstream model and request headers. This can increase reported input and cache reads. Ordinary text, signatures and reasoning summaries are never converted into this field. The field is excluded from saved transcripts and request traces, including full traces. A resumed session cannot replay it. If a server explicitly rejects this field, the Agent disables replay for that connection in the session and can retry once within the existing retry budget.

Switching profiles keeps the visible conversation, tool calls and results. The Agent reuses Anthropic thinking and encrypted thinking blocks only when thinking is enabled and the original profile ID, protocol, endpoint and upstream model all match. A transcript stores a digest of these identifiers alongside the assistant response. Older responses without a recorded origin remain readable. The Agent omits their thinking blocks when sending the history.

If a proxy rejects replayed thinking as incompatible before any content arrives, the Agent can retry once without those blocks, within the configured retry limit. A partial reply is never replayed by this recovery step.

## Model setup

Open **Settings → Models**. Choose a provider or enter a protocol and endpoint. Supply the connection's authentication details, or explicitly select no authentication for a service that accepts it. You can list models without an existing profile. If the endpoint has no listing API, enter the upstream ID directly. Review the selected profiles, destination file and default before saving.

To give an opaque deployment ID a readable name, enter a **Display name** when adding or editing a model. Clearing the field restores the model ID as the label. The name is stored in `models.<id>.displayName`. It leaves the upstream request, profile ID, default selection and existing session references unchanged.

The desktop list and editor leave context size, output limits, vision, reasoning and tool support to the runtime. It combines catalog information, provider declarations and checks on the selected model. Unknown values use the runtime defaults. Editing the same model preserves explicit values already in the file. Replacing the upstream model ID clears model-specific overrides and discovery results. Click the connection result after a check to see its details.

A connection check sends up to three potentially billable requests for the selected model. The first needs a nonempty text reply. The next two request an ordinary and a forced call of a dummy tool. The client inspects the returned call without executing it. A plain text response to a tool request is inconclusive. The check does not measure context length or image understanding. Retry a timeout or network failure after checking the endpoint. An authentication failure calls for checking access. A protocol error calls for checking the API type and model ID.

The SDK and RPC accept a connection draft with a protocol, optional base URL, authentication and related profile options. Add `model` for a probe. Drafts accept string keys, and an existing `savedProfileId` can reuse credentials at the same endpoint with matching authentication. Drafts cannot run helper commands. Discovery, metadata lookup and probing do not write settings. Forward an abort signal or use an RPC operation ID to cancel.

A save merges `profiles` by ID into one `user`, `project` or `local` file. Only IDs in `remove` are deleted. Changing an existing entry requires `replace: true`. Omit `defaultModel` to preserve the layer's selection or send `null` to clear it. A single file lock covers validation and the atomic replacement. The endpoint must resolve to a valid HTTP(S) URL before a replacement can be written. A user default must resolve in user settings. A project default cannot depend on a local-only profile. A saved default can still be overridden by a higher layer. The current conversation retains its selected profile.

The default Agent can answer location questions directly. `ModelInfo` reports the active profile and workspace default without network access. `ConnectModel` previews the service, credential source, up to three billable checks, save scope and any default change. For an exact model, the preview covers saving when chat and the forced tool call succeed and the ordinary tool check succeeds or is inconclusive. An inconclusive result stays unverified. Selecting from a list, explicit lack of tool support, an unsuccessful forced call or preserving an implicit default can require a separate save decision. Repeating a completed setup reuses the existing entry. Use the settings page to replace existing profiles, change authentication or edit request headers. An Agent can omit either tool with `tools.exclude`.

## Credential store

A key saved once works in every entry point: the CLI, Headless, the SDK, RPC, ACP and the desktop client. It is stored under the name a `${NAME}` reference uses:

```sh
eagent credentials set OPENAI_API_KEY      # typed without echo
echo "$KEY" | eagent credentials set OPENAI_API_KEY
eagent credentials list                    # names and masked previews, never a key
eagent credentials delete OPENAI_API_KEY
```

A profile with `"apiKey": "${OPENAI_API_KEY}"` then connects without the variable being set. The environment always wins over the store, and a value set in a settings `env` block counts as the environment. The store holds keys for `apiKey` references only: `baseURL` and `headers` references come from the environment.

Keys go to the macOS Keychain, the Windows Credential Manager, or the Secret Service on Linux (`secret-tool`, in a desktop session). Where none of these is available, and with `EASY_AGENT_CREDENTIAL_STORE=file`, they go to `~/.easy-agent/credentials.json`, which only the user can read. `EASY_AGENT_CREDENTIAL_STORE` is read from the process environment only; settings files cannot move the store.

The runtime looks up a key when it starts, only for references in trusted profiles (user settings, the selected Harness, explicit flags, policy, and project files of a trusted workspace) that the environment leaves unset. A key from the store is used for model connections and is not added to the environment that commands, hooks and MCP servers inherit. When the store cannot be read, the reference stays unset and the configuration warnings say why. A key is never passed as a command argument and never printed.

`eagent --login` saves its key here as `PROFILE_<ID>_API_KEY` and writes only the reference to the user settings. The desktop client saves keys typed on the Models page here as `EASY_AGENT_KEY_<PROVIDER>`, and keys saved from a terminal show up on that page with their masked preview. Keys that an earlier desktop version kept in its own encrypted file move here when the app starts.

`protocolOptions.anthropic` contains `countTokens`, `adaptiveThinking` and `interleavedThinking`. OpenAI protocol options contain `promptCacheKey`. Unknown compatible endpoints require an explicit opt-in for exact counting or cache keys; unsupported counting is shown as an estimate. Generation, connection tests, counting, search and request diagnostics resolve the same profile and authentication.

General reasoning uses `reasoning.mode: auto|on|off`, optional positive `budgetTokens`, and `effort: low|medium|high|max`. Unknown models send no unconfirmed automatic reasoning parameters. Explicit unsupported intent reports its limitation. Anthropic manual reasoning needs at least 1024 tokens and a budget below the output limit; output must fit the context window. Protocol adapters validate effort mappings. Plain `ultrathink` text does not change configuration.

The SDK records the source of each field as `profile`, `verified`, `provider`, `catalog`, `estimate` or `unknown`. Manual settings can narrow capabilities. Observed tool support and declared service limits constrain wider overrides. The metadata includes conflicts for review. The catalog uses the upstream model and service, never the profile ID. Unknown context windows use a labelled 32,000-token estimate. Unknown prices stay unset. Explicit `tools:false`, `vision:false` and `cache:false` restrict the corresponding requests. A model's known name does not add cloud authentication support.

`modelRoles` supports background, think, longContext, compaction, webFetch and classifier; Harness specs use `model.roles.<role>`, and `EASY_AGENT_AUTO_MODE_MODEL` also selects the classifier. An unset role inherits the session's profile (the main profile without one); an invalid explicit role fails with the setting and the layer that set it. The classifier, compaction and webFetch requests resolve their role's profile with its own connection, credentials and capabilities, follow the turn's cancellation, and record the role and its source in their request records (see [Model roles](./configuration.md#model-roles)). Credentials are re-resolved on session restore and never saved in the transcript.

To select a saved profile use `EASY_AGENT_PROFILE=main`. For a temporary connection use `EASY_AGENT_PROTOCOL`, `EASY_AGENT_MODEL`, optional `EASY_AGENT_BASE_URL` and `EASY_AGENT_API_KEY`. Do not declare both connection targets in one layer. Higher-priority sources select a complete connection instead of mixing fields. Environment edits require a new runtime; supported settings updates apply to the next request.
