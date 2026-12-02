import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import type { ModelHintUsage } from "../api";
import { HelperProcess, type HelperResponse } from "./helper-process";
import { Effect, Schema } from "effect";
import { attempt } from "../errors.ts";
import { checkCancellation, inferenceError, type InferenceError } from "./inference-error";
import { ModelVerifier, type ModelPin } from "./model-verification";
import { linuxProofModelPin, macProofManifestSHA256, speechModelPin } from "./model-pins";

export { InferenceError } from "./inference-error";

export const InferenceConfiguration = Schema.Struct({
  speechHelper: Schema.mutableKey(Schema.String),
  speechModel: Schema.mutableKey(Schema.String),
  vadModel: Schema.mutableKey(Schema.String),
  proofHelper: Schema.mutableKey(Schema.String),
  proofModel: Schema.mutableKey(Schema.String),
  threads: Schema.mutableKey(Schema.Number),
  speechLoadTimeout: Schema.mutableKey(Schema.Number),
  speechTimeout: Schema.mutableKey(Schema.Number),
  proofLoadTimeout: Schema.mutableKey(Schema.Number),
  proofTimeout: Schema.mutableKey(Schema.Number),
});
export type InferenceConfiguration = typeof InferenceConfiguration.Type;

// ConfigurationInput stays a TypeScript type: it intersects `Pick< InferenceConfiguration, "speechHelper" | "speechModel" | "vadModel" | "proofHelper" | "proofModel" >`, which is not a struct of this file.
type ConfigurationInput = Pick<
  InferenceConfiguration,
  "speechHelper" | "speechModel" | "vadModel" | "proofHelper" | "proofModel"
> &
  Partial<
    Omit<
      InferenceConfiguration,
      "speechHelper" | "speechModel" | "vadModel" | "proofHelper" | "proofModel"
    >
  >;

function deadline(value: number | undefined, fallback: number) {
  return value !== undefined && Number.isFinite(value) && value > 0 && value <= 3600
    ? value
    : fallback;
}

export function createInferenceConfiguration(input: ConfigurationInput): InferenceConfiguration {
  const threads = input.threads ?? Math.min(8, Math.max(2, Math.floor(availableParallelism() / 2)));
  return {
    ...input,
    threads: Number.isFinite(threads) ? Math.min(32, Math.max(1, Math.trunc(threads))) : 2,
    speechLoadTimeout: deadline(input.speechLoadTimeout, 120),
    speechTimeout: deadline(input.speechTimeout, 180),
    proofLoadTimeout: deadline(input.proofLoadTimeout, 30),
    proofTimeout: deadline(input.proofTimeout, 18),
  };
}

export const InferenceReadiness = Schema.Struct({
  available: Schema.mutableKey(Schema.Boolean),
  message: Schema.mutableKey(Schema.String),
  speechLoaded: Schema.mutableKey(Schema.Boolean),
  proofLoaded: Schema.mutableKey(Schema.Boolean),
});
export type InferenceReadiness = typeof InferenceReadiness.Type;

// SpeechInferenceResult stays a TypeScript type: it uses the imported type ModelHintUsage.
export interface SpeechInferenceResult {
  text: string;
  audioSeconds: number;
  processingSeconds: number;
  language: string;
  engineVersion?: string;
  modelSHA256?: string;
  hints?: ModelHintUsage;
}

export const ProofInferenceResult = Schema.Struct({
  text: Schema.mutableKey(Schema.String),
  processingSeconds: Schema.mutableKey(Schema.Number),
  engineVersion: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  modelSHA256: Schema.mutableKey(Schema.optionalKey(Schema.String)),
});
export type ProofInferenceResult = typeof ProofInferenceResult.Type;

