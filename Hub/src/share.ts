// The transcripts share: the only place the hub reads or writes audio and the database copies.
// Every file step first checks the share marker, and every chunk read or written checks the NAS
// window, so a request that runs into 10:57 UTC stops at its next chunk, and a bare mount point
// (the share not mounted) is never written.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Data, Effect } from "effect";
import { attempt, codeOf, httpError, type HttpError, type IoError } from "./errors.ts";
import { artifactPath, type Sha256 } from "./record.ts";

/// The NAS window: the daily NAS job (11:15 UTC) owns the NAS from 10:57 until 12:00 UTC.
const WINDOW_START = 10 * 60 + 57;
const WINDOW_END = 12 * 60;

export type Clock = () => Date;

/// Seconds until the window ends, or 0 when the window is open.
export function windowWait(now: Date): number {
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (minute < WINDOW_START || minute >= WINDOW_END) return 0;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12);
  return Math.max(1, Math.ceil((end - now.getTime()) / 1000));
}

/// Fails with 503 nas_window inside the NAS window.
export const windowOpen = (now: Date): Effect.Effect<void, HttpError> => {
  const wait = windowWait(now);
  return wait > 0
    ? Effect.fail(
        httpError(503, "nas_window", "the NAS is busy from 10:57 to 12:00 UTC", {
          "Retry-After": String(wait),
        }),
      )
    : Effect.void;
};

/// A write that found a file at a path it never replaces.
export class PathTaken extends Data.TaggedError("PathTaken")<{ readonly message: string }> {}

/// A file that ended before the range a stream reads.
class ShortFile extends Data.TaggedError("ShortFile")<{ readonly message: string }> {}

/// A file at the share root that exists only on the mounted share, never in the bare mount point.
export const SHARE_MARKER = ".transcriber-hub-share";

const CHUNK = 1 << 20;
/// A temp file older than this belongs to no live upload (a post times out long before).
const STALE_PARTIAL_MS = 60 * 60 * 1000;
/// A temp file: .<final name>.<12 hex>.partial, such as .<sha>.flac.0123456789ab.partial
const PARTIAL = /^\.[A-Za-z0-9][A-Za-z0-9._-]*\.[0-9a-f]{12}\.partial$/;

/// Whether a path holds anything: a file, a folder or a link. Any error but "no entry" fails.
const exists = (path: string) =>
  attempt(() => lstat(path)).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => codeOf(error) === "ENOENT",
      () => Effect.succeed(false),
    ),
  );

/// Open a file for the scope of use, and close it after, on success, failure or interruption.
const withFile = <A, E>(
  opened: Effect.Effect<FileHandle, E>,
  use: (file: FileHandle) => Effect.Effect<A, E | IoError | HttpError>,
) => Effect.acquireUseRelease(opened, use, (file) => Effect.promise(() => file.close()));

/// The marker check and the window check of every share step.
const guardOf = (root: string, clock: Clock) =>
  Effect.gen(function* () {
    yield* windowOpen(clock());
    yield* attempt(() => stat(join(root, SHARE_MARKER))).pipe(
      Effect.mapError(() =>
        httpError(503, "share_unavailable", "the transcripts share is not mounted"),
      ),
    );
    // The marker check awaited, so the window can have started since the first check. The open() or
    // rename() that follows a guard runs right after this one.
    yield* windowOpen(clock());
  });

export class Share {
  /// The temp files this process is writing now. removeStalePartials never removes them, so an
  /// upload that stalls for over an hour keeps its own partial. One hub process writes the share.
  private readonly activePartials = new Set<string>();

  constructor(
    private readonly root: string,
    private readonly clock: Clock,
  ) {}

  private guard() {
    return guardOf(this.root, this.clock);
  }

