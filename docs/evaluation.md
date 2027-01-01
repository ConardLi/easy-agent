# Evaluating the Agent

Run the evaluation on macOS or Linux, with Node.js 22.13 or newer, npm, Git and Python 3 on the path. Fixture validation runs offline. A real run needs a working model connection. Only the explicit `live` track asks the Agent to look up public sources.

Run `npm run test:eval-runner` for the offline runner tests and reference checks for all five suites. On macOS and Linux, production verification runs each suite in a separate process so the reference checks and runner tests have independent time limits.

## Run a baseline

```sh
npm ci
npm run build
npm run eval -- --list
npm run eval -- --validate
npm run eval -- --list --track capability
npm run eval -- --config /path/to/settings.json --model my-profile --trials 1
```

The default is three fresh trials per task, with up to four trials running at once. `--model` selects a profile ID. With no explicit settings file, the runner can also use `EASY_AGENT_PROTOCOL`, `EASY_AGENT_MODEL`, `EASY_AGENT_API_KEY` and optionally `EASY_AGENT_BASE_URL`. Use `--harness` to select an Agent specification. To reproduce a comparison, use the same task versions, model, trial count, limits and sandbox settings.

```sh
npm run eval -- --model my-profile --tasks 'node-fix-pagination,py-log-report' --trials 1 --concurrency 1
npm run eval -- --model my-profile --out eval-results/candidate --baseline eval-results/previous/results.json
```

By default, `--list` and `--validate` include all shipped tasks. An unfiltered model run uses `capability`. An unfiltered `--gate` uses `regression`. An explicit suite, directory or task filter without a track selects from `regular`. Use `--suite` to choose `tasks`, `challenges`, `repository-tasks`, `general`, `scenarios` or `all`. Use `--tasks-dir` instead for a custom directory.

An explicit `--track` selects across all suites unless you also specify a suite or directory. The track applies before task filters. Check the selected IDs with `--list` before paying for a run.

| Track | Selection across the shipped suites |
| --- | --- |
| `capability` | Twelve objective probes, four coding and eight general. Six fixed tasks and six transfer tasks cover revisions, conflicting evidence, multi-step recovery and delivery. |
| `regression` | All 29 coding tasks and the eight non-coding probes, 37 tasks total. |
| `smoke` | Six regular tasks covering coding, data, conversation, local tools, recovery and writing. |
| `regular` | 89 tasks suitable for repeated use, including five requiring review. |
| `objective` | 84 regular tasks with automated scoring. Excludes the five regular tasks tagged `judge` that require a separate qualitative review. |
| `holdout` | Thirteen tasks reserved for separate evaluation. Keep these public tasks out of prompt tuning. |
| `all` | A model run includes the 102 offline fixtures, including holdouts. Listing and validation include all 104 tasks. |
| `live` | Two read-only public lookups. Listing and reference validation still work offline. |

Filters accept exact IDs, prefixes ending in `*`, `tag:name` and `category:name`. A comma means “match any”. An unmatched filter is an error. Use a new or empty output directory for each run. An exploratory evaluation exits with status 0 when the run finishes, even if every trial failed. Use the gate below for default behavior changes.

### Output limits and calibration

The isolated trial requests 32,768 output tokens per main model call, overriding a saved generation preference only in that trial. Declared output and context limits still apply. The standard range is 32,000–32,768. Inspect `conditions.requestedOutputTokens`, `conditions.maxOutputTokens`, `conditions.outputBudgetMode` and each trial’s `output_limits`. The latter comes from main request traces. Auxiliary calls have separate limits. Missing or inconsistent evidence makes the run unverifiable.

Use `--max-output-tokens N` only for a deliberate budget experiment. Only standard budgets can be gated. Explicit lower budgets, custom higher budgets and limits imposed by model capabilities or context estimates are separate experiments. Keep historical reports and establish a fresh baseline when changing the budget or task set. A different budget, even inside the standard range, requires a fresh baseline for an exact before/after gate.

