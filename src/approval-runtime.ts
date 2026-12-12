import { createBoundedAuditArchive } from "./adapters/storage/bounded-audit-archive.js";
import { startUnixApprovalChannel } from "./adapters/ipc/unix-approval-channel.js";
import { lstat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { startWindowsApprovalChannel } from "./adapters/ipc/windows-approval-channel.js";
import { openOwnedSecurityStore } from "./adapters/storage/owned-security-store.js";
import { ApprovalService } from "./core/approval/approval-service.js";

/** Opt-in local approval inspection and decisions. Connector execution remains separate. */
export async function startApprovalRuntime(env: NodeJS.ProcessEnv) {
  const directory = env.OPEN_ENGINEERING_APPROVAL_DATA_DIR;
  if (directory === undefined) return undefined;

  const budgetText = env.OPEN_ENGINEERING_AUDIT_MAX_BYTES;
  if (budgetText !== undefined && !/^[1-9][0-9]*$/.test(budgetText)) {
    throw new Error("OPEN_ENGINEERING_AUDIT_MAX_BYTES must be a positive integer.");
  }
  const archiveBudget = budgetText === undefined ? 64 * 1024 * 1024 : Number(budgetText);
  if (!Number.isSafeInteger(archiveBudget) || archiveBudget < 1048576) {
    throw new Error("Audit archive budget must be at least 1048576 bytes.");
  }
  const powershell = env.OPEN_ENGINEERING_APPROVAL_PWSH;
  if (
    process.platform !== "linux" &&
    (!/^[a-z]:[\\/]/i.test(directory) || !powershell || !/^[a-z]:[\\/]/i.test(powershell))
  ) {
    throw new Error("Windows approvals require absolute local data and PowerShell 7 paths.");
  }

  const driver = process.getBuiltinModule?.("node:sqlite") as
    typeof import("node:sqlite") | undefined;
  if (!driver) throw new Error("Windows approvals require Node with built-in SQLite support.");

  if (process.platform === "linux") {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
      throw new Error("Linux data directory requires mode 0700 and current ownership.");
  } else
    await promisify(execFile)(
      powershell!,
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        fileURLToPath(
          new URL("./adapters/storage/verify-windows-data-directory.ps1", import.meta.url),
        ),
        "-Directory",
        directory,
      ],
      { windowsHide: true, timeout: 5_000, maxBuffer: 8_192 },
    ).catch(() => {
      throw new Error(
        "Security data directory privacy verification failed. Use a private local directory owned by your Windows account.",
      );
    });

  const owned = openOwnedSecurityStore(directory, (filename) => new driver.DatabaseSync(filename));
  let archive: InstanceType<typeof driver.DatabaseSync> | undefined;
  let boundedArchive: ReturnType<typeof createBoundedAuditArchive>;
  const name = "open-engineering-mcp-" + randomUUID();
  let endpoint = name;
  let listener: { ready: Promise<string>; done: Promise<void>; close(): unknown };
  try {
    archive = new driver.DatabaseSync(join(realpathSync(directory), "audit.sqlite"));
    boundedArchive = createBoundedAuditArchive(archive, archiveBudget);
    owned.store.setAdmissionGuard(() => boundedArchive.assertAdmission());
    const service = new ApprovalService(owned.store, 300_000);
    if (process.platform === "linux") {
      const unix = await startUnixApprovalChannel(directory, service);
      listener = { ready: Promise.resolve(unix.pin), done: unix.done, close: unix.close };
      endpoint = unix.path;
    } else {
      listener = startWindowsApprovalChannel(name, powershell!, service);
    }
  } catch (error) {
    try {
      archive?.close();
    } finally {
      owned.close();
    }
    throw error;
  }

  const auditDatabase = archive;
  let delivery: Promise<void> | undefined;
  let deliveryFailed = false;
  function pollAudit() {
    if (delivery) return;
    delivery = owned.store
      .deliverAuditBatch(async (event) => boundedArchive.publish(event))
      .then(
        () => {
          deliveryFailed = false;
        },
        () => {
          if (!deliveryFailed)
            console.error("Audit archive delivery failed. Events remain queued.");
          deliveryFailed = true;
        },
      )
      .finally(() => {
        delivery = undefined;
      });
  }

  const auditTimer = setInterval(pollAudit, 1_000);
  auditTimer.unref();
  pollAudit();

  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= (async () => {
      clearInterval(auditTimer);
      listener.close();
      try {
        await listener.done;
      } finally {
        await delivery;
        try {
          auditDatabase.close();
        } finally {
          owned.close();
        }
      }
    })());
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pin = await Promise.race([
      listener.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Approval listener startup timed out.")), 10_000);
      }),
    ]);
    return { name: endpoint, pin, store: owned.store, done: listener.done, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
