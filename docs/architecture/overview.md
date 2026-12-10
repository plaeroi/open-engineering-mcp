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
        +--> registry/  in-memory connector discovery and status
```

## Intended architecture

The longer-term design is modular:

1. **Protocol adapters:** official MCP SDKs and supported transports.
2. **Core contracts:** connector identity, lifecycle, schemas, capability metadata, and common errors (v0.1 foundation implemented).
3. **In-memory registry:** local registration, stable-ID discovery, status reporting, and safe unregistration (implemented; no plugin loading).
4. **Policy and execution boundary:** allowlisted actions, least privilege, quotas, approvals, and audit events (not implemented; contract metadata is not enforcement).
5. **Interoperability:** units, coordinate frames, timestamps, and artifact references.
6. **Connectors:** packages that adapt existing engineering and scientific applications.
7. **Optional developer tools:** CLI, validation harness, and visual studio.

The core runtime should not depend on HPM, CFD, CAD, or any other single integration. Connectors should preserve each application's existing domain logic and computational engine.

## Non-goals for the first milestone

- No remote hosted service.
- No plugin marketplace or public registry.
- No unrestricted shell execution.
- No automatic modification of connected applications.
- No claim of scientific validation from an AI-generated explanation.
