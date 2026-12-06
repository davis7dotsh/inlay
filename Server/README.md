# Transcriber server

The server is an independent TypeScript/Fastify HTTP process that owns models, shared preferences, recordings, and history. Bun manages its dependencies and compiles standalone executables with the runtime included. Native inference helpers run separately. This guide covers model installation and running the server separately.

| Server                | Speech                                             | Proofreading                                |
| --------------------- | -------------------------------------------------- | ------------------------------------------- |
| Apple Silicon macOS   | Whisper large-v3-turbo / whisper.cpp / Metal       | Qwen3-4B-Instruct-2507 / Swift MLX / 4-bit  |
| Linux x86_64 or ARM64 | Whisper large-v3-turbo / whisper.cpp / CPU or CUDA | Qwen3-4B-Instruct-2507 / llama.cpp / Q4_K_M |

## Linux

The `Server release packages` workflow builds `transcriber-server-linux-x64-cuda.tar.gz` as a workflow artifact on `server-v*` tags and manual dispatch. Download the `transcriber-server-linux-x64-cuda` artifact from the Actions run and unzip it to get the tarball and its checksum. The package targets SM 80, 86, 89, 90, 120, and 121; Tesla T4 and RTX 20-series (SM 75) will not run it. The helpers link the CUDA runtime statically and load `libcuda.so.1` from the host driver, which must be 580.95.05 or newer for CUDA 13.0.2. Keep model weights outside the package.

The unit runs as the `transcriber` user and listens on `127.0.0.1:8391`. For remote clients, put it behind an HTTPS reverse proxy or bind it to the host's Tailscale IP with a `sudo systemctl edit transcriber-server` override (`Environment=TRANSCRIBER_SERVER_HOST=100.x.y.z`); see [remote access](#remote-access). The `transcriber` user must be able to open the host NVIDIA device nodes; if they are group-accessible only, add `transcriber` to that group (usually `render` or `video`).

```sh
sudo useradd --system --user-group --home /var/lib/transcriber --shell /usr/sbin/nologin transcriber
sudo mkdir -p /opt/transcriber
sudo install -d -o transcriber -g transcriber -m 750 /var/lib/transcriber /var/lib/transcriber/models
sudo install -d -o root -g transcriber -m 750 /etc/transcriber
sha256sum -c transcriber-server-linux-x64-cuda.tar.gz.sha256
sudo tar -xzf transcriber-server-linux-x64-cuda.tar.gz -C /opt/transcriber --strip-components=1 --no-same-owner
```

Place the pinned files at `/var/lib/transcriber/models/ggml-large-v3-turbo.bin` and `/var/lib/transcriber/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf` so `transcriber` can read them. Generate a token at `/etc/transcriber/token`, owned by `transcriber`, with mode `0600`. It never appears on the command line or in shell history. Read it with `sudo cat /etc/transcriber/token` when you configure a client:

```sh
openssl rand -hex 32 | sudo install -o transcriber -g transcriber -m 600 /dev/stdin /etc/transcriber/token
```

Speech uses Deepgram first when a key is present and falls back to local Whisper. To enable Deepgram, put the key in `/etc/transcriber/deepgram.env`. systemd reads it as root, so it can stay root-only. The prompt keeps the key out of shell history:

```sh
systemd-ask-password 'Deepgram API key:' | sed 's/^/DEEPGRAM_API_KEY=/' |
  sudo install -o root -g root -m 600 /dev/stdin /etc/transcriber/deepgram.env
```

Without that file the server uses Whisper only. Linux packages (CPU and CUDA) include `transcriber-server.service`. Install it outside the package:

```sh
sudo cp /opt/transcriber/transcriber-server.service /etc/systemd/system/transcriber-server.service
sudo systemctl daemon-reload
sudo systemctl enable --now transcriber-server
```

To update, stop the service, replace `/opt/transcriber`, copy the packaged unit to `/etc/systemd/system` again, run `sudo systemctl daemon-reload`, and start it. Keep local changes in `systemctl edit` overrides so updates do not replace them. Weights and history under `/var/lib/transcriber` stay put.

