export type ConnectorError =
  | {
      readonly kind: "validation_failure";
      readonly code: "VALIDATION_FAILED" | "INPUT_VALIDATION_FAILED" | "OUTPUT_VALIDATION_FAILED";
      readonly description: string;
    }
  | {
      readonly kind: "connector_not_found";
      readonly code: "CONNECTOR_NOT_FOUND";
      readonly description: string;
    }
  | {
      readonly kind: "connector_unavailable";
      readonly code: "CONNECTOR_UNAVAILABLE";
      readonly description: string;
    }
  | {
      readonly kind: "operation_not_found";
      readonly code: "OPERATION_NOT_FOUND";
      readonly description: string;
    }
  | {
      readonly kind: "permission_denied";
      readonly code: "PERMISSION_DENIED";
      readonly description: string;
    }
  | {
      readonly kind: "approval_required";
      readonly code: "APPROVAL_REQUIRED";
      readonly description: string;
    }
  | {
      readonly kind: "application_unavailable";
      readonly code: "APPLICATION_UNAVAILABLE";
      readonly description: string;
    }
  | {
      readonly kind: "execution_timeout";
      readonly code: "EXECUTION_TIMEOUT";
      readonly description: string;
      readonly termination?: "not_started" | "unconfirmed";
    }
  | {
      readonly kind: "execution_cancelled";
      readonly code: "EXECUTION_CANCELLED";
      readonly description: string;
      readonly termination: "not_started" | "unconfirmed";
    }
  | {
      readonly kind: "internal_connector_failure";
      readonly code: "INTERNAL_CONNECTOR_FAILURE" | "EXECUTION_FAILED";
      readonly description: string;
    };

export type ConnectorResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly error: ConnectorError };

export function connectorSuccess<Value>(value: Value): ConnectorResult<Value> {
  return { ok: true, value };
}

export function connectorFailure(error: ConnectorError): ConnectorResult<never> {
  return { ok: false, error };
}