  /// SHA-256 of the file at a share path, or null when there is no file.
  hash(relative: string): Effect.Effect<Sha256 | null, HttpError | IoError> {
    const { root, clock } = this;
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      const opened = yield* attempt(() =>
        open(join(root, relative), constants.O_RDONLY | constants.O_NOFOLLOW),
      ).pipe(
        Effect.map((file): FileHandle | null => file),
        Effect.catchIf(
          (error) => codeOf(error) === "ENOENT",
          () => Effect.succeed(null),
        ),
      );
      if (opened === null) return null;
      return yield* withFile(Effect.succeed(opened), (file) =>
        Effect.gen(function* () {
          const h = createHash("sha256");
          const buffer = new Uint8Array(CHUNK);
          for (;;) {
            yield* windowOpen(clock());
            const { bytesRead } = yield* attempt(() => file.read(buffer, 0, buffer.length, null));
            if (bytesRead === 0) break;
            h.update(buffer.subarray(0, bytesRead));
          }
          return h.digest("hex") as Sha256;
        }),
      );
    });
  }

  /// Put the FLAC at artifacts/<2 hex>/<sha>.flac. Returns whether it wrote.
  putFlac(sha: Sha256, flac: Uint8Array) {
    return this.putFile(artifactPath(sha), flac, sha);
  }

  /// Put bytes whose SHA-256 is sha at a share path through a temp file and a rename, then read
  /// them back. A file that already holds these bytes is kept as it is, and a file that holds
  /// other bytes is replaced. Returns whether it wrote.
  putFile(relative: string, bytes: Uint8Array, sha: Sha256) {
    return Effect.gen({ self: this }, function* () {
      if ((yield* this.hash(relative)) === sha) return { wrote: false };
      yield* this.write(relative, bytes, sha, "replace");
      return { wrote: true };
    });
  }

  /// Put bytes whose SHA-256 is sha at a share path that holds no file, through a temp file and a
  /// rename, then read them back. Fails with PathTaken when the path holds a file: it never
  /// replaces one.
  putNewFile(relative: string, bytes: Uint8Array, sha: Sha256) {
    return this.write(relative, bytes, sha, "new");
  }

  /// Move the file at a share path to a share path that holds no file. Fails with PathTaken when
  /// the target holds a file: it never replaces one.
  move(from: string, to: string) {
    const target = join(this.root, to);
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      yield* attempt(() => mkdir(dirname(target), { recursive: true, mode: 0o700 }));
      yield* this.guard();
      if (yield* exists(target))
        return yield* new PathTaken({ message: `${to} holds a file. Nothing is moved` });
      yield* this.guard();
      yield* attempt(() => rename(join(this.root, from), target));
    });
  }

  private write(relative: string, bytes: Uint8Array, sha: Sha256, mode: "replace" | "new") {
    const final = join(this.root, relative);
    const clock = this.clock;
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      yield* attempt(() => mkdir(dirname(final), { recursive: true, mode: 0o700 }));
      yield* this.removeStalePartials(dirname(final));
      // A temp name that a stopped write leaves behind is recognizable: .<name>.<random>.partial
      const temp = join(
        dirname(final),
        `.${basename(final)}.${randomBytes(6).toString("hex")}.partial`,
      );
      yield* this.guard();
      this.activePartials.add(temp);
      const written = Effect.gen({ self: this }, function* () {
        yield* withFile(
          attempt(() => open(temp, "wx", 0o600)),
          (file) =>
            Effect.gen(function* () {
              for (let at = 0; at < bytes.length;) {
                yield* windowOpen(clock());
                const { bytesWritten } = yield* attempt(() =>
                  file.write(bytes, at, Math.min(CHUNK, bytes.length - at)),
                );
                at += bytesWritten;
              }
              yield* windowOpen(clock());
              yield* attempt(() => file.sync());
            }),
        );
        yield* this.guard();
        if (mode === "new" && (yield* exists(final)))
          return yield* new PathTaken({ message: `${relative} holds a file. Nothing is written` });
        yield* attempt(() => rename(temp, final));
      }).pipe(
        // Outside the NAS window, remove the temp file now. Inside it, the next upload to this
        // folder after the window removes it (removeStalePartials).
        Effect.tapError(() =>
          windowWait(clock()) === 0
            ? attempt(() => rm(temp, { force: true })).pipe(Effect.ignore)
            : Effect.void,
        ),
        Effect.ensuring(Effect.sync(() => this.activePartials.delete(temp))),
      );
      yield* written;
      const back = yield* this.hash(relative);
      if (back !== sha) {
        yield* this.guard();
        yield* attempt(() => rm(final, { force: true }));
        return yield* httpError(
          502,
          "readback_mismatch",
          `the file read back from ${relative} holds other bytes`,
        );
      }
    });
  }

  /// The names in a share folder, or [] when there is no folder.
  list(folder: string) {
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      return yield* attempt(() => readdir(join(this.root, folder))).pipe(
        Effect.catchIf(
          (error) => codeOf(error) === "ENOENT",
          () => Effect.succeed<string[]>([]),
        ),
      );
    });
  }

  /// The bytes of the file at a share path, read in chunks that each check the NAS window.
  read(relative: string) {
    const clock = this.clock;
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      return yield* withFile(
        attempt(() => open(join(this.root, relative), constants.O_RDONLY | constants.O_NOFOLLOW)),
        (file) =>
          Effect.gen(function* () {
            const chunks: Uint8Array[] = [];
            for (;;) {
              yield* windowOpen(clock());
              const buffer = new Uint8Array(CHUNK);
              const { bytesRead } = yield* attempt(() => file.read(buffer, 0, CHUNK, null));
              if (bytesRead === 0) break;
              chunks.push(buffer.subarray(0, bytesRead));
            }
            return new Uint8Array(Buffer.concat(chunks));
          }),
      );
    });
  }

  remove(relative: string) {
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      yield* attempt(() => rm(join(this.root, relative), { force: true }));
    });
  }

  /// Remove temp files older than an hour in one artifacts folder: what a failed or stopped upload
  /// left. A temp file that this process is writing now is never touched, however old.
  private removeStalePartials(folder: string) {
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      const now = this.clock().getTime();
      for (const name of yield* attempt(() => readdir(folder))) {
        if (!PARTIAL.test(name)) continue;
        const path = join(folder, name);
        if (this.activePartials.has(path)) continue;
        yield* this.guard();
        const info = yield* attempt(() => stat(path)).pipe(Effect.orElseSucceed(() => null));
        if (!info || now - info.mtimeMs <= STALE_PARTIAL_MS) continue;
        yield* this.guard();
        yield* attempt(() => rm(path, { force: true }));
      }
    });
  }
}

