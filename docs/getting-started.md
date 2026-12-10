# Getting Started

## Prerequisites

Install Node.js 22, npm 10+, Git, GitHub Desktop, and Visual Studio Code. Node.js 22 is the recommended local runtime.

## Install and check

```bash
npm ci
npm run check
npm run format:check
```

## Start the local MCP server

```bash
npm run dev
```

The server waits for an MCP host to launch it over stdio. It does not open a browser page. Stop it with `Ctrl+C` when running it manually.

## Inspect with MCP Inspector

In a second terminal, run:

```bash
npx @modelcontextprotocol/inspector node --import tsx ./src/server.ts
```

Use the Inspector UI to connect and inspect the `get_project_status` tool, the `platform://overview` resource, and the `plan-application-connector` prompt.
