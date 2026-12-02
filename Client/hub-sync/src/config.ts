// The client's settings: ~/.config/transcriber-hub-client/{config.json, hub-cert.pem, token (mode 600)}.
// config.json: { "addresses": ["https://...:8797", ...], "pin": "sha256/<base64>" }
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { attempt, jobError } from "../../../Hub/src/errors.ts";
import type { HubTarget } from "./hub-client.ts";

/// config.json: the hub addresses in the order to try, and the pin of the hub's key.
const ConfigFile = Schema.Struct({ addresses: Schema.Array(Schema.String), pin: Schema.String });
const isConfigFile = Schema.is(ConfigFile);

/// hub and pin replace the configured addresses and pin for one run (live checks).
export const loadTarget = Effect.fn("loadTarget")(function* (
  configDir: string,
  override: { hub?: string | undefined; pin?: string | undefined } = {},
) {
  const text = yield* attempt(() => readFile(join(configDir, "config.json"), "utf8"));
  const config = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: (e) => jobError(e instanceof Error ? e.message : String(e)),
  });
  if (!isConfigFile(config))
    return yield* jobError("config.json must hold addresses (a list of URLs) and pin");
  const tokenPath = join(configDir, "token");
  const mode = yield* Effect.try({
    try: () => statSync(tokenPath).mode,
    catch: (cause) => jobError(cause instanceof Error ? cause.message : String(cause)),
  });
  if (mode & 0o077) return yield* jobError(`${tokenPath} must be mode 600`);
  const token = (yield* attempt(() => readFile(tokenPath, "utf8"))).trim();
  if (!token) return yield* jobError(`${tokenPath} is empty`);
  const addresses: string[] = override.hub ? override.hub.split(",") : [...config.addresses];
  const pin = override.pin ?? config.pin;
  if (!/^sha256\/[A-Za-z0-9+/]{43}=$/.test(pin))
    return yield* jobError("the pin must be sha256/<base64>");
  const target: HubTarget = {
    addresses,
    pin,
    token,
    ca: yield* attempt(() => readFile(join(configDir, "hub-cert.pem"), "utf8")),
  };
  return target;
});
