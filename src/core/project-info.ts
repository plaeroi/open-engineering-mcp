/**
 * Central project metadata used by the demo MCP server and its tests.
 * Keep this module free of MCP-specific code so it can be reused by future packages.
 */
export const PROJECT_INFO = {
  name: "Open Engineering MCP",
  version: "0.1.0",
  maturity: "prototype",
  mcpTypeScriptSdkVersion: "2.5.0",
  supportedConnectorLanguages: ["TypeScript"] as const,
  plannedConnectorLanguages: ["Python"] as const,
  capabilities: ["tools", "resources", "prompts"] as const,
  integrations: [] as const,
} as const;

export type ProjectInfo = typeof PROJECT_INFO;

export function getProjectInfo(): ProjectInfo {
  return PROJECT_INFO;
}

export function formatProjectSummary(info: ProjectInfo = PROJECT_INFO): string {
  return [
    `${info.name} v${info.version}`,
    `Maturity: ${info.maturity}`,
    `MCP TypeScript SDK: ${info.mcpTypeScriptSdkVersion}`,
    `Supported connector languages: ${info.supportedConnectorLanguages.join(", ")}`,
    `Planned connector languages: ${info.plannedConnectorLanguages.join(", ")}`,
    `MCP capabilities: ${info.capabilities.join(", ")}`,
    `Application integrations: ${info.integrations.length}`,
    "This is a starter prototype; a general-purpose connector SDK and application integrations are not implemented yet.",
  ].join("\n");
}
