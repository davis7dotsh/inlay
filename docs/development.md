# Development

- Install Bun 1.4.2 and run `bun install --frozen-lockfile` from the repository root.
- Run `bun run fmt`, `bun run fmt:check`, `bun run lint`, and `bun run check`. The last command checks strict TypeScript and generated TypeScript/OpenAPI consistency. Lint includes type-aware correctness and promise handling; warnings fail the command.
- Behavioral automated tests are not allowed. Do not add suites, test dependencies, fixtures, mocks, or assertion harnesses for runtime behavior. Deterministic cross-file consistency checks that only compare committed text are allowed and run in `bun run check`: generated API bindings, formatting, and `Server/scripts/check-parity.ts` (generated constants agree, dev/production ports stay distinct, documented `INLAY_*` variables exist in code). New checks must be deterministic, offline, and must never execute the code they inspect. CI runs static checks, generated API verification, and compilation/packaging.

## Source server

```sh
bun run dev
```

- Bun reloads source changes. Stop this foreground instance with Ctrl-C.
- Set `INLAY_DEV_DISPLAY_HOST` to change the printed development URL host.
- The default listener is `127.0.0.1:8392` (pass `--host` or set `INLAY_SERVER_HOST`, Tailscale IP recommended, for another Mac to reach it); development data lives in `.local/dev-server/data`. This differs from the packaged Mac runner's port 8391 and `.local/server` archive.
- The launcher ignores inherited `INLAY_SERVER_DATA_DIR` settings. Select another development archive explicitly with `--data-dir`.
- A private token is created once at `.local/dev-server/token` and reused on reload. Do not print or commit its value. Use the token in the native client's server settings; `INLAY_SERVER_TOKEN_FILE` or `--token-file` can select an existing token file.
- On the same Mac, open [server liveness](http://localhost:8392/v1/liveness) in the collaborative browser. For another machine, discover its current Tailscale hostname/address and use the selected port; follow [remote access](../Server/README.md#remote-access) for HTTPS and token setup.
- The server starts without native assets and reports `ready: false`. To enable dictation, follow [model setup](../Server/README.md#models), set `INLAY_SPEECH_MODEL` to the pinned Parakeet v3 `.bin`, and set `INLAY_TEXT_MODEL` to the Qwen MLX directory on macOS or the Qwen GGUF file on Linux. Then run `./scripts/build-server.sh` once to build the real helpers and VAD. Existing helpers can be selected with `INLAY_ENGINE_PATH`, `INLAY_TEXT_ENGINE_PATH`, and `INLAY_VAD_PATH`. The MLX directory does not run on Linux.
- Pass normal server arguments to override defaults, for example `bun run dev --port 8393 --data-dir "$PWD/.local/another-dev-archive"`. Use `bun run dev --help` for arguments. Keep model files outside Git.

## Native app

- Inlay has no browser UI. Browser-origin API requests are rejected; do not weaken that policy to create a verification shortcut.
- The deployment target is macOS 14. Building the app requires an Apple Silicon Mac, full Xcode 26 or later, and Swift 6.2+. `./scripts/build-app.sh` and `./scripts/build-dev-app.sh` exit on Linux. On a Mac, run `./scripts/build-dev-app.sh`. Launch `build/Inlay Dev.app` with `INLAY_CLIENT_DATA_DIR` set to a new workspace-local client directory, so its preferences and credentials remain separate from the regular app:

```sh
mkdir -p .local/dev-client
chmod 700 .local/dev-client
open --env "INLAY_CLIENT_DATA_DIR=$PWD/.local/dev-client" "build/Inlay Dev.app"
```

- Under **This Mac**, select `http://localhost:8392` and the development server's token. For a server on another machine, the client requires HTTPS for remote hostnames; on the connected tailnet, a literal Tailscale IP may use HTTP.
- With `INLAY_CLIENT_DATA_DIR` set, Inlay Dev keeps temporary recordings and previews under that directory too, separate from other running Inlay apps.
- During transcription or proofreading, the HUD keeps its usual spinner and adds elapsed time once a stage passes three seconds. It switches to an amber snowflake and **Loading model**, with elapsed time, when the server reports that stage's model is not ready. The server also reports the proofreader not ready when the one-word wake request it sends at recording start (macOS, after a minute without proofreading) runs longer than a second, which means an idle model is being paged back into memory, so proofreading that waits on it is marked too. It shows **Cold start** for the rest of that stage. A loaded model can still stall; elapsed time alone never marks a take as cold. Readiness observations are scoped to the current take and stage.
- Each finished take logs one line of client-side timing under subsystem `dev.davis.inlay`, category `take-timing`: milliseconds from key-up to the writer draining, the server sealing the take, the final result arriving, and the delivery outcome, with the server's own speech and text-processing times beside them. A take that ends early reports the time up to that point as `stopped_ms`. It contains identifiers and durations only, never transcript text. Follow it with `log stream --predicate 'subsystem == "dev.davis.inlay" AND category == "take-timing"'`.
- Grant **Inlay Dev** Microphone and Accessibility. Those are the only permissions the window requires. Accessibility also covers the dictation key; do not grant Input Monitoring separately. On macOS 27 and later the Accessibility list is **System Settings → Privacy & Security → Device Control and Data Access**. Earlier versions keep it under **Privacy & Security → Accessibility**. If the server is on another machine, allow Local Network when macOS asks. Use **Test microphone** for an in-app transcript; use the recording shortcut in a separate editable app to verify insertion.
- `./scripts/run-dev.sh` remains available to build/start the packaged server and Mac client together. It uses port 8391 by default; choose an unused `INLAY_SERVER_PORT` and a separate archive before using it alongside an existing installation. Do not stop or restart an existing server without authorization.

## Computer-use verification

- Exercise the behavior you changed using the actual app: save and reload preferences, navigate history, record speech, inspect progress and the finished transcript, or insert dictation into an editable field as appropriate.
- For inference changes, use real helpers and pinned models. Inspect raw/cleaned transcripts and model readiness; `ready: false` is not successful dictation verification.
- For lifecycle or recovery changes, use only the instance and archive created for this task. Reopen the app or restart that isolated server as needed, then inspect persisted state through the app.
- Record what you used and observed. State which flows could not be exercised because a Mac, microphone, permissions, or model assets were unavailable. Static checks and an HTTP health page do not establish native UI or inference behavior.
- When changing Swift or the transport contract, run `bun run generate:api --check` and `swift build --force-resolved-versions` on macOS. Compile affected native helpers when changing C++ or MLX. These are build/static checks, not behavioral test suites.

### Checking long takes on a Mac

Use **Start dictation** in the Inlay Dev menu, not **Test microphone**, for recovery checks. Test mode is deliberately not recovered on relaunch. Use only your isolated development server, not a production server or the Mac’s network settings.

- Dictate past the old three-minute limit, with a distinctive phrase near the start and another near the end. Finish, then inspect the duration and both phrases in **History**.
- Stop the development server mid-take; keep speaking, finish, and relaunch Inlay Dev with the same `INLAY_CLIENT_DATA_DIR`. Start another short dictation while still offline. Restore the same server and verify the two results are individually selectable under **Copy finished dictation**, without pasting into the previous app or overwriting the clipboard.
- Quit Inlay Dev mid-dictation, reopen it, and check the recovered transcript. Cancel a usable dictation and check that it appears in History without pasting. On another take, choose **Undo cancel** within eight seconds and check the original cursor. No manual step here verifies a sudden power loss.

## Bundled local server (Release)

`./scripts/build-app.sh --with-server` bundles `build/server` into the app. On first run the Release app lands on **This Mac**, where model downloads and the background-service install live. To remove the agent, use the Uninstall button beside **Local server**, which removes it while keeping data and models; `./scripts/install-service.sh --uninstall` does the same from a checkout.
