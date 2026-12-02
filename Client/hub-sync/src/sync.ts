// One sync run: select every archive record without a stored confirm, or whose texts changed since
// their confirm (Transcriber processed the take again), post each one with its mono FLAC, check the
// confirm against what was sent, and store it. A hub that cannot be reached, a 503
// (the NAS window or an unmounted share), a refused pin or a refused token stops the run; the rest
// wait for the next run. A record that fails on its own is logged and tried again next run.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Schema } from "effect";
import { attempt, jobError, messageOf } from "../../../Hub/src/errors.ts";
import { stamp } from "../../../Hub/src/ids.ts";
import { sha256Hex, type RecordPost, type Sha256 } from "../../../Hub/src/record.ts";
import { windowWait } from "../../../Hub/src/share.ts";
import { readHead, readRecord, recordDirs, type TextSha256 } from "./archive.ts";
import { monoFlac, scanWav, type ChannelResult } from "./audio.ts";
import type { ConfirmedTexts, ConfirmStore } from "./confirms.ts";
import { HubClient, StopRun, type HubTarget, type Stop } from "./hub-client.ts";

export type SyncOptions = {
  archiveRoot: string;
  store: ConfirmStore;
  target: HubTarget;
  since: string | null; // ISO time; records recorded before it are not selected
  only: string | null; // one recording ID
  dryRun: boolean;
  log: (line: Record<string, unknown>) => void;
  now?: () => Date;
};

/// resend: the record has a confirm, but its texts changed since.
export const Selected = Schema.Struct({
  dir: Schema.mutableKey(Schema.String),
  recordingId: Schema.mutableKey(Schema.String),
  recordedAt: Schema.mutableKey(Schema.NullOr(Schema.String)),
  resend: Schema.mutableKey(Schema.Boolean),
});
export type Selected = typeof Selected.Type;

// RunSummary stays a TypeScript type: it uses the imported type Stop.
export type RunSummary = {
  event: "run";
  selected: number;
  confirmed: number;
  failed: number;
  left: number;
  stopped: Stop | null;
  hub: string | null;
};

/// Every record without a stored confirm or whose texts differ from it, oldest first, after --since
/// and narrowed by --only. A folder that cannot be read is reported through onError and left out.
export const selectRecords = Effect.fn("selectRecords")(function* (opts: {
  archiveRoot: string;
  confirmed: Map<string, ConfirmedTexts>;
  since: string | null;
  only: string | null;
  onError: (dir: string, error: unknown) => void;
}) {
  const since = yield* stamp(opts.since);
  const only = opts.only?.toLowerCase() ?? null;
  const out: Selected[] = [];
  for (const dir of yield* recordDirs(opts.archiveRoot)) {
    const picked = yield* Effect.gen(function* () {
      const head = yield* readHead(dir);
      if (only && head.recordingId !== only) return null;
      if (since && (head.recordedAt === null || head.recordedAt < since)) return null;
      const confirmed = opts.confirmed.get(head.recordingId);
      if (confirmed) {
        const now = (yield* readRecord(dir)).textSha256;
        if (now.raw === confirmed.raw && now.clean === confirmed.clean) return null;
      }
      const selected: Selected = { dir, ...head, resend: confirmed !== undefined };
      return selected;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          opts.onError(dir, Cause.squash(cause));
          return null;
        }),
      ),
    );
    if (picked) out.push(picked);
  }
  return out.sort((a, b) => (a.recordedAt ?? "").localeCompare(b.recordedAt ?? ""));
});

/// What a post holds and what its confirm must hold.
// Prepared stays a TypeScript type: it uses the imported type RecordPost.
export type Prepared = {
  post: RecordPost;
  recordingId: string;
  textSha256: TextSha256;
  flacSha: Sha256 | null;
  flacBytes: number | null;
  channels: ChannelResult | null;
};

// FlacAudio stays a TypeScript type: it uses the generic type `NonNullable<RecordPost["audio"]>`.
export type FlacAudio = {
  audio: NonNullable<RecordPost["audio"]>;
  flacSha: Sha256;
  flacBytes: number;
  channels: ChannelResult;
};

/// Scan a source WAV and make its mono FLAC in a temp folder (never in the archive). The post sends
/// the WAV's SHA-256 as audio.source_sha256. A WAV that does not hash to `expected` fails.
/// A WAV with 0 frames holds no audio: it returns null, like a take with no WAV.
export const flacAudio = Effect.fn("flacAudio")(function* (wav: string, expected: Sha256) {
  const scan = yield* scanWav(wav);
  if (scan.sha256 !== expected)
    return yield* jobError("the source WAV does not hash to its listed sha256");
  const frames = Math.floor(scan.layout.dataBytes / scan.layout.blockAlign);
  if (frames === 0) return null;
  return yield* Effect.acquireUseRelease(
    attempt(() => mkdtemp(join(tmpdir(), "transcriber-hub-sync-"))),
    (temp) => monoFlac(wav, temp, frames),
    (temp) => Effect.promise(() => rm(temp, { recursive: true, force: true })),
  ).pipe(
    Effect.map((flac) => {
      const flacSha = sha256Hex(flac);
      const audio: FlacAudio = {
        flacSha,
        flacBytes: flac.length,
        channels: scan.channels,
        audio: {
          sha256: flacSha,
          source_sha256: scan.sha256,
          source_bytes: scan.bytes,
          sample_rate: scan.layout.sampleRate,
          frame_count: frames,
          flac_base64: Buffer.from(flac).toString("base64"),
        },
      };
      return audio;
    }),
  );
});
const prepare = Effect.fn("prepare")(function* (dir: string) {
  const record = yield* readRecord(dir);
  const base = { recordingId: record.recordingId, textSha256: record.textSha256 };
  if (!record.sourceWav)
    return {
      ...base,
      post: { ...record.post, audio: null },
      flacSha: null,
      flacBytes: null,
      channels: null,
    };
  const a = yield* flacAudio(record.sourceWav.path, record.sourceWav.sha256);
  if (!a)
    return {
      ...base,
      post: { ...record.post, audio: null },
      flacSha: null,
      flacBytes: null,
      channels: null,
    };
  const prepared: Prepared = {
    ...base,
    post: { ...record.post, audio: a.audio },
    flacSha: a.flacSha,
    flacBytes: a.flacBytes,
    channels: a.channels,
  };
  return prepared;
});

