# Depot connector

Run `node --test single.test.mjs` for the desktop integration and `node src/import.mjs < sample.json` for the overnight job. No installation is needed. Change only the three files in src.

The desktop calls the synchronous `submit(state, request)` in src/depot.mjs. It holds live references to the bins array, every bin and the journal array. Keep their identities, order and metadata intact. Never modify a request or retain a mutable reference to it. A rejected request leaves the state unchanged.

The job reads one JSON document on stdin with `state` and an array of `requests`. It applies the requests to that same state, in order. Write exactly one JSON object with `results` (one per request) and the final `state`. A rejected request is an ordinary result. Continue with later requests and exit successfully.

Existing single requests use the five fields in docs/sync.md. For a valid move the legacy result is `{"ok":true,"id":"m1"}`. Failures are `{"ok":false,"code":"..."}`. Check in order for INVALID, DUPLICATE (even an exact replay), UNKNOWN, then SHORT. A single request immediately adjusts the two quantities and appends a copy of the five canonical fields to the journal. Preserve behavior for existing callers when adding batch sync.
