import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, statfs } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { attempt, codeOf, serviceError } from "./errors.ts";

export const requireRegularDirectory = Effect.fn("requireRegularDirectory")(function* (
  path: string,
) {
  const info = yield* attempt(() => lstat(path));
  if (!info.isDirectory() || info.isSymbolicLink())
    return yield* serviceError(
      500,
      "invalid_storage",
      "Archive directories must be regular directories.",
    );
});

export const ensureDirectory = Effect.fn("ensureDirectory")(function* (path: string) {
  yield* attempt(() => mkdir(path, { mode: 0o700 })).pipe(
    Effect.catchIf(
      (error) => codeOf(error) === "EEXIST",
      () => Effect.void,
    ),
  );
  yield* requireRegularDirectory(path);
  yield* attempt(() => chmod(path, 0o700));
});

export const readRegularFile = Effect.fn("readRegularFile")(function* (
  path: string,
  maximumBytes: number,
) {
  yield* requireRegularDirectory(dirname(path));
  return yield* Effect.acquireUseRelease(
    attempt(() => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)),
    (file) =>
      Effect.gen(function* () {
        const info = yield* attempt(() => file.stat());
        if (!info.isFile() || info.size > maximumBytes)
          return yield* serviceError(
            500,
            "invalid_archive",
            "An archive artifact must be a regular file within its storage limit.",
          );
        const data = yield* attempt(() => file.readFile());
        if (data.length > maximumBytes)
          return yield* serviceError(
            500,
            "invalid_archive",
            "An archive artifact exceeded its storage limit.",
          );
        return data;
      }),
    (file) => Effect.promise(() => file.close()),
  );
});

export const atomicPrivateWrite = Effect.fn("atomicPrivateWrite")(function* (
  path: string,
  data: Uint8Array | string,
) {
  yield* requireRegularDirectory(dirname(path));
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
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.partial`);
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
    // Persist the directory entry before acknowledging a durable mutation.
    yield* Effect.acquireUseRelease(
      attempt(() =>
        open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
      ),
      (directory) => attempt(() => directory.sync()),
      (directory) => Effect.promise(() => directory.close()),
    );
  }).pipe(
    Effect.tapError(() =>
      attempt(() => file.close()).pipe(
        Effect.ignore,
        Effect.andThen(attempt(() => rm(temporary, { force: true })).pipe(Effect.ignore)),
      ),
    ),
  );
});

export const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

export const requireDiskSpace = Effect.fn("requireDiskSpace")(function* (dataDirectory: string) {
  const disk = yield* attempt(() => statfs(dataDirectory, { bigint: true }));
  if (disk.bavail * disk.bsize < 100n * 1024n * 1024n)
    return yield* serviceError(
      507,
      "storage_full",
      "The server needs more free disk space before accepting audio.",
    );
});
