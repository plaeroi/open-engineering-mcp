import { createSecretKey } from "node:crypto";
import { SqliteSecurityStore } from "../src/adapters/storage/sqlite-security-store.ts";
import { ApprovalService } from "../src/core/approval/approval-service.ts";
import { ExecutionGateway } from "../src/core/runtime/execution-gateway.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type {
  Connector,
  ConnectorIdentity,
  ConnectorStatus,
} from "../src/core/contracts/connector.ts";
import {
  type OperationDescriptor,
  type OperationClassification,
} from "../src/core/contracts/capability.ts";
import {
  connectorFailure,
  connectorSuccess,
  type ConnectorResult,
} from "../src/core/contracts/result.ts";
import {
  createPortableSchema,
  JSON_SCHEMA_DIALECT,
  type JsonValue,
} from "../src/core/contracts/schema.ts";
import { JsonSchemaValidationAdapter } from "../src/core/adapters/json-schema-validation.ts";
import {
  ConnectorRegistry,
  ConnectorRegistryError,
  createManagedConnector,
} from "../src/core/registry/connector-registry.ts";
import {
  ConnectorExecutionConfigurationError,
  createInternalExecutionRuntime,
  type ExecutionRequestContext,
  type OperationExecutionContext,
  type OperationHandler,
  type OperationHandlerBinding,
  type OperationHandlerRegistry,
} from "../src/core/runtime/internal-execution-runner.ts";

interface TestConnectorHandle {
  readonly connector: Connector;
  readonly setStatus: (status: ConnectorStatus) => void;
  readonly disposalCount: () => number;
}

