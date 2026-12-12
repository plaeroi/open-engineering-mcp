import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { startApprovalRuntime } from "./approval-runtime.js";
import { createEngineeringExample } from "./connectors/length-conversion-demo.js";
import { registerLengthConversionTool } from "./tools/register-length-conversion.js";
import { registerPrompts } from "./prompts/register-prompts.js";
import { registerResources } from "./resources/register-resources.js";
import { createSolidWorksToolRegistration } from "./tools/register-solidworks.js";
import { registerTools } from "./tools/register-tools.js";

export function createServer(): McpServer {
  const server = new McpServer({
    name: "open-engineering-mcp",
    version: "0.1.0",
  });

  registerTools(server);
  registerResources(server);
  registerPrompts(server);

  return server;
}

// MCP stdio reserves stdout for JSON-RPC. Runtime diagnostics use stderr.
async function main() {
  const localConversion = process.argv.includes("--local-conversion-demo");
  const localSolidWorks = process.argv.includes("--local-solidworks");
  if (localConversion && localSolidWorks) throw new Error("Choose one local MCP launch mode.");
  const approvals = await startApprovalRuntime(process.env);
  if ((localConversion || localSolidWorks) && !approvals) {
    throw new Error(
      "The local MCP demo requires OPEN_ENGINEERING_APPROVAL_DATA_DIR and OPEN_ENGINEERING_APPROVAL_PWSH.",
    );
  }
  if (!approvals) {
    serveStdio(createServer);
    return;
  }

  const transport = new StdioServerTransport();
  let conversion: ReturnType<typeof createEngineeringExample> | undefined;
  let registerSolidWorks: ReturnType<typeof createSolidWorksToolRegistration> | undefined;
  try {
    if (localConversion) conversion = createEngineeringExample(approvals.store);
    if (localSolidWorks) {
      registerSolidWorks = createSolidWorksToolRegistration(
        approvals.store,
        process.env.OPEN_ENGINEERING_APPROVAL_PWSH!,
      );
    }
  } catch (error) {
    await approvals.close();
    throw error;
  }
  const connection = serveStdio(
    () => {
      const server = createServer();
      if (conversion) {
        registerLengthConversionTool(server, conversion.gateway, {
          connectorId: conversion.request.connectorId,
          operationId: conversion.request.operationId,
        });
      }
      registerSolidWorks?.(server);
      return server;
    },
    { transport },
  );
  let closing: Promise<void> | undefined;
  function shutdown() {
    return (closing ??= Promise.resolve()
      .then(async () => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        try {
          await connection.close();
        } finally {
          await Promise.all([conversion?.gateway.close(), registerSolidWorks?.close()]);
          await approvals?.close();
        }
      })
      .catch(reportFailure));
  }
  function onSignal() {
    void shutdown();
  }

  const onTransportClose = transport.onclose;
  transport.onclose = () => {
    onTransportClose?.();
    void shutdown();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  void approvals.done.then(
    () => {
      if (!closing) void shutdown();
    },
    (error: unknown) => {
      if (!closing) reportFailure(error);
      void shutdown();
    },
  );
  console.error(
    process.platform === "linux"
      ? "Linux approval listener ready:"
      : "Windows approval listener ready:",
    approvals.name,
    approvals.pin,
  );
}

function reportFailure(error: unknown) {
  process.exitCode = 1;
  console.error(
    "Open Engineering MCP:",
    error instanceof Error ? error.message : "Runtime failure.",
  );
}

await main().catch(reportFailure);
