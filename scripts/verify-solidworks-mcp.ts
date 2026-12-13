import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

async function verify() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--document-switch") || args.length > 1) {
    throw new Error("Usage: npm run verify:mcp:solidworks -- [--document-switch]");
  }
  const documentSwitch = args.includes("--document-switch");
  const server = spawn(
    process.execPath,
    ["--import", "tsx", "src/server.ts", "--local-solidworks"],
    {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const closed = once(server, "close");
  void closed.catch(() => {});
  const protocol = createInterface({ input: server.stdout });
  const diagnostics = createInterface({ input: server.stderr });
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const replies = protocol[Symbol.asyncIterator]();
  const stop = new AbortController();
  terminal.once("close", () => stop.abort());
  const onSignal = () => terminal.close();
  process.once("SIGINT", onSignal);

  try {
    let endpoint: RegExpExecArray | null = null;
    for await (const line of diagnostics) {
      endpoint = /^Windows approval listener ready: (\S+) (\S+)$/.exec(line);
      if (endpoint) break;
      console.error(line);
    }
    if (!endpoint) throw new Error("Could not start the SOLIDWORKS MCP demo.");
    const [, name, pin] = endpoint;

    let nextId = 0;
    function send(message: object) {
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    }
    async function request(method: string, params: object) {
      const id = ++nextId;
      send({ id, method, params });
      const reply = await replies.next();
      if (reply.done) throw new Error("The MCP server closed before replying.");
      const message = JSON.parse(reply.value);
      if (message.id !== id || !message.result) throw new Error("The MCP request failed.");
      return message.result;
    }

    await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "solidworks-local-test", version: "1.0.0" },
    });
    send({ method: "notifications/initialized" });

    for (const tool of documentSwitch
      ? ["solidworks_active_document"]
      : ["solidworks_active_document", "solidworks_part_configurations", "solidworks_part_units"]) {
      async function inspect(args: object) {
        const response = await request("tools/call", { name: tool, arguments: args });
        if (response.isError) {
          throw new Error(response.content?.[0]?.text ?? "The SOLIDWORKS inspection failed.");
        }
        return response.structuredContent;
      }

      const pending = await inspect({});
      if (pending?.reason !== "approval_required" || typeof pending.approvalId !== "string") {
        throw new Error("Expected a separate approval for " + tool);
      }
      if (typeof pending.review === "string") console.log(pending.review);
      console.log("Approve %s from the second repository terminal:", tool);
      const repository = fileURLToPath(new URL("../", import.meta.url)).replaceAll("'", "''");
      console.log(
        "$env:OPEN_ENGINEERING_APPROVAL_PWSH = (Get-Command pwsh.exe -ErrorAction Stop).Source; npm --prefix '%s' run approvals -- %s %s approve %s 0",
        repository,
        name,
        pin,
        pending.approvalId,
      );
      if (documentSwitch) {
        console.log(
          "After approving, activate a DIFFERENT saved document in SOLIDWORKS before pressing Enter here. Keep the original document open.",
        );
      }
      for (;;) {
        await terminal.question("Press Enter after approving, or Ctrl+C to exit. ", {
          signal: stop.signal,
        });
        const result = await inspect({ approvalId: pending.approvalId });
        if (documentSwitch && result?.approvalState !== "pending") {
          console.log(
            JSON.stringify({
              kind: result?.kind,
              reason: result?.reason,
              approvalState: result?.approvalState,
              documentState: result?.value?.state,
              documentTitle: result?.value?.title,
            }),
          );
          if (
            result?.kind === "not_executed" &&
            result?.reason === "denied" &&
            result?.approvalState === "approved"
          ) {
            console.log(
              "PASS: the previous document approval did not authorize the active document. Request a fresh approval before inspecting it.",
            );
            break;
          }
          throw new Error(
            "Switch check did not pass. If kind is completed, the same document may still be active. If approvalState is expired, the approval timed out. Restart with the first saved document active and send the diagnostic line above.",
          );
        }
        if (result?.kind !== "completed") {
          if (result?.approvalState === "pending") {
            console.log("Approval is pending. Run the printed command in the second terminal.");
            continue;
          }
          if (result?.approvalState === "approved") {
            throw new Error(
              "The approved request no longer matches the active document or current permissions. Restart the verifier for a fresh approval.",
            );
          }
          throw new Error(
            "The approval is " +
              (result?.approvalState ?? "unavailable") +
              ". Restart the verifier for a fresh request.",
          );
        }
        console.log(JSON.stringify(result.value));
        if (result.value?.state !== "active") {
          throw new Error("Keep one SOLIDWORKS session with a part active and retry.");
        }
        break;
      }
    }
  } finally {
    process.off("SIGINT", onSignal);
    terminal.close();
    protocol.close();
    diagnostics.close();
    server.stdin.end();
    const deadline = setTimeout(() => server.kill(), 5_000);
    deadline.unref();
    try {
      await closed;
    } finally {
      clearTimeout(deadline);
    }
  }
}

try {
  await verify();
} catch (error) {
  console.error(error instanceof Error ? error.message : "SOLIDWORKS verification failed.");
  process.exitCode = 1;
}