/// The fields of the hub's reply that differ from what was sent. Empty: the hub holds the record.
export function confirmMismatches(reply: unknown, p: Prepared): string[] {
  if (typeof reply !== "object" || reply === null) return ["reply"];
  const r = reply as Record<string, unknown>; // read field by field below
  const texts =
    typeof r.text_sha256 === "object" && r.text_sha256 !== null
      ? (r.text_sha256 as Record<string, unknown>)
      : {};
  const want: [string, unknown, unknown][] = [
    ["recording_id", r.recording_id, p.recordingId],
    ["flac_sha256", r.flac_sha256, p.flacSha],
    ["text_sha256.raw", texts.raw, p.textSha256.raw],
    ["text_sha256.clean", texts.clean, p.textSha256.clean],
  ];
  return want.filter(([, got, expected]) => got !== expected).map(([field]) => field);
}
export const runSync = Effect.fn("runSync")(function* (opts: SyncOptions) {
  const now = opts.now ?? (() => new Date());
  const selected = yield* selectRecords({
    archiveRoot: opts.archiveRoot,
    confirmed: opts.store.confirmedTexts(),
    since: opts.since,
    only: opts.only,
    onError: (dir, error) =>
      opts.log({ event: "record", dir, result: "unreadable", error: message(error) }),
  });
  const summary: RunSummary = {
    event: "run",
    selected: selected.length,
    confirmed: 0,
    failed: 0,
    left: selected.length,
    stopped: null,
    hub: null,
  };
  if (opts.dryRun) {
    for (const s of selected)
      opts.log({
        event: "record",
        result: "would_send",
        recording_id: s.recordingId,
        recorded_at: s.recordedAt,
        resend: s.resend,
      });
    return summary;
  }
  if (!selected.length) return summary;

  const hub = new HubClient(opts.target);
  const send = Effect.gen(function* () {
    summary.hub = yield* hub.connect();
    for (const s of selected) {
      yield* clientWindowOpen(now());
      const started = Date.now();
      const base = {
        event: "record",
        recording_id: s.recordingId,
        recorded_at: s.recordedAt,
        resend: s.resend,
      };
      const prepared = yield* prepare(s.dir).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            summary.failed++;
            summary.left--;
            opts.log({
              ...base,
              result: "failed",
              stage: "prepare",
              error: message(Cause.squash(cause)),
            });
            return null;
          }),
        ),
      );
      if (prepared === null) continue;
      const p = prepared;
      const facts = {
        flac_sha256: p.flacSha,
        flac_bytes: p.flacBytes,
        channels: p.channels?.channels ?? null,
        differing_channels: p.channels?.differing ?? null,
        silent_channels: p.channels?.silent ?? null,
        has_raw: p.textSha256.raw !== null,
        has_clean: p.textSha256.clean !== null,
      };
      yield* clientWindowOpen(now()); // preparation can end inside the window
      const reply = yield* hub.post(p.post).pipe(
        Effect.catchTag("RecordRefused", (error) =>
          Effect.sync(() => {
            summary.failed++;
            summary.left--;
            opts.log({
              ...base,
              ...facts,
              result: "failed",
              stage: "post",
              status: error.status,
              code: error.code,
              message: error.detail,
            });
            return refusedReply;
          }),
        ),
      );
      if (reply === refusedReply) continue;
      const mismatches = confirmMismatches(reply, p);
      summary.left--;
      if (mismatches.length) {
        summary.failed++;
        opts.log({ ...base, ...facts, result: "failed", stage: "confirm", mismatches });
        continue;
      }
      opts.store.put({
        recording_id: p.recordingId,
        flac_sha256: p.flacSha,
        raw_sha256: p.textSha256.raw,
        clean_sha256: p.textSha256.clean,
        channels: p.channels,
        confirmed_at: now().toISOString(),
        hub: hub.address ?? "",
      });
      summary.confirmed++;
      opts.log({
        ...base,
        ...facts,
        result: "confirmed",
        hub: hub.address,
        ms: Date.now() - started,
      });
    }
  });
  yield* send.pipe(
    Effect.catchTag("StopRun", (error) => Effect.sync(() => (summary.stopped = error.stop))),
  );
  return summary;
});

/// Marks a post that the hub refused, after its log line.
const refusedReply = Symbol("refused");

/// The client stops itself in the NAS window (10:57 to 12:00 UTC) before it sends the next record,
/// the same way the hub would refuse it with 503.
export function clientWindowOpen(at: Date): Effect.Effect<void, StopRun> {
  const wait = windowWait(at);
  return wait > 0
    ? Effect.fail(
        new StopRun({
          stop: { kind: "nas_window", retryAfter: String(wait) },
          message: "stop: nas_window",
        }),
      )
    : Effect.void;
}

export const message = (error: unknown) => messageOf(error).slice(0, 300);
