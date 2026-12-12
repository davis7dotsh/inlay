# Inlay

Hold a key, speak, and release to insert your dictation. Inlay has native clients for macOS (Swift) and [Windows 11 x64](docs/windows.md) (WPF), backed by a Bun-compiled TypeScript/Fastify model server on macOS or Linux. Audio uploads while you speak; the server returns progress and one finished transcript. On macOS, you can start another take immediately: finished recordings queue on the server, and each result returns to its originating client for delivery.

The dev runner builds **Inlay Dev**, with separate settings and visible Dev labels. For the regular app, run `./scripts/build-app.sh` and install `build/Inlay.app` in Applications. Both connect to an independently running server.

On Windows, run `Inlay-Setup.exe` or open the portable `Inlay.exe`, connect to your server, then hold **left Ctrl + left Windows** to dictate. See [Windows setup and build instructions](docs/windows.md).

## Get started on one Mac

The app runs on Apple Silicon and macOS 14 or later. `Package.swift` and `LSMinimumSystemVersion` both set that floor to 14.0. Building requires a Mac: `scripts/build-app.sh` exits on Linux and other systems. The build needs full Xcode 26 or later, including the Metal compiler, because the client and the MLX helper require Swift 6.2+. You also need Bun 1.4.2, CMake, and Git. Xcode provides Swift. Bun manages JavaScript dependencies and builds standalone server executables. Linux can build and run the server; it cannot build `Inlay.app`.

```sh
git clone --recurse-submodules https://github.com/davis7dotsh/inlay.git
cd inlay
```

