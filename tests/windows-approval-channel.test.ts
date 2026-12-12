import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startWindowsApprovalChannel } from "../src/adapters/ipc/windows-approval-channel.ts";
import { openOwnedSecurityStore } from "../src/adapters/storage/owned-security-store.ts";
import { SqliteSecurityStore } from "../src/adapters/storage/sqlite-security-store.ts";
import { ApprovalService } from "../src/core/approval/approval-service.ts";

import { createEngineeringExample } from "./fixtures/engineering-example.ts";

const powershell =
  process.platform === "win32" ? process.env.OPEN_ENGINEERING_TEST_PWSH : undefined;

test(
  "Windows named pipe reaches the approval service through the native relay",
  {
    skip: powershell
      ? false
      : "Set OPEN_ENGINEERING_TEST_PWSH to a trusted PowerShell 7 path on Windows.",
    timeout: 25_000,
  },
  async (t) => {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const database = new sqlite.DatabaseSync(":memory:");
    const store = new SqliteSecurityStore(database, () => 1_000);
    const service = new ApprovalService(store, 10_000);
    const { gateway, request, invocationCount } = createEngineeringExample(store);
    assert.deepEqual(
      await gateway.execute({
        ...request,
        input: { ...request.input, project: "other-project" },
      }),
      { kind: "not_executed", reason: "denied" },
    );
    const requested = await gateway.execute(request);
    if (requested.kind !== "not_executed" || requested.reason !== "approval_required") {
      assert.fail("Expected a pending approval for the length conversion.");
    }
    const approval = service.inspect(requested.approvalId);
    assert.ok(approval);
    assert.equal(invocationCount(), 0);
    const name = "open-engineering-mcp-e2e-" + randomUUID();
    const channel = startWindowsApprovalChannel(name, powershell!, service);
    const unexpectedExit = channel.done.then(() => {
      throw new Error("The approval relay stopped before the test completed.");
    });
    void unexpectedExit.catch(() => {});
    t.after(async () => {
      channel.close();
      try {
        await channel.done;
      } finally {
        database.close();
      }
    });

    const pin = await channel.ready;
    const runCli = promisify(execFile);
    const cliOptions = {
      windowsHide: true,
      timeout: 8_000,
      env: { ...process.env, OPEN_ENGINEERING_APPROVAL_PWSH: powershell },
    };
    const [pid] = pin.split(":");
    await assert.rejects(
      runCli(
        process.execPath,
        [
          "--import",
          "tsx",
          "src/approval-cli.ts",
          name,
          pid + ":1",
          "approve",
          approval.id,
          String(approval.revision),
        ],
        cliOptions,
      ),
      { code: 77 },
    );
    assert.equal(service.inspect(approval.id)?.state, "pending");

    // A live listener at a different pipe name must not receive the decision
    // when the caller pins this listener's process.
    const otherName = "open-engineering-mcp-e2e-" + randomUUID();
    const otherChannel = startWindowsApprovalChannel(otherName, powershell!, service);
    void otherChannel.done.catch(() => {});
    try {
      await otherChannel.ready;
      await assert.rejects(
        runCli(
          process.execPath,
          [
            "--import",
            "tsx",
            "src/approval-cli.ts",
            otherName,
            pin,
            "approve",
            approval.id,
            String(approval.revision),
          ],
          cliOptions,
        ),
        { code: 77 },
      );
      assert.equal(service.inspect(approval.id)?.state, "pending");
    } finally {
      otherChannel.close();
      await otherChannel.done;
    }

    async function exchange(...args: string[]) {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          const result = await Promise.race([
            runCli(
              process.execPath,
              ["--import", "tsx", "src/approval-cli.ts", name, pin, ...args],
              cliOptions,
            ),
            unexpectedExit,
          ]);
          return JSON.parse(result.stdout);
        } catch (error) {
          if ((error as { code?: number }).code !== 75) {
            throw new Error("Windows approval " + args[0] + " command failed.", { cause: error });
          }
          await delay(75);
        }
      }
      throw new Error("Timed out waiting for the approval pipe.");
    }

    assert.deepEqual(await exchange("list"), {
      ok: true,
      approvals: service.listPending(),
    });
    assert.deepEqual(await exchange("approve", approval.id, String(approval.revision)), {
      ok: true,
      changed: true,
    });
    assert.equal(service.inspect(approval.id)?.state, "approved");
    const result = await gateway.execute({ ...request, approvalId: approval.id });
    if (result.kind !== "completed") assert.fail(JSON.stringify(result));
    assert.deepEqual(result.value, { metres: 1.25, unit: "m" });
    assert.equal(
      (await gateway.execute({ ...request, approvalId: approval.id })).kind,
      "not_executed",
    );
    assert.equal(invocationCount(), 1);
    assert.deepEqual(
      database
        .prepare("SELECT event FROM audit_outbox ORDER BY id")
        .all()
        .map((row) => row.event),
      [
        "approval_pending",
        "approval_approved",
        "approval_consumed",
        "execution_started",
        "execution_completed",
      ],
    );
  },
);

