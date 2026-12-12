import { randomUUID } from "node:crypto";
import type {
  Connector,
  ConnectorIdentity,
  ConnectorStatus,
  ConnectorView,
} from "../contracts/connector.js";
import type {
  HumanApprovalRequirement,
  OperationDescriptor,
  PermissionPolicyReference,
} from "../contracts/capability.js";
import { connectorFailure, connectorSuccess, type ConnectorResult } from "../contracts/result.js";
import {
  parsePortableSchema,
  PortableSchemaError,
  type SchemaDirection,
} from "../contracts/schema.js";

const STABLE_ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

export type ConnectorRegistryErrorCode =
  | "INVALID_CONNECTOR_METADATA"
  | "DUPLICATE_CONNECTOR_ID"
  | "CONNECTOR_ALREADY_OWNED"
  | "CONNECTOR_NOT_FOUND"
  | "CONNECTOR_UNAVAILABLE";

export class ConnectorRegistryError extends Error {
  constructor(
    readonly code: ConnectorRegistryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ConnectorRegistryError";
  }
}

/** @internal Lifecycle callbacks belong to the composition root and registry. */
export interface ConnectorLifecycleAdapter {
  initialize(): Promise<ConnectorResult<void>>;
  dispose(): Promise<void>;
}

const connectorLifecycles = new WeakMap<Connector, ConnectorLifecycleAdapter>();
const connectorOwners = new WeakMap<Connector, object>();

function snapshotManagedIdentity(value: unknown): ConnectorIdentity {
  if (!isRecord(value)) {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      "Connector identity must be an object.",
    );
  }
  const {
    id,
    name,
    description,
    version,
    applicationName,
    applicationVersion,
    implementationVersion,
  } = value;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof description !== "string" ||
    typeof version !== "string" ||
    typeof applicationName !== "string" ||
    (applicationVersion !== undefined && typeof applicationVersion !== "string") ||
    typeof implementationVersion !== "string"
  ) {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      "Connector identity fields must be strings.",
    );
  }
  return Object.freeze({
    id,
    name,
    description,
    version,
    applicationName,
    ...(applicationVersion === undefined ? {} : { applicationVersion }),
    implementationVersion,
  });
}

export function createManagedConnector(
  definition: Connector,
  lifecycle: ConnectorLifecycleAdapter,
): Connector {
  try {
    if ("initialize" in definition || "dispose" in definition) {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        "Operational connector definitions cannot contain lifecycle methods.",
      );
    }
    const identity = snapshotManagedIdentity(definition.identity);
    const operations = definition.operations;
    const getStatus = definition.getStatus;
    const initialize = lifecycle.initialize;
    const dispose = lifecycle.dispose;
    if (
      typeof getStatus !== "function" ||
      typeof initialize !== "function" ||
      typeof dispose !== "function"
    ) {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        "Connector lifecycle callbacks must be functions.",
      );
    }
    const connector: Connector = Object.freeze({
      identity,
      operations,
      getStatus: () => getStatus.call(definition),
    });
    connectorLifecycles.set(
      connector,
      Object.freeze({
        initialize: () => initialize.call(lifecycle),
        dispose: () => dispose.call(lifecycle),
      }),
    );
    return connector;
  } catch (error) {
    if (error instanceof ConnectorRegistryError) throw error;
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      "Connector definition or lifecycle adapter could not be inspected.",
    );
  }
}

export interface RegisteredConnector {
  readonly identity: ConnectorIdentity;
  readonly status: ConnectorStatus;
}

export interface ConnectorRegistration {
  readonly id: string;
  readonly connector: ConnectorView;
}

export interface ConnectorExecutionLease {
  readonly connector: ConnectorView;
  release(): void;
}

interface ConnectorEntry {
  readonly registration: ConnectorRegistration;
  readonly connector: Connector;
  readonly identity: ConnectorIdentity;
  readonly view: ConnectorView;
  activeExecutions: number;
  closing: boolean;
  disposalAttempted: boolean;
  initialization: InitializationState;
  drain: { readonly promise: Promise<void>; readonly resolve: () => void } | null;
}

