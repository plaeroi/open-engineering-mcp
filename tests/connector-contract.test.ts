import assert from "node:assert/strict";
import test from "node:test";
import {
  type OperationDescriptor,
  type ValueSchema,
  validateValue,
} from "../src/core/contracts/capability.ts";
import {
  connectorFailure,
  connectorSuccess,
  type ConnectorError,
} from "../src/core/contracts/result.ts";

const stringSchema: ValueSchema<string> = {
  safeParse(value) {
    return typeof value === "string" ? { success: true, data: value } : { success: false };
  },
};

const classifications: readonly OperationDescriptor[] = [
  {
    id: "project.inspect",
    name: "Inspect project",
    description: "Read project metadata.",
    classification: { kind: "READ", stateMutation: "none" },
    inputSchema: stringSchema,
    outputSchema: stringSchema,
    approval: { required: false },
  },
  {
    id: "simulation.run",
    name: "Run simulation",
    description: "Request an application-owned simulation.",
    classification: {
      kind: "COMPUTE",
      stateMutation: "none",
      mayBeResourceIntensive: true,
    },
    inputSchema: stringSchema,
    outputSchema: stringSchema,
    approval: { required: true, reason: "Simulation use may require review." },
    timeoutMs: 60_000,
  },
  {
    id: "project.update",
    name: "Update project",
    description: "Modify application project data.",
    classification: {
      kind: "MODIFY",
      stateMutation: "may_change",
      permissionPolicyRequired: true,
    },
    permissionPolicy: {
      id: "project-write",
      description: "Controls permission to change project data.",
    },
    inputSchema: stringSchema,
    outputSchema: stringSchema,
    approval: { required: false },
  },
  {
    id: "results.export",
    name: "Export results",
    description: "Export results outside the application.",
    classification: {
      kind: "EXPORT_EXTERNAL",
      externalEffects: "may_export_or_trigger",
      permissionPolicyRequired: true,
    },
    permissionPolicy: {
      id: "result-export",
      description: "Controls export destinations and allowed data.",
    },
    inputSchema: stringSchema,
    outputSchema: stringSchema,
    approval: { required: true, reason: "Confirm the export before it runs." },
  },
];

test("operation classifications remain distinct", () => {
  assert.deepEqual(
    classifications.map((operation) => operation.classification.kind),
    ["READ", "COMPUTE", "MODIFY", "EXPORT_EXTERNAL"],
  );
  assert.equal(classifications[1]?.classification.kind, "COMPUTE");
  assert.equal(classifications[2]?.classification.kind, "MODIFY");
  assert.equal(classifications[3]?.approval.required, true);
});

test("schema validation accepts valid values and returns a safe validation failure", () => {
  assert.deepEqual(validateValue(stringSchema, "project-1"), {
    ok: true,
    value: "project-1",
  });
  assert.deepEqual(validateValue(stringSchema, { secret: "not exposed" }), {
    ok: false,
    error: {
      kind: "validation_failure",
      code: "VALIDATION_FAILED",
      description: "The value did not match the declared operation schema.",
    },
  });
});

test("connector results distinguish success and all supported failure categories", () => {
  assert.deepEqual(connectorSuccess({ completed: true }), {
    ok: true,
    value: { completed: true },
  });

  const errors: readonly ConnectorError[] = [
    {
      kind: "validation_failure",
      code: "VALIDATION_FAILED",
      description: "The input is invalid.",
    },
    {
      kind: "permission_denied",
      code: "PERMISSION_DENIED",
      description: "The operation is not permitted.",
    },
    {
      kind: "approval_required",
      code: "APPROVAL_REQUIRED",
      description: "Human approval is required.",
    },
    {
      kind: "application_unavailable",
      code: "APPLICATION_UNAVAILABLE",
      description: "The application is unavailable.",
    },
    {
      kind: "execution_timeout",
      code: "EXECUTION_TIMEOUT",
      description: "The operation timed out.",
    },
    {
      kind: "internal_connector_failure",
      code: "INTERNAL_CONNECTOR_FAILURE",
      description: "The connector could not complete the operation.",
    },
  ];

  for (const error of errors) {
    assert.deepEqual(connectorFailure(error), { ok: false, error });
  }
});
