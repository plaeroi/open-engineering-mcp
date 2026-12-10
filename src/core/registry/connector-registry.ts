import type { Connector, ConnectorIdentity, ConnectorStatus } from "../contracts/connector.js";
import type { HumanApprovalRequirement, OperationDescriptor } from "../contracts/capability.js";

const STABLE_ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

export type ConnectorRegistryErrorCode =
  "INVALID_CONNECTOR_METADATA" | "DUPLICATE_CONNECTOR_ID" | "CONNECTOR_NOT_FOUND";

export class ConnectorRegistryError extends Error {
  constructor(
    readonly code: ConnectorRegistryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ConnectorRegistryError";
  }
}

export interface RegisteredConnector {
  readonly identity: ConnectorIdentity;
  readonly status: ConnectorStatus;
}

interface ConnectorEntry {
  readonly connector: Connector;
  readonly identity: ConnectorIdentity;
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

function validatePolicy(value: unknown, field: string): void {
  const policy = requireRecord(value, field);
  requireNonEmptyString(policy.id, `${field}.id`);
  requireNonEmptyString(policy.description, `${field}.description`);
}

function validateApproval(value: unknown, field: string): value is HumanApprovalRequirement {
  const approval = requireRecord(value, field);
  if (approval.required === true) {
    requireNonEmptyString(approval.reason, `${field}.reason`);
    return true;
  }
  if (approval.required === false) {
    if (approval.reason !== undefined) {
      requireNonEmptyString(approval.reason, `${field}.reason`);
    }
    return false;
  }
  throw new ConnectorRegistryError(
    "INVALID_CONNECTOR_METADATA",
    `Connector metadata field "${field}.required" must be a boolean.`,
  );
}

function validateOperation(value: unknown, index: number): string {
  const field = `operations[${index}]`;
  const operation = requireRecord(value, field);
  const id = validateStableId(operation.id, `${field}.id`);
  requireNonEmptyString(operation.name, `${field}.name`);
  requireNonEmptyString(operation.description, `${field}.description`);

  for (const schemaField of ["inputSchema", "outputSchema"]) {
    const schema = requireRecord(operation[schemaField], `${field}.${schemaField}`);
    if (typeof schema.safeParse !== "function") {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        `Connector metadata field "${field}.${schemaField}.safeParse" must be a function.`,
      );
    }
  }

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

  const requiresApproval = validateApproval(operation.approval, `${field}.approval`);
  const classification = requireRecord(operation.classification, `${field}.classification`);
  switch (classification.kind) {
    case "READ":
      if (classification.stateMutation !== "none") {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.classification.stateMutation" is invalid for READ.`,
        );
      }
      break;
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
      break;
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
      validatePolicy(operation.permissionPolicy, `${field}.permissionPolicy`);
      break;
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
      validatePolicy(operation.permissionPolicy, `${field}.permissionPolicy`);
      if (!requiresApproval) {
        throw new ConnectorRegistryError(
          "INVALID_CONNECTOR_METADATA",
          `Connector metadata field "${field}.approval" must require approval for EXPORT_EXTERNAL.`,
        );
      }
      break;
    default:
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        `Connector metadata field "${field}.classification.kind" is unsupported.`,
      );
  }

  return id;
}

function validateConnector(value: unknown): asserts value is Connector {
  const connector = requireRecord(value, "connector");
  const identity = requireRecord(connector.identity, "identity");
  validateStableId(identity.id, "identity.id");
  for (const field of [
    "name",
    "description",
    "version",
    "applicationName",
    "implementationVersion",
  ]) {
    requireNonEmptyString(identity[field], `identity.${field}`);
  }
  if (identity.applicationVersion !== undefined) {
    requireNonEmptyString(identity.applicationVersion, "identity.applicationVersion");
  }

  if (!Array.isArray(connector.operations)) {
    throw new ConnectorRegistryError(
      "INVALID_CONNECTOR_METADATA",
      'Connector metadata field "operations" must be an array.',
    );
  }
  const operationIds = new Set<string>();
  connector.operations.forEach((operation: unknown, index: number) => {
    const operationId = validateOperation(operation, index);
    if (operationIds.has(operationId)) {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        `Connector operation ID "${operationId}" is duplicated.`,
      );
    }
    operationIds.add(operationId);
  });

  for (const method of ["initialize", "getStatus", "dispose"]) {
    if (typeof connector[method] !== "function") {
      throw new ConnectorRegistryError(
        "INVALID_CONNECTOR_METADATA",
        `Connector lifecycle method "${method}" must be a function.`,
      );
    }
  }
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export class ConnectorRegistry {
  private readonly connectors = new Map<string, ConnectorEntry>();
  private readonly unregistering = new Map<string, Promise<boolean>>();

  registerConnector(connector: Connector): void {
    validateConnector(connector);
    const identity = { ...connector.identity };
    const id = identity.id;
    if (this.connectors.has(id) || this.unregistering.has(id)) {
      throw new ConnectorRegistryError(
        "DUPLICATE_CONNECTOR_ID",
        `A connector with ID "${id}" is already registered or unregistering.`,
      );
    }
    this.connectors.set(id, { connector, identity });
  }

  discoverConnectors(): readonly RegisteredConnector[] {
    return Array.from(this.connectors.entries())
      .sort(([leftId], [rightId]) => compareIds(leftId, rightId))
      .map(([, entry]) => ({
        identity: { ...entry.identity },
        status: entry.connector.getStatus(),
      }));
  }

  getConnector(id: string): Connector {
    const entry = this.connectors.get(id);
    if (!entry) {
      throw new ConnectorRegistryError(
        "CONNECTOR_NOT_FOUND",
        "No connector is registered with the requested ID.",
      );
    }
    return entry.connector;
  }

  getConnectorStatus(id: string): ConnectorStatus {
    return this.getConnector(id).getStatus();
  }

  async unregisterConnector(id: string): Promise<boolean> {
    const pending = this.unregistering.get(id);
    if (pending) return pending;

    const entry = this.connectors.get(id);
    if (!entry) return false;

    const removal = Promise.resolve()
      .then(() => entry.connector.dispose())
      .then(() => {
        if (this.connectors.get(id) !== entry) return false;
        return this.connectors.delete(id);
      });
    this.unregistering.set(id, removal);

    try {
      return await removal;
    } finally {
      if (this.unregistering.get(id) === removal) {
        this.unregistering.delete(id);
      }
    }
  }
}
