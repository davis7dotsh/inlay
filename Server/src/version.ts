import { Config } from "effect";

// The standalone build defines TRANSCRIBER_BUILD_VERSION (scripts/standalone-build-settings.ts),
// stamped by scripts/build-server.sh. A source run has no build value, and reads the
// TRANSCRIBER_SERVER_VERSION environment variable through Config.
declare const TRANSCRIBER_BUILD_VERSION: string | undefined;

export const ServerVersion =
  typeof TRANSCRIBER_BUILD_VERSION === "string"
    ? Config.succeed(TRANSCRIBER_BUILD_VERSION)
    : Config.String("TRANSCRIBER_SERVER_VERSION").pipe(Config.withDefault("0.0.0-dev"));