test(
  "opt-in MCP server approves and executes a conversion before releasing ownership",
  {
    skip: powershell
      ? false
      : "Set OPEN_ENGINEERING_TEST_PWSH to a trusted PowerShell 7 path on Windows.",
    timeout: 25_000,
  },
  async (t) => {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const directory = await mkdtemp(join(tmpdir(), "engineering-mcp-server-"));
    const seeded = openOwnedSecurityStore(directory, (file) => new sqlite.DatabaseSync(file));
    try {
      new ApprovalService(seeded.store, 10_000).request({
        principalId: "process",
        connectorId: "solver",
        registrationId: "generation",
        operationId: "solve",
        policyVersion: "1",
        keyId: "test",
        digest: "test",
      });
    } finally {
      seeded.close();
    }
    const server = spawn(
      process.execPath,
      ["--import", "tsx", "src/server.ts", "--local-conversion-demo"],
      {
        env: {
          ...process.env,
          OPEN_ENGINEERING_APPROVAL_DATA_DIR: directory,
          OPEN_ENGINEERING_APPROVAL_PWSH: powershell,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const exit = once(server, "close");
    let stdout = "";
    let stderr = "";
    server.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    server.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const lines = createInterface({ input: server.stderr });
    t.after(async () => {
      lines.close();
      if (server.exitCode === null && server.signalCode === null) server.kill();
      await exit;
      for (const name of ["ownership.sqlite", "security.sqlite", "audit.sqlite"]) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          await rm(join(directory, name + suffix), { force: true });
        }
      }
      await rmdir(directory);
    });

    let endpoint: string | undefined;
    for await (const line of lines) {
      if (line.startsWith("Windows approval listener ready: ")) {
        endpoint = line;
        break;
      }
    }
    assert.match(
      endpoint ?? stderr,
      /^Windows approval listener ready: open-engineering-mcp-[0-9a-f-]+ [0-9]+:[0-9]+$/,
    );
    const [, name, pin] = /^Windows approval listener ready: (\S+) (\S+)$/.exec(endpoint!)!;
    const openDatabase = (filename: string) => new sqlite.DatabaseSync(filename);
    assert.throws(
      () => openOwnedSecurityStore(directory, openDatabase).close(),
      /database is locked/i,
    );

    assert.equal(stdout, "");
    const protocol = createInterface({ input: server.stdout });
    try {
      const replies = protocol[Symbol.asyncIterator]();
      server.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "local-demo-test", version: "1.0.0" },
          },
        }) + "\n",
      );
      const init = await replies.next();
      assert.equal(JSON.parse(init.value).id, 1);
      server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      server.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n');
      const response = await replies.next();
      const message = JSON.parse(response.value);
      assert.equal(message.id, 2);
      assert.deepEqual(message.result.tools.map(({ name }: { name: string }) => name).sort(), [
        "convert_length",
        "get_project_status",
      ]);

      let requestId = 2;
      async function convert(args: object) {
        const id = ++requestId;
        server.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "convert_length", arguments: args },
          }) + "\n",
        );
        const reply = await replies.next();
        assert.equal(reply.done, false, stderr);
        const payload = JSON.parse(reply.value);
        assert.equal(payload.id, id);
        assert.ok(payload.result?.structuredContent, JSON.stringify(payload));
        return payload.result.structuredContent;
      }

      const input = { project: "bench-design", millimetres: 3250 };
      const pending = await convert(input);
      assert.equal(pending.kind, "not_executed");
      assert.equal(pending.reason, "approval_required");
      const approvalId = pending.approvalId as string;
      assert.equal((await convert({ ...input, approvalId })).kind, "not_executed");
      const accepted = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "src/approval-cli.ts", name!, pin!, "approve", approvalId, "0"],
        {
          env: { ...process.env, OPEN_ENGINEERING_APPROVAL_PWSH: powershell },
          windowsHide: true,
          timeout: 8_000,
        },
      );
      assert.deepEqual(JSON.parse(accepted.stdout), { ok: true, changed: true });
      assert.equal(
        (await convert({ ...input, millimetres: 100, approvalId })).kind,
        "not_executed",
      );
      const completed = await convert({ ...input, approvalId });
      assert.equal(completed.kind, "completed");
      assert.deepEqual(completed.value, { metres: 3.25, unit: "m" });
      assert.equal((await convert({ ...input, approvalId })).kind, "not_executed");
    } finally {
      protocol.close();
    }

    const probe = new sqlite.DatabaseSync(join(directory, "audit.sqlite"), { readOnly: true });
    try {
      probe.exec("PRAGMA busy_timeout = 1000");
      const count = probe.prepare("SELECT count(*) AS count FROM audit_events");
      for (let attempt = 0; attempt < 50 && count.get()?.count !== 7; attempt++) await delay(100);
      assert.equal(
        count.get()?.count,
        7,
        "The archive must include recovery and conversion events.",
      );
    } finally {
      probe.close();
    }

    server.stdin.end();
    assert.equal((await exit)[0], 0, stderr);
    const archive = openDatabase(join(directory, "audit.sqlite"));
    try {
      assert.deepEqual(
        archive
          .prepare("SELECT event FROM audit_events ORDER BY id")
          .all()
          .map((row) => row.event),
        [
          "approval_pending",
          "approval_cancelled",
          "approval_pending",
          "approval_approved",
          "approval_consumed",
          "execution_started",
          "execution_completed",
        ],
      );
    } finally {
      archive.close();
    }

    openOwnedSecurityStore(directory, openDatabase).close();

    const restored = await mkdtemp(join(tmpdir(), "engineering-mcp-restore-"));
    try {
      for (const name of ["security.sqlite", "audit.sqlite"]) {
        await copyFile(join(directory, name), join(restored, name));
      }
      const ownedRestore = openOwnedSecurityStore(restored, openDatabase);
      try {
        assert.equal(
          await ownedRestore.store.deliverAuditBatch(async () =>
            assert.fail("Archived event was queued again"),
          ),
          0,
        );
      } finally {
        ownedRestore.close();
      }
      const restoredArchive = openDatabase(join(restored, "audit.sqlite"));
      try {
        assert.equal(
          restoredArchive.prepare("SELECT count(*) AS count FROM audit_events").get()?.count,
          7,
        );
      } finally {
        restoredArchive.close();
      }
    } finally {
      for (const name of ["ownership.sqlite", "security.sqlite", "audit.sqlite"]) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          await rm(join(restored, name + suffix), { force: true });
        }
      }
      await rmdir(restored);
    }
  },
);

