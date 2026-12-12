import assert from "node:assert/strict";
import test from "node:test";
import { fromJsonSchema, McpServer, type JsonSchemaType } from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import {
  JsonSchemaValidationAdapter,
  type JsonSchemaValidatorProvider,
} from "../src/core/adapters/json-schema-validation.ts";
import {
  createPortableSchema,
  JSON_SCHEMA_DIALECT,
  PortableSchemaError,
  type JsonValue,
  type PortableSchema,
} from "../src/core/contracts/schema.ts";

function inputSchema(id = "urn:open-engineering:test:input:1", revision = "1.0.0"): PortableSchema {
  return createPortableSchema({
    revision,
    direction: "input",
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: id,
      type: "object",
      properties: { projectId: { type: "string", minLength: 1 } },
      required: ["projectId"],
      additionalProperties: false,
    },
  });
}

function outputSchema(
  id = "urn:open-engineering:test:output:1",
  revision = "1.0.0",
): PortableSchema {
  return createPortableSchema({
    revision,
    direction: "output",
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: id,
      type: "string",
      minLength: 1,
    },
  });
}

test("creates deeply immutable Draft 2020-12 schema documents", () => {
  const schema = inputSchema();

  assert.equal(schema.dialect, JSON_SCHEMA_DIALECT);
  assert.equal(schema.revision, "1.0.0");
  assert.equal(schema.direction, "input");
  assert.ok(Object.isFrozen(schema));
  assert.ok(Object.isFrozen(schema.document));
  assert.ok(Object.isFrozen(schema.document.properties));
  const properties = schema.document.properties as Readonly<Record<string, JsonValue>>;
  assert.ok(Object.isFrozen(properties.projectId));
});

test("rejects malformed, wrong-dialect, and non-object MCP input schemas", () => {
  assert.throws(
    () =>
      createPortableSchema({
        revision: "1.0.0",
        direction: "input",
        document: { $schema: "https://json-schema.org/draft/07/schema", $id: "urn:test:x" },
      }),
    (error: unknown) => error instanceof PortableSchemaError && error.code === "UNSUPPORTED_SCHEMA",
  );
  assert.throws(
    () =>
      createPortableSchema({
        revision: "1.0.0",
        direction: "input",
        document: {
          $schema: JSON_SCHEMA_DIALECT,
          $id: "urn:test:scalar-input",
          type: "string",
        },
      }),
    (error: unknown) => error instanceof PortableSchemaError && error.code === "UNSUPPORTED_SCHEMA",
  );
  assert.throws(
    () =>
      createPortableSchema({
        revision: "1.0.0",
        direction: "output",
        document: {
          $schema: JSON_SCHEMA_DIALECT,
          $id: "urn:test:bad-keyword-value",
          minLength: "many",
        },
      }),
    (error: unknown) => error instanceof PortableSchemaError && error.code === "INVALID_SCHEMA",
  );
});

test("validates input and output and does not expose rejected values", () => {
  const validator = new JsonSchemaValidationAdapter();
  const input = validator.validate(inputSchema(), { projectId: "project-1" });
  assert.deepEqual(input, { ok: true, value: { projectId: "project-1" } });

  const rejected = validator.validate(inputSchema(), {
    projectId: "private-sensitive-value",
    extra: true,
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.error.code, "VALIDATION_FAILED");
    assert.doesNotMatch(JSON.stringify(rejected.error), /private-sensitive-value/);
  }

  assert.deepEqual(validator.validate(outputSchema(), "computed result"), {
    ok: true,
    value: "computed result",
  });
  const invalidOutput = validator.validate(outputSchema(), { result: "not a string" });
  assert.equal(invalidOutput.ok, false);
  if (!invalidOutput.ok) assert.equal(invalidOutput.error.code, "VALIDATION_FAILED");
});

test("resolves local references and definitions", () => {
  const schema = createPortableSchema({
    revision: "1.0.0",
    direction: "input",
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:open-engineering:test:local-ref:1",
      type: "object",
      properties: { projectId: { $ref: "#/$defs/nonEmptyString" } },
      required: ["projectId"],
      additionalProperties: false,
      $defs: { nonEmptyString: { type: "string", minLength: 1 } },
    },
  });

  assert.deepEqual(new JsonSchemaValidationAdapter().validate(schema, { projectId: "p1" }), {
    ok: true,
    value: { projectId: "p1" },
  });
});

