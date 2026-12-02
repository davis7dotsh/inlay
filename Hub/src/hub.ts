// The hub's routes, as one fetch handler that main.ts serves over TLS and the tests call directly.
//   POST /v1/records                       store one record, reply with the confirm
//   POST /v1/records/{recording_id}/reconfirm  re-hash the FLAC on the share and compare every hash
//                                          (and, when sent, the source WAV's SHA-256)
//   GET  /v1/search?q=...                  keyword search over the cleaned text
//   GET  /healthz                          "ok", no auth
// It logs one line per request (time, route, device_id, status, recording_id) and never a token,
// a header, a query or a text. After each 200 POST /v1/records it writes the time to the sync state
// file (syncStatePath), through a temp file and a rename, so the last client sync survives a log
// rotation and a restart. A failed state write is logged and never fails the sync.
// fetch is the one runner of a request: it runs the request's Effect and turns its Exit into a
// Response.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { Effect, Exit, Semaphore } from "effect";
import { attempt, describeFailure, httpError, httpFailure } from "./errors.ts";
import {
  parseHeld,
  parseRecordPost,
  parseRecordingId,
  type DeviceId,
  type RecordingId,
} from "./record.ts";
import { search } from "./search.ts";
import { Share, windowOpen, type Clock } from "./share.ts";
import { assertWritable, confirmFor, recordingOwner, storedHashes, writeRows } from "./store.ts";
import { deviceFor, readTokens } from "./tokens.ts";

export type HubConfig = {
  db: Database;
  shareRoot: string;
  tokensPath: string;
  /// The file that holds the time of the last 200 POST /v1/records, as {"last_sync": ISO time}.
  syncStatePath?: string;
  clock?: Clock;
  log?: (line: string) => void;
};

export type LogLine = {
  time: string;
  route: string;
  device_id: string | null;
  status: number;
  recording_id: string | null;
};

/// What a request learns as it runs, for its log line. It holds a branded DeviceId, so it stays a
/// TypeScript type.
type Context = { device: DeviceId | null; recording: string | null };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

const RECONFIRM = /^\/v1\/records\/([^/]+)\/reconfirm$/;

