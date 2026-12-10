import type { OperationDescriptor } from "./capability.js";

export interface ConnectorIdentity {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly applicationName: string;
  readonly applicationVersion?: string;
  readonly implementationVersion: string;
}

export type ConnectorStatus =
  | { readonly state: "uninitialized" }
  | { readonly state: "initializing" }
  | { readonly state: "ready" }
  | { readonly state: "unavailable" }
  | { readonly state: "disposed" };

export interface Connector {
  readonly identity: ConnectorIdentity;
  readonly operations: readonly OperationDescriptor[];
  getStatus(): ConnectorStatus;
}

export interface ConnectorView {
  readonly identity: ConnectorIdentity;
  readonly operations: readonly OperationDescriptor[];
  getStatus(): ConnectorStatus;
}