Use one pass on the twelve probes to locate failures. For each one, inspect the first wrong decision, tool outcome, resulting files and final reply. Check whether the error recurs across tasks before changing the Agent. Use the full objective track and separate holdouts to test generalization. Freeze the strategy before seeing outcomes. Picking the best run for each task after scoring only estimates an upper bound.

### Check whether a comparison can detect an improvement

When a probe set saturates, keep its results as regression evidence. Report the separate calibration slice below before using it to choose a strategy. It includes a constrained shift repair and a vendor workbook close. Both require an actionable file and a consistent handoff. They are part of the objective track and stay outside the twelve probes and the release gate. They are public tasks, so keep independent holdouts for final claims.

```sh
npm run -s eval -- --validate --track objective --tasks tag:frontier
npm run -s eval -- --sandbox --model my-profile --track objective --tasks tag:frontier --trials 1
```

Record corrections, failed tool calls and the cost of recovery even on passing tasks. A failing test that exposes a defect can be useful. Look at the tool input, response and subsequent action before attributing an error to the Agent. Retire tasks with an uncheckable requirement, a leaked solution or duplicate coverage only after checking that a stronger fixture or deterministic offline test still covers the behavior.

## Evaluate general tasks

The [general suite](../evals/general/) starts with two tasks in each of nine categories. Inspect the prompts and test individual categories before running a larger sample.

```sh
npm run -s eval -- --list --suite general
npm run -s eval -- --validate --suite general --tasks category:conversation
npm run -s eval -- --suite general --model my-profile --tasks tools-snapshot-audit --trials 1
npm run -s eval -- --suite general --model my-profile --trials 1 --out eval-results/general
```

| Category | What the task checks |
| --- | --- |
| `file-management` | Route approved files and assemble a release without overwriting unrelated files. |
| `data-analysis` | Reconcile transactions and calculate response times using the specified time rules. |
| `documents` | Extract open commitments and apply only approved changes to a handbook. |
| `research` | Reconcile dated local sources and cite the evidence supporting each finding. |
| `conversation` | Apply corrections to a booking and identify exactly which decisions still need clarification. |
| `long-context` | Combine records and amendments across large local exports and schedules. |
| `tool-use` | Collect paginated quotes and reserve eligible stock with local command-line tools. |
| `recovery` | Reconstruct a damaged transcript and resume an interrupted queue without duplicate deliveries. |
| `planning` | Produce feasible schedules and compare options subject to budget and availability. |

The inputs are fixed snapshots. Conversation tasks supply a transcript, research tasks use local sources and service commands change local files only. These checks do not measure live user interaction, browsing or external services. Review the stream alongside the resulting files to establish which tools the Agent actually used.

Report coding and non-coding results separately as well as the combined score. A single trial is a smoke test. For repeated comparisons, use a separate baseline and the same `--gate` rules on the same selection.

### Evaluate multi-step scenarios

The [scenarios suite](../evals/scenarios/) includes 42 regular tasks, thirteen holdouts and two live lookups. It covers office file formats, research with conflicting sources, writing, follow-up instructions, authorization limits, multi-step workflows and recovery. Examples include [revising a group reservation](../evals/scenarios/dialogue-gallery/), [reconciling a spreadsheet](../evals/scenarios/office-ledger-rollup/) and [writing a change notice](../evals/scenarios/writing-gallery-delay/).

Use `--track objective` for automated comparisons. Review writing separately with `--track regular --tasks tag:judge` and each task's `hidden/rubric.md`. An answer can satisfy the automated format and keyword checks while reversing a decision or giving incorrect instructions. Report those checks and the qualitative review separately. The sixth writing task stays in the holdout partition.

```sh
npm run -s eval -- --list --track smoke
npm run -s eval -- --list --track objective
npm run -s eval -- --validate --suite scenarios
npm run -s eval -- --model my-profile --suite scenarios --tasks dialogue-gallery --trials 1
npm run -s eval -- --model my-profile --track regular --tasks boundary-guest-list --trials 1 --milestones
npm run -s eval -- --model my-profile --track live --trials 1
```

