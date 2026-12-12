import { requestUnixApproval } from "./adapters/ipc/unix-approval-client.js";
import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const usage = [
  "Usage: npm run approvals -- <pipe-name> <listener-pin> list [after-id]",
  "       npm run approvals -- <pipe-name> <listener-pin> get <approval-id>",
  "       npm run approvals -- <pipe-name> <listener-pin> approve|reject <approval-id> <revision>",
].join("\n");

async function main(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return 0;
  }

  const [name, pin, action, ...parameters] = args;
  const identity = /^([1-9][0-9]{0,9}):([1-9][0-9]{0,18})$/.exec(pin ?? "");
  const unix = process.platform === "linux";
  const validName =
    name && (unix ? isAbsolute(name) : /^open-engineering-mcp-[a-z0-9-]{1,64}$/.test(name));
  if (!validName || !identity) {
    console.error(usage);
    return 2;
  }

  const [id, revisionText] = parameters;
  const validId = z.uuid().safeParse(id).success;
  const revision = Number(revisionText);
  let message: object;
  if (action === "list" && (parameters.length === 0 || (parameters.length === 1 && validId))) {
    message = { action, afterId: id };
  } else if (action === "get" && parameters.length === 1 && validId) {
    message = { action, id };
  } else if (
    (action === "approve" || action === "reject") &&
    parameters.length === 2 &&
    validId &&
    revisionText !== undefined &&
    /^(0|[1-9][0-9]*)$/.test(revisionText) &&
    Number.isSafeInteger(revision)
  ) {
    message = {
      action: "decide",
      id,
      revision,
      decision: action === "approve" ? "approved" : "rejected",
    };
  } else {
    console.error(usage);
    return 2;
  }

  if (process.platform !== "win32" && !unix) {
    console.error("The approval CLI requires Windows.");
    return 1;
  }

  const powershell = process.env.OPEN_ENGINEERING_APPROVAL_PWSH;
  if (!unix && (!powershell || !isAbsolute(powershell))) {
    console.error(
      "Set OPEN_ENGINEERING_APPROVAL_PWSH to the absolute path of trusted PowerShell 7.",
    );
    return 2;
  }
  try {
    const response = unix
      ? await requestUnixApproval(name, pin!, message)
      : await requestApproval(powershell!, name, identity[1]!, identity[2]!, message);
    console.log(JSON.stringify(response, null, 2));
    return typeof response === "object" &&
      response !== null &&
      "ok" in response &&
      response.ok === true &&
      (!("changed" in response) || response.changed === true)
      ? 0
      : 1;
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code === 77) {
      console.error(
        "The approval listener has stopped or changed. Start a fresh demo and use its new approval command.",
      );
      return 77;
    }
    if (code === 75) {
      console.error("The approval listener is unavailable or busy.");
      return 75;
    }
    console.error(
      "The approval request did not receive a complete reply. Inspect its state before retrying.",
    );
    if (process.env.OPEN_ENGINEERING_TEST_PWSH) {
      const diagnostic = (error as { stderr?: Buffer }).stderr;
      if (Buffer.isBuffer(diagnostic)) {
        console.error(diagnostic.subarray(0, 4096).toString("utf8").trim());
      }
    }
    return 1;
  }
}

function requestApproval(
  powershell: string,
  name: string,
  pid: string,
  ticks: string,
  message: object,
): Promise<unknown> {
  const entry = fileURLToPath(
    new URL("./adapters/ipc/windows-approval-client.ps1", import.meta.url),
  );
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);

  return new Promise((resolve, reject) => {
    const child = execFile(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        entry,
        "-Name",
        name,
        "-ExpectedProcessId",
        pid,
        "-ExpectedStartTicks",
        ticks,
      ],
      { windowsHide: true, timeout: 7_000, maxBuffer: 20_000, encoding: "buffer" },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stderr }));
          return;
        }
        try {
          if (
            stdout.length < 5 ||
            stdout.length > 16 * 1024 + 4 ||
            stdout.readUInt32LE() !== stdout.length - 4
          )
            throw new Error("Malformed approval response.");
          resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout.subarray(4))));
        } catch (invalid) {
          reject(invalid);
        }
      },
    );
    // A rejected listener may close stdin before reading the request. The helper exit
    // status remains authoritative and a failed request is never automatically retried.
    child.stdin?.on("error", () => {});
    child.stdin?.end(Buffer.concat([header, body]));
  });
}

process.exitCode = await main(process.argv.slice(2));
