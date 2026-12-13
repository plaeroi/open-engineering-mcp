# Project workflows

This is a read-only prototype. The engineering application remains authoritative.

## Governed execution

```mermaid
flowchart TD
    A[Local MCP client or Windows launcher] --> B[Identify saved document and title]
    B --> C[Validate input and check server-owned grants]
    C --> D[Create pending approval with title and read-only action]
    D --> E[User reviews and approves through the local CLI]
    E --> F[Recheck document, request binding, policy and capacity]
    F --> G{Exact valid single-use approval?}
    G -->|No| H[Do not execute; request fresh approval]
    G -->|Yes| I[Atomically consume approval and journal start]
    I --> J[Read metadata from local SOLIDWORKS]
    J --> K[Validate result and journal outcome]
    K --> L[Deliver audit events to bounded archive]
```

Timeout does not prove that underlying work stopped. Uncertain outcomes are
reconciled, not automatically retried. SOLIDWORKS runs only on the local Windows
PC; Codespaces has no bridge to its COM session or approval storage.

## Development and CI

```mermaid
flowchart TD
    A[Local checkout or Linux Codespace] --> B[npm ci]
    B --> C[Typecheck, tests and formatting]
    C --> D[Review changes]
    D --> E[Owner-authorized commit and push]
    E --> F[GitHub Actions]
    F --> G[Linux Node.js 22 and 24]
    F --> H[Windows Node.js 22 and 24]
    F --> I[Actual dev-container smoke test]
    G --> J[Review all CI results]
    H --> J
    I --> J
```

Codespaces supports portable development, static MCP discovery, and the Linux
conversion/approval example. Native Windows and SOLIDWORKS checks stay local.

## Source tree

```text
.devcontainer/             Codespaces configuration
.github/workflows/         Windows, Linux and dev-container CI
scripts/                   Windows launcher and MCP verifier
src/
  adapters/ipc/            Pinned Windows pipes and private Unix sockets
  adapters/storage/        Exclusive SQLite state and bounded audit archive
  core/approval/           Approval state machine and request binding
  core/runtime/            Governed gateway and internal execution runner
  core/registry/           Connector generations, leases and lifecycle
  connectors/              Conversion and local read-only SOLIDWORKS examples
  tools/                   Opt-in MCP tool registration
  server.ts                Local stdio server
 tests/                    Runtime, security and integration regressions
 docs/                     Setup, architecture and operations
```

Start with [Getting Started](getting-started.md), the [Windows launcher](windows-launcher.md),
or the [Codespaces walkthrough](codespaces.md). See [verification status](verification-status.md)
and [local operations](local-operations.md) for tested scope and remaining
production acceptance. These diagrams describe the implemented prototype;
Python SDKs, workflow orchestration, and developer studio remain roadmap items.