test("rejects cyclic local references without restricting ordinary local references", () => {
  assert.throws(
    () =>
      createPortableSchema({
        revision: "1.0.0",
        direction: "input",
        document: {
          $schema: JSON_SCHEMA_DIALECT,
          $id: "urn:open-engineering:test:cyclic-ref:1",
          type: "object",
          $ref: "#/$defs/first",
          $defs: {
            first: { $ref: "#/$defs/second" },
            second: { $ref: "#/$defs/first" },
          },
        },
      }),
    (error: unknown) => error instanceof PortableSchemaError && error.code === "UNSUPPORTED_SCHEMA",
  );
});

test("rejects remote references and unsupported keywords or formats", () => {
  const invalidDocuments = [
    {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:test:remote-ref",
      type: "object",
      properties: { projectId: { $ref: "https://example.invalid/schema.json" } },
    },
    {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:test:unknown-keyword",
      type: "object",
      pattern: "unsafe-to-validate",
    },
    {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:test:unknown-format",
      type: "string",
      format: "made-up-format",
    },
  ];

  for (const document of invalidDocuments) {
    assert.throws(
      () => createPortableSchema({ revision: "1.0.0", direction: "output", document }),
      (error: unknown) =>
        error instanceof PortableSchemaError && error.code === "UNSUPPORTED_SCHEMA",
    );
  }
});

test("reports malformed and throwing validator implementations without leaking details", () => {
  const malformedProvider: JsonSchemaValidatorProvider = {
    compile: () => () => ({ valid: "yes", data: "untrusted" }),
  };
  const malformed = new JsonSchemaValidationAdapter(malformedProvider).validate(
    outputSchema(),
    "value",
  );
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.equal(malformed.error.code, "VALIDATOR_FAILURE");

  const malformedFailureProvider: JsonSchemaValidatorProvider = {
    compile: () => () => ({
      valid: false,
      data: "private-sensitive-value",
      errorMessage: "validation failed",
    }),
  };
  const malformedFailure = new JsonSchemaValidationAdapter(malformedFailureProvider).validate(
    outputSchema(),
    "value",
  );
  assert.equal(malformedFailure.ok, false);
  if (!malformedFailure.ok) {
    assert.equal(malformedFailure.error.code, "VALIDATOR_FAILURE");
    assert.doesNotMatch(JSON.stringify(malformedFailure.error), /private-sensitive-value/);
  }

  const throwingProvider: JsonSchemaValidatorProvider = {
    compile: () => () => {
      throw new Error("sensitive validator internals");
    },
  };
  const thrown = new JsonSchemaValidationAdapter(throwingProvider).validate(
    outputSchema(),
    "value",
  );
  assert.equal(thrown.ok, false);
  if (!thrown.ok) {
    assert.equal(thrown.error.code, "VALIDATOR_FAILURE");
    assert.doesNotMatch(thrown.error.description, /sensitive validator internals/);
  }

  const throwingCompiler: JsonSchemaValidatorProvider = {
    compile() {
      throw new Error("sensitive compiler internals");
    },
  };
  const compileFailure = new JsonSchemaValidationAdapter(throwingCompiler).validate(
    outputSchema(),
    "value",
  );
  assert.equal(compileFailure.ok, false);
  if (!compileFailure.ok) {
    assert.equal(compileFailure.error.code, "INVALID_SCHEMA");
    assert.doesNotMatch(compileFailure.error.description, /sensitive compiler internals/);
  }
});

test("requires explicit schema revisions and prevents changing content under one schema ID", () => {
  assert.throws(
    () => inputSchema("urn:open-engineering:test:bad-revision", "1.2"),
    (error: unknown) => error instanceof PortableSchemaError && error.code === "INVALID_SCHEMA",
  );

  const validator = new JsonSchemaValidationAdapter();
  const schemaV1 = outputSchema("urn:open-engineering:test:immutable:1", "1.0.0");
  const schemaV2 = createPortableSchema({
    revision: "1.0.1",
    direction: "output",
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:open-engineering:test:immutable:1",
      type: "number",
    },
  });
  assert.equal(validator.validate(schemaV1, "text").ok, true);

  const reusedId = validator.validate(schemaV2, 42);
  assert.equal(reusedId.ok, false);
  if (!reusedId.ok) assert.equal(reusedId.error.code, "INVALID_SCHEMA");
});

