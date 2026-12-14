# Client UI checks

The Electron client is the maintained interface. UI work and validation happen
in this application; there is no separate prototype server or reference-image
generator.

`npm test` runs unit and e2e tests. `npm run test:visual` runs the fourteen UI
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
- Context details and request comparison in both themes.
- Session model recovery with available and empty model lists in both themes.
- The request and decision timeline of a real session, as a list and with a request
  and its body opened, in both themes.

Tests start real Electron windows. Workspaces, configuration and transcripts are
isolated in temporary directories, and Agent requests use the local fixture
provider. `requestFixtures.ts` supplies deterministic responses at the test IPC
boundary for context and comparison presentation; no preview mode or fake data
is added to production code.

`tests/e2e/timeline.spec.ts` covers the timeline against what the fixture provider
received, streaming, restarts, session switching, paging, failures and cancellation.
`tests/e2e/requestContext.spec.ts` covers actual request provenance, configuration
changes and comparison errors. `tests/e2e/sessionRecovery.spec.ts` covers resume,
restart, cancellation, settings round trips and stale profile selections.
These behavioral checks complement the UI scenarios. They do not replace live
provider validation when connection behavior changes.
