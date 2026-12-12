import assert from "node:assert/strict";
import test from "node:test";
import {
  type Connector,
  type ConnectorIdentity,
  type ConnectorStatus,
} from "../src/core/contracts/connector.ts";
import type { OperationDescriptor } from "../src/core/contracts/capability.ts";
import { connectorSuccess, type ConnectorResult } from "../src/core/contracts/result.ts";
import { createPortableSchema, JSON_SCHEMA_DIALECT } from "../src/core/contracts/schema.ts";
import {
  ConnectorRegistry,
  ConnectorRegistryError,
  createManagedConnector,
} from "../src/core/registry/connector-registry.ts";

function portableSchema(direction: "input" | "output", id: string) {
  return createPortableSchema({
    revision: "1.0.0",
    direction,
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: `urn:open-engineering:test:${id}:${direction}:1`,
      ...(direction === "input"
        ? {
            type: "object",
            properties: { projectId: { type: "string" } },
            required: ["projectId"],
            additionalProperties: false,
          }
        : { type: "string" }),
    },
  });
}

function readOperation(id = "project.inspect"): OperationDescriptor {
  return {
    id,
    name: "Inspect project",
    description: "Read project metadata.",
    classification: { kind: "READ", stateMutation: "none" },
    inputSchema: portableSchema("input", id),
    outputSchema: portableSchema("output", id),
    approval: { required: false },
  };
}

interface TestConnectorHandle {
  readonly connector: Connector;
  readonly definition: Connector;
  readonly disposalCount: () => number;
  readonly setStatus: (status: ConnectorStatus) => void;
}

function createConnector(
  id: string,
  options: {
    readonly operations?: readonly OperationDescriptor[];
    readonly dispose?: () => Promise<void>;
    readonly initialize?: () => Promise<ConnectorResult<void>>;
    readonly initialStatus?: ConnectorStatus;
  } = {},
): TestConnectorHandle {
  let status: ConnectorStatus = options.initialStatus ?? { state: "uninitialized" };
  let disposalCount = 0;
  const identity: ConnectorIdentity = {
    id,
    name: `Connector ${id}`,
    description: "A test connector.",
    version: "0.1.0",
    applicationName: "Test application",
    implementationVersion: "0.1.0",
  };

  const definition: Connector = {
    identity,
    operations: options.operations ?? [readOperation()],
    getStatus() {
      return status;
    },
  };
  const connector = createManagedConnector(definition, {
    async initialize() {
      if (options.initialize) {
        const result = await options.initialize();
        if (result.ok) status = { state: "ready" };
        return result;
      }
      status = { state: "ready" };
      return connectorSuccess(undefined);
    },
    async dispose() {
      disposalCount += 1;
      if (options.dispose) {
        await options.dispose();
      }
      status = { state: "disposed" };
    },
  });
  return {
    connector,
    definition,
    disposalCount: () => disposalCount,
    setStatus(nextStatus) {
      status = nextStatus;
    },
  };
}

function deferred<Value = void>(): {
  readonly promise: Promise<Value>;
  readonly resolve: (value?: Value) => void;
} {
  let resolve!: (value: Value | PromiseLike<Value>) => void;
  const promise = new Promise<Value>((complete) => {
    resolve = complete;
  });
  return {
    promise,
    resolve(value) {
      resolve(value as Value);
    },
  };
}

test("registers connectors and discovers them in stable ID order", () => {
  const registry = new ConnectorRegistry();
  registry.registerConnector(createConnector("zeta").connector);
  registry.registerConnector(createConnector("alpha").connector);

  assert.deepEqual(
    registry.discoverConnectors().map(({ identity }) => identity.id),
    ["alpha", "zeta"],
  );
});

test("rejects duplicate connector IDs", () => {
  const registry = new ConnectorRegistry();
  registry.registerConnector(createConnector("solver").connector);

  assert.throws(
    () => registry.registerConnector(createConnector("solver").connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "DUPLICATE_CONNECTOR_ID",
  );
});

test("rejects registering one managed instance twice in the same registry", () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("single-owner");
  registry.registerConnector(connector.connector);

  assert.throws(
    () => registry.registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_ALREADY_OWNED",
  );
  assert.deepEqual(
    registry.discoverConnectors().map(({ identity }) => identity.id),
    ["single-owner"],
  );
});

