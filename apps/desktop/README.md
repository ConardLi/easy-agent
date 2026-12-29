# Easy Agent desktop client

The Electron client for Easy Agent. It is a separate npm project with its own lockfile; it starts one `eagent --rpc` process per workspace and talks to it over JSON-RPC (see `docs/rpc.md` at the repository root). Development commands are listed in the repository's `AGENT.md`.

## Building installers

The app carries the repository's own Agent build, so build the root package first:

```sh
npm ci && npm run build             # repository root
cd apps/desktop
npm ci && npm run build             # main, preload, and renderer bundles into out/
npm run package:dir                 # unpacked app for this machine, in release/
npm run package -- --mac            # dmg and zip, arm64 and x64
npm run package -- --win            # NSIS installer, x64
npm run package -- --linux          # AppImage and deb, x64
```

Add `--x64` or `--arm64` to build one architecture. Build each platform on that platform; the release workflow does this on macOS, Windows, and Ubuntu runners. `scripts/package.mjs` prepares two folders under `.stage/<platform>-<arch>/`, then runs electron-builder (`electron-builder.yml`) without publishing anything:

| In the app's resources folder | What it is |
|---|---|
| `app.asar` | `out/` and the app's production dependencies (electron-updater) |
| `eagent/` | The repository's `eagent` package as `npm pack` publishes it, with the runtime dependencies pinned by the root `package-lock.json`. Only the target platform's sandbox helpers are kept. It stays outside asar because the Agent runs as a separate process and the sandbox runtime finds its helpers next to its own package files |
| `ripgrep/` | `rg` for the Grep and Glob tools, pinned in `scripts/ripgrep.json` |
| `THIRD_PARTY_LICENSES.txt` | Licenses of everything above (see below) |
| `app-update.yml` | The update feed: this repository's GitHub releases |

The resources folder is `Easy Agent.app/Contents/Resources` on macOS and `resources/` next to the executable on Windows and Linux.

The packaged app always runs its own `eagent`, the version it was built with. With **设置 → Agent 进程 → 系统安装** (Settings → Agent process → System installed), it runs the `eagent` the user installed instead. In both cases the bundled `ripgrep` folder is first on `PATH` for the Agent processes it starts. Development runs use the linked repository build and the system's `rg`.

There is no app icon yet, so the builds use Electron's default icon. When artwork exists, put `icon.icns`, `icon.ico`, and `icon.png` (512×512 or larger) in `build/`.

### Updating ripgrep

`scripts/ripgrep.json` names the release archive and its SHA-256 for each platform and architecture. To change the version, update `version` and every `file` and `sha256` with the values published next to the archives (`<archive>.sha256`), then run `npm run package:dir` and `npm run licenses`. A download whose checksum does not match fails the build.

## Signing and notarization

Signing runs only when its secrets are set in the environment. Without them, `scripts/package.mjs` sets `CSC_IDENTITY_AUTO_DISCOVERY=false` and the build succeeds unsigned. Unsigned macOS builds are still signed ad hoc, because electron-builder's changes to the Electron bundle would otherwise leave a broken signature that macOS reports as a damaged app.

| Variable | Used for |
|---|---|
| `CSC_LINK`, `CSC_KEY_PASSWORD` | macOS: Developer ID Application certificate (`.p12`, base64 or a path) and its password |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | macOS notarization with notarytool; all three or none |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Windows: code-signing certificate and its password |

macOS builds use the hardened runtime with electron-builder's default entitlements. Unsigned macOS builds open only after the user allows them in System Settings → Privacy & Security; unsigned Windows installers show a SmartScreen warning. Linux packages are not signed.

## Releasing

Desktop releases use `desktop-v<version>` tags and their own workflow, [`.github/workflows/desktop-release.yml`](../../.github/workflows/desktop-release.yml). npm releases use `v<version>` tags and `release.yml`; neither workflow runs for the other's tags.

1. Set `version` in `apps/desktop/package.json`.
2. Run `npm run build`, `npm run licenses:check` (or `npm run licenses` and commit the result), and `npm run test:packaged`.
3. Commit, then tag and push: `git tag desktop-v<version> && git push origin desktop-v<version>`.

The workflow checks that the tag matches `apps/desktop/package.json`, builds the installers on macOS, Windows, and Ubuntu (signing when the secrets above are configured as repository secrets), runs the packaged-app test on each, and uploads the installers with their `latest*.yml` update files and blockmaps to a **draft** GitHub release. Check the draft, then publish it.

On pull requests that change `apps/desktop/`, the same workflow builds the unpacked app on all three platforms and runs the packaged-app test.

## Updates

Packaged builds check this repository's latest GitHub release for a newer version 10 seconds after start and then every six hours, download it in the background, and show **重启并更新** (restart and update) once it is ready. Otherwise the update installs when the app quits. **设置 → 通用 → 自动检查更新** turns the background checks off; **设置 → 关于 → 检查更新** checks on demand. Development and unpackaged runs never check.

- The updater reads the release GitHub marks as **latest**, so that must be a desktop release with its `latest*.yml` files. Do not mark another kind of release as latest.
- macOS installs updates only into a signed app (Squirrel.Mac validates the signature), from the zip target. Unsigned builds can check but cannot install.
- On Linux, the AppImage replaces itself; the deb package installs through the system package manager and asks for administrator rights.

The update logic is unit-tested against a mocked feed (`tests/unit/updates.spec.ts`); a real update from a published release has not been exercised yet.

