import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { startApprovalRuntime } from "../src/approval-runtime.ts";
import assert from "node:assert/strict";
import { mkdtemp, chmod, lstat, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createConnection } from "node:net";
import test from "node:test";
import { startUnixApprovalChannel } from "../src/adapters/ipc/unix-approval-channel.ts";
import { ApprovalService } from "../src/core/approval/approval-service.ts";
import { SqliteSecurityStore } from "../src/adapters/storage/sqlite-security-store.ts";

test(
  "Linux approval socket enforces permissions and routes a decision to SQLite",
  {
    skip: process.platform !== "linux",
    timeout: 10_000,
  },
  async (t) => {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(":memory:");
    const directory = await mkdtemp(join(tmpdir(), "eng-ipc-"));
    t.after(async () => {
      db.close();
      await rmdir(directory);
    });
    await chmod(directory, 0o755);
    const service = new ApprovalService(new SqliteSecurityStore(db), 60_000);
    await assert.rejects(startUnixApprovalChannel(directory, service), /0700/);
    await chmod(directory, 0o700);
    const request = service.request({
      principalId: "local",
      connectorId: "reference",
      registrationId: "generation",
      operationId: "read",
      policyVersion: "1",
      keyId: "test",
      digest: "test",
    });
    const channel = await startUnixApprovalChannel(directory, service);
    try {
      assert.equal((await lstat(dirname(channel.path))).mode & 0o777, 0o700);
      assert.equal((await lstat(channel.path)).mode & 0o777, 0o600);
      const response = await new Promise<unknown>((resolve, reject) => {
        const socket = createConnection(channel.path);
        const bytes = Buffer.from(
          JSON.stringify({
            action: "decide",
            id: request.id,
            revision: 0,
            decision: "approved",
          }),
        );
        const header = Buffer.alloc(4);
        header.writeUInt32LE(bytes.length);
        let received = Buffer.alloc(0);
        socket.on("error", reject);
        socket.on("connect", () => socket.write(Buffer.concat([header, bytes])));
        socket.on("data", (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
          if (received.length < 4 || received.length < received.readUInt32LE() + 4) return;
          resolve(JSON.parse(received.subarray(4).toString()));
          socket.destroy();
        });
      });
      assert.deepEqual(response, { ok: true, changed: true });
      assert.equal(service.inspect(request.id)?.state, "approved");
      await new Promise((resolve) => setTimeout(resolve, 30));
      const cli = await promisify(execFile)(process.execPath, [
        "--import",
        "tsx",
        "src/approval-cli.ts",
        channel.path,
        channel.pin,
        "get",
        request.id,
      ]);
      assert.equal(JSON.parse(cli.stdout).approval.state, "approved");
    } finally {
      await channel.close();
    }
    await assert.rejects(lstat(channel.path), { code: "ENOENT" });
  },
);

test(
  "Linux approval runtime starts and drains its audit queue",
  {
    skip: process.platform !== "linux",
    timeout: 10_000,
  },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "eng-runtime-"));
    await chmod(directory, 0o700);
    const runtime = await startApprovalRuntime({ OPEN_ENGINEERING_APPROVAL_DATA_DIR: directory });
    assert.ok(runtime);
    try {
      const cli = await promisify(execFile)(process.execPath, [
        "--import",
        "tsx",
        "src/approval-cli.ts",
        runtime.name,
        runtime.pin,
        "list",
      ]);
      assert.deepEqual(JSON.parse(cli.stdout), { ok: true, approvals: [] });
    } finally {
      await runtime.close();
      const { rm } = await import("node:fs/promises");
      for (const name of ["ownership.sqlite", "security.sqlite", "audit.sqlite"]) {
        for (const suffix of ["", "-wal", "-shm", "-journal"])
          await rm(join(directory, name + suffix), { force: true });
      }
      await rmdir(directory);
    }
  },
);

test(
  "Linux MCP conversion waits for CLI approval and rejects replay",
  {
    skip: process.platform !== "linux",
    timeout: 15_000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "eng-mcp-"));
    await chmod(directory, 0o700);
    const server = spawn(
      process.execPath,
      ["--import", "tsx", "src/server.ts", "--local-conversion-demo"],
      {
        env: { ...process.env, OPEN_ENGINEERING_APPROVAL_DATA_DIR: directory },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const closed = once(server, "close");
    const diagnostics = createInterface({ input: server.stderr });
    const protocol = createInterface({ input: server.stdout });
    const replies = protocol[Symbol.asyncIterator]();
    t.after(async () => {
      diagnostics.close();
      protocol.close();
      if (server.exitCode === null && server.signalCode === null) server.kill();
      await closed;
      const { rm } = await import("node:fs/promises");
      for (const name of ["ownership.sqlite", "security.sqlite", "audit.sqlite"]) {
        for (const suffix of ["", "-wal", "-shm", "-journal"])
          await rm(join(directory, name + suffix), { force: true });
      }
      await rmdir(directory);
    });
    let endpoint: RegExpExecArray | null = null;
    for await (const line of diagnostics) {
      endpoint = /^Linux approval listener ready: (\S+) (\S+)$/.exec(line);
      if (endpoint) break;
    }
    assert.ok(endpoint);
    const [, path, pin] = endpoint;
    let id = 0;
    async function rpc(method: string, params: object) {
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const response = await replies.next();
      assert.equal(response.done, false);
      const message = JSON.parse(response.value);
      assert.equal(message.id, id);
      assert.ok(message.result, JSON.stringify(message));
      return message.result;
    }
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "linux-test", version: "1" },
    });
    server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const input = { project: "bench-design", millimetres: 4500 };
    async function convert(args: object) {
      return (await rpc("tools/call", { name: "convert_length", arguments: args }))
        .structuredContent;
    }
    const pending = await convert(input);
    assert.equal(pending.reason, "approval_required");
    const approvedInput = { ...input, approvalId: pending.approvalId };
    assert.equal((await convert(approvedInput)).kind, "not_executed");
    const cli = await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      "src/approval-cli.ts",
      path!,
      pin!,
      "approve",
      pending.approvalId,
      "0",
    ]);
    assert.deepEqual(JSON.parse(cli.stdout), { ok: true, changed: true });
    assert.equal((await convert({ ...approvedInput, millimetres: 1 })).kind, "not_executed");
    const completed = await convert(approvedInput);
    assert.equal(completed.kind, "completed");
    assert.deepEqual(completed.value, { metres: 4.5, unit: "m" });
    assert.equal((await convert(approvedInput)).kind, "not_executed");

    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const archive = new sqlite.DatabaseSync(join(directory, "audit.sqlite"), { readOnly: true });
    try {
      archive.exec("PRAGMA busy_timeout = 1000");
      const count = archive.prepare("SELECT count(*) AS count FROM audit_events");
      for (let attempt = 0; attempt < 30 && count.get()?.count !== 5; attempt++) await delay(100);
      assert.equal(count.get()?.count, 5);
    } finally {
      archive.close();
    }
    server.stdin.end();
    assert.equal((await closed)[0], 0);
    await assert.rejects(lstat(path!), { code: "ENOENT" });
  },
);