## Models

Run these commands from the repository root. Weights use about 4 GB of disk; runtime memory also includes model state and inference buffers. The server verifies pinned files before loading and keeps models warm. It does not download large weights automatically.

### Whisper, on either platform

```sh
TRANSCRIBER_MODEL_DIR="$PWD/.local/models" ./scripts/download-model.sh
```

This installs and verifies `ggml-large-v3-turbo.bin`. The URL, revision, and checksum are pinned in `scripts/download-model.sh` and `Sources/TranscriberCore/SpeechModel.swift`. The server build separately downloads the pinned Silero VAD model.

### Qwen on macOS

The MLX directory must contain exactly the six files listed below. Download the pinned revision:

```sh
(
  set -e
  transcriber_qwen_dir="$PWD/.local/models/Qwen3-4B-Instruct-2507-MLX-4bit"
  transcriber_qwen_url="https://huggingface.co/mlx-community/Qwen3-4B-Instruct-2507-4bit/resolve/50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b"
  mkdir -p "$transcriber_qwen_dir"
  for file in model.safetensors config.json tokenizer.json tokenizer_config.json generation_config.json chat_template.jinja; do
    curl --fail --location --retry 3 --output "$transcriber_qwen_dir/$file" "$transcriber_qwen_url/$file"
  done
)
```

`Sources/TranscriberCore/TextModel.swift` defines the six-file size/hash manifest; the MLX helper verifies it before becoming ready. Use regular files, with no extra files or symlinks in the model directory.

### Qwen on Linux

```sh
mkdir -p .local/models
curl --fail --location --retry 3 \
  --output .local/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf \
  https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf
```

Expected size: 2,497,281,120 bytes. SHA-256: `3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597`. The server verifies both before loading.

## Build

Install Bun 1.4.2 and initialize submodules with `git submodule update --init --recursive`. macOS requires Apple Silicon and full Xcode with its Metal compiler for the MLX helper; the complete client/helper build uses Xcode 26+ and Swift 6.2+. If Metal is missing, run `xcodebuild -downloadComponent MetalToolchain`.

Linux requires Bun, a C/C++ toolchain, CMake, Git, curl, pkg-config, and libcurl development headers. Swift is not required. CUDA builds also need a compatible NVIDIA driver and CUDA toolkit. The [Dockerfile](Dockerfile) provides a pinned Ubuntu 24.04 build environment.

```sh
./scripts/build-server.sh                      # macOS Metal/MLX; Linux CPU
TRANSCRIBER_CUDA=ON ./scripts/build-server.sh  # Linux with CUDA
```

Output is `build/server`: executable, native helpers, VAD, notices, and resources. Keep the package together; the Mac proofreader requires the adjacent Metal library and bundles. Large model weights and user data live outside it.

To compile only the coordinator, including its correction worker:

```sh
bun install --frozen-lockfile
bun run build:server                     # Native coordinator in build/server
bun run build:server --all               # Mac arm64, Linux x64 and Linux arm64
```

Cross builds live under `build/server-coordinators`. Bun cross-compiles the coordinator; complete installation archives combine it with helpers built on each matching platform. Installed packages need neither Bun nor Node. Full Linux release packages target Ubuntu 24.04 or a compatible glibc/libstdc++ environment; Mac packages require Apple Silicon and macOS 14+. Linux x64 coordinators use Bun's baseline CPU target. Native helper CPU/CUDA compatibility remains determined by its CMake build flags.

The release workflow produces complete platform tarballs and SHA-256 checksums, including the Linux CUDA package above. Extract a package, retain its `server` directory together, install the pinned model weights separately, then use the arguments below. Developer ID distribution still requires signing/notarization credentials; the draft Mac build is ad-hoc signed with Bun's executable entitlements.

The archive lock uses Bun FFI to call libc `flock`. The lock is held for the server process lifetime.