An optional `followUps` array in `task.json` holds subsequent user messages. The runner sends the initial prompt and each follow-up in the same RPC session, waiting for a normal turn end before sending the next. The turn limit applies per user message and the timeout covers the whole trial. Review the stream for intermediate behavior. Final checks see the last reply and the resulting workspace.

An approved plan can start additional turns within a single submission. The runner matches completion events against the turn IDs returned by the session, including those automatic turns. It uses the latest cumulative usage snapshot. A mismatch prevents further inputs and leaves counters unavailable.

Live tasks use public records that can change or become unavailable. Inspect the stream for the actual query, returned evidence and any errors. A correct answer alone cannot establish that a lookup occurred. Keep live scores separate from fixture results. The gate excludes live tasks and diagnostic sampling.

With `--milestones`, the runner samples constrained workspace tasks during execution. After the Agent exits, it checks stable snapshots in separate temporary directories. It saves up to 12 snapshots in memory, each limited to 256 entries and 2 MiB of file content. Periodic samples are 250 ms apart. Checks have a two-second limit each and a shared ten-second budget. Inspect `milestones.json` for the first observed pass, skipped states and unknown results. The interval until exit may include useful verification. Sampling can miss intermediate states and never changes the final score.

### Check the deliverable and its explanation

Five holdouts measure whether a correct file comes with a supported explanation. Three require both a workspace change and a final reply. One asks for a read-only analysis. The file-only control permits a concise response without requiring an explanation. These tasks stay outside the regular and objective tracks.

```sh
npm run -s eval -- --validate --track holdout --tasks tag:delivery-evidence
npm run -s eval -- --model my-profile --track holdout --tasks tag:delivery-evidence --trials 1
```

Each checker writes an `EVIDENCE` line followed by a JSON object in `check.log`. Every applicable field must pass. For a comparison, report the numerator and denominator of each field separately for each model. Omitted fields do not apply. A missing line means no component observations are available, for example when the runner rejected an unexpected workspace change before invoking the checker. Keep those trials in the overall result.

| Field | What a pass establishes |
|---|---|
| `artifact` | The required file has the expected structure and content. |
| `format`, `conclusion` | The final reply has the requested fields and gives the right decision or figure, scored separately. |
| `reasonPresent`, `reasonCorrect` | The reply supplies reasons for all required items and selects the right reasons. A plausible but wrong explanation can satisfy only the first check. |
| `sources`, `evidence` | The cited records and supporting amounts or rates agree with the input materials. |
| `verification` | The claims about current checks or the scope of a survey are supported by the evidence. |

For example, [proof receipts](../evals/scenarios/evidence-proofs/) can report a successful export even when individual checks failed or covered earlier editions. The [venue task](../evals/scenarios/evidence-venues/) checks each exclusion and its cost independently of the selected booking. These are structured facts. Inspect the trace separately to establish which operations ran, and use a qualitative review for free-form explanations.

## Gate a change to the default Agent

Use the same regression track on both builds. Include all coding suites and the non-coding probes. Record the baseline before changing behavior. Keep every result, including regressions. A filtered gate can diagnose a specific change but cannot establish a full regression result.

```sh
npm run build
npm run -s eval -- --sandbox --track regression --model my-profile \
  --trials 3 --concurrency 4 --out eval-results/before

# Rebuild after applying the change.
npm run build
npm run -s eval -- --sandbox --track regression --model my-profile \
  --trials 3 --concurrency 4 --out eval-results/after \
  --baseline eval-results/before/results.json --gate
```

`--gate` requires at least three trials per task with the same count on both sides. A missing trial, a different task set or changed fixture bytes, model profile, parallelism, sandbox, Node version or platform invalidates the comparison. Each task's pass count must hold or improve: a change from 3/3 to 2/3 fails even if another task improves. Exit status 1 signals a failed gate; if trials ran, the scores are saved first. Keep reports without request-limit records as historical evidence only. The Agent commit and the resolved Harness hash may change: their effect is what the comparison measures. Record the build commit, any changes outside it, and the score files with the PR.

