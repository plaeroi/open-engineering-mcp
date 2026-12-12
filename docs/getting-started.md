# Getting Started

## Prerequisites

For local development, install Node.js 22 or 24, npm 10+, and Git. Visual Studio Code and GitHub Desktop are optional. For browser-based Linux development, follow the [Codespaces walkthrough](codespaces.md); SOLIDWORKS checks still run on your local Windows PC.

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
