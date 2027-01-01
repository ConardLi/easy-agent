# Headless output schema

`eagent --print --output-format json` emits one JSON object. `stream-json` emits newline-delimited JSON (NDJSON) messages.

## Versioning

Every JSON or NDJSON message includes:

```json
{"schema_version":1}
```

Schema version 1 is additive: existing fields are retained when optional fields are introduced. A future breaking rename, removal, type change, or semantic change requires a new `schema_version`. The machine-readable definition is [headless-output.schema.json](./headless-output.schema.json); CI validates actual CLI output against it.

### Migration from unversioned output

Earlier releases omitted `schema_version` and reported `total_cost_usd: 0` even though cost was not calculated. Treat those old zeros as unknown, not free usage. Version 1 retains all established fields and corrects cost to `number | null`. Consumers must accept added fields, check the schema version, and guard cost arithmetic with `typeof result.total_cost_usd === "number"`; do not coerce `null` to zero. JSON key ordering is not part of the contract.

## Result message

Both structured formats end with a `type: "result"` object. Its stable fields are:

- `schema_version`
- `type`, `subtype`, `is_error`, `result`
- `session_id`, `num_turns`, `duration_ms`
- `total_cost_usd`
- `usage`

When the submission reaches its time limit, the result includes `timed_out: true` with `subtype: "error_during_execution"` and `is_error: true`. User cancellation and individual command timeouts omit this flag. A host that kills the process may receive no final object. Verify any partial changes before retrying.

`usage` adds up the tokens the session's own model requests reported. `total_cost_usd` prices that usage in US dollars with the selected profile's `capabilities.pricing`, or the catalog price of a known model; cache reads and writes use their own price where one is declared and the input price otherwise. It is `null` when the model has no price. Consumers must distinguish `null` (unknown) from `0` (measured zero cost). Requests made by sub-agents and by model roles (the Auto Mode classifier, compaction, web fetch) are not part of `usage` or the cost.

A configuration error that stops the run before any request (no model configured, several models and none selected, an unknown profile ID) ends with a result whose `error` object says why:

```json
{"type":"result","subtype":"error_during_execution","is_error":true,"result":"multiple profiles are available (a, b); choose one with --model <id> or set \"model\" in settings.","total_cost_usd":null,"error":{"code":"configuration","field":"model","reason":"model_selection_required","profiles":["a","b"]},"...":"..."}
```

`error.code` is `configuration`; `field` names the setting; `source` the settings layer, when one is known; `reason` is `model_not_configured`, `model_selection_required` or `profile_not_found` when the problem is the model choice; `profiles` lists the profile IDs that can be chosen.

Optional fields, which older releases omit:

- `harness`: the Agent the run used, `{ "name": ..., "hash": ... }`. `name` is the Agent selected with `--harness <name>`, the workspace's default Agent, or `default`; a spec file passed with `--harness <file>` is named `(inline)`. `hash` is the hash of the Agent's resolved settings when the session started, the same value `eagent harness show [name|file] --json` prints for the same settings, flags, and environment. Two runs with the same hash ran with the same Agent settings. Settings files edited while the run is in progress apply to its later model requests but do not change this field.

Select the Agent for a CI run with a spec file, which needs no user settings on the machine:

```sh
eagent -p "Review the change" --harness ./ci/reviewer.json --output-format json
```

A `--harness` name that no Agent has, a file that cannot be read or is not JSON, or a spec that does not resolve is a startup failure: exit code 1, the reason on stderr, and no result message.

## Keeping a run's records

A headless run does not save a session by default. With `--save-session` it is saved like an interactive session: the transcript and the request records (per `trace.level`) go to the workspace's session directory under `~/.easy-agent/projects/`, named by the `session_id` of the result. `eagent trace <session_id>` then shows the run's requests and decisions, and `--resume <session_id>` continues it. Saved sessions follow `cleanupPeriodDays`. The flag does not change what project files tools can write.

## Stream messages

After input and configuration initialization succeeds, `stream-json` starts with `type: "system", subtype: "init"`, may contain `assistant` and `user` messages, and ends with a `result` message on normal completion or a handled execution failure. Each line is independently parseable JSON and carries the same schema version.

Startup failures (for example unsupported Node, invalid CLI arguments or missing input) retain the established nonzero exit code and stderr-only diagnostic; a result message is not guaranteed before initialization or after a forced process termination. Exit code 0 indicates successful completion; execution failures return 1. `subtype` is `success`, `error_max_turns` or `error_during_execution`. Token counts in `usage` are accumulated runtime-reported usage, not a monetary estimate. A zero accumulated count on failure does not prove that an upstream service incurred no usage.
