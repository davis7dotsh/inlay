import { Data, Effect } from "effect";
import type { VerifiedTextRepair } from "../api.ts";
import { serviceError, type ServiceError } from "../errors.ts";
import { checkCancellation, type InferenceError } from "../inference/inference-error.ts";

/// The correction worker failed, timed out, was cancelled or returned invalid output.
export class CorrectionError extends Data.TaggedError("CorrectionError")<{
  readonly message: string;
}> {}

// Evaluation stays a TypeScript type: validEvaluation checks the worker's message into it.
interface Evaluation {
  rejectionReason?: string;
  verifiedRepairs: VerifiedTextRepair[];
}
const validEvaluation = (value: unknown): value is Evaluation =>
  typeof value === "object" &&
  value !== null &&
  "verifiedRepairs" in value &&
  Array.isArray(value.verifiedRepairs) &&
  (!("rejectionReason" in value) ||
    value.rejectionReason === undefined ||
    typeof value.rejectionReason === "string");

/** Release the HTTP event loop while the bounded alignment policy runs. */
export const evaluateCorrectionInWorker = (
  original: string,
  candidate: string,
  preferredTerms: string[],
  signal?: AbortSignal,
): Effect.Effect<Evaluation, CorrectionError | ServiceError | InferenceError> =>
  Effect.gen(function* () {
    yield* checkCancellation(signal);
    if (
      Buffer.byteLength(original) > 131_072 ||
      Buffer.byteLength(candidate) > 131_072 ||
      preferredTerms.length > 500 ||
      preferredTerms.some((term) => Buffer.byteLength(term) > 16_384)
    )
      return yield* serviceError(
        400,
        "correction_limit",
        "The correction evaluation exceeded its limits.",
      );
    const worker = yield* Effect.try({
      try: () =>
        new Worker(
          new URL(
            Bun.isStandaloneExecutable ? "./domain/correction-worker.ts" : "./correction-worker.ts",
            import.meta.url,
          ).href,
        ),
      catch: () => new CorrectionError({ message: "Correction evaluation is unavailable." }),
    });
    return yield* Effect.callback<Evaluation, CorrectionError>((resume) => {
      let finished = false;
      const finish = (result: Evaluation | undefined, message?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        worker.terminate();
        resume(
          result
            ? Effect.succeed(result)
            : Effect.fail(
                new CorrectionError({ message: message ?? "Correction evaluation failed." }),
              ),
        );
      };
      const abort = () => finish(undefined, "Recording cancelled.");
      const timer = setTimeout(() => finish(undefined, "Correction evaluation timed out."), 10_000);
      signal?.addEventListener("abort", abort, { once: true });
      worker.onmessage = (event) =>
        validEvaluation(event.data)
          ? finish(event.data)
          : finish(undefined, "Correction evaluation returned invalid output.");
      worker.onerror = () => finish(undefined, "Correction evaluation failed.");
      worker.postMessage({ original, candidate, preferredTerms });
      // An interrupted wait ends the worker too.
      return Effect.sync(() => finish(undefined, "Recording cancelled."));
    });
  });
