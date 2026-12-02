import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Config, Console, Effect } from "effect";
import { attempt, serverError } from "../src/errors.ts";
import { runScript } from "./run.ts";
import { standaloneBuildSettings } from "./standalone-build-settings.ts";

const targets = ["bun-darwin-arm64", "bun-linux-x64", "bun-linux-arm64"] as const;
const currentTarget = Effect.suspend(() => {
  if (process.platform === "darwin" && process.arch === "arm64") return Effect.succeed(targets[0]);
  if (process.platform === "linux" && process.arch === "x64") return Effect.succeed(targets[1]);
  if (process.platform === "linux" && process.arch === "arm64") return Effect.succeed(targets[2]);
  return Effect.fail(
    serverError("Supported server packages are Apple Silicon macOS and Linux x64/arm64."),
  );
});
const options = Effect.fn("options")(function* (arguments_: string[]) {
  let all = false;
  let target: (typeof targets)[number] | undefined;
  let outfile: string | undefined;
  for (let index = 0; index < arguments_.length; index++) {
    const argument = arguments_[index];
    if (argument === "--all") {
      all = true;
      continue;
    }
    if (argument === "--target" || argument?.startsWith("--target=")) {
      const value = argument === "--target" ? arguments_[++index] : argument.slice(9);
      target = targets.find((candidate) => candidate === value);
      if (!target)
        return yield* serverError(`Unsupported target: ${value}. Use ${targets.join(", ")}.`);
      continue;
    }
    if (argument === "--outfile" || argument?.startsWith("--outfile=")) {
      outfile = argument === "--outfile" ? arguments_[++index] : argument.slice(10);
      if (!outfile) return yield* serverError("--outfile requires a path.");
      continue;
    }
    return yield* serverError(`Unknown build argument: ${argument}.`);
  }
  if (all && (target || outfile))
    return yield* serverError("--all cannot be combined with --target or --outfile.");
  return { all, target, outfile };
});

const program = Effect.gen(function* () {
  const configuration = yield* options(process.argv.slice(2));
  const version = yield* Config.String("TRANSCRIBER_SERVER_VERSION").pipe(
    Config.withDefault("0.0.0-dev"),
  );
  const projectDirectory = resolve(import.meta.dirname, "../..");
  const selectedTargets = configuration.all
    ? targets
    : [configuration.target ?? (yield* currentTarget)];
  for (const target of selectedTargets) {
    const compileTarget = target === "bun-linux-x64" ? "bun-linux-x64-baseline" : target;
    const outfile = configuration.all
      ? resolve(
          projectDirectory,
          "build/server-coordinators",
          target.slice(4),
          "transcriber-server",
        )
      : resolve(
          configuration.outfile ?? resolve(projectDirectory, "build/server/transcriber-server"),
        );
    yield* attempt(() => mkdir(dirname(outfile), { recursive: true }));
    const result = yield* attempt(() =>
      Bun.build({
        ...standaloneBuildSettings(version),
        compile: { target: compileTarget, outfile, autoloadDotenv: false, autoloadBunfig: false },
      }),
    );
    if (!result.success) {
      for (const message of result.logs) yield* Console.error(message);
      return 1;
    }
    yield* Console.log(`Built ${target}: ${outfile}`);
  }
  return 0;
});

runScript(program);
