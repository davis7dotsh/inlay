import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { ConfigProvider, Effect } from "effect";
import { isLoopbackHost, parseConfiguration, usage } from "../src/configuration.ts";

// A developer launcher, outside the Effect port (preset/gate.json): it composes the child
// server's environment from process.env and runs `bun --watch` on src/main.ts.

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`bun run dev [server arguments]\n\n${usage}`);
} else {
  const projectDirectory = resolve(import.meta.dirname, "../..");
  const directory = resolve(projectDirectory, ".local/dev-server");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const arguments_ = process.argv.slice(2);
  const tokenIndex = arguments_.lastIndexOf("--token-file");
  const tokenFile =
    (tokenIndex >= 0 ? arguments_[tokenIndex + 1] : undefined) ??
    process.env.TRANSCRIBER_SERVER_TOKEN_FILE ??
    resolve(directory, "token");
  if (!process.env.TRANSCRIBER_SERVER_TOKEN_FILE && !process.argv.includes("--token-file")) {
    try {
      await writeFile(tokenFile, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  const isMac = process.platform === "darwin";
  const described = Bun.spawnSync(["git", "describe", "--always", "--dirty"], {
    cwd: projectDirectory,
    stderr: "ignore",
  });
  const revision = described.success ? described.stdout.toString().trim() : "unknown";
  const environment = {
    TRANSCRIBER_SERVER_HOST: "127.0.0.1",
    TRANSCRIBER_SERVER_PORT: "8393",
    TRANSCRIBER_SERVER_TOKEN_FILE: tokenFile,
    TRANSCRIBER_ENGINE_PATH: resolve(projectDirectory, "build/server/helpers/transcriber-engine"),
    TRANSCRIBER_VAD_PATH: resolve(projectDirectory, "build/server/resources/silero-vad.bin"),
    TRANSCRIBER_TEXT_ENGINE_PATH: resolve(
      projectDirectory,
      "build/server/helpers/transcriber-text-engine",
    ),
    TRANSCRIBER_SPEECH_MODEL: isMac
      ? resolve(homedir(), "Library/Application Support/Transcriber/Models/ggml-large-v3-turbo.bin")
      : resolve(directory, "models/ggml-large-v3-turbo.bin"),
    TRANSCRIBER_TEXT_MODEL: isMac
      ? resolve(homedir(), ".transcriber/models/Qwen3-4B-Instruct-2507-MLX-4bit")
      : resolve(directory, "models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf"),
    TRANSCRIBER_SERVER_VERSION: `dev-${revision}`,
    ...process.env,
    // A regular server's exported archive must never become the dev default.
    // Explicit --data-dir arguments still take precedence in parseConfiguration.
    TRANSCRIBER_SERVER_DATA_DIR: resolve(directory, "data"),
    TRANSCRIBER_DEV: "1",
  };
  const configuration = await Effect.runPromise(
    parseConfiguration(arguments_).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(environment),
      ),
    ),
  );
  const displayHost =
    process.env.TRANSCRIBER_DEV_DISPLAY_HOST ??
    (isLoopbackHost(configuration.host) ? "localhost" : configuration.host);
  console.log(`Development URL: http://${displayHost}:${configuration.port}/v1/health`);
  console.log(`Data: ${configuration.dataDirectory}\nToken file: ${tokenFile}`);
  console.log("Bun watches source changes. Missing helpers/models appear in health readiness.");
  const child = Bun.spawn(
    [process.execPath, "--watch", resolve(projectDirectory, "Server/src/main.ts"), ...arguments_],
    {
      cwd: projectDirectory,
      env: environment,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  process.once("SIGINT", () => child.kill("SIGINT"));
  process.once("SIGTERM", () => child.kill("SIGTERM"));
  process.exitCode = await child.exited;
}
