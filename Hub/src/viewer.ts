// The read-only viewer API that main.ts serves on 127.0.0.1:8798 for transcripts.lascari.dev. It
// has its own handler and its own readonly database handle, so no /v1 write route reaches it.
//   GET /, /insights, /nas    Hub/viewer/index.html     GET /app.js, /style.css   Hub/viewer files
//   GET /api/records?q=&source=&mode=&from=&to=&audio=&page=   20 rows per page, newest first.
//                             With q, the fused search of /v1/search, filtered before its top 20 cut.
//                             q has at most 200 characters and 16 words, else 400 q_too_long.
//   GET /api/records/<id>     one recording, its transcriptions, cleanups, audio row and device
//   GET /audio/<sha256>.flac  the FLAC, with 206 for a Range request. 503 nas_window 10:57-12:00 UTC
//   GET /api/insights         words per minute, total words, takes and words per app
//   GET /api/nas              the status file of the daily NAS status job
// Every method but GET and HEAD gets 405. Every response carries Cache-Control: no-store and
// Content-Security-Policy: default-src 'self'. Each route catches its own errors and answers 500, so a
// viewer bug never stops the hub. It logs one line per request (time, listener, route, status) and
// never a query or a text.
// fetch is the one runner of a viewer request: it runs the request's Effect and turns its Exit
// into a Response.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { constants } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Deferred, Effect, Exit, Schema } from "effect";
import {
  attempt,
  codeOf,
  describeFailure,
  httpError,
  httpFailure,
  IoError,
  type HttpError,
} from "./errors.ts";
import { insights, type Insights } from "./insights.ts";
import { parseRecordingId, type Sha256 } from "./record.ts";
import { search, snippet, tokens, type RecordingFilter } from "./search.ts";
import { ArtifactReader, type Clock } from "./share.ts";

export type ViewerConfig = {
  db: Database;
  shareRoot: string;
  /// The folder of index.html, app.js and style.css (cp4).
  staticRoot: string;
  /// The file the daily NAS status job writes (cp5).
  nasStatusPath: string;
  clock?: Clock;
  log?: (line: string) => void;
};

const PAGE_SIZE = 20;
const MAX_PAGE = 100_000;
const INSIGHTS_TTL_MS = 60_000;
const MAX_STATUS_BYTES = 1 << 20;
const MAX_STATIC_BYTES = 8 << 20;
/// The longest search: each word adds FTS5 work that runs on the thread of the client listener.
const MAX_Q_LENGTH = 200;
const MAX_Q_WORDS = 16;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
/// Open for reading, never through a link, and never waiting on a FIFO or a device.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const SHA_FLAC = /^\/audio\/([0-9a-f]{64})\.flac$/;
const RECORD = /^\/api\/records\/([^/]+)$/;
const WISPR = "Wispr Flow";

const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'self'",
  "X-Content-Type-Options": "nosniff",
};

const HTML = { file: "index.html", type: "text/html; charset=utf-8" };
const STATIC = new Map<string, { file: string; type: string }>([
  ["/", HTML],
  ["/index.html", HTML],
  ["/insights", HTML],
  ["/nas", HTML],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/style.css", { file: "style.css", type: "text/css; charset=utf-8" }],
]);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...BASE_HEADERS, ...headers } });

/// The viewer's database handle: opened readonly, and query_only on top, so no statement can write.
export function openViewerDb(path: string): Database {
  const db = new Database(path, { readonly: true, strict: true });
  db.exec("PRAGMA query_only = ON");
  db.exec("PRAGMA busy_timeout = 10000");
  return db;
}

/// The filters of /api/records, parsed. Each one is absent or a known value.
const Filters = Schema.Struct({
  source: Schema.mutableKey(Schema.optionalKey(Schema.Literals(["transcriber", "wispr-flow"]))),
  mode: Schema.mutableKey(
    Schema.optionalKey(
      Schema.Union([
        Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("none")) }),
        Schema.Struct({
          kind: Schema.mutableKey(Schema.Literal("value")),
          value: Schema.mutableKey(Schema.String),
        }),
      ]),
    ),
  ),
  from: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  to: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  audio: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
});
type Filters = typeof Filters.Type;

