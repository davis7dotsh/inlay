import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { Deferred, Effect, Schema } from "effect";
import { attempt } from "../errors.ts";
import {
  InferenceError,
  awaitInference,
  checkCancellation,
  inferenceError,
  whileListening,
} from "./inference-error";
import { logError, logInfo, logWarn } from "../log";

export const HelperResponse = Schema.Struct({
  type: Schema.mutableKey(Schema.String),
  id: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  message: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  text: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  duration: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  elapsed: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  language: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  value: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  engineVersion: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  includedTerms: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  omittedTerms: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  tokenCount: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  tokenBudget: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
});
export type HelperResponse = typeof HelperResponse.Type;

export const HelperConfiguration = Schema.Struct({
  name: Schema.mutableKey(Schema.String),
  executable: Schema.mutableKey(Schema.String),
  arguments: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  requiredFiles: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  loadTimeout: Schema.mutableKey(Schema.Number),
  lineLimit: Schema.mutableKey(Schema.Number),
});
export type HelperConfiguration = typeof HelperConfiguration.Type;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function decodeResponse(line: Buffer): HelperResponse | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
  } catch {
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const response = value as Record<string, unknown>;
  if (typeof response.type !== "string") return;
  const strings = ["id", "message", "text", "language", "engineVersion"];
  const numbers = ["duration", "elapsed", "value"];
  const integers = ["tokenCount", "tokenBudget"];
  if (
    strings.some(
      (key) =>
        response[key] != null &&
        (typeof response[key] !== "string" || /[\uD800-\uDFFF]/u.test(response[key])),
    )
  )
    return;
  if (numbers.some((key) => response[key] != null && typeof response[key] !== "number")) return;
  if (integers.some((key) => response[key] != null && !Number.isSafeInteger(response[key]))) return;
  for (const key of ["includedTerms", "omittedTerms"]) {
    const terms = response[key];
    if (
      terms != null &&
      (!Array.isArray(terms) ||
        terms.some((term) => typeof term !== "string" || /[\uD800-\uDFFF]/u.test(term)))
    )
      return;
  }
  // JSON null is the same as an absent optional field in Swift's decoder.
  for (const key of Object.keys(response)) if (response[key] === null) delete response[key];
  return response as unknown as HelperResponse;
}

/** A warm, bounded JSON-lines subprocess. Only one request may be outstanding. */
export class HelperProcess {
  private child?: ChildProcessWithoutNullStreams | undefined;
  private generation = 0;
  private loaded = false;
  private engineVersion?: string | undefined;
  private loading?: Deferred.Deferred<void, InferenceError> | undefined;
  private ready?: ReturnType<typeof deferred<void>> | undefined;
  private result?: ReturnType<typeof deferred<HelperResponse>> | undefined;
  private operation?: symbol | undefined;
  private requestID?: string | undefined;
  private progress?: ((value: number) => void) | undefined;
  private timeout?: ReturnType<typeof setTimeout> | undefined;
  private readonly retiring = new Map<ChildProcessWithoutNullStreams, Promise<void>>();
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;

  constructor(private readonly configuration: HelperConfiguration) {}

