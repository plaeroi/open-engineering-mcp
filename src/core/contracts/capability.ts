import { connectorFailure, connectorSuccess, type ConnectorResult } from "./result.js";
import type { JsonValue, PortableSchema } from "./schema.js";

/** @deprecated Keep TypeScript validators in a runtime adapter, not portable metadata. */
export interface ValueSchema<Value> {
  safeParse(
    value: unknown,
  ): { readonly success: true; readonly data: Value } | { readonly success: false };
}

export interface TypeScriptValueAdapter<Value> {
  readonly portableSchema: PortableSchema;
  decode(value: JsonValue): ConnectorResult<Value>;
  encode(value: Value): JsonValue;
}

export function createTypeScriptValueAdapter<Value>(
  portableSchema: PortableSchema,
  schema: ValueSchema<Value>,
  encode: (value: Value) => JsonValue,
): TypeScriptValueAdapter<Value> {
  return {
    portableSchema,
    decode(value) {
      try {
        return validateValue(schema, value);
      } catch {
        return connectorFailure({
          kind: "validation_failure",
          code: "VALIDATION_FAILED",
          description: "The value could not be decoded by the TypeScript adapter.",
        });
      }
    },
    encode,
  };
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

interface OperationDescriptorBase {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: PortableSchema;
  readonly outputSchema: PortableSchema;
  readonly approval: HumanApprovalRequirement;
  readonly timeoutMs?: number;
}

export type OperationDescriptor =
  | (OperationDescriptorBase & {
      readonly classification: { readonly kind: "READ"; readonly stateMutation: "none" };
      readonly permissionPolicy?: PermissionPolicyReference;
    })
  | (OperationDescriptorBase & {
      readonly classification: {
        readonly kind: "COMPUTE";
        readonly stateMutation: "none";
        readonly mayBeResourceIntensive: true;
      };
      readonly permissionPolicy?: PermissionPolicyReference;
    })
  | (OperationDescriptorBase & {
      readonly classification: {
        readonly kind: "MODIFY";
        readonly stateMutation: "may_change";
        readonly permissionPolicyRequired: true;
      };
      readonly permissionPolicy: PermissionPolicyReference;
    })
  | (OperationDescriptorBase & {
      readonly classification: {
        readonly kind: "EXPORT_EXTERNAL";
        readonly externalEffects: "may_export_or_trigger";
        readonly permissionPolicyRequired: true;
      };
      readonly permissionPolicy: PermissionPolicyReference;
      readonly approval: { readonly required: true; readonly reason: string };
    });

/** @deprecated Use TypeScriptValueAdapter alongside a PortableSchema. */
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
