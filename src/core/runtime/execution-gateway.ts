import { createSecretKey, randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { JsonSchemaValidationAdapter } from "../adapters/json-schema-validation.js";
import { bindExecutionRequest } from "../approval/approval-binding.js";
import {
  ApprovalService,
  type ApprovalBinding,
  type ApprovalStore,
} from "../approval/approval-service.js";
import type { OperationDescriptor } from "../contracts/capability.js";
import type { JsonValue } from "../contracts/schema.js";
import type { ConnectorRegistry } from "../registry/connector-registry.js";
import {
  normalizeExecutionRequestContext,
  type createInternalExecutionRuntime,
  type ExecutionRequestContext,
} from "./internal-execution-runner.js";

interface ResourceResolutionInput {
  readonly principalId: string;
  readonly connectorId: string;
  readonly operation: OperationDescriptor;
  readonly input: JsonValue;
}

export interface ExecutionScope extends ResourceResolutionInput {
  readonly resourceIds: readonly string[];
}

export interface ExecutionSecurityStore extends ApprovalStore {
  /** Validate binding and expiry, consume any approval, and journal start plus audit atomically. */
  startExecution(id: string, binding: ApprovalBinding, approvalId: string | undefined): boolean;
  /** Journal the terminal outcome and its audit event atomically. */
  finishExecution(id: string, outcome: "completed" | "failed" | "unknown"): void;
}

export interface ExecutionPolicy {
  readonly version: string;
  readonly approvalRequired: boolean;
}

interface GatewayDependencies {
  readonly registry: ConnectorRegistry;
  readonly executeGoverned: ReturnType<typeof createInternalExecutionRuntime>["executeGoverned"];
  readonly principal: () => string | undefined;
  /** Server-owned resolver. Undefined means the operation targets could not be established. */
  readonly resolveResources: (scope: ResourceResolutionInput) => readonly string[] | undefined;
  readonly describeApproval?: (scope: ExecutionScope) => string | undefined;
  readonly authorize: (scope: ExecutionScope) => boolean;
  readonly policy: (scope: ExecutionScope) => ExecutionPolicy | undefined;
  readonly store: ExecutionSecurityStore;
  readonly approvalTtlMs: number;
  readonly keyId: string;
  readonly key: KeyObject;
  readonly limits: {
    readonly global: number;
    readonly principal: number;
    readonly connector: number;
    readonly operation: number;
  };
}

interface ExecutionGrant {
  readonly principalId: string;
  readonly connectorId: string;
  readonly operationId: string;
  readonly resourceIds: readonly string[];
}

interface LocalGatewayOptions extends Omit<GatewayDependencies, "authorize" | "key" | "keyId"> {
  readonly grants: readonly ExecutionGrant[];
}

/** One key per gateway lifetime. Host startup invalidates outstanding approval records. */
export function createLocalExecutionGateway({ grants, ...dependencies }: LocalGatewayOptions) {
  const configured = grants.map(({ principalId, connectorId, operationId, resourceIds }) => ({
    principalId,
    connectorId,
    operationId,
    resourceIds: new Set(resourceIds),
  }));

  return new ExecutionGateway({
    ...dependencies,
    key: createSecretKey(randomBytes(32)),
    keyId: randomUUID(),
    authorize: (scope) =>
      configured.some(
        (grant) =>
          grant.principalId === scope.principalId &&
          grant.connectorId === scope.connectorId &&
          grant.operationId === scope.operation.id &&
          (scope.resourceIds.length === 0
            ? grant.resourceIds.size === 0
            : scope.resourceIds.every((id) => grant.resourceIds.has(id))),
      ),
  });
}

interface ExecutionRequest extends ExecutionRequestContext {
  readonly connectorId: string;
  readonly operationId: string;
  readonly input: unknown;
  readonly approvalId?: string;
}

type ExecutionOutcome =
  | {
      readonly kind: "not_executed";
      readonly reason:
        "denied" | "invalid_request" | "unavailable" | "cancelled" | "deadline_elapsed";
    }
  | {
      readonly kind: "not_executed";
      readonly reason: "approval_required";
      readonly approvalId: string;
    }
  | { readonly kind: "completed"; readonly executionId: string; readonly value: JsonValue }
  | {
      readonly kind: "failed" | "unknown";
      readonly executionId: string;
      readonly effect: "possible";
    };

function snapshotResourceIds(ids: readonly string[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(ids) || ids.length > 128) return undefined;
  const snapshot = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0 || id.length > 512) return undefined;
    snapshot.add(id);
  }
  return Object.freeze([...snapshot].sort());
}

export class ExecutionGateway {
  private readonly validator = new JsonSchemaValidationAdapter();
  private readonly approvals: ApprovalService;
  private readonly active = new Map<string, number>();
  private readonly limits: GatewayDependencies["limits"];
  private closing = false;
  private readonly idleWaiters = new Set<() => void>();

