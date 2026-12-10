export const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema" as const;

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type JsonSchemaDocument = Readonly<Record<string, JsonValue>>;
export type SchemaDirection = "input" | "output";

export interface PortableSchema {
  readonly dialect: typeof JSON_SCHEMA_DIALECT;
  readonly revision: string;
  readonly direction: SchemaDirection;
  readonly document: JsonSchemaDocument;
}

export interface PortableSchemaInput {
  readonly revision: string;
  readonly direction: SchemaDirection;
  readonly document: unknown;
}

export interface SchemaValidationLimits {
  readonly maxSchemaBytes: number;
  readonly maxSchemaDepth: number;
  readonly maxSchemaNodes: number;
  readonly maxValidationBytes: number;
  readonly maxValidationDepth: number;
  readonly maxValidationNodes: number;
  readonly maxArrayItems: number;
  readonly maxCompiledSchemas: number;
}

export const DEFAULT_SCHEMA_VALIDATION_LIMITS: SchemaValidationLimits = Object.freeze({
  maxSchemaBytes: 65_536,
  maxSchemaDepth: 32,
  maxSchemaNodes: 5_000,
  maxValidationBytes: 262_144,
  maxValidationDepth: 64,
  maxValidationNodes: 25_000,
  maxArrayItems: 512,
  maxCompiledSchemas: 128,
});

export type PortableSchemaErrorCode =
  "INVALID_SCHEMA" | "UNSUPPORTED_SCHEMA" | "SCHEMA_LIMIT_EXCEEDED";

export class PortableSchemaError extends Error {
  constructor(
    readonly code: PortableSchemaErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PortableSchemaError";
  }
}

const SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$defs",
  "$ref",
  "title",
  "description",
  "default",
  "examples",
  "type",
  "enum",
  "const",
  "multipleOf",
  "maximum",
  "exclusiveMaximum",
  "minimum",
  "exclusiveMinimum",
  "maxLength",
  "minLength",
  "maxItems",
  "minItems",
  "uniqueItems",
  "maxProperties",
  "minProperties",
  "required",
  "properties",
  "additionalProperties",
  "items",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "format",
]);

const JSON_SCHEMA_TYPES = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);

const SUPPORTED_FORMATS = new Set([
  "date",
  "date-time",
  "duration",
  "email",
  "hostname",
  "ipv4",
  "ipv6",
  "time",
  "uri",
  "uuid",
]);

interface CloneLimits {
  readonly depth: number;
  readonly nodes: number;
  readonly bytes: number;
  readonly limitCode: PortableSchemaErrorCode;
}

interface CloneState {
  nodes: number;
  bytes: number;
  readonly ancestors: WeakSet<object>;
}

interface LocalReference {
  readonly source: JsonSchemaDocument;
  readonly reference: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaError(code: PortableSchemaErrorCode, message: string): never {
  throw new PortableSchemaError(code, message);
}

function cloneJsonValue(
  value: unknown,
  path: string,
  depth: number,
  limits: CloneLimits,
  state: CloneState,
): JsonValue {
  state.nodes += 1;
  if (depth > limits.depth || state.nodes > limits.nodes) {
    throw new PortableSchemaError(limits.limitCode, "The JSON value exceeds configured limits.");
  }

  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    state.bytes += Buffer.byteLength(value, "utf8");
    if (state.bytes > limits.bytes) {
      throw new PortableSchemaError(limits.limitCode, "The JSON value exceeds configured limits.");
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      schemaError("INVALID_SCHEMA", `The JSON value at "${path}" must be finite.`);
    }
    state.bytes += Buffer.byteLength(String(value), "utf8");
    if (state.bytes > limits.bytes) {
      throw new PortableSchemaError(limits.limitCode, "The JSON value exceeds configured limits.");
    }
    return value;
  }
  if (typeof value !== "object") {
    schemaError("INVALID_SCHEMA", `The value at "${path}" is not JSON-serializable.`);
  }