`TRANSCRIBER_BUILD_JOBS` controls build concurrency. For another CPU/GPU host, use `TRANSCRIBER_NATIVE=OFF` and set `TRANSCRIBER_CUDA_ARCHITECTURES` for the destination GPU. CPU support is useful for portable builds; validate CUDA support, memory, and dictation latency on the selected host.

## Run

From the repository root, with the models installed above:

```sh
./build/server/transcriber-server \
  --host 127.0.0.1 --port 8391 \
  --data-dir "$PWD/.local/server" \
  --speech-helper "$PWD/build/server/helpers/transcriber-engine" \
  --speech-model "$PWD/.local/models/ggml-large-v3-turbo.bin" \
  --vad-model "$PWD/build/server/resources/silero-vad.bin" \
  --proof-helper "$PWD/build/server/helpers/transcriber-text-engine" \
  --proof-model "$PWD/.local/models/Qwen3-4B-Instruct-2507-MLX-4bit"
```

On Linux, replace the last path with the GGUF file. Add `--dev` for a development label in health responses. If using the packaged distribution elsewhere, point helper/resource paths at that package and choose durable model/data paths.

Check `curl http://localhost:8391/v1/health`; HTTP reachability alone does not mean inference is available. The `ready` field means the server can accept a recording, including while other recordings are uploading or processing. Finished uploads queue for serial inference; model runtime fields separately report whether helpers are loaded. Quitting a client does not stop this process. Use launchd, systemd, or container supervision for boot/restart behavior; the scripts do not install a service.

For server-only development alongside an installed Transcriber instance, use `--port 8393 --data-dir "$PWD/.local/typescript-server" --dev` with your helper/model arguments. Start the executable directly or use `bun run dev:server` with those arguments. The client dev runner starts the app and defaults to port 8391; avoid it when preserving a running installation.

| Argument                            | Environment variable                                           |
| ----------------------------------- | -------------------------------------------------------------- |
| `--host`, `--port`                  | `TRANSCRIBER_SERVER_HOST`, `TRANSCRIBER_SERVER_PORT`           |
| `--data-dir`, `--token-file`        | `TRANSCRIBER_SERVER_DATA_DIR`, `TRANSCRIBER_SERVER_TOKEN_FILE` |
| `--speech-helper`, `--speech-model` | `TRANSCRIBER_ENGINE_PATH`, `TRANSCRIBER_SPEECH_MODEL`          |
| `--vad-model`                       | `TRANSCRIBER_VAD_PATH`                                         |
| `--proof-helper`, `--proof-model`   | `TRANSCRIBER_TEXT_ENGINE_PATH`, `TRANSCRIBER_TEXT_MODEL`       |
| `--dev`                             | `TRANSCRIBER_DEV=1`                                            |

The dev runner fixes its host to loopback and defaults to port 8391, `.local/server` for data, and `.local/server.log` for logs. Set `TRANSCRIBER_SPEECH_MODEL` and `TRANSCRIBER_TEXT_MODEL` when using the paths above. Without those overrides, the dev runner on macOS uses the default locations `~/Library/Application Support/Transcriber/Models/ggml-large-v3-turbo.bin` and `~/.transcriber/models/Qwen3-4B-Instruct-2507-MLX-4bit`. `scripts/download-model.sh` installs Whisper in the first location when `TRANSCRIBER_MODEL_DIR` is unset. A fresh clone starts and answers `/v1/health` with no keys and no models, but it cannot transcribe until the Whisper model is installed.

## Remote access

Bind to a reachable address and pass `--token-file /absolute/path/to/token`. Nonloopback listeners require a token of at least 32 characters with no internal whitespace. In the Mac app, enter the endpoint and token under **This Mac**; tokens are stored in Keychain.

- Use an HTTPS reverse proxy for hosted servers and hostnames, including Tailscale MagicDNS names. The runner itself serves HTTP.
- HTTP is accepted for localhost and literal Tailscale IPs in `100.64.0.0/10` or `fd7a:115c:a1e0::/48` on your connected tailnet. Transcriber checks the address range, not routing; use HTTPS if that private route cannot be assured.
- Ordinary LAN IPs require HTTPS. Endpoints cannot contain credentials, queries, or fragments. Credential-bearing redirects are not followed.