function createOperation(
  id = "test.run",
  options: {
    readonly classification?: OperationClassification;
    readonly approvalRequired?: boolean;
    readonly timeoutMs?: number;
  } = {},
): OperationDescriptor {
  const classification =
    options.classification ?? ({ kind: "READ", stateMutation: "none" } as const);
  const common = {
    id,
    name: "Run test operation",
    description: "Runs a deterministic test operation.",
    inputSchema: createPortableSchema({
      revision: "1.0.0",
      direction: "input",
      document: {
        $schema: JSON_SCHEMA_DIALECT,
        $id: `urn:open-engineering:test:${id}:input`,
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
    }),
    outputSchema: createPortableSchema({
      revision: "1.0.0",
      direction: "output",
      document: {
        $schema: JSON_SCHEMA_DIALECT,
        $id: `urn:open-engineering:test:${id}:output`,
        type: "string",
      },
    }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
  const approval: OperationDescriptor["approval"] = options.approvalRequired
    ? { required: true, reason: "Test-only approval metadata." }
    : { required: false };
  if (classification.kind === "MODIFY") {
    return {
      ...common,
      classification,
      approval,
      permissionPolicy: { id: "test-write", description: "Test-only policy metadata." },
    };
  }
  if (classification.kind === "EXPORT_EXTERNAL") {
    return {
      ...common,
      classification,
      permissionPolicy: { id: "test-export", description: "Test-only policy metadata." },
      approval: { required: true, reason: "Test-only approval metadata." },
    };
  }
  if (classification.kind === "COMPUTE") {
    return { ...common, classification, approval };
  }
  return { ...common, classification, approval };
}

function createConnector(
  id: string,
  operations: readonly OperationDescriptor[],
  initialStatus: ConnectorStatus = { state: "ready" },
): TestConnectorHandle {
  let status = initialStatus;
  let disposals = 0;
  const identity: ConnectorIdentity = {
    id,
    name: `Connector ${id}`,
    description: "An execution test connector.",
    version: "0.3.0",
    applicationName: "Test application",
    implementationVersion: "0.3.0",
  };
  const definition: Connector = {
    identity,
    operations,
    getStatus() {
      return status;
    },
  };
  const connector = createManagedConnector(definition, {
    async initialize() {
      status = { state: "ready" };
      return connectorSuccess(undefined);
    },
    async dispose() {
      disposals += 1;
      status = { state: "disposed" };
    },
  });
  return {
    connector,
    setStatus(nextStatus) {
      status = nextStatus;
    },
    disposalCount: () => disposals,
  };
}

function createTestRuntime(
  connector: TestConnectorHandle,
  operationHandlers: ReadonlyMap<string, OperationHandler>,
) {
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  const handlers: OperationHandlerRegistry = new Map([[connector.connector, operationHandlers]]);
  return { registry, ...createInternalExecutionRuntime(registry, handlers) };
}

function context(
  requestId = "request-1",
  options: { readonly signal?: AbortSignal; readonly deadline?: number } = {},
): ExecutionRequestContext {
  return {
    requestId,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
  };
}

function getInputValue(input: JsonValue): string | undefined {
  if (!isJsonRecord(input)) return undefined;
  return typeof input.value === "string" ? input.value : undefined;
}

function isJsonRecord(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deferred<Value>(): {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
  readonly reject: (reason: unknown) => void;
} {
  let resolve!: (value: Value) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Value>((complete, fail) => {
    resolve = complete;
    reject = (reason) => fail(reason);
  });
  return { promise, resolve, reject };
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function assertNoUnhandledRejection(action: () => void): Promise<void> {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    action();
    await nextTurn();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
}

function assertErrorCode(result: ConnectorResult<JsonValue>, code: string): void {
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, code);
}

test("resolves connector and operation, validates values, and propagates context", async () => {
  const operation = createOperation();
  const connector = createConnector("test-connector", [operation]);
  let receivedContext: OperationExecutionContext | undefined;
  const handler: OperationHandler = async (input, executionContext) => {
    receivedContext = executionContext;
    return connectorSuccess(
      `${executionContext.connectorId}:${executionContext.operationId}:${getInputValue(input)}`,
    );
  };
  const { runner } = createTestRuntime(connector, new Map([[operation.id, handler]]));

  const result = await runner.execute(
    "test-connector",
    operation.id,
    { value: "payload" },
    context("request-42"),
  );

  assert.deepEqual(result, {
    ok: true,
    value: "test-connector:test.run:payload",
  });
  assert.ok(receivedContext);
  assert.equal(receivedContext.requestId, "request-42");
  assert.equal(receivedContext.connectorId, "test-connector");
  assert.equal(receivedContext.operationId, operation.id);
  assert.ok(receivedContext.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(receivedContext).sort(), [
    "connectorId",
    "operationId",
    "requestId",
    "signal",
  ]);
});

test("copies caller-owned handler maps and validates complete operation bindings", async () => {
  const operation = createOperation();
  const connector = createConnector("test-connector", [operation]);
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  let selectedHandlerCalls = 0;
  let replacementHandlerCalls = 0;
  const selectedHandler: OperationHandler = async () => {
    selectedHandlerCalls += 1;
    return connectorSuccess("selected");
  };
  const replacementHandler: OperationHandler = async () => {
    replacementHandlerCalls += 1;
    return connectorSuccess("replacement");
  };
  const inner = new Map([[operation.id, selectedHandler]]);
  const outer = new Map([[connector.connector, inner]]);
  const { runner } = createInternalExecutionRuntime(registry, outer);

  outer.clear();
  inner.set(operation.id, replacementHandler);

  assert.deepEqual(
    await runner.execute("test-connector", operation.id, { value: "x" }, context()),
    { ok: true, value: "selected" },
  );
  assert.equal(selectedHandlerCalls, 1);
  assert.equal(replacementHandlerCalls, 0);
});

test("rejects missing, extra, and duplicate handler bindings during setup", () => {
  const first = createOperation("first.run");
  const second = createOperation("second.run");
  const connector = createConnector("test-connector", [first, second]);
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  const handler: OperationHandler = async () => connectorSuccess("ok");

  assert.throws(
    () => createInternalExecutionRuntime(registry, new Map([[connector.connector, new Map()]])),
    (error: unknown) =>
      error instanceof ConnectorExecutionConfigurationError &&
      error.code === "MISSING_HANDLER_BINDING",
  );
  assert.throws(
    () =>
      createInternalExecutionRuntime(
        registry,
        new Map([
          [
            connector.connector,
            new Map([
              [first.id, handler],
              [second.id, handler],
              ["unknown.operation", handler],
            ]),
          ],
        ]),
      ),
    (error: unknown) =>
      error instanceof ConnectorExecutionConfigurationError &&
      error.code === "INVALID_HANDLER_BINDING",
  );

  const duplicateBindings: OperationHandlerBinding[] = [
    { connector: connector.connector, operationId: first.id, handler },
    { connector: connector.connector, operationId: first.id, handler },
  ];
  assert.throws(
    () => createInternalExecutionRuntime(registry, duplicateBindings),
    (error: unknown) =>
      error instanceof ConnectorExecutionConfigurationError &&
      error.code === "DUPLICATE_HANDLER_BINDING",
  );
});

test("allows explicit handler setup for connectors registered after runtime creation", async () => {
  const initialOperation = createOperation("initial.run");
  const initialConnector = createConnector("initial-connector", [initialOperation]);
  const { runner, registry, registerHandlers } = createTestRuntime(
    initialConnector,
    new Map([[initialOperation.id, async () => connectorSuccess("initial")]]),
  );
  const laterOperation = createOperation("later.run");
  const laterConnector = createConnector("later-connector", [laterOperation]);
  registry.registerConnector(laterConnector.connector);
  const laterHandlers = new Map([[laterOperation.id, async () => connectorSuccess("later")]]);
  assert.equal("registerHandlers" in runner, false);
  registerHandlers(laterConnector.connector, laterHandlers);
  laterHandlers.clear();
  assert.throws(
    () =>
      registerHandlers(
        laterConnector.connector,
        new Map([[laterOperation.id, async () => connectorSuccess("duplicate")]]),
      ),
    (error: unknown) =>
      error instanceof ConnectorExecutionConfigurationError &&
      error.code === "DUPLICATE_HANDLER_BINDING",
  );

  assert.deepEqual(
    await runner.execute("later-connector", laterOperation.id, { value: "x" }, context()),
    { ok: true, value: "later" },
  );
});

test("rejects unknown connectors, unknown operations, and connectors that are not ready", async () => {
  const operation = createOperation();
  const connector = createConnector("test-connector", [operation], { state: "uninitialized" });
  const { runner } = createTestRuntime(
    connector,
    new Map([[operation.id, async () => connectorSuccess("ok")]]),
  );

  assertErrorCode(
    await runner.execute("missing", operation.id, { value: "x" }, context()),
    "CONNECTOR_NOT_FOUND",
  );
  assertErrorCode(
    await runner.execute("test-connector", "missing.operation", { value: "x" }, context()),
    "CONNECTOR_UNAVAILABLE",
  );

  connector.setStatus({ state: "ready" });
  assertErrorCode(
    await runner.execute("test-connector", "missing.operation", { value: "x" }, context()),
    "OPERATION_NOT_FOUND",
  );
  connector.setStatus({ state: "unavailable" });
  assertErrorCode(
    await runner.execute("test-connector", operation.id, { value: "x" }, context()),
    "CONNECTOR_UNAVAILABLE",
  );
});

test("rechecks connector readiness after input validation", async () => {
  const operation = createOperation();
  const connector = createConnector("test-connector", [operation]);
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  let invocationCount = 0;
  const handlers: OperationHandlerRegistry = new Map([
    [
      connector.connector,
      new Map([
        [
          operation.id,
          async () => {
            invocationCount += 1;
            return connectorSuccess("should not run");
          },
        ],
      ]),
    ],
  ]);
  const validator = new (class extends JsonSchemaValidationAdapter {
    override validate(schema: unknown, input: unknown) {
      const result = super.validate(schema, input);
      connector.setStatus({ state: "unavailable" });
      return result;
    }
  })();
  const { runner } = createInternalExecutionRuntime(registry, handlers, validator);

  assertErrorCode(
    await runner.execute("test-connector", operation.id, { value: "x" }, context()),
    "CONNECTOR_UNAVAILABLE",
  );
  assert.equal(invocationCount, 0);
});

test("rejects invalid input before invocation and never includes rejected values", async () => {
  const operation = createOperation();
  const connector = createConnector("test-connector", [operation]);
  let invocationCount = 0;
  const { runner } = createTestRuntime(
    connector,
    new Map([
      [
        operation.id,
        async () => {
          invocationCount += 1;
          return connectorSuccess("unexpected");
        },
      ],
    ]),
  );

  const result = await runner.execute(
    "test-connector",
    operation.id,
    { value: "secret-input", extra: true },
    context(),
  );
  assertErrorCode(result, "INPUT_VALIDATION_FAILED");
  if (!result.ok) {
    assert.doesNotMatch(JSON.stringify(result.error), /secret-input/);
  }
  assert.equal(invocationCount, 0);
});

test("keeps the registered input schema after the source descriptor is changed", async () => {
  const operation = createOperation("snapshot.input");
  const connector = createConnector("test-connector", [operation]);
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  Object.assign(operation, {
    inputSchema: createPortableSchema({
      revision: "1.0.0",
      direction: "input",
      document: {
        $schema: JSON_SCHEMA_DIALECT,
        $id: "urn:open-engineering:test:snapshot-input:mutated",
        type: "object",
        properties: { value: { type: "integer" } },
        required: ["value"],
        additionalProperties: false,
      },
    }),
  });
  let invocationCount = 0;
  const { runner } = createInternalExecutionRuntime(
    registry,
    new Map([
      [
        connector.connector,
        new Map([
          [
            operation.id,
            async () => {
              invocationCount += 1;
              return connectorSuccess("unexpected");
            },
          ],
        ]),
      ],
    ]),
  );

  assertErrorCode(
    await runner.execute("test-connector", operation.id, { value: 42 }, context()),
    "INPUT_VALIDATION_FAILED",
  );
  assert.equal(invocationCount, 0);
});

test("keeps the registered output schema after the source descriptor is changed", async () => {
  const operation = createOperation("snapshot.output");
  const connector = createConnector("test-connector", [operation]);
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  Object.assign(operation, {
    outputSchema: createPortableSchema({
      revision: "1.0.0",
      direction: "output",
      document: {
        $schema: JSON_SCHEMA_DIALECT,
        $id: "urn:open-engineering:test:snapshot-output:mutated",
        type: "integer",
      },
    }),
  });
  const { runner } = createInternalExecutionRuntime(
    registry,
    new Map([
      [
        connector.connector,
        new Map([[operation.id, async () => connectorSuccess("original schema")]]),
      ],
    ]),
  );

  assert.deepEqual(
    await runner.execute("test-connector", operation.id, { value: "x" }, context()),
    { ok: true, value: "original schema" },
  );
});

test("does not return success when handler output fails schema validation", async () => {
  const operation = createOperation();
  const connector = createConnector("test-connector", [operation]);
  let invocationCount = 0;
  const { runner } = createTestRuntime(
    connector,
    new Map([
      [
        operation.id,
        async () => {
          invocationCount += 1;
          return connectorSuccess({ privateValue: "invalid-output" });
        },
      ],
    ]),
  );

  const result = await runner.execute(
    "test-connector",
    operation.id,
    { value: "valid" },
    context(),
  );
  assertErrorCode(result, "OUTPUT_VALIDATION_FAILED");
  assert.equal(invocationCount, 1);
});

test("reports input validator cache exhaustion as an execution failure", async () => {
  const operation = createOperation("input.cache.limit");
  const connector = createConnector("test-connector", [operation]);
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  const validator = new JsonSchemaValidationAdapter(undefined, { maxCompiledSchemas: 1 });
  assert.equal(
    validator.validate(createOperation("prime.cache").inputSchema, { value: "x" }).ok,
    true,
  );
  const { runner } = createInternalExecutionRuntime(
    registry,
    new Map([[connector.connector, new Map([[operation.id, async () => connectorSuccess("ok")]])]]),
    validator,
  );

  const result = await runner.execute(
    "test-connector",
    operation.id,
    { value: "valid input" },
    context(),
  );
  assertErrorCode(result, "EXECUTION_FAILED");
  if (!result.ok) {
    assert.doesNotMatch(JSON.stringify(result.error), /valid input/);
  }
});

test("reports output validator cache exhaustion as an execution failure", async () => {
  const operation = createOperation("output.cache.limit");
  const connector = createConnector("test-connector", [operation]);
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector.connector);
  const validator = new JsonSchemaValidationAdapter(undefined, { maxCompiledSchemas: 1 });
  const { runner } = createInternalExecutionRuntime(
    registry,
    new Map([[connector.connector, new Map([[operation.id, async () => connectorSuccess("ok")]])]]),
    validator,
  );

  const result = await runner.execute(
    "test-connector",
    operation.id,
    { value: "valid input" },
    context(),
  );
  assertErrorCode(result, "EXECUTION_FAILED");
  if (!result.ok) {
    assert.doesNotMatch(JSON.stringify(result.error), /valid input/);
  }
});

test("rejects malformed schemas during registration without exposing schema details", () => {
  const missingInputOperation = createOperation("missing.input");
  const firstConnector = createConnector("missing-input", [missingInputOperation]);
  Object.defineProperty(missingInputOperation, "inputSchema", { value: undefined });
  assert.throws(
    () => new ConnectorRegistry().registerConnector(firstConnector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError &&
      error.code === "INVALID_CONNECTOR_METADATA" &&
      !error.message.includes("missing.input"),
  );

  const missingOutputOperation = createOperation("missing.output");
  const secondConnector = createConnector("missing-output", [missingOutputOperation]);
  Object.defineProperty(missingOutputOperation, "outputSchema", { value: undefined });
  assert.throws(
    () => new ConnectorRegistry().registerConnector(secondConnector.connector),
    (error: unknown) =>
      error instanceof ConnectorRegistryError &&
      error.code === "INVALID_CONNECTOR_METADATA" &&
      !error.message.includes("missing.output"),
  );
});

test("sanitizes thrown, returned, and malformed handler failures", async () => {
  const operation = createOperation();
  let thrownCalls = 0;
  const handlers = new Map<string, OperationHandler>([
    [
      "throws",
      async () => {
        thrownCalls += 1;
        throw new Error("sensitive stack trace and credential");
      },
    ],
    [
      "returns-error",
      async () =>
        connectorFailure({
          kind: "application_unavailable",
          code: "APPLICATION_UNAVAILABLE",
          description: "Sensitive endpoint and credential details.",
        }),
    ],
    ["malformed", (async () => ({ ok: "yes", value: "bad" })) as unknown as OperationHandler],
  ]);
  const operations = ["throws", "returns-error", "malformed"].map((id) => createOperation(id));
  const testConnector = createConnector("test-connector", operations);
  const { runner } = createTestRuntime(testConnector, handlers);

  const thrown = await runner.execute("test-connector", "throws", { value: "x" }, context());
  assertErrorCode(thrown, "EXECUTION_FAILED");
  if (!thrown.ok) {
    assert.doesNotMatch(JSON.stringify(thrown.error), /sensitive stack trace|credential/);
  }

  const returned = await runner.execute(
    "test-connector",
    "returns-error",
    { value: "x" },
    context(),
  );
  assertErrorCode(returned, "APPLICATION_UNAVAILABLE");
  if (!returned.ok) {
    assert.doesNotMatch(JSON.stringify(returned.error), /Sensitive endpoint|credential/);
  }

  const malformed = await runner.execute("test-connector", "malformed", { value: "x" }, context());
  assertErrorCode(malformed, "EXECUTION_FAILED");
  assert.equal(thrownCalls, 1);
});

test("times out without claiming termination and keeps disposal behind active work", async () => {
  const operation = createOperation("slow.run", { timeoutMs: 20 });
  const connector = createConnector("test-connector", [operation]);
  const pending = deferred<ConnectorResult<unknown>>();
  let callCount = 0;
  let handlerSignal: AbortSignal | undefined;
  const handler: OperationHandler = async (_input, executionContext) => {
    callCount += 1;
    handlerSignal = executionContext.signal;
    return pending.promise;
  };
  const { runner, registry } = createTestRuntime(connector, new Map([[operation.id, handler]]));

  const result = await runner.execute("test-connector", operation.id, { value: "x" }, context());
  assertErrorCode(result, "EXECUTION_TIMEOUT");
  if (!result.ok && result.error.kind === "execution_timeout") {
    assert.equal(result.error.termination, "unconfirmed");
  }
  assert.equal(handlerSignal?.aborted, true);
  assert.equal(callCount, 1);

  const removal = registry.unregisterConnector("test-connector");
  await nextTurn();
  assert.equal(connector.disposalCount(), 0);
  assert.deepEqual(registry.getConnectorStatus("test-connector"), { state: "unavailable" });

  pending.resolve(connectorSuccess("late completion"));
  assert.equal(await removal, true);
  assert.equal(connector.disposalCount(), 1);
});

test("a never-settling handler keeps disposal pending until test cleanup", async () => {
  const operation = createOperation("never.settles", { timeoutMs: 15 });
  const connector = createConnector("test-connector", [operation]);
  const pending = deferred<ConnectorResult<unknown>>();
  const { runner, registry } = createTestRuntime(
    connector,
    new Map([[operation.id, async () => pending.promise]]),
  );

  assertErrorCode(
    await runner.execute("test-connector", operation.id, { value: "x" }, context()),
    "EXECUTION_TIMEOUT",
  );
  const removal = registry.unregisterConnector("test-connector");
  await nextTurn();
  assert.equal(connector.disposalCount(), 0);

  pending.resolve(connectorSuccess("test cleanup"));
  assert.equal(await removal, true);
  assert.equal(connector.disposalCount(), 1);
});

test("a handler rejection after timeout is handled without an unhandled rejection", async () => {
  const operation = createOperation("rejects.after.timeout", { timeoutMs: 15 });
  const connector = createConnector("test-connector", [operation]);
  const pending = deferred<ConnectorResult<unknown>>();
  const { runner } = createTestRuntime(
    connector,
    new Map([[operation.id, async () => pending.promise]]),
  );

  assertErrorCode(
    await runner.execute("test-connector", operation.id, { value: "x" }, context()),
    "EXECUTION_TIMEOUT",
  );
  await assertNoUnhandledRejection(() => pending.reject(new Error("late internal failure")));
});

test("a handler rejection after caller cancellation is handled without an unhandled rejection", async () => {
  const operation = createOperation("rejects.after.cancel");
  const connector = createConnector("test-connector", [operation]);
  const pending = deferred<ConnectorResult<unknown>>();
  const started = deferred<void>();
  const handler: OperationHandler = async () => {
    started.resolve();
    return pending.promise;
  };
  const { runner } = createTestRuntime(connector, new Map([[operation.id, handler]]));
  const controller = new AbortController();
  const execution = runner.execute(
    "test-connector",
    operation.id,
    { value: "x" },
    context("cancel-reject", { signal: controller.signal }),
  );
  await started.promise;
  controller.abort();
  assertErrorCode(await execution, "EXECUTION_CANCELLED");
  await assertNoUnhandledRejection(() => pending.reject(new Error("late internal failure")));
});

test("caller cancellation wins when its timer is observed before the timeout timer", async () => {
  const operation = createOperation("same.deadline", { timeoutMs: 20 });
  const connector = createConnector("test-connector", [operation]);
  const pending = deferred<ConnectorResult<unknown>>();
  const { runner } = createTestRuntime(
    connector,
    new Map([[operation.id, async () => pending.promise]]),
  );
  const controller = new AbortController();
  const callerTimer = setTimeout(() => controller.abort(), 20);
  const execution = runner.execute(
    "test-connector",
    operation.id,
    { value: "x" },
    context("same-deadline", { signal: controller.signal }),
  );

  const result = await execution;
  clearTimeout(callerTimer);
  assertErrorCode(result, "EXECUTION_CANCELLED");
  if (!result.ok && result.error.kind === "execution_cancelled") {
    assert.equal(result.error.termination, "unconfirmed");
  }
  pending.resolve(connectorSuccess("late completion"));
});

test("caller cancellation is best-effort and isolated between concurrent executions", async () => {
  const operation = createOperation("cancel.test");
  const connector = createConnector("test-connector", [operation]);
  const completions = new Map<string, (result: ConnectorResult<unknown>) => void>();
  const signals = new Map<string, AbortSignal>();
  const bothStarted = deferred<void>();
  let startedCount = 0;
  const handler: OperationHandler = async (_input, executionContext) => {
    signals.set(executionContext.requestId, executionContext.signal);
    startedCount += 1;
    if (startedCount === 2) bothStarted.resolve();
    return new Promise((resolve) => {
      completions.set(executionContext.requestId, resolve);
    });
  };
  const { runner } = createTestRuntime(connector, new Map([[operation.id, handler]]));
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = runner.execute(
    "test-connector",
    operation.id,
    { value: "first" },
    context("first-request", { signal: firstController.signal }),
  );
  const second = runner.execute(
    "test-connector",
    operation.id,
    { value: "second" },
    context("second-request", { signal: secondController.signal }),
  );
  await bothStarted.promise;

  firstController.abort();
  const cancelled = await first;
  assertErrorCode(cancelled, "EXECUTION_CANCELLED");
  if (!cancelled.ok && cancelled.error.kind === "execution_cancelled") {
    assert.equal(cancelled.error.termination, "unconfirmed");
  }
  assert.equal(signals.get("first-request")?.aborted, true);
  assert.equal(signals.get("second-request")?.aborted, false);

  completions.get("first-request")?.(connectorSuccess("late first result"));
  completions.get("second-request")?.(connectorSuccess("second result"));
  assert.deepEqual(await second, { ok: true, value: "second result" });
});

test("does not invoke handlers when cancellation or a deadline precedes execution", async () => {
  const operation = createOperation("preflight.operation");
  const connector = createConnector("test-connector", [operation]);
  let invocationCount = 0;
  const { runner } = createTestRuntime(
    connector,
    new Map([
      [
        operation.id,
        async () => {
          invocationCount += 1;
          return connectorSuccess("unexpected");
        },
      ],
    ]),
  );
  const controller = new AbortController();
  controller.abort();

  const cancelled = await runner.execute(
    "test-connector",
    operation.id,
    { value: "x" },
    context("cancelled-before-start", { signal: controller.signal }),
  );
  assertErrorCode(cancelled, "EXECUTION_CANCELLED");
  if (!cancelled.ok && cancelled.error.kind === "execution_cancelled") {
    assert.equal(cancelled.error.termination, "not_started");
  }

  const expired = await runner.execute(
    "test-connector",
    operation.id,
    { value: "x" },
    context("expired-before-start", { deadline: Date.now() - 1 }),
  );
  assertErrorCode(expired, "EXECUTION_TIMEOUT");
  if (!expired.ok && expired.error.kind === "execution_timeout") {
    assert.equal(expired.error.termination, "not_started");
  }
  assert.equal(invocationCount, 0);
});

test("honors the caller deadline independently of operation timeout metadata", async () => {
  const operation = createOperation("deadline.operation", { timeoutMs: 1_000 });
  const connector = createConnector("test-connector", [operation]);
  const pending = deferred<ConnectorResult<unknown>>();
  const started = deferred<void>();
  const deadline = Date.now() + 30;
  let handlerDeadline: number | undefined;
  const deadlineHandler: OperationHandler = async (_input, executionContext) => {
    handlerDeadline = executionContext.deadline;
    started.resolve();
    return pending.promise;
  };
  const { runner } = createTestRuntime(connector, new Map([[operation.id, deadlineHandler]]));
  const execution = runner.execute(
    "test-connector",
    operation.id,
    { value: "x" },
    context("deadline-request", { deadline }),
  );
  await started.promise;
  assert.equal(handlerDeadline, deadline);
  const result = await execution;
  assertErrorCode(result, "EXECUTION_TIMEOUT");
  if (!result.ok && result.error.kind === "execution_timeout") {
    assert.equal(result.error.termination, "unconfirmed");
  }
  pending.resolve(connectorSuccess("late"));
});

test("allows independent work to overlap and isolates one handler failure", async () => {
  const slowOperation = createOperation("slow.operation");
  const failingOperation = createOperation("failing.operation");
  const connector = createConnector("test-connector", [slowOperation, failingOperation]);
  const slowCompletion = deferred<ConnectorResult<unknown>>();
  const slowStarted = deferred<void>();
  let activeHandlers = 0;
  let maximumActiveHandlers = 0;
  const handlers = new Map<string, OperationHandler>([
    [
      slowOperation.id,
      async () => {
        activeHandlers += 1;
        maximumActiveHandlers = Math.max(maximumActiveHandlers, activeHandlers);
        slowStarted.resolve();
        try {
          return await slowCompletion.promise;
        } finally {
          activeHandlers -= 1;
        }
      },
    ],
    [
      failingOperation.id,
      async () => {
        activeHandlers += 1;
        maximumActiveHandlers = Math.max(maximumActiveHandlers, activeHandlers);
        try {
          throw new Error("isolated failure");
        } finally {
          activeHandlers -= 1;
        }
      },
    ],
  ]);
  const { runner } = createTestRuntime(connector, handlers);

  const slowResult = runner.execute(
    "test-connector",
    slowOperation.id,
    { value: "slow" },
    context("slow-request"),
  );
  await slowStarted.promise;
  const failedResult = await runner.execute(
    "test-connector",
    failingOperation.id,
    { value: "fail" },
    context("failing-request"),
  );

  assertErrorCode(failedResult, "EXECUTION_FAILED");
  assert.equal(maximumActiveHandlers, 2);
  slowCompletion.resolve(connectorSuccess("independent success"));
  assert.deepEqual(await slowResult, { ok: true, value: "independent success" });
});

test("unregistration prevents new work and waits for in-flight execution before disposal", async () => {
  const operation = createOperation("lifecycle.operation");
  const connector = createConnector("test-connector", [operation]);
  const completion = deferred<ConnectorResult<unknown>>();
  const started = deferred<void>();
  let calls = 0;
  const handler: OperationHandler = async () => {
    calls += 1;
    started.resolve();
    return completion.promise;
  };
  const { runner, registry } = createTestRuntime(connector, new Map([[operation.id, handler]]));
  const activeExecution = runner.execute(
    "test-connector",
    operation.id,
    { value: "running" },
    context(),
  );
  await started.promise;

  const removal = registry.unregisterConnector("test-connector");
  await nextTurn();
  assert.equal(connector.disposalCount(), 0);
  assertErrorCode(
    await runner.execute("test-connector", operation.id, { value: "new" }, context()),
    "CONNECTOR_UNAVAILABLE",
  );
  assert.equal(calls, 1);

  completion.resolve(connectorSuccess("finished"));
  assert.deepEqual(await activeExecution, { ok: true, value: "finished" });
  assert.equal(await removal, true);
  assert.equal(connector.disposalCount(), 1);
});

test("unregistration racing with queued invocation prevents handler start", async () => {
  const operation = createOperation("race.operation");
  const connector = createConnector("test-connector", [operation]);
  let invocationCount = 0;
  const handler: OperationHandler = async () => {
    invocationCount += 1;
    return connectorSuccess("must not run");
  };
  const { runner, registry } = createTestRuntime(connector, new Map([[operation.id, handler]]));

  const execution = runner.execute("test-connector", operation.id, { value: "x" }, context());
  const removal = registry.unregisterConnector("test-connector");
  assertErrorCode(await execution, "CONNECTOR_UNAVAILABLE");
  assert.equal(await removal, true);
  assert.equal(invocationCount, 0);
});

test("does not reuse handlers bound to a previous connector instance with the same ID", async () => {
  const operation = createOperation("reused.operation");
  const original = createConnector("test-connector", [operation]);
  let invocationCount = 0;
  const handler: OperationHandler = async () => {
    invocationCount += 1;
    return connectorSuccess("stale handler");
  };
  const { runner, registry } = createTestRuntime(original, new Map([[operation.id, handler]]));
  assert.equal(await registry.unregisterConnector("test-connector"), true);

  const replacement = createConnector("test-connector", [createOperation("reused.operation")]);
  registry.registerConnector(replacement.connector);
  const result = await runner.execute("test-connector", operation.id, { value: "x" }, context());
  assertErrorCode(result, "EXECUTION_FAILED");
  assert.equal(invocationCount, 0);
});

test("does not accept client-supplied approval flags as execution context", async () => {
  const operation = createOperation("modify.operation", {
    classification: {
      kind: "MODIFY",
      stateMutation: "may_change",
      permissionPolicyRequired: true,
    },
    approvalRequired: true,
  });
  const connector = createConnector("test-connector", [operation]);
  let invocationCount = 0;
  const handler: OperationHandler = async () => {
    invocationCount += 1;
    return connectorSuccess("modified");
  };
  const { runner } = createTestRuntime(connector, new Map([[operation.id, handler]]));
  const claimedApproval = Object.assign(context(), { approved: true });

  const result = await runner.execute(
    "test-connector",
    operation.id,
    { value: "change" },
    claimedApproval,
  );
  assertErrorCode(result, "EXECUTION_FAILED");
  assert.equal(invocationCount, 0);
});

test("gates execution on exact single-use approval and durable audit start", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const database = new sqlite.DatabaseSync(":memory:");
  t.after(() => database.close());

  let now = 1_000;
  const store = new SqliteSecurityStore(database, () => now);
  const approvals = new ApprovalService(store, 1_000);
  const operation = createOperation("approved.run");
  const connector = createConnector("approved-connector", [operation]);
  let calls = 0;
  const { registry, executeGoverned, registerHandlers } = createTestRuntime(
    connector,
    new Map([
      [
        operation.id,
        async (input) => {
          calls++;
          assert.ok(Object.isFrozen(input));
          return connectorSuccess("done");
        },
      ],
    ]),
  );
  let allowed = false;
  let principalId = "local-process";
  let version = "1";
  let target: string | undefined = "project-1";
  let changeTargetBeforeDispatch = false;
  let cancelDuringPolicy: AbortController | undefined;
  const gateway = new ExecutionGateway({
    registry,
    executeGoverned,
    principal: () => principalId,
    resolveResources: () => {
      const resolved = target;
      if (changeTargetBeforeDispatch) {
        changeTargetBeforeDispatch = false;
        queueMicrotask(() => {
          target = "project-2";
        });
      }
      return resolved ? [resolved] : undefined;
    },
    authorize: ({ resourceIds }) =>
      allowed && resourceIds.every((id) => id === "project-1" || id === "project-2"),
    policy: () => {
      cancelDuringPolicy?.abort();
      return { version, approvalRequired: true };
    },
    store,
    approvalTtlMs: 1_000,
    key: createSecretKey(Buffer.alloc(32, 1)),
    keyId: "test",
    limits: { global: 1, principal: 1, connector: 1, operation: 1 },
  });

  const request = {
    requestId: "request",
    connectorId: connector.connector.identity.id,
    operationId: operation.id,
    input: { value: "approved input" },
  };
  const requestApproval = async () => {
    const outcome = await gateway.execute(request);
    assert.equal(outcome.kind, "not_executed");
    if (outcome.kind !== "not_executed" || outcome.reason !== "approval_required") {
      assert.fail("Expected an approval request.");
    }
    return outcome.approvalId;
  };

  assert.deepEqual(await gateway.execute(request), { kind: "not_executed", reason: "denied" });
  allowed = true;
  const preCancelled = new AbortController();
  preCancelled.abort();
  assert.deepEqual(await gateway.execute({ ...request, signal: preCancelled.signal }), {
    kind: "not_executed",
    reason: "cancelled",
  });
  assert.deepEqual(await gateway.execute({ ...request, deadline: Date.now() - 1 }), {
    kind: "not_executed",
    reason: "deadline_elapsed",
  });
  assert.deepEqual(await gateway.execute({ ...request, requestId: " " }), {
    kind: "not_executed",
    reason: "invalid_request",
  });
  cancelDuringPolicy = new AbortController();
  assert.deepEqual(await gateway.execute({ ...request, signal: cancelDuringPolicy.signal }), {
    kind: "not_executed",
    reason: "cancelled",
  });
  cancelDuringPolicy = undefined;
  assert.equal(database.prepare("SELECT count(*) AS count FROM approvals").get()?.count, 0);
  assert.equal(database.prepare("SELECT count(*) AS count FROM audit_outbox").get()?.count, 0);
  const rejectedId = await requestApproval();
  assert.equal(approvals.decide(rejectedId, 0, "rejected"), true);
  assert.equal(approvals.decide(rejectedId, 1, "approved"), false);
  assert.equal(
    (await gateway.execute({ ...request, approvalId: rejectedId })).kind,
    "not_executed",
  );
  assert.equal(calls, 0);

  const approvalId = await requestApproval();
  const approvedRequest = { ...request, approvalId };
  assert.equal((await gateway.execute(approvedRequest)).kind, "not_executed");
  assert.equal(approvals.decide(approvalId, 1, "approved"), false);
  assert.equal(approvals.decide(approvalId, 0, "approved"), true);
  assert.equal(approvals.decide(approvalId, 1, "rejected"), false);
  assert.equal(
    (await gateway.execute({ ...approvedRequest, input: { value: "changed" } })).kind,
    "not_executed",
  );
  principalId = "different-process";
  assert.equal((await gateway.execute(approvedRequest)).kind, "not_executed");
  principalId = "local-process";
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(
    (await gateway.execute({ ...approvedRequest, signal: cancelled.signal })).kind,
    "not_executed",
  );
  assert.equal(approvals.inspect(approvalId)?.state, "approved");
  version = "2";
  assert.equal((await gateway.execute(approvedRequest)).kind, "not_executed");
  version = "1";

  target = undefined;
  assert.deepEqual(await gateway.execute(approvedRequest), {
    kind: "not_executed",
    reason: "denied",
  });
  target = "restricted-project";
  assert.deepEqual(await gateway.execute(approvedRequest), {
    kind: "not_executed",
    reason: "denied",
  });
  target = "project-2";
  assert.deepEqual(await gateway.execute(approvedRequest), {
    kind: "not_executed",
    reason: "denied",
  });
  target = "project-1";
  changeTargetBeforeDispatch = true;
  assert.deepEqual(await gateway.execute(approvedRequest), {
    kind: "not_executed",
    reason: "denied",
  });
  target = "project-1";
  assert.equal(calls, 0);

  database.exec(
    "CREATE TRIGGER fail_start BEFORE INSERT ON audit_outbox WHEN NEW.event = 'execution_started' BEGIN SELECT RAISE(ABORT, 'test fault'); END;",
  );
  assert.equal((await gateway.execute(approvedRequest)).kind, "not_executed");
  assert.equal(calls, 0);
  database.exec("DROP TRIGGER fail_start");

  const simultaneous = await Promise.all([
    gateway.execute(approvedRequest),
    gateway.execute(approvedRequest),
  ]);
  assert.deepEqual(simultaneous.map(({ kind }) => kind).sort(), ["completed", "not_executed"]);
  assert.equal((await gateway.execute(approvedRequest)).kind, "not_executed");
  assert.equal(calls, 1);

  const expiredId = await requestApproval();
  now += 1_000;
  assert.equal(approvals.decide(expiredId, 0, "approved"), false);

  const staleId = await requestApproval();
  assert.equal(approvals.decide(staleId, 0, "approved"), true);
  assert.equal(await registry.unregisterConnector(request.connectorId), true);
  const replacement = createConnector(request.connectorId, [operation]);
  registry.registerConnector(replacement.connector);
  registerHandlers(
    replacement.connector,
    new Map([
      [
        operation.id,
        async () => {
          calls++;
          return connectorSuccess("done");
        },
      ],
    ]),
  );
  assert.equal((await gateway.execute({ ...request, approvalId: staleId })).kind, "not_executed");
  assert.equal(approvals.inspect(staleId)?.state, "approved");
  assert.equal(calls, 1);

  const uncertainId = await requestApproval();
  assert.equal(approvals.decide(uncertainId, 0, "approved"), true);
  database.exec(
    "CREATE TRIGGER fail_finish BEFORE INSERT ON audit_outbox WHEN NEW.event = 'execution_completed' BEGIN SELECT RAISE(ABORT, 'test fault'); END;",
  );
  const uncertain = await gateway.execute({ ...request, approvalId: uncertainId });
  assert.equal(uncertain.kind, "unknown");
  if (uncertain.kind !== "unknown") assert.fail("Expected an unknown execution outcome.");
  assert.equal(calls, 2);

  const pendingId = await requestApproval();
  new SqliteSecurityStore(database, () => now);
  assert.equal(
    database.prepare("SELECT outcome FROM executions WHERE id = ?").get(uncertain.executionId)
      ?.outcome,
    "unknown",
  );
  assert.equal(
    database.prepare("SELECT state FROM approvals WHERE id = ?").get(pendingId)?.state,
    "cancelled",
  );
  assert.equal(
    database.prepare("SELECT state FROM approvals WHERE id = ?").get(uncertainId)?.state,
    "consumed",
  );
  assert.equal(calls, 2);
});

test("governed timeout holds quota until the connector settles", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const database = new sqlite.DatabaseSync(":memory:");
  t.after(() => database.close());
  const store = new SqliteSecurityStore(database, () => 1_000);
  const operation = createOperation("quota.run", { timeoutMs: 100 });
  const connector = createConnector("quota-connector", [operation]);
  const work = deferred<void>();
  let calls = 0;
  const { registry, executeGoverned } = createTestRuntime(
    connector,
    new Map([
      [
        operation.id,
        async () => {
          if (++calls === 1) await work.promise;
          return connectorSuccess("done");
        },
      ],
    ]),
  );
  const gateway = new ExecutionGateway({
    registry,
    executeGoverned,
    principal: () => "local-process",
    resolveResources: () => [],
    authorize: () => true,
    policy: () => ({ version: "1", approvalRequired: false }),
    store,
    approvalTtlMs: 1_000,
    key: createSecretKey(Buffer.alloc(32, 1)),
    keyId: "test",
    limits: { global: 1, principal: 1, connector: 1, operation: 1 },
  });
  const request = {
    requestId: "quota",
    connectorId: connector.connector.identity.id,
    operationId: operation.id,
    input: { value: "work" },
  };
  try {
    const timedOut = await gateway.execute(request);
    assert.equal(timedOut.kind, "unknown");
    assert.equal(calls, 1);
    assert.equal((await gateway.execute(request)).kind, "not_executed");
    assert.equal(calls, 1);
    assert.equal(database.prepare("SELECT outcome FROM executions").get()?.outcome, "started");

    let drained = false;
    const closing = gateway.close().then(() => {
      drained = true;
    });
    await Promise.resolve();
    assert.equal(drained, false);
    work.resolve(undefined);
    await closing;
    assert.equal(drained, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(database.prepare("SELECT outcome FROM executions").get()?.outcome, "unknown");
    assert.equal((await gateway.execute(request)).kind, "not_executed");
    assert.equal(calls, 1);
  } finally {
    work.resolve(undefined);
  }
});