  async close(): Promise<void> {
    this.closing = true;
    if ((this.active.get("global") ?? 0) === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }

  constructor(private readonly dependencies: GatewayDependencies) {
    const limits = dependencies.limits;
    this.limits = Object.freeze({
      global: limits.global,
      principal: limits.principal,
      connector: limits.connector,
      operation: limits.operation,
    });
    if (Object.values(this.limits).some((limit) => !Number.isSafeInteger(limit) || limit <= 0)) {
      throw new RangeError("Execution limits must be positive integers.");
    }
    this.approvals = new ApprovalService(dependencies.store, dependencies.approvalTtlMs);
  }

  async execute(request: ExecutionRequest): Promise<ExecutionOutcome> {
    const {
      registry,
      principal,
      resolveResources,
      authorize,
      policy,
      store,
      key,
      keyId,
      executeGoverned,
    } = this.dependencies;
    const { connectorId, operationId, input, approvalId, requestId, signal, deadline } = request;
    const denied = { kind: "not_executed", reason: "denied" } as const;
    const unavailable = { kind: "not_executed", reason: "unavailable" } as const;
    const invalid = { kind: "not_executed", reason: "invalid_request" } as const;
    const executionId = randomUUID();
    const uncertain = { kind: "unknown", effect: "possible", executionId } as const;
    let started = false;
    let outcome: ExecutionOutcome = uncertain;

    try {
      if (this.closing) return unavailable;
      const context = normalizeExecutionRequestContext({ requestId, signal, deadline });
      if (!context) return invalid;
      const interruption = () => {
        if (context.signal?.aborted) return { kind: "not_executed", reason: "cancelled" } as const;
        if (context.deadline !== undefined && context.deadline <= Date.now()) {
          return { kind: "not_executed", reason: "deadline_elapsed" } as const;
        }
        return undefined;
      };
      const beforeResolution = interruption();
      if (beforeResolution) return beforeResolution;

      const principalId = principal();
      if (!principalId) return denied;
      const registration = registry.getRegistration(connectorId);
      const operation = registration.connector.operations.find(({ id }) => id === operationId);
      if (!operation) return invalid;
      const validated = this.validator.validateExecutionInput(operation.inputSchema, input);
      if (!validated.ok) return invalid;
      const resolutionInput = Object.freeze({
        principalId,
        connectorId,
        operation,
        input: validated.value,
      });
      const resourceIds = snapshotResourceIds(resolveResources(resolutionInput));
      if (!resourceIds) return denied;
      const scope = Object.freeze({ ...resolutionInput, resourceIds });
      if (authorize(scope) !== true) return denied;
      const decision = policy(scope);
      if (!decision?.version || typeof decision.approvalRequired !== "boolean") return denied;
      const policyVersion = decision.version;
      const policyRequiresApproval = decision.approvalRequired;
      const requiresApproval = policyRequiresApproval || operation.approval.required;
      const binding: ApprovalBinding = Object.freeze({
        principalId,
        connectorId,
        registrationId: registration.id,
        operationId,
        policyVersion,
        keyId,
        digest: bindExecutionRequest(key, {
          input: validated.value,
          resourceIds,
          inputSchema: operation.inputSchema.document,
          inputRevision: operation.inputSchema.revision,
          outputSchema: operation.outputSchema.document,
          outputRevision: operation.outputSchema.revision,
          classification: operation.classification.kind,
          permissionPolicy: operation.permissionPolicy?.id ?? null,
          timeoutMs: operation.timeoutMs ?? null,
          approvalRequired: requiresApproval,
          principalId,
          connectorId,
          registrationId: registration.id,
          operationId,
          policyVersion,
          keyId,
        }),
      });

      const beforeApproval = interruption();
      if (beforeApproval) return beforeApproval;
      if (requiresApproval && !approvalId) {
        const review = this.dependencies.describeApproval?.(scope);
        const beforeInsert = interruption();
        if (beforeInsert) return beforeInsert;
        const approval = this.approvals.request(binding, review);
        return { kind: "not_executed", reason: "approval_required", approvalId: approval.id };
      }

      const quotas = [
        ["global", this.limits.global],
        [JSON.stringify(["principal", principalId]), this.limits.principal],
        [JSON.stringify(["connector", connectorId]), this.limits.connector],
        [JSON.stringify(["operation", connectorId, operationId]), this.limits.operation],
      ] as const;
      const result = await executeGoverned(connectorId, operationId, context, {
        registrationId: registration.id,
        input: validated.value,
        start: () => {
          if (this.closing || principal() !== principalId) return false;
          const currentResources = snapshotResourceIds(resolveResources(resolutionInput));
          if (
            !currentResources ||
            currentResources.length !== resourceIds.length ||
            currentResources.some((id, index) => id !== resourceIds[index]) ||
            authorize(scope) !== true
          )
            return false;
          const current = policy(scope);
          if (
            current?.version !== policyVersion ||
            current.approvalRequired !== policyRequiresApproval ||
            interruption() ||
            quotas.some(([name, limit]) => (this.active.get(name) ?? 0) >= limit)
          )
            return false;

          for (const [name] of quotas) this.active.set(name, (this.active.get(name) ?? 0) + 1);
          try {
            started = store.startExecution(executionId, binding, approvalId);
            return started;
          } finally {
            if (!started) this.release(quotas);
          }
        },
        settle: (result) => {
          const terminal = result.ok
            ? "completed"
            : result.error.kind === "execution_timeout" ||
                result.error.kind === "execution_cancelled"
              ? "unknown"
              : "failed";
          try {
            store.finishExecution(executionId, terminal);
            outcome = result.ok
              ? { kind: "completed", executionId, value: result.value }
              : {
                  kind: terminal === "completed" ? "failed" : terminal,
                  executionId,
                  effect: "possible",
                };
          } catch {
            outcome = uncertain;
          } finally {
            this.release(quotas);
          }
          return result;
        },
      });
      if (!started)
        return !result.ok && result.error.kind === "permission_denied" ? denied : unavailable;
      return outcome;
    } catch {
      return started ? uncertain : unavailable;
    }
  }

  private release(quotas: readonly (readonly [string, number])[]): void {
    for (const [name] of quotas) {
      const count = this.active.get(name) ?? 0;
      if (count <= 1) this.active.delete(name);
      else this.active.set(name, count - 1);
    }
    if ((this.active.get("global") ?? 0) === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }
}