const PARAMS = new Set(["q", "source", "mode", "from", "to", "audio", "page"]);
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

const badFilter = (message: string) => httpError(400, "bad_filter", message);

/// The UTC start of a day given as YYYY-MM-DD in the years 2000 to 2100, plus a number of days, as
/// stored in recorded_at. The year bound keeps the result a 4-digit year that sorts as text.
function dayStart(value: string, name: string, plusDays = 0): Effect.Effect<string, HttpError> {
  const m = DAY.exec(value);
  const [y, mo, d] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  const time = new Date(Date.UTC(y, mo - 1, d));
  if (!m || time.getUTCFullYear() !== y || time.getUTCMonth() !== mo - 1 || time.getUTCDate() !== d)
    return Effect.fail(badFilter(`${name} must be a date YYYY-MM-DD`));
  if (y < MIN_YEAR || y > MAX_YEAR)
    return Effect.fail(badFilter(`${name} must be in the years ${MIN_YEAR} to ${MAX_YEAR}`));
  return Effect.succeed(new Date(time.getTime() + plusDays * 86_400_000).toISOString());
}

const parseFilters = Effect.fn("parseFilters")(function* (db: Database, params: URLSearchParams) {
  for (const key of params.keys())
    if (!PARAMS.has(key)) return yield* badFilter(`unknown parameter ${key.slice(0, 40)}`);
  const filters: Filters = {};
  const source = params.get("source") ?? "";
  if (source === "transcriber" || source === "wispr-flow") filters.source = source;
  else if (source) return yield* badFilter("source must be transcriber or wispr-flow");
  const mode = params.get("mode") ?? "";
  if (mode === "none") filters.mode = { kind: "none" };
  else if (mode) {
    const known = db
      .query<{ mode: string }, []>("select distinct mode from recordings where mode is not null")
      .all()
      .map((r) => r.mode);
    if (!known.includes(mode))
      return yield* badFilter(`mode must be none or one of ${known.join(", ")}`);
    filters.mode = { kind: "value", value: mode };
  }
  const from = params.get("from") ?? "";
  if (from) filters.from = yield* dayStart(from, "from");
  const to = params.get("to") ?? "";
  if (to) filters.to = yield* dayStart(to, "to", 1);
  const audio = params.get("audio") ?? "";
  if (audio === "1" || audio === "0") filters.audio = audio === "1";
  else if (audio) return yield* badFilter("audio must be 1 or 0");
  return filters;
});

/// A Wispr Flow take: one with a Wispr Flow transcription, or a take with no mode and no
/// transcription at all. Wispr Flow takes with empty text have no transcription row (importer.py
/// and hub-sync archive.ts store none), and every Wispr Flow take has no mode. A Transcriber take
/// with a transcription is never matched, so its source stays transcriber.
const IS_WISPR =
  "(exists (select 1 from transcriptions t where t.recording_id = r.recording_id and t.provider = ?)" +
  " or (r.mode is null and not exists" +
  " (select 1 from transcriptions t where t.recording_id = r.recording_id)))";

function filterSql(filters: Filters): RecordingFilter {
  const where: string[] = [];
  const args: SQLQueryBindings[] = [];
  if (filters.source) {
    where.push(filters.source === "wispr-flow" ? IS_WISPR : `not ${IS_WISPR}`);
    args.push(WISPR);
  }
  if (filters.mode?.kind === "none") where.push("r.mode is null");
  if (filters.mode?.kind === "value") {
    where.push("r.mode = ?");
    args.push(filters.mode.value);
  }
  if (filters.from) {
    where.push("r.recorded_at >= ?");
    args.push(filters.from);
  }
  if (filters.to) {
    where.push("r.recorded_at < ?");
    args.push(filters.to);
  }
  if (filters.audio !== undefined)
    where.push(filters.audio ? "r.audio_sha256 is not null" : "r.audio_sha256 is null");
  return { where: where.length ? where.join(" and ") : "1", args };
}

