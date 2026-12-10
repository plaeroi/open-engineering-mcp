import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerPrompts } from "./prompts/register-prompts.js";
import { registerResources } from "./resources/register-resources.js";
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

// MCP stdio uses stdout for JSON-RPC. Do not write logs with console.log here.
serveStdio(createServer);