type InitializationState =
  | { readonly kind: "not_started" }
  | { readonly kind: "in_progress"; readonly promise: Promise<ConnectorResult<void>> }
  | { readonly kind: "complete"; readonly result: ConnectorResult<void> };

interface ConnectorMetadataSnapshot {
  readonly identity: ConnectorIdentity;
  readonly operations: readonly OperationDescriptor[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      `Connector metadata field "${field}" must be an object.`,
    );
  }
  return value;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      `Connector metadata field "${field}" must be a non-empty string.`,
    );
  }
  return value;
}

function validateStableId(value: unknown, field: string): string {
  const id = requireNonEmptyString(value, field);
  if (!STABLE_ID_PATTERN.test(id)) {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      `Connector metadata field "${field}" must be a stable lowercase identifier.`,
    );
  }
  return id;
}

function snapshotPolicy(value: unknown, field: string): PermissionPolicyReference {
  const policy = requireRecord(value, field);
  return Object.freeze({
    id: requireNonEmptyString(policy.id, `${field}.id`),
    description: requireNonEmptyString(policy.description, `${field}.description`),
  });
}

function snapshotApproval(value: unknown, field: string): HumanApprovalRequirement {
  const approval = requireRecord(value, field);
  if (approval.required === true) {
    return Object.freeze({
      required: true,
      reason: requireNonEmptyString(approval.reason, `${field}.reason`),
    });
  }
  if (approval.required === false) {
    const reason =
      approval.reason === undefined
        ? undefined
        : requireNonEmptyString(approval.reason, `${field}.reason`);
    return Object.freeze({
      required: false,
      ...(reason === undefined ? {} : { reason }),
    });
  }
  throw new ConnectorRegistryError(
    "INVALID_CONNECTOR_METADATA",
    `Connector metadata field "${field}.required" must be a boolean.`,
  );
}

function snapshotSchema(value: unknown, field: string, direction: SchemaDirection) {
  try {
    const schema = parsePortableSchema(value);
    if (schema.direction !== direction) {
      throw new PortableSchemaError(
        "INVALID_SCHEMA",
        `The schema direction for "${field}" is invalid.`,
      );
    }
    return schema;
  } catch {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      `Connector metadata field "${field}" must be a valid portable schema.`,
    );
  }
}

