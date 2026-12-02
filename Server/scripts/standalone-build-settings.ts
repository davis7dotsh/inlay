import { resolve } from "node:path";

// Production and the compiled worker probe share this manifest so removing a
// worker entry or changing its embedded path fails the packaging check.
// version is the build's TRANSCRIBER_SERVER_VERSION, which the binary reports (src/version.ts).
export function standaloneBuildSettings(
  version: string,
  entrypoint = resolve(import.meta.dirname, "../src/main.ts"),
) {
  return {
    root: resolve(import.meta.dirname, "../src"),
    entrypoints: [entrypoint, resolve(import.meta.dirname, "../src/domain/correction-worker.ts")],
    minify: true,
    sourcemap: "inline" as const,
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      TRANSCRIBER_BUILD_VERSION: JSON.stringify(version),
    },
  };
}
