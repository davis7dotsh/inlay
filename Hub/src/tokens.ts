// Device tokens. The hub stores only the SHA-256 of each token, in tokens.json (mode 600), as
// { "<sha256 hex>": "<device_id>" }. It reads the file on each request, so a revoke takes effect at once.
import { chmod, open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { Data, Effect } from "effect";
import { attempt, codeOf, httpError, type HttpError } from "./errors.ts";
import { sha256Hex, type DeviceId } from "./record.ts";

export const MIN_TOKEN_LENGTH = 40;

/// The token table. Its values are branded DeviceIds, so it stays a TypeScript type; readTokens
/// checks each entry.
export type TokenTable = Record<string, DeviceId>;

/// tokens.json is not a table of <sha256 hex>: <device_id>, or a new token is too short.
export class TokenFileError extends Data.TaggedError("TokenFileError")<{
  readonly message: string;
}> {}

export const readTokens = Effect.fn("readTokens")(function* (path: string) {
  const text = yield* attempt(() => readFile(path, "utf8")).pipe(
    Effect.map((t): string | null => t),
    Effect.catchIf(
      (error) => codeOf(error) === "ENOENT",
      () => Effect.succeed(null),
    ),
  );
  if (text === null) return {} as TokenTable;
  const parsed = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) =>
      new TokenFileError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return yield* new TokenFileError({ message: `${path} must hold a JSON object` });
  const table: TokenTable = {};
  for (const [hash, device] of Object.entries(parsed)) {
    if (!/^[0-9a-f]{64}$/.test(hash) || typeof device !== "string" || !device)
      return yield* new TokenFileError({
        message: `${path} holds an entry that is not <sha256 hex>: <device_id>`,
      });
    table[hash] = device as DeviceId;
  }
  return table;
});

/// The device of the bearer token in an Authorization header. 401 when it is missing or unknown.
export function deviceFor(
  table: TokenTable,
  authorization: string | null,
): Effect.Effect<DeviceId, HttpError> {
  const m = authorization ? /^Bearer ([\x21-\x7e]+)$/.exec(authorization) : null;
  if (!m)
    return Effect.fail(httpError(401, "no_token", "send Authorization: Bearer <device token>"));
  const device = table[sha256Hex(m[1]!)];
  if (!device) return Effect.fail(httpError(401, "bad_token", "the token is not known"));
  return Effect.succeed(device);
}

/// Replace tokens.json through a temp file and a rename, mode 600.
export const writeTokens = Effect.fn("writeTokens")(function* (path: string, table: TokenTable) {
  const temp = join(dirname(path), `.tokens.${randomBytes(6).toString("hex")}.json`);
  yield* Effect.acquireUseRelease(
    attempt(() => open(temp, "wx", 0o600)),
    (file) =>
      attempt(() => file.writeFile(`${JSON.stringify(table, null, 2)}\n`)).pipe(
        Effect.andThen(attempt(() => file.sync())),
      ),
    (file) => Effect.promise(() => file.close()),
  );
  yield* attempt(() => chmod(temp, 0o600));
  yield* attempt(() => rename(temp, path));
});

/// Store the hash of a token for a device. The device's old token, if any, stops working.
export function addToken(
  table: TokenTable,
  device: DeviceId,
  token: string,
): Effect.Effect<TokenTable, TokenFileError> {
  if (token.length < MIN_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(token))
    return Effect.fail(
      new TokenFileError({
        message: `a token must be ${MIN_TOKEN_LENGTH} or more printable ASCII characters`,
      }),
    );
  const next = revokeDevice(table, device);
  next[sha256Hex(token)] = device;
  return Effect.succeed(next);
}

export function revokeDevice(table: TokenTable, device: DeviceId): TokenTable {
  return Object.fromEntries(Object.entries(table).filter(([, d]) => d !== device));
}
