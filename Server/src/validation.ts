import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { Effect } from "effect";
import { parse } from "yaml";
import specification from "../api/openapi.yaml" with { type: "text" };
import type { components } from "./generated/api.ts";
import { serviceError, type ServiceError } from "./errors.ts";
import { invariant } from "./lib/invariant.ts";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const document: unknown = parse(specification);
// The contract is bundled with the server, so a contract with no schemas is a build defect.
invariant(
  isObject(document) && isObject(document.components) && isObject(document.components.schemas),
  "The API contract has no component schemas.",
);
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
addFormats(ajv);
ajv.addSchema({ $id: "transcriber-api", components: { schemas: document.components.schemas } });

/// Decode a request body against the named schema of the API contract. It fails with a 400
/// invalid_json ServiceError when the body does not match.
export function validateBody<Name extends keyof components["schemas"]>(
  name: Name,
  body: unknown,
): Effect.Effect<components["schemas"][Name], ServiceError> {
  const validator = ajv.getSchema<components["schemas"][Name]>(
    `transcriber-api#/components/schemas/${name}`,
  );
  // Name is a key of the generated contract types, so the schema exists.
  invariant(validator, `The API contract has no schema named ${name}.`);
  return validator(body)
    ? Effect.succeed(body as components["schemas"][Name])
    : Effect.fail(
        serviceError(400, "invalid_json", `The request did not contain valid ${name} JSON.`),
      );
}
