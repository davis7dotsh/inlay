// Serve the hub over TLS on each address of HUB_HOSTS (the LAN and tailnet addresses), never on a
// wildcard address. Settings (environment, read through Config):
//   HUB_HOSTS   comma list of addresses to listen on. Required.
//   HUB_PORT    default 8797
//   HUB_DB      default ~/data/transcripts/transcripts.sqlite
//   HUB_SHARE   default ~/mnt/nas-transcripts
//   HUB_CONFIG  default ~/.config/transcriber-hub (tokens.json, tls/cert.pem, tls/key.pem)
//   HUB_VIEWER_PORT  default 8798. The read-only viewer API (viewer.ts) listens on 127.0.0.1 only,
//                    over plain HTTP for Caddy, with its own readonly database handle.
//   HUB_NAS_STATUS   default ~/data/transcripts/nas-status.json, the NAS status job's file
// The hub writes the time of each 200 POST /v1/records to HUB_CONFIG/last-sync.json, which the NAS
// status job (nas-status.ts) reads.
// This is the hub's one runner: runCli runs it until SIGINT or SIGTERM, and the release step lets
// requests in flight finish (at most 60 s), then closes the databases.
import { homedir } from "node:os";
import { join } from "node:path";
import { Config, Data, Effect } from "effect";
import { IoError } from "./errors.ts";
import { createHub } from "./hub.ts";
import { runCli } from "./run.ts";
import { openStore } from "./store.ts";
import { createViewer, openViewerDb } from "./viewer.ts";

/// HUB_HOSTS is empty or holds a wildcard address.
class HostsError extends Data.TaggedError("HostsError")<{ readonly message: string }> {}

const home = homedir();
/// A setting that an empty value leaves at its default, as `process.env[name] || fallback` did.
const setting = (name: string, fallback: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Config.map((value) => value || fallback),
  );

const HubEnv = Config.all({
  hosts: Config.String("HUB_HOSTS").pipe(Config.withDefault("")),
  port: setting("HUB_PORT", "8797"),
  configDir: setting("HUB_CONFIG", join(home, ".config/transcriber-hub")),
  dbPath: setting("HUB_DB", join(home, "data/transcripts/transcripts.sqlite")),
  shareRoot: setting("HUB_SHARE", join(home, "mnt/nas-transcripts")),
  viewerPort: setting("HUB_VIEWER_PORT", "8798"),
  nasStatusPath: setting("HUB_NAS_STATUS", join(home, "data/transcripts/nas-status.json")),
});

const line = (body: Record<string, unknown>) =>
  `${JSON.stringify({ time: new Date().toISOString(), ...body })}\n`;

const serve = Effect.gen(function* () {
  const env = yield* HubEnv;
  const hosts = env.hosts
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (!hosts.length)
    return yield* new HostsError({ message: "set HUB_HOSTS to the addresses to listen on" });
  for (const h of hosts)
    if (["0.0.0.0", "::", "[::]", ""].includes(h))
      return yield* new HostsError({ message: `HUB_HOSTS must not hold the wildcard ${h}` });
  const port = Number(env.port);
  const db = yield* Effect.acquireRelease(openStore(env.dbPath), (db) =>
    Effect.sync(() => db.close()),
  );
  const hub = createHub({
    db,
    shareRoot: env.shareRoot,
    tokensPath: join(env.configDir, "tokens.json"),
    syncStatePath: join(env.configDir, "last-sync.json"),
  });
  const tls = {
    cert: Bun.file(join(env.configDir, "tls/cert.pem")),
    key: Bun.file(join(env.configDir, "tls/key.pem")),
  };

  const servers: ReturnType<typeof Bun.serve>[] = [];
  yield* Effect.sync(() => {
    for (const hostname of hosts)
      servers.push(
        Bun.serve({
          hostname,
          port,
          tls,
          maxRequestBodySize: 512 * 1024 * 1024,
          idleTimeout: 120,
          fetch: hub.fetch,
        }),
      );
    process.stdout.write(line({ event: "listening", hosts, port }));
  });

  /// The viewer listener. It starts after the client listeners, and a failure to start it is logged
  /// and leaves the client listeners serving.
  const viewerPort = Number(env.viewerPort);
  yield* Effect.acquireRelease(
    Effect.try({
      try: () => openViewerDb(env.dbPath),
      catch: (cause) => new IoError({ cause }),
    }),
    (viewerDb) => Effect.sync(() => viewerDb.close()),
  ).pipe(
    Effect.flatMap((viewerDb) =>
      Effect.try({
        try: () => {
          const viewer = createViewer({
            db: viewerDb,
            shareRoot: env.shareRoot,
            staticRoot: join(import.meta.dir, "../viewer"),
            nasStatusPath: env.nasStatusPath,
          });
          servers.push(
            Bun.serve({
              hostname: "127.0.0.1",
              port: viewerPort,
              idleTimeout: 120,
              maxRequestBodySize: 64 * 1024,
              fetch: viewer.fetch,
              error: () =>
                Response.json(
                  { error: "internal" },
                  {
                    status: 500,
                    headers: {
                      "Cache-Control": "no-store",
                      "Content-Security-Policy": "default-src 'self'",
                    },
                  },
                ),
            }),
          );
          process.stdout.write(
            line({ event: "listening", listener: "viewer", host: "127.0.0.1", port: viewerPort }),
          );
        },
        catch: (cause) => new IoError({ cause }),
      }),
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        const message =
          error.cause instanceof Error ? error.cause.message.slice(0, 300) : "unknown";
        process.stderr.write(line({ event: "error", listener: "viewer", message }));
      }),
    ),
  );
  // Added last, so it runs first: let requests in flight finish (at most 60 s), then the
  // databases close.
  yield* Effect.addFinalizer(() =>
    Effect.promise(() =>
      Promise.race([Promise.all(servers.map((s) => s.stop())), Bun.sleep(60_000)]),
    ),
  );
  return yield* Effect.never;
}).pipe(Effect.scoped);

runCli(serve, { interruptExitCode: 0 });