function snapshotOperation(value: unknown, index: number): OperationDescriptor {
  const field = `operations[${index}]`;
  const operation = requireRecord(value, field);
  const id = validateStableId(operation.id, `${field}.id`);
  const name = requireNonEmptyString(operation.name, `${field}.name`);
  const description = requireNonEmptyString(operation.description, `${field}.description`);

  const inputSchema = snapshotSchema(operation.inputSchema, `${field}.inputSchema`, "input");
  const outputSchema = snapshotSchema(operation.outputSchema, `${field}.outputSchema`, "output");

  if (operation.timeoutMs !== undefined) {
    if (
      typeof operation.timeoutMs !== "number" ||
      !Number.isFinite(operation.timeoutMs) ||
      operation.timeoutMs <= 0
    ) {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        `Connector metadata field "${field}.timeoutMs" must be a positive finite number.`,
      );
    }
  }

  const approval = snapshotApproval(operation.approval, `${field}.approval`);
  const classification = requireRecord(operation.classification, `${field}.classification`);
  const timeoutMs = operation.timeoutMs;
  const common = {
    id,
    name,
    description,
    inputSchema,
    outputSchema,
    approval,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
  const optionalPolicy =
    operation.permissionPolicy === undefined
      ? undefined
      : snapshotPolicy(operation.permissionPolicy, `${field}.permissionPolicy`);

  switch (classification.kind) {
    case "READ":
      if (classification.stateMutation !== "none") {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.classification.stateMutation" is invalid for READ.`,
        );
      }
      return Object.freeze({
        ...common,
        classification: Object.freeze({ kind: "READ", stateMutation: "none" }),
        ...(optionalPolicy ? { permissionPolicy: optionalPolicy } : {}),
      });
    case "COMPUTE":
      if (
        classification.stateMutation !== "none" ||
        classification.mayBeResourceIntensive !== true
      ) {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.classification" is invalid for COMPUTE.`,
        );
      }
      return Object.freeze({
        ...common,
        classification: Object.freeze({
          kind: "COMPUTE",
          stateMutation: "none",
          mayBeResourceIntensive: true,
        }),
        ...(optionalPolicy ? { permissionPolicy: optionalPolicy } : {}),
      });
    case "MODIFY":
      if (
        classification.stateMutation !== "may_change" ||
        classification.permissionPolicyRequired !== true
      ) {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.classification" is invalid for MODIFY.`,
        );
      }
      if (!optionalPolicy) {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.permissionPolicy" is required for MODIFY.`,
        );
      }
      return Object.freeze({
        ...common,
        classification: Object.freeze({
          kind: "MODIFY",
          stateMutation: "may_change",
          permissionPolicyRequired: true,
        }),
        permissionPolicy: optionalPolicy,
      });
    case "EXPORT_EXTERNAL":
      if (
        classification.externalEffects !== "may_export_or_trigger" ||
        classification.permissionPolicyRequired !== true
      ) {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.classification" is invalid for EXPORT_EXTERNAL.`,
        );
      }
      if (!optionalPolicy) {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.permissionPolicy" is required for EXPORT_EXTERNAL.`,
        );
      }
      if (!approval.required) {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.approval" must require approval for EXPORT_EXTERNAL.`,
        );
      }
      return Object.freeze({
        ...common,
        approval,
        classification: Object.freeze({
          kind: "EXPORT_EXTERNAL",
          externalEffects: "may_export_or_trigger",
          permissionPolicyRequired: true,
        }),
        permissionPolicy: optionalPolicy,
      });
    default:
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        `Connector metadata field "${field}.classification.kind" is unsupported.`,
      );
  }
}

function snapshotConnector(value: unknown): ConnectorMetadataSnapshot {
  const connector = requireRecord(value, "connector");
  const identity = requireRecord(connector.identity, "identity");
  const identitySnapshot = Object.freeze({
    id: validateStableId(identity.id, "identity.id"),
    name: requireNonEmptyString(identity.name, "identity.name"),
    description: requireNonEmptyString(identity.description, "identity.description"),
    version: requireNonEmptyString(identity.version, "identity.version"),
    applicationName: requireNonEmptyString(identity.applicationName, "identity.applicationName"),
    ...(identity.applicationVersion === undefined
      ? {}
      : {
          applicationVersion: requireNonEmptyString(
            identity.applicationVersion,
            "identity.applicationVersion",
          ),
        }),
    implementationVersion: requireNonEmptyString(
      identity.implementationVersion,
      "identity.implementationVersion",
    ),
  });

  if (!Array.isArray(connector.operations)) {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      'Connector metadata field "operations" must be an array.',
    );
  }
  const operationIds = new Set<string>();
  const operations = Array.from(connector.operations, (operation: unknown, index: number) => {
    const snapshot = snapshotOperation(operation, index);
    const operationId = snapshot.id;
    if (operationIds.has(operationId)) {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        `Connector operation ID "${operationId}" is duplicated.`,
      );
    }
    operationIds.add(operationId);
    return snapshot;
  });

  if (typeof connector.getStatus !== "function") {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      'Connector metadata field "getStatus" must be a function.',
    );
  }

  return Object.freeze({
    identity: identitySnapshot,
    operations: Object.freeze(operations),
  });
}

function initializationFailure(): ConnectorResult<void> {
  return connectorFailure({
    kind: "connector_unavailable",
    code: "CONNECTOR_UNAVAILABLE",
    description: "Connector initialization failed or its ready state could not be confirmed.",
  });
}

