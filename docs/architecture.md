# Architecture

Inlay's native Swift macOS client handles microphone capture, shortcuts, and cursor insertion. An independent TypeScript/Fastify server, compiled with Bun, owns inference, shared settings, and history. Both processes use API version 4. The contract is `Server/api/openapi.yaml` (OpenAPI 3.1). HTTP paths stay under `/v1`, and the client requires `apiVersion` 4 for live dictation and recovery. The same contract applies on one machine or across the network.

## Code map

| Component                 | Responsibility                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `Sources/Inlay`           | SwiftUI/AppKit app, device settings, HTTP client, capture, and guarded delivery.            |
| `Sources/InlayCore`       | Mac configuration, audio metering, microphone selection, and model manifests.               |
| `Sources/InlayAPI`        | Shared wire types and limits.                                                               |
| `Sources/InlayAPIWire`    | Generated Swift transport types used through the API facade.                                |
| `Server/api/openapi.yaml` | Language-neutral HTTP and wire-model contract.                                              |
| `Server/src`              | Packaged TypeScript HTTP server, durable coordinator, text pipeline, and helper management. |
| `Sources/InlayDomain`     | Dictionary and record-embedded wire types shared with the client.                           |
| `Sources/InlayServer`     | Reference Swift server command-line entry point.                                            |
| `Engine`                  | Persistent Parakeet speech helper (vendored whisper.cpp); Metal on Mac, CPU/CUDA on Linux.  |
| `TextEngine`              | Persistent Qwen helper; Swift MLX on Mac, llama.cpp on Linux.                               |

The server talks to helpers over bounded JSON-lines pipes. Models warm at startup and stay loaded. The client contains no model helpers; it never starts or stops the server. The application has no Python runtime dependency.

Bun manages all JavaScript dependencies and compiles the coordinator plus its correction worker into standalone platform executables. Heavy correction alignment runs outside the HTTP event loop. Native inference helpers still require platform builds; the Mac proofreader remains Swift MLX. Linux server packages require neither Swift nor an installed JavaScript runtime.

## A recording

1. For a live take, the Mac starts its microphone while the server creates a generation with the client’s device identity. The serial writer prepares the spool in parallel. It can hold up to one second of original buffers in memory while awaiting retention settings. If permission to archive the original arrives too late, the take keeps the full speech track alone. The server freezes shared settings and accepts independent uploads from connected clients. A configured client can start a dictation while offline and upload later to the same endpoint. Offline-start takes capture inference audio only, without an insertion target; **Test microphone** still requires online admission.
2. The client pins its microphone and uploads acknowledged, sequenced PCM chunks while recording. Inference audio is mono 16 kHz float32; optional original audio keeps the microphone rate/channels as float32.
3. Release starts a short capture tail, then stops capture, drains uploads, and sends final frame counts. The microphone is available for the next take while earlier uploads finish. The server checks the complete intervals and seals WAV files. Recordings must be at least 0.25 seconds. This server advertises a two-hour limit; the client uses three minutes for a live connection to an older v4 server that does not advertise one. A longer offline take stays on the Mac until the selected server supports its duration. Transcripts over 2,400 characters are proofread in sentence-aligned parts of about 1,200 characters, each checked by the rewrite guards on its own.
4. Sealed recordings enter a FIFO processing queue. Jobs run concurrently, but each helper stage is serialized: one job at a time runs Parakeet, mechanical cleanup, dictionary rules, and list formatting, and one job at a time proofreads, so speech for one take can overlap proofreading for another. When proofreading is enabled and English is selected, the server strips standalone hesitation sounds such as “um” and “uh” before requesting a rewrite. The raw transcript stays intact. Auto mode skips this step because Parakeet does not report a language and “um” can be a word in other languages. Qwen is skipped when the cleaned text has nothing it could fix. Its output passes through dictionary rules, then an edit review that keeps punctuation, casing, filler and false-start deletions and reverts other word changes, then deterministic rewrite checks. Rejected or failed rewrites fall back to the cleaned text. Cancelling one upload or queued job does not interrupt another.
5. NDJSON events carry progress and the saved final result for each generation. Each pending client take retains its original server connection and destination. The client serializes delivery attempts, verifies focus/caret safety, and reports each outcome separately from inference completion.

Capture writes raw PCM under `recordings/<take>/` in the private client data directory. Live uploads read that copy; network speed does not set the pace of microphone capture. The writer checkpoints every ten seconds of processed audio and again at stop. A sudden power loss can still cost the tail since the last checkpoint. Discarding a capture that is too short to keep first renames the local take out of the recovery queue and syncs that decision to disk, then removes the audio. For a finished take, the client releases the spool only after it records its pending delivery and the server confirms the seal.

If a live upload expires or is rejected, the client can upload the saved take to a fresh generation. Interrupted uploads expire on the server after ten idle minutes. The client persists upload identity and seal counts so that a lost acknowledgement can be reconciled without duplicating the recording. After quitting, crashing, or recording offline, Inlay retries saved dictations when the same server is ready. Recovered results are offered for manual copy; they never write to the clipboard or an earlier cursor automatically. Microphone-test spools are not replayed after relaunch.

