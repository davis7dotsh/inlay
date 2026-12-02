// Fork: durable take files. Uploaded audio streams straight into private WAV
// staging files, so sealing is a rename instead of a copy, and an interrupted
// take can always be recovered from what was acknowledged.
import { constants } from "node:fs";
import { lstat, open, rename, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AudioArtifact, AudioKind, AudioStreamFormat } from "./api.ts";
import { Data, Effect } from "effect";
import { attempt, codeOf, serviceError } from "./errors.ts";
import { requireRegularDirectory } from "./storage.ts";

const HEADER_BYTES = 44;
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const READ_WRITE = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** The private staging name; old server versions neither read nor delete it. */
const stagingName = (kind: AudioKind) => `${kind}.wav.upload`;
const sealedName = (kind: AudioKind) => `${kind}.wav`;

/** The same IEEE-float WAV header the copying seal wrote. */
function wavHeader(format: AudioStreamFormat, dataBytes: number) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write("RIFF");
  header.writeUInt32LE(dataBytes + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(format.channels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(format.sampleRate * format.channels * 4, 28);
  header.writeUInt16LE(format.channels * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** Accepts only headers this server writes; anything else is left untouched on disk. */
function headerFormat(header: Buffer): AudioStreamFormat | undefined {
  if (header.length !== HEADER_BYTES) return;
  const channels = header.readUInt16LE(22),
    sampleRate = header.readUInt32LE(24);
  if (
    header.toString("latin1", 0, 4) !== "RIFF" ||
    header.toString("latin1", 8, 16) !== "WAVEfmt " ||
    header.readUInt32LE(16) !== 16 ||
    header.readUInt16LE(20) !== 3 ||
    channels < 1 ||
    channels > 8 ||
    sampleRate < 8000 ||
    sampleRate > 192000 ||
    header.readUInt32LE(28) !== sampleRate * channels * 4 ||
    header.readUInt16LE(32) !== channels * 4 ||
    header.readUInt16LE(34) !== 32 ||
    header.toString("latin1", 36, 40) !== "data"
  )
    return;
  return { sampleRate, channels };
}

function artifact(kind: AudioKind, format: AudioStreamFormat, dataBytes: number): AudioArtifact {
  return {
    filename: sealedName(kind),
    sampleRate: format.sampleRate,
    channels: format.channels,
    frameCount: dataBytes / (format.channels * 4),
    byteCount: dataBytes + HEADER_BYTES,
    encoding: "pcm_f32le",
  };
}

/// A write or seal step of an audio file that found the file in a state it must not go past.
class AudioFileError extends Data.TaggedError("AudioFileError")<{ readonly message: string }> {}

/// A file opened for the scope of use and closed after, on success, failure or interruption.
const withFile = <A, E>(
  opened: Effect.Effect<FileHandle, E>,
  use: (file: FileHandle) => Effect.Effect<A, E>,
) => Effect.acquireUseRelease(opened, use, (file) => Effect.promise(() => file.close()));

const writeFully = Effect.fn("writeFully")(function* (
  file: FileHandle,
  data: Buffer,
  position: number,
) {
  let written = 0;
  while (written < data.length) {
    const result = yield* attempt(() =>
      file.write(data, written, data.length - written, position + written),
    );
    if (!result.bytesWritten) return yield* new AudioFileError({ message: "Audio write failed." });
    written += result.bytesWritten;
  }
});

const readHeader = (file: FileHandle) =>
  Effect.suspend(() => {
    const header = Buffer.alloc(HEADER_BYTES);
    return attempt(() => file.read(header, 0, HEADER_BYTES, 0)).pipe(
      Effect.map(({ bytesRead }) => header.subarray(0, bytesRead)),
    );
  });

const exists = (path: string) =>
  attempt(() => lstat(path)).pipe(
    Effect.map((info) => info.isFile() && !info.isSymbolicLink()),
    Effect.catchIf(
      (error) => codeOf(error) === "ENOENT",
      () => Effect.succeed(false),
    ),
  );

/** Persists directory entries: renames and creations before anything that references them. */
export const syncDirectory = (path: string) =>
  withFile(
    attempt(() => open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)),
    (directory) => attempt(() => directory.sync()),
  );

const changedUpload = () =>
  serviceError(500, "invalid_archive", "An audio upload changed unexpectedly.");

/**
 * Appends one chunk after `dataBytes` already-acknowledged bytes. The header is
 * rewritten to cover the new chunk and both reach disk in one sync before the
 * chunk is acknowledged, so the staging file is always a valid WAV of every
 * acknowledged frame. The first chunk also persists the new directory entries.
 */
export const appendStagedAudio = Effect.fn("appendStagedAudio")(function* (
  directory: string,
  kind: AudioKind,
  format: AudioStreamFormat,
  dataBytes: number,
  data: Buffer,
) {
  const create = dataBytes === 0;
  yield* withFile(
    attempt(() =>
      open(
        join(directory, stagingName(kind)),
        constants.O_WRONLY |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK |
          (create ? constants.O_CREAT | constants.O_EXCL : 0),
        0o600,
      ),
    ),
    (file) =>
      Effect.gen(function* () {
        const info = yield* attempt(() => file.stat());
        if (!info.isFile() || info.size !== (create ? 0 : HEADER_BYTES + dataBytes))
          return yield* changedUpload();
        yield* writeFully(file, data, HEADER_BYTES + dataBytes);
        yield* writeFully(file, wavHeader(format, dataBytes + data.length), 0);
        yield* attempt(() => file.sync());
      }),
  );
  if (create)
    yield* Effect.all([syncDirectory(directory), syncDirectory(dirname(directory))], {
      concurrency: "unbounded",
    });
});

/** Reads an acknowledged chunk back so a repeated upload can be compared with it. */
export const readStagedAudio = (
  directory: string,
  kind: AudioKind,
  dataBytes: number,
  offset: number,
  count: number,
) =>
  withFile(
    attempt(() => open(join(directory, stagingName(kind)), READ_ONLY)),
    (file) =>
      Effect.gen(function* () {
        const info = yield* attempt(() => file.stat());
        if (!info.isFile() || info.size !== HEADER_BYTES + dataBytes) return yield* changedUpload();
        const replay = Buffer.alloc(count);
        const { bytesRead } = yield* attempt(() =>
          file.read(replay, 0, count, HEADER_BYTES + offset),
        );
        return replay.subarray(0, bytesRead);
      }),
  );

/**
 * Seals a completely uploaded stream: the staging file already holds a synced,
 * correct header, so this verifies it and renames it into place. Callers sync
 * the directory once after sealing every stream and before saving metadata.
 */
export const sealStagedAudio = Effect.fn("sealStagedAudio")(function* (
  directory: string,
  kind: AudioKind,
  format: AudioStreamFormat,
  dataBytes: number,
) {
  yield* requireRegularDirectory(directory);
  const staging = join(directory, stagingName(kind));
  yield* withFile(
    attempt(() => open(staging, READ_WRITE)),
    (file) =>
      Effect.gen(function* () {
        const info = yield* attempt(() => file.stat());
        if (!info.isFile() || info.size !== HEADER_BYTES + dataBytes)
          return yield* new AudioFileError({ message: "Audio changed before sealing." });
        const expected = wavHeader(format, dataBytes);
        if (!(yield* readHeader(file)).equals(expected)) {
          yield* writeFully(file, expected, 0);
          yield* attempt(() => file.sync());
        }
      }),
  );
  yield* attempt(() => rename(staging, join(directory, sealedName(kind))));
  return artifact(kind, format, dataBytes);
});

/** True when the sealed file a record references is present. */
export function sealedAudioExists(directory: string, kind: AudioKind) {
  return exists(join(directory, sealedName(kind)));
}

/**
 * Recovers whatever audio of one stream reached disk, without deleting anything.
 * A sealed file (left by a seal whose metadata commit failed) is adopted; a
 * staging file is trimmed to whole frames, its header patched to match, synced
 * and renamed into place. Returns undefined, leaving files untouched, when there
 * is no audio or the file is not one this server wrote.
 */
export const recoverStagedAudio = Effect.fn("recoverStagedAudio")(function* (
  directory: string,
  kind: AudioKind,
) {
  yield* requireRegularDirectory(directory);
  const sealed = join(directory, sealedName(kind)),
    staging = join(directory, stagingName(kind));
  const source = (yield* exists(sealed)) ? sealed : (yield* exists(staging)) ? staging : undefined;
  if (!source) return undefined;
  const recovered = yield* withFile(
    attempt(() => open(source, READ_WRITE)),
    (file) =>
      Effect.gen(function* () {
        const info = yield* attempt(() => file.stat());
        const format = headerFormat(yield* readHeader(file));
        if (!info.isFile() || !format) return undefined;
        const frameBytes = format.channels * 4;
        const dataBytes =
          Math.floor(Math.max(0, info.size - HEADER_BYTES) / frameBytes) * frameBytes;
        if (!dataBytes) return undefined;
        // Only a torn partial frame is trimmed; every whole frame is kept.
        if (info.size !== HEADER_BYTES + dataBytes)
          yield* attempt(() => file.truncate(HEADER_BYTES + dataBytes));
        yield* writeFully(file, wavHeader(format, dataBytes), 0);
        yield* attempt(() => file.sync());
        return artifact(kind, format, dataBytes);
      }),
  );
  if (!recovered) return undefined;
  if (source === staging) yield* attempt(() => rename(staging, sealed));
  yield* syncDirectory(directory);
  return recovered;
});

/** One private file: its lstat check, then a temp file, sync and rename. */
const writePrivateFile = Effect.fn("writePrivateFile")(function* (
  directory: string,
  name: string,
  data: string,
) {
  const path = join(directory, name);
  const existing = yield* attempt(() => lstat(path)).pipe(
    Effect.map((info): Awaited<ReturnType<typeof lstat>> | null => info),
    Effect.catchIf(
      (error) => codeOf(error) === "ENOENT",
      () => Effect.succeed(null),
    ),
  );
  if (existing && (!existing.isFile() || existing.isSymbolicLink()))
    return yield* serviceError(
      500,
      "invalid_storage",
      "An archive artifact must be a regular file.",
    );
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.partial`);
  const file = yield* attempt(() =>
    open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    ),
  );
  yield* Effect.gen(function* () {
    yield* attempt(() => file.writeFile(data));
    yield* attempt(() => file.sync());
    yield* attempt(() => file.close());
    yield* attempt(() => rename(temporary, path));
  }).pipe(
    Effect.tapError(() =>
      attempt(() => file.close()).pipe(
        Effect.ignore,
        Effect.andThen(attempt(() => rm(temporary, { force: true })).pipe(Effect.ignore)),
      ),
    ),
  );
});

/**
 * Atomically replaces several small private files at once: each is written,
 * synced and renamed concurrently, then one directory sync makes them durable
 * together. Callers commit metadata.json afterwards. Every write runs to its end
 * before the first failure is returned.
 */
export const writePrivateFiles = Effect.fn("writePrivateFiles")(function* (
  directory: string,
  files: [string, string][],
) {
  yield* requireRegularDirectory(directory);
  const results = yield* Effect.forEach(
    files,
    ([name, data]) => Effect.result(writePrivateFile(directory, name, data)),
    { concurrency: "unbounded" },
  );
  const failure = results.find((result) => result._tag === "Failure");
  if (failure?._tag === "Failure") return yield* failure.failure;
  yield* syncDirectory(directory);
});