export interface InferenceBackend {
  readiness(proofreadingEnabled?: boolean): Effect.Effect<InferenceReadiness>;
  /** `speech: false` leaves Whisper unloaded; it then loads on demand. */
  warmUp(
    proofreadingEnabled?: boolean,
    signal?: AbortSignal,
    options?: { speech: boolean },
  ): Effect.Effect<void, InferenceError>;
  /** Stops an idle Whisper helper; a busy or loading helper is left alone. */
  unloadSpeech(): Effect.Effect<void>;
  transcribe(
    audioPath: string,
    language: string,
    vocabularyTerms: string[],
    onProgress?: (value: number) => void,
    signal?: AbortSignal,
  ): Effect.Effect<SpeechInferenceResult, InferenceError>;
  correct(
    text: string,
    terms: string[],
    language: string,
    systemPrompt: string,
    signal?: AbortSignal,
  ): Effect.Effect<ProofInferenceResult, InferenceError>;
  cancel(): Effect.Effect<void>;
  shutdown(): Effect.Effect<void>;
}

function bytes(value: string) {
  return Buffer.byteLength(value, "utf8");
}

function validLanguage(language: string) {
  return language.length > 0 && bytes(language) <= 32 && !language.includes("\0");
}

function vocabularyDiagnostics(
  response: HelperResponse,
  terms: string[],
): Effect.Effect<ModelHintUsage | undefined, InferenceError> {
  const { includedTerms: included, omittedTerms: omitted, tokenCount, tokenBudget } = response;
  if (
    included === undefined &&
    omitted === undefined &&
    tokenCount === undefined &&
    tokenBudget === undefined
  )
    return Effect.succeed(undefined);
  if (
    included &&
    omitted &&
    tokenCount !== undefined &&
    tokenBudget !== undefined &&
    tokenCount >= 0 &&
    tokenBudget > 0 &&
    tokenCount <= tokenBudget &&
    included.length + omitted.length === terms.length
  ) {
    const includedSet = new Set(included);
    const omittedSet = new Set(omitted);
    const combined = new Set([...included, ...omitted]);
    if (
      included.every((term) => !omittedSet.has(term)) &&
      combined.size === terms.length &&
      terms.every((term) => combined.has(term)) &&
      JSON.stringify(included) === JSON.stringify(terms.filter((term) => includedSet.has(term))) &&
      JSON.stringify(omitted) === JSON.stringify(terms.filter((term) => omittedSet.has(term)))
    ) {
      return Effect.succeed({
        includedTerms: included,
        omittedTerms: omitted,
        tokenCount,
        tokenBudget,
      });
    }
  }
  return Effect.fail(
    inferenceError("invalidResponse", "Whisper returned invalid vocabulary diagnostics."),
  );
}

/** The helper executables own inference; the server owns paths, deadlines and pins. */
export class NativeInference implements InferenceBackend {
  private readonly configuration: InferenceConfiguration;
  private readonly speech: HelperProcess;
  private readonly proof: HelperProcess;
  private readonly verifier = new ModelVerifier();
  private readonly speechPin?: ModelPin | undefined;
  private readonly proofPin?: ModelPin | undefined;
  private readonly proofManifestSHA256?: string | undefined;

  constructor(configuration: ConfigurationInput) {
    this.configuration = createInferenceConfiguration(configuration);
    this.speechPin = speechModelPin;
    this.proofPin = process.platform === "darwin" ? undefined : linuxProofModelPin;
    this.proofManifestSHA256 = process.platform === "darwin" ? macProofManifestSHA256 : undefined;
    const config = this.configuration;
    this.speech = new HelperProcess({
      name: "Whisper",
      executable: config.speechHelper,
      arguments: [
        "--model",
        config.speechModel,
        "--vad-model",
        config.vadModel,
        "--threads",
        String(config.threads),
      ],
      requiredFiles: [config.speechModel, config.vadModel],
      loadTimeout: config.speechLoadTimeout,
      lineLimit: 1_048_576,
    });
    this.proof = new HelperProcess({
      name: "Qwen",
      executable: config.proofHelper,
      arguments: ["--model", config.proofModel, "--threads", String(config.threads)],
      requiredFiles: [config.proofModel],
      loadTimeout: config.proofLoadTimeout,
      lineLimit: 65_536,
    });
  }

