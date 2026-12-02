import { dlopen } from "bun:ffi";
import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { attemptSync, serverError } from "./errors.ts";

// One inode and one advisory lock guard each data directory. An exclusive
// create or PID file would not stop two runners from sharing an archive.
// The lock is held for the scope of the caller and released when it closes.
export const acquireDataDirectoryLock = (directory: string) =>
  Effect.acquireRelease(lockDataDirectory(directory), (lock) => Effect.sync(() => lock.release()));

const lockDataDirectory = Effect.fn("lockDataDirectory")(function* (directory: string) {
  yield* attemptSync(() => mkdirSync(directory, { recursive: true, mode: 0o700 }));
  const libraryPath = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  if (process.platform !== "darwin" && process.platform !== "linux")
    return yield* serverError("The Transcriber server supports macOS and Linux.");
  const library = yield* attemptSync(() =>
    dlopen(libraryPath, {
      flock: { args: ["i32", "i32"], returns: "i32" },
    }),
  );
  // `bun --watch` reloads by exec in place. Close-on-exec drops the old lock so the
  // reloaded server can take it again. fs.constants does not expose O_CLOEXEC.
  const closeOnExec = process.platform === "darwin" ? 0x1000000 : 0o2000000;
  let descriptor: number | undefined;
  yield* Effect.gen(function* () {
    descriptor = yield* attemptSync(() =>
      openSync(
        join(directory, ".server.lock"),
        constants.O_RDWR |
          constants.O_CREAT |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK |
          closeOnExec,
        0o600,
      ),
    );
    const opened = descriptor;
    if (!(yield* attemptSync(() => fstatSync(opened))).isFile())
      return yield* serverError("The server data directory lock must be a regular file.");
    if (library.symbols.flock(opened, 2 | 4) !== 0)
      return yield* serverError(
        "Another Transcriber server is already using this data directory, or its lock could not be acquired. Stop that runner or choose a different --data-dir.",
      );
  }).pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        if (descriptor !== undefined) closeSync(descriptor);
        library.close();
      }),
    ),
  );

  return {
    release() {
      if (descriptor === undefined) return;
      const opened = descriptor;
      descriptor = undefined;
      // Closing the descriptor releases flock even after a process crash. Never
      // unlink .server.lock: another runner could then lock a different inode.
      closeSync(opened);
      library.close();
    },
  };
});
