# Open Engineering MCP

**An open-source foundation for connecting engineering and scientific applications to AI assistants through the Model Context Protocol (MCP).**

> **Project status:** early prototype (`0.1.0`). This repository is the beginning of the framework, not a finished platform. It contains a TypeScript MCP demonstration server with one tool, one resource, and one prompt. Its internal connector foundation includes an in-memory registry, portable JSON Schema Draft 2020-12 validation, and an in-process execution engine. The engine is not exposed through MCP and is not a security boundary. Authorization, human approval, Python support, workflow orchestration, hosted services, and engineering application integrations are not implemented.

## Why this project exists

Engineering and scientific applications often expose valuable capabilities through their own APIs, scripts, and data formats. Open Engineering MCP aims to provide reusable infrastructure for making those capabilities accessible to compatible AI applications through the open MCP standard.

The framework is intended to be application- and AI-provider-neutral. Initial examples may include aerospace, computational fluid dynamics (CFD), computer-aided design (CAD), electromagnetics, robotics, and scientific computing.

## Design principles

- **Build on MCP:** use the official protocol and official SDKs; do not create a competing protocol.
- **Preserve application engines:** connectors wrap existing applications and must not silently replace their domain-specific computation.
- **Validate boundaries:** define and validate tool inputs, outputs, units, coordinate frames, and artifact metadata.
- **Make permissions explicit:** distinguish read-only inspection from computation, modification, export, and administrative operations.
- **Keep it modular:** avoid coupling the core framework to one application, discipline, or AI provider.
- **Make results traceable:** record relevant configuration, software version, inputs, and output provenance as the project matures.

## Current implementation

The starter server demonstrates three MCP primitives:

| Primitive | Example                      | Purpose                                         |
| --------- | ---------------------------- | ----------------------------------------------- |
| Tool      | `get_project_status`         | Returns structured project metadata             |
| Resource  | `platform://overview`        | Provides a read-only project overview           |
| Prompt    | `plan-application-connector` | Guides planning for a new application connector |

It uses the official MCP TypeScript SDK v2 and runs locally over stdio. The exact SDK version is pinned in `package.json` for reproducible installs.

## Requirements

- Node.js 20 or newer (Node.js 22 is recommended)
- npm 10 or newer
- Git for version control

## Run locally

```bash
npm install
npm run typecheck
npm test
npm run dev
```

`npm run dev` starts the MCP server over standard input/output. It is designed to be launched by an MCP host or the MCP Inspector; it is not a normal web server and does not print a web URL. MCP protocol messages use stdout, so application logs must go to stderr.

To inspect the server interactively, use the official MCP Inspector in a separate terminal:

```bash
npx @modelcontextprotocol/inspector node --import tsx ./src/server.ts
```

See [Getting Started](docs/getting-started.md) for a step-by-step local setup and MCP Inspector walkthrough.

## Repository layout

```text
src/
  core/       Framework-neutral metadata, portable schema adapters, and registry
  tools/      MCP tool registration
  resources/  MCP resource registration
  prompts/    MCP prompt registration
  server.ts   stdio server entry point
tests/        Automated tests
docs/         Architecture notes and decisions
.github/      Continuous-integration workflow
```

## Roadmap

1. Establish the TypeScript MCP foundation and tests.
2. Complete the connector contract foundation and build a small, documented TypeScript SDK around it.
3. Add Python connector support without forcing Python into the core runtime.
4. Add an authorization/approval gateway, policy enforcement, audit events, and provenance.
5. Standardize engineering metadata and large-artifact references.
6. Add cross-application workflow orchestration and optional compute backends.
7. Build connector discovery and a developer studio only after the runtime contracts are stable.

Roadmap items are proposals, not existing capabilities.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For large changes, open an issue first so the design can be discussed.

## Security

Never commit passwords, access tokens, private keys, API keys, or personal data. See [SECURITY.md](SECURITY.md) for vulnerability reporting guidance.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