test("snapshots identity at creation and prevents identity mutation after registration", () => {
  const connector = createConnector("stable-identity");
  Object.assign(connector.definition.identity, {
    id: "changed.before.registration",
    name: "Changed before registration",
  });
  assert.equal(connector.connector.identity.id, "stable-identity");
  assert.equal(connector.connector.identity.name, "Connector stable-identity");

  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  const view = registry.getConnector("stable-identity");
  Object.assign(connector.definition.identity, {
    id: "changed.after.registration",
    name: "Changed after registration",
  });
  assert.equal(Reflect.set(connector.connector.identity, "id", "mutated"), false);
  assert.equal(view.identity.id, "stable-identity");
  assert.equal(registry.discoverConnectors()[0]?.identity.id, "stable-identity");
  assert.throws(
    () => registry.registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_ALREADY_OWNED",
  );
  assert.deepEqual(
    registry.discoverConnectors().map(({ identity }) => identity.id),
    ["stable-identity"],
  );
});

test("rejects invalid initial lifecycle states without reserving ownership", () => {
  for (const initialStatus of [
    { state: "initializing" },
    { state: "unavailable" },
    { state: "disposed" },
  ] as const) {
    const connector = createConnector(`invalid-${initialStatus.state}`, { initialStatus });
    assert.throws(
      () => new ConnectorRegistry().registerConnector(connector.connector),
      (error: unknown) =>
        error instanceof ConnectorRegistryError && error.code === "CONNECTOR_UNAVAILABLE",
    );
    connector.setStatus({ state: "uninitialized" });
    const retryRegistry = new ConnectorRegistry();
    retryRegistry.registerConnector(connector.connector);
    assert.equal(
      retryRegistry.getConnector(connector.connector.identity.id).identity.id,
      connector.connector.identity.id,
    );
  }
});

test("looks up connectors and reports their lifecycle status", async () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("solver");
  registry.registerConnector(connector.connector);
  const view = registry.getConnector("solver");

  assert.notEqual(view, connector.connector);
  assert.equal(Reflect.get(view, "dispose"), undefined);
  assert.equal(Reflect.get(view, "initialize"), undefined);
  assert.equal(Reflect.get(connector.connector, "dispose"), undefined);
  assert.equal(Reflect.get(connector.connector, "initialize"), undefined);
  assert.equal(Reflect.get(connector.definition, "dispose"), undefined);
  assert.equal(Reflect.get(connector.definition, "initialize"), undefined);
  assert.equal(view.identity.id, connector.connector.identity.id);
  assert.deepEqual(registry.getConnectorStatus("solver"), { state: "uninitialized" });

  const initialization = await registry.initializeConnector("solver");
  assert.deepEqual(initialization, { ok: true, value: undefined });
  assert.deepEqual(registry.getConnectorStatus("solver"), { state: "ready" });
  const lease = registry.acquireExecutionLease("solver");
  assert.equal(Reflect.get(lease.connector, "dispose"), undefined);
  lease.release();
});

test("adopts ready connectors without invoking initialization twice", async () => {
  let initializeCalls = 0;
  const connector = createConnector("already-ready", {
    initialStatus: { state: "ready" },
    initialize: async () => {
      initializeCalls += 1;
      return connectorSuccess(undefined);
    },
  });
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);

  assert.deepEqual(await registry.initializeConnector("already-ready"), {
    ok: true,
    value: undefined,
  });
  assert.equal(initializeCalls, 0);
  const lease = registry.acquireExecutionLease("already-ready");
  lease.release();
});