Keep the data directory on persistent storage and back it up. Only one runner can own it. See [storage](../docs/10-system-design/10-architecture/) and the [HTTP API](../docs/10-system-design/20-http-api/).

## Containers

Build from the repository root with initialized submodules:

```sh
docker build -f Server/Dockerfile --target cpu -t transcriber-server:cpu .
docker build -f Server/Dockerfile --target cuda -t transcriber-server:cuda .
```

`--target cpu` is the portable no-GPU image, and it is what an unqualified `docker build` selects. `--target cuda` is the container fallback when the host cannot place a matching CUDA 13.0.2 runtime next to the binary: that image copies the toolkit and sets `LD_LIBRARY_PATH`. `CUDA_ARCHITECTURES`, `CUDA_IMAGE`, `BUN_IMAGE`, `UBUNTU_IMAGE`, and `BUILD_JOBS` are build arguments. Choose CUDA architectures/toolkit/driver versions for your GPU. GPU containers require NVIDIA Container Toolkit and `--gpus all`; Linux containers on a Mac do not have Metal access.

Mount a directory containing the Whisper `.bin` and Qwen `.gguf` files, plus a token file:

```sh
docker run --rm --name transcriber-server \
  -p 127.0.0.1:8391:8391 \
  --mount type=volume,source=transcriber-data,target=/data \
  --mount type=bind,source=/absolute/path/to/models,target=/models,readonly \
  --mount type=bind,source=/absolute/path/to/token,target=/run/secrets/transcriber-token,readonly \
  transcriber-server:cpu
```

The example is the no-GPU image and exposes only host loopback; use the remote-access setup above for clients on other machines. For the container fallback, use `transcriber-server:cuda` and add `--gpus all`. To enable Deepgram in a container, add `--env-file /absolute/path/to/deepgram.env`; the image has no `~/.config/codecaine/env`. The container runs as UID 10001, which must be able to read model/token files and write `/data`. The named volume preserves history across container replacement.

## Development and verification

From the repository root:

```sh
bun install --frozen-lockfile
bun run dev
```

Set `TRANSCRIBER_DEV_DISPLAY_HOST` to change the printed development URL host. The source server hot reloads, listens on `127.0.0.1:8393` (override with `--host`/`TRANSCRIBER_SERVER_HOST` for deliberate LAN/Tailscale dev), and keeps data and its automatically created private token under `.local/dev-server`. On the same Mac, open [server health](http://localhost:8393/v1/health). Build helpers once with `./scripts/build-server.sh` and set `TRANSCRIBER_SPEECH_MODEL` and `TRANSCRIBER_TEXT_MODEL` to enable dictation. Missing assets leave the server running with `ready: false`; HTTP reachability does not establish working inference. CLI arguments and the environment variables above override development defaults, except that inherited `TRANSCRIBER_SERVER_DATA_DIR` is ignored. Use `--data-dir` to explicitly select another development archive.

```sh
bun run fmt
bun run fmt:check
bun run lint
bun run check
```

`check` runs strict TypeScript checking and verifies generated TypeScript bindings against OpenAPI. `lint` runs type-aware correctness rules with zero warnings, including promise handling and a ban on explicit `any`. `fmt` and `fmt:check` cover first-party TypeScript, JSON, YAML, and Markdown while excluding vendor/build/data directories. On macOS with Swift 6.2+, also run `bun run generate:api --check` and `swift build --force-resolved-versions` when changing Swift or the API.

Automated tests and test harnesses are not allowed. Use the native **Transcriber Dev** app through computer use to verify changed behavior, including real dictation, progress, preferences, history, and delivery. The API rejects browser-origin requests and has no web UI. Follow [the development guide](../docs/40-guides/50-source-development/); report missing model/device access as unverified behavior.
