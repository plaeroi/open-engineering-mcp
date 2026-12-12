import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { serveApprovalFrames } from "../src/adapters/ipc/windows-approval-channel.ts";
import { openOwnedSecurityStore } from "../src/adapters/storage/owned-security-store.ts";
import { SqliteSecurityStore } from "../src/adapters/storage/sqlite-security-store.ts";
import { ApprovalService, type ApprovalBinding } from "../src/core/approval/approval-service.ts";

test("reopens a file-backed security store without replaying or losing execution state", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }

  const directory = await mkdtemp(join(tmpdir(), "engineering-mcp-sqlite-"));
  const filename = join(directory, "security.sqlite");
  let database: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  t.after(async () => {
    database?.close();
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      await rm(filename + suffix, { force: true });
    }
    await rmdir(directory);
  });

  const binding: ApprovalBinding = {
    principalId: "process",
    connectorId: "solver",
    registrationId: "registration",
    operationId: "solve",
    policyVersion: "1",
    keyId: "test",
    digest: "test-digest",
  };
  let now = 5_000;
  database = new sqlite.DatabaseSync(filename);
  const store = new SqliteSecurityStore(database, () => now);
  assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(database.prepare("PRAGMA synchronous").get()?.synchronous, 2);

  const approvals = new ApprovalService(store, 1_000);
  const completed = approvals.request(binding);
  assert.ok(approvals.decide(completed.id, completed.revision, "approved"));
  assert.ok(store.startExecution("finished", binding, completed.id));
  store.finishExecution("finished", "completed");

  const unresolved = approvals.request(binding);
  assert.ok(approvals.decide(unresolved.id, unresolved.revision, "approved"));
  assert.ok(store.startExecution("unfinished", binding, unresolved.id));

  const pending = approvals.request(binding);
  assert.deepEqual(approvals.listPending(), [
    {
      id: pending.id,
      connectorId: binding.connectorId,
      operationId: binding.operationId,
      expiresAt: pending.expiresAt,
      revision: 0,
      state: "pending",
    },
  ]);
  assert.deepEqual(approvals.listPending(pending.id), []);
  assert.deepEqual(approvals.inspect(pending.id), approvals.listPending()[0]);

  const approved = approvals.request(binding);
  assert.ok(approvals.decide(approved.id, approved.revision, "approved"));

  database.close();
  database = undefined;
  now += 1;

  database = new sqlite.DatabaseSync(filename);
  const reopened = new SqliteSecurityStore(database, () => now);
  const approvalState = database.prepare("SELECT state FROM approvals WHERE id = ?");
  const executionOutcome = database.prepare("SELECT outcome FROM executions WHERE id = ?");
  assert.equal(approvalState.get(completed.id)?.state, "consumed");
  assert.equal(approvalState.get(unresolved.id)?.state, "consumed");
  assert.equal(approvalState.get(pending.id)?.state, "cancelled");
  assert.equal(approvalState.get(approved.id)?.state, "cancelled");
  assert.equal(executionOutcome.get("finished")?.outcome, "completed");
  assert.equal(executionOutcome.get("unfinished")?.outcome, "unknown");
  assert.equal(reopened.startExecution("replay", binding, unresolved.id), false);
  assert.equal(executionOutcome.get("replay"), undefined);
  const auditEvent = database.prepare(
    "SELECT count(*) AS count FROM audit_outbox WHERE subject = ? AND event = ?",
  );
  assert.equal(auditEvent.get("unfinished", "execution_unknown")?.count, 1);
  assert.equal(auditEvent.get(pending.id, "approval_cancelled")?.count, 1);

  now -= 1;
  assert.throws(
    () => reopened.startExecution("clock-rollback", binding, undefined),
    /clock moved backwards/,
  );
  assert.equal(executionOutcome.get("clock-rollback"), undefined);
});