export function createHub(config: HubConfig) {
  const clock = config.clock ?? (() => new Date());
  const log = config.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const share = new Share(config.shareRoot, clock);
  const { db } = config;
  /// The state writes, one after another, so a later sync never lands before an earlier one.
  const syncWrites = Semaphore.makeUnsafe(1);

  /// Write the time of a sync to the state file. It never fails and no request waits for it.
  const recordSync = (time: Date) => {
    const path = config.syncStatePath;
    if (!path) return Effect.void;
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    const write = attempt(() =>
      writeFile(temp, `${JSON.stringify({ last_sync: time.toISOString() })}\n`, {
        mode: 0o600,
        flag: "wx",
      }),
    ).pipe(
      Effect.andThen(attempt(() => rename(temp, path))),
      Effect.catchCause((cause) =>
        attempt(() => rm(temp, { force: true })).pipe(
          Effect.ignore,
          Effect.andThen(
            Effect.sync(() => {
              const { message } = describeFailure(cause);
              process.stderr.write(
                `${JSON.stringify({ time: clock().toISOString(), event: "error", route: "sync state", message })}\n`,
              );
            }),
          ),
          // A failed log line never fails the sync.
          Effect.ignoreCause,
        ),
      ),
    );
    return syncWrites.withPermits(1)(write).pipe(Effect.forkDetach, Effect.asVoid);
  };

  const authenticate = (req: Request, ctx: Context) =>
    Effect.gen(function* () {
      const device = yield* deviceFor(
        yield* readTokens(config.tokensPath),
        req.headers.get("authorization"),
      ).pipe(Effect.tapError(() => Effect.sync(() => (ctx.device = null))));
      ctx.device = device;
      return device;
    });

  const body = (req: Request) =>
    Effect.tryPromise({
      try: (): Promise<unknown> => req.json(),
      catch: () => httpError(400, "bad_json", "the body must be complete JSON"),
    });

  const assertOwner = (id: RecordingId, device: DeviceId) =>
    Effect.suspend(() => {
      const owner = recordingOwner(db, id);
      return owner && owner.device_id !== device
        ? Effect.fail(httpError(403, "device_mismatch", "the recording belongs to another device"))
        : Effect.succeed(owner);
    });

  const postRecord = (req: Request, ctx: Context) =>
    Effect.gen(function* () {
      const device = yield* authenticate(req, ctx);
      yield* windowOpen(clock());
      const rows = yield* parseRecordPost(yield* body(req), device);
      ctx.recording = rows.recording.recording_id;
      // Refuse early, before the FLAC upload. writeRows checks again inside its write lock.
      yield* assertWritable(db, rows);
      if (rows.audio) yield* share.putFlac(rows.audio.sha256, rows.audio.flac);
      yield* writeRows(db, rows);
      return json(confirmFor(db, rows));
    });

  const reconfirm = (req: Request, ctx: Context, rawId: string) =>
    Effect.gen(function* () {
      const device = yield* authenticate(req, ctx);
      yield* windowOpen(clock());
      const id = yield* parseRecordingId(decodeURIComponent(rawId));
      ctx.recording = id;
      const held = yield* parseHeld(yield* body(req), id);
      const owner = yield* assertOwner(id, device);
      if (!owner)
        return json({ ok: false, mismatches: [{ field: "recording", expected: id, found: null }] });
      // Read the stored hashes after the awaited FLAC hash, so a concurrent re-send cannot leave
      // the text hashes stale.
      const before = storedHashes(db, id);
      const onShare =
        before.audio_sha256 && before.nas_path ? yield* share.hash(before.nas_path) : null;
      const stored = storedHashes(db, id);
      const mismatches: {
        field: string;
        expected: string | null;
        found: string | string[] | null;
      }[] = [];
      if (held.flac_sha256 !== stored.audio_sha256)
        mismatches.push({
          field: "flac_row",
          expected: held.flac_sha256,
          found: stored.audio_sha256,
        });
      if (stored.audio_sha256 && onShare !== stored.audio_sha256)
        mismatches.push({ field: "flac_file", expected: stored.audio_sha256, found: onShare });
      if (held.source_sha256 !== undefined && held.source_sha256 !== stored.source_sha256)
        mismatches.push({
          field: "source",
          expected: held.source_sha256,
          found: stored.source_sha256,
        });
      for (const field of ["raw", "clean"] as const) {
        const want = held.text_sha256[field];
        const have = stored[field];
        if (want === null ? have.length > 0 : !have.includes(want))
          mismatches.push({ field, expected: want, found: have });
      }
      return json(mismatches.length ? { ok: false, mismatches } : { ok: true });
    });

  const searchRoute = (req: Request, ctx: Context, url: URL) =>
    Effect.gen(function* () {
      yield* authenticate(req, ctx);
      const q = url.searchParams.get("q")?.trim() ?? "";
      if (!q) return yield* httpError(400, "no_query", "send ?q=<words>");
      return json({ results: search(db, q) });
    });

  /// The route of a request and its Effect. The name goes to the log line, also when it fails.
  function route(req: Request, url: URL, ctx: Context) {
    const { pathname } = url;
    if (pathname === "/healthz")
      return {
        name: "GET /healthz",
        run: Effect.succeed(
          req.method === "GET" ? new Response("ok") : json({ error: "method" }, 405),
        ),
      };
    if (pathname === "/v1/records" && req.method === "POST")
      return { name: "POST /v1/records", run: postRecord(req, ctx) };
    const m = RECONFIRM.exec(pathname);
    if (m && req.method === "POST")
      return { name: "POST /v1/records/:id/reconfirm", run: reconfirm(req, ctx, m[1]!) };
    if (pathname === "/v1/search" && req.method === "GET")
      return { name: "GET /v1/search", run: searchRoute(req, ctx, url) };
    return { name: "other", run: Effect.succeed(json({ error: "not_found" }, 404)) };
  }

  /// One request, from its Effect's Exit to the Response, the log line and the sync state write.
  const serve = (req: Request) =>
    Effect.gen(function* () {
      const ctx: Context = { device: null, recording: null };
      const url = new URL(req.url);
      const { name, run } = route(req, url, ctx);
      const exit = yield* Effect.exit(run);
      let res: Response;
      if (Exit.isSuccess(exit)) res = exit.value;
      else {
        const error = httpFailure(exit.cause);
        if (error) {
          res = json({ error: error.code, message: error.message }, error.status, error.headers);
        } else {
          const { code, message } = describeFailure(exit.cause);
          process.stderr.write(
            `${JSON.stringify({ time: clock().toISOString(), event: "error", route: name, code, message })}\n`,
          );
          res = json({ error: "internal" }, 500);
        }
      }
      const line: LogLine = {
        time: clock().toISOString(),
        route: name,
        device_id: ctx.device,
        status: res.status,
        recording_id: ctx.recording,
      };
      log(JSON.stringify(line));
      if (name === "POST /v1/records" && res.status === 200) yield* recordSync(clock());
      return res;
    });

  const fetch = (req: Request): Promise<Response> => Effect.runPromise(serve(req));

  return { fetch };
}
