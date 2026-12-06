import { BunRuntime } from "@effect/platform-bun";
import { Cause, Console, Effect, Exit } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";
import { acquireDataDirectoryLock } from "./data-lock.ts";
import {
  isLoopbackHost,
  parseConfiguration,
  usage,
  type ServerConfiguration,
} from "./configuration.ts";
import { attempt, errorOf } from "./errors.ts";
import { createHTTPServer } from "./http-server.ts";
import { GenerationService, defaultProofreadingPrompt } from "./generation-service.ts";
import { logError, logInfo, logWarn } from "./log.ts";
import { NativeInference } from "./inference/native-inference.ts";
import { logDeepgramStatus } from "./inference/deepgram.ts";
import { ServerVersion } from "./version.ts";

/**
 * Lock the data directory, open the archive and listen. Everything started here is stopped when
 * the caller's scope closes: the service shuts down, then the listener closes, then the lock is
 * released.
 */
export const startServer = Effect.fn("startServer")(function* (configuration: ServerConfiguration) {
  yield* acquireDataDirectoryLock(configuration.dataDirectory);
  const serverVersion = yield* ServerVersion;
  const service = yield* Effect.acquireRelease(
    GenerationService.open(
      {
        dataDirectory: configuration.dataDirectory,
        development: configuration.development,
        serverVersion,
      },
      new NativeInference(configuration.inference),
    ),
    (service) =>
      service
        .shutdown()
        .pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => logError("server_shutdown_failed", errorOf(cause))),
          ),
        ),
  );
  const app = createHTTPServer(service, configuration.token);
  yield* service.start();
  const address = yield* Effect.acquireRelease(
    attempt(() => app.listen({ host: configuration.host, port: configuration.port })),
    () => Effect.promise(() => app.close()),
  );
  if (!isLoopbackHost(configuration.host))
    logWarn("plain_http_non_loopback", {
      host: configuration.host,
      message:
        "Plain HTTP on a non-loopback bind leaves tokens, audio, and transcripts unencrypted. Use a Tailscale address or an HTTPS reverse proxy.",
    });
  return { app, service, address };
});

/** The server's one runner: it serves until SIGINT or SIGTERM, then stops everything in order. */
const program = Effect.gen(function* () {
  if (process.argv.includes("--help") || process.argv.includes("-h"))
    return yield* Console.log(usage);
  if (process.argv.includes("--print-default-proofreading-prompt"))
    return yield* Console.log(defaultProofreadingPrompt);
  yield* logDeepgramStatus;
  const server = yield* startServer(yield* parseConfiguration());
  logInfo("server_listening", { address: server.address });
  return yield* Effect.never;
}).pipe(
  Effect.scoped,
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.sync(() => logError("server_start_failed", errorOf(cause))),
  ),
);

/** A stop by signal exits 0 once everything has stopped; a failure exits 1. */
const teardown: Teardown = (exit, onExit) =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
    ? onExit(0)
    : defaultTeardown(exit, onExit);

if (import.meta.main) BunRuntime.runMain(program, { teardown, disableErrorReporting: true });