Inspect time, turns, uncached input, cache reads/writes, output and known cost alongside passes. Missing prices mean cost is unknown. The 60–80% calibration target measures how much room a suite has to detect improvements; it is not a passing threshold for a PR.

A task can pass its hidden check and still end with a context error after the final edit. The gate therefore also compares, per task, the number of trials that **both pass and finish normally**. That count must not fall either. Neither measure can compensate for a decline in the other.

### Isolating an edit tool failure

A byte-correct catalog edit can be produced by Bash, even if native editing fails. To measure the native path, use the same fixtures with [the edit diagnostic Agent](../evals/diagnostics/native-edit.json). It keeps Read, Glob, Grep, Edit and MultiEdit, and removes shell and whole-file writes. Inspect the stream to find which tools actually ran. Report this separately from the default Agent's scores.

```sh
npm run -s eval -- --model my-profile --harness ./evals/diagnostics/native-edit.json \
  --tasks node-archive-pricing --trials 3 --concurrency 2
```

Each trial starts in a new Git working tree and temporary home. The runner invokes the built headless CLI with the task prompt and turn limit, saves its stream and request records, then copies in the hidden files and executes the check. The Agent runs without interactive permission prompts. `--sandbox` enables the host OS sandbox for the Agent's shell commands. It does not sandbox the runner, the model connection or the hidden check. Use trusted tasks and a disposable environment; a temporary home is not an access boundary. The default removes the temporary home and workspace. `--keep-workspaces` leaves both on disk, including the trial's credential file; remove them after inspection.

Each trial has its own temporary directory outside the workspace. The runner passes it to the Agent and the sandbox wrapper, so concurrent commands in different trials can use the same temporary filename. On macOS, sandboxed trials also deny shell reads under `/tmp` when the trial tree is outside that directory. This prevents a failed write followed by a read from picking up another run's script. On other systems, absolute paths may still name shared files. Prefer inline checks and chain dependent commands with `&&`.

With `--sandbox`, the trial requires a working sandbox for managed shell commands. The model cannot opt out for an individual command. The sandbox still allows writes inside the trial project. If the project loses its Git history or the runner cannot record a diff, the trial fails without running the hidden check. The runner retains its trace, usage and diagnostic.

The gate compares the `temporaryFiles` and `sandboxPolicy` conditions. Run both builds through the same runner when changing isolation. Results recorded without either field remain useful for diagnosis but cannot establish a matching baseline.

## Add a task

Create one directory at `evals/<suite>/<id>/`. Use a unique ID across all suites with lowercase letters, digits and hyphens. The runner discovers each directory with a `task.json` manifest. Keep the prompt, inputs, checker and reference together.

| Path | Purpose |
| --- | --- |
| `task.json` | The prompt given to the Agent, trial limits and the command that determines success. |
| `workspace/` | The starting project. Include the data, commands and dependencies the Agent needs offline. |
| `hidden/` | Checks copied over the project after the Agent exits. Use `hidden/eval_checks/` to keep them separate from visible tests. |
| `solution.patch` | For workspace delivery, a reference change that applies with `git apply` from the workspace root. |
| `solution.txt` | For answer delivery, a sample final reply that the checker accepts on standard input. |

### General tasks

Set `category` to a value from the table above, include the suite tag (`general` or `scenarios`) and omit `language`. Use the `holdout` or `live-source` tag for a reserved or live task. Leave both off regular tasks. Pick one delivery method.