function normalizeInitializationResult(
  connector: Connector,
  value: unknown,
): ConnectorResult<void> {
  try {
    if (!isRecord(value)) return initializationFailure();
    const ok = Object.getOwnPropertyDescriptor(value, "ok");
    if (!ok || !("value" in ok)) return initializationFailure();
    if (ok.value !== true) return initializationFailure();
    const resultValue = Object.getOwnPropertyDescriptor(value, "value");
    if (!resultValue || !("value" in resultValue) || resultValue.value !== undefined) {
      return initializationFailure();
    }
    return readStatus(connector).state === "ready"
      ? connectorSuccess(undefined)
      : initializationFailure();
  } catch {
    return initializationFailure();
  }
}

function statusForEntry(entry: ConnectorEntry): ConnectorStatus {
  if (entry.closing) return Object.freeze({ state: "unavailable" });
  if (entry.initialization.kind === "in_progress") {
    return Object.freeze({ state: "initializing" });
  }
  if (entry.initialization.kind === "complete" && !entry.initialization.result.ok) {
    return Object.freeze({ state: "unavailable" });
  }
  return readStatus(entry.connector);
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export class ConnectorRegistry {
  private readonly connectors = new Map<string, ConnectorEntry>();
  private readonly unregistering = new Map<string, Promise<boolean>>();
  private readonly entriesByConnector = new WeakMap<Connector, ConnectorEntry>();
  private readonly ownershipToken = Object.freeze({});

  registerConnector(connector: Connector): void {
    if (typeof connector !== "object" || connector === null) {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        "A managed connector object is required.",
      );
    }
    if (connectorOwners.has(connector)) {
      throw new ConnectorRegistryError(
        "CONNECTOR_ALREADY_OWNED",
        "This managed connector instance is already owned by a registry.",
      );
    }
    if (!connectorLifecycles.has(connector)) {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        "Connector lifecycle must be created through the managed connector factory.",
      );
    }
    connectorOwners.set(connector, this.ownershipToken);
    let registrationCompleted = false;
    try {
      let snapshot: ConnectorMetadataSnapshot;
      try {
        snapshot = snapshotConnector(connector);
      } catch {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          "Connector metadata is invalid or could not be inspected.",
        );
      }
      const identity = snapshot.identity;
      const id = identity.id;
      const status = readStatus(connector);
      if (status.state !== "uninitialized" && status.state !== "ready") {
        throw new ConnectorRegistryError(
          "CONNECTOR_UNAVAILABLE",
          "A connector must be uninitialized or ready when registered.",
        );
      }
      if (this.connectors.has(id) || this.unregistering.has(id)) {
        throw new ConnectorRegistryError(
          "DUPLICATE_CONNECTOR_ID",
          `A connector with ID "${id}" is already registered or unregistering.`,
        );
      }
      let entry!: ConnectorEntry;
      const view = createConnectorView(identity, snapshot.operations, () =>
        entry ? statusForEntry(entry) : Object.freeze({ state: "unavailable" }),
      );
      entry = {
        registration: Object.freeze({ id: randomUUID(), connector: view }),
        connector,
        identity,
        view,
        activeExecutions: 0,
        closing: false,
        disposalAttempted: false,
        initialization: { kind: "not_started" },
        drain: null,
      };
      try {
        this.connectors.set(id, entry);
        this.entriesByConnector.set(connector, entry);
        registrationCompleted = true;
      } catch {
        this.connectors.delete(id);
        this.entriesByConnector.delete(connector);
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          "Connector registration could not be completed.",
        );
      }
    } finally {
      if (!registrationCompleted && connectorOwners.get(connector) === this.ownershipToken) {
        connectorOwners.delete(connector);
      }
    }
  }

  discoverConnectors(): readonly RegisteredConnector[] {
    return Object.freeze(
      Array.from(this.connectors.entries())
        .sort(([leftId], [rightId]) => compareIds(leftId, rightId))
        .map(([, entry]) => ({
          identity: entry.identity,
          status: statusForEntry(entry),
        })),
    );
  }

  getConnector(id: string): ConnectorView {
    return this.getRegistration(id).connector;
  }

  getRegistration(id: string): ConnectorRegistration {
    const entry = this.connectors.get(id);
    if (!entry) {
      throw new ConnectorRegistryError(
        "CONNECTOR_NOT_FOUND",
        "No connector is registered with the requested ID.",
      );
    }
    return entry.registration;
  }

  initializeConnector(id: string): Promise<ConnectorResult<void>> {
    const entry = this.connectors.get(id);
    if (!entry) {
      throw new ConnectorRegistryError(
        "CONNECTOR_NOT_FOUND",
        "No connector is registered with the requested ID.",
      );
    }
    if (entry.closing || entry.disposalAttempted) {
      throw new ConnectorRegistryError(
        "CONNECTOR_UNAVAILABLE",
        "The connector is shutting down and cannot be initialized.",
      );
    }
    if (entry.initialization.kind === "in_progress") {
      return entry.initialization.promise;
    }
    if (entry.initialization.kind === "complete") {
      return Promise.resolve(entry.initialization.result);
    }

    let resolveInitialization!: (result: ConnectorResult<void>) => void;
    const promise = new Promise<ConnectorResult<void>>((resolve) => {
      resolveInitialization = resolve;
    });
    entry.initialization = { kind: "in_progress", promise };
    let completed = false;
    const complete = (result: ConnectorResult<void>): void => {
      if (completed) return;
      completed = true;
      if (entry.initialization.kind === "in_progress" && entry.initialization.promise === promise) {
        entry.initialization = { kind: "complete", result };
      }
      resolveInitialization(result);
    };

    let status: ConnectorStatus;
    try {
      status = readStatus(entry.connector);
    } catch {
      complete(initializationFailure());
      return promise;
    }
    if (entry.closing || this.connectors.get(id) !== entry) {
      complete(initializationFailure());
      return promise;
    }
    if (status.state === "ready") {
      complete(connectorSuccess(undefined));
      return promise;
    }
    if (status.state !== "uninitialized") {
      complete(initializationFailure());
      return promise;
    }

    const lifecycle = connectorLifecycles.get(entry.connector);
    if (!lifecycle) {
      complete(initializationFailure());
      return promise;
    }
    void Promise.resolve()
      .then(async () => {
        let result: unknown;
        try {
          result = await lifecycle.initialize();
        } catch {
          result = undefined;
        }
        return normalizeInitializationResult(entry.connector, result);
      })
      .then(complete)
      .catch(() => complete(initializationFailure()));
    return promise;
  }

  getConnectorViewFor(connector: Connector): ConnectorView {
    const entry = this.entriesByConnector.get(connector);
    if (!entry || this.connectors.get(entry.identity.id) !== entry || entry.closing) {
      throw new ConnectorRegistryError(
        "CONNECTOR_UNAVAILABLE",
        "The connector instance is not currently registered for execution.",
      );
    }
    return entry.view;
  }

  getConnectorStatus(id: string): ConnectorStatus {
    const entry = this.connectors.get(id);
    if (!entry) {
      throw new ConnectorRegistryError(
        "CONNECTOR_NOT_FOUND",
        "No connector is registered with the requested ID.",
      );
    }
    return statusForEntry(entry);
  }

  acquireExecutionLease(id: string, expectedRegistrationId?: string): ConnectorExecutionLease {
    const entry = this.connectors.get(id);
    if (!entry) {
      throw new ConnectorRegistryError(
        "CONNECTOR_NOT_FOUND",
        "No connector is registered with the requested ID.",
      );
    }
    if (expectedRegistrationId !== undefined && entry.registration.id !== expectedRegistrationId) {
      throw new ConnectorRegistryError(
        "CONNECTOR_UNAVAILABLE",
        "The requested connector registration is no longer current.",
      );
    }
    if (entry.closing) {
      throw new ConnectorRegistryError(
        "CONNECTOR_UNAVAILABLE",
        "The connector is shutting down and cannot accept executions.",
      );
    }

    const status = this.getConnectorStatus(id);
    if (entry.closing || this.connectors.get(id) !== entry || status.state !== "ready") {
      throw new ConnectorRegistryError(
        "CONNECTOR_UNAVAILABLE",
        "The connector is not ready or its status could not be confirmed.",
      );
    }

    entry.activeExecutions += 1;
    let released = false;
    return {
      connector: entry.view,
      release() {
        if (released) return;
        released = true;
        entry.activeExecutions -= 1;
        if (entry.activeExecutions === 0 && entry.drain) {
          const drain = entry.drain;
          entry.drain = null;
          drain.resolve();
        }
      },
    };
  }

  async unregisterConnector(id: string): Promise<boolean> {
    const pending = this.unregistering.get(id);
    if (pending) return pending;

    const entry = this.connectors.get(id);
    if (!entry) return false;
    if (entry.disposalAttempted) {
      throw new ConnectorRegistryError(
        "CONNECTOR_UNAVAILABLE",
        "Connector disposal was already attempted; the connector remains unavailable.",
      );
    }
    entry.closing = true;

    const removal = Promise.resolve()
      .then(async () => {
        if (entry.initialization.kind === "in_progress") {
          await entry.initialization.promise;
        }
        if (entry.activeExecutions > 0) {
          entry.drain = createExecutionDrain();
          await entry.drain.promise;
        }
        const lifecycle = connectorLifecycles.get(entry.connector);
        if (!lifecycle) {
          throw new ConnectorRegistryError(
            "CONNECTOR_UNAVAILABLE",
            "Connector lifecycle is unavailable for disposal.",
          );
        }
        entry.disposalAttempted = true;
        await lifecycle.dispose();
      })
      .then(() => {
        if (this.connectors.get(id) !== entry) return false;
        const deleted = this.connectors.delete(id);
        if (deleted) {
          this.entriesByConnector.delete(entry.connector);
          connectorLifecycles.delete(entry.connector);
          if (connectorOwners.get(entry.connector) === this.ownershipToken) {
            connectorOwners.delete(entry.connector);
          }
        }
        return deleted;
      });
    this.unregistering.set(id, removal);

    try {
      return await removal;
    } catch {
      throw new ConnectorRegistryError(
        "CONNECTOR_UNAVAILABLE",
        "Connector disposal failed; the connector remains registered but unavailable.",
      );
    } finally {
      if (this.unregistering.get(id) === removal) {
        this.unregistering.delete(id);
      }
    }
  }
}

function createConnectorView(
  identity: ConnectorIdentity,
  operations: readonly OperationDescriptor[],
  getStatus: () => ConnectorStatus,
): ConnectorView {
  return Object.freeze({
    identity,
    operations,
    getStatus,
  });
}

function readStatus(connector: Connector): ConnectorStatus {
  try {
    const status: unknown = connector.getStatus();
    if (typeof status !== "object" || status === null || !("state" in status)) {
      throw new ConnectorRegistryError("CONNECTOR_UNAVAILABLE", "Invalid connector status.");
    }
    switch (status.state) {
      case "uninitialized":
        return Object.freeze({ state: "uninitialized" });
      case "initializing":
        return Object.freeze({ state: "initializing" });
      case "ready":
        return Object.freeze({ state: "ready" });
      case "unavailable":
        return Object.freeze({ state: "unavailable" });
      case "disposed":
        return Object.freeze({ state: "disposed" });
      default:
        throw new ConnectorRegistryError("CONNECTOR_UNAVAILABLE", "Invalid connector status.");
    }
  } catch {
    throw new ConnectorRegistryError(
      "CONNECTOR_UNAVAILABLE",
      "Connector status could not be inspected.",
    );
  }
}

function createExecutionDrain(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