test("coalesces concurrent initialization and rejects execution until it is ready", async () => {
  const registry = new ConnectorRegistry();
  const initialization = deferred<ConnectorResult<void>>();
  let initializeCalls = 0;
  const connector = createConnector("initializing", {
    initialize: async () => {
      initializeCalls += 1;
      return initialization.promise;
    },
  });
  registry.registerConnector(connector.connector);

  const first = registry.initializeConnector("initializing");
  const second = registry.initializeConnector("initializing");
  assert.equal(first, second);
  assert.equal(initializeCalls, 0);
  assert.throws(
    () => registry.acquireExecutionLease("initializing"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_UNAVAILABLE",
  );
  assert.deepEqual(registry.getConnectorStatus("initializing"), { state: "initializing" });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(initializeCalls, 1);
  initialization.resolve(connectorSuccess(undefined));
  assert.deepEqual(await first, { ok: true, value: undefined });
  assert.deepEqual(registry.getConnectorStatus("initializing"), { state: "ready" });
});

test("unregistration prevents initialization and waits for initialization to settle", async () => {
  const registry = new ConnectorRegistry();
  const initialization = deferred<ConnectorResult<void>>();
  let disposeCalls = 0;
  const connector = createConnector("init-removal", {
    initialize: () => initialization.promise,
    dispose: async () => {
      disposeCalls += 1;
    },
  });
  registry.registerConnector(connector.connector);

  const pendingInitialization = registry.initializeConnector("init-removal");
  const removal = registry.unregisterConnector("init-removal");
  assert.equal(registry.getConnector("init-removal").getStatus().state, "unavailable");
  assert.throws(
    () => registry.initializeConnector("init-removal"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_UNAVAILABLE",
  );
  assert.throws(
    () => registry.acquireExecutionLease("init-removal"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_UNAVAILABLE",
  );

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(disposeCalls, 0);
  initialization.resolve(connectorSuccess(undefined));
  assert.deepEqual(await pendingInitialization, { ok: true, value: undefined });
  assert.equal(await removal, true);
  assert.equal(disposeCalls, 1);
  assert.deepEqual(connector.connector.getStatus(), { state: "disposed" });
  assert.throws(
    () => registry.initializeConnector("init-removal"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );
});

test("initialization failure is sanitized and cached without retry", async () => {
  const registry = new ConnectorRegistry();
  let initializeCalls = 0;
  const connector = createConnector("failed-init", {
    initialize: async () => {
      initializeCalls += 1;
      throw new Error("sensitive initialization detail");
    },
  });
  registry.registerConnector(connector.connector);

  const result = await registry.initializeConnector("failed-init");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, "CONNECTOR_UNAVAILABLE");
    assert.equal(result.error.description.includes("sensitive"), false);
  }
  assert.deepEqual(await registry.initializeConnector("failed-init"), result);
  assert.equal(initializeCalls, 1);
  assert.deepEqual(registry.getConnectorStatus("failed-init"), { state: "unavailable" });
});

test("initialization after completed unregistration is rejected", async () => {
  const registry = new ConnectorRegistry();
  registry.registerConnector(createConnector("removed").connector);
  assert.equal(await registry.unregisterConnector("removed"), true);

  assert.throws(
    () => registry.initializeConnector("removed"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );
});

test("snapshots operation metadata and protects the registered view from mutation", () => {
  const registry = new ConnectorRegistry();
  const operation: OperationDescriptor = {
    ...readOperation("snapshot.inspect"),
    permissionPolicy: { id: "policy.v1", description: "Original policy." },
  };
  const operations = [operation];
  const connector = createConnector("snapshot-connector", { operations });
  registry.registerConnector(connector.connector);
  const view = registry.getConnector("snapshot-connector");

  operations.push(readOperation("added.after.registration"));
  Object.assign(connector.definition, {
    operations: [readOperation("replacement.after.registration")],
  });
  Object.assign(connector.definition.identity, { name: "Changed connector" });
  Object.assign(operation, {
    classification: {
      kind: "COMPUTE",
      stateMutation: "none",
      mayBeResourceIntensive: true,
    },
    permissionPolicy: { id: "policy.v2", description: "Changed policy." },
    name: "Changed operation",
  });

  assert.deepEqual(
    view.operations.map(({ id }) => id),
    ["snapshot.inspect"],
  );
  assert.equal(view.identity.name, "Connector snapshot-connector");
  assert.equal(view.operations[0]?.name, "Inspect project");
  assert.equal(view.operations[0]?.classification.kind, "READ");
  assert.equal(view.operations[0]?.permissionPolicy?.id, "policy.v1");
  assert.equal(Reflect.set(view.identity, "name", "Consumer mutation"), false);
  assert.equal(Reflect.set(view.operations[0]!, "name", "Consumer mutation"), false);
  assert.equal(Reflect.set(view.operations[0]!.inputSchema.document, "type", "string"), false);
});

test("sanitizes exceptions thrown while inspecting connector metadata", () => {
  const connector = createConnector("hostile-metadata");
  const hostileDefinition = new Proxy(connector.definition, {
    get(target, property, receiver) {
      if (property === "identity") throw new Error("sensitive application detail");
      return Reflect.get(target, property, receiver);
    },
  });

  assert.throws(
    () =>
      createManagedConnector(hostileDefinition, {
        initialize: async () => connectorSuccess(undefined),
        dispose: async () => {},
      }),
    (error: unknown) =>
      error instanceof ConnectorRegistryError &&
      error.code === "INVALID_CONNECTOR_METADATA" &&
      !error.message.includes("sensitive application detail"),
  );
});

test("unknown connector lookup reports a typed registry error", () => {
  const registry = new ConnectorRegistry();

  assert.throws(
    () => registry.getConnector("missing"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );
});

test("registration identity prevents a stale lease from reaching a replacement", async () => {
  const registry = new ConnectorRegistry();
  registry.registerConnector(createConnector("solver").connector);
  await registry.initializeConnector("solver");
  const original = registry.getRegistration("solver");
  assert.equal(registry.getRegistration("solver").id, original.id);
  registry.acquireExecutionLease("solver", original.id).release();

  assert.equal(await registry.unregisterConnector("solver"), true);
  registry.registerConnector(createConnector("solver").connector);
  await registry.initializeConnector("solver");
  const replacement = registry.getRegistration("solver");
  assert.notEqual(replacement.id, original.id);
  assert.throws(
    () => registry.acquireExecutionLease("solver", original.id),
    (error) => error instanceof ConnectorRegistryError && error.code === "CONNECTOR_UNAVAILABLE",
  );

  const lease = registry.acquireExecutionLease("solver", replacement.id);
  assert.equal(lease.connector, replacement.connector);
  lease.release();
});

test("unregister disposes before removal and coalesces concurrent requests", async () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("solver");
  registry.registerConnector(connector.connector);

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

test("exclusive ownership blocks another registry until disposal completes", async () => {
  const registryA = new ConnectorRegistry();
  const registryB = new ConnectorRegistry();
  const disposal = deferred();
  const connector = createConnector("cross-registry", {
    initialStatus: { state: "ready" },
    dispose: () => disposal.promise,
  });
  registryA.registerConnector(connector.connector);

  assert.throws(
    () => registryB.registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_ALREADY_OWNED",
  );
  assert.throws(
    () => registryB.acquireExecutionLease("cross-registry"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );

  const leaseA = registryA.acquireExecutionLease("cross-registry");
  const removal = registryA.unregisterConnector("cross-registry");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(connector.disposalCount(), 0);
  assert.deepEqual(registryA.getConnectorStatus("cross-registry"), { state: "unavailable" });
  assert.throws(
    () => registryB.acquireExecutionLease("cross-registry"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );
  assert.throws(
    () => registryB.registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_ALREADY_OWNED",
  );

  leaseA.release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(connector.disposalCount(), 1);
  assert.throws(
    () => registryB.registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_ALREADY_OWNED",
  );
  disposal.resolve();
  assert.equal(await removal, true);
  assert.equal(connector.disposalCount(), 1);
  assert.throws(
    () => registryB.registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "INVALID_CONNECTOR_METADATA",
  );
});

test("reserves connector ownership before calling its status callback", async () => {
  const registryA = new ConnectorRegistry();
  const registryB = new ConnectorRegistry();
  const identity: ConnectorIdentity = {
    id: "reentrant-registration",
    name: "Reentrant connector",
    description: "A connector that attempts nested registration.",
    version: "0.1.0",
    applicationName: "Test application",
    implementationVersion: "0.1.0",
  };
  let connector!: Connector;
  let attemptedNestedRegistration = false;
  let nestedRegistrationError: unknown;
  let disposalCount = 0;
  let status: ConnectorStatus = { state: "uninitialized" };
  connector = createManagedConnector(
    {
      identity,
      operations: [readOperation()],
      getStatus() {
        if (!attemptedNestedRegistration) {
          attemptedNestedRegistration = true;
          try {
            registryB.registerConnector(connector);
          } catch (error) {
            nestedRegistrationError = error;
          }
        }
        return status;
      },
    },
    {
      async initialize() {
        status = { state: "ready" };
        return connectorSuccess(undefined);
      },
      async dispose() {
        disposalCount += 1;
        status = { state: "disposed" };
      },
    },
  );

  registryA.registerConnector(connector);

  assert.ok(nestedRegistrationError instanceof ConnectorRegistryError);
  assert.equal(nestedRegistrationError.code, "CONNECTOR_ALREADY_OWNED");
  assert.deepEqual(
    registryA.discoverConnectors().map(({ identity: registeredIdentity }) => registeredIdentity.id),
    ["reentrant-registration"],
  );
  assert.deepEqual(registryB.discoverConnectors(), []);
  assert.throws(
    () => registryB.acquireExecutionLease("reentrant-registration"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );

  assert.deepEqual(await registryA.initializeConnector("reentrant-registration"), {
    ok: true,
    value: undefined,
  });
  const lease = registryA.acquireExecutionLease("reentrant-registration");
  const removal = registryA.unregisterConnector("reentrant-registration");
  assert.equal(disposalCount, 0);
  lease.release();
  assert.equal(await removal, true);
  assert.equal(disposalCount, 1);
});

test("does not start initialization when getStatus begins unregistration", async () => {
  const registry = new ConnectorRegistry();
  const id = "reentrant-init";
  let status: ConnectorStatus = { state: "uninitialized" };
  let getStatusArmed = false;
  let unregistrationStarted = false;
  let removal: Promise<boolean> | undefined;
  let initializeCalls = 0;
  let disposeCalls = 0;
  const connector = createManagedConnector(
    {
      identity: {
        id,
        name: "Reentrant initialization",
        description: "Starts unregistration from getStatus.",
        version: "0.1.0",
        applicationName: "Test application",
        implementationVersion: "0.1.0",
      },
      operations: [readOperation()],
      getStatus() {
        if (getStatusArmed && !unregistrationStarted) {
          unregistrationStarted = true;
          removal = registry.unregisterConnector(id);
        }
        return status;
      },
    },
    {
      async initialize() {
        initializeCalls += 1;
        status = { state: "ready" };
        return connectorSuccess(undefined);
      },
      async dispose() {
        disposeCalls += 1;
        status = { state: "disposed" };
      },
    },
  );
  registry.registerConnector(connector);
  getStatusArmed = true;

  const result = await registry.initializeConnector(id);

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "CONNECTOR_UNAVAILABLE");
  assert.equal(initializeCalls, 0);
  assert.ok(removal);
  assert.equal(await removal, true);
  assert.equal(disposeCalls, 1);
});

test("does not grant a lease when getStatus begins unregistration", async () => {
  const registry = new ConnectorRegistry();
  const id = "reentrant-lease";
  let getStatusArmed = false;
  let unregistrationStarted = false;
  let removal: Promise<boolean> | undefined;
  let disposeCalls = 0;
  const connector = createManagedConnector(
    {
      identity: {
        id,
        name: "Reentrant lease",
        description: "Starts unregistration from getStatus.",
        version: "0.1.0",
        applicationName: "Test application",
        implementationVersion: "0.1.0",
      },
      operations: [readOperation()],
      getStatus() {
        if (getStatusArmed && !unregistrationStarted) {
          unregistrationStarted = true;
          removal = registry.unregisterConnector(id);
        }
        return { state: "ready" };
      },
    },
    {
      async initialize() {
        return connectorSuccess(undefined);
      },
      async dispose() {
        disposeCalls += 1;
      },
    },
  );
  registry.registerConnector(connector);
  getStatusArmed = true;

  assert.throws(
    () => registry.acquireExecutionLease(id),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_UNAVAILABLE",
  );
  assert.ok(removal);
  assert.equal(await removal, true);
  assert.equal(disposeCalls, 1);
});

test("coalesces recursive initialization from getStatus", async () => {
  const registry = new ConnectorRegistry();
  const id = "recursive-init";
  const initialization = deferred<ConnectorResult<void>>();
  const initializationStarted = deferred<void>();
  let status: ConnectorStatus = { state: "uninitialized" };
  let getStatusArmed = false;
  let recursiveCallMade = false;
  let recursiveInitialization: Promise<ConnectorResult<void>> | undefined;
  let initializeCalls = 0;
  const connector = createManagedConnector(
    {
      identity: {
        id,
        name: "Recursive initialization",
        description: "Recursively initializes from getStatus.",
        version: "0.1.0",
        applicationName: "Test application",
        implementationVersion: "0.1.0",
      },
      operations: [readOperation()],
      getStatus() {
        if (getStatusArmed && !recursiveCallMade) {
          recursiveCallMade = true;
          recursiveInitialization = registry.initializeConnector(id);
        }
        return status;
      },
    },
    {
      async initialize() {
        initializeCalls += 1;
        initializationStarted.resolve();
        const result = await initialization.promise;
        if (result.ok) status = { state: "ready" };
        return result;
      },
      async dispose() {
        status = { state: "disposed" };
      },
    },
  );
  registry.registerConnector(connector);
  getStatusArmed = true;

  const outerInitialization = registry.initializeConnector(id);
  assert.equal(recursiveInitialization, outerInitialization);
  await initializationStarted.promise;
  assert.equal(initializeCalls, 1);
  initialization.resolve(connectorSuccess(undefined));
  assert.deepEqual(await Promise.all([outerInitialization, recursiveInitialization]), [
    { ok: true, value: undefined },
    { ok: true, value: undefined },
  ]);
});

test("unregistration waits for recursively initialized work", async () => {
  const registry = new ConnectorRegistry();
  const id = "recursive-init-removal";
  const initialization = deferred<ConnectorResult<void>>();
  const initializationStarted = deferred<void>();
  let status: ConnectorStatus = { state: "uninitialized" };
  let getStatusArmed = false;
  let recursiveCallMade = false;
  let recursiveInitialization: Promise<ConnectorResult<void>> | undefined;
  let removal: Promise<boolean> | undefined;
  let initializeCalls = 0;
  let disposeCalls = 0;
  const connector = createManagedConnector(
    {
      identity: {
        id,
        name: "Recursive initialization with removal",
        description: "Recursively initializes before unregistration.",
        version: "0.1.0",
        applicationName: "Test application",
        implementationVersion: "0.1.0",
      },
      operations: [readOperation()],
      getStatus() {
        if (getStatusArmed && !recursiveCallMade) {
          recursiveCallMade = true;
          recursiveInitialization = registry.initializeConnector(id);
          // Close after the status check reserves this attempt but before its initializer runs.
          queueMicrotask(() => {
            removal = registry.unregisterConnector(id);
          });
        }
        return status;
      },
    },
    {
      async initialize() {
        initializeCalls += 1;
        initializationStarted.resolve();
        const result = await initialization.promise;
        if (result.ok) status = { state: "ready" };
        return result;
      },
      async dispose() {
        disposeCalls += 1;
        status = { state: "disposed" };
      },
    },
  );
  registry.registerConnector(connector);
  getStatusArmed = true;

  const outerInitialization = registry.initializeConnector(id);
  assert.equal(recursiveInitialization, outerInitialization);
  await initializationStarted.promise;
  assert.equal(initializeCalls, 1);
  assert.ok(removal);
  assert.equal(disposeCalls, 0);

  initialization.resolve(connectorSuccess(undefined));
  assert.deepEqual(await Promise.all([outerInitialization, recursiveInitialization]), [
    { ok: true, value: undefined },
    { ok: true, value: undefined },
  ]);
  assert.equal(await removal, true);
  assert.equal(disposeCalls, 1);
  assert.deepEqual(connector.getStatus(), { state: "disposed" });
  assert.deepEqual(registry.discoverConnectors(), []);
});

test("a never-settling disposer retains ownership and does not report success", async () => {
  const registryA = new ConnectorRegistry();
  const registryB = new ConnectorRegistry();
  const disposal = deferred();
  const connector = createConnector("stalled-disposal", {
    initialStatus: { state: "ready" },
    dispose: () => disposal.promise,
  });
  registryA.registerConnector(connector.connector);

  let settled = false;
  const removal = registryA.unregisterConnector("stalled-disposal");
  removal.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const concurrentRemoval = registryA.unregisterConnector("stalled-disposal");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(connector.disposalCount(), 1);
  assert.deepEqual(registryA.getConnectorStatus("stalled-disposal"), { state: "unavailable" });
  assert.throws(
    () => registryB.registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_ALREADY_OWNED",
  );
  assert.throws(
    () => registryB.acquireExecutionLease("stalled-disposal"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND",
  );

  disposal.resolve();
  assert.deepEqual(await Promise.all([removal, concurrentRemoval]), [true, true]);
  assert.equal(connector.disposalCount(), 1);
  assert.equal(registryA.discoverConnectors().length, 0);
});

test("retained connector views remain unavailable after unregistration", async () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("retained-view");
  registry.registerConnector(connector.connector);
  const view = registry.getConnector("retained-view");

  assert.equal(await registry.unregisterConnector("retained-view"), true);
  assert.deepEqual(view.getStatus(), { state: "unavailable" });
  assert.equal(Reflect.get(view, "initialize"), undefined);
  assert.equal(Reflect.get(view, "dispose"), undefined);
  assert.equal(Reflect.get(connector.connector, "initialize"), undefined);
  assert.equal(Reflect.get(connector.connector, "dispose"), undefined);
});

test("registration is rejected while connector disposal is pending", async () => {
  const registry = new ConnectorRegistry();
  const disposal = deferred();
  const connector = createConnector("solver", { dispose: () => disposal.promise });
  registry.registerConnector(connector.connector);

  const removal = registry.unregisterConnector("solver");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.throws(
    () => registry.registerConnector(createConnector("solver").connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "DUPLICATE_CONNECTOR_ID",
  );

  disposal.resolve();
  assert.equal(await removal, true);
});

test("failed disposal leaves the connector registered", async () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("solver", {
    dispose: async () => {
      throw new Error("shutdown failed");
    },
  });
  registry.registerConnector(connector.connector);

  await assert.rejects(
    registry.unregisterConnector("solver"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError &&
      error.code === "CONNECTOR_UNAVAILABLE" &&
      !error.message.includes("shutdown failed"),
  );
  assert.equal(registry.getConnector("solver").identity.id, "solver");
  assert.deepEqual(registry.getConnectorStatus("solver"), { state: "unavailable" });
  await assert.rejects(
    registry.unregisterConnector("solver"),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_UNAVAILABLE",
  );
  assert.equal(connector.disposalCount(), 1);
  assert.throws(
    () => new ConnectorRegistry().registerConnector(connector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "CONNECTOR_ALREADY_OWNED",
  );
});

test("rejects invalid identity and duplicate operation metadata", () => {
  const registry = new ConnectorRegistry();
  const connector = createConnector("invalid");
  const invalidIdentity = {
    ...connector.definition,
    identity: {
      ...connector.definition.identity,
      name: " ",
    },
  };

  assert.throws(
    () =>
      registry.registerConnector(
        createManagedConnector(invalidIdentity, {
          initialize: async () => connectorSuccess(undefined),
          dispose: async () => {},
        }),
      ),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "INVALID_CONNECTOR_METADATA",
  );

  const duplicateOperations = createConnector("duplicate-operations", {
    operations: [readOperation("same.operation"), readOperation("same.operation")],
  });
  assert.throws(
    () => registry.registerConnector(duplicateOperations.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "INVALID_CONNECTOR_METADATA",
  );
});

test("rejects portable schemas assigned to the wrong operation direction", () => {
  const operation = readOperation("direction.check");
  const invalidOperation = {
    ...operation,
    inputSchema: operation.outputSchema,
  } as OperationDescriptor;

  assert.throws(
    () =>
      new ConnectorRegistry().registerConnector(
        createConnector("direction-check", { operations: [invalidOperation] }).connector,
      ),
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
    () =>
      registry.registerConnector(
        createConnector("exporter", { operations: [invalidExport] }).connector,
      ),
    (error: unknown) =>
      error instanceof ConnectorRegistryError && error.code === "INVALID_CONNECTOR_METADATA",
  );
});