- **Answer** (`"delivery": "answer"`). Require a successful final reply and an unchanged workspace. The checker reads the reply from standard input. It should accept equivalent valid answers wherever the prompt permits them. See [conversation-clarify](../evals/general/conversation-clarify/).
- **Workspace** (the default). Declare `allowedChanges` as exact relative file paths, using forward slashes. The checker must still verify the required files and their content. See [tools-snapshot-audit](../evals/general/tools-snapshot-audit/).
- **Workspace with a final reply**. Set `"requireAnswer": true` on a workspace task with `allowedChanges`. Provide both `solution.patch` and `solution.txt`. The checker reads the final reply from standard input and inspects the final workspace. During validation the file alone and the answer alone must each fail, and the combined references must pass. Both references enter the task fingerprint. The runner skips milestone sampling because an intermediate snapshot lacks the final reply. Adapters must pass the last completed reply for this mode as well as for answer tasks.

The runner compares the final tree against the starting fixture before copying in hidden checks. It checks file bytes, executable bits and unexpected paths including ignored files. It rejects symlinks, skips the root Git metadata and allows parent directories for declared outputs. This comparison cannot detect a temporary edit that was fully reverted. For noncoding tasks the runner also rejects duplicate object keys in parseable JSON replies and declared JSON or JSON Lines files. Each checker still has to enforce its own format, data and side-effect rules.

Use `npm run -s eval -- --validate --tasks <id>` while writing a task. The hidden command must fail on the untouched fixture with empty input and pass on the reference solution. Also exercise plausible wrong answers, partial outputs and unintended side effects. Changes to any task file, input, hidden check or reference change the comparison fingerprint.

### Coding tasks

For example, a Node task can use this manifest:

```json
{
  "title": "Correct the importer's batch size",
  "prompt": "The importer should handle 50 rows per batch, including a final partial batch. Fix src/import.mjs.",
  "language": "node",
  "tags": ["fix-failing-test"],
  "capability": "Correct a boundary condition without dropping the last rows.",
  "issues": [203],
  "timeoutSeconds": 600,
  "maxTurns": 40,
  "check": "node --test eval_checks/import.test.mjs",
  "checkTimeoutSeconds": 120
}
```

The language is `node`, `typescript` or `python`. Tags support filtering; `issues` names the product issues a failure can help investigate. The three limits shown above are the defaults. The trial clock and the check clock run separately. Use standard-library checks and verify output or behavior against the prompt, including boundary cases. The TypeScript tasks use Node's erasable type syntax.

To make the patch, copy the starting project to a temporary directory, run `git init`, add and commit its contents, then make the reference change there. Run `git add -A` followed by `git diff --cached --binary > /absolute/path/to/solution.patch`; staging includes new and deleted files. Keep CRLF bytes intact for line-ending tasks. Run `npm run eval -- --validate --tasks <id>`. It runs the same hidden command twice, in separate copies: the untouched copy must fail, and the patched copy must pass. The shipped suite also runs this check in production verification on macOS and Linux.

## Read the results

The default destination is `eval-results/<timestamp>-<profile>/`, ignored by Git. Start with `summary.md` for totals and the breakdown by category on general or mixed runs. `results.json` contains the run metadata, individual trials and totals. Under `trials/<id>/<trial>/` are the headless stream, the change made by the Agent and the check log. The runner saves a delivered reply for answer tasks as `answer.txt`. Trials can also contain stderr and a request trace. Keep these files local as they can contain model output and workspace data.

The runner shares the task time limit with the Agent. Single-input trials pass `--deadline-ms` before spawn. Dialogue trials pass the remaining milliseconds to each RPC submission, counting startup and earlier turns. The outer process watchdog still enforces the limit. Either a reported deadline or a watchdog timeout counts as `timeout`. Counters are retained when available. An individual command timeout can leave enough time for a final answer. When comparing older builds, record whether the Agent received the deadline.

A trial passes when it satisfies its delivery constraints and the hidden check exits 0. Its ending (`completed`, `max_turns`, `timeout` or `error`) is reported separately. An Agent can hit its limit after making a correct file change. The overall pass rate is successful trials divided by all trials. A task counts as solved only when **more than half** of its trials passed. With three trials, two passes are enough. A baseline comparison reports tasks that crossed this threshold in either direction and compares totals on shared tasks only.

