// The one runner of each Hub program (main, tokens-cli, backup, export, nas-status).
import { BunRuntime } from "@effect/platform-bun";
import { Cause, Effect, Exit } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";

/// A program that finishes with a number exits with that code. A program stopped by SIGINT or
/// SIGTERM exits with interruptExitCode when it is set. Any other end is runMain's default: 0 on
/// success, 1 on a failure, which the runner reports on stderr.
export const runCli = <A, E>(
  program: Effect.Effect<A, E>,
  options: { readonly interruptExitCode?: number } = {},
) => {
  const teardown: Teardown = (exit, onExit) => {
    if (Exit.isSuccess(exit) && typeof exit.value === "number") return onExit(exit.value);
    if (
      options.interruptExitCode !== undefined &&
      Exit.isFailure(exit) &&
      Cause.hasInterruptsOnly(exit.cause)
    )
      return onExit(options.interruptExitCode);
    return defaultTeardown(exit, onExit);
  };
  BunRuntime.runMain(
    program.pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.sync(() => process.stderr.write(`${Cause.pretty(cause)}\n`)),
      ),
    ),
    { teardown, disableErrorReporting: true },
  );
};
