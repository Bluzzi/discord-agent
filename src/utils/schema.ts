import type { JSONSchema7 } from "ai";
import { jsonSchema } from "ai";
import { Cause, Exit, JsonSchema, Schema } from "effect";

const httpProtocols = new Set(["http:", "https:"]);
const isoDateTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/u;

// Describe each custom check with a JSON Schema format so later annotations, such as descriptions, are kept:
const stringFormat = (format: string, isValid: (value: string) => boolean, message: string) => Schema.String.check(
  Schema.makeFilter((value: string) => isValid(value) || message, { toJsonSchema: () => ({ format }) }),
);

export const url = stringFormat("uri", (value) => URL.canParse(value), "Invalid URL");
export const httpUrl = stringFormat("uri", (value) => httpProtocols.has(URL.parse(value)?.protocol ?? ""), "Invalid HTTP(S) URL");
export const httpsUrl = stringFormat("uri", (value) => URL.parse(value)?.protocol === "https:", "Invalid HTTPS URL");
export const isoDateTime = stringFormat("date-time", (value) => isoDateTimePattern.test(value) && !Number.isNaN(Date.parse(value)), "Invalid ISO 8601 date-time with an offset");
export const isoDate = stringFormat("date", (value) => isoDatePattern.test(value) && !Number.isNaN(Date.parse(value)), "Invalid ISO 8601 date");

const maxSafeInteger = Number.MAX_SAFE_INTEGER;

// Align Effect's JSON Schema with what the model received from the previous Zod schemas:
const normalize = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(normalize);
  if (typeof node !== "object" || node === null) return node;

  // An empty struct is an object without properties:
  const entries = Object.entries(node);
  if (entries.length === 1 && "not" in node && JSON.stringify(node.not) === "{\"type\":\"null\"}") {
    return { type: "object", properties: {}, additionalProperties: false };
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    // Omit the implicit safe integer bounds:
    if (key === "minimum" && value === -maxSafeInteger) continue;
    if (key === "maximum" && value === maxSafeInteger) continue;
    result[key] = normalize(value);
  }

  // Close structs and keep records open to any value:
  if ("properties" in result) result.additionalProperties = typeof result.additionalProperties === "object" ? result.additionalProperties : false;
  else if (result.additionalProperties === true) delete result.additionalProperties;
  return result;
};

/** Convert an Effect schema to an AI SDK schema that validates and decodes the model input */
export const toAiSchema = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownExit(schema as unknown as Schema.Decoder<S["Type"]>);

  return jsonSchema<S["Type"]>(() => {
    const document = JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(schema));
    const definitions = Object.keys(document.definitions).length > 0 ? { definitions: document.definitions } : {};
    return normalize({ ...document.schema, ...definitions }) as JSONSchema7;
  }, {
    validate: (value) => {
      const exit = decode(value);
      if (Exit.isSuccess(exit)) return { success: true, value: exit.value };
      const error = Cause.squash(exit.cause);
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    },
  });
};
