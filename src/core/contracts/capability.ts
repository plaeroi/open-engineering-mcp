import { connectorFailure, connectorSuccess, type ConnectorResult } from "./result.js";

export interface ValueSchema<Value> {
  safeParse(
    value: unknown,
  ): { readonly success: true; readonly data: Value } | { readonly success: false };
}

export type OperationClassification =
  | { readonly kind: "READ"; readonly stateMutation: "none" }
  | {
      readonly kind: "COMPUTE";
      readonly stateMutation: "none";
      readonly mayBeResourceIntensive: true;
    }
  | {
      readonly kind: "MODIFY";
      readonly stateMutation: "may_change";
      readonly permissionPolicyRequired: true;
    }
  | {
      readonly kind: "EXPORT_EXTERNAL";
      readonly externalEffects: "may_export_or_trigger";
      readonly permissionPolicyRequired: true;
    };

export interface PermissionPolicyReference {
  readonly id: string;
  readonly description: string;
}

export type HumanApprovalRequirement =
  | { readonly required: true; readonly reason: string }
  | { readonly required: false; readonly reason?: string };

interface OperationDescriptorBase<Input, Output> {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ValueSchema<Input>;
  readonly outputSchema: ValueSchema<Output>;
  readonly approval: HumanApprovalRequirement;
  readonly timeoutMs?: number;
}

export type OperationDescriptor<Input = unknown, Output = unknown> =
  | (OperationDescriptorBase<Input, Output> & {
      readonly classification: { readonly kind: "READ"; readonly stateMutation: "none" };
      readonly permissionPolicy?: PermissionPolicyReference;
    })
  | (OperationDescriptorBase<Input, Output> & {
      readonly classification: {
        readonly kind: "COMPUTE";
        readonly stateMutation: "none";
        readonly mayBeResourceIntensive: true;
      };
      readonly permissionPolicy?: PermissionPolicyReference;
    })
  | (OperationDescriptorBase<Input, Output> & {
      readonly classification: {
        readonly kind: "MODIFY";
        readonly stateMutation: "may_change";
        readonly permissionPolicyRequired: true;
      };
      readonly permissionPolicy: PermissionPolicyReference;
    })
  | (OperationDescriptorBase<Input, Output> & {
      readonly classification: {
        readonly kind: "EXPORT_EXTERNAL";
        readonly externalEffects: "may_export_or_trigger";
        readonly permissionPolicyRequired: true;
      };
      readonly permissionPolicy: PermissionPolicyReference;
      readonly approval: { readonly required: true; readonly reason: string };
    });

export function validateValue<Value>(
  schema: ValueSchema<Value>,
  value: unknown,
): ConnectorResult<Value> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return connectorFailure({
      kind: "validation_failure",
      code: "VALIDATION_FAILED",
      description: "The value did not match the declared operation schema.",
    });
  }

  return connectorSuccess(parsed.data);
}
