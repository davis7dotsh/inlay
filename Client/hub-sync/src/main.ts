// The daily sync of this machine's Transcriber archive to the Transcriber Hub.
//   bun src/main.ts [--since <ISO time>] [--only <recording_id>] [--dry-run]
//                   [--hub <url,url>] [--pin sha256/<base64>]
//   bun src/main.ts --delete-dry-run [--out <file.json>]
// It reads the Transcriber and the Wispr Flow records of ~/Transcripts/records.
// --delete-dry-run lists the records the 30-day local delete would let go (delete-dry-run.ts) in a
// JSON file, and logs the counts by reason. It sends no records and deletes nothing.
// Settings: ~/.config/transcriber-hub-client/{config.json, hub-cert.pem, token (mode 600)}.
// Confirms: ~/.local/state/transcriber-hub-client/confirms.sqlite.
// Log: one JSON line per record and one per run, to ~/Library/Logs/transcriber-hub-sync.log and stdout.
// --hub and --pin replace the configured addresses and pin for one run (live checks).
// Exit 0 when the run finished, 75 when it stopped early (the rest wait for the next run), 1 on error.
// An error also goes to GlitchTip, project transcriber-hub-sync (error-reporting.ts), when the DSN is in
// GLITCHTIP_DSN_TRANSCRIBER_HUB_SYNC or in ~/workspace/.env (envsync writes it). With no DSN, or with GlitchTip down,
// the run is the same and keeps its exit code. The flush before exit waits 2 s at most.
import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { BunRuntime } from "@effect/platform-bun";
import { Cause, Effect, Exit } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";
import { messageOf } from "../../../Hub/src/errors.ts";
import { stamp } from "../../../Hub/src/ids.ts";
import { loadTarget } from "./config.ts";
import { ConfirmStore } from "./confirms.ts";
import { deleteDryRun } from "./delete-dry-run.ts";
import {
  dsnFromEnv,
  reportError,
  startErrorReporting,
  stopErrorReporting,
} from "./error-reporting.ts";
import { assertHttps } from "./hub-client.ts";
import { runSync } from "./sync.ts";

const home = homedir();
const { values } = parseArgs({
  options: {
    since: { type: "string" },
    only: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    "delete-dry-run": { type: "boolean", default: false },
    out: { type: "string" },
    hub: { type: "string" },
    pin: { type: "string" },
    config: { type: "string", default: join(home, ".config/transcriber-hub-client") },
    archive: { type: "string", default: join(home, "Transcripts") },
    state: {
      type: "string",
      default: join(home, ".local/state/transcriber-hub-client/confirms.sqlite"),
    },
    log: { type: "string", default: join(home, "Library/Logs/transcriber-hub-sync.log") },
  },
  strict: true,
});

function log(line: Record<string, unknown>) {
  const text = `${JSON.stringify({ time: new Date().toISOString(), ...line })}\n`;
  appendFileSync(values.log, text, { mode: 0o600 });
  process.stdout.write(text);
}

/// The confirm store for the scope of one run, closed after it.
const withStore = <A, E>(use: (store: ConfirmStore) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new ConfirmStore(values.state)),
    use,
    (store) => Effect.sync(() => store.close()),
  );

/// Write the delete dry run's report. One descriptor for the mode and the write: O_NOFOLLOW refuses
/// a symlink at --out, and fchmod makes an existing report owner-only (it fails on a file another
/// user owns) before the truncate, so a refused file keeps its contents.
const writeReport = (out: string, report: string) =>
  Effect.sync(() => mkdirSync(dirname(out), { recursive: true, mode: 0o700 })).pipe(
    Effect.andThen(
      Effect.acquireUseRelease(
        Effect.sync(() =>
          openSync(out, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600),
        ),
        (fd) =>
          Effect.sync(() => {
            fchmodSync(fd, 0o600);
            ftruncateSync(fd, 0); // only after fchmod passed, so a refused file keeps its contents
            writeFileSync(fd, report);
          }),
        (fd) => Effect.sync(() => closeSync(fd)),
      ),
    ),
  );

/// The run, ending with its exit code: 0 when it finished, 75 when it stopped early.
const run = Effect.gen(function* () {
  if (values.since) yield* stamp(values.since); // refuse a bad time before anything else
  if (values.hub) yield* assertHttps(values.hub.split(",")); // refuse an http override before the config is read
  const target = yield* loadTarget(values.config, { hub: values.hub, pin: values.pin });
  yield* assertHttps(target.addresses); // before anything is read or sent
  if (values["delete-dry-run"]) {
    const result = yield* withStore((store) =>
      deleteDryRun({ archiveRoot: values.archive, store, target }),
    );
    const out =
      values.out ??
      join(
        home,
        ".local/state/transcriber-hub-client",
        `delete-dry-run-${new Date().toISOString().replaceAll(":", "")}.json`,
      );
    yield* writeReport(
      out,
      `${JSON.stringify({ generated_at: new Date().toISOString(), ...result }, null, 1)}\n`,
    );
    const { entries, ...summary } = result;
    log({ event: "delete_dry_run", ...summary, records: entries.length, out });
    return result.stopped ? 75 : 0;
  }
  const summary = yield* withStore((store) =>
    runSync({
      archiveRoot: values.archive,
      store,
      target,
      since: values.since ?? null,
      only: values.only ?? null,
      dryRun: values["dry-run"],
      log,
    }),
  );
  log({
    ...summary,
    since: values.since ?? null,
    only: values.only ?? null,
    dry_run: values["dry-run"],
  });
  return summary.stopped ? 75 : 0;
});

/// The job's one runner: start error reporting, run, report a failure (a log line and GlitchTip),
/// flush the SDK, then exit with the run's code.
const program = Effect.gen(function* () {
  yield* startErrorReporting({
    source: "transcriber-hub-sync",
    log: (line) => log({ event: "errors", detail: line }),
    readDsn: dsnFromEnv("GLITCHTIP_DSN_TRANSCRIBER_HUB_SYNC", join(home, "workspace", ".env")),
  });
  const code = yield* run.pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        const error = Cause.squash(cause);
        log({ event: "run", error: messageOf(error).slice(0, 300) });
        reportError(error, "run");
        return 1;
      }),
    ),
  );
  yield* stopErrorReporting;
  return code;
});

const teardown: Teardown = (exit, onExit) =>
  Exit.isSuccess(exit) && typeof exit.value === "number"
    ? onExit(exit.value)
    : defaultTeardown(exit, onExit);

BunRuntime.runMain(program, { teardown });
