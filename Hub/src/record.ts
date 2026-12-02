// The body of POST /v1/records, and its parse into the rows of the transcripts database.
// The client maps a Transcriber archive record (metadata.json, raw.txt, clean.txt, the last
// source_versions/<sha>.json) the way importer.py transcriber_rows does, and sends the fields that
// mapping fills. The hub derives the IDs, the created_at values and the settings JSON itself, so the
// import of a take and a later sync of the same take write the same rows.
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { httpError, type HttpError } from "./errors.ts";
import { cleanupId, pythonJson, stamp, transcriptionId } from "./ids.ts";

// Sha256, RecordingId and DeviceId stay branded TypeScript types: parseSha, parseRecordingId and the
// token table make them, so no Schema decodes them.
export type Sha256 = string & { readonly __brand: "Sha256" };
export type RecordingId = string & { readonly __brand: "RecordingId" };
export type DeviceId = string & { readonly __brand: "DeviceId" };

/// The wire shape. Each field names its source in the archive record.
export const RecordPost = Schema.Struct({
  recording: Schema.mutableKey(
    Schema.Struct({
      recording_id: Schema.mutableKey(Schema.String),
      recorded_at: Schema.mutableKey(Schema.String),
      device_id: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
      mode: Schema.mutableKey(Schema.NullOr(Schema.String)),
      status: Schema.mutableKey(Schema.String),
      language: Schema.mutableKey(Schema.NullOr(Schema.String)),
      app: Schema.mutableKey(Schema.NullOr(Schema.String)),
      duration_seconds: Schema.mutableKey(Schema.NullOr(Schema.Number)),
    }),
  ),
  // null when raw.txt and clean.txt are both empty (a cancelled take)
  transcription: Schema.mutableKey(
    Schema.NullOr(
      Schema.Struct({
        provider: Schema.mutableKey(Schema.String),
        model: Schema.mutableKey(Schema.String),
        model_version: Schema.mutableKey(Schema.NullOr(Schema.String)),
        settings: Schema.mutableKey(
          Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)),
        ),
        processing_seconds: Schema.mutableKey(Schema.NullOr(Schema.Number)),
        detected_language: Schema.mutableKey(Schema.NullOr(Schema.String)),
        text: Schema.mutableKey(Schema.String),
      }),
    ),
  ),
  // null when clean.txt is empty
  cleanup: Schema.mutableKey(
    Schema.NullOr(
      Schema.Struct({
        engine: Schema.mutableKey(Schema.String),
        engine_version: Schema.mutableKey(Schema.NullOr(Schema.String)),
        model: Schema.mutableKey(Schema.String),
        model_sha256: Schema.mutableKey(Schema.NullOr(Schema.String)),
        prompt_sha256: Schema.mutableKey(Schema.NullOr(Schema.String)),
        status: Schema.mutableKey(Schema.NullOr(Schema.String)),
        text: Schema.mutableKey(Schema.String),
      }),
    ),
  ),
  // null for a take with no audio
  audio: Schema.mutableKey(
    Schema.NullOr(
      Schema.Struct({
        sha256: Schema.mutableKey(Schema.String),
        source_sha256: Schema.mutableKey(Schema.String),
        source_bytes: Schema.mutableKey(Schema.NullOr(Schema.Number)),
        sample_rate: Schema.mutableKey(Schema.NullOr(Schema.Number)),
        frame_count: Schema.mutableKey(Schema.NullOr(Schema.Number)),
        flac_base64: Schema.mutableKey(Schema.String),
      }),
    ),
  ),
});
export type RecordPost = typeof RecordPost.Type;

/// The rows parseRecordPost makes. They never cross a wire, so they stay a TypeScript type.
export type Rows = {
  recording: {
    recording_id: RecordingId;
    recorded_at: string | null;
    device_id: DeviceId;
    mode: string | null;
    status: string;
    language: string | null;
    app: string | null;
    duration_seconds: number | null;
    audio_sha256: Sha256 | null;
  };
  audio: null | {
    sha256: Sha256;
    source_sha256: Sha256;
    bytes: number;
    source_bytes: number | null;
    sample_rate: number | null;
    frame_count: number | null;
    nas_path: string;
    flac: Uint8Array;
  };
  transcription: null | {
    transcription_id: string;
    recording_id: RecordingId;
    provider: string;
    model: string;
    model_version: string | null;
    settings: string;
    created_at: string | null;
    processing_seconds: number | null;
    detected_language: string | null;
    text: string;
  };
  cleanup: null | {
    cleanup_id: string;
    transcription_id: string;
    recording_id: RecordingId;
    engine: string;
    engine_version: string | null;
    model: string;
    model_sha256: string | null;
    prompt_sha256: string | null;
    created_at: string | null;
    status: string | null;
    text: string;
  };
};