Once the server has the sealed audio, it owns processing independently of the app. On restart, the server requeues unfinished generations with sealed inference audio and marks unsealed ones failed. If the server cannot read a sealed file, History shows the take as failed without moving or deleting it. Restore file access and restart the server to retry; until then the Mac keeps any unacknowledged local copy. Completed history is retained; opening it never triggers insertion.

Cancelling usable capture seals the audio and continues inference without insertion. The client immediately persists a no-paste disposition, even before final frame counts are known, and offers **Undo cancel** for eight seconds. A take saved only on this Mac is never pasted, so it is kept without an Undo window. Undo uses the original delivery mode without resuming capture. Text requires the original verified field and known selection. Audio uses the same clipboard checks as a normal release. A new accepted take closes the old opportunity. Delivery becomes irreversible only at the final synchronous write guard, and confirmation/receipt bookkeeping continues after that point. The server receives one final receipt after the decision settles and processing completes. Relaunch reconciles these receipts without automatic insertion or clipboard writes; the detailed History view uses the existing delivery receipt to label kept results **Not pasted**. The API-4 summary contract remains unchanged.

## Audio file delivery on Mac

During a Globe hold, a standalone Control tap switches the output of the entire take. The mode freezes at release. An unused Control still held when Globe comes up counts once. If Control was already down at the start, the take begins in audio mode and releasing Control does not toggle again.

After the writer drains, the Mac exports a WAV directly from the finished spool while upload continues. It prefers a complete, permitted original track and falls back to the full speech track. For WAVs over 25 MiB it publishes only the absolute path as text so the receiving app can read the file locally. Smaller WAVs and those exactly at the limit use a file URL. Both intentionally replace the clipboard without reading its contents. They wait for temporary text pastes to settle and yield to a newer take, copy request or clipboard change. Audio delivery never inserts a transcript, including on failure. The delivery receipt follows the spool through recovery. Recovery never repeats the copy.

History offers **Copy audio** (file URL) and **Copy path** (plain text) at any size for a retained original, speech WAV or imported recording. Neither changes the delivery receipt. Each export lives in a private temporary directory independent of server retention. Launch and subsequent copies clean up exports older than 24 hours, skipping the current pasteboard item.

## Text delivery

Only the new `insertionText` can be inserted; `previewText` may include earlier list items. Continuation requires a previous generation from the same device and a confirmed client-side cursor anchor. The server checks age and delivery state before reusing context. Invalid context falls back to a standalone take.

The Mac rechecks destination, selection, protected fields, modifiers, and clipboard state before delivery. Unsafe destinations use clipboard or preview fallback. Only confirmed insertion advances cursor-based continuation. Editor text and Accessibility handles stay on the Mac.

Pasting stages the transcript on the clipboard temporarily and restores the previous contents once insertion is confirmed. When insertion cannot be confirmed, or no editable field is found, the transcript stays on the clipboard as a backup. With **Never leave transcripts on the clipboard** enabled under **This Mac**, Inlay never keeps that backup: unconfirmed words stay in the app to copy, and the previous clipboard returns once insertion is confirmed or after 1.5 seconds. An app that reads the paste later than that inserts the previous clipboard instead.

Microphone capture uses input-only Core Audio without changing system routing. The optional output mode below changes playback separately. Route changes apply to the next take. Release, cancellation, sleep/lock, or device loss ends capture.

An ordinary release does not close the microphone in the same instant, because the last word is often still being spoken or still inside the input device's buffer. The HUD and status switch to finishing at key-up as before; only audio admission continues. The writer measures the 16 kHz stream in 20 ms windows and `ReleaseTail` in `Sources/InlayCore` decides when to stop. If the 60 ms before release were already quiet, it admits 40 ms more and stops, whatever those 40 ms contain, so the sound of the key coming up cannot extend a finished take. If speech was still in progress, it keeps admitting audio until it hears 60 ms of quiet, and never runs past 600 ms. Quiet is relative to the take: a window counts as speech when it is at least 12 dB above the take's noise floor, taken as the tenth percentile of its recent windows (about ten seconds), ignoring windows of exact zeros. The floor estimate is never taken below -75 dBFS, so a muted or ramping input cannot make ordinary room noise count as speech. That timing is counted in captured samples. A 600 ms wall-clock deadline from key-up also closes admission, so a device that stops delivering cannot hold a take open. A take that already ended quietly therefore finishes about 40 ms later than an immediate stop would.

The tail applies to text and audio-file takes. Cancel, the duration limit, an interruption, and a too-short hold close the microphone immediately. A press of the dictation key ends a running tail in that event turn, before any hold debounce or tap decision, as do Cancel on the released take, starting a take from the menu, sleep or lock, and quit. Each take has its own request, spool, and writer, and a new take opens the microphone only after the previous take's teardown, so audio never moves between takes.

