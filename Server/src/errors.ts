import { Cause, Data, Effect } from "effect";

/// A failure that maps to one HTTP reply: its status, a stable code and a message for the client.
export class ServiceError extends Data.TaggedError("ServiceError")<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
}> {}

export const serviceError = (status: number, code: string, message: string) =>
  new ServiceError({ status, code, message });

/// A file system, process or platform step that failed for a reason the server does not expect.
/// The cause is the original error. The HTTP runner answers 500 and logs the cause.
export class IoError extends Data.TaggedError("IoError")<{ readonly cause: unknown }> {}

/// Run a Promise step. A rejection becomes an IoError that keeps the original error as its cause.
export const attempt = <A>(step: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: step, catch: (cause) => new IoError({ cause }) });

/// Run a sync step that can throw. A throw becomes an IoError that keeps the error as its cause.
export const attemptSync = <A>(step: () => A) =>
  Effect.try({ try: step, catch: (cause) => new IoError({ cause }) });

/// The errno code of an error from node:fs, such as "ENOENT", or undefined. It reads through an
/// IoError to its cause.
export const codeOf = (error: unknown): string | undefined => {
  const cause = error instanceof IoError ? error.cause : error;
  return cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
};

/// The error that ended an Effect: the first failure or defect of its Cause, with an IoError
/// replaced by its cause, so a log line names the original error.
export const errorOf = (cause: Cause.Cause<unknown>): unknown => {
  const error = Cause.squash(cause);
  return error instanceof IoError ? error.cause : error;
};

/// A step that the server's own rules refuse with a message, where no HTTP status applies, such as
/// a bad command line or configuration value.
export class ServerError extends Data.TaggedError("ServerError")<{ readonly message: string }> {}

export const serverError = (message: string) => new ServerError({ message });