export const sha256Hex = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex") as Sha256;

export const artifactPath = (sha: Sha256) => `artifacts/${sha.slice(0, 2)}/${sha}.flac`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;

const bad = (message: string) => httpError(400, "bad_record", message);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

type Field<A> = Effect.Effect<A, HttpError>;
const ok = Effect.succeed;
const refuse = (message: string) => Effect.fail(bad(message));

function obj(parent: Obj, key: string): Field<Obj> {
  const v = parent[key];
  return isObj(v) ? ok(v) : refuse(`${key} must be an object`);
}
function objOrNull(parent: Obj, key: string): Field<Obj | null> {
  const v = parent[key];
  if (v === null || v === undefined) return ok(null);
  return isObj(v) ? ok(v) : refuse(`${key} must be an object or null`);
}
function str(o: Obj, key: string): Field<string> {
  const v = o[key];
  return typeof v === "string" ? ok(v) : refuse(`${key} must be a string`);
}
function strOrNull(o: Obj, key: string): Field<string | null> {
  const v = o[key];
  if (v === null || v === undefined) return ok(null);
  return typeof v === "string" ? ok(v) : refuse(`${key} must be a string or null`);
}
function numOrNull(o: Obj, key: string): Field<number | null> {
  const v = o[key];
  if (v === null || v === undefined) return ok(null);
  return typeof v === "number" && Number.isFinite(v)
    ? ok(v)
    : refuse(`${key} must be a number or null`);
}
const intOrNull = (o: Obj, key: string): Field<number | null> =>
  numOrNull(o, key).pipe(
    Effect.flatMap((v) =>
      v !== null && (!Number.isSafeInteger(v) || v < 0)
        ? refuse(`${key} must be a whole number or null`)
        : ok(v),
    ),
  );

export function parseSha(value: unknown, field: string): Field<Sha256> {
  return typeof value === "string" && SHA.test(value)
    ? ok(value as Sha256)
    : refuse(`${field} must be 64 lowercase hex digits`);
}

export function parseRecordingId(value: string): Field<RecordingId> {
  const id = value.toLowerCase();
  return UUID.test(id) ? ok(id as RecordingId) : refuse("recording_id must be a UUID");
}

const stampOrBad = (value: string) =>
  stamp(value).pipe(Effect.mapError((error) => bad(`recorded_at: ${error.message}`)));

/// A mono FLAC begins with "fLaC" and a STREAMINFO block whose channel field is 0 (1 channel).
function isMonoFlac(bytes: Uint8Array): boolean {
  if (bytes.length < 42) return false;
  if (bytes[0] !== 0x66 || bytes[1] !== 0x4c || bytes[2] !== 0x61 || bytes[3] !== 0x43)
    return false;
  if ((bytes[4]! & 0x7f) !== 0) return false; // the first metadata block must be STREAMINFO
  return ((bytes[8 + 12]! >> 1) & 0x07) === 0;
}

