import { Cause, Data, Effect } from "effect";

/// An error that maps to one HTTP reply. The message goes to the client, never a secret or a text.
export class HttpError extends Data.TaggedError("HttpError")<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly headers: Record<string, string>;
}> {}

export const httpError = (
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
) => new HttpError({ status, code, message, headers });

/// A value that is not a valid time or JSON form, from ids.ts. The message names the value.
export class FormError extends Data.TaggedError("FormError")<{ readonly message: string }> {}

/// A file system or process step that failed for a reason the hub does not expect. The runner logs
/// its cause's code and message and answers 500.
export class IoError extends Data.TaggedError("IoError")<{ readonly cause: unknown }> {}

/// Run a Promise step. A rejection becomes an IoError that keeps the original error as its cause.
export const attempt = <A>(step: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: step, catch: (cause) => new IoError({ cause }) });

/// The errno code of an error from node:fs, such as "ENOENT", or undefined.
export const codeOf = (error: unknown): string | undefined => {
  const cause = error instanceof IoError ? error.cause : error;
  return cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
};

/// What a failed request's log line names: the errno code (or "internal") and the message, for the
/// error that ended it. An IoError names its cause.
export const describeFailure = (cause: Cause.Cause<unknown>) => {
  const squashed = Cause.squash(cause);
  const error = squashed instanceof IoError ? squashed.cause : squashed;
  return {
    code: error instanceof Error && "code" in error ? String(error.code) : "internal",
    message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
  };
};

/// The HttpError that ended a request, or null when it ended another way.
export const httpFailure = (cause: Cause.Cause<unknown>): HttpError | null => {
  const squashed = Cause.squash(cause);
  return squashed instanceof HttpError ? squashed : null;
};

/// The message of an error for a log line or a result line: an IoError gives its cause's message.
export const messageOf = (error: unknown): string => {
  const cause = error instanceof IoError ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
};

/// A batch job step that refuses its input or finds a state it must not go past. The message says
/// what and why.
export class JobError extends Data.TaggedError("JobError")<{ readonly message: string }> {}

export const jobError = (message: string) => new JobError({ message });
