import type { OperationDescriptor } from "../contracts/capability.js";
import type { Connector, ConnectorStatus, ConnectorView } from "../contracts/connector.js";
import {
  connectorFailure,
  connectorSuccess,
  type ConnectorError,
  type ConnectorResult,
} from "../contracts/result.js";
import { parsePortableSchema, type JsonValue, type PortableSchema } from "../contracts/schema.js";
import {
  JsonSchemaValidationAdapter,
  type SchemaValidationResult,
} from "../adapters/json-schema-validation.js";
import {
  ConnectorRegistry,
  ConnectorRegistryError,
  type ConnectorExecutionLease,
} from "../registry/connector-registry.js";

export interface ExecutionRequestContext {
  readonly requestId: string;
  readonly signal?: AbortSignal;
  /** Absolute Unix timestamp in milliseconds. */
  readonly deadline?: number;
}

export interface OperationExecutionContext {
  readonly requestId: string;
  readonly connectorId: string;
  readonly operationId: string;
  readonly signal: AbortSignal;
  /** Effective absolute Unix timestamp in milliseconds, if bounded. */
  readonly deadline?: number;
}

export type OperationHandler = (
  input: JsonValue,
  context: OperationExecutionContext,
) => Promise<ConnectorResult<unknown>>;

export interface OperationHandlerBinding {
  readonly connector: Connector;
  readonly operationId: string;
  readonly handler: OperationHandler;
}

export type OperationHandlerRegistry =
  | ReadonlyMap<Connector, ReadonlyMap<string, OperationHandler>>
  | readonly OperationHandlerBinding[];

export type ConnectorExecutionConfigurationErrorCode =
  "INVALID_HANDLER_BINDING" | "MISSING_HANDLER_BINDING" | "DUPLICATE_HANDLER_BINDING";

export class ConnectorExecutionConfigurationError extends Error {
  constructor(readonly code: ConnectorExecutionConfigurationErrorCode) {
    super("Connector execution handler configuration is invalid.");
    this.name = "ConnectorExecutionConfigurationError";
  }
}

type ExecutionResult = ConnectorResult<JsonValue>;
type InterruptionKind = "cancelled" | "timeout";
type TerminationState = "not_started" | "unconfirmed";

type HandlerCompletion =
  | { readonly kind: "executor_result"; readonly result: ExecutionResult }
  | { readonly kind: "handler_result"; readonly result: unknown };

interface ExecutableOperation {
  readonly id: string;
  readonly inputSchema: PortableSchema;
  readonly outputSchema: PortableSchema;
  readonly timeoutMs?: number;
}

interface ExecutionControl {
  readonly signal: AbortSignal;
  readonly deadline?: number;
  readonly interruptPromise: Promise<ExecutionResult>;
  getInterruption(): ExecutionResult | undefined;
  cleanup(): void;
}

function failed(
  kind: ConnectorError["kind"],
  code: string,
  description: string,
  termination?: TerminationState,
): ExecutionResult {
  if (kind === "execution_timeout") {
    return connectorFailure({
      kind,
      code: "EXECUTION_TIMEOUT",
      description,
      ...(termination ? { termination } : {}),
    });
  }
  if (kind === "execution_cancelled") {
    return connectorFailure({
      kind,
      code: "EXECUTION_CANCELLED",
      description,
      termination: termination ?? "unconfirmed",
    });
  }
  if (kind === "connector_not_found") {
    return connectorFailure({ kind, code: "CONNECTOR_NOT_FOUND", description });
  }
  if (kind === "connector_unavailable") {
    return connectorFailure({ kind, code: "CONNECTOR_UNAVAILABLE", description });
  }
  if (kind === "operation_not_found") {
    return connectorFailure({ kind, code: "OPERATION_NOT_FOUND", description });
  }
  if (kind === "validation_failure") {
    const validationCode =
      code === "OUTPUT_VALIDATION_FAILED"
        ? "OUTPUT_VALIDATION_FAILED"
        : code === "INPUT_VALIDATION_FAILED"
          ? "INPUT_VALIDATION_FAILED"
          : "VALIDATION_FAILED";
    return connectorFailure({ kind, code: validationCode, description });
  }
  if (kind === "internal_connector_failure") {
    return connectorFailure({
      kind,
      code: code === "INTERNAL_CONNECTOR_FAILURE" ? code : "EXECUTION_FAILED",
      description,
    });
  }
  if (kind === "permission_denied") {
    return connectorFailure({ kind, code: "PERMISSION_DENIED", description });
  }
  if (kind === "approval_required") {
    return connectorFailure({ kind, code: "APPROVAL_REQUIRED", description });
  }
  if (kind === "application_unavailable") {
    return connectorFailure({ kind, code: "APPLICATION_UNAVAILABLE", description });
  }
  return connectorFailure({
    kind: "internal_connector_failure",
    code: "EXECUTION_FAILED",
    description: "The connector operation could not be completed.",
  });
}

