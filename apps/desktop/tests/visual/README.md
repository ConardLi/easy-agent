# Client UI checks

The Electron client is the maintained interface. UI work and validation happen
in this application; there is no separate prototype server or reference-image
generator.

`npm test` runs unit and e2e tests. `npm run test:visual` runs the thirty-five UI
scenarios in `scenarios.ts` against the built client. It checks visible content,
control states, themes, sidebar visibility and whether the primary view fits
the window without horizontal page overflow. It does not compare pixels or
require baseline images.

## Running

Build the Agent in the repository root with `npm run build`, then in
`apps/desktop/`:

```sh
npm run build
npm run test:visual
```

For local screenshot inspection:

```sh
CAPTURE_UI=1 npm run test:visual
```

Images go to Playwright's ignored test output directory, or the directory passed
with `--output`. Screenshots, reports and any privately maintained comparison
images must not be committed. This suite never turns current client screenshots
into expected results.

## Coverage

- Four first-run states: dark, light, ember accent and hidden sidebar.
- The English interface: the first-run screen in the light theme, and a
  permission request in a conversation and the General settings in the dark
  theme, with no Chinese on either.
- Context details and request comparison in both themes.
- Session model recovery with available and empty model lists in both themes.
- The request and decision timeline of a real session, grouped under the turn's
  prompt, as a list and with a request and its body opened, in both themes.
- Messages queued behind a running turn, and the command palette after they went
  out, in both themes and in English.
- A new session's composer, then an edit waiting for approval with its diff shown
  once, in both themes. The English conversation covers the same request in
  English.
- Error and edge states in both themes, set up in `stateSteps.ts` through real
  configuration: an Agent process that cannot start, a profile without an API
  Key, an MCP server that fails to connect, a throttled request being retried, a
  turn stopped at the context limit, an untrusted workspace, and a reopened
  1,000-message session.

Tests start real Electron windows. Workspaces, configuration and transcripts are
isolated in temporary directories, and Agent requests use the local fixture
provider. `requestFixtures.ts` supplies deterministic responses at the test IPC
boundary for context and comparison presentation; no preview mode or fake data
is added to production code.

`tests/e2e/states.spec.ts` covers what those states lead to (restarting, settings,
retries running out, compaction, trust). `tests/e2e/longSession.spec.ts` measures
scrolling and checks following, jumping and card state in a long session.
`tests/e2e/accessibility.spec.ts` scans the main screens with axe in both themes
and drives them from the keyboard. `tests/e2e/timeline.spec.ts` covers the timeline against what the fixture provider
received, streaming, restarts, session switching, paging, failures and cancellation.
`tests/e2e/english.spec.ts` walks every main screen in English and switches the
language. `tests/e2e/requestContext.spec.ts` covers actual request provenance, configuration
changes and comparison errors. `tests/e2e/sessionRecovery.spec.ts` covers resume,
restart, cancellation, settings round trips and stale profile selections.
These behavioral checks complement the UI scenarios. They do not replace live
provider validation when connection behavior changes.