  if (state.ancestors.has(value)) {
    schemaError("INVALID_SCHEMA", `The JSON value at "${path}" contains a cycle.`);
  }
  state.ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        schemaError("INVALID_SCHEMA", `The JSON array at "${path}" is not a supported array.`);
      }
      if (value.length > limits.nodes) {
        throw new PortableSchemaError(
          limits.limitCode,
          "The JSON value exceeds configured limits.",
        );
      }
      const copy: JsonValue[] = [];
      const keys = Reflect.ownKeys(value);
      if (
        keys.some(
          (key) =>
            typeof key !== "string" ||
            (key !== "length" && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)),
        )
      ) {
        schemaError("INVALID_SCHEMA", `The JSON array at "${path}" has unsupported properties.`);
      }
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !("value" in descriptor)) {
          schemaError(
            "INVALID_SCHEMA",
            `The JSON array at "${path}" must not contain holes or accessors.`,
          );
        }
        copy.push(cloneJsonValue(descriptor.value, `${path}/${index}`, depth + 1, limits, state));
      }
      return Object.freeze(copy);
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      schemaError("INVALID_SCHEMA", `The value at "${path}" must be a plain JSON object.`);
    }

    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string")) {
      schemaError("INVALID_SCHEMA", `The JSON object at "${path}" cannot contain symbol keys.`);
    }

    const copy: Record<string, JsonValue> = {};
    for (const key of keys as string[]) {
      state.bytes += Buffer.byteLength(key, "utf8");
      if (state.bytes > limits.bytes) {
        throw new PortableSchemaError(
          limits.limitCode,
          "The JSON value exceeds configured limits.",
        );
      }

      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) {
        schemaError("INVALID_SCHEMA", `The JSON object at "${path}" cannot contain accessors.`);
      }
      Object.defineProperty(copy, key, {
        value: cloneJsonValue(descriptor.value, `${path}/${key}`, depth + 1, limits, state),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return Object.freeze(copy);
  } finally {
    state.ancestors.delete(value);
  }
}

function cloneWithLimits(value: unknown, path: string, limits: CloneLimits): JsonValue {
  return cloneJsonValue(value, path, 0, limits, {
    nodes: 0,
    bytes: 0,
    ancestors: new WeakSet<object>(),
  });
}

function requireRecord(value: JsonValue, path: string): JsonSchemaDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    schemaError("INVALID_SCHEMA", `The schema at "${path}" must be an object.`);
  }
  return value as JsonSchemaDocument;
}

function requireString(value: JsonValue | undefined, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    schemaError("INVALID_SCHEMA", `The schema field "${path}" must be a non-empty string.`);
  }
  return value;
}

function validateJsonSchemaNode(
  value: JsonValue,
  path: string,
  root: boolean,
  nodeCount: { value: number },
  maxNodes: number,
  refs: LocalReference[],
): void {
  nodeCount.value += 1;
  if (nodeCount.value > maxNodes) {
    throw new PortableSchemaError(
      "SCHEMA_LIMIT_EXCEEDED",
      "The schema exceeds the configured node limit.",
    );
  }

  if (typeof value === "boolean") return;
  const schema = requireRecord(value, path);

  for (const [keyword, keywordValue] of Object.entries(schema)) {
    if (!SCHEMA_KEYWORDS.has(keyword)) {
      schemaError("UNSUPPORTED_SCHEMA", `The schema keyword "${keyword}" is not supported.`);
    }

    const keywordPath = `${path}/${keyword}`;
    switch (keyword) {
      case "$schema":
        if (!root || keywordValue !== JSON_SCHEMA_DIALECT) {
          schemaError(
            "UNSUPPORTED_SCHEMA",
            `The schema dialect at "${keywordPath}" is unsupported.`,
          );
        }
        break;
      case "$id":
        if (!root || typeof keywordValue !== "string" || !isAbsoluteUri(keywordValue)) {
          schemaError(
            "INVALID_SCHEMA",
            `The schema field "${keywordPath}" must be an absolute URI.`,
          );
        }
        break;
      case "$ref":
        if (typeof keywordValue !== "string") {
          schemaError("INVALID_SCHEMA", `The reference at "${keywordPath}" must be a string.`);
        }
        if (keywordValue !== "#" && !keywordValue.startsWith("#/")) {
          schemaError("UNSUPPORTED_SCHEMA", "Only local JSON Pointer references are supported.");
        }
        refs.push({ source: schema, reference: keywordValue });
        break;
      case "$defs":
      case "properties":
        validateSchemaMap(keywordValue, keywordPath, nodeCount, maxNodes, refs);
        break;
      case "additionalProperties":
      case "items":
      case "not":
        validateSchemaOrBoolean(keywordValue, keywordPath, nodeCount, maxNodes, refs);
        break;
      case "allOf":
      case "anyOf":
      case "oneOf":
        validateSchemaArray(keywordValue, keywordPath, nodeCount, maxNodes, refs);
        break;
      case "type":
        validateType(keywordValue, keywordPath);
        break;
      case "required":
        validateStringArray(keywordValue, keywordPath);
        break;
      case "enum":
        if (!Array.isArray(keywordValue) || keywordValue.length === 0) {
          schemaError(
            "INVALID_SCHEMA",
            `The schema field "${keywordPath}" must be a non-empty array.`,
          );
        }
        break;
      case "title":
      case "description":
        if (typeof keywordValue !== "string") {
          schemaError("INVALID_SCHEMA", `The schema field "${keywordPath}" must be a string.`);
        }
        break;
      case "default":
        break;
      case "examples":
        if (!Array.isArray(keywordValue)) {
          schemaError("INVALID_SCHEMA", `The schema field "${keywordPath}" must be an array.`);
        }
        break;
      case "format":
        if (typeof keywordValue !== "string" || !SUPPORTED_FORMATS.has(keywordValue)) {
          schemaError("UNSUPPORTED_SCHEMA", `The format at "${keywordPath}" is not supported.`);
        }
        break;
      case "multipleOf":
        if (
          typeof keywordValue !== "number" ||
          !Number.isFinite(keywordValue) ||
          keywordValue <= 0
        ) {
          schemaError("INVALID_SCHEMA", `The schema field "${keywordPath}" must be positive.`);
        }
        break;
      case "maximum":
      case "exclusiveMaximum":
      case "minimum":
      case "exclusiveMinimum":
        if (typeof keywordValue !== "number" || !Number.isFinite(keywordValue)) {
          schemaError("INVALID_SCHEMA", `The schema field "${keywordPath}" must be finite.`);
        }
        break;
      case "maxLength":
      case "minLength":
      case "maxItems":
      case "minItems":
      case "maxProperties":
      case "minProperties":
        if (
          !Number.isSafeInteger(keywordValue) ||
          typeof keywordValue !== "number" ||
          keywordValue < 0
        ) {
          schemaError(
            "INVALID_SCHEMA",
            `The schema field "${keywordPath}" must be a non-negative integer.`,
          );
        }
        break;
      case "uniqueItems":
        if (typeof keywordValue !== "boolean") {
          schemaError("INVALID_SCHEMA", `The schema field "${keywordPath}" must be a boolean.`);
        }
        break;
    }
  }
}

