// One-time post of the Wispr Flow rows that exist only in the import's flow.sqlite snapshot (the
// manifest's "flow-snapshot" entries), with the audio blob of each row and the keys importer.py wrote.
//   bun scripts/snapshot-audio.ts --import <transcripts-nas/import folder> [--log <file>]
// It opens flow-snapshot.sqlite read-only and writes each blob to a temp folder to make its FLAC.
// It stores no confirm: these rows have no archive folder to delete. When the archive later gets a
// folder for one of them, the daily sync posts that folder, and the hub keeps one copy of the audio.
// Log: one JSON line per row and one per run. Exit 0 when every row with audio is confirmed.
import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BunRuntime } from "@effect/platform-bun";
import { Cause, Effect, Schema } from "effect";
import { attempt, jobError } from "../../../Hub/src/errors.ts";
import { sha256Hex } from "../../../Hub/src/record.ts";
import { textShas, wisprPost, wisprRowTexts } from "../src/archive.ts";
import { loadTarget } from "../src/config.ts";
import { HubClient } from "../src/hub-client.ts";
import { clientWindowOpen, confirmMismatches, flacAudio, message } from "../src/sync.ts";

const { values } = parseArgs({
  options: {
    import: { type: "string" },
    config: { type: "string", default: join(homedir(), ".config/transcriber-hub-client") },
    log: { type: "string", default: join(homedir(), "Library/Logs/transcriber-hub-snapshot.log") },
  },
  strict: true,
});

function log(line: Record<string, unknown>) {
  const text = `${JSON.stringify({ time: new Date().toISOString(), ...line })}\n`;
  appendFileSync(values.log, text, { mode: 0o600 });
  process.stdout.write(text);
}

/// One line of the import's manifest.jsonl.
const Entry = Schema.Struct({
  data_from: Schema.String,
  recording_id: Schema.String,
  source_id: Schema.String,
});
const decodeEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(Entry));

const COLUMNS =
  "asrText, formattedText, pastedText, serverFinalizedText, timestamp, status, app, language," +
  " detectedLanguage, duration, audio";
// Row stays a TypeScript type: it uses the type Uint8Array, which has no Schema here.
type Row = {
  asrText: string | null;
  formattedText: string | null;
  pastedText: string | null;
  serverFinalizedText: string | null;
  timestamp: string | null;
  status: string | null;
  app: string | null;
  language: string | null;
  detectedLanguage: string | null;
  duration: number | null;
  audio: Uint8Array | null;
};

const program = Effect.gen(function* () {
  if (!values.import) return yield* jobError("pass --import <transcripts-nas/import folder>");
  const folder = values.import;
  const lines = (yield* attempt(() => readFile(join(folder, "manifest.jsonl"), "utf8")))
    .split("\n")
    .slice(1)
    .filter(Boolean);
  const entries = (yield* Effect.forEach(lines, (l) => decodeEntry(l))).filter(
    (e) => e.data_from === "flow-snapshot",
  );
  const target = yield* loadTarget(values.config);
  const summary = { event: "run", rows: entries.length, no_audio: 0, confirmed: 0, failed: 0 };
  yield* Effect.acquireUseRelease(
    Effect.sync(() => new Database(join(folder, "flow-snapshot.sqlite"), { readonly: true })),
    (snap) =>
      Effect.gen(function* () {
        const byId = snap.query<Row, [string]>(
          `select ${COLUMNS} from History where transcriptEntityId = ?`,
        );
        const byRowid = snap.query<Row, [number]>(`select ${COLUMNS} from History where rowid = ?`);
        const hub = new HubClient(target);
        for (const e of entries) {
          yield* clientWindowOpen(new Date());
          // importer.py snapshot_rows: a row without an ID has the key missing-id:flow.sqlite:<rowid>.
          const missing = /^missing-id:[^:]+:(\d+)$/.exec(e.source_id);
          const v = missing ? byRowid.get(Number(missing[1])) : byId.get(e.source_id);
          const base = { event: "row", recording_id: e.recording_id };
          if (!v) return yield* jobError(`the snapshot has no row for ${e.recording_id}`);
          const audio = v.audio;
          if (!audio) {
            summary.no_audio++;
            log({ ...base, result: "no_audio" });
            continue;
          }
          yield* Effect.acquireUseRelease(
            attempt(() => mkdtemp(join(tmpdir(), "transcriber-hub-snapshot-"))),
            (temp) =>
              Effect.gen(function* () {
                const wav = join(temp, "audio.wav");
                yield* attempt(() => writeFile(wav, audio));
                // One WAV that afconvert cannot read must not stop the rows after it.
                const made = yield* Effect.exit(flacAudio(wav, sha256Hex(audio)));
                if (made._tag === "Failure") {
                  summary.failed++;
                  log({
                    ...base,
                    result: "failed",
                    stage: "prepare",
                    error: message(Cause.squash(made.cause)),
                  });
                  return;
                }
                const a = made.value;
                // A 0-frame blob holds no audio. The import already holds the row's texts.
                if (!a) {
                  summary.no_audio++;
                  log({ ...base, result: "no_audio", frames: 0 });
                  return;
                }
                const post = wisprPost({
                  recordingId: e.recording_id,
                  timestamp: v.timestamp,
                  status: v.status,
                  durationSeconds: v.duration,
                  app: v.app,
                  language: v.language,
                  detectedLanguage: v.detectedLanguage,
                  ...wisprRowTexts(v),
                });
                const p = {
                  post: { ...post, audio: a.audio },
                  recordingId: e.recording_id,
                  textSha256: textShas(post),
                  flacSha: a.flacSha,
                  flacBytes: a.flacBytes,
                  channels: a.channels,
                };
                const facts = {
                  source_sha256: a.audio.source_sha256,
                  flac_sha256: a.flacSha,
                  flac_bytes: a.flacBytes,
                  channels: a.channels.channels,
                  differing_channels: a.channels.differing,
                  silent_channels: a.channels.silent,
                };
                yield* clientWindowOpen(new Date()); // preparation can end inside the window
                yield* hub.post(p.post).pipe(
                  Effect.map((reply) => {
                    const mismatches = confirmMismatches(reply, p);
                    if (mismatches.length) {
                      summary.failed++;
                      log({ ...base, ...facts, result: "failed", stage: "confirm", mismatches });
                    } else {
                      summary.confirmed++;
                      log({ ...base, ...facts, result: "confirmed", hub: hub.address });
                    }
                  }),
                  Effect.catchTag("RecordRefused", (error) =>
                    Effect.sync(() => {
                      summary.failed++;
                      log({
                        ...base,
                        ...facts,
                        result: "failed",
                        status: error.status,
                        code: error.code,
                      });
                    }),
                  ),
                );
              }),
            (temp) => Effect.promise(() => rm(temp, { recursive: true, force: true })),
          );
        }
        log(summary);
      }),
    (snap) => Effect.sync(() => snap.close()),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        log({ ...summary, error: message(Cause.squash(cause)) });
        summary.failed++;
      }),
    ),
  );
  return summary.failed ? 1 : 0;
});

// The script's one runner: exit 0 when every row with audio is confirmed, else 1.
BunRuntime.runMain(
  program.pipe(
    Effect.flatMap((code) => Effect.sync(() => (process.exitCode = code))),
    // A failure before the rows (no --import, an unreadable manifest) is reported on stderr.
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => process.stderr.write(`${Cause.pretty(cause)}\n`)),
    ),
  ),
  { disableErrorReporting: true },
);