test(
  "excludes a competing server and recovers after the owner is killed",
  { timeout: 15_000 },
  async (t) => {
    const sqlite = process.getBuiltinModule?.("node:sqlite") as
      typeof import("node:sqlite") | undefined;
    if (!sqlite) {
      t.skip("This runtime does not provide the SQLite integration test driver.");
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), "engineering-mcp-crash-"));
    const binding: ApprovalBinding = {
      principalId: "process",
      connectorId: "solver",
      registrationId: "registration",
      operationId: "solve",
      policyVersion: "1",
      keyId: "test",
      digest: "test-digest",
    };
    const worker = [
      'import { DatabaseSync } from "node:sqlite";',
      'import { openOwnedSecurityStore } from "./src/adapters/storage/owned-security-store.ts";',
      "const { store } = openOwnedSecurityStore(process.argv[1], (file) => new DatabaseSync(file));",
      'if (process.argv[2] !== "owner") process.exit(0);',
      "const binding = " + JSON.stringify(binding) + ";",
      'for (const id of ["pending", "approved", "consumed"]) store.createApproval(id, binding, 60_000);',
      'if (!store.decideApproval("approved", 0, "approved") || !store.decideApproval("consumed", 0, "approved") || !store.startExecution("interrupted", binding, "consumed")) process.exit(2);',
      'console.log("ready");',
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const launch = (mode: string) =>
      spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", worker, directory, mode],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
    const owner = launch("owner");
    const ownerClosed = once(owner, "close");
    t.after(async () => {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await ownerClosed;
      for (const name of ["ownership.sqlite", "security.sqlite"]) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          await rm(join(directory, name + suffix), { force: true });
        }
      }
      await rmdir(directory);
    });

    const chunks: Buffer[] = [];
    for await (const chunk of owner.stdout) {
      chunks.push(chunk);
      if (Buffer.concat(chunks).toString().includes("ready")) break;
    }
    assert.match(Buffer.concat(chunks).toString(), /ready/);
    const competitor = launch("competitor");
    const competitorClosed = once(competitor, "close");
    const errors: Buffer[] = [];
    for await (const chunk of competitor.stderr) errors.push(chunk);
    assert.equal((await competitorClosed)[0], 1);
    assert.match(Buffer.concat(errors).toString(), /database is locked/i);

    assert.equal(owner.kill("SIGKILL"), true);
    await ownerClosed;
    const database = (file: string) => new sqlite.DatabaseSync(file);
    const recovered = openOwnedSecurityStore(directory, database);
    try {
      assert.equal(recovered.store.getApprovalSummary("pending")?.state, "cancelled");
      assert.equal(recovered.store.getApprovalSummary("approved")?.state, "cancelled");
      assert.equal(recovered.store.getApprovalSummary("consumed")?.state, "consumed");
      assert.equal(recovered.store.startExecution("replay", binding, "consumed"), false);
      const data = database(join(directory, "security.sqlite"));
      try {
        assert.equal(
          data.prepare("SELECT outcome FROM executions WHERE id = 'interrupted'").get()?.outcome,
          "unknown",
        );
        assert.equal(
          data.prepare("SELECT count(*) AS count FROM executions WHERE id = 'replay'").get()?.count,
          0,
        );
      } finally {
        data.close();
      }
    } finally {
      recovered.close();
    }
  },
);

