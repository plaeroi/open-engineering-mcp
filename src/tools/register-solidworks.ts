import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { createSolidWorksInspection } from "../connectors/solidworks-inspection.js";
import type { ExecutionSecurityStore } from "../core/runtime/execution-gateway.js";

export function createSolidWorksToolRegistration(
  store: ExecutionSecurityStore,
  powershell: string,
) {
  const inspections = [
    {
      name: "solidworks_active_document",
      description:
        "Read the title and type of the SOLIDWORKS document active when the request is submitted.",
      inspection: createSolidWorksInspection(store, powershell, "active-document"),
    },
    {
      name: "solidworks_part_configurations",
      description:
        "Read the configuration count and active configuration name of the SOLIDWORKS part active when the request is submitted.",
      inspection: createSolidWorksInspection(store, powershell, "part-configurations"),
    },
    {
      name: "solidworks_part_units",
      description:
        "Read the length unit code and name for the saved SOLIDWORKS part bound to this request.",
      inspection: createSolidWorksInspection(store, powershell, "part-units"),
    },
  ];
  const register = (server: McpServer) => {
    for (const { name, description, inspection } of inspections) {
      server.registerTool(
        name,
        {
          description:
            description +
            " Request Windows approval and resubmit with the approval ID while the same saved document is active.",
          inputSchema: z.strictObject({ approvalId: z.uuid().optional() }),
        },
        async ({ approvalId }, context) => {
          const signal = context.mcpReq.signal;
          let request: Awaited<ReturnType<typeof inspection.prepareRequest>>;
          try {
            request = await inspection.prepareRequest(signal);
          } catch (error) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text:
                    error instanceof Error
                      ? error.message
                      : "The active SOLIDWORKS document is unavailable.",
                },
              ],
            };
          }
          const result = await inspection.gateway.execute({
            ...request,
            requestId: randomUUID(),
            signal,
            ...(approvalId === undefined ? {} : { approvalId }),
          });
          const approvalState =
            approvalId && result.kind === "not_executed"
              ? store.getApprovalSummary(approvalId)?.state
              : undefined;
          const review =
            result.kind === "not_executed" && result.reason === "approval_required"
              ? store.getApprovalSummary(result.approvalId)?.review
              : undefined;
          const output = {
            ...result,
            ...(approvalState ? { approvalState } : {}),
            ...(review ? { review } : {}),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(output) }],
            structuredContent: output,
          };
        },
      );
    }
  };
  return Object.assign(register, {
    close: () => Promise.all(inspections.map(({ inspection }) => inspection.gateway.close())),
  });
}
