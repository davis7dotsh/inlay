import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename } from "node:path";
import { Effect, Fiber, Schema } from "effect";
import { attempt } from "../errors.ts";
import { checkCancellation, inferenceError, InferenceError } from "./inference-error";

export const ModelPin = Schema.Struct({
  bytes: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  sha256: Schema.mutableKey(Schema.String),
});
export type ModelPin = typeof ModelPin.Type;

function fingerprint(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

function pinKey(pin: ModelPin) {
  return `${pin.bytes ?? ""}:${pin.sha256}`;
}

type Verified = { pin: string; fingerprint: string };

const pathFingerprint = Effect.fn("pathFingerprint")(function* (path: string) {
  const info = yield* attempt(() => lstat(path, { bigint: true }));
  if (!info.isFile())
    return yield* inferenceError(
      "unavailable",
      `The inference model must be a readable regular file: ${basename(path)}`,
    );
  return fingerprint(info);
});

/** Hashes in bounded chunks; caches bind to inode, size and nanosecond timestamps. */
export class ModelVerifier {
  private verified = new Map<string, Verified>();
  private generation = 0;
  private readonly hashes = new Set<Fiber.Fiber<Verified, InferenceError>>();
  private pending = new Map<
    string,
    {
      pin: string;
      controller: AbortController;
      fiber: Fiber.Fiber<Verified, InferenceError>;
      waiters: number;
    }
  >();

  isVerified(path: string, pin?: ModelPin): Effect.Effect<boolean> {
    if (!pin) return Effect.succeed(true);
    const entry = this.verified.get(path);
    if (!entry || entry.pin !== pinKey(pin)) return Effect.succeed(false);
    return pathFingerprint(path).pipe(
      Effect.map((current) => entry.fingerprint === current),
      Effect.orElseSucceed(() => false),
    );
  }

  verify(
    path: string,
    pin?: ModelPin,
    signal?: AbortSignal,
  ): Effect.Effect<string | undefined, InferenceError> {
    return Effect.gen({ self: this }, function* () {
      yield* checkCancellation(signal);
      if (!pin) return undefined;
      const generation = this.generation;
      const verified = yield* this.isVerified(path, pin);
      yield* checkCancellation(signal);
      if (generation !== this.generation) return yield* inferenceError("cancelled");
      if (verified) return pin.sha256;
      this.verified.delete(path);
      let operation = this.pending.get(path);
      if (operation?.controller.signal.aborted) {
        this.pending.delete(path);
        operation = undefined;
      }
      if (!operation) {
        const controller = new AbortController();
        // The hash runs on its own fiber, shared by every caller that waits for this path.
        const fiber = yield* Effect.forkDetach(this.hash(path, pin, controller.signal));
        const started = { pin: pinKey(pin), controller, fiber, waiters: 0 };
        operation = started;
        this.pending.set(path, started);
        this.hashes.add(fiber);
        fiber.addObserver(() => {
          this.hashes.delete(fiber);
          if (this.pending.get(path) === started) this.pending.delete(path);
        });
      }
      const pending = operation;
      if (pending.pin !== pinKey(pin))
        return yield* inferenceError("unavailable", "Model verification configuration changed.");
      ++pending.waiters;
      // A caller owns only its wait. Other consumers retain the shared hash.
      const wait = Effect.callback<Verified, InferenceError>((resume) => {
        const cancel = () => resume(Effect.fail(inferenceError("cancelled")));
        signal?.addEventListener("abort", cancel, { once: true });
        pending.controller.signal.addEventListener("abort", cancel, { once: true });
        const stop = pending.fiber.addObserver((exit) => resume(exit));
        if (signal?.aborted || pending.controller.signal.aborted) cancel();
        return Effect.sync(() => {
          stop();
          signal?.removeEventListener("abort", cancel);
          pending.controller.signal.removeEventListener("abort", cancel);
        });
      });
      return yield* Effect.gen({ self: this }, function* () {
        const result = yield* wait;
        yield* checkCancellation(signal);
        yield* checkCancellation(pending.controller.signal);
        if (generation !== this.generation) return yield* inferenceError("cancelled");
        if (result.pin !== pinKey(pin))
          return yield* inferenceError("unavailable", "Model verification configuration changed.");
        this.verified.set(path, result);
        return pin.sha256;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            --pending.waiters;
            if (pending.waiters === 0 && this.pending.get(path) === pending) {
              // Retire immediately so a new request cannot join an aborted operation.
              this.pending.delete(path);
              pending.controller.abort();
            }
          }),
        ),
      );
    });
  }

  cancel() {
    ++this.generation;
    for (const operation of this.pending.values()) operation.controller.abort();
    this.pending.clear();
  }

  shutdown(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const tasks = [...this.hashes];
      this.cancel();
      // Hash fibers close their descriptors before shutdown ends.
      return Fiber.awaitAll(tasks).pipe(Effect.asVoid);
    });
  }

  private hash(path: string, pin: ModelPin, signal: AbortSignal) {
    const unreadable = () =>
      inferenceError("unavailable", `Could not read inference model: ${basename(path)}`);
    return Effect.acquireUseRelease(
      attempt(() => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)),
      (handle) =>
        Effect.gen(function* () {
          yield* checkCancellation(signal);
          const info = yield* attempt(() => handle.stat({ bigint: true }));
          if (!info.isFile())
            return yield* inferenceError(
              "unavailable",
              "The inference model must be a regular file.",
            );
          const before = fingerprint(info);
          if (pin.bytes !== undefined && info.size !== BigInt(pin.bytes)) {
            return yield* inferenceError(
              "unavailable",
              `The ${basename(path)} model has an incorrect size; install the pinned model.`,
            );
          }
          const digest = createHash("sha256");
          const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
          let total = 0n;
          while (true) {
            yield* checkCancellation(signal);
            const { bytesRead } = yield* attempt(() => handle.read(buffer, 0, buffer.length, null));
            yield* checkCancellation(signal);
            if (bytesRead === 0) break;
            total += BigInt(bytesRead);
            if (total > info.size)
              return yield* inferenceError(
                "unavailable",
                "The model changed during integrity verification.",
              );
            digest.update(buffer.subarray(0, bytesRead));
          }
          const after = yield* attempt(() => handle.stat({ bigint: true }));
          if (
            total !== info.size ||
            fingerprint(after) !== before ||
            (yield* pathFingerprint(path)) !== before
          ) {
            return yield* inferenceError(
              "unavailable",
              "The model changed during integrity verification.",
            );
          }
          yield* checkCancellation(signal);
          if (digest.digest("hex") !== pin.sha256) {
            return yield* inferenceError(
              "unavailable",
              `The ${basename(path)} model failed SHA-256 verification; install the pinned model.`,
            );
          }
          const verified: Verified = { pin: pinKey(pin), fingerprint: before };
          return verified;
        }),
      (handle) => Effect.promise(() => handle.close()),
    ).pipe(
      // Any failure that is not already an InferenceError reads as an unreadable model.
      Effect.mapError((error) => (error instanceof InferenceError ? error : unreadable())),
    );
  }
}