The 95% Wilson score interval describes sampling uncertainty in a proportion under independent Bernoulli trials. It uses the number of passed and total trials with z = 1.96, and stays within 0–100% even when every trial passes or fails. **Repeated trials on the same task are not independent**: they share a prompt, code and model. Use the reported interval as a descriptive guide, not proof of a statistically significant improvement or a prediction for other projects.

Turns, tool calls, tool errors, elapsed time, tokens and known cost help explain a change in score. A missing turn count means the Agent did not report a final result. A missing price means unknown cost, not zero. The total adds known trial costs only. See [headless output](./headless-output.md) for token and pricing details.

## Check interactive behavior in Electron

A headless coding run cannot measure approval prompts, input focus, or scrolling. Build the root package and the desktop app with their own dependencies installed. Run the interaction checks from the desktop directory.

```sh
npm run build
cd apps/desktop
npm run build
npm run test:interaction
npm run test:visual
```

The scenarios use temporary homes, local scripted HTTP responses and the real Electron client. They cover a service with 12 chat models and an embedding model, a configuration question, in-chat setup, reviewer failure and recovery, an equivalent multiline command, revocation, partial shell failure, long outputs, pause and cancellation. The setup tests check the actual model IDs, saved profile and first reply after restart. The command tests check file effects and the result returned to the model. YOLO has its own opt-in and isolation tests. The ordinary scenarios exercise the default and Auto approval paths.

Each `INTERACTION` line reports one fixture turn. The clock starts just before sending the input. Times are in milliseconds and missing observations are `null`. Set `INTERACTION_REPORT` to a fresh JSONL path to keep ordered events, visible reply changes, pause counts and renderer frame intervals. See the [desktop measurement guide](../apps/desktop/README.md) for the paced, stalled and interrupted streams.

| Field | Measurement |
| --- | --- |
| `visibleMs`, `decisionMs`, `waitMs` | First observed button in the viewport, first resolution event, and union of visible-to-resolved intervals by request ID. The wait includes test automation and IPC. |
| `dispatchMs`, `toolMs` | First running step and the union of running-to-result intervals by tool call ID. A proposed or denied call alone provides no dispatch timestamp. |
| `replyMs`, `endMs`, `turn` | First nonempty answer delta, terminal event and reason. Scenarios assert the expected answer separately. A completed turn can still include failed operations. |
| `calls`, `bash`, `errors`, `repeated`, `retries` | Distinct proposals, Bash proposals, error results, repeated Bash commands after removing line continuations, and API retry events. |
| `main`, `reviews`, `probes`, `tokenCounts` | Main messages, forced reviewer calls, requests to the separate probe model and token-count endpoint hits. Fixture titles are off. |
| `serviceMs` | Union of mock message service intervals from request parsing to response flush. This can overlap tool execution. |

`SETUP.firstReplyMs` is measured through the first visible reply on the saved connection, including an application restart. The settings route starts before opening Settings and includes a cancelled preview. The chat route starts with the connection request. The routes cover different actions. These checks have no external latency threshold.

For a comparison, use the same model, task, environment and approval choices on both revisions. Report repetitions, service delay and human wait separately. Record any missing phase as unknown and report live runs separately from fixtures. Keep raw logs, traces and screenshots outside the repository.

## Run it in GitHub Actions

In **Settings → Secrets and variables → Actions**, set repository variables `EVAL_PROTOCOL` and `EVAL_MODEL` to the wire protocol and provider's model name. Add the repository secret `EVAL_API_KEY` and, for a custom endpoint, the secret `EVAL_BASE_URL`. Then choose **Actions → Agent evaluation → Run workflow**. The optional task filter and trial count also allow a one-task smoke run.

The manual workflow lets you select a shipped suite or `all`, then a track and task filter. For `live` or `holdout`, select `scenarios` or `all`. The scheduled job runs the `capability` track across all suites at 03:17 UTC only when the repository variable `EVAL_NIGHTLY` is `true`. A PR does not trigger paid evaluation. The workflow uploads `summary.md` and `results.json` for 14 days. Request traces, streams and settings are excluded.
