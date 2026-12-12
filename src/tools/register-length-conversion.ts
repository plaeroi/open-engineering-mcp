import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ExecutionGateway } from "../core/runtime/execution-gateway.js";

export function registerLengthConversionTool(
  server: McpServer,
  gateway: Pick<ExecutionGateway, "execute">,
  operation: { readonly connectorId: string; readonly operationId: string },
) {
  server.registerTool(
    "convert_length",
    {
      description:
        "Convert millimetres to metres for an authorized project. If approval is required, ask the operator to approve locally and resubmit the same input with the approval ID.",
      inputSchema: z.strictObject({
        project: z.string().max(64),
        millimetres: z.number(),
        approvalId: z.uuid().optional(),
      }),
    },
    async ({ project, millimetres, approvalId }, context) => {
      const result = await gateway.execute({
        ...operation,
        requestId: randomUUID(),
        input: { project, millimetres },
        signal: context.mcpReq.signal,
        ...(approvalId === undefined ? {} : { approvalId }),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );
}
