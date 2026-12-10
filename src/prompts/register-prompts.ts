import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "plan-application-connector",
    {
      title: "Plan an application connector",
      description:
        "Create a safe, incremental integration plan for connecting an existing application to Open Engineering MCP.",
      argsSchema: z.object({
        applicationName: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Name of the application to connect"),
        applicationType: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe(
            "For example: CFD solver, CAD tool, Python research package, or aerospace simulator",
          ),
      }),
    },
    ({ applicationName, applicationType }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Plan an MCP connector for ${applicationName}, an application in the ${applicationType} domain.`,
              "First identify the application's existing public API and safe read-only capabilities.",
              "Do not propose replacing or rewriting its computation engine.",
              "Separate read-only tools from tools that compute, modify data, export files, or trigger external actions.",
              "Define typed inputs and outputs, validation rules, failure behavior, and tests.",
              "State assumptions explicitly and do not invent application APIs that have not been inspected.",
              "Start with the smallest useful vertical slice and identify what requires human approval.",
            ].join("\n\n"),
          },
        },
      ],
    }),
  );
}
