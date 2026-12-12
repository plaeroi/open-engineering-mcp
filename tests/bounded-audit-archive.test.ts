import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBoundedAuditArchive } from "../src/adapters/storage/bounded-audit-archive.ts";
import { SqliteSecurityStore } from "../src/adapters/storage/sqlite-security-store.ts";
import { ApprovalService } from "../src/core/approval/approval-service.ts";

const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

test("archive budget stops admission, preserves history, and retries delivery after a larger budget", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "engineering-archive-budget-"));
  const filename = join(directory, "audit.sqlite");
  let db = new sqlite.DatabaseSync(filename);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const budget = 1024 * 1024;
  const archive = createBoundedAuditArchive(db, budget);
  const first = { id: 1, subject: "original", event: "retained", atMs: 1000 };
  archive.publish(first);
  archive.publish(first);
  let next = 2;
  while (true) {
    try {
      archive.assertAdmission();
    } catch {
      break;
    }
    archive.publish({ id: next++, subject: "x".repeat(12000), event: "fill", atMs: 1000 });
    assert.ok(next < 200, "budget must reject admission before unbounded growth");
  }
  assert.throws(() => archive.assertAdmission(), /capacity/);
  let blocked;
  for (let attempt = 0; attempt < 32; attempt++) {
    const event = { id: next++, subject: "x".repeat(12000), event: "fill", atMs: 1000 };
    try {
      archive.publish(event);
    } catch {
      blocked = event;
      break;
    }
  }
  assert.ok(blocked, "SQLite must enforce the hard page limit");
  const pages = Number(db.prepare("PRAGMA page_count").get()?.page_count);
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  assert.ok(pages * pageSize <= budget);
  assert.equal(
    db.prepare("SELECT subject FROM audit_events WHERE id = 1").get()?.subject,
    "original",
  );
  const count = db.prepare("SELECT count(*) AS count FROM audit_events").get()?.count;
  db.close();
  db = new sqlite.DatabaseSync(filename);
  assert.throws(() => createBoundedAuditArchive(db, 100), /budget/);
  const reopened = createBoundedAuditArchive(db, 2 * budget);
  reopened.assertAdmission();
  reopened.publish(blocked);
  reopened.publish(blocked);
  assert.equal(
    db.prepare("SELECT count(*) AS count FROM audit_events").get()?.count,
    Number(count) + 1,
  );
  assert.throws(() => reopened.publish({ ...first, event: "tampered" }), /conflicts/);
  assert.throws(() => reopened.assertAdmission(), /capacity/);
});

test("archive admission denial preserves approval and permits terminal execution evidence", () => {
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    const store = new SqliteSecurityStore(db, () => 1000);
    const service = new ApprovalService(store, 10000);
    const binding = {
      principalId: "local",
      connectorId: "example",
      registrationId: "one",
      operationId: "read",
      policyVersion: "1",
      keyId: "key",
      digest: "digest",
    };
    const running = service.request(binding);
    assert.ok(service.decide(running.id, 0, "approved"));
    assert.ok(store.startExecution("running", binding, running.id));
    const waiting = service.request(binding);
    assert.ok(service.decide(waiting.id, 0, "approved"));
    store.setAdmissionGuard(() => {
      throw new Error("Archive capacity unavailable");
    });
    assert.throws(() => service.request(binding), /capacity/);
    assert.throws(() => store.startExecution("blocked", binding, waiting.id), /capacity/);
    assert.equal(service.inspect(waiting.id)?.state, "approved");
    assert.equal(db.prepare("SELECT count(*) AS count FROM executions").get()?.count, 1);
    store.finishExecution("running", "completed");
    assert.equal(
      db.prepare("SELECT outcome FROM executions WHERE id = 'running'").get()?.outcome,
      "completed",
    );
  } finally {
    db.close();
  }
});
