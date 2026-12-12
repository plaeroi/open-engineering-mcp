import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import {
  DEFAULT_SCHEMA_VALIDATION_LIMITS,
  parsePortableSchema,
  PortableSchemaError,
  type JsonSchemaDocument,
  type JsonValue,
  type PortableSchema,
  type SchemaValidationLimits,
} from "../contracts/schema.js";

export type SchemaValidationErrorCode =
  | "INVALID_SCHEMA"
  | "UNSUPPORTED_SCHEMA"
  | "SCHEMA_LIMIT_EXCEEDED"
  | "INVALID_JSON_VALUE"
  | "VALIDATION_FAILED"
  | "VALIDATION_LIMIT_EXCEEDED"
  | "VALIDATOR_FAILURE";

export interface SchemaValidationError {
  readonly code: SchemaValidationErrorCode;
  readonly description: string;
}

export type SchemaValidationResult =
  | { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false; readonly error: SchemaValidationError };

export type CompiledJsonSchemaValidator = (value: unknown) => unknown;

export interface JsonSchemaValidatorProvider {
  compile(schema: JsonSchemaDocument): CompiledJsonSchemaValidator;
}

interface CompiledSchema {
  readonly fingerprint: string;
  readonly validate: CompiledJsonSchemaValidator;
}

class JsonValueInspectionError extends Error {
  constructor(readonly code: "INVALID_JSON_VALUE" | "VALIDATION_LIMIT_EXCEEDED") {
    super(code);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(code: SchemaValidationErrorCode, description: string): SchemaValidationResult {
  return { ok: false, error: { code, description } };
}

function cloneInput(
  value: unknown,
  limits: SchemaValidationLimits,
  mode: "ordinary" | "execution_input" | "execution_snapshot",
): JsonValue {
  // Unicode mode matches lone surrogates but allows valid pairs.
  const loneSurrogate = /[\uD800-\uDFFF]/u;
  const ancestors = new WeakSet<object>();
  let nodes = 0;
  let bytes = 0;

  function visit(current: unknown, depth: number): JsonValue {
    nodes += 1;
    if (depth > limits.maxValidationDepth || nodes > limits.maxValidationNodes) {
      throw new JsonValueInspectionError("VALIDATION_LIMIT_EXCEEDED");
    }
    if (current === null || typeof current === "boolean") return current;
    if (typeof current === "string") {
      if (mode !== "ordinary" && loneSurrogate.test(current)) {
        throw new JsonValueInspectionError("INVALID_JSON_VALUE");
      }
      bytes += Buffer.byteLength(current, "utf8");
      if (bytes > limits.maxValidationBytes) {
        throw new JsonValueInspectionError("VALIDATION_LIMIT_EXCEEDED");
      }
      return current;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new JsonValueInspectionError("INVALID_JSON_VALUE");
      bytes += Buffer.byteLength(String(current), "utf8");
      if (bytes > limits.maxValidationBytes) {
        throw new JsonValueInspectionError("VALIDATION_LIMIT_EXCEEDED");
      }
      return current;
    }
    if (typeof current !== "object") {
      throw new JsonValueInspectionError("INVALID_JSON_VALUE");
    }
    if (ancestors.has(current)) throw new JsonValueInspectionError("INVALID_JSON_VALUE");
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        if (Object.getPrototypeOf(current) !== Array.prototype) {
          throw new JsonValueInspectionError("INVALID_JSON_VALUE");
        }
        if (current.length > limits.maxArrayItems) {
          throw new JsonValueInspectionError("VALIDATION_LIMIT_EXCEEDED");
        }
        const keys = Reflect.ownKeys(current);
        if (
          keys.some(
            (key) =>
              typeof key !== "string" ||
              (key !== "length" && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= current.length)),
          )
        ) {
          throw new JsonValueInspectionError("INVALID_JSON_VALUE");
        }
        const output: JsonValue[] = [];
        for (let index = 0; index < current.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(current, String(index));
          if (!descriptor || !("value" in descriptor)) {
            throw new JsonValueInspectionError("INVALID_JSON_VALUE");
          }
          output.push(visit(descriptor.value, depth + 1));
        }
        return mode === "execution_snapshot" ? Object.freeze(output) : output;
      }
      const prototype = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new JsonValueInspectionError("INVALID_JSON_VALUE");
      }

      const output: Record<string, JsonValue> = {};
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key !== "string" || (mode !== "ordinary" && loneSurrogate.test(key))) {
          throw new JsonValueInspectionError("INVALID_JSON_VALUE");
        }
        bytes += Buffer.byteLength(key, "utf8");
        if (bytes > limits.maxValidationBytes) {
          throw new JsonValueInspectionError("VALIDATION_LIMIT_EXCEEDED");
        }
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor || !("value" in descriptor)) {
          throw new JsonValueInspectionError("INVALID_JSON_VALUE");
        }
        Object.defineProperty(output, key, {
          value: visit(descriptor.value, depth + 1),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return mode === "execution_snapshot" ? Object.freeze(output) : output;
    } finally {
      ancestors.delete(current);
    }
  }

  const cloned = visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(cloned), "utf8") > limits.maxValidationBytes) {
    throw new JsonValueInspectionError("VALIDATION_LIMIT_EXCEEDED");
  }
  return cloned;
}

