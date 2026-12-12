import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { TextDecoder } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ApprovalService } from "../../core/approval/approval-service.js";

const maxBytes = 16 * 1024;
const approvalId = z.uuid();
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), afterId: approvalId.optional() }),
  z.strictObject({ action: z.literal("get"), id: approvalId }),
  z.strictObject({
    action: z.literal("decide"),
    id: approvalId,
    revision: z.number().int().nonnegative(),
    decision: z.enum(["approved", "rejected"]),
  }),
]);

export async function serveApprovalFrames(
  input: Readable,
  output: Writable,
  service: ApprovalService,
): Promise<void> {
  const header = Buffer.alloc(4);
  let offset = 0;
  let payload: Buffer | undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });

  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Approval relay requires binary frames.");
    let cursor = 0;
    while (cursor < chunk.length) {
      const target = payload ?? header;
      const copied = chunk.copy(target, offset, cursor);
      cursor += copied;
      offset += copied;
      if (offset < target.length) continue;
      offset = 0;

      if (!payload) {
        const length = header.readUInt32LE();
        if (length === 0 || length > maxBytes) throw new Error("Invalid approval frame size.");
        payload = Buffer.alloc(length);
        continue;
      }

      let response: unknown;
      try {
        const request = command.safeParse(JSON.parse(decoder.decode(payload)));
        if (!request.success) {
          response = { ok: false, error: "invalid_request" };
        } else {
          const message = request.data;
          switch (message.action) {
            case "list":
              response = { ok: true, approvals: service.listPending(message.afterId) };
              break;
            case "get":
              response = { ok: true, approval: service.inspect(message.id) ?? null };
              break;
            case "decide":
              response = {
                ok: true,
                changed: service.decide(message.id, message.revision, message.decision),
              };
              break;
          }
        }
      } catch (error) {
        response = {
          ok: false,
          error:
            error instanceof SyntaxError || error instanceof TypeError
              ? "invalid_request"
              : "unavailable",
        };
      }

      let encoded = Buffer.from(JSON.stringify(response));
      if (encoded.length > maxBytes) {
        encoded = Buffer.from('{"ok":false,"error":"response_too_large"}');
      }
      const responseHeader = Buffer.alloc(4);
      responseHeader.writeUInt32LE(encoded.length);
      const frame = Buffer.concat([responseHeader, encoded]);
      await new Promise<void>((resolve, reject) => {
        output.write(frame, (error) => (error ? reject(error) : resolve()));
      });
      payload = undefined;
    }
  }
  if (payload || offset !== 0) throw new Error("Approval relay frame ended early.");
}

/** Start only from trusted composition, with a trusted PowerShell 7 executable path. */
export function startWindowsApprovalChannel(
  name: string,
  powershell: string,
  service: ApprovalService,
) {
  if (process.platform !== "win32") throw new Error("Windows approval channel requires Windows.");
  if (!/^open-engineering-mcp-[a-z0-9-]{1,64}$/.test(name)) {
    throw new Error("Invalid approval pipe name.");
  }
  const entry = fileURLToPath(new URL("./windows-approval-relay.ps1", import.meta.url));
  const child = spawn(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      entry,
      "-Name",
      name,
      "-OwnerProcessId",
      String(process.pid),
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );

  const diagnostic = Buffer.alloc(4096);
  let resolveReady: (pin: string) => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<string>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  let diagnosticLength = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    diagnosticLength += chunk.copy(diagnostic, diagnosticLength);
    const started = /^APPROVAL_LISTENER ([0-9]{1,19})\r?\n/.exec(
      diagnostic.subarray(0, diagnosticLength).toString("utf8"),
    );
    if (child.pid && started) resolveReady(String(child.pid) + ":" + started[1]);
  });

  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    // "close" waits for stderr to drain, unlike "exit".
    child.once("close", (code, signal) => {
      if (child.killed) {
        resolve();
        return;
      }
      const detail = diagnostic.subarray(0, diagnosticLength).toString("utf8").trim();
      const status = signal ?? String(code);
      reject(
        new Error(
          "The Windows approval relay exited unexpectedly (" +
            status +
            ")." +
            (detail ? "\n" + detail : ""),
        ),
      );
    });
  });
  const done = Promise.all([exit, serveApprovalFrames(child.stdout, child.stdin, service)])
    .then(() => undefined)
    .finally(() => {
      child.kill();
    });
  void done.then(
    () => rejectReady(new Error("The approval listener closed before reporting its identity.")),
    (error: Error) => rejectReady(error),
  );
  return { ready, done, close: () => child.kill() };
}
