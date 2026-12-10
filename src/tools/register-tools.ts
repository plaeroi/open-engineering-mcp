import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { formatProjectSummary, PROJECT_INFO } from "../core/project-info.js";

const projectStatusSchema = z.object({
  name: z.string(),
  version: z.string(),
  maturity: z.enum(["prototype"]),
  mcpTypeScriptSdkVersion: z.string(),
  supportedConnectorLanguages: z.array(z.string()),
  plannedConnectorLanguages: z.array(z.string()),
  capabilities: z.array(z.string()),
  integrationCount: z.number().int().nonnegative(),
});

export function registerTools(server: McpServer): void {
  server.registerTool(
    "get_project_status",
    {
      title: "Get Open Engineering MCP project status",
      description:
        "Return factual metadata about this Open Engineering MCP starter project, including its maturity, supported capabilities, and current integration count.",
      inputSchema: z.object({}),
      outputSchema: projectStatusSchema,
    },
    async () => {
      const output = {
        name: PROJECT_INFO.name,
        version: PROJECT_INFO.version,
        maturity: PROJECT_INFO.maturity,
        mcpTypeScriptSdkVersion: PROJECT_INFO.mcpTypeScriptSdkVersion,
        supportedConnectorLanguages: [...PROJECT_INFO.supportedConnectorLanguages],
        plannedConnectorLanguages: [...PROJECT_INFO.plannedConnectorLanguages],
        capabilities: [...PROJECT_INFO.capabilities],
        integrationCount: PROJECT_INFO.integrations.length,
      };

      return {
        content: [{ type: "text", text: formatProjectSummary() }],
        structuredContent: output,
      };
    },
  );
}