test("routes bounded approval frames to the SQLite service without exposing binding data", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const database = new sqlite.DatabaseSync(":memory:");
  t.after(() => database.close());
  const store = new SqliteSecurityStore(database, () => 1_000);
  const service = new ApprovalService(store, 2_000);
  const binding: ApprovalBinding = {
    principalId: "private-principal",
    connectorId: "solver",
    registrationId: "private-registration",
    operationId: "solve",
    policyVersion: "1",
    keyId: "test",
    digest: "private-digest",
  };
  const { id, revision } = service.request(binding);
  function frame(request: unknown) {
    const bytes = Buffer.from(JSON.stringify(request));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length);
    return Buffer.concat([header, bytes]);
  }

  const requests = Buffer.concat([
    frame({ action: "list" }),
    frame({ action: "get", id }),
    frame({ action: "decide", id, revision: revision + 1, decision: "approved" }),
    frame({ action: "decide", id, revision, decision: "approved" }),
    frame({ action: "decide", id, revision, decision: "rejected" }),
    frame({ action: "get", id }),
    frame({ action: "decide", id, revision, decision: "approved", rawInput: "unexpected" }),
  ]);
  const received: Record<string, unknown>[] = [];
  const output = new Writable({
    write(bytes: Buffer, _encoding, done) {
      assert.equal(bytes.readUInt32LE(), bytes.length - 4);
      const body = bytes.subarray(4).toString();
      assert.doesNotMatch(body, /private-principal|private-registration|private-digest|rawInput/);
      received.push(JSON.parse(body));
      done();
    },
  });
  await serveApprovalFrames(
    Readable.from([requests.subarray(0, 2), requests.subarray(2, 13), requests.subarray(13)]),
    output,
    service,
  );
  const pending = {
    id,
    connectorId: "solver",
    operationId: "solve",
    expiresAt: 3_000,
    revision,
    state: "pending",
  };
  assert.deepEqual(received, [
    { ok: true, approvals: [pending] },
    { ok: true, approval: pending },
    { ok: true, changed: false },
    { ok: true, changed: true },
    { ok: true, changed: false },
    { ok: true, approval: { ...pending, revision: revision + 1, state: "approved" } },
    { ok: false, error: "invalid_request" },
  ]);
  assert.ok(store.startExecution("approved-dispatch", binding, id));
  assert.equal(store.startExecution("replay", binding, id), false);

  const oversized = Buffer.alloc(4);
  oversized.writeUInt32LE(16 * 1024 + 1);
  await assert.rejects(
    serveApprovalFrames(Readable.from([oversized]), output, service),
    /frame size/,
  );
  await assert.rejects(
    serveApprovalFrames(Readable.from([frame({ action: "list" }).subarray(0, 5)]), output, service),
    /ended early/,
  );
});

test("approval record capacity fails closed without deleting consumed history", (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const database = new sqlite.DatabaseSync(":memory:");
  t.after(() => database.close());
  const store = new SqliteSecurityStore(database, () => 1_000, 1);
  const service = new ApprovalService(store, 2_000);
  const binding: ApprovalBinding = {
    principalId: "process",
    connectorId: "solver",
    registrationId: "generation",
    operationId: "solve",
    policyVersion: "1",
    keyId: "test",
    digest: "digest",
  };
  const first = service.request(binding);
  assert.ok(service.decide(first.id, first.revision, "approved"));
  assert.ok(store.startExecution("execution", binding, first.id));
  assert.throws(() => service.request(binding), /record limit/);
  assert.equal(service.inspect(first.id)?.state, "consumed");
  assert.equal(database.prepare("SELECT count(*) AS count FROM approvals").get()?.count, 1);
  assert.equal(
    database
      .prepare("SELECT count(*) AS count FROM audit_outbox WHERE event = 'approval_pending'")
      .get()?.count,
    1,
  );
  assert.equal(store.startExecution("replay", binding, first.id), false);
});

test("audit delivery retries an unacknowledged event and never reuses its ID", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const database = new sqlite.DatabaseSync(":memory:");
  t.after(() => database.close());
  const store = new SqliteSecurityStore(database, () => 1_000);
  assert.ok(
    store.startExecution(
      "first",
      {
        principalId: "test",
        connectorId: "test",
        registrationId: "test",
        operationId: "test",
        policyVersion: "1",
        keyId: "test",
        digest: "test",
      },
      undefined,
    ),
  );
  let failedId: number | undefined;
  await assert.rejects(
    store.deliverAuditBatch(async ({ id }) => {
      failedId = id;
      throw new Error("delivery failed");
    }),
    /delivery failed/,
  );
  const delivered: number[] = [];
  const publish = async ({ id }: { id: number }) => {
    delivered.push(id);
  };
  assert.equal(await store.deliverAuditBatch(publish), 1);
  assert.deepEqual(delivered, [failedId]);
  assert.equal(await store.deliverAuditBatch(publish), 0);
  store.finishExecution("first", "completed");
  assert.equal(await store.deliverAuditBatch(publish), 1);
  assert.ok(delivered[1]! > delivered[0]!);
  assert.equal(
    database.prepare("SELECT outcome FROM executions WHERE id = 'first'").get()?.outcome,
    "completed",
  );
});

