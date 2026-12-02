// Read one archive record into the hub's post body, the way importer.py maps it, so a sync and the
// import write the same rows: a Transcriber record (~/Transcripts/records/transcriber/<id>/, as
// transcriber_rows) or a Wispr Flow record (~/Transcripts/records/wispr-flow/<id>/, as wispr_rows).
// It only reads the archive. It never writes, moves or deletes a file there.
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Effect, Schema } from "effect";
import { attempt, codeOf, jobError, type JobError } from "../../../Hub/src/errors.ts";
import { NS, stamp, uuid5 } from "../../../Hub/src/ids.ts";
import { parseSha, sha256Hex, type RecordPost, type Sha256 } from "../../../Hub/src/record.ts";

const Obj = Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown));
type Obj = typeof Obj.Type;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const o = (v: unknown): Obj => (isObj(v) ? v : {});

/// Field readers that refuse a wrong type, so a malformed metadata.json fails its record here.
type Field<A> = Effect.Effect<A, JobError>;
function str(from: Obj, key: string): Field<string> {
  const v = from[key];
  return typeof v === "string"
    ? Effect.succeed(v)
    : Effect.fail(jobError(`${key} must be a string`));
}
function strOrNull(from: Obj, key: string): Field<string | null> {
  const v = from[key];
  if (v === null || v === undefined) return Effect.succeed(null);
  return typeof v === "string"
    ? Effect.succeed(v)
    : Effect.fail(jobError(`${key} must be a string or null`));
}
function numOrNull(from: Obj, key: string): Field<number | null> {
  const v = from[key];
  if (v === null || v === undefined) return Effect.succeed(null);
  return typeof v === "number"
    ? Effect.succeed(v)
    : Effect.fail(jobError(`${key} must be a number or null`));
}
/// Python's `x.get(key) or fallback`.
const strOr = (from: Obj, key: string, fallback: string) =>
  strOrNull(from, key).pipe(Effect.map((v) => v || fallback));

/// A file of the record folder, as text. A missing or unreadable file fails with an IoError.
const readText = (path: string) => attempt(() => readFile(path, "utf8"));
/// metadata.json or a source version, parsed. Text that is not JSON fails with the parse message.
const readJson = (path: string) =>
  readText(path).pipe(
    Effect.flatMap((text) =>
      Effect.try({
        try: (): unknown => JSON.parse(text),
        catch: (e) => jobError(e instanceof Error ? e.message : String(e)),
      }),
    ),
  );

/// The WAV the record's audio comes from, as metadata.json lists it: the "original-audio" artifact
/// of a Transcriber record (not its "audio" inference WAV), the "audio" artifact of a Wispr Flow one.
// SourceWav stays a TypeScript type: it uses the imported type Sha256.
export type SourceWav = { path: string; sha256: Sha256; bytes: number | null };

// TextSha256 stays a TypeScript type: it uses the imported type Sha256.
export type TextSha256 = { raw: Sha256 | null; clean: Sha256 | null };

/// One archive record: the post body without its audio, and what the confirm must hold.
// ArchiveRecord stays a TypeScript type: it uses the generic type `Omit<RecordPost, "audio">`.
export type ArchiveRecord = {
  dir: string;
  recordingId: string; // lowercase
  recordedAt: string | null; // stamp() form; null for a Wispr Flow row without a timestamp
  post: Omit<RecordPost, "audio">;
  sourceWav: SourceWav | null;
  textSha256: TextSha256;
};

export const SOURCES = ["transcriber", "wispr-flow"] as const;
export type Source = (typeof SOURCES)[number];

/// The source of a record folder: the name of the folder it sits in.
export function sourceOf(dir: string): Field<Source> {
  const s = basename(dirname(dir));
  return s === "transcriber" || s === "wispr-flow"
    ? Effect.succeed(s)
    : Effect.fail(jobError(`not a record folder: ${dir}`));
}