## Interface language

The interface comes in Chinese and English. **Settings → General → Language** chooses **System**, **中文** or **English**; System, the default, shows Chinese when the first Chinese entry in the system's preferred languages comes before any English one, and English otherwise. A change applies at once to the window, the application menu, and the dialogs and messages of the main process, and is kept with the other preferences. Starting the app with `--lang=<code>` (for example `--lang=en-US`) stands in for the system's preferred languages.

The Chinese text is the message id: `t("…")` in `src/shared/i18n.ts` returns it as is in Chinese and looks it up in `src/shared/locales/en.ts` in English. `npm run check:i18n`, part of `npm run lint`, fails on Chinese text outside a `t()` call, a message that is not a literal, a message without an English entry, an English entry no message uses, and placeholders that differ between the two.

## Third-party licenses

```sh
npm run licenses          # write THIRD_PARTY_LICENSES.txt (after npm run build)
npm run licenses:check    # fail when the committed file is out of date
```

`scripts/third-party-licenses.mjs` lists the packages inlined into the main, preload, and renderer bundles (recorded at build time in `out/*/bundled-packages.json`), the app's production dependencies, the bundled `eagent` and its runtime dependencies, ripgrep, and Electron. It fails when a license is outside its allowlist. The packages inlined into `eagent` itself are listed in `eagent/dist/THIRD_PARTY_LICENSES.txt`. Electron's own license and Chromium's notices ship as `LICENSE.electron.txt` and `LICENSES.chromium.html`, which electron-builder keeps next to the executable (Windows, Linux) or in the resources folder (macOS).

## Tests

```sh
npm test                  # unit and e2e tests against the development build
npm run test:interaction  # approval, setup, progress, queue and scrolling regressions
npm run test:visual       # layout checks in the real client
npm run test:packaged     # package with --dir, then run a turn in the packaged app
```

The unit, e2e, visual and packaged tests read the Chinese interface, so `tests/helpers/app.ts` starts the app with `--lang=zh-CN` and they pass on English systems too. `tests/e2e/english.spec.ts` walks the main screens in English, checks that none of them shows Chinese, and switches the language in Settings.

### Inspect desktop interaction timings

Build the repository root and desktop app before running the [interaction checks](../../docs/evaluation.md#check-interactive-behavior-in-electron). Run the following in `apps/desktop` to save each measured turn, its ordered events and frame intervals. Use a fresh path for each run. The writer appends one JSON object per finished measurement, so earlier evidence survives a later failed assertion.

```sh
INTERACTION_REPORT="$PWD/test-results/interaction.jsonl" npm run test:interaction
```

The test drives Electron against a local scripted HTTP server. Each `INTERACTION` line and JSON record carries `source: "electron-fixture"`. Keep these observations separate from live model timings. Check the Playwright result for overall pass or failure. The measurement intentionally includes unsuccessful tools, permission denials and cancelled turns.

| Field | How to read it |
| --- | --- |
| `firstFeedbackMs`, `replyMs`, `firstVisibleMs` | First visible progress, request or changed reply, first nonempty text delta received by the renderer, and first observed text of the new answer in the viewport. The clock starts on the Enter key that submits the message. |
| `deliveryMs`, `artifactMs`, `endMs` | First visible match for the expected fixture reply, first successful explicit file-content check where available, and the turn's terminal event. A rendered reply may arrive after the terminal event. The file check includes polling and IPC. |
| `updates`, `gapP50Ms`, `gapP95Ms`, `maxGapMs` | Changes of visible answer text and the nearest-rank distribution of intervals between them. A single update has no measured interval. The same text moving from a live to a committed row counts once. |
| `pauses1s`, `pauses3s`, `pauses5s` | Count of consecutive reply updates separated by strictly more than each threshold. The counts overlap. The stream-paced fixture sends 20 segments at a target interval of 100 ms after the opening. The stream-stall fixture deliberately waits 5.2 seconds after the opening. |
| `longestSilenceMs` | Longest interval without an observed progress label change, visible request or text update. Includes startup and the tail to completion. |
| `frameP95Ms`, `maxFrameMs`, `framesOver50Ms` | Renderer animation callback intervals during the turn. These reflect scheduling and display conditions. They cannot establish exact hardware frame loss. |
| `automaticCalls`, `approvalClicks`, `questionReplies` | Started tools without an associated approval request, excluding questions, then visible approvals and questions resolved through a UI response. Approvals include rejections. Tests simulate the user and count one decision per request. Cancellation and automatic handlers do not count as user responses. |
| `visibleMs`, `decisionMs`, `waitMs`, `serviceMs` | First observed request button, first request resolution, union of visible-to-resolution times, and union of scripted response times. Wait includes automation and IPC. The controlled streaming service includes deliberate stalls. Incomplete endpoints remain unknown. These intervals can overlap tool execution. |

The recorder samples visible content in animation callbacks. It stores timing markers and fixture tool identifiers without message bodies or command arguments. An unobserved timing is `null`. To replay a regression, compare the same scenario under the same display, application, model fixture and permission settings.

`test:packaged` launches the packaged executable with a temporary home and data folder and the repository's fixture model. It opens a workspace, runs a Grep call, and checks the reply, that ripgrep came from the app, and that the Agent process is the app's own `eagent` at the repository's version. Set `EASY_AGENT_PACKAGED_SKIP_BUILD=1` to test an app already in `release/`.