test("the approved engineering example converts only the authorized input", async (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!sqlite) {
    t.skip("This runtime does not provide the SQLite integration test driver.");
    return;
  }
  const database = new sqlite.DatabaseSync(":memory:");
  t.after(() => database.close());
  const store = new SqliteSecurityStore(database, () => 1_000);
  const service = new ApprovalService(store, 30_000);
  const { gateway, createGateway, request, invocationCount } = createEngineeringExample(store);
  assert.deepEqual(
    await gateway.execute({
      ...request,
      input: { ...request.input, project: "unauthorized" },
    }),
    { kind: "not_executed", reason: "denied" },
  );
  const pending = await gateway.execute(request);
  if (pending.kind !== "not_executed" || pending.reason !== "approval_required") {
    assert.fail("Expected a pending approval.");
  }
  const approval = service.inspect(pending.approvalId);
  assert.ok(approval);
  assert.equal(approval.review, "Convert 1250 mm to metres for bench-design.");
  assert.equal(service.listPending()[0]?.review, undefined);
  assert.equal(invocationCount(), 0);
  assert.ok(service.decide(approval.id, approval.revision, "approved"));
  assert.equal(
    (await createGateway().execute({ ...request, approvalId: approval.id })).kind,
    "not_executed",
  );
  assert.equal(service.inspect(approval.id)?.state, "approved");

  assert.equal(
    (
      await gateway.execute({
        ...request,
        input: { ...request.input, millimetres: 20 },
        approvalId: approval.id,
      })
    ).kind,
    "not_executed",
  );
  assert.equal(invocationCount(), 0);
  const result = await gateway.execute({ ...request, approvalId: approval.id });
  if (result.kind !== "completed") assert.fail(JSON.stringify(result));
  assert.deepEqual(result.value, { metres: 1.25, unit: "m" });
  assert.equal(
    (await gateway.execute({ ...request, approvalId: approval.id })).kind,
    "not_executed",
  );
  assert.equal(invocationCount(), 1);
  assert.deepEqual(
    database
      .prepare("SELECT event FROM audit_outbox ORDER BY id")
      .all()
      .map((row) => row.event),
    [
      "approval_pending",
      "approval_approved",
      "approval_consumed",
      "execution_started",
      "execution_completed",
    ],
  );
});

