import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { startApprovalRuntime } from "./approval-runtime.js";
import { createSolidWorksInspection } from "./connectors/solidworks-inspection.js";
import { createEngineeringExample } from "./connectors/length-conversion-demo.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(
      "Usage: npm run demo:approval -- [millimetres|--solidworks|--solidworks-active|--solidworks-part|--solidworks-units]",
    );
    return 0;
  }
  const activeDocument = args.length === 1 && args[0] === "--solidworks-active";
  const partUnits = args.length === 1 && args[0] === "--solidworks-units";
  const partConfigurations = args.length === 1 && args[0] === "--solidworks-part";
  const solidworks =
    activeDocument ||
    partUnits ||
    partConfigurations ||
    (args.length === 1 && args[0] === "--solidworks");
  const millimetres = args.length === 0 ? 1250 : Number(args[0]);
  if (!solidworks && (args.length > 1 || args[0]?.trim() === "" || !Number.isFinite(millimetres))) {
    console.error(
      "Use npm run inspect:solidworks for the active document, or pass one finite length in millimetres to demo:approval.",
    );
    return 2;
  }

  const runtime = await startApprovalRuntime(process.env);
  if (!runtime) throw new Error("Set OPEN_ENGINEERING_APPROVAL_DATA_DIR to enable the demo.");

  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const wait = new AbortController();
  const onSignal = () => terminal.close();
  terminal.once("close", () => wait.abort(new Error("The demo was closed.")));
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  void runtime.done.then(
    () => wait.abort(new Error("The approval listener stopped.")),
    (error) => wait.abort(error),
  );
  try {
    const inspection = solidworks
      ? createSolidWorksInspection(
          runtime.store,
          process.env.OPEN_ENGINEERING_APPROVAL_PWSH!,
          partUnits
            ? "part-units"
            : partConfigurations
              ? "part-configurations"
              : activeDocument
                ? "active-document"
                : "version",
        )
      : undefined;
    const example = createEngineeringExample(runtime.store);
    const gateway = inspection?.gateway ?? example.gateway;
    const request = inspection
      ? await inspection.prepareRequest(wait.signal)
      : { ...example.request, input: { ...example.request.input, millimetres } };
    const pending = await gateway.execute(request);
    if (pending.kind !== "not_executed" || pending.reason !== "approval_required") {
      throw new Error("Could not create the demo approval.");
    }
    const summary = runtime.store.getApprovalSummary(pending.approvalId);
    if (!summary) throw new Error("The demo approval is unavailable.");

    if (summary.review) console.log(summary.review);
    console.log("Paste this whole line once into a second terminal. Keep this demo waiting:");
    if (process.platform === "win32") {
      const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
      const launcher = fileURLToPath(new URL("../scripts/start-local.ps1", import.meta.url));
      console.log(
        "& %s -NoProfile -File %s -Mode approvals -ListenerName %s -ListenerPin %s -ApprovalId %s -Revision %s -Decision approve",
        quote(process.env.OPEN_ENGINEERING_APPROVAL_PWSH!),
        quote(launcher),
        quote(runtime.name),
        quote(runtime.pin),
        quote(summary.id),
        String(summary.revision),
      );
    } else {
      console.log(
        "npm run approvals -- %s %s approve %s %s",
        runtime.name,
        runtime.pin,
        summary.id,
        String(summary.revision),
      );
    }
    for (;;) {
      try {
        await terminal.question("Press Enter here after approving, or Ctrl+C to exit. ", {
          signal: wait.signal,
        });
      } catch (error) {
        throw wait.signal.reason ?? error;
      }
      const current = runtime.store.getApprovalSummary(summary.id);
      if (current?.state === "approved") break;
      if (current?.state !== "pending") {
        throw new Error("The approval is " + (current?.state ?? "unavailable") + ".");
      }
      console.log("Approval is still pending. Run the approval command in the second terminal.");
    }
    const currentRequest = inspection ? await inspection.prepareRequest(wait.signal) : request;
    if (JSON.stringify(currentRequest.input) !== JSON.stringify(request.input)) {
      throw new Error(
        "The active SOLIDWORKS document or its title changed. Start a new request for that document.",
      );
    }
    const result = await gateway.execute({ ...currentRequest, approvalId: summary.id });
    if (result.kind !== "completed")
      throw new Error("The operation did not complete. Check the approval state.");
    console.log(JSON.stringify(result.value));
    return 0;
  } finally {
    terminal.close();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await runtime.close();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  process.exitCode = 1;
  console.error(error instanceof Error ? error.message : "The approval demo failed.");
}