function validateSchemaMap(
  value: JsonValue,
  path: string,
  nodeCount: { value: number },
  maxNodes: number,
  refs: LocalReference[],
): void {
  const schemas = requireRecord(value, path);
  for (const [name, schema] of Object.entries(schemas)) {
    validateJsonSchemaNode(schema, `${path}/${name}`, false, nodeCount, maxNodes, refs);
  }
}

function validateSchemaOrBoolean(
  value: JsonValue,
  path: string,
  nodeCount: { value: number },
  maxNodes: number,
  refs: LocalReference[],
): void {
  if (typeof value === "boolean") return;
  validateJsonSchemaNode(value, path, false, nodeCount, maxNodes, refs);
}

function validateSchemaArray(
  value: JsonValue,
  path: string,
  nodeCount: { value: number },
  maxNodes: number,
  refs: LocalReference[],
): void {
  if (!Array.isArray(value) || value.length === 0) {
    schemaError("INVALID_SCHEMA", `The schema field "${path}" must be a non-empty array.`);
  }
  value.forEach((schema, index) =>
    validateJsonSchemaNode(schema, `${path}/${index}`, false, nodeCount, maxNodes, refs),
  );
}

function validateType(value: JsonValue, path: string): void {
  const types = Array.isArray(value) ? value : [value];
  if (
    types.length === 0 ||
    types.some((type) => typeof type !== "string" || !JSON_SCHEMA_TYPES.has(type)) ||
    new Set(types).size !== types.length
  ) {
    schemaError("INVALID_SCHEMA", `The schema field "${path}" contains an invalid type.`);
  }
}

function validateStringArray(value: JsonValue, path: string): void {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string") ||
    new Set(value).size !== value.length
  ) {
    schemaError("INVALID_SCHEMA", `The schema field "${path}" must contain unique strings.`);
  }
}

function isAbsoluteUri(value: string): boolean {
  try {
    return new URL(value).href.length > 0;
  } catch {
    return false;
  }
}

function resolveLocalReference(root: JsonSchemaDocument, reference: string): JsonValue {
  if (reference === "#") return root;

  let current: unknown = root;
  try {
    const segments = reference
      .slice(2)
      .split("/")
      .map((segment) => decodeURIComponent(segment).replace(/~1/g, "/").replace(/~0/g, "~"));
    for (const segment of segments) {
      if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
        schemaError("INVALID_SCHEMA", "A local schema reference does not resolve.");
      }
      current = current[segment];
    }
  } catch (error) {
    if (error instanceof PortableSchemaError) throw error;
    schemaError("INVALID_SCHEMA", "A local schema reference is malformed.");
  }

  if (
    typeof current !== "boolean" &&
    (typeof current !== "object" || current === null || Array.isArray(current))
  ) {
    schemaError("INVALID_SCHEMA", "A local schema reference does not identify a schema.");
  }
  return current as JsonValue;
}