for (const launcherMode of [false, true]) {
  test(
    launcherMode
      ? "Windows launcher works from another directory and preserves separate approval"
      : "interactive approval demo completes the conversion through the Windows CLI",
    {
      skip: powershell
        ? false
        : "Set OPEN_ENGINEERING_TEST_PWSH to a trusted PowerShell 7 path on Windows.",
      timeout: 20_000,
    },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "engineering-mcp-demo-"));
      const env = {
        ...process.env,
        OPEN_ENGINEERING_APPROVAL_DATA_DIR: directory,
        OPEN_ENGINEERING_APPROVAL_PWSH: powershell,
      };
      const launcherPath = join(process.cwd(), "scripts", "start-local.ps1");
      const launcherEnv: NodeJS.ProcessEnv = { ...env };
      delete launcherEnv.OPEN_ENGINEERING_APPROVAL_DATA_DIR;
      delete launcherEnv.OPEN_ENGINEERING_APPROVAL_PWSH;
      const demo = launcherMode
        ? spawn(
            powershell!,
            [
              "-NoProfile",
              "-File",
              launcherPath,
              "-Mode",
              "conversion",
              "-DataDirectory",
              directory,
            ],
            {
              env: launcherEnv,
              cwd: tmpdir(),
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            },
          )
        : spawn(process.execPath, ["--import", "tsx", "src/approval-demo.ts", "2500"], {
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
      const closed = once(demo, "close");
      const reader = createInterface({ input: demo.stdout });
      let stdout = "";
      let stderr = "";
      demo.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      demo.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      t.after(async () => {
        reader.close();
        if (demo.exitCode === null && demo.signalCode === null) demo.kill();
        await closed;
        for (const name of ["ownership.sqlite", "security.sqlite", "audit.sqlite"]) {
          for (const suffix of ["", "-wal", "-shm", "-journal"]) {
            await rm(join(directory, name + suffix), { force: true });
          }
        }
        await rmdir(directory);
      });

      let command: RegExpExecArray | null = null;
      for await (const line of reader) {
        command =
          /^& .+ -Mode approvals -ListenerName '(open-engineering-mcp-[0-9a-f-]+)' -ListenerPin '([0-9]+:[0-9]+)' -ApprovalId '([0-9a-f-]+)' -Revision ([0-9]+) -Decision approve$/.exec(
            line,
          );
        if (command) break;
      }
      assert.ok(command, stderr);
      const cli = await promisify(execFile)(
        powershell!,
        [
          "-NoProfile",
          "-File",
          launcherPath,
          "-Mode",
          "approvals",
          "-ListenerName",
          command[1]!,
          "-ListenerPin",
          command[2]!,
          "-ApprovalId",
          command[3]!,
          "-Revision",
          command[4]!,
          "-Decision",
          "approve",
        ],
        { env: launcherEnv, cwd: tmpdir(), windowsHide: true, timeout: 8_000 },
      );
      assert.deepEqual(JSON.parse(cli.stdout), { ok: true, changed: true });
      demo.stdin.write("\n");
      assert.equal((await closed)[0], 0, stderr);
      assert.match(
        stdout,
        launcherMode ? /\{"metres":1\.25,"unit":"m"\}/ : /\{"metres":2\.5,"unit":"m"\}/,
      );
    },
  );
}