A finished take whose samples are all exactly zero, on every input channel and in the speech track, is not sent on as silence. The Mac discards its local copy, cancels the server generation, and reports that the microphone delivered no audio.

**System audio while recording** under **This Mac** chooses **None** (the fresh-install default), **Mute**, or **Duck**. An earlier enabled mute preference carries over to **Mute**. **Mute** mutes the default output device once microphone audio arrives and unmutes it when capture ends, which after an ordinary release is the end of the capture tail so playback cannot bleed into it. Nothing new is applied after key-up. Only mute controls Inlay changed are restored, so output that was already muted stays muted. **Duck** lowers each controllable output volume to a quarter of its starting level for the same span. At teardown, Inlay restores an original only if the readable current value still matches its recorded change (within scalar-volume rounding tolerance); a different value is left alone. Waiting for microphone audio matters for Bluetooth headsets, which switch to a call profile with its own volume and mute while their microphone records. Devices without a settable control, such as some HDMI outputs, stay unchanged; Duck never falls back to mute.

Before changing output, Inlay atomically saves a recovery journal keyed by stable device UID and control element. A control stays unchanged if its journal write fails. Normal teardown and next-launch recovery retain entries for absent devices, unreadable controls, and failed restore writes. Device and control notifications coalesce automatic retries, including after reconnect; a later take also retries recovery and cannot replace an unresolved original for that device. Successful restores and readable user-changed values remove entries, and an empty journal is deleted. If journal cleanup fails, the previous file remains for a later retry. This comparison cannot distinguish a user deliberately choosing the exact value Inlay set; it does not track every volume-key action.

Bluetooth output gets a bounded settling phase after microphone audio starts: profile/control notifications restart a 250 ms quiet period within a 1.5-second maximum. Inlay resolves the current controls and applies the selected mode once after that quiet period. If the route changes, the hardware does not settle, or the key is released first, it leaves output unchanged. These are conservative timing defaults, not a guarantee for every headset. After applying Duck, later volume events never force it back over a user's adjustment. Built-in and USB output keep the immediate application path.

## Settings

| Scope          | Where to edit                    | What it owns                                                                                                                                             |
| -------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This Mac       | **This Mac** and **Microphone**  | Endpoint/token, device name, shortcut, launch at login, output muting or ducking while recording, clipboard preservation, microphone priority/selection. |
| Shared server  | **Server preferences**           | Language, cleanup prompt, vocabulary, dictionary, proofreading toggle, original-audio retention.                                                         |
| Server process | Command arguments or environment | Bind address, port, data directory, token file, helper/model paths. See [server setup](../Server/README.md).                                             |

Shared saves use revisions to reject stale concurrent edits. Settings are snapshotted when the server accepts a take; changes affect future recordings. Update shared settings through the UI/API rather than editing files while the server runs.

The regular app uses `~/Library/Application Support/Inlay`; Dev uses `~/Library/Application Support/Inlay Dev`. `INLAY_CLIENT_DATA_DIR` overrides either, and the dev runner selects `.local/client`. `config.json` stores shortcut/microphone settings; `client.json` stores endpoint/device identity. Tokens live in separate release/Dev Keychain services, `dev.davis.inlay.server` and `dev.davis.inlay.dev.server`, scoped to the endpoint and client directory. `INLAY_SERVER_URL` overrides the saved endpoint for a run. Valid manual `config.json` edits are reloaded; invalid files leave the last good configuration active. See [upgrade guidance](../README.md#upgrade-an-existing-installation) when moving from an earlier app identity.

## Storage

The server's `--data-dir` contains the layout below. `./scripts/run-dev.sh` uses `.local/server`. `bun run dev` uses `.local/dev-server/data` and ignores an inherited `INLAY_SERVER_DATA_DIR`. An installed Linux service uses `/var/lib/inlay`.

```text
preferences.json
devices.json
admin-token (only when auto-created)
generations/<UUID>/
  metadata.json
  transcript.txt
  inference.wav
  original.wav
```

Metadata includes device identity, settings snapshot, raw/final text, insertion/preview text, model and processing details, and any delivery receipt. `transcript.txt` contains the current take's final text. Text and metadata are kept forever. Recording audio auto-deletes after the shared `audioRetentionDays` cap (default 90 days; 0 keeps it forever) via a boot/daily sweep, and can be purged on demand from Server preferences; original audio is optional and defaults on for future takes. Cancelled and failed takes keep their audio under the same cap, labeled in History, until it expires or is deleted per record.

All clients read shared, paginated history. Deleting an inactive generation deletes its server artifacts. Failed and cancelled takes retain metadata and sealed audio (labeled, deletable per record); partial upload files are internal and cannot be downloaded. Client spools are kept only until their take is sealed on a server.

Only one server may own a data directory. Back up preferences and generation directories together. Inlay does not add filesystem encryption; protect this directory as you would the recordings it contains. Authentication and remote transport are described in the [server guide](../Server/README.md#remote-access).

See the [HTTP contract](client-server-contract.md) for request details and [text correction](text-correction.md) for behavior and limitations.