test("upgrades the version-one audit queue and preserves event IDs through recovery", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const database = new sqlite.DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(
    "CREATE TABLE security_clock (id INTEGER PRIMARY KEY CHECK (id = 1), last_ms INTEGER NOT NULL);" +
      "CREATE TABLE approvals (id TEXT PRIMARY KEY, binding TEXT NOT NULL, expires_at INTEGER NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL);" +
      "CREATE TABLE executions (id TEXT PRIMARY KEY, approval_id TEXT REFERENCES approvals(id), outcome TEXT NOT NULL);" +
      "CREATE TABLE audit_outbox (id INTEGER PRIMARY KEY, subject TEXT NOT NULL, event TEXT NOT NULL, at_ms INTEGER NOT NULL);" +
      "INSERT INTO executions (id, outcome) VALUES ('interrupted', 'started');" +
      "INSERT INTO audit_outbox VALUES (41, 'interrupted', 'execution_started', 100);" +
      "PRAGMA user_version = 1;",
  );
  const store = new SqliteSecurityStore(database, () => 200);
  const received: { id: number; subject: string; event: string; atMs: number }[] = [];
  assert.equal(
    await store.deliverAuditBatch(async (event) => {
      received.push(event);
    }),
    2,
  );
  assert.deepEqual(received, [
    { id: 41, subject: "interrupted", event: "execution_started", atMs: 100 },
    { id: 42, subject: "interrupted", event: "execution_unknown", atMs: 200 },
  ]);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 3);
  assert.equal(database.prepare("SELECT outcome FROM executions").get()?.outcome, "unknown");
  assert.equal(await store.deliverAuditBatch(async () => assert.fail("Duplicate event")), 0);
});

test("execution journal capacity preserves approval and permits terminal recording", (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const db = new sqlite.DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new SqliteSecurityStore(db, () => 1000, 10, 1);
  const service = new ApprovalService(store, 1000);
  const binding: ApprovalBinding = {
    principalId: "process",
    connectorId: "solver",
    registrationId: "generation",
    operationId: "read",
    policyVersion: "1",
    keyId: "test",
    digest: "digest",
  };
  assert.ok(store.startExecution("first", binding, undefined));
  const request = service.request(binding);
  assert.ok(service.decide(request.id, 0, "approved"));
  assert.equal(store.startExecution("blocked", binding, request.id), false);
  assert.equal(service.inspect(request.id)?.state, "approved");
  store.finishExecution("first", "completed");
  assert.equal(
    db.prepare("SELECT outcome FROM executions WHERE id = 'first'").get()?.outcome,
    "completed",
  );
  assert.equal(store.startExecution("still-full", binding, request.id), false);
  assert.equal(db.prepare("SELECT count(*) AS count FROM executions").get()?.count, 1);
});

test("a full audit queue rolls back approval decisions until archival frees capacity", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("SQLite is unavailable.");
    return;
  }
  const db = new sqlite.DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new SqliteSecurityStore(db, () => 1000, 10, 10, 1);
  const service = new ApprovalService(store, 1000);
  const record = service.request({
    principalId: "local",
    connectorId: "reference",
    registrationId: "generation",
    operationId: "read",
    policyVersion: "1",
    keyId: "test",
    digest: "digest",
  });
  assert.throws(() => service.decide(record.id, 0, "approved"), /queue capacity/);
  assert.equal(service.inspect(record.id)?.state, "pending");
  assert.equal(await store.deliverAuditBatch(async () => {}), 1);
  assert.equal(service.decide(record.id, 0, "approved"), true);
});
