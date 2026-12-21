# Parakeet helper

`inlay-engine` is the server's persistent Parakeet TDT 0.6B v3 process, using the Parakeet implementation in vendored whisper.cpp. It reads audio files supplied by the server; it never opens a microphone or network connection. Builds use Metal on macOS and CPU or CUDA on Linux. See [server setup](../Server/README.md) for packaging and pinned FP16 model weights.

## Protocol

After loading Parakeet and Silero VAD, the helper emits a `ready` JSON object with a `parakeet.cpp/` engine version. Send one UTF-8 JSON object per line on stdin; replies are flushed JSON lines on stdout. Diagnostics go to stderr without transcript text.

```json
{
  "type": "transcribe",
  "id": "request-1",
  "path": "/absolute/path/to/recording.wav",
  "language": "en",
  "vocabularyTerms": ["Inlay", "SwiftUI", "Metal"]
}
```

- `language` defaults to `en`. Accepts `auto` and the model's 25 supported language codes: `bg`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fi`, `fr`, `de`, `el`, `hu`, `it`, `lv`, `lt`, `mt`, `pl`, `pt`, `ro`, `sk`, `sl`, `es`, `sv`, `ru`, `uk`. Legacy preferences `ja`, `zh`, `ko`, `hi`, and `ar` also remain accepted for proofreading; they do not expand speech recognition support. Recognition always chooses the spoken language automatically. Results return `language: "auto"` because this runtime exposes no language ID. The server omits detected-language metadata and uses the preference only for Qwen proofreading.
- `vocabularyTerms` remains accepted and validated for protocol compatibility. Parakeet has no vocabulary prompting API: `includedTerms` is empty, `omittedTerms` contains every supplied term, and `tokenCount` / `tokenBudget` are zero. Dictionary replacements and Qwen hints remain available after recognition.
- WAV input must be mono 16 kHz PCM16 or float32, 0.2 seconds to 2 hours long. The HTTP server uses a 0.25-second minimum.
- Progress: `{"type":"progress","id":"request-1","value":0.5}`. Progress credits completed or skipped windows against the full sample count; a single encode can spend time without intermediate progress.
- Results contain `type: "result"`, `id`, `text`, audio `duration`, processing `elapsed`, `language`, and hint diagnostics.
- Errors contain `type: "error"`, `message`, and a request `id` when available. Requests are processed sequentially.

Requests are bounded to 1 MiB. Vocabulary allows at most 8,192 terms, 16 KiB per term, and 384 KiB total. Silence returns a successful empty transcript.

## Decoding and lifecycle

The helper streams the WAV through a reusable buffer of at most 121 seconds of mono float32 PCM (about 7.4 MiB), regardless of the recording length. It skips digital silence directly; otherwise CPU Silero detects speech (threshold 0.5, minimum segment 120 ms). A brief phrase is not rejected because the rest of the recording is quiet. Speech detection is still probabilistic and can miss quiet speech.

Parakeet uses greedy TDT decoding, resets its state for each window, and returns punctuation and capitalization. Its encoder memory grows quadratically with the length of its input, so no ASR window exceeds 120 seconds. For long takes the helper looks up to one second ahead and cuts in the longest detected pause within the window's second minute, or at the limit if there is no such pause. The unused audio carries forward to the next window, silent windows are skipped, and nonempty transcripts are joined with a space.

Greedy decoding can stop emitting text partway through a window even though speech continues. After each pass the helper compares the end of the last decoded token with Silero's speech segments; when at least two seconds of detected speech remain, it decodes again from that point (at most eight times per window) and joins the text. A take of up to 30 seconds that decodes to nothing despite detected speech is retried once with half a second of silence on each side, which recovers brief takes that start and end mid-word. Both cases log a line to stderr without transcript text. Detected speech that still decodes to nothing is returned as an empty transcript.

The server keeps the model warm. Terminating the helper cancels active work. `{"type":"quit"}`, stdin EOF, or parent death releases it. Native dependencies and Metal source are embedded in the speech executable. whisper.cpp remains linked for Silero; no Whisper recognition model is loaded.

## Verify

Build with `./scripts/build-server.sh`, then use **Inlay Dev** to record speech and inspect progress, transcripts, and the unavailable recognition-vocabulary status in history. Verify cancellation and subsequent recordings interactively when changing helper lifecycle behavior. See [the development guide](../docs/development.md). Automated test harnesses are not allowed.

## Idle latency on macOS

On macOS, the helper extends ggml’s three-minute Metal residency expiry to 24 hours after the last inference, preserving an explicit `GGML_METAL_RESIDENCY_KEEP_ALIVE_S` override. This keeps model buffers in Metal’s residency sets between dictations without wiring arbitrary process memory. It retains the existing residency heartbeat while idle, trading some power and resident memory for predictable interactive latency. Residency sets require macOS 15+ and supported Metal hardware; older systems retain normal pageable behavior. A real one-second silent model evaluation prepares graphs before readiness, with fresh context for every subsequent dictation. Linux behavior is unchanged.
