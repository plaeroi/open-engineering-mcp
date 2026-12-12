import type { OperationDescriptor } from "../core/contracts/capability.js";
import { connectorFailure, connectorSuccess } from "../core/contracts/result.js";
import { createPortableSchema, JSON_SCHEMA_DIALECT } from "../core/contracts/schema.js";
import { createManagedConnector } from "../core/registry/connector-registry.js";
import type { OperationHandler } from "../core/runtime/internal-execution-runner.js";

export function createLengthConverter() {
  const identity = {
    id: "length-converter",
    name: "Length Converter",
    description: "Converts a length from millimetres to metres.",
    version: "1.0.0",
    applicationName: "Engineering Example",
    implementationVersion: "1.0.0",
  };
  const operation: OperationDescriptor = {
    id: "convert-length",
    name: "Convert length",
    description: identity.description,
    classification: { kind: "READ", stateMutation: "none" },
    approval: {
      required: true,
      reason: "Confirm access to the project before converting its length.",
    },
    inputSchema: createPortableSchema({
      revision: "1.0.0",
      direction: "input",
      document: {
        $schema: JSON_SCHEMA_DIALECT,
        $id: "urn:open-engineering:example:length:input",
        type: "object",
        properties: { project: { type: "string", maxLength: 64 }, millimetres: { type: "number" } },
        required: ["project", "millimetres"],
        additionalProperties: false,
      },
    }),
    outputSchema: createPortableSchema({
      revision: "1.0.0",
      direction: "output",
      document: {
        $schema: JSON_SCHEMA_DIALECT,
        $id: "urn:open-engineering:example:length:output",
        type: "object",
        properties: { metres: { type: "number" }, unit: { const: "m" } },
        required: ["metres", "unit"],
        additionalProperties: false,
      },
    }),
  };
  const connector = createManagedConnector(
    {
      identity,
      operations: [operation],
      getStatus: () => ({ state: "ready" }),
    },
    { initialize: async () => connectorSuccess(undefined), dispose: async () => {} },
  );
  const convert: OperationHandler = async (input) => {
    if (
      !input ||
      typeof input !== "object" ||
      !("millimetres" in input) ||
      typeof input.millimetres !== "number"
    ) {
      return connectorFailure({
        kind: "validation_failure",
        code: "VALIDATION_FAILED",
        description: "Expected a length.",
      });
    }
    return connectorSuccess({ metres: input.millimetres / 1_000, unit: "m" });
  };

  return { connector, operation, convert };
}
