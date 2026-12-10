import { McpServer } from "@modelcontextprotocol/server";
import { PROJECT_INFO } from "../core/project-info.js";

const PLATFORM_OVERVIEW =
  `# ${PROJECT_INFO.name}\n\n` +
  "An open-source foundation for connecting engineering and scientific applications to AI assistants through the Model Context Protocol (MCP).\n\n" +
  "## Current status\n\n" +
  `- Version: ${PROJECT_INFO.version}\n` +
  `- Maturity: ${PROJECT_INFO.maturity}\n` +
  "- Implemented connector language: TypeScript\n" +
  "- Planned connector language: Python\n" +
  "- Demonstrated MCP capabilities: tools, resources, and prompts\n\n" +
  "## Design principles\n\n" +
  "1. Use the official MCP protocol and official SDKs.\n" +
  "2. Keep application-specific scientific computation inside the application that owns it.\n" +
  "3. Validate inputs and outputs at integration boundaries.\n" +
  "4. Make permissions, side effects, and provenance visible.\n" +
  "5. Keep connectors modular so the framework is not tied to one AI provider or engineering domain.\n\n" +
  "## Current limitations\n\n" +
  "This repository is an initial prototype. It does not yet provide a connector SDK, plugin registry, hosted service, workflow engine, or engineering application integrations.\n";

export function registerResources(server: McpServer): void {
  server.registerResource(
    "platform-overview",
    "platform://overview",
    {
      title: "Open Engineering MCP overview",
      description: "Project purpose, current implementation status, principles, and limitations.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: PLATFORM_OVERVIEW }],
    }),
  );
}