  snapshot() {
    return {
      loaded: Boolean(
        this.loaded && this.child?.exitCode === null && this.child.signalCode === null,
      ),
      loading: this.loading !== undefined,
      busy: this.operation !== undefined,
      engineVersion: this.engineVersion,
    };
  }
  ensureLoaded(signal?: AbortSignal): Effect.Effect<void, InferenceError> {
    return Effect.gen({ self: this }, function* () {
      yield* checkCancellation(signal);
      if (this.snapshot().loaded) return;
      if (!this.loading) {
        // The start runs on its own fiber, shared by every caller that waits for this load.
        const started = Deferred.makeUnsafe<void, InferenceError>();
        this.loading = started;
        yield* this.start().pipe(
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(started, exit)),
          // A reset or replacement must not be undone by an old task's finalizer.
          Effect.ensuring(
            Effect.sync(() => {
              if (this.loading === started) this.loading = undefined;
            }),
          ),
          Effect.forkDetach,
        );
      }
      const loading = this.loading;
      const cancel = () => {
        if (this.loading === loading) this.reset(inferenceError("cancelled"));
      };
      yield* whileListening(
        signal,
        cancel,
        Deferred.await(loading).pipe(Effect.andThen(checkCancellation(signal))),
      );
    });
  }
  request(
    payload: object,
    id: string,
    timeout: number,
    onProgress?: (value: number) => void,
    signal?: AbortSignal,
  ): Effect.Effect<HelperResponse, InferenceError> {
    return Effect.gen({ self: this }, function* () {
      yield* checkCancellation(signal);
      if (this.operation) return yield* inferenceError("busy");
      const line = JSON.stringify(payload) + "\n";
      const operation = Symbol();
      this.operation = operation;
      const cancel = () => {
        if (this.operation === operation) this.reset(inferenceError("cancelled"));
      };
      const send = Effect.gen({ self: this }, function* () {
        yield* this.ensureLoaded(signal);
        yield* checkCancellation(signal);
        const child = this.child;
        if (this.operation !== operation || !child || !this.snapshot().loaded)
          return yield* inferenceError("cancelled");
        const result = deferred<HelperResponse>();
        this.result = result;
        this.requestID = id;
        this.progress = onProgress;
        const current = this.generation;
        this.setTimeout(timeout, `${this.configuration.name} inference timed out.`);
        child.stdin.write(line, (error) => {
          if (error)
            this.transportFailed(current, `Could not write to ${this.configuration.name}.`);
        });
        return yield* awaitInference(() => result.promise);
      });
      return yield* whileListening(signal, cancel, send).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (this.operation === operation) this.operation = undefined;
          }),
        ),
      );
    });
  }

  /** Cancellation preserves helpers that are idle and warm. */
  cancel() {
    if (this.operation || this.loading || this.ready) this.reset(inferenceError("cancelled"));
  }

  /** Evicts a protocol-corrupt helper without blocking on its exit. */
  discard(error: InferenceError) {
    this.reset(error);
  }

  private stderrSnapshot() {
    return new TextDecoder().decode(Buffer.concat(this.stderrChunks).subarray(-4096));
  }
  shutdown(): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.reset(inferenceError("cancelled"));
      // Children retired by previous cancellation or protocol errors still belong
      // to this supervisor and must exit before the server releases its archive.
      const exits = [...this.retiring.values()];
      // The exit promises only resolve; a retired child always ends, by SIGKILL at the latest.
      return awaitInference(() => Promise.all(exits)).pipe(Effect.ignore);
    });
  }
  /// Check the assets, launch the helper and wait for its ready event.
  private start(): Effect.Effect<void, InferenceError> {
    return Effect.gen({ self: this }, function* () {
      const configuration = this.configuration;
      const startingGeneration = this.generation;
      yield* attempt(() => access(configuration.executable, constants.X_OK)).pipe(
        Effect.mapError(() =>
          inferenceError(
            "unavailable",
            `${configuration.name} executable is missing: ${configuration.executable}`,
          ),
        ),
      );
      yield* attempt(() =>
        Promise.all(configuration.requiredFiles.map((file) => access(file, constants.R_OK))),
      ).pipe(
        Effect.mapError(() =>
          inferenceError(
            "unavailable",
            `${configuration.name} model files are missing or unreadable.`,
          ),
        ),
      );
      // Asset checks are asynchronous. A cancelled or replaced start cannot launch.
      if (this.generation !== startingGeneration) return yield* inferenceError("cancelled");
      const ready = this.launch();
      return yield* awaitInference(() => ready);
    });
  }

  /// Spawn the helper and wire its streams. The Promise settles on its ready event, or rejects
  /// with the InferenceError of the reset that ends it.
  private launch(): Promise<void> {
    const configuration = this.configuration;
    const current = ++this.generation;
    this.loaded = false;
    this.engineVersion = undefined;
    const ready = deferred<void>();
    this.ready = ready;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(configuration.executable, configuration.arguments, {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      });
    } catch {
      this.reset(inferenceError("unavailable", `Could not launch ${configuration.name}.`));
      return ready.promise;
    }
    this.child = child;
    this.stderrChunks = [];
    this.stderrBytes = 0;
    logInfo("helper_spawned", { helper: configuration.name });
    let buffer = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.generation !== current) return;
      // Never append an arbitrarily large chunk before checking its lines.
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        const end = newline === -1 ? chunk.length : newline;
        if (buffer.length + end - offset > configuration.lineLimit) {
          this.transportFailed(current, "Native helper response exceeded its size limit.");
          return;
        }
        const piece = chunk.subarray(offset, end);
        const line = buffer.length ? Buffer.concat([buffer, piece]) : piece;
        if (newline === -1) {
          buffer = Buffer.from(line);
          return;
        }
        buffer = Buffer.alloc(0);
        this.receive(line, current);
        if (this.generation !== current) return;
        offset = newline + 1;
      }
    });
    child.stdout.on("error", () =>
      this.transportFailed(current, "Could not read native helper output."),
    );
    child.stdout.on("end", () => this.transportFailed(current, "Native helper closed its output."));
    child.stdin.on("error", () =>
      this.transportFailed(current, `Could not write to ${configuration.name}.`),
    );
    // Retain a bounded diagnostics tail in memory only; it is logged on
    // exit and never persisted. Workers suppress token-bearing debug output.
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.generation !== current) return;
      this.stderrChunks.push(Buffer.from(chunk));
      this.stderrBytes += chunk.length;
      while (this.stderrBytes > 65_536 && this.stderrChunks.length > 1)
        this.stderrBytes -= this.stderrChunks.shift()!.length;
    });
    child.stderr.on("error", () => {});
    child.on("error", () =>
      this.transportFailed(current, `Could not launch ${configuration.name}.`),
    );
    child.on("close", (code, signal) => {
      // A crash closes stdout first, so reset() has already moved past this child.
      // A planned retirement ends with SIGTERM, SIGKILL, or a clean exit.
      const unplanned = signal !== "SIGTERM" && signal !== "SIGKILL" && code !== 0;
      if (this.generation === current || unplanned)
        logError("helper_exited", undefined, {
          helper: configuration.name,
          exitCode: code,
          signal,
          stderrTail: this.stderrSnapshot(),
        });
      this.transportFailed(current, "Native helper closed its output.");
    });
    this.setTimeout(configuration.loadTimeout, `${configuration.name} model loading timed out.`);
    return ready.promise;
  }

  private receive(line: Buffer, current: number) {
    if (current !== this.generation) return;
    const response = decodeResponse(line);
    if (!response) {
      this.reset(
        inferenceError("invalidResponse", `${this.configuration.name} returned invalid JSON.`),
      );
      return;
    }
    switch (response.type) {
      case "ready": {
        if (!this.ready || this.loaded) return;
        const ready = this.ready;
        this.ready = undefined;
        this.clearTimeout();
        this.loaded = true;
        this.engineVersion = response.engineVersion;
        logInfo("helper_ready", {
          helper: this.configuration.name,
          engineVersion: response.engineVersion ?? null,
        });
        ready.resolve();
        break;
      }
      case "progress":
        if (
          response.id === this.requestID &&
          response.value !== undefined &&
          Number.isFinite(response.value)
        ) {
          this.progress?.(Math.min(1, Math.max(0, response.value)));
        }
        break;
      case "result": {
        if (response.id !== this.requestID || !this.result) return;
        const result = this.result;
        this.result = undefined;
        this.requestID = undefined;
        this.progress = undefined;
        this.clearTimeout();
        result.resolve(response);
        break;
      }
      case "error": {
        if (response.id !== undefined && response.id !== this.requestID) {
          logWarn("helper_error_unknown_id", { helper: this.configuration.name });
          return;
        }
        const failure = inferenceError(
          "unavailable",
          response.message ?? `${this.configuration.name} inference failed.`,
        );
        // A per-request failure rejects only that request; workers clear
        // their own per-request state, so the warm process survives.
        if (response.id === this.requestID && this.result) {
          const result = this.result;
          this.result = undefined;
          this.requestID = undefined;
          this.progress = undefined;
          this.clearTimeout();
          result.reject(failure);
          break;
        }
        if (this.loaded && !this.ready)
          logError("helper_unsolicited_error", failure, { helper: this.configuration.name });
        this.reset(failure);
        break;
      }
      default:
        this.reset(
          inferenceError(
            "invalidResponse",
            `${this.configuration.name} returned an unknown event.`,
          ),
        );
    }
  }

  private transportFailed(current: number, message: string) {
    if (this.generation === current) this.reset(inferenceError("unavailable", message));
  }

  private setTimeout(seconds: number, message: string) {
    this.clearTimeout();
    this.timeout = setTimeout(
      () => this.reset(inferenceError("timeout", message)),
      Math.max(0.001, seconds) * 1000,
    );
  }

  private clearTimeout() {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = undefined;
  }

  private reset(error: InferenceError) {
    ++this.generation;
    this.loaded = false;
    this.engineVersion = undefined;
    this.clearTimeout();
    const ready = this.ready;
    const result = this.result;
    this.ready = undefined;
    this.result = undefined;
    this.requestID = undefined;
    this.operation = undefined;
    this.progress = undefined;
    this.loading = undefined;
    const child = this.child;
    this.child = undefined;
    child?.stdin.destroy();
    if (child) this.retire(child);
    ready?.reject(error);
    result?.reject(error);
  }

  private retire(child: ChildProcessWithoutNullStreams) {
    if (this.retiring.has(child) || child.exitCode !== null || child.signalCode !== null) return;
    const exited = deferred<void>();
    this.retiring.set(child, exited.promise);
    const escalation = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 2000);
    const complete = () => {
      clearTimeout(escalation);
      child.removeListener("exit", complete);
      child.removeListener("close", complete);
      this.retiring.delete(child);
      exited.resolve();
    };
    // A failed spawn has no exit event; close also completes that retirement.
    child.once("exit", complete);
    child.once("close", complete);
    child.kill("SIGTERM");
  }
}
