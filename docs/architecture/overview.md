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
4. **Execution runtime:** in-process handlers with input/output validation, bounded cancellation, and standardized results (implemented; not exposed through MCP).
5. **Policy and execution gateway:** allowlists, least privilege, quotas, human approval, and audit events (not implemented; required before untrusted callers can invoke the runtime).
6. **Interoperability:** units, coordinate frames, timestamps, and artifact references.
7. **Connectors:** packages that adapt existing engineering and scientific applications.
8. **Optional developer tools:** CLI, validation harness, and visual studio.

The core runtime should not depend on HPM, CFD, CAD, or any other single integration. Connectors should preserve each application's existing domain logic and computational engine.

## Current limitations

- No remote hosted service.
- No plugin marketplace or public registry.
- No unrestricted shell execution.
- No authorization or human approval gateway.
- No built-in engineering application integrations.
- No Python connector implementation.
- No claim of scientific validation from an AI-generated explanation.
