import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { Effect, Exit } from "effect";
import {
  MAXIMUM_ARTIFACT_BYTES,
  MAXIMUM_CHUNK_BYTES,
  MAXIMUM_DICTIONARY_BYTES,
  type WisprFlowArtifactName,
} from "./api.ts";
import { errorOf, serviceError, ServiceError } from "./errors.ts";
import { logError } from "./log.ts";
import type { GenerationService } from "./generation-service.ts";
import { validateBody } from "./validation.ts";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const identifier = (value: string): Effect.Effect<string, ServiceError> =>
  uuidPattern.test(value)
    ? Effect.succeed(value.toLowerCase())
    : Effect.fail(serviceError(400, "invalid_id", "A recording ID must be a UUID."));
const integer = (value: string | undefined) =>
  value !== undefined && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : undefined;
export function isLoopbackAuthority(value: string | undefined) {
  if (!value) return false;
  const match = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/i.exec(value);
  return (
    !!match && (match[2] === undefined || (Number(match[2]) >= 1 && Number(match[2]) <= 65535))
  );
}
const equal = (left: string, right: string) => {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
const bytes = (value: unknown): Effect.Effect<Buffer, ServiceError> =>
  Buffer.isBuffer(value)
    ? Effect.succeed(value)
    : Effect.fail(serviceError(400, "invalid_chunk", "Supply a binary request body."));
const artifactNames = new Set<WisprFlowArtifactName>([
  "source.json",
  "source.wav",
  "opus.json",
  "screenshot.png",
  "built-in-audio.bin",
]);
const artifactName = (value: string): Effect.Effect<WisprFlowArtifactName, ServiceError> =>
  artifactNames.has(value as WisprFlowArtifactName)
    ? Effect.succeed(value as WisprFlowArtifactName)
    : Effect.fail(
        serviceError(400, "invalid_source_artifact", "Choose an allowlisted source artifact."),
      );

/** The reply for a failure: a ServiceError keeps its status, code and message; anything else is 500. */
function sendFailure(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  if (error instanceof ServiceError) {
    if (error.status >= 500)
      logError("request_failed", error, {
        route: request.routeOptions.url,
        method: request.method,
        status: error.status,
      });
    return reply.code(error.status).send({ code: error.code, message: error.message });
  }
  logError("request_failed", error, {
    route: request.routeOptions.url,
    method: request.method,
    status: 500,
  });
  return reply
    .code(500)
    .send({ code: "internal_error", message: "The server could not complete this request." });
}

/**
 * The one runner of a request: it runs the route's Effect and turns its Exit into what Fastify
 * expects, the value to send or a reply.
 */
const handle =
  <Request extends FastifyRequest, A, E>(
    route: (request: Request, reply: FastifyReply) => Effect.Effect<A, E>,
  ) =>
  async (request: Request, reply: FastifyReply) => {
    const exit = await Effect.runPromiseExit(route(request, reply));
    return Exit.isSuccess(exit) ? exit.value : sendFailure(request, reply, errorOf(exit.cause));
  };

type IDParams = { id: string };
type IDRequest = FastifyRequest<{ Params: IDParams }>;
export function createHTTPServer(service: GenerationService, token?: string) {
  const app = Fastify({ logger: false, bodyLimit: 262_144 });
  const parseJSON = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    if (body === "") done(null, undefined);
    else void parseJSON(request, typeof body === "string" ? body : body.toString("utf8"), done);
  });
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );
  app.addHook("onRequest", async (request, reply) => {
    const refuse = (status: number, code: string, message: string) =>
      sendFailure(request, reply, serviceError(status, code, message));
    if (
      token === undefined &&
      (!isLoopbackAuthority(request.headers.host) ||
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? ""))
    ) {
      return refuse(403, "host_rejected", "Tokenless connections must address localhost directly.");
    }
    if (
      request.url.split("?")[0] !== "/v1/health" &&
      token !== undefined &&
      !equal(request.headers.authorization ?? "", `Bearer ${token}`)
    ) {
      return refuse(401, "unauthorized", "Connect with the server's access token.");
    }
    if (request.headers.origin !== undefined)
      return refuse(
        403,
        "origin_rejected",
        "Browser origins are not supported by this native-client API.",
      );
  });
  app.addHook("onSend", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
  });
  // Fastify's own failures (a body over its limit, JSON it cannot parse) arrive here. Route
  // failures are replied by the runner.
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ServiceError) return sendFailure(request, reply, error);
    const failure = error as { code?: string; statusCode?: number };
    if (failure.code === "FST_ERR_CTP_BODY_TOO_LARGE")
      return reply
        .code(413)
        .send({ code: "body_too_large", message: "The request exceeded its size limit." });
    if (failure.statusCode && failure.statusCode >= 400 && failure.statusCode < 500) {
      return reply.code(failure.statusCode).send({
        code: `http_${failure.statusCode}`,
        message: "The request could not be accepted.",
      });
    }
    return sendFailure(request, reply, error);
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ code: "http_404", message: "Not found." }),
  );

  app.get(
    "/v1/health",
    handle(() => service.health()),
  );
  app.get(
    "/v1/preferences",
    handle(() => service.getPreferences()),
  );
  app.put(
    "/v1/preferences",
    handle((request) =>
      validateBody("PreferencesSnapshot", request.body).pipe(
        Effect.flatMap((update) => service.updatePreferences(update)),
      ),
    ),
  );
  app.post(
    "/v1/generations",
    handle((request, reply) =>
      validateBody("CreateGenerationRequest", request.body).pipe(
        Effect.flatMap((body) => service.create(body)),
        Effect.map((record) => reply.code(201).send(record)),
      ),
    ),
  );
  app.get(
    "/v1/generations",
    handle(
      (
        request: FastifyRequest<{
          Querystring: { limit?: string; before?: string; source?: string };
        }>,
      ) =>
        Effect.suspend(() => {
          const limit = request.query.limit === undefined ? 50 : integer(request.query.limit);
          if (limit === undefined)
            return Effect.fail(serviceError(400, "invalid_limit", "Invalid history page size."));
          return service.history(limit, request.query.before, request.query.source);
        }),
    ),
  );
  app.get(
    "/v1/generations/:id",
    handle((request: IDRequest) =>
      identifier(request.params.id).pipe(Effect.flatMap((id) => service.get(id))),
    ),
  );
  app.post(
    "/v1/generations/:id/audio/:kind",
    { bodyLimit: MAXIMUM_CHUNK_BYTES },
    handle(
      (
        request: FastifyRequest<{
          Params: IDParams & { kind: string };
          Querystring: { sequence?: string; sampleRate?: string; channels?: string };
        }>,
      ) =>
        Effect.gen(function* () {
          const kind = request.params.kind;
          const sequence = integer(request.query.sequence),
            sampleRate = integer(request.query.sampleRate),
            channels = integer(request.query.channels);
          if (
            (kind !== "inference" && kind !== "original") ||
            sequence === undefined ||
            sampleRate === undefined ||
            channels === undefined
          ) {
            return yield* serviceError(
              400,
              "invalid_audio_parameters",
              "Supply audio kind, sequence, sampleRate and channels.",
            );
          }
          const id = yield* identifier(request.params.id);
          const body = yield* bytes(request.body);
          return yield* service.appendAudio(id, kind, sequence, { sampleRate, channels }, body);
        }),
    ),
  );
  app.post(
    "/v1/generations/:id/finish",
    handle((request: IDRequest, reply) =>
      Effect.gen(function* () {
        const id = yield* identifier(request.params.id);
        const body = yield* validateBody("FinishGenerationRequest", request.body);
        return reply.code(202).send(yield* service.finish(id, body));
      }),
    ),
  );
  app.post(
    "/v1/generations/:id/cancel",
    handle((request: IDRequest) =>
      identifier(request.params.id).pipe(Effect.flatMap((id) => service.cancel(id))),
    ),
  );
  app.post(
    "/v1/generations/:id/reprocess",
    handle((request: IDRequest, reply) =>
      identifier(request.params.id).pipe(
        Effect.flatMap((id) => service.reprocess(id)),
        Effect.map((record) => reply.code(202).send(record)),
      ),
    ),
  );
  app.post(
    "/v1/generations/:id/delivery",
    handle((request: IDRequest) =>
      Effect.gen(function* () {
        const id = yield* identifier(request.params.id);
        return yield* service.recordDelivery(
          id,
          yield* validateBody("DeliveryReceipt", request.body),
        );
      }),
    ),
  );
  app.put(
    "/v1/generations/:id/app-context",
    handle((request: IDRequest) =>
      Effect.gen(function* () {
        const id = yield* identifier(request.params.id);
        return yield* service.recordAppContext(id, yield* validateBody("AppContext", request.body));
      }),
    ),
  );
  app.delete(
    "/v1/generations/:id",
    handle((request: IDRequest, reply) =>
      identifier(request.params.id).pipe(
        Effect.flatMap((id) => service.delete(id)),
        Effect.map(() => reply.code(204).send()),
      ),
    ),
  );
  app.get(
    "/v1/generations/:id/events",
    handle((request: IDRequest, reply) =>
      identifier(request.params.id).pipe(
        Effect.flatMap((id) => service.events(id)),
        Effect.map((events) => {
          const source = Readable.from(
            (async function* () {
              for await (const record of events) yield `${JSON.stringify(record)}\n`;
            })(),
            { objectMode: false },
          );
          reply.raw.once("close", () => {
            source.destroy();
          });
          return reply.type("application/x-ndjson").send(source);
        }),
      ),
    ),
  );
  app.get(
    "/v1/generations/:id/artifacts/:filename",
    handle((request: FastifyRequest<{ Params: IDParams & { filename: string } }>, reply) =>
      Effect.gen(function* () {
        const filename = request.params.filename;
        const id = yield* identifier(request.params.id);
        const file = yield* service.artifact(id, filename);
        return reply
          .type(
            filename.endsWith(".wav")
              ? "audio/wav"
              : filename.endsWith(".png")
                ? "image/png"
                : filename.endsWith(".json")
                  ? "application/json"
                  : "text/plain; charset=utf-8",
          )
          .send(file.createReadStream({ autoClose: true }));
      }),
    ),
  );

  app.post(
    "/v1/imports/wispr-flow/known",
    handle((request) =>
      validateBody("WisprFlowKnownIDsRequest", request.body).pipe(
        Effect.flatMap((body) => service.knownWisprFlowIDs(body)),
      ),
    ),
  );
  app.post(
    "/v1/imports/wispr-flow",
    handle((request, reply) =>
      validateBody("WisprFlowImportRequest", request.body).pipe(
        Effect.flatMap((body) => service.beginWisprFlowImport(body)),
        Effect.map((session) => reply.code(201).send(session)),
      ),
    ),
  );
  app.post(
    "/v1/imports/wispr-flow/:id/complete",
    handle((request: IDRequest) =>
      identifier(request.params.id).pipe(
        Effect.flatMap((id) => service.completeWisprFlowImport(id)),
      ),
    ),
  );
  app.delete(
    "/v1/imports/wispr-flow/:id",
    handle((request: IDRequest, reply) =>
      identifier(request.params.id).pipe(
        Effect.flatMap((id) => service.cancelWisprFlowImport(id)),
        Effect.map(() => reply.code(204).send()),
      ),
    ),
  );
  app.register(async (raw) => {
    raw.removeContentTypeParser("application/json");
    raw.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) =>
      done(null, body),
    );
    raw.addContentTypeParser(
      ["audio/wav", "image/png"],
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );
    raw.put(
      "/v1/imports/wispr-flow/:id/artifacts/:filename",
      { bodyLimit: MAXIMUM_ARTIFACT_BYTES },
      handle((request: FastifyRequest<{ Params: IDParams & { filename: string } }>) =>
        Effect.gen(function* () {
          const id = yield* identifier(request.params.id);
          const name = yield* artifactName(request.params.filename);
          const body = yield* bytes(request.body);
          return yield* service.uploadWisprFlowArtifact(id, name, body);
        }),
      ),
    );
    raw.put(
      "/v1/imports/wispr-flow/dictionary",
      { bodyLimit: MAXIMUM_DICTIONARY_BYTES },
      handle((request) =>
        bytes(request.body).pipe(
          Effect.flatMap((body) => service.archiveWisprFlowDictionary(body)),
        ),
      ),
    );
  });
  return app;
}
