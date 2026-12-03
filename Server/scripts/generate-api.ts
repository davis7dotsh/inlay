import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Console, Effect } from "effect";
import { format, resolveConfig } from "prettier";
import { parse } from "yaml";
import { attempt, serverError } from "../src/errors.ts";
import { runScript } from "./run.ts";

// openapi-typescript builds its output with the TypeScript 5 compiler API,
// which TypeScript 7 no longer ships. Load its modules with their `typescript`
// import pointed at the `typescript-5` alias.
const typescript5 = JSON.stringify(Bun.resolveSync("typescript-5", import.meta.dir));
Bun.plugin({
  name: "openapi-typescript on typescript-5",
  setup(build) {
    build.onLoad({ filter: /[\\/]openapi-typescript[\\/]dist[\\/].*\.mjs$/ }, async ({ path }) => ({
      contents: (await Bun.file(path).text()).replace(
        /from\s*["']typescript["']/g,
        `from ${typescript5}`,
      ),
      loader: "js",
    }));
  },
});
const { default: openapiTS, astToString } = await import("openapi-typescript");

const serverDirectory = resolve(import.meta.dir, "..");
const repositoryDirectory = resolve(serverDirectory, "..");
const schemaPath = join(serverDirectory, "api/openapi.yaml");
const swiftConfig = join(serverDirectory, "api/swift-openapi-generator-config.yaml");
const tsOutput = join(serverDirectory, "src/generated/api.ts");
const swiftOutput = join(repositoryDirectory, "Sources/TranscriberAPIWire");
const generatorVersion = "1.13.1";
const generatorRevision = "39d49cf22abab58a07f02bb76808b5d2839b294a";
const options = new Set(process.argv.slice(2));
const supported = new Set(["--check", "--typescript-only", "--swift-only"]);
const check = options.has("--check");

const command = Effect.fn("command")(function* (arguments_: string[]) {
  const code = yield* attempt(
    () =>
      Bun.spawn(arguments_, {
        cwd: repositoryDirectory,
        stdout: "inherit",
        stderr: "inherit",
      }).exited,
  );
  if (code !== 0) return yield* serverError(`API generation failed: ${arguments_[0]}`);
});

const compare = Effect.fn("compare")(function* (expected: string, generated: string) {
  const [existing, next] = yield* Effect.all(
    [attempt(() => readFile(expected, "utf8")), attempt(() => readFile(generated, "utf8"))],
    { concurrency: "unbounded" },
  );
  if (existing !== next) return yield* serverError(`Generated API bindings are stale: ${expected}`);
});

const generate = (staging: string | undefined) =>
  Effect.gen(function* () {
    if (!options.has("--swift-only")) {
      const document = parse(yield* attempt(() => readFile(schemaPath, "utf8")));
      const output = staging ? join(staging, "api.ts") : tsOutput;
      yield* attempt(() => mkdir(dirname(output), { recursive: true }));
      const source = astToString(
        yield* attempt(() => openapiTS(document, { defaultNonNullable: false })),
      );
      const config = yield* attempt(() => resolveConfig(tsOutput));
      const formatted = yield* attempt(() => format(source, { ...config, filepath: tsOutput }));
      yield* attempt(() => writeFile(output, formatted));
      if (check) yield* compare(tsOutput, output);
    }

    if (!options.has("--typescript-only")) {
      // The generator is a Swift development tool. Client builds use committed
      // bindings and only depend on swift-openapi-runtime, not this checkout.
      const generator = join(repositoryDirectory, `.build/openapi-generator-${generatorVersion}`);
      if (!(yield* attempt(() => Bun.file(join(generator, "Package.swift")).exists()))) {
        yield* attempt(() => mkdir(dirname(generator), { recursive: true }));
        yield* command([
          "git",
          "clone",
          "--depth",
          "1",
          "--branch",
          generatorVersion,
          "https://github.com/apple/swift-openapi-generator.git",
          generator,
        ]);
      }
      const { actualRevision, code } = yield* attempt(async () => {
        const revision = Bun.spawn(["git", "-C", generator, "rev-parse", "HEAD"], {
          stdout: "pipe",
          stderr: "inherit",
        });
        const actualRevision = (await new Response(revision.stdout).text()).trim();
        return { actualRevision, code: await revision.exited };
      });
      if (code !== 0 || actualRevision !== generatorRevision) {
        return yield* serverError(
          `Swift API generator checkout must match ${generatorVersion} (${generatorRevision}).`,
        );
      }
      yield* attempt(() =>
        copyFile(
          join(serverDirectory, "api/swift-generator.Package.resolved"),
          join(generator, "Package.resolved"),
        ),
      );
      const output = staging ? join(staging, "swift") : swiftOutput;
      yield* attempt(() => mkdir(output, { recursive: true }));
      yield* command([
        "swift",
        "run",
        "--package-path",
        generator,
        "--configuration",
        "release",
        "swift-openapi-generator",
        "generate",
        schemaPath,
        "--config",
        swiftConfig,
        "--output-directory",
        output,
      ]);
      if (check) {
        const expectedFiles = (yield* attempt(() => readdir(swiftOutput)))
          .filter((name) => name.endsWith(".swift"))
          .sort();
        const generatedFiles = (yield* attempt(() => readdir(output)))
          .filter((name) => name.endsWith(".swift"))
          .sort();
        if (expectedFiles.join("\n") !== generatedFiles.join("\n")) {
          return yield* serverError("The generated Swift API file set is stale.");
        }
        for (const name of generatedFiles)
          yield* compare(join(swiftOutput, name), join(output, name));
      }
    }
    yield* Console.log(check ? "API bindings match the contract." : "Generated API bindings.");
  });

const program = Effect.gen(function* () {
  for (const option of options) {
    if (!supported.has(option))
      return yield* serverError(`Unknown API generation option: ${option}`);
  }
  if (options.has("--typescript-only") && options.has("--swift-only")) {
    return yield* serverError("Select either --typescript-only or --swift-only.");
  }
  // --check generates into a temp folder, removed after.
  if (!check) return yield* generate(undefined);
  return yield* Effect.acquireUseRelease(
    attempt(() => mkdtemp(join(tmpdir(), "transcriber-api-generation-"))),
    (staging) => generate(staging),
    (staging) => Effect.promise(() => rm(staging, { recursive: true, force: true })),
  );
});

runScript(program);