[Download the pinned Parakeet and Qwen models](Server/README.md#models) into `.local/models`, then build and start:

```sh
export INLAY_SPEECH_MODEL="$PWD/.local/models/ggml-parakeet-tdt-0.6b-v3-f16.bin"
export INLAY_TEXT_MODEL="$PWD/.local/models/Qwen3-4B-Instruct-2507-MLX-4bit"
./scripts/run-dev.sh
```

Use your own model paths if they are already installed. The script builds the server and client, starts **http://localhost:8391**, and opens `build/Inlay Dev.app`. The first build fetches dependencies and the small Silero speech detector.

1. Grant **Inlay Dev** Microphone and Accessibility. The window treats those two as required. Accessibility also listens for the dictation key, so do not add a separate Input Monitoring grant. Microphone is under **System Settings → Privacy & Security → Microphone**. Accessibility is under **Privacy & Security → Accessibility**, except on macOS 27 and later, where that list is **Privacy & Security → Device Control and Data Access**. If the server is on another machine, allow **Local Network** when macOS asks.
2. Wait for the server to be ready. Focus a text field, hold **Right Option**, speak, and release.
3. Change the shortcut under **This Mac**, choose inputs under **Microphone**, and edit shared cleanup instructions or dictionary entries under **Server preferences**.

**Test microphone** needs a ready server and shows a result in Inlay without inserting it. The regular app defaults to Fn/Globe; set macOS **Keyboard → Press Globe key to → Do Nothing** if its system action conflicts.

**Copy a recording on Mac.** With **Fn/Globe** set to **Hold to talk**, tap Control while speaking to switch the whole take to an audio file. Tap again to return to text. You can also hold Control before pressing Globe to start in audio mode. Control-click and other Control shortcuts during a take leave the mode alone. Turn this shortcut off under **This Mac**.

Release Globe and paste when the recorder confirms the copy. Inlay exports an uncompressed WAV from the original mic track when available, otherwise the complete 16 kHz speech track. Transcription continues in History without inserting text.

- **Audio copied** means the WAV is ready to paste as an attachment.
- **Path copied** means the WAV exceeded Inlay’s 25 MiB attachment budget. Paste the absolute path as plain text and ask an agent with access to this Mac to read the recording. This avoids uploading a large attachment.

In **History**, choose **Copy audio** to force a file attachment at any size or **Copy path** for plain text. Each copy uses a separate temporary WAV on this Mac. Inlay cleans up copies older than a day, excluding the one still on the clipboard. For a fresh path, copy again from History while the recording is retained.

## Long dictations and recovery

- With an updated app **and server**, a take can run for **up to two hours**. Check **This Mac → Recording limit** before starting. If it shows three minutes, update the running server and its native helpers. Updating only the Mac app leaves an older server’s limit in place. For hands-free recording, use **Start dictation** in the menu bar, or set the shortcut to **Double tap to toggle** under **This Mac**. Finish to paste, or press **×** to keep a usable take in History without pasting.
- Inlay writes audio to this Mac while you talk. If the connection drops, keep speaking. Once a server is configured, you can also **start dictation while offline**; Inlay saves the audio needed for transcription, without a separate original-microphone track.
- Leave Inlay open or reopen it with the **same server** selected. The saved count in the window or menu bar shows dictations awaiting upload. After recovery, choose **Copy finished dictation** or open **History**. Recovered text is never automatically pasted or copied over your clipboard.
- Keep enough free disk space: one hour of speech audio uses about **230 MB** on this Mac, plus about **690 MB** for an optional 48 kHz mono original. If the Mac loses power, only audio already written to disk can be recovered.

## Use a server on another machine

Follow the [server guide](Server/README.md) for macOS, Linux, or containers. On the client Mac, build and open only the app:

```sh
./scripts/setup.sh
./scripts/build-app.sh
open "build/Inlay.app"
```

On the machine that also runs the server, `./scripts/install-service.sh` installs it as a LaunchAgent.

Set its URL and token under **This Mac**. Use HTTPS for remote hosts, or HTTP with the server's literal Tailscale IP on your connected tailnet. The client needs no model weights or GPU for inference.

## Upgrade an existing installation

- Rebuild the client, server, and native helpers. Update service definitions and launch scripts for `Inlay.app`, `inlay-server`, `inlay-engine`, and `inlay-text-engine`; replace the former environment-variable prefix with `INLAY_`.
- Update the client and server together. Inlay reports API version 4; the client checks the server's `apiVersion`, so pre-v4 clients and servers do not work with v4 ones in either direction.
- The regular app now uses `~/Library/Application Support/Inlay`; Dev uses `~/Library/Application Support/Inlay Dev`. With both clients quit, copy your existing `config.json` and `client.json` into the corresponding new directory to retain device settings and identity. A custom `INLAY_CLIENT_DATA_DIR` can continue using the existing client directory. The packaged dev runner's `.local/client` directory is unchanged.
- Re-enter the server token under **This Mac**. Release and Dev credentials use separate Keychain services, `dev.davis.inlay.server` and `dev.davis.inlay.dev.server`, scoped to the client directory and endpoint. Grant **Inlay** or **Inlay Dev** Microphone and Accessibility permissions for the new app identity, and enable launch at login again if desired.
- Retain the existing server archive with `--data-dir` or `INLAY_SERVER_DATA_DIR`, and keep the same token file. Back up the archive before switching servers and stop the previous server before opening that archive with the new executable. History and shared preferences retain their existing format; the default workspace archives are unchanged. Container upgrades must mount the existing data volume rather than create an empty one under the new example name.
- Replace the speech model: the old Whisper file fails the Parakeet pin. Run `scripts/download-model.sh`, then set `INLAY_SPEECH_MODEL` to the full path of the downloaded `ggml-parakeet-tdt-0.6b-v3-f16.bin`, and delete the old `ggml-large-v3-turbo.bin` if desired. Keep the installed Qwen model in place and set `INLAY_TEXT_MODEL` to its existing path. The Mac runner's default model locations now use the Inlay name; explicit overrides preserve models installed under older directories.

## Daily development

For server edits on macOS or Linux, install dependencies once and run the source with hot reload:

```sh
bun install --frozen-lockfile
bun run dev
```

This listens on `127.0.0.1:8392`, uses `.local/dev-server/data`, and creates a private token file at `.local/dev-server/token`. Build the native helpers once with `./scripts/build-server.sh` for dictation. On macOS, export the Parakeet and MLX paths from the Mac setup above. On Linux, keep the Parakeet path and point `INLAY_TEXT_MODEL` at the GGUF file instead:

```sh
export INLAY_SPEECH_MODEL="$PWD/.local/models/ggml-parakeet-tdt-0.6b-v3-f16.bin"
export INLAY_TEXT_MODEL="$PWD/.local/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf"
```

The MLX directory does not run on Linux. If those variables are unset, `bun run dev` looks under `~/Library/Application Support/Inlay/Models` and `~/.inlay/models` on macOS, and under `.local/models` and `.local/dev-server/models` on Linux. Without helpers or models, the server still starts and health reports unavailable inference. On the same Mac, open [server liveness](http://localhost:8392/v1/liveness).

```sh
bun run fmt
bun run fmt:check
bun run lint
bun run check
```

Automated tests are not allowed. Verify behavior by using **Inlay Dev** through computer use; this is a native Mac app, so the browser health endpoint alone cannot verify dictation or insertion. See [the development guide](docs/development.md) for setup and verification.

For the packaged Mac app and server:

```sh
./scripts/run-dev.sh start --skip-build   # Start existing builds
./scripts/run-dev.sh status
./scripts/run-dev.sh stop
./scripts/run-dev.sh restart             # Rebuild the server and Mac client, then restart
```

Keep `INLAY_SPEECH_MODEL` and `INLAY_TEXT_MODEL` set when starting the server. On Linux, `INLAY_TEXT_MODEL` must be the GGUF file, and `run-dev.sh` builds and starts the server without the app. After rebuilding an already-open client, quit and reopen it to load the new executable. `scripts/build-app.sh` signs with `INLAY_SIGNING_IDENTITY` when that is set. Otherwise it uses the Apple Development identity only when exactly one is installed, and ad-hoc signs in every other case. Ad-hoc rebuilds may require granting permissions again. A plain build does not notarize the app; notarization is the `--dist` distribution build described under [Releases](#releases).

The dev runner stores shared history/settings in `.local/server`, device preferences in `.local/client`, and logs in `.local/server.log`. Keep experiment notes and generated artifacts under the ignored `.local/` directory too. Quitting the app leaves the server running.

If an editable field isn't visible when dictation starts, Inlay requests accessibility support from Electron apps or ChatGPT Beta and checks for the field for up to three seconds while recording continues. The field must become verifiable before you release the key. Enabling the accessibility tree can increase the app's memory and CPU use for its lifetime. Inlay leaves it enabled for other assistive tools. In ChatGPT Beta, if the editor briefly disappears before pasting, Inlay rechecks the original field and cursor up to three times at 60 ms intervals. It never retries a paste that might already have gone through.

All connected Macs share history, tagged by device. Both original and inference audio are kept by default; **Keep original microphone audio** changes original retention for future takes. Back up the server data directory to preserve history.

Cancelling a usable take stops the microphone and keeps transcribing into History without pasting. **Undo cancel** is available for eight seconds and can insert the captured portion only at the safely verified original cursor; it never restarts the microphone. Starting another take closes that opportunity. Relaunch recovery never pastes automatically.

## Releases

GitHub Releases come from tags: a `client-v*` tag publishes the notarized `Inlay.dmg` from the `Client release package` workflow, and a `server-v*` tag publishes the server tarballs from `Server release packages`. Manual workflow runs upload Actions artifacts instead of publishing a release. You can also build the Mac app locally with `./scripts/build-app.sh` and copy `build/Inlay.app` where you want it. Pull-request CI builds the Mac app bundle to verify it, but not the MLX helper or the CUDA package, and publishes nothing. Details, artifact names, and checksums are in [how releases are produced](Server/README.md#releases).

## Reference

- [Server setup and models](Server/README.md)
- [Architecture, configuration, and storage](docs/architecture.md)
- [Dictionary and cleanup instructions](docs/text-correction.md)
- [HTTP API](docs/client-server-contract.md)
- [Parakeet helper](Engine/README.md) and [Qwen helpers](TextEngine/README.md)

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

Distribution builds use `./scripts/build-app.sh --with-server --dist`, which fails immediately unless the Developer ID and notary environment variables listed in the script are set, and produces a notarized DMG containing the app, the bundled server, and its LaunchAgent template.
