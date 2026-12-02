import { Data, Effect, Schema } from "effect";

export const InferenceErrorCode = Schema.Literals([
  "unavailable",
  "invalidRequest",
  "invalidResponse",
  "timeout",
  "cancelled",
  "busy",
]);
export type InferenceErrorCode = typeof InferenceErrorCode.Type;

/// A failed, refused or cancelled inference step. The code is what callers branch on.
export class InferenceError extends Data.TaggedError("InferenceError")<{
  readonly code: InferenceErrorCode;
  readonly message: string;
}> {}

/// An InferenceError; cancelled and busy have a default message.
export const inferenceError = (
  code: InferenceErrorCode,
  message = code === "cancelled"
    ? "Inference cancelled."
    : "The inference engine is already processing a request.",
) => new InferenceError({ code, message });

/// Fails with a cancelled InferenceError when the signal has aborted.
export const checkCancellation = (signal?: AbortSignal): Effect.Effect<void, InferenceError> =>
  Effect.suspend(() => (signal?.aborted ? Effect.fail(inferenceError("cancelled")) : Effect.void));

/// Wait for a Promise that rejects only with an InferenceError, such as a helper's ready or result
/// deferred. Any other rejection becomes an unavailable InferenceError with its message.
export const awaitInference = <A>(promise: () => Promise<A>) =>
  Effect.tryPromise({
    try: promise,
    catch: (error) =>
      error instanceof InferenceError
        ? error
        : inferenceError("unavailable", error instanceof Error ? error.message : String(error)),
  });

/// Run an Effect with an abort listener on the signal for its whole run. The listener is removed
/// when the Effect ends, however it ends.
export const whileListening = <A, E>(
  signal: AbortSignal | undefined,
  onAbort: () => void,
  effect: Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => signal?.addEventListener("abort", onAbort, { once: true })),
    () => effect,
    () => Effect.sync(() => signal?.removeEventListener("abort", onAbort)),
  );