const ListRow = Schema.Struct({
  recording_id: Schema.mutableKey(Schema.String),
  recorded_at: Schema.mutableKey(Schema.NullOr(Schema.String)),
  source: Schema.mutableKey(Schema.String),
  mode: Schema.mutableKey(Schema.NullOr(Schema.String)),
  status: Schema.mutableKey(Schema.String),
  app: Schema.mutableKey(Schema.NullOr(Schema.String)),
  duration_seconds: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  has_audio: Schema.mutableKey(Schema.Number),
  text: Schema.mutableKey(Schema.NullOr(Schema.String)),
});
type ListRow = typeof ListRow.Type;

/// The columns of one list row. text is the newest cleanup, or the newest raw text without one.
const LIST_COLUMNS =
  "select r.recording_id, r.recorded_at," +
  ` case when ${IS_WISPR} then 'wispr-flow' else 'transcriber' end as source,` +
  " r.mode, r.status, r.app, r.duration_seconds, r.audio_sha256 is not null as has_audio," +
  " coalesce((select c.text from cleanups c where c.recording_id = r.recording_id" +
  "   order by c.created_at desc, c.rowid desc limit 1)," +
  "  (select t.text from transcriptions t where t.recording_id = r.recording_id" +
  "   order by t.created_at desc, t.rowid desc limit 1)) as text" +
  " from recordings r";

const PREVIEW_LENGTH = 200;

function listItem({ text, has_audio, ...row }: ListRow) {
  return { ...row, has_audio: has_audio === 1, preview: text?.slice(0, PREVIEW_LENGTH) ?? null };
}

/// The parts of a Range header that this server serves: one range of bytes.
const Range = Schema.Union([
  Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("full")) }),
  Schema.Struct({
    kind: Schema.mutableKey(Schema.Literal("part")),
    start: Schema.mutableKey(Schema.Number),
    end: Schema.mutableKey(Schema.Number),
  }),
  Schema.Struct({ kind: Schema.mutableKey(Schema.Literal("unsatisfiable")) }),
]);
type Range = typeof Range.Type;

/// One range "bytes=a-b", "bytes=a-" or "bytes=-n". Any other header (several ranges, another
/// unit, bad syntax) is ignored, as RFC 9110 allows, and the whole file is sent.
function parseRange(header: string | null, size: number): Range {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (!m[1] && !m[2])) return { kind: "full" };
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "part", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const last = m[2] ? Number(m[2]) : null;
  if (last !== null && last < start) return { kind: "full" };
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "part", start, end: Math.min(last ?? size - 1, size - 1) };
}