/// One FLAC under artifacts/, open for reading only, and its size. It holds a file handle, so it
/// stays a TypeScript type.
export type OpenArtifact = { file: FileHandle; size: number };

/// Read-only access to the FLACs under artifacts/ for the viewer. It has no write step. Every step
/// checks the share marker and the NAS window, and every chunk read checks the window again, so a
/// stream that runs into 10:57 UTC stops at its next chunk. It never follows a link: the file opens
/// with O_NOFOLLOW, no folder on the way may be a link, and the real path must lie in artifacts/.
/// It opens with O_NONBLOCK and serves only a regular file, so a FIFO never blocks the open.
export class ArtifactReader {
  constructor(
    private readonly root: string,
    private readonly clock: Clock,
  ) {}

  private guard() {
    return guardOf(this.root, this.clock);
  }

  /// Open artifacts/<2 hex>/<sha>.flac, or null when there is no file. The caller closes it.
  open(sha: Sha256): Effect.Effect<OpenArtifact | null, HttpError | IoError> {
    const artifacts = join(this.root, "artifacts");
    const relative = artifactPath(sha);
    const path = join(this.root, relative);
    const refuse = () =>
      httpError(403, "link_refused", "the audio path is a link or leaves artifacts/");
    return Effect.gen({ self: this }, function* () {
      yield* this.guard();
      // O_NONBLOCK: a FIFO or a device opens at once, and the regular-file check below refuses it.
      // A blocked open would hold a filesystem worker that the client sync routes also need.
      const opened = yield* attempt(() =>
        open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
      ).pipe(
        Effect.map((file): FileHandle | null => file),
        Effect.catch((error): Effect.Effect<FileHandle | null, HttpError | IoError> => {
          const code = codeOf(error);
          if (code === "ENOENT") return Effect.succeed(null);
          if (code === "ELOOP" || code === "ENXIO" || code === "EOPNOTSUPP")
            return Effect.fail(refuse());
          return Effect.fail(error);
        }),
      );
      if (opened === null) return null;
      const file: FileHandle = opened;
      return yield* Effect.gen({ self: this }, function* (): Generator<
        Effect.Effect<unknown, HttpError | IoError>,
        OpenArtifact,
        unknown
      > {
        const info = yield* attempt(() => file.stat());
        if (!info.isFile())
          return yield* httpError(403, "not_a_file", "the audio path is not a regular file");
        for (const folder of [artifacts, dirname(path)]) {
          yield* this.guard();
          if (!(yield* attempt(() => lstat(folder))).isDirectory()) return yield* refuse();
        }
        yield* this.guard();
        const real = yield* attempt(() => realpath(path));
        const artifactsReal = yield* attempt(() => realpath(artifacts));
        if (real !== join(artifactsReal, relative.slice("artifacts/".length)))
          return yield* refuse();
        const same = yield* attempt(() => stat(real));
        if (same.dev !== info.dev || same.ino !== info.ino) return yield* refuse();
        return { file, size: info.size };
      }).pipe(Effect.tapError(() => attempt(() => file.close()).pipe(Effect.ignore)));
    });
  }

  /// The bytes start to end (both included) of an open artifact, read in chunks of at most 1 MiB
  /// that each check the NAS window. The stream closes the file when it ends, fails or is cancelled.
  stream({ file }: OpenArtifact, start: number, end: number): ReadableStream<Uint8Array> {
    const clock = this.clock;
    let at = start;
    let closed = false;
    const close = Effect.suspend(() => {
      if (closed) return Effect.void;
      closed = true;
      return attempt(() => file.close()).pipe(Effect.ignore);
    });
    // One chunk: the next bytes, or null at the end of the range.
    const chunk = Effect.gen(function* () {
      if (at > end) return null;
      yield* windowOpen(clock());
      const want = Math.min(CHUNK, end - at + 1);
      const buffer = new Uint8Array(want);
      const { bytesRead } = yield* attempt(() => file.read(buffer, 0, want, at));
      if (bytesRead === 0)
        return yield* new ShortFile({ message: "the file ended before the range" });
      at += bytesRead;
      return buffer.subarray(0, bytesRead);
    });
    // The stream's pull is a host callback: it runs one chunk Effect and turns its Exit into an
    // enqueue, a close or an error on the stream.
    return new ReadableStream<Uint8Array>({
      pull: (controller) =>
        Effect.runPromise(
          chunk.pipe(
            Effect.matchEffect({
              onSuccess: (bytes) =>
                bytes === null
                  ? close.pipe(Effect.andThen(Effect.sync(() => controller.close())))
                  : Effect.sync(() => controller.enqueue(bytes)),
              onFailure: (error) =>
                close.pipe(
                  Effect.andThen(
                    Effect.sync(() =>
                      controller.error(error instanceof Error ? error : new Error(String(error))),
                    ),
                  ),
                ),
            }),
          ),
        ),
      cancel: () => Effect.runPromise(close),
    });
  }
}
