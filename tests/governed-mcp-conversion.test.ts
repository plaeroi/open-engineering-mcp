import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { SqliteSecurityStore } from "../src/adapters/storage/sqlite-security-store.ts";
import { ApprovalService } from "../src/core/approval/approval-service.ts";
import { registerLengthConversionTool } from "../src/tools/register-length-conversion.ts";
import { createEngineeringExample } from "./fixtures/engineering-example.ts";

test(
  "MCP conversion submits through the gateway and accepts only the locally approved input",
  { timeout: 10_000 },
  async (t) => {
    const sqlite = process.getBuiltinModule?.("node:sqlite") as
      typeof import("node:sqlite") | undefined;
    if (!sqlite) {
      t.skip("This runtime does not provide the SQLite integration test driver.");
      return;
    }
    const db = new sqlite.DatabaseSync(":memory:");
    const store = new SqliteSecurityStore(db, () => 1_000);
    const approval = new ApprovalService(store, 30_000);
    const { gateway, request, invocationCount } = createEngineeringExample(store);
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output });
    const messages = lines[Symbol.asyncIterator]();
    const connection = serveStdio(
      () => {
        const server = new McpServer({ name: "conversion-test", version: "1.0.0" });
        registerLengthConversionTool(server, gateway, {
          connectorId: request.connectorId,
          operationId: request.operationId,
        });
        return server;
      },
      { transport: new StdioServerTransport(input, output) },
    );
    t.after(async () => {
      lines.close();
      await connection.close();
      input.destroy();
      output.destroy();
      db.close();
    });

    let id = 0;
    async function rpc(method: string, params: object) {
      input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const reply = await messages.next();
      assert.equal(reply.done, false);
      const payload = JSON.parse(reply.value);
      assert.equal(payload.id, id);
      assert.ok(payload.result, JSON.stringify(payload.error));
      return payload.result;
    }

    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "conversion-client", version: "1.0.0" },
    });
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    async function convert(args: object) {
      return (await rpc("tools/call", { name: "convert_length", arguments: args }))
        .structuredContent;
    }

    const pending = await convert(request.input);
    assert.equal(pending.reason, "approval_required");
    assert.equal(invocationCount(), 0);
    assert.ok(approval.decide(pending.approvalId, 0, "approved"));
    const approved = { ...request.input, approvalId: pending.approvalId };
    assert.equal((await convert({ ...approved, millimetres: 12 })).kind, "not_executed");
    const result = await convert(approved);
    assert.equal(result.kind, "completed");
    assert.deepEqual(result.value, { metres: 1.25, unit: "m" });
    assert.equal((await convert(approved)).kind, "not_executed");
    assert.equal(invocationCount(), 1);
  },
);