test("enforces schema, value, and compiled-schema limits", () => {
  const tooDeepSchema = {
    $schema: JSON_SCHEMA_DIALECT,
    $id: "urn:test:deep",
    type: "object",
    properties: {
      level: {
        type: "object",
        properties: { child: { type: "string" } },
      },
    },
  };
  assert.throws(
    () =>
      createPortableSchema(
        { revision: "1.0.0", direction: "input", document: tooDeepSchema },
        { maxSchemaDepth: 3 },
      ),
    (error: unknown) =>
      error instanceof PortableSchemaError && error.code === "SCHEMA_LIMIT_EXCEEDED",
  );

  const limitedValidator = new JsonSchemaValidationAdapter(undefined, {
    maxValidationDepth: 1,
    maxValidationBytes: 40,
    maxCompiledSchemas: 1,
  });
  const schema = inputSchema("urn:open-engineering:test:limited:1");
  const tooDeepValue = limitedValidator.validate(schema, { projectId: { nested: true } });
  assert.equal(tooDeepValue.ok, false);
  if (!tooDeepValue.ok) {
    assert.equal(tooDeepValue.error.code, "VALIDATION_LIMIT_EXCEEDED");
  }

  const tooLargeValue = limitedValidator.validate(schema, { projectId: "x".repeat(100) });
  assert.equal(tooLargeValue.ok, false);
  if (!tooLargeValue.ok) {
    assert.equal(tooLargeValue.error.code, "VALIDATION_LIMIT_EXCEEDED");
  }

  const secondSchema = outputSchema("urn:open-engineering:test:compiled-limit:1");
  const compiledLimit = new JsonSchemaValidationAdapter(undefined, { maxCompiledSchemas: 1 });
  assert.equal(compiledLimit.validate(schema, { projectId: "p1" }).ok, true);
  const overCompiledLimit = compiledLimit.validate(secondSchema, "value");
  assert.equal(overCompiledLimit.ok, false);
  if (!overCompiledLimit.ok) {
    assert.equal(overCompiledLimit.error.code, "SCHEMA_LIMIT_EXCEEDED");
  }

  const arraySchema = createPortableSchema({
    revision: "1.0.0",
    direction: "output",
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:open-engineering:test:array-limit:1",
      type: "array",
      items: { type: "string" },
    },
  });
  const arrayLimit = new JsonSchemaValidationAdapter(undefined, { maxArrayItems: 2 }).validate(
    arraySchema,
    ["a", "b", "c"],
  );
  assert.equal(arrayLimit.ok, false);
  if (!arrayLimit.ok) assert.equal(arrayLimit.error.code, "VALIDATION_LIMIT_EXCEEDED");
});

test("portable object input schema is accepted by the pinned MCP SDK", async () => {
  const schema = inputSchema();
  const standardSchema = fromJsonSchema<JsonValue>(
    schema.document as JsonSchemaType,
    new AjvJsonSchemaValidator(),
  );
  const validation = await standardSchema["~standard"].validate({ projectId: "sdk-project" });
  assert.deepEqual(validation, { value: { projectId: "sdk-project" } });

  const server = new McpServer({ name: "schema-compatibility-test", version: "0.1.0" });
  assert.doesNotThrow(() =>
    server.registerTool("portable_schema_test", { inputSchema: standardSchema }, async (value) => ({
      content: [{ type: "text", text: JSON.stringify(value) }],
    })),
  );
});

test("creates an immutable execution snapshot and rejects invalid Unicode", () => {
  const validator = new JsonSchemaValidationAdapter();
  const schema = createPortableSchema({
    revision: "1.0.0",
    direction: "input",
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:open-engineering:test:execution-input",
      type: "object",
    },
  });
  const source = { projects: [{ id: "solver \u{1F680}" }] };
  const result = validator.validateExecutionInput(schema, source);
  assert.equal(result.ok, true);
  if (!result.ok) return;

  source.projects[0]!.id = "changed";
  assert.deepEqual(result.value, { projects: [{ id: "solver \u{1F680}" }] });
  const snapshot = result.value as typeof source;
  assert.throws(() => {
    snapshot.projects[0]!.id = "changed again";
  }, TypeError);
  assert.throws(() => snapshot.projects.pop(), TypeError);

  for (const invalid of [{ id: "\uD800" }, { ["\uDC00"]: 1 }]) {
    const failure = validator.validateExecutionInput(schema, invalid);
    assert.equal(failure.ok, false);
    if (!failure.ok) assert.equal(failure.error.code, "INVALID_JSON_VALUE");
  }
});