function rejectCyclicReferences(root: JsonSchemaDocument, refs: readonly LocalReference[]): void {
  const graph = new Map<JsonSchemaDocument, JsonSchemaDocument[]>();
  for (const { source, reference } of refs) {
    const target = resolveLocalReference(root, reference);
    if (typeof target !== "object" || target === null || Array.isArray(target)) continue;
    const targets = graph.get(source) ?? [];
    targets.push(target as JsonSchemaDocument);
    graph.set(source, targets);
  }

  const visiting = new Set<JsonSchemaDocument>();
  const visited = new Set<JsonSchemaDocument>();
  function visit(schema: JsonSchemaDocument): void {
    if (visiting.has(schema)) {
      schemaError(
        "UNSUPPORTED_SCHEMA",
        "Recursive references are not supported by this portable schema profile.",
      );
    }
    if (visited.has(schema)) return;
    visiting.add(schema);
    for (const target of graph.get(schema) ?? []) visit(target);
    visiting.delete(schema);
    visited.add(schema);
  }

  for (const schema of graph.keys()) visit(schema);
}

function validateRevision(revision: unknown): asserts revision is string {
  if (
    typeof revision !== "string" ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(revision)
  ) {
    schemaError("INVALID_SCHEMA", "Schema revision must use major.minor.patch format.");
  }
}

function validateDirection(direction: unknown): asserts direction is SchemaDirection {
  if (direction !== "input" && direction !== "output") {
    schemaError("INVALID_SCHEMA", 'Schema direction must be "input" or "output".');
  }
}

function mergeLimits(overrides: Partial<SchemaValidationLimits>): SchemaValidationLimits {
  const limits = { ...DEFAULT_SCHEMA_VALIDATION_LIMITS, ...overrides };
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      schemaError("INVALID_SCHEMA", "Schema validation limits must be positive integers.");
    }
  }
  return limits;
}

function buildPortableSchema(
  input: PortableSchemaInput,
  limits: SchemaValidationLimits,
): PortableSchema {
  validateRevision(input.revision);
  validateDirection(input.direction);

  const documentValue = cloneWithLimits(input.document, "$", {
    depth: limits.maxSchemaDepth,
    nodes: limits.maxSchemaNodes,
    bytes: limits.maxSchemaBytes,
    limitCode: "SCHEMA_LIMIT_EXCEEDED",
  });
  const document = requireRecord(documentValue, "$");

  if (document.$schema !== JSON_SCHEMA_DIALECT) {
    schemaError("UNSUPPORTED_SCHEMA", "Only JSON Schema Draft 2020-12 is supported.");
  }
  const id = requireString(document.$id, "$/$id");
  if (!isAbsoluteUri(id)) {
    schemaError("INVALID_SCHEMA", 'The root "$id" must be an absolute URI.');
  }
  if (input.direction === "input" && document.type !== "object") {
    schemaError(
      "UNSUPPORTED_SCHEMA",
      'Input schemas must declare root type "object" for MCP compatibility.',
    );
  }

  const refs: LocalReference[] = [];
  validateJsonSchemaNode(document, "$", true, { value: 0 }, limits.maxSchemaNodes, refs);
  rejectCyclicReferences(document, refs);

  const serialized = JSON.stringify(document);
  if (Buffer.byteLength(serialized, "utf8") > limits.maxSchemaBytes) {
    throw new PortableSchemaError(
      "SCHEMA_LIMIT_EXCEEDED",
      "The schema exceeds the configured byte limit.",
    );
  }

  return Object.freeze({
    dialect: JSON_SCHEMA_DIALECT,
    revision: input.revision,
    direction: input.direction,
    document,
  });
}

export function createPortableSchema(
  input: PortableSchemaInput,
  limits: Partial<SchemaValidationLimits> = {},
): PortableSchema {
  try {
    return buildPortableSchema(input, mergeLimits(limits));
  } catch (error) {
    if (error instanceof PortableSchemaError) throw error;
    throw new PortableSchemaError("INVALID_SCHEMA", "The schema document could not be inspected.");
  }
}

export function parsePortableSchema(
  value: unknown,
  limits: Partial<SchemaValidationLimits> = {},
): PortableSchema {
  try {
    if (!isRecord(value)) {
      schemaError("INVALID_SCHEMA", "Portable schema metadata must be an object.");
    }
    const dialect = value.dialect;
    if (dialect !== JSON_SCHEMA_DIALECT) {
      schemaError("UNSUPPORTED_SCHEMA", "Only JSON Schema Draft 2020-12 is supported.");
    }
    validateRevision(value.revision);
    validateDirection(value.direction);
    return buildPortableSchema(
      {
        revision: value.revision,
        direction: value.direction,
        document: value.document,
      },
      mergeLimits(limits),
    );
  } catch (error) {
    if (error instanceof PortableSchemaError) throw error;
    throw new PortableSchemaError("INVALID_SCHEMA", "Portable schema metadata is malformed.");
  }
}
