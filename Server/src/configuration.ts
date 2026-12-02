import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Config, ConfigProvider, Effect, Option } from "effect";
import { attempt, serverError } from "./errors.ts";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  createInferenceConfiguration,
  type InferenceConfiguration,
} from "./inference/native-inference.ts";

/// The parsed command line and environment. parseConfiguration makes it, so it stays a TypeScript type.
export interface ServerConfiguration {
  host: string;
  port: number;
  dataDirectory: string;
  token?: string | undefined;
  development: boolean;
  inference: InferenceConfiguration;
}

export const usage = `Transcriber server — independent dictation service
transcriber-server --data-dir PATH --speech-helper PATH --speech-model PATH --vad-model PATH \
  --proof-helper PATH --proof-model PATH [--host 127.0.0.1] [--port 8391] [--token-file PATH] [--dev]

macOS uses Whisper/Metal and Qwen/MLX. Linux uses Whisper/CUDA or CPU and Qwen/llama.cpp.
Models must already exist. The server never downloads or imports personal data automatically.
Use persistent storage for --data-dir. Remote bindings require --token-file.
`;

const names = new Set([
  "host",
  "port",
  "data-dir",
  "token-file",
  "speech-helper",
  "speech-model",
  "vad-model",
  "proof-helper",
  "proof-model",
]);
export const isLoopbackHost = (host: string) => ["localhost", "127.0.0.1", "::1"].includes(host);
const expandPath = (value: string) =>
  resolve(
    value === "~" ? homedir() : value.startsWith("~/") ? `${homedir()}/${value.slice(2)}` : value,
  );

/// The environment variables configuration reads, through Config.
const VARIABLES = [
  "TRANSCRIBER_DEV",
  "TRANSCRIBER_SERVER_HOST",
  "TRANSCRIBER_SERVER_PORT",
  "TRANSCRIBER_SERVER_TOKEN_FILE",
  "TRANSCRIBER_SERVER_DATA_DIR",
  "TRANSCRIBER_ENGINE_PATH",
  "TRANSCRIBER_SPEECH_MODEL",
  "TRANSCRIBER_VAD_PATH",
  "TRANSCRIBER_TEXT_ENGINE_PATH",
  "TRANSCRIBER_TEXT_MODEL",
] as const;
const Environment = Config.all(
  Object.fromEntries(
    VARIABLES.map((name) => [name, Config.option(Config.String(name))] as const),
  ) as Record<(typeof VARIABLES)[number], Config.Config<Option.Option<string>>>,
).pipe(
  Config.map(
    (values) =>
      Object.fromEntries(
        Object.entries(values).map(([name, value]) => [name, Option.getOrUndefined(value)]),
      ) as Partial<Record<string, string>>,
  ),
);

/// Every variable name under a path of the ConfigProvider, joined with "_" as the environment
/// spells it. The env provider splits names at "_", so V07_SERVER_PORT is at ["V07", "SERVER", ...].
const namesUnder = (
  provider: ConfigProvider.ConfigProvider,
  path: ReadonlyArray<string>,
): Effect.Effect<string[]> =>
  provider.load([...path]).pipe(
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((node) => {
      if (!node) return Effect.succeed<string[]>([]);
      const own = node.value !== undefined ? [path.join("_")] : [];
      const children = node._tag === "Record" ? [...node.keys] : [];
      return Effect.forEach(children, (key) => namesUnder(provider, [...path, key])).pipe(
        Effect.map((lists) => [...own, ...lists.flat()]),
      );
    }),
  );

/// Parse the command line and the environment. The environment comes from the ConfigProvider, so
/// a caller such as scripts/dev.ts passes its own environment with ConfigProvider.fromEnvRecord.
export const parseConfiguration = Effect.fn("parseConfiguration")(function* (
  args: ReadonlyArray<string> = process.argv.slice(2),
) {
  const environment = yield* Environment;
  // Refuse retired names instead of silently ignoring them: a dropped token file would disable authentication.
  const provider = yield* ConfigProvider.ConfigProvider;
  const retired = (yield* namesUnder(provider, ["V07"])).filter((name) => name.startsWith("V07_"));
  if (retired.length > 0) {
    return yield* serverError(
      `${retired.join(", ")} use the retired V07_ prefix. Rename them to TRANSCRIBER_.`,
    );
  }
  const options = new Map<string, string>();
  let development = environment.TRANSCRIBER_DEV === "1";
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--dev") {
      development = true;
      continue;
    }
    const name = argument.slice(2);
    const value = args[index + 1];
    if (
      !argument.startsWith("--") ||
      !names.has(name) ||
      value === undefined ||
      value.startsWith("--")
    ) {
      return yield* serverError(
        `Unknown or incomplete argument: ${argument}. Use --help for usage.`,
      );
    }
    options.set(name, value);
    index++;
  }
  const value = (name: string, variable: string) => options.get(name) ?? environment[variable];
  const path = (name: string, variable: string) => {
    const raw = value(name, variable);
    return raw
      ? Effect.succeed(expandPath(raw))
      : Effect.fail(serverError(`Configure --${name} or ${variable}.`));
  };
  const rawPort = value("port", "TRANSCRIBER_SERVER_PORT") ?? "8391";
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return yield* serverError("Port must be between 1 and 65535.");
  }
  let token: string | undefined;
  const tokenFile = value("token-file", "TRANSCRIBER_SERVER_TOKEN_FILE");
  if (tokenFile) {
    const tooLarge = serverError("The token file must contain at most 4096 bytes of UTF-8 text.");
    const text = yield* Effect.acquireUseRelease(
      attempt(() =>
        open(
          expandPath(tokenFile),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        ),
      ),
      (file) =>
        Effect.gen(function* () {
          const stat = yield* attempt(() => file.stat());
          if (!stat.isFile() || stat.size > 4096) return yield* tooLarge;
          const bytes = yield* attempt(() => file.readFile());
          if (bytes.length > 4096) return yield* tooLarge;
          return yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            catch: () => tooLarge,
          });
        }),
      (file) => Effect.promise(() => file.close()),
    );
    token = text.trim();
    if (!token || /\s/u.test(token))
      return yield* serverError("The server token must be nonempty and contain no whitespace.");
  }
  const host = value("host", "TRANSCRIBER_SERVER_HOST") ?? "127.0.0.1";
  if (!isLoopbackHost(host) && Buffer.byteLength(token ?? "") < 32) {
    return yield* serverError(
      "Listening beyond localhost requires a token file containing at least 32 characters. Use HTTPS or a private encrypted network for remote connections.",
    );
  }
  const dataDirectory = yield* path("data-dir", "TRANSCRIBER_SERVER_DATA_DIR");
  const configuration: ServerConfiguration = {
    host,
    port,
    token,
    development,
    dataDirectory,
    inference: createInferenceConfiguration({
      speechHelper: yield* path("speech-helper", "TRANSCRIBER_ENGINE_PATH"),
      speechModel: yield* path("speech-model", "TRANSCRIBER_SPEECH_MODEL"),
      vadModel: yield* path("vad-model", "TRANSCRIBER_VAD_PATH"),
      proofHelper: yield* path("proof-helper", "TRANSCRIBER_TEXT_ENGINE_PATH"),
      proofModel: yield* path("proof-model", "TRANSCRIBER_TEXT_MODEL"),
    }),
  };
  return configuration;
});
