import type {
  ApprovalBinding,
  ApprovalRecord,
  ApprovalSummary,
} from "../../core/approval/approval-service.js";
import type { ExecutionSecurityStore } from "../../core/runtime/execution-gateway.js";

export interface AuditOutboxEvent {
  readonly id: number;
  readonly subject: string;
  readonly event: string;
  readonly atMs: number;
}

type SqlValue = string | number;

interface Statement {
  all(...values: SqlValue[]): Record<string, unknown>[];
  run(...values: SqlValue[]): { changes: number | bigint };
  get(...values: SqlValue[]): Record<string, unknown> | undefined;
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
}

/** The host must own this database exclusively before constructing the store. */
export class SqliteSecurityStore implements ExecutionSecurityStore {
  private admissionGuard: () => void = () => {};
  setAdmissionGuard(guard: () => void) {
    this.admissionGuard = guard;
  }
  constructor(
    private readonly db: Database,
    private readonly clock = Date.now,
    private readonly maxApprovalRecords = 10_000,
    private readonly maxExecutionRecords = 100_000,
    private readonly maxQueuedAuditEvents = 100_000,
  ) {
    if (!Number.isSafeInteger(maxApprovalRecords) || maxApprovalRecords < 1) {
      throw new RangeError("Approval record limit must be a positive integer.");
    }
    if (!Number.isSafeInteger(maxExecutionRecords) || maxExecutionRecords < 1) {
      throw new RangeError("Execution record limit must be a positive integer.");
    }
    if (!Number.isSafeInteger(maxQueuedAuditEvents) || maxQueuedAuditEvents < 1) {
      throw new RangeError("Audit queue limit must be a positive integer.");
    }
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000;",
    );
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
      throw new Error("SQLite integrity check failed.");
    }

    this.transaction(() => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) {
        db.exec(
          "CREATE TABLE security_clock (id INTEGER PRIMARY KEY CHECK (id = 1), last_ms INTEGER NOT NULL);" +
            "CREATE TABLE approvals (id TEXT PRIMARY KEY, binding TEXT NOT NULL, expires_at INTEGER NOT NULL, " +
            "revision INTEGER NOT NULL, state TEXT NOT NULL, review TEXT);" +
            "CREATE TABLE executions (id TEXT PRIMARY KEY, approval_id TEXT REFERENCES approvals(id), outcome TEXT NOT NULL);" +
            "CREATE TABLE audit_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, event TEXT NOT NULL, at_ms INTEGER NOT NULL);" +
            "CREATE INDEX approvals_pending ON approvals (state, id); PRAGMA user_version = 3;",
        );
      } else if (version === 1) {
        db.exec(
          "ALTER TABLE audit_outbox RENAME TO audit_outbox_v1;" +
            "CREATE TABLE audit_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, event TEXT NOT NULL, at_ms INTEGER NOT NULL);" +
            "INSERT INTO audit_outbox SELECT id, subject, event, at_ms FROM audit_outbox_v1;" +
            "DROP TABLE audit_outbox_v1; ALTER TABLE approvals ADD COLUMN review TEXT; PRAGMA user_version = 3;",
        );
      } else if (version === 2) {
        db.exec("ALTER TABLE approvals ADD COLUMN review TEXT; PRAGMA user_version = 3;");
      } else if (version !== 3) {
        throw new Error("Unsupported SQLite security schema.");
      }
      const now = this.timestamp();
      db.prepare(
        "INSERT INTO audit_outbox (subject, event, at_ms) SELECT id, 'approval_cancelled', ? FROM approvals WHERE state IN ('pending', 'approved')",
      ).run(now);
      db.exec(
        "UPDATE approvals SET state = 'cancelled', revision = revision + 1 WHERE state IN ('pending', 'approved')",
      );
      db.prepare(
        "INSERT INTO audit_outbox (subject, event, at_ms) SELECT id, 'execution_unknown', ? FROM executions WHERE outcome = 'started'",
      ).run(now);
      db.exec("UPDATE executions SET outcome = 'unknown' WHERE outcome = 'started'");
    });
  }

  async deliverAuditBatch(publish: (event: AuditOutboxEvent) => Promise<void>): Promise<number> {
    const rows = this.db
      .prepare("SELECT id, subject, event, at_ms FROM audit_outbox ORDER BY id LIMIT 50")
      .all();
    for (const row of rows) {
      const { id, subject, event, at_ms: atMs } = row;
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        typeof subject !== "string" ||
        typeof event !== "string" ||
        typeof atMs !== "number" ||
        !Number.isSafeInteger(atMs)
      )
        throw new Error("Invalid audit outbox event.");

      await publish({ id, subject, event, atMs });
      this.db.prepare("DELETE FROM audit_outbox WHERE id = ?").run(id);
    }
    return rows.length;
  }

  listPendingApprovals(afterId = ""): readonly ApprovalSummary[] {
    return this.transaction(() => {
      const now = this.timestamp();
      return this.db
        .prepare(
          "SELECT id, binding, expires_at, revision, state FROM approvals WHERE state = 'pending' AND expires_at > ? AND id > ? ORDER BY id LIMIT 50",
        )
        .all(now, afterId)
        .map((row) => this.toSummary(row));
    });
  }

  getApprovalSummary(id: string): ApprovalSummary | undefined {
    return this.transaction(() => {
      this.expire(id, this.timestamp());
      const row = this.db
        .prepare(
          "SELECT id, binding, expires_at, revision, state, review FROM approvals WHERE id = ?",
        )
        .get(id);
      return row && this.toSummary(row);
    });
  }

  private toSummary(row: Record<string, unknown>): ApprovalSummary {
    const { id, binding, expires_at: expiresAt, revision, state } = row;
    if (
      typeof id !== "string" ||
      typeof binding !== "string" ||
      typeof expiresAt !== "number" ||
      typeof revision !== "number" ||
      (state !== "pending" &&
        state !== "approved" &&
        state !== "rejected" &&
        state !== "expired" &&
        state !== "cancelled" &&
        state !== "consumed")
    )
      throw new Error("Invalid stored approval.");

    const fields: unknown = JSON.parse(binding);
    if (!Array.isArray(fields) || typeof fields[1] !== "string" || typeof fields[3] !== "string") {
      throw new Error("Invalid stored approval binding.");
    }
    return {
      id,
      connectorId: fields[1],
      operationId: fields[3],
      expiresAt,
      revision,
      state,
      ...(typeof row.review === "string" ? { review: row.review } : {}),
    };
  }

  createApproval(
    id: string,
    binding: ApprovalBinding,
    ttlMs: number,
    review?: string,
  ): ApprovalRecord {
    if (
      review !== undefined &&
      (review.length === 0 || review.length > 200 || /[^ -~]/.test(review))
    ) {
      throw new Error("Invalid approval review text.");
    }
    return this.transaction(() => {
      const now = this.timestamp();
      this.admissionGuard();
      const count = this.db.prepare("SELECT count(*) AS count FROM approvals").get()?.count;
      if (typeof count !== "number" || count >= this.maxApprovalRecords) {
        throw new Error("The approval record limit has been reached.");
      }
      const expiresAt = now + ttlMs;
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error("Invalid expiry.");
      this.db
        .prepare(
          "INSERT INTO approvals (id, binding, expires_at, revision, state, review) VALUES (?, ?, ?, 0, 'pending', NULLIF(?, ''))",
        )
        .run(id, this.bindingKey(binding), expiresAt, review ?? "");
      this.audit(id, "approval_pending", now);
      return { id, binding, expiresAt, revision: 0, state: "pending" };
    });
  }

  decideApproval(id: string, revision: number, decision: "approved" | "rejected"): boolean {
    if (decision !== "approved" && decision !== "rejected") return false;
    return this.transaction(() => {
      const now = this.timestamp();
      if (this.expire(id, now)) return false;
      const changed = this.db
        .prepare(
          "UPDATE approvals SET state = ?, revision = revision + 1 WHERE id = ? AND revision = ? AND state = 'pending'",
        )
        .run(decision, id, revision);
      if (!changed.changes) return false;
      this.audit(id, "approval_" + decision, now);
      return true;
    });
  }

  startExecution(id: string, binding: ApprovalBinding, approvalId: string | undefined): boolean {
    return this.transaction(() => {
      const now = this.timestamp();
      this.admissionGuard();
      const count = this.db.prepare("SELECT count(*) AS count FROM executions").get()?.count;
      if (typeof count !== "number" || count >= this.maxExecutionRecords) return false;
      if (approvalId !== undefined) {
        if (this.expire(approvalId, now)) return false;
        const changed = this.db
          .prepare(
            "UPDATE approvals SET state = 'consumed', revision = revision + 1 WHERE id = ? AND state = 'approved' AND binding = ?",
          )
          .run(approvalId, this.bindingKey(binding));
        if (!changed.changes) return false;
        this.audit(approvalId, "approval_consumed", now);
        this.db
          .prepare("INSERT INTO executions (id, approval_id, outcome) VALUES (?, ?, 'started')")
          .run(id, approvalId);
      } else {
        this.db.prepare("INSERT INTO executions (id, outcome) VALUES (?, 'started')").run(id);
      }
      this.audit(id, "execution_started", now);
      return true;
    });
  }

  finishExecution(id: string, outcome: "completed" | "failed" | "unknown"): void {
    this.transaction(() => {
      const now = this.timestamp();
      const changed = this.db
        .prepare("UPDATE executions SET outcome = ? WHERE id = ? AND outcome = 'started'")
        .run(outcome, id);
      if (!changed.changes) throw new Error("Execution start record is unavailable.");
      this.audit(id, "execution_" + outcome, now);
    });
  }

  private bindingKey(binding: ApprovalBinding): string {
    return JSON.stringify([
      binding.principalId,
      binding.connectorId,
      binding.registrationId,
      binding.operationId,
      binding.policyVersion,
      binding.keyId,
      binding.digest,
    ]);
  }

  private expire(id: string, now: number): boolean {
    const changed = this.db
      .prepare(
        "UPDATE approvals SET state = 'expired', revision = revision + 1 WHERE id = ? AND expires_at <= ? AND state IN ('pending', 'approved')",
      )
      .run(id, now);
    if (changed.changes) this.audit(id, "approval_expired", now);
    return Boolean(changed.changes);
  }

  private audit(id: string, event: string, now: number): void {
    const count = this.db.prepare("SELECT count(*) AS count FROM audit_outbox").get()?.count;
    if (typeof count !== "number" || count >= this.maxQueuedAuditEvents) {
      throw new Error("The audit queue capacity has been reached.");
    }
    this.db
      .prepare("INSERT INTO audit_outbox (subject, event, at_ms) VALUES (?, ?, ?)")
      .run(id, event, now);
  }

  private timestamp(): number {
    const now = this.clock();
    const previous = this.db
      .prepare("SELECT last_ms FROM security_clock WHERE id = 1")
      .get()?.last_ms;
    if (!Number.isSafeInteger(now) || now < 0 || (typeof previous === "number" && now < previous)) {
      throw new Error("Security store clock moved backwards or is invalid.");
    }
    this.db
      .prepare(
        "INSERT INTO security_clock (id, last_ms) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET last_ms = excluded.last_ms",
      )
      .run(now);
    return now;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
