import assert from "node:assert/strict";
import test from "node:test";
import {
  type Connector,
  type ConnectorIdentity,
  type ConnectorStatus,
} from "../src/core/contracts/connector.ts";
import { type OperationDescriptor, type ValueSchema } from "../src/core/contracts/capability.ts";
import { connectorSuccess } from "../src/core/contracts/result.ts";
import {
  ConnectorRegistry,
  ConnectorRegistryError,
} from "../src/core/registry/connector-registry.ts";

const stringSchema: ValueSchema<string> = {
  safeParse(value) {
    return typeof value === "string" ? { success: true, data: value } : { success: false };
  },
};

function readOperation(id = "project.inspect"): OperationDescriptor<string, string> {
  return {
    id,
    name: "Inspect project",
    description: "Read project metadata.",
    classification: { kind: "READ", stateMutation: "none" },
    inputSchema: stringSchema,
    outputSchema: stringSchema,
    approval: { required: false },
  };
}

function createConnector(
  id: string,
  options: {
    readonly operations?: readonly OperationDescriptor[];
    readonly dispose?: () => Promise<void>;
  } = {},
): Connector & { readonly disposalCount: () => number } {
  let status: ConnectorStatus = { state: "uninitialized" };
  let disposalCount = 0;
  const identity: ConnectorIdentity = {
    id,
    name: `Connector ${id}`,
    description: "A test connector.",
    version: "0.1.0",
    applicationName: "Test application",
    implementationVersion: "0.1.0",
  };

  return {
    identity,
    operations: options.operations ?? [readOperation()],
    async initialize() {
      status = { state: "ready" };
      return connectorSuccess(undefined);
    },
    getStatus() {
      return status;
    },
    async dispose() {
      disposalCount += 1;
      if (options.dispose) {
        await options.dispose();
      }
      status = { state: "disposed" };
    },
    disposalCount: () => disposalCount,
  };
}

test("registers connectors and discovers them in stable ID order", () => {
  const registry = new ConnectorRegistry();
  registry.registerConnector(createConnector("zeta"));
  registry.registerConnector(createConnector("alpha"));

  assert.deepEqual(
    registry.discoverConnectors().map(({ identity }) => identity.id),
    ["alpha", "zeta"],
  );
});

test("rejects duplicate connector IDs", () => {
  const registry = new ConnectorRegistry();
  registry.registerConnector(createConnector("solver"));

  assert.throws(
    () => registry.registerConnector(createConnector("solver")),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "DUPLICATE_CONNECTOR_ID",
  );
});

test("looks up connectors and reports their lifecycle status", async () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("solver");
  registry.registerConnector(connector);

  assert.equal(registry.getConnector("solver"), connector);
  assert.deepEqual(registry.getConnectorStatus("solver"), { state: "uninitialized" });

  const initialization = await connector.initialize();
  assert.deepEqual(initialization, { ok: true, value: undefined });
  assert.deepEqual(registry.getConnectorStatus("solver"), { state: "ready" });
});

test("unknown connector lookup reports a typed registry error", () => {
  const registry = new ConnectorRegistry();

  assert.throws(
    () => registry.getConnector("missing"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );
});

test("unregister disposes before removal and coalesces concurrent requests", async () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("solver");
  registry.registerConnector(connector);

  assert.deepEqual(
    await Promise.all([
      registry.unregisterConnector("solver"),
      registry.unregisterConnector("solver"),
    ]),
    [true, true],
  );
  assert.equal(connector.disposalCount(), 1);
  assert.deepEqual(registry.discoverConnectors(), []);
  assert.equal(await registry.unregisterConnector("solver"), false);
});

test("failed disposal leaves the connector registered", async () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("solver", {
    dispose: async () => {
      throw new Error("shutdown failed");
    },
  });
  registry.registerConnector(connector);

  await assert.rejects(registry.unregisterConnector("solver"), /shutdown failed/);
  assert.equal(registry.getConnector("solver"), connector);
});

test("rejects invalid identity and duplicate operation metadata", () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("invalid");
  const invalidIdentity = {
    ...connector,
    identity: {
      ...connector.identity,
      name: " ",
    },
  };

  assert.throws(
    () => registry.registerConnector(invalidIdentity),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "INVALID_CONNECTOR_METADATA",
  );

  const duplicateOperations = createConnector("duplicate-operations", {
    operations: [readOperation("same.operation"), readOperation("same.operation")],
  });
  assert.throws(
    () => registry.registerConnector(duplicateOperations),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "INVALID_CONNECTOR_METADATA",
  );
});

test("requires a policy and approval for external operations at registration", () => {
  const invalidExport = {
    ...readOperation("results.export"),
    classification: {
      kind: "EXPORT_EXTERNAL",
      externalEffects: "may_export_or_trigger",
      permissionPolicyRequired: true,
    },
    permissionPolicy: {
      id: "export-policy",
      description: "Controls exports.",
    },
    approval: { required: false },
  } as unknown as OperationDescriptor;
  const registry = new ConnectorRegistry();

  assert.throws(
    () => registry.registerConnector(createConnector("exporter", { operations: [invalidExport] })),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "INVALID_CONNECTOR_METADATA",
  );
});