function unavailable(): ExecutionResult {
  return failed(
    "connector_unavailable",
    "CONNECTOR_UNAVAILABLE",
    "The connector is not ready to execute operations.",
  );
}

function executionFailed(): ExecutionResult {
  return failed(
    "internal_connector_failure",
    "EXECUTION_FAILED",
    "The connector operation could not be completed.",
  );
}

function withTermination(result: ExecutionResult, termination: TerminationState): ExecutionResult {
  if (!result.ok && result.error.kind === "execution_timeout") {
    return connectorFailure({ ...result.error, termination });
  }
  if (!result.ok && result.error.kind === "execution_cancelled") {
    return connectorFailure({ ...result.error, termination });
  }
  return result;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownDataValue(
  value: Record<string, unknown>,
  key: string,
): { readonly present: false } | { readonly present: true; readonly value: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) return { present: false };
  return { present: true, value: descriptor.value };
}

function sanitizeHandlerError(value: unknown): ExecutionResult {
  try {
    if (!isPlainRecord(value)) return executionFailed();
    const kind = ownDataValue(value, "kind");
    const code = ownDataValue(value, "code");
    const description = ownDataValue(value, "description");
    if (
      !kind.present ||
      typeof kind.value !== "string" ||
      !code.present ||
      typeof code.value !== "string" ||
      !description.present ||
      typeof description.value !== "string"
    ) {
      return executionFailed();
    }

    switch (`${kind.value}:${code.value}`) {
      case "validation_failure:VALIDATION_FAILED":
        return failed(
          "validation_failure",
          "VALIDATION_FAILED",
          "The connector operation rejected its input.",
        );
      case "validation_failure:INPUT_VALIDATION_FAILED":
        return failed(
          "validation_failure",
          "INPUT_VALIDATION_FAILED",
          "The connector operation rejected its input.",
        );
      case "validation_failure:OUTPUT_VALIDATION_FAILED":
        return failed(
          "validation_failure",
          "OUTPUT_VALIDATION_FAILED",
          "The connector operation returned an invalid result.",
        );
      case "permission_denied:PERMISSION_DENIED":
        return failed(
          "permission_denied",
          "PERMISSION_DENIED",
          "The connector did not permit this operation.",
        );
      case "approval_required:APPROVAL_REQUIRED":
        return failed(
          "approval_required",
          "APPROVAL_REQUIRED",
          "The connector requires approval before continuing.",
        );
      case "application_unavailable:APPLICATION_UNAVAILABLE":
        return failed(
          "application_unavailable",
          "APPLICATION_UNAVAILABLE",
          "The connected application is unavailable.",
        );
      case "execution_timeout:EXECUTION_TIMEOUT":
        return failed(
          "execution_timeout",
          "EXECUTION_TIMEOUT",
          "The connector operation reported a timeout; termination was not confirmed.",
          "unconfirmed",
        );
      case "execution_cancelled:EXECUTION_CANCELLED":
        return failed(
          "execution_cancelled",
          "EXECUTION_CANCELLED",
          "The connector operation reported cancellation; termination was not confirmed.",
          "unconfirmed",
        );
      case "internal_connector_failure:INTERNAL_CONNECTOR_FAILURE":
      case "internal_connector_failure:EXECUTION_FAILED":
        return executionFailed();
      default:
        return executionFailed();
    }
  } catch {
    return executionFailed();
  }
}