export function createViewer(config: ViewerConfig) {
  const clock = config.clock ?? (() => new Date());
  const log = config.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const reader = new ArtifactReader(config.shareRoot, clock);
  const { db } = config;
  let cached: { at: number; value: Insights } | null = null;
  /// The one insights run in progress. Requests that come during a run wait for it.
  let running: Deferred.Deferred<{ at: number; value: Insights }> | null = null;

  const records = Effect.fn("viewer.records")(function* (url: URL) {
    const params = url.searchParams;
    const filter = filterSql(yield* parseFilters(db, params));
    const q = params.get("q")?.trim() ?? "";
    const pageText = params.get("page") ?? "1";
    const page = /^\d{1,6}$/.test(pageText) ? Number(pageText) : 0;
    if (page < 1 || page > MAX_PAGE) return yield* badFilter(`page must be 1 to ${MAX_PAGE}`);
    if (q.length > MAX_Q_LENGTH || tokens(q).length > MAX_Q_WORDS)
      return yield* httpError(
        400,
        "q_too_long",
        `q must have at most ${MAX_Q_LENGTH} characters and ${MAX_Q_WORDS} words`,
      );
    if (q) {
      // The fused search gives one page: the top 20, as /v1/search does.
      const one = db.query<ListRow, SQLQueryBindings[]>(`${LIST_COLUMNS} where r.recording_id = ?`);
      const items =
        page === 1
          ? search(db, q, filter).flatMap((hit) => {
              const row = one.get(WISPR, hit.recording_id);
              if (!row) return [];
              const item = listItem(row);
              return [
                {
                  ...item,
                  score: hit.score,
                  snippet: row.text === null ? null : snippet(row.text, q),
                },
              ];
            })
          : [];
      return json({ query: q, total: items.length, page, page_size: PAGE_SIZE, items });
    }
    const total =
      db
        .query<{ n: number }, SQLQueryBindings[]>(
          `select count(*) as n from recordings r where ${filter.where}`,
        )
        .get(...filter.args)?.n ?? 0;
    const rows = db
      .query<ListRow, SQLQueryBindings[]>(
        `${LIST_COLUMNS} where ${filter.where}` +
          " order by r.recorded_at desc, r.recording_id limit ? offset ?",
      )
      .all(WISPR, ...filter.args, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    return json({ total, page, page_size: PAGE_SIZE, items: rows.map(listItem) });
  });

  const notFound = () => httpError(404, "not_found", "no recording has this id");

  const record = Effect.fn("viewer.record")(function* (rawId: string) {
    const id = yield* Effect.try({
      try: () => decodeURIComponent(rawId),
      catch: notFound,
    }).pipe(Effect.flatMap(parseRecordingId), Effect.mapError(notFound));
    const recording = db
      .query<Record<string, unknown>, [string, string]>(
        "select r.*," +
          ` case when ${IS_WISPR} then 'wispr-flow' else 'transcriber' end as source` +
          " from recordings r where r.recording_id = ?",
      )
      .get(WISPR, id);
    if (!recording) return yield* notFound();
    const transcriptions = db
      .query<Record<string, unknown>, [string]>(
        "select transcription_id, recording_id, provider, model, model_version, settings," +
          " created_at, processing_seconds, detected_language, text" +
          " from transcriptions where recording_id = ? order by created_at, rowid",
      )
      .all(id);
    const cleanups = db
      .query<Record<string, unknown>, [string]>(
        "select * from cleanups where recording_id = ? order by created_at, rowid",
      )
      .all(id);
    const audio = db
      .query<Record<string, unknown>, [string]>(
        "select a.* from audio a join recordings r on a.sha256 = r.audio_sha256" +
          " where r.recording_id = ?",
      )
      .get(id);
    // A take with no recorded_at has no device, as in export.ts: it never guesses a later owner.
    const device =
      db
        .query<Record<string, unknown>, [string]>(
          "select d.* from devices d join recordings r on d.device_id = r.device_id" +
            ' where r.recording_id = ? and d."from" <= r.recorded_at' +
            ' order by d."from" desc limit 1',
        )
        .get(id) ?? null;
    return json({ recording, transcriptions, cleanups, audio, device });
  });

  const audio = Effect.fn("viewer.audio")(function* (req: Request, sha: Sha256) {
    const row = db
      .query<{ n: number }, [string]>("select 1 as n from audio where sha256 = ?")
      .get(sha);
    if (!row) return yield* httpError(404, "no_audio", "no audio row has this sha256");
    const artifact = yield* reader.open(sha);
    if (!artifact) return yield* httpError(404, "not_on_share", "the FLAC is not on the share");
    const close = attempt(() => artifact.file.close());
    const range = parseRange(req.headers.get("range"), artifact.size);
    const headers: Record<string, string> = {
      ...BASE_HEADERS,
      "Content-Type": "audio/flac",
      "Accept-Ranges": "bytes",
    };
    if (range.kind === "unsatisfiable") {
      yield* close;
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${artifact.size}` },
      });
    }
    const [start, end] = range.kind === "part" ? [range.start, range.end] : [0, artifact.size - 1];
    headers["Content-Length"] = String(Math.max(0, end - start + 1));
    if (range.kind === "part") headers["Content-Range"] = `bytes ${start}-${end}/${artifact.size}`;
    const status = range.kind === "part" ? 206 : 200;
    if (req.method === "HEAD" || artifact.size === 0) {
      yield* close;
      return new Response(null, { status, headers });
    }
    return new Response(reader.stream(artifact, start, end), { status, headers });
  });

  const insightsRoute = Effect.fn("viewer.insights")(function* () {
    const now = clock().getTime();
    if (!cached || now - cached.at > INSIGHTS_TTL_MS || now < cached.at) {
      if (running === null) {
        const run = Deferred.makeUnsafe<{ at: number; value: Insights }>();
        running = run;
        yield* insights(db).pipe(
          Effect.map((value) => ({ at: now, value })),
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(run, exit)),
          Effect.ensuring(Effect.sync(() => (running = null))),
          Effect.forkDetach,
        );
      }
      cached = yield* Deferred.await(running ?? Deferred.makeUnsafe());
    }
    return json({ computed_at: new Date(cached.at).toISOString(), ...cached.value });
  });

  /// A small regular file opened with READ_FLAGS, then used and closed, or null when there is
  /// none. It never follows a link and never waits on a FIFO.
  const withSmallFile = <A>(
    path: string,
    max: number,
    refuse: () => HttpError,
    use: (opened: {
      file: FileHandle;
      info: Awaited<ReturnType<FileHandle["stat"]>>;
    }) => Effect.Effect<A, HttpError | IoError>,
  ) =>
    Effect.gen(function* () {
      const file = yield* attempt(() => open(path, READ_FLAGS)).pipe(
        Effect.map((f): FileHandle | null => f),
        Effect.catch((error): Effect.Effect<FileHandle | null, HttpError | IoError> => {
          const code = codeOf(error);
          if (code === "ENOENT") return Effect.succeed(null);
          if (code === "ELOOP" || code === "ENXIO" || code === "EOPNOTSUPP")
            return Effect.fail(refuse());
          return Effect.fail(error);
        }),
      );
      if (file === null) return null;
      const handle: FileHandle = file;
      return yield* Effect.acquireUseRelease(
        Effect.succeed(handle),
        (f) =>
          Effect.gen(function* () {
            const info = yield* attempt(() => f.stat());
            if (!info.isFile() || info.size > max) return yield* refuse();
            return yield* use({ file: f, info });
          }),
        (f) => Effect.promise(() => f.close()),
      );
    });

  const nas = Effect.fn("viewer.nas")(function* () {
    const refuse = () =>
      httpError(500, "bad_status_file", "nas-status.json is not a small regular file");
    const reply = yield* withSmallFile(
      config.nasStatusPath,
      MAX_STATUS_BYTES,
      refuse,
      ({ file, info }) =>
        attempt(() => file.readFile("utf8")).pipe(
          Effect.flatMap((text) =>
            Effect.try({
              try: (): unknown => JSON.parse(text),
              catch: (cause) => new IoError({ cause }),
            }),
          ),
          Effect.map((status) =>
            json({ available: true, file_time: info.mtime.toISOString(), status }),
          ),
        ),
    );
    return (
      reply ??
      json({
        available: false,
        reason: "not_yet",
        message: "The NAS status job has not written nas-status.json yet.",
      })
    );
  });

  const staticFile = Effect.fn("viewer.staticFile")(function* (pathname: string) {
    const entry = STATIC.get(pathname);
    if (!entry) return null;
    const path = join(config.staticRoot, entry.file);
    const refuse = () =>
      httpError(403, "link_refused", `${entry.file} is a link, not a file, or not in viewer/`);
    // The viewer folder itself must be a real folder, not a link, or realpath below would
    // follow it and approve a file outside it.
    const root = yield* attempt(() => lstat(config.staticRoot)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!root) return yield* httpError(404, "not_found", `${entry.file} is not built yet`);
    if (root.isSymbolicLink() || !root.isDirectory()) return yield* refuse();
    const res = yield* withSmallFile<Response>(path, MAX_STATIC_BYTES, refuse, ({ file, info }) =>
      Effect.gen(function* () {
        // The file must be the one in the real viewer folder: its real path is <viewer>/<name>,
        // and the open handle is that same file.
        const real = yield* attempt(() => realpath(path));
        const rootReal = yield* attempt(() => realpath(config.staticRoot));
        if (real !== join(rootReal, entry.file)) return yield* refuse();
        const same = yield* attempt(() => stat(real));
        if (same.dev !== info.dev || same.ino !== info.ino) return yield* refuse();
        const bytes = yield* attempt(() => file.readFile());
        return new Response(bytes, { headers: { ...BASE_HEADERS, "Content-Type": entry.type } });
      }),
    );
    if (!res) return yield* httpError(404, "not_found", `${entry.file} is not built yet`);
    return res;
  });

  /// The route of a request. It names the route in at before it runs it, so the log line of a
  /// failed request names the route too.
  function route(
    req: Request,
    url: URL,
    at: { name: string },
  ): Effect.Effect<Response, HttpError | IoError> {
    const { pathname } = url;
    if (req.method !== "GET" && req.method !== "HEAD") {
      at.name = "method";
      return Effect.succeed(json({ error: "method" }, 405, { Allow: "GET, HEAD" }));
    }
    if (pathname === "/api/records") {
      at.name = "/api/records";
      return records(url);
    }
    const r = RECORD.exec(pathname);
    if (r) {
      at.name = "/api/records/:id";
      return record(r[1]!);
    }
    if (pathname.startsWith("/audio/")) {
      at.name = "/audio/:sha";
      const m = SHA_FLAC.exec(pathname);
      if (!m) return Effect.fail(httpError(400, "bad_sha", "send /audio/<64 lowercase hex>.flac"));
      return audio(req, m[1]! as Sha256);
    }
    if (pathname === "/api/insights") {
      at.name = "/api/insights";
      return insightsRoute();
    }
    if (pathname === "/api/nas") {
      at.name = "/api/nas";
      return nas();
    }
    if (STATIC.has(pathname)) at.name = pathname;
    return staticFile(pathname).pipe(
      Effect.map((file) => file ?? json({ error: "not_found" }, 404)),
    );
  }

  /// One request, from its Effect's Exit to the Response and the log line.
  const serve = (req: Request) =>
    Effect.gen(function* () {
      const at = { name: "other" };
      const exit = yield* Effect.exit(Effect.suspend(() => route(req, new URL(req.url), at)));
      let res: Response;
      if (Exit.isSuccess(exit)) res = exit.value;
      else {
        const error = httpFailure(exit.cause);
        if (error) {
          res = json({ error: error.code, message: error.message }, error.status, error.headers);
        } else {
          const { code, message } = describeFailure(exit.cause);
          process.stderr.write(
            `${JSON.stringify({ time: clock().toISOString(), event: "error", listener: "viewer", route: at.name, code, message })}\n`,
          );
          res = json({ error: "internal" }, 500);
        }
      }
      // A HEAD reply keeps the status and headers, and the Content-Length of the GET body, and
      // drops the body. The audio route sets its own Content-Length and sends no body on HEAD.
      if (req.method === "HEAD" && res.body) {
        const full = res;
        const headers = new Headers(full.headers);
        const length = yield* attempt(() => full.arrayBuffer()).pipe(
          Effect.map((body) => String(body.byteLength)),
          Effect.orElseSucceed(() => null),
        );
        if (length === null) headers.delete("Content-Length");
        else headers.set("Content-Length", length);
        res = new Response(null, { status: full.status, headers });
      }
      const status = res.status;
      // A failed log line never fails the request.
      yield* Effect.sync(() =>
        log(
          JSON.stringify({
            time: clock().toISOString(),
            listener: "viewer",
            route: `${req.method.slice(0, 10)} ${at.name}`,
            status,
          }),
        ),
      ).pipe(Effect.ignoreCause);
      return res;
    });

  const fetch = (req: Request): Promise<Response> => Effect.runPromise(serve(req));

  return { fetch };
}