function defaultProvider(): JsonSchemaValidatorProvider {
  const validator = new AjvJsonSchemaValidator();
  return {
    compile(schema) {
      return validator.getValidator<JsonValue>(schema as JsonSchemaType);
    },
  };
}

export class JsonSchemaValidationAdapter {
  private readonly limits: SchemaValidationLimits;
  private readonly provider: JsonSchemaValidatorProvider;
  private readonly compiled = new Map<string, CompiledSchema>();

  constructor(
    provider: JsonSchemaValidatorProvider = defaultProvider(),
    limits: Partial<SchemaValidationLimits> = {},
  ) {
    this.provider = provider;
    this.limits = { ...DEFAULT_SCHEMA_VALIDATION_LIMITS, ...limits };
  }

  validate(schemaInput: unknown, input: unknown): SchemaValidationResult {
    return this.validateValue(schemaInput, input, false);
  }

  validateExecutionInput(schemaInput: unknown, input: unknown): SchemaValidationResult {
    return this.validateValue(schemaInput, input, true);
  }

  private validateValue(
    schemaInput: unknown,
    input: unknown,
    executionInput: boolean,
  ): SchemaValidationResult {
    let schema: PortableSchema;
    try {
      schema = parsePortableSchema(schemaInput, this.limits);
    } catch (error) {
      if (error instanceof PortableSchemaError) {
        return failure(error.code, error.message);
      }
      return failure("INVALID_SCHEMA", "The portable schema is invalid.");
    }

    if (executionInput && schema.direction !== "input") {
      return failure("INVALID_SCHEMA", "Execution requires an input schema.");
    }

    let value: JsonValue;
    try {
      value = cloneInput(input, this.limits, executionInput ? "execution_input" : "ordinary");
    } catch (error) {
      if (error instanceof JsonValueInspectionError) {
        if (error.code === "VALIDATION_LIMIT_EXCEEDED") {
          return failure(
            "VALIDATION_LIMIT_EXCEEDED",
            "The value exceeds configured validation limits.",
          );
        }
        return failure("INVALID_JSON_VALUE", "The value is not a JSON-serializable value.");
      }
      return failure("VALIDATION_FAILED", "The value is not a JSON-serializable value.");
    }

    const schemaId = schema.document.$id;
    if (typeof schemaId !== "string") {
      return failure("INVALID_SCHEMA", "The portable schema has no stable identifier.");
    }
    const fingerprint = JSON.stringify({
      revision: schema.revision,
      direction: schema.direction,
      document: schema.document,
    });

    let compiled = this.compiled.get(schemaId);
    if (compiled && compiled.fingerprint !== fingerprint) {
      return failure(
        "INVALID_SCHEMA",
        "A schema identifier cannot be reused with different schema content.",
      );
    }
    if (!compiled) {
      if (this.compiled.size >= this.limits.maxCompiledSchemas) {
        return failure("SCHEMA_LIMIT_EXCEEDED", "The validator reached its compiled-schema limit.");
      }
      try {
        compiled = { fingerprint, validate: this.provider.compile(schema.document) };
      } catch {
        return failure("INVALID_SCHEMA", "The schema could not be compiled by the validator.");
      }
      if (typeof compiled.validate !== "function") {
        return failure(
          "VALIDATOR_FAILURE",
          "The schema validator did not provide a validation function.",
        );
      }
      this.compiled.set(schemaId, compiled);
    }

    let result: unknown;
    try {
      result = compiled.validate(value);
    } catch {
      return failure(
        "VALIDATOR_FAILURE",
        "The schema validator failed without exposing internal details.",
      );
    }

    if (!isRecord(result) || typeof result.valid !== "boolean") {
      return failure("VALIDATOR_FAILURE", "The schema validator returned a malformed result.");
    }
    if (!result.valid) {
      if (result.data !== undefined || typeof result.errorMessage !== "string") {
        return failure("VALIDATOR_FAILURE", "The schema validator returned a malformed result.");
      }
      return failure("VALIDATION_FAILED", "The value does not satisfy the declared JSON Schema.");
    }
    if (result.errorMessage !== undefined) {
      return failure("VALIDATOR_FAILURE", "The schema validator returned a malformed result.");
    }

    try {
      return {
        ok: true,
        value: cloneInput(
          result.data,
          this.limits,
          executionInput ? "execution_snapshot" : "ordinary",
        ),
      };
    } catch {
      return failure("VALIDATOR_FAILURE", "The schema validator returned a non-JSON result.");
    }
  }
}