/// Parse the posted body into rows for the device the token names. Fails with HttpError 400 for a
/// malformed body or FLAC bytes that do not hash to the claimed SHA-256, and 403 when the body
/// names another device. Nothing is written before this returns.
export const parseRecordPost = Effect.fn("parseRecordPost")(function* (
  body: unknown,
  device: DeviceId,
) {
  if (!isObj(body)) return yield* refuse("the body must be a JSON object");
  const r = yield* obj(body, "recording");
  const named = yield* strOrNull(r, "device_id");
  if (named !== null && named.toLowerCase() !== device.toLowerCase())
    return yield* httpError(
      403,
      "device_mismatch",
      "the record names another device than the token",
    );
  const recordingId = yield* parseRecordingId(yield* str(r, "recording_id"));
  const at = yield* stampOrBad(yield* str(r, "recorded_at"));

  const a = yield* objOrNull(body, "audio");
  let audio: Rows["audio"] = null;
  if (a) {
    const claimed = yield* parseSha(a.sha256, "audio.sha256");
    const encoded = yield* str(a, "flac_base64");
    // Decode, then require the canonical re-encode to give back the same text. No regex: Bun's
    // regex engine stops matching a base64 pattern past about 8 MB of text (a 75 s take).
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.toString("base64") !== encoded)
      return yield* refuse("audio.flac_base64 must be base64");
    const flac = new Uint8Array(decoded);
    if (sha256Hex(flac) !== claimed)
      return yield* httpError(400, "bad_hash", "the FLAC bytes do not hash to audio.sha256");
    if (!isMonoFlac(flac)) return yield* refuse("the audio must be a mono FLAC");
    audio = {
      sha256: claimed,
      source_sha256: yield* parseSha(a.source_sha256, "audio.source_sha256"),
      bytes: flac.length,
      source_bytes: yield* intOrNull(a, "source_bytes"),
      sample_rate: yield* intOrNull(a, "sample_rate"),
      frame_count: yield* intOrNull(a, "frame_count"),
      nas_path: artifactPath(claimed),
      flac,
    };
  }

  const t = yield* objOrNull(body, "transcription");
  const c = yield* objOrNull(body, "cleanup");
  if (c && !t) return yield* refuse("a cleanup needs a transcription");
  let transcription: Rows["transcription"] = null;
  let cleanup: Rows["cleanup"] = null;
  if (t) {
    const provider = yield* str(t, "provider");
    const model = yield* str(t, "model");
    const tid = transcriptionId(recordingId, provider, model, at);
    const settings = yield* pythonJson(yield* obj(t, "settings")).pipe(
      Effect.mapError(() => bad("transcription.settings must be JSON")),
    );
    transcription = {
      transcription_id: tid,
      recording_id: recordingId,
      provider,
      model,
      model_version: yield* strOrNull(t, "model_version"),
      settings,
      created_at: at,
      processing_seconds: yield* numOrNull(t, "processing_seconds"),
      detected_language: yield* strOrNull(t, "detected_language"),
      text: yield* str(t, "text"),
    };
    if (c) {
      const promptSha = yield* strOrNull(c, "prompt_sha256");
      const modelSha = yield* strOrNull(c, "model_sha256");
      cleanup = {
        cleanup_id: cleanupId(tid),
        transcription_id: tid,
        recording_id: recordingId,
        engine: yield* str(c, "engine"),
        engine_version: yield* strOrNull(c, "engine_version"),
        model: yield* str(c, "model"),
        model_sha256: modelSha,
        prompt_sha256:
          promptSha === null ? null : yield* parseSha(promptSha, "cleanup.prompt_sha256"),
        created_at: at,
        status: yield* strOrNull(c, "status"),
        text: yield* str(c, "text"),
      };
    }
  }

  const rows: Rows = {
    recording: {
      recording_id: recordingId,
      recorded_at: at,
      device_id: device,
      mode: yield* strOrNull(r, "mode"),
      status: yield* str(r, "status"),
      language: yield* strOrNull(r, "language"),
      app: yield* strOrNull(r, "app"),
      duration_seconds: yield* numOrNull(r, "duration_seconds"),
      audio_sha256: audio?.sha256 ?? null,
    },
    audio,
    transcription,
    cleanup,
  };
  return rows;
});

/// What the hub confirms, and what the client sends back to reconfirm before a delete.
export type Confirm = {
  recording_id: RecordingId;
  flac_sha256: Sha256 | null;
  text_sha256: { raw: Sha256 | null; clean: Sha256 | null };
};

/// source_sha256, when sent, is the SHA-256 of the client's WAV now. The reconfirm then also checks
/// that the stored FLAC was made from that WAV (null: the client holds no audio).
export type Held = Omit<Confirm, "recording_id"> & { source_sha256?: Sha256 | null };

export const parseHeld = Effect.fn("parseHeld")(function* (
  body: unknown,
  recordingId: RecordingId,
) {
  if (!isObj(body)) return yield* refuse("the body must be a JSON object");
  if (body.recording_id !== undefined && body.recording_id !== recordingId)
    return yield* refuse("recording_id in the body differs from the path");
  const texts = yield* obj(body, "text_sha256");
  const shaOrNull = (v: unknown, f: string): Field<Sha256 | null> =>
    v === null || v === undefined ? ok(null) : parseSha(v, f);
  const held: Held = {
    flac_sha256: yield* shaOrNull(body.flac_sha256, "flac_sha256"),
    text_sha256: {
      raw: yield* shaOrNull(texts.raw, "text_sha256.raw"),
      clean: yield* shaOrNull(texts.clean, "text_sha256.clean"),
    },
    ...("source_sha256" in body
      ? { source_sha256: yield* shaOrNull(body.source_sha256, "source_sha256") }
      : {}),
  };
  return held;
});
