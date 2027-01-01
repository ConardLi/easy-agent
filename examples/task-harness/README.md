# Choosing an Agent for a new task

This opt-in host example uses the first user message to select a trusted JSON recipe before opening a runtime. The rules are deliberately small and support English and Chinese. Use a host's explicit task type or a caller override when available. Keywords can be ambiguous, especially in mixed tasks and quoted material.

| Profile | Use | Compared with the default |
| --- | --- | --- |
| default | Unclassified requests | Run the named default Agent |
| [direct](direct.json) | Bounded actions such as moving or converting files | Compact tool descriptions and omit long command echoes from model-facing shell results |
| [evidence](evidence.json) | Decisions and reports based on records | Same compact settings, plus guidance for source restrictions, dependencies and identifiers |
| [maintenance](maintenance.json) | Changes to existing software | Same compact settings, plus caller-level checks and an earlier verification reminder after two inspection rounds |

Run from the repository root with Node.js 22 or later. A preview reads only the selected recipe and prints its name. Use `--` before prompts that start with a dash.

```sh
node examples/task-harness/run.mjs "Compare the reports."
node examples/task-harness/run.mjs --profile direct "List the available files."
npm run build
node examples/task-harness/run.mjs --run "Explain the implementation in src/index.ts"
node dist/eagent.js --harness examples/task-harness/evidence.json
```

Use `--run` only with a configured model and a workspace where the task is authorized. It sends the request and may run tools. This non-interactive example denies permission requests, rejects plan approvals and cancels questions. Tools already allowed by your settings may still run. The CLI supports interactive approval. Use only recipes you trust. The selector accepts a fixed list of names and reads the JSON relative to the module. Each spec extends `default`. It leaves model selection, trust, read-before-edit, approval and sandbox settings alone. Explicit selection replaces a workspace's preferred Agent, so hosts with a required profile should keep that profile and skip automatic selection.

For a multi-turn task, call the exported `chooseRecipe` once, then keep the same runtime and session across turns. Preserve explicit choices and restored sessions. The example uses a single non-persistent session and logs the selected name and resolved hash on stderr. No settings file is changed.

Compare strategies on the same initial workspace and task, including checks and failed attempts. A retrospective best result requires all those runs and an independent check. To evaluate the selector, record its choice before running anything and score exactly that choice. Never dispatch a real write or external action to multiple Agents just to choose a winner.