  readiness(proofreadingEnabled = true): Effect.Effect<InferenceReadiness> {
    return Effect.gen({ self: this }, function* () {
      const config = this.configuration;
      const speechState = this.speech.snapshot();
      const proofState = this.proof.snapshot();
      const helpers = proofreadingEnabled
        ? [config.speechHelper, config.proofHelper]
        : [config.speechHelper];
      const models = [
        config.speechModel,
        config.vadModel,
        ...(proofreadingEnabled ? [config.proofModel] : []),
      ];
      let missing: string | undefined;
      for (const [paths, mode] of [
        [helpers, constants.X_OK],
        [models, constants.R_OK],
      ] as const) {
        for (const path of paths) {
          const accessible = yield* attempt(() => access(path, mode)).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!accessible) missing ??= path;
        }
      }
      const speechVerified = yield* this.verifier.isVerified(config.speechModel, this.speechPin);
      const proofFileVerified = yield* this.verifier.isVerified(config.proofModel, this.proofPin);
      const proofVerified = proofFileVerified && (!this.proofManifestSHA256 || proofState.loaded);
      const warm = speechState.loaded && (!proofreadingEnabled || proofState.loaded);
      return {
        available: !missing && speechVerified && (!proofreadingEnabled || proofVerified),
        message: missing
          ? `Missing or inaccessible inference asset: ${missing}`
          : !speechVerified || (proofreadingEnabled && !proofVerified)
            ? "Models need integrity verification."
            : warm
              ? "Models are warm and ready."
              : "Models need to warm up.",
        speechLoaded: speechState.loaded,
        proofLoaded: proofState.loaded,
      };
    });
  }

  warmUp(proofreadingEnabled = true, signal?: AbortSignal, options = { speech: true }) {
    return Effect.gen({ self: this }, function* () {
      if (options.speech) {
        yield* this.verifier.verify(this.configuration.speechModel, this.speechPin, signal);
        yield* this.speech.ensureLoaded(signal);
      }
      if (proofreadingEnabled) {
        yield* this.verifier.verify(this.configuration.proofModel, this.proofPin, signal);
        yield* this.proof.ensureLoaded(signal);
      }
    });
  }

  transcribe(
    audioPath: string,
    language: string,
    vocabularyTerms: string[],
    onProgress?: (value: number) => void,
    signal?: AbortSignal,
  ): Effect.Effect<SpeechInferenceResult, InferenceError> {
    return Effect.gen({ self: this }, function* () {
      yield* checkCancellation(signal);
      const readable = yield* attempt(() => access(audioPath, constants.R_OK)).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (
        !readable ||
        !validLanguage(language) ||
        vocabularyTerms.length > 8192 ||
        vocabularyTerms.some(
          (term) =>
            !term.length ||
            bytes(term) > 16_384 ||
            term !== term.trim() ||
            /[\p{Cc}\p{Cf}]/u.test(term),
        ) ||
        vocabularyTerms.reduce((total, term) => total + bytes(term), 0) > 384 * 1024
      ) {
        return yield* inferenceError(
          "invalidRequest",
          "Audio, language, or Whisper prompt is invalid.",
        );
      }
      if (new Set(vocabularyTerms).size !== vocabularyTerms.length)
        return yield* inferenceError("invalidRequest", "Whisper vocabulary terms must be unique.");
      const digest = yield* this.verifier.verify(
        this.configuration.speechModel,
        this.speechPin,
        signal,
      );
      const request = {
        type: "transcribe",
        id: randomUUID(),
        path: audioPath,
        language,
        vocabularyTerms,
      };
      if (bytes(JSON.stringify(request)) >= 1_048_576)
        return yield* inferenceError("invalidRequest", "The encoded vocabulary exceeds 1 MB.");
      // A long take needs more than the fixed deadline on a slow machine: allow real time
      // plus one minute. inference.wav is 16 kHz mono float32, 64,000 bytes per second.
      const audioSeconds =
        (yield* attempt(() => stat(audioPath)).pipe(
          Effect.mapError((error) =>
            inferenceError(
              "unavailable",
              error.cause instanceof Error ? error.cause.message : String(error.cause),
            ),
          ),
        )).size / 64_000;
      const response = yield* this.speech.request(
        request,
        request.id,
        Math.max(this.configuration.speechTimeout, audioSeconds + 60),
        onProgress,
        signal,
      );
      if (
        response.text === undefined ||
        bytes(response.text) > 256 * 1024 ||
        response.text.includes("\0") ||
        response.duration === undefined ||
        !Number.isFinite(response.duration) ||
        response.duration < 0 ||
        response.elapsed === undefined ||
        !Number.isFinite(response.elapsed) ||
        response.elapsed < 0 ||
        response.language === undefined ||
        !response.language.length ||
        bytes(response.language) > 32
      ) {
        this.speech.discard(
          inferenceError("invalidResponse", "Whisper returned an invalid transcript."),
        );
        return yield* inferenceError("invalidResponse", "Whisper returned an invalid transcript.");
      }
      const hints = yield* vocabularyDiagnostics(response, vocabularyTerms).pipe(
        Effect.tapError(() =>
          Effect.sync(() =>
            this.speech.discard(
              inferenceError("invalidResponse", "Whisper returned invalid vocabulary diagnostics."),
            ),
          ),
        ),
      );
      const state = this.speech.snapshot();
      const result: SpeechInferenceResult = {
        text: response.text,
        audioSeconds: response.duration,
        processingSeconds: response.elapsed,
        language: response.language,
        ...(state.engineVersion !== undefined ? { engineVersion: state.engineVersion } : {}),
        ...(digest !== undefined ? { modelSHA256: digest } : {}),
        ...(hints !== undefined ? { hints } : {}),
      };
      return result;
    });
  }

  correct(
    text: string,
    terms: string[],
    language: string,
    systemPrompt: string,
    signal?: AbortSignal,
  ): Effect.Effect<ProofInferenceResult, InferenceError> {
    return Effect.gen({ self: this }, function* () {
      yield* checkCancellation(signal);
      if (
        !text.trim().length ||
        bytes(text) > 24 * 1024 ||
        text.includes("\0") ||
        terms.length > 256 ||
        terms.some((term) => !term.length || bytes(term) > 256 || term.includes("\0")) ||
        terms.reduce((total, term) => total + bytes(term), 0) > 16_384 ||
        !validLanguage(language) ||
        !systemPrompt.trim().length ||
        bytes(systemPrompt) > 4096 ||
        systemPrompt.includes("\0")
      ) {
        return yield* inferenceError(
          "invalidRequest",
          "The transcript or dictionary exceeds the Qwen correction limit.",
        );
      }
      const request = { type: "correct", id: randomUUID(), text, terms, language, systemPrompt };
      if (bytes(JSON.stringify(request)) > 64 * 1024)
        return yield* inferenceError(
          "invalidRequest",
          "The encoded correction request exceeds 64 KB.",
        );
      const digest = yield* this.verifier.verify(
        this.configuration.proofModel,
        this.proofPin,
        signal,
      );
      const response = yield* this.proof.request(
        request,
        request.id,
        this.configuration.proofTimeout,
        undefined,
        signal,
      );
      if (
        response.text === undefined ||
        !response.text.length ||
        bytes(response.text) > 24 * 1024 ||
        response.text.includes("\0") ||
        response.elapsed === undefined ||
        !Number.isFinite(response.elapsed) ||
        response.elapsed < 0
      ) {
        this.proof.discard(
          inferenceError("invalidResponse", "Qwen returned an invalid correction."),
        );
        return yield* inferenceError("invalidResponse", "Qwen returned an invalid correction.");
      }
      const state = this.proof.snapshot();
      const modelSHA256 = digest ?? this.proofManifestSHA256;
      const result: ProofInferenceResult = {
        text: response.text,
        processingSeconds: response.elapsed,
        ...(state.engineVersion !== undefined ? { engineVersion: state.engineVersion } : {}),
        ...(modelSHA256 !== undefined ? { modelSHA256 } : {}),
      };
      return result;
    });
  }

  unloadSpeech() {
    return Effect.suspend(() => {
      const state = this.speech.snapshot();
      if (state.busy || state.loading) return Effect.void;
      return this.speech.shutdown();
    });
  }

  cancel() {
    return Effect.sync(() => {
      this.verifier.cancel();
      this.speech.cancel();
      this.proof.cancel();
    });
  }

  shutdown() {
    return Effect.all([this.verifier.shutdown(), this.speech.shutdown(), this.proof.shutdown()], {
      concurrency: "unbounded",
      discard: true,
    });
  }
}
