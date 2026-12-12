# Architecture Overview

## Current architecture

The current prototype has one local stdio MCP server. It registers tools, resources, and prompts through the official MCP TypeScript SDK.

```text
MCP host / AI client
        |
        | MCP over stdio
        v
src/server.ts
        |
        +--> tools/      model-invoked actions
        +--> resources/  read-only application context
        +--> prompts/    reusable user-invoked templates
        |
        v
core/                   framework-neutral project logic
        +--> contracts/ connector identity, lifecycle, operations, and results
        +--> adapters/  portable JSON Schema validation
        +--> registry/  in-memory connector discovery and status
        +--> runtime/   in-process operation execution
```

## Intended architecture

The longer-term design is modular:

1. **Protocol adapters:** official MCP SDKs and supported transports.
2. **Core contracts:** connector identity, lifecycle, portable JSON Schema, capability metadata, and common errors.
3. **In-memory registry:** local registration with exclusive connector-instance ownership, immutable identity snapshots, stable-ID discovery, status reporting, safe unregistration, and execution leases.
4. **Execution runtime:** internal in-process handlers with input/output validation, bounded cancellation, and standardized results. Opt-in MCP examples dispatch through the governed gateway.
5. **Policy and execution gateway:** implemented server-owned grants, quotas, exact single-use approval binding, durable execution starts, recovery, and audit delivery. Windows uses a protected named pipe; Linux uses a private Unix socket. Connectors and same-account processes remain trusted.
6. **Interoperability:** units, coordinate frames, timestamps, and artifact references.
7. **Connectors:** packages that adapt existing engineering and scientific applications.
8. **Optional developer tools:** CLI, validation harness, and visual studio.

The core runtime should not depend on HPM, CFD, CAD, or any other single integration. Connectors should preserve each application's existing domain logic and computational engine.

## Current limitations

- No remote hosted service.
- No plugin marketplace or public registry.
- No unrestricted shell execution.
- Same-account approval is explicit confirmation, not independent human authentication. Untrusted connector isolation and remote identities are not implemented.
- Read-only SOLIDWORKS inspection is an opt-in local Windows example, not a general-purpose CAD SDK. No CAD write operations are enabled.
- No Python connector implementation.
- No claim of scientific validation from an AI-generated explanation.

## Verified development environments

GitHub Actions has passed Windows and Linux checks on Node.js 22 and 24, plus a
job that starts the checked-in dev container and runs the Linux checks inside it.
The live Codespaces browser/editor setup was also exercised on Node.js 24.22.3:
92 passed, zero failed, three Windows-only tests skipped, and formatting passed.
SOLIDWORKS remained on the local Windows PC. See [verification status](../verification-status.md)
for evidence links and remaining production acceptance work.