/// The record folders of every source, by path. A missing source folder holds no records.
export const recordDirs = Effect.fn("recordDirs")(function* (archiveRoot: string) {
  const out: string[] = [];
  for (const source of SOURCES) {
    const root = join(archiveRoot, "records", source);
    const entries = yield* attempt(() => readdir(root, { withFileTypes: true })).pipe(
      Effect.map((list): Dirent[] | null => list),
      Effect.catchIf(
        (error) => codeOf(error) === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (entries === null) continue;
    for (const e of entries)
      if (e.isDirectory() && !e.name.startsWith(".")) out.push(join(root, e.name));
  }
  return out.sort();
});

/// The MacBook: importer.py stores it as the device of every Wispr Flow recording.
export const MACBOOK = "05d8dedd-c925-4924-8db9-45f3e7452d34";

/// importer.py wispr_recording_id: transcriptEntityId in lowercase, or uuid5 of the archiver key
/// (missing-id:<db>:<rowid>) when the row has no ID.
export function wisprRecordingId(sourceId: string): string {
  if (sourceId && !sourceId.startsWith("missing-id:")) return sourceId.toLowerCase();
  return uuid5(NS, `wispr|${sourceId}`);
}

/// The recording ID and stamped time of a record, from metadata.json only.
export const readHead = Effect.fn("readHead")(function* (dir: string) {
  const m = o(yield* readJson(join(dir, "metadata.json")));
  if ((yield* sourceOf(dir)) === "wispr-flow") {
    const head: { recordingId: string; recordedAt: string | null } = {
      recordingId: wisprRecordingId(yield* str(m, "source_id")),
      recordedAt: yield* stamp(yield* strOrNull(m, "timestamp")),
    };
    return head;
  }
  const at = yield* stamp(yield* str(m, "timestamp"));
  if (!at) return yield* jobError("metadata.json has no timestamp");
  const head: { recordingId: string; recordedAt: string | null } = {
    recordingId: (yield* str(m, "id")).toLowerCase(),
    recordedAt: at,
  };
  return head;
});

/// The artifact of one kind that metadata.json lists, as a path inside the record folder.
const sourceWav = Effect.fn("sourceWav")(function* (dir: string, m: Obj, kind: string) {
  const artifacts = Array.isArray(m.artifacts) ? m.artifacts.map(o) : [];
  const a = artifacts.find((x) => x.kind === kind);
  if (!a) return null;
  const wav: SourceWav = {
    path: join(dir, yield* str(a, "path")),
    sha256: yield* parseSha(a.sha256, `${kind} sha256`),
    bytes: yield* numOrNull(a, "bytes"),
  };
  return wav;
});

export const textShas = (post: Omit<RecordPost, "audio">): TextSha256 => ({
  raw: post.transcription ? sha256Hex(post.transcription.text) : null,
  clean: post.cleanup ? sha256Hex(post.cleanup.text) : null,
});

export const readRecord = (dir: string) =>
  sourceOf(dir).pipe(
    Effect.flatMap((source) => (source === "wispr-flow" ? readWispr(dir) : readTranscriber(dir))),
  );

/// The fields of one Wispr Flow take, from an archive folder or a flow.sqlite History row.
export const WisprFields = Schema.Struct({
  recordingId: Schema.mutableKey(Schema.String),
  timestamp: Schema.mutableKey(Schema.NullOr(Schema.String)),
  status: Schema.mutableKey(Schema.NullOr(Schema.String)),
  durationSeconds: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  app: Schema.mutableKey(Schema.NullOr(Schema.String)),
  language: Schema.mutableKey(Schema.NullOr(Schema.String)),
  detectedLanguage: Schema.mutableKey(Schema.NullOr(Schema.String)),
  raw: Schema.mutableKey(Schema.String),
  clean: Schema.mutableKey(Schema.String),
});
export type WisprFields = typeof WisprFields.Type;

/// importer.py wispr_rows: device the MacBook, provider and engine "Wispr Flow", model "unknown".
/// A missing timestamp goes as "", which the hub stamps to null, as the importer stores it.
export function wisprPost(f: WisprFields): Omit<RecordPost, "audio"> {
  const post: Omit<RecordPost, "audio"> = {
    recording: {
      recording_id: f.recordingId,
      recorded_at: f.timestamp ?? "",
      device_id: MACBOOK,
      mode: null,
      status: f.status || "unknown",
      language: f.language,
      app: f.app,
      duration_seconds: f.durationSeconds,
    },
    transcription: null,
    cleanup: null,
  };
  if (!(f.raw || f.clean)) return post;
  post.transcription = {
    provider: "Wispr Flow",
    model: "unknown",
    model_version: null,
    settings: {},
    processing_seconds: null,
    detected_language: f.detectedLanguage,
    text: f.raw,
  };
  if (f.clean)
    post.cleanup = {
      engine: "Wispr Flow",
      engine_version: null,
      model: "unknown",
      model_sha256: null,
      prompt_sha256: null,
      status: f.status,
      text: f.clean,
    };
  return post;
}

/// importer.py wispr_row_texts (archive.py): raw = asrText; clean = the first non-empty of
/// pastedText, serverFinalizedText, formattedText, asrText.
export function wisprRowTexts(v: Record<string, unknown>): { raw: string; clean: string } {
  const text = (k: string) => {
    const t = v[k];
    return typeof t === "string" ? t : "";
  };
  const key =
    ["pastedText", "serverFinalizedText", "formattedText", "asrText"].find((k) => text(k)) ??
    "formattedText";
  return { raw: text("asrText"), clean: text(key) };
}

const readWispr = Effect.fn("readWispr")(function* (dir: string) {
  const m = o(yield* readJson(join(dir, "metadata.json")));
  const head = yield* readHead(dir);
  const ctx = o(m.context);
  const post = wisprPost({
    recordingId: head.recordingId,
    timestamp: yield* strOrNull(m, "timestamp"),
    status: yield* strOrNull(m, "status"),
    durationSeconds: yield* numOrNull(m, "duration_seconds"),
    app: yield* strOrNull(ctx, "app"),
    language: yield* strOrNull(ctx, "language"),
    detectedLanguage: yield* strOrNull(ctx, "detectedLanguage"),
    raw: yield* readText(join(dir, "raw.txt")),
    clean: yield* readText(join(dir, "clean.txt")),
  });
  const record: ArchiveRecord = {
    dir,
    ...head,
    post,
    sourceWav: yield* sourceWav(dir, m, "audio"),
    textSha256: textShas(post),
  };
  return record;
});

const readTranscriber = Effect.fn("readTranscriber")(function* (dir: string) {
  const m = o(yield* readJson(join(dir, "metadata.json")));
  const head = yield* readHead(dir);
  const versions = Array.isArray(m.source_versions) ? m.source_versions : [];
  const lastPath = o(versions.at(-1)).path;
  const v: Obj = typeof lastPath === "string" ? o(yield* readJson(join(dir, lastPath))) : {};
  const ctx = o(m.context);
  const raw = yield* readText(join(dir, "raw.txt"));
  const clean = yield* readText(join(dir, "clean.txt"));

  const post: Omit<RecordPost, "audio"> = {
    recording: {
      recording_id: head.recordingId,
      recorded_at: yield* str(m, "timestamp"),
      device_id: yield* strOrNull(o(ctx.device), "id"),
      mode: yield* strOrNull(m, "mode"),
      status: yield* str(m, "status"),
      language: yield* strOrNull(ctx, "language"),
      app: yield* strOrNull(ctx, "app"),
      duration_seconds: yield* numOrNull(m, "duration_seconds"),
    },
    transcription: null,
    cleanup: null,
  };

  if (raw || clean) {
    const sp = o(v.speech);
    const tp = o(v.textProcessing);
    const prefs = o(o(v.settings).preferences);
    const settings: Obj = {};
    for (const k of ["language", "vocabulary"]) if (k in prefs) settings[k] = prefs[k];
    if (sp.fallbackReason) settings.fallbackReason = sp.fallbackReason;
    post.transcription = {
      provider: yield* strOr(sp, "backend", "unknown"),
      model: yield* strOr(sp, "modelID", "unknown"),
      model_version: yield* strOrNull(sp, "engineVersion"),
      settings,
      processing_seconds: yield* numOrNull(sp, "processingSeconds"),
      detected_language: yield* strOrNull(v, "detectedLanguage"),
      text: raw,
    };
    if (clean) {
      const prompt = tp.enabled ? yield* strOrNull(prefs, "proofreadingPrompt") : null;
      post.cleanup = {
        engine: "Transcriber",
        engine_version: yield* strOrNull(tp, "engineVersion"),
        model: yield* strOr(tp, "modelID", "none"),
        model_sha256: yield* strOrNull(tp, "modelSHA256"),
        prompt_sha256: prompt ? sha256Hex(prompt) : null,
        status: yield* strOrNull(tp, "status"),
        text: clean,
      };
    }
  }

  const record: ArchiveRecord = {
    dir,
    ...head,
    post,
    sourceWav: yield* sourceWav(dir, m, "original-audio"),
    textSha256: textShas(post),
  };
  return record;
});
