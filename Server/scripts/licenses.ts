import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { Console, Effect } from "effect";
import { attempt, codeOf, serverError } from "../src/errors.ts";
import { runScript } from "./run.ts";

const serverDirectory = resolve(import.meta.dirname, "..");
const output = resolve(
  process.argv[2] ?? resolve(serverDirectory, "../build/server/resources/javascript-LICENSES.txt"),
);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const manifest = Effect.fn("manifest")(function* (directory: string) {
  const text = yield* attempt(() => readFile(join(directory, "package.json"), "utf8"));
  const value = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => serverError(`Invalid package manifest: ${directory}`),
  });
  if (!record(value)) return yield* serverError(`Invalid package manifest: ${directory}`);
  return value;
});
function dependencyNames(value: unknown) {
  return record(value) ? Object.keys(value).sort() : [];
}
const installedPackage = Effect.fn("installedPackage")(function* (name: string, from: string) {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules", name);
    const found = yield* attempt(() => stat(join(candidate, "package.json"))).pipe(
      Effect.map((info) => info.isFile()),
      Effect.catchIf(
        (error) => codeOf(error) === "ENOENT",
        () => Effect.succeed(false),
      ),
    );
    if (found) return yield* attempt(() => realpath(candidate));
    if (dirname(directory) === directory) return undefined;
  }
});
const licenseFiles = Effect.fn("licenseFiles")(function* (directory: string) {
  const paths: string[] = [];
  const add = (path: string): Effect.Effect<void, import("../src/errors.ts").IoError> =>
    Effect.gen(function* () {
      const attributes = yield* attempt(() => stat(path));
      if (attributes.isFile()) paths.push(path);
      else if (attributes.isDirectory()) {
        for (const name of (yield* attempt(() => readdir(path))).sort())
          yield* add(join(path, name));
      }
    });
  for (const name of (yield* attempt(() => readdir(directory))).sort()) {
    if (/^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i.test(name))
      yield* add(join(directory, name));
  }
  return paths;
});

const packages = new Map<
  string,
  { name: string; version: string; license: string; directory: string }
>();
const visit = (
  name: string,
  from: string,
  optional = false,
): Effect.Effect<
  void,
  import("../src/errors.ts").IoError | import("../src/errors.ts").ServerError
> =>
  Effect.gen(function* () {
    const directory = yield* installedPackage(name, from);
    if (!directory) {
      if (optional) return;
      return yield* serverError(
        `Missing runtime dependency ${name}; run bun install --frozen-lockfile.`,
      );
    }
    if (packages.has(directory)) return;
    const package_ = yield* manifest(directory);
    if (typeof package_.name !== "string" || typeof package_.version !== "string")
      return yield* serverError(`Missing package identity: ${directory}`);
    packages.set(directory, {
      name: package_.name,
      version: package_.version,
      license:
        typeof package_.license === "string" ? package_.license : "See upstream license texts.",
      directory,
    });
    for (const dependency of dependencyNames(package_.dependencies))
      yield* visit(dependency, directory);
    for (const dependency of dependencyNames(package_.optionalDependencies))
      yield* visit(dependency, directory, true);
    for (const dependency of dependencyNames(package_.peerDependencies))
      yield* visit(dependency, directory, true);
  });

const program = Effect.gen(function* () {
  const root = yield* manifest(serverDirectory);
  for (const dependency of dependencyNames(root.dependencies))
    yield* visit(dependency, serverDirectory);

  const notices = [
    "Transcriber server JavaScript runtime dependency licenses",
    "Installed versions are pinned by bun.lock. Development-only packages are excluded.",
  ];
  for (const package_ of [...packages.values()].sort(
    (left, right) =>
      left.name.localeCompare(right.name, "en") || left.version.localeCompare(right.version, "en"),
  )) {
    const files = yield* licenseFiles(package_.directory);
    const texts = yield* Effect.forEach(
      files,
      (file) =>
        attempt(() => readFile(file, "utf8")).pipe(
          Effect.map((text) => ({ name: relative(package_.directory, file), text })),
        ),
      { concurrency: "unbounded" },
    );
    if (!texts.length) {
      // A few npm packages ship their license notice only in the README.
      for (const name of (yield* attempt(() => readdir(package_.directory))).sort()) {
        if (!/^readme(?:\..*)?$/i.test(name)) continue;
        const readme = yield* attempt(() => readFile(join(package_.directory, name), "utf8"));
        const section = /^#{1,6}\s+licen[cs]e\b.*$/im.exec(readme);
        if (section)
          texts.push({ name: `${name} (license section)`, text: readme.slice(section.index) });
      }
    }
    if (!texts.length)
      return yield* serverError(
        `No license notice shipped with ${package_.name}@${package_.version}.`,
      );
    notices.push(`\n${"=".repeat(72)}\n${package_.name}@${package_.version} — ${package_.license}`);
    for (const file of texts) notices.push(`\n--- ${file.name} ---\n${file.text.trimEnd()}`);
  }
  yield* attempt(() => mkdir(dirname(output), { recursive: true }));
  yield* attempt(() => writeFile(output, notices.join("\n") + "\n"));
  yield* Console.log(`Collected license texts for ${packages.size} runtime packages: ${output}`);
});

runScript(program);