export function normalizeExecutionRequestContext(
  value: unknown,
): ExecutionRequestContext | undefined {
  try {
    if (!isPlainRecord(value)) return undefined;
    if (
      Object.prototype.hasOwnProperty.call(value, "approval") ||
      Object.prototype.hasOwnProperty.call(value, "approved")
    ) {
      return undefined;
    }
    for (const key of ["requestId", "signal", "deadline"]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && !("value" in descriptor)) return undefined;
    }
    const requestId = ownDataValue(value, "requestId");
    const signal = ownDataValue(value, "signal");
    const deadline = ownDataValue(value, "deadline");
    const requestIdValue = requestId.present ? requestId.value : undefined;
    const signalValue = signal.present ? signal.value : undefined;
    const deadlineValue = deadline.present ? deadline.value : undefined;
    if (
      typeof requestIdValue !== "string" ||
      requestIdValue.trim().length === 0 ||
      requestIdValue.length > 256
    ) {
      return undefined;
    }
    if (signalValue !== undefined && !(signalValue instanceof AbortSignal)) {
      return undefined;
    }
    if (
      deadlineValue !== undefined &&
      (typeof deadlineValue !== "number" || !Number.isFinite(deadlineValue))
    ) {
      return undefined;
    }

    const normalized = Object.create(null) as {
      requestId: string;
      signal?: AbortSignal;
      deadline?: number;
    };
    normalized.requestId = requestIdValue;
    if (signalValue !== undefined) {
      normalized.signal = signalValue;
    }
    if (typeof deadlineValue === "number") {
      normalized.deadline = deadlineValue;
    }
    return Object.freeze(normalized);
  } catch {
    return undefined;
  }
}

