import { randomUUID } from "node:crypto";

export interface ApprovalBinding {
  readonly principalId: string;
  readonly connectorId: string;
  readonly registrationId: string;
  readonly operationId: string;
  readonly policyVersion: string;
  readonly keyId: string;
  readonly digest: string;
}

export type ApprovalState =
  "pending" | "approved" | "rejected" | "expired" | "cancelled" | "consumed";

export interface ApprovalRecord {
  readonly id: string;
  readonly binding: ApprovalBinding;
  readonly expiresAt: number;
  readonly revision: number;
  readonly state: ApprovalState;
}

export interface ApprovalSummary {
  readonly id: string;
  readonly connectorId: string;
  readonly operationId: string;
  readonly expiresAt: number;
  readonly revision: number;
  readonly state: ApprovalState;
  readonly review?: string;
}

/** Mutations must serialize and persist their audit events in the same transaction. */
export interface ApprovalStore {
  listPendingApprovals(afterId?: string): readonly ApprovalSummary[];
  getApprovalSummary(id: string): ApprovalSummary | undefined;
  createApproval(
    id: string,
    binding: ApprovalBinding,
    ttlMs: number,
    review?: string,
  ): ApprovalRecord;
  decideApproval(id: string, revision: number, decision: "approved" | "rejected"): boolean;
}

export class ApprovalService {
  constructor(
    private readonly store: ApprovalStore,
    private readonly ttlMs: number,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError("Invalid approval TTL.");
  }

  listPending(afterId?: string): readonly ApprovalSummary[] {
    return this.store.listPendingApprovals(afterId);
  }

  inspect(id: string): ApprovalSummary | undefined {
    return this.store.getApprovalSummary(id);
  }

  request(binding: ApprovalBinding, review?: string): ApprovalRecord {
    return this.store.createApproval(randomUUID(), binding, this.ttlMs, review);
  }

  decide(id: string, revision: number, decision: "approved" | "rejected"): boolean {
    return this.store.decideApproval(id, revision, decision);
  }
}
