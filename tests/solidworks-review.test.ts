import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { SqliteSecurityStore } from "../src/adapters/storage/sqlite-security-store.ts";
import { serveApprovalFrames } from "../src/adapters/ipc/windows-approval-channel.ts";
import { ApprovalService } from "../src/core/approval/approval-service.ts";
import { connectorSuccess } from "../src/core/contracts/result.ts";
import { createPortableSchema, JSON_SCHEMA_DIALECT } from "../src/core/contracts/schema.ts";
import {
  ConnectorRegistry,
  createManagedConnector,
} from "../src/core/registry/connector-registry.ts";
import { createLocalExecutionGateway } from "../src/core/runtime/execution-gateway.ts";
import { createInternalExecutionRuntime } from "../src/core/runtime/internal-execution-runner.ts";
import {
  createSolidWorksDocumentInputSchema,
  formatSolidWorksApprovalReview,
  solidWorksDocumentInput,
  type SolidWorksDocumentMode,
} from "../src/connectors/solidworks-document-review.ts";

const cases = [
  ["active-document", "read title and type"],
  ["part-configurations", "read configuration count and active name"],
  ["part-units", "read length unit code and name"],
] as const;

for (const [mode, action] of cases) {
  test(`SOLIDWORKS ${mode} review survives CLI inspection and binds title and document`, async () => {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(":memory:");
    const store = new SqliteSecurityStore(db, () => 1000);
    const approvals = new ApprovalService(store, 300000);
    const operation = {
      id: mode,
      name: "Read metadata",
      description: "Test-only read handler",
      classification: { kind: "READ", stateMutation: "none" } as const,
      approval: { required: true, reason: "Review document read" },
      inputSchema: createSolidWorksDocumentInputSchema(mode),
      outputSchema: createPortableSchema({
        revision: "1.0.0",
        direction: "output",
        document: {
          $schema: JSON_SCHEMA_DIALECT,
          $id: "urn:test:review:" + mode,
          type: "object",
          additionalProperties: false,
        },
      }),
    };
    const connector = createManagedConnector(
      {
        identity: {
          id: "review-test",
          name: "Review test",
          description: "No application is called",
          version: "1.0.0",
          applicationName: "Fixture",
          implementationVersion: "1.0.0",
        },
        operations: [operation],
        getStatus: () => ({ state: "ready" }),
      },
      { initialize: async () => connectorSuccess(undefined), dispose: async () => {} },
    );
    const registry = new ConnectorRegistry();
    registry.registerConnector(connector);
    let calls = 0;
    const { executeGoverned } = createInternalExecutionRuntime(
      registry,
      new Map([
        [
          connector,
          new Map([
            [
              mode,
              async () => {
                calls++;
                return connectorSuccess({});
              },
            ],
          ]),
        ],
      ]),
    );
    const gateway = createLocalExecutionGateway({
      registry,
      executeGoverned,
      store,
      principal: () => "reviewer",
      resolveResources: () => ["document-slot"],
      grants: [
        {
          principalId: "reviewer",
          connectorId: "review-test",
          operationId: mode,
          resourceIds: ["document-slot"],
        },
      ],
      describeApproval: ({ input }) =>
        formatSolidWorksApprovalReview(mode, solidWorksDocumentInput.parse(input).documentTitle),
      policy: () => ({ version: "1", approvalRequired: true }),
      approvalTtlMs: 300000,
      limits: { global: 1, principal: 1, connector: 1, operation: 1 },
    });
    try {
      const request = {
        requestId: "review",
        connectorId: "review-test",
        operationId: mode,
        input: { documentToken: "a".repeat(64), documentTitle: "nose.SLDPRT" },
      };
      const pending = await gateway.execute(request);
      if (pending.kind !== "not_executed" || pending.reason !== "approval_required")
        assert.fail("Expected approval");
      const review = `Read-only SOLIDWORKS: ${action}; document "nose.SLDPRT".`;
      assert.equal(approvals.inspect(pending.approvalId)?.review, review);
      const other = await gateway.execute({
        ...request,
        input: { documentToken: "b".repeat(64), documentTitle: "fuselage.SLDPRT" },
      });
      assert.equal(other.kind, "not_executed");
      assert.equal(
        approvals.inspect(pending.approvalId)?.review,
        review,
        "another request must not replace the review",
      );
      const body = Buffer.from(JSON.stringify({ action: "get", id: pending.approvalId }));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      let reply: any;
      await serveApprovalFrames(
        Readable.from([Buffer.concat([header, body])]),
        new Writable({
          write(bytes: Buffer, _encoding, done) {
            reply = JSON.parse(bytes.subarray(4).toString());
            done();
          },
        }),
        approvals,
      );
      assert.equal(reply.approval.review, review);
      assert.equal(reply.approval.state, "pending");
      assert.doesNotMatch(JSON.stringify(reply), /a{64}|documentToken|digest/);
      assert.equal(calls, 0);
      assert.ok(approvals.decide(pending.approvalId, 0, "approved"));
      for (const input of [
        { ...request.input, documentTitle: "fuselage.SLDPRT" },
        { ...request.input, documentToken: "b".repeat(64) },
        { documentToken: request.input.documentToken },
      ]) {
        assert.equal(
          (await gateway.execute({ ...request, input, approvalId: pending.approvalId })).kind,
          "not_executed",
        );
        assert.equal(calls, 0);
        assert.equal(approvals.inspect(pending.approvalId)?.state, "approved");
      }
      assert.equal(
        (await gateway.execute({ ...request, approvalId: pending.approvalId })).kind,
        "completed",
      );
      assert.equal(
        (await gateway.execute({ ...request, approvalId: pending.approvalId })).kind,
        "not_executed",
      );
      assert.equal(calls, 1);
      assert.doesNotMatch(
        JSON.stringify(db.prepare("SELECT * FROM audit_outbox").all()),
        /nose|fuselage/,
      );
    } finally {
      await gateway.close();
      db.close();
    }
  });
}

test("approval titles escape terminal controls, quotes, backslashes, and bidi characters", () => {
  const title = 'nose"\\\n\x1b[31m\u202e\u0007\u{1f680}.SLDPRT';
  const review = formatSolidWorksApprovalReview("active-document", title);
  assert.match(review, /\\n/);
  assert.match(review, /\\u001b/);
  assert.match(review, /\\u202e/);
  assert.match(review, /\\ud83d\\ude80/);
  assert.match(review, /\\"/);
  assert.doesNotMatch(review, /[^ -~]/);
  assert.ok(review.length <= 200);
});

test("long approval titles stay bounded with explicit truncation and complete escapes", () => {
  for (const [mode] of cases) {
    const review = formatSolidWorksApprovalReview(
      mode as SolidWorksDocumentMode,
      "\u{1f680}".repeat(256),
    );
    assert.ok(review.length <= 200);
    assert.doesNotMatch(review, /[^ -~]/);
    assert.match(review, /\.\.\."\.$/);
    const label = review.slice(review.indexOf('document "') + 9, -1);
    assert.doesNotThrow(() => JSON.parse(label), "truncation must not split an escaped character");
  }
});