function makeExecutionControl(
  context: ExecutionRequestContext,
  timeoutMs: number | undefined,
): ExecutionControl {
  const controller = new AbortController();
  const operationDeadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  const deadlines = [context.deadline, operationDeadline].filter(
    (deadline): deadline is number => deadline !== undefined,
  );
  const deadline = deadlines.length === 0 ? undefined : Math.min(...deadlines);
  let interruption:
    { readonly kind: InterruptionKind; readonly result: ExecutionResult } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveInterrupt!: (result: ExecutionResult) => void;
  const interruptPromise = new Promise<ExecutionResult>((resolve) => {
    resolveInterrupt = resolve;
  });

  const interrupt = (kind: InterruptionKind): void => {
    if (interruption) return;
    interruption = {
      kind,
      result:
        kind === "timeout"
          ? failed(
              "execution_timeout",
              "EXECUTION_TIMEOUT",
              "The execution deadline elapsed; termination was not confirmed.",
              "unconfirmed",
            )
          : failed(
              "execution_cancelled",
              "EXECUTION_CANCELLED",
              "Cancellation was requested; termination was not confirmed.",
              "unconfirmed",
            ),
    };
    controller.abort();
    resolveInterrupt(interruption.result);
  };

  const parentSignal = context.signal;
  const onParentAbort = (): void => interrupt("cancelled");
  if (parentSignal) {
    if (parentSignal.aborted) {
      interrupt("cancelled");
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
      if (parentSignal.aborted) interrupt("cancelled");
    }
  }

  const scheduleDeadline = (): void => {
    if (interruption || deadline === undefined) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      interrupt("timeout");
      return;
    }
    timer = setTimeout(scheduleDeadline, Math.min(remaining, 2_147_483_647));
  };
  scheduleDeadline();

  return {
    signal: controller.signal,
    ...(deadline === undefined ? {} : { deadline }),
    interruptPromise,
    getInterruption: () => interruption?.result,
    cleanup() {
      if (timer !== undefined) clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function validateOutput(
  validator: JsonSchemaValidationAdapter,
  schema: unknown,
  value: unknown,
): ExecutionResult {
  let result: SchemaValidationResult;
  try {
    result = validator.validate(schema, value);
  } catch {
    return executionFailed();
  }
  try {
    return result.ok ? connectorSuccess(result.value) : validationFailure(result, "output");
  } catch {
    return executionFailed();
  }
}

function validationFailure(
  result: SchemaValidationResult,
  direction: "input" | "output",
): ExecutionResult {
  try {
    if (result.ok) return executionFailed();
    switch (result.error.code) {
      case "VALIDATION_FAILED":
      case "INVALID_JSON_VALUE":
      case "VALIDATION_LIMIT_EXCEEDED":
        return direction === "input"
          ? failed(
              "validation_failure",
              "INPUT_VALIDATION_FAILED",
              "The input did not satisfy the operation schema.",
            )
          : failed(
              "validation_failure",
              "OUTPUT_VALIDATION_FAILED",
              "The connector operation returned an invalid result.",
            );
      case "INVALID_SCHEMA":
      case "UNSUPPORTED_SCHEMA":
      case "SCHEMA_LIMIT_EXCEEDED":
      case "VALIDATOR_FAILURE":
        return executionFailed();
      default:
        return executionFailed();
    }
  } catch {
    return executionFailed();
  }
}

function normalizeHandlerResult(
  validator: JsonSchemaValidationAdapter,
  outputSchema: unknown,
  result: unknown,
): ExecutionResult {
  try {
    if (!isPlainRecord(result)) return executionFailed();
    const ok = ownDataValue(result, "ok");
    if (!ok.present || typeof ok.value !== "boolean") return executionFailed();
    if (ok.value) {
      const value = ownDataValue(result, "value");
      if (!value.present) return executionFailed();
      return validateOutput(validator, outputSchema, value.value);
    }

    const error = ownDataValue(result, "error");
    return error.present ? sanitizeHandlerError(error.value) : executionFailed();
  } catch {
    return executionFailed();
  }
}

function resolveOperation(
  connector: ConnectorExecutionLease["connector"],
  operationId: string,
): OperationDescriptor | undefined {
  try {
    if (!Array.isArray(connector.operations)) return undefined;
    return connector.operations.find((operation) => operation?.id === operationId);
  } catch {
    return undefined;
  }
}

function snapshotOperation(
  operation: OperationDescriptor,
  operationId: string,
):
  | { readonly ok: true; readonly operation: ExecutableOperation }
  | {
      readonly ok: false;
      readonly code: "INPUT_VALIDATION_FAILED" | "OUTPUT_VALIDATION_FAILED" | "EXECUTION_FAILED";
    } {
  try {
    if (operation.id !== operationId) return { ok: false, code: "EXECUTION_FAILED" };
    if (
      operation.timeoutMs !== undefined &&
      (!Number.isFinite(operation.timeoutMs) || operation.timeoutMs <= 0)
    ) {
      return { ok: false, code: "EXECUTION_FAILED" };
    }

    let inputSchema: PortableSchema;
    try {
      inputSchema = parsePortableSchema(operation.inputSchema);
    } catch {
      return { ok: false, code: "INPUT_VALIDATION_FAILED" };
    }
    if (inputSchema.direction !== "input") {
      return { ok: false, code: "INPUT_VALIDATION_FAILED" };
    }

    let outputSchema: PortableSchema;
    try {
      outputSchema = parsePortableSchema(operation.outputSchema);
    } catch {
      return { ok: false, code: "OUTPUT_VALIDATION_FAILED" };
    }
    if (outputSchema.direction !== "output") {
      return { ok: false, code: "OUTPUT_VALIDATION_FAILED" };
    }

    return {
      ok: true,
      operation: {
        id: operation.id,
        inputSchema,
        outputSchema,
        ...(operation.timeoutMs === undefined ? {} : { timeoutMs: operation.timeoutMs }),
      },
    };
  } catch {
    return { ok: false, code: "EXECUTION_FAILED" };
  }
}

function collectHandlerSets(
  registrations: OperationHandlerRegistry,
): Array<readonly [Connector, ReadonlyMap<string, OperationHandler>]> {
  if (isOperationHandlerBindingList(registrations)) {
    const groups = new Map<Connector, Map<string, OperationHandler>>();
    for (const binding of registrations) {
      if (
        typeof binding !== "object" ||
        binding === null ||
        typeof binding.operationId !== "string" ||
        typeof binding.handler !== "function"
      ) {
        throw new ConnectorExecutionConfigurationError("INVALID_HANDLER_BINDING");
      }
      let operations = groups.get(binding.connector);
      if (!operations) {
        operations = new Map();
        groups.set(binding.connector, operations);
      }
      if (operations.has(binding.operationId)) {
        throw new ConnectorExecutionConfigurationError("DUPLICATE_HANDLER_BINDING");
      }
      operations.set(binding.operationId, binding.handler);
    }
    return Array.from(groups.entries());
  }

  try {
    return Array.from(registrations.entries());
  } catch {
    throw new ConnectorExecutionConfigurationError("INVALID_HANDLER_BINDING");
  }
}

function isOperationHandlerBindingList(
  value: OperationHandlerRegistry,
): value is readonly OperationHandlerBinding[] {
  return Array.isArray(value);
}

export interface GovernedInvocation {
  readonly registrationId: string;
  readonly input: JsonValue;
  /** Called synchronously after the final readiness check, immediately before dispatch. */
  start(): boolean;
  settle(result: ExecutionResult): ExecutionResult;
}

class InternalExecutionRunner {
  private readonly handlers = new Map<ConnectorView, ReadonlyMap<string, OperationHandler>>();

  constructor(
    private readonly registry: ConnectorRegistry,
    registrations: OperationHandlerRegistry,
    private readonly validator: JsonSchemaValidationAdapter = new JsonSchemaValidationAdapter(),
  ) {
    let handlerSets: Array<readonly [Connector, ReadonlyMap<string, OperationHandler>]>;
    try {
      handlerSets = collectHandlerSets(registrations);
    } catch (error) {
      if (error instanceof ConnectorExecutionConfigurationError) throw error;
      throw new ConnectorExecutionConfigurationError("INVALID_HANDLER_BINDING");
    }

    for (const [connector, handlers] of handlerSets) {
      this.registerHandlers(connector, handlers);
    }

    for (const { identity } of registry.discoverConnectors()) {
      const view = registry.getConnector(identity.id);
      if (!this.handlers.has(view)) {
        throw new ConnectorExecutionConfigurationError("MISSING_HANDLER_BINDING");
      }
    }
  }

  registerHandlers(
    connector: Connector,
    operationHandlers: ReadonlyMap<string, OperationHandler>,
  ): void {
    let view: ConnectorView;
    try {
      view = this.registry.getConnectorViewFor(connector);
    } catch {
      throw new ConnectorExecutionConfigurationError("INVALID_HANDLER_BINDING");
    }
    if (this.handlers.has(view)) {
      throw new ConnectorExecutionConfigurationError("DUPLICATE_HANDLER_BINDING");
    }

    const handlers = new Map<string, OperationHandler>();
    try {
      for (const [operationId, handler] of operationHandlers) {
        if (typeof operationId !== "string" || typeof handler !== "function") {
          throw new ConnectorExecutionConfigurationError("INVALID_HANDLER_BINDING");
        }
        if (handlers.has(operationId)) {
          throw new ConnectorExecutionConfigurationError("DUPLICATE_HANDLER_BINDING");
        }
        if (!view.operations.some((operation) => operation.id === operationId)) {
          throw new ConnectorExecutionConfigurationError("INVALID_HANDLER_BINDING");
        }
        handlers.set(operationId, handler);
      }
    } catch (error) {
      if (error instanceof ConnectorExecutionConfigurationError) throw error;
      throw new ConnectorExecutionConfigurationError("INVALID_HANDLER_BINDING");
    }

    if (handlers.size !== view.operations.length) {
      throw new ConnectorExecutionConfigurationError("MISSING_HANDLER_BINDING");
    }
    this.handlers.set(view, handlers);
  }

  async execute(
    connectorId: string,
    operationId: string,
    input: unknown,
    context: ExecutionRequestContext,
    governed?: GovernedInvocation,
  ): Promise<ExecutionResult> {
    const requestContext = normalizeExecutionRequestContext(context);
    let lease: ConnectorExecutionLease | undefined;
    let workOwnsLease = false;
    let control: ExecutionControl | undefined;
    try {
      if (typeof connectorId !== "string" || typeof operationId !== "string" || !requestContext) {
        return executionFailed();
      }

      try {
        lease = this.registry.acquireExecutionLease(connectorId, governed?.registrationId);
      } catch (error) {
        if (error instanceof ConnectorRegistryError && error.code === "CONNECTOR_NOT_FOUND") {
          return failed(
            "connector_not_found",
            "CONNECTOR_NOT_FOUND",
            "No connector is registered with the requested ID.",
          );
        }
        return unavailable();
      }

      const operation = resolveOperation(lease.connector, operationId);
      if (!operation) {
        return failed(
          "operation_not_found",
          "OPERATION_NOT_FOUND",
          "The requested operation is not registered on this connector.",
        );
      }

      const initialSignal = requestContext.signal;
      if (initialSignal?.aborted) {
        return failed(
          "execution_cancelled",
          "EXECUTION_CANCELLED",
          "Cancellation was requested before the operation started.",
          "not_started",
        );
      }
      if (requestContext.deadline !== undefined && requestContext.deadline <= Date.now()) {
        return failed(
          "execution_timeout",
          "EXECUTION_TIMEOUT",
          "The execution deadline elapsed before the operation started.",
          "not_started",
        );
      }

      const snapshot = snapshotOperation(operation, operationId);
      if (!snapshot.ok) {
        if (snapshot.code === "INPUT_VALIDATION_FAILED") {
          return failed(
            "validation_failure",
            snapshot.code,
            "The input did not satisfy the operation schema.",
          );
        }
        if (snapshot.code === "OUTPUT_VALIDATION_FAILED") {
          return failed("validation_failure", snapshot.code, "The output schema is invalid.");
        }
        return executionFailed();
      }
      const executableOperation = snapshot.operation;

      let inputValidation: SchemaValidationResult | undefined;
      try {
        inputValidation = governed
          ? { ok: true, value: governed.input }
          : this.validator.validate(executableOperation.inputSchema, input);
      } catch {
        return executionFailed();
      }
      if (!inputValidation) return executionFailed();
      if (!inputValidation.ok) {
        return validationFailure(inputValidation, "input");
      }

      let status: ConnectorStatus;
      try {
        status = this.registry.getConnectorStatus(connectorId);
        if (status.state !== "ready") return unavailable();
      } catch {
        return unavailable();
      }

      let handler: OperationHandler | undefined;
      try {
        handler = this.handlers.get(lease.connector)?.get(operationId);
      } catch {
        return executionFailed();
      }
      if (!handler) return executionFailed();

      control = makeExecutionControl(requestContext, executableOperation.timeoutMs);
      const interrupted = control.getInterruption();
      if (interrupted) return withTermination(interrupted, "not_started");

      const handlerContext: OperationExecutionContext = Object.freeze({
        requestId: requestContext.requestId,
        connectorId,
        operationId,
        signal: control.signal,
        ...(control.deadline === undefined ? {} : { deadline: control.deadline }),
      });
      let handlerInvoked = false;
      const work = Promise.resolve()
        .then(async (): Promise<HandlerCompletion> => {
          const cancellation = control?.getInterruption();
          if (cancellation) {
            return {
              kind: "executor_result",
              result: withTermination(cancellation, "not_started"),
            };
          }
          try {
            if (this.registry.getConnectorStatus(connectorId).state !== "ready") {
              return { kind: "executor_result", result: unavailable() };
            }
          } catch {
            return { kind: "executor_result", result: unavailable() };
          }
          const beforeStart = governed ? control?.getInterruption() : undefined;
          if (beforeStart) {
            return {
              kind: "executor_result",
              result: withTermination(beforeStart, "not_started"),
            };
          }
          if (governed && !governed.start()) {
            return {
              kind: "executor_result",
              result: failed(
                "permission_denied",
                "PERMISSION_DENIED",
                "Execution start was denied.",
              ),
            };
          }
          handlerInvoked = true;
          try {
            const result = await handler(inputValidation.value, handlerContext);
            const cancellation = control?.getInterruption();
            if (cancellation) {
              return {
                kind: "executor_result",
                result: withTermination(cancellation, "unconfirmed"),
              };
            }
            return { kind: "handler_result", result };
          } catch {
            return { kind: "executor_result", result: executionFailed() };
          }
        })
        .then((completion) =>
          completion.kind === "executor_result"
            ? completion.result
            : normalizeHandlerResult(
                this.validator,
                executableOperation.outputSchema,
                completion.result,
              ),
        )
        .catch(() => executionFailed())
        .then((result) => (governed && handlerInvoked ? governed.settle(result) : result))
        .finally(() => lease?.release());
      workOwnsLease = true;
      const result = await Promise.race([work, control.interruptPromise]);
      return handlerInvoked ? result : withTermination(result, "not_started");
    } catch {
      return executionFailed();
    } finally {
      control?.cleanup();
      if (!workOwnsLease) lease?.release();
    }
  }
}

/** Composes the runner and retains handler registration as a separate setup capability. */
export function createInternalExecutionRuntime(
  registry: ConnectorRegistry,
  registrations: OperationHandlerRegistry,
  validator?: JsonSchemaValidationAdapter,
) {
  const implementation = new InternalExecutionRunner(registry, registrations, validator);
  return {
    runner: Object.freeze({
      execute: (
        connectorId: string,
        operationId: string,
        input: unknown,
        context: ExecutionRequestContext,
      ) => implementation.execute(connectorId, operationId, input, context),
    }),
    executeGoverned: (
      connectorId: string,
      operationId: string,
      context: ExecutionRequestContext,
      invocation: GovernedInvocation,
    ) => implementation.execute(connectorId, operationId, undefined, context, invocation),
    registerHandlers: implementation.registerHandlers.bind(implementation),
  };
}
