# Open Engineering MCP

Developers integrating engineering tools can start with this **experimental preview**. Connect local engineering tools to MCP clients with explicit approval for supported operations.

[Release notes](RELEASE_NOTES.md) · [Wider ecosystem and tested integrations](ECOSYSTEM.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0 license](LICENSE)

## First run and checks

From a clean checkout with Node.js 24 and npm, run the following commands. Use a fresh working directory for examples that write results.

```shell
npm ci
npm run check
```

The default server exposes project information and planning. The conversion demo requires approval. SOLIDWORKS inspection is optional and read-only.

**An open-source foundation for connecting engineering and scientific applications to AI assistants through the Model Context Protocol (MCP).**

> **Project status.** Early local prototype at package version 0.1.0, not a production release. The default MCP server exposes static project information and a planning prompt. Opt-in examples add governed length conversion and three read-only SOLIDWORKS checks, with a separate local approval for each request. Approval persistence, execution recovery, and audit storage are implemented. See [limitations and local operations](docs/local-operations.md) before evaluation.

## Why this project exists

Engineering and scientific applications often expose valuable capabilities through their own APIs, scripts, and data formats. Open Engineering MCP aims to provide reusable infrastructure for making those capabilities accessible to compatible AI applications through the open MCP standard.

The framework is intended to be application- and AI-provider-neutral. Initial examples may include aerospace, computational fluid dynamics (CFD), computer-aided design (CAD), electromagnetics, robotics, and scientific computing.

See the [prototype handoff](docs/prototype-handoff.md) for setup, verified scope, and remaining production gates.

## Workflow diagrams

See the [execution workflow, development flow, and source tree](docs/workflows.md).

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

- Node.js 22.14 or newer in the 22.x line, or Node.js 24.x, with built-in SQLite. Exact tested patches are recorded in the verification notes.
- npm 10 or newer
- Git for version control

## Run locally

```bash
npm ci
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

## Develop in Codespaces

A checked-in Linux / Node.js 24 dev container installs dependencies with `npm ci`.
Follow the [Codespaces walkthrough](docs/codespaces.md) to create an environment,
run checks, and try Linux approvals. SOLIDWORKS and its Windows approval service
stay on your local PC; no cloud-to-PC bridge is configured.

## Windows launcher

From PowerShell, start the local menu with `pwsh -NoProfile -File ./scripts/start-local.ps1`.
Choose conversion or a read-only SOLIDWORKS check. The launcher resolves the repository,
PowerShell 7, and local approval storage. It prints a complete second-terminal command;
no approval is automatic. See [Windows launcher instructions](docs/windows-launcher.md)
for a command that works from any folder, prerequisite checks, and recovery guidance.

## Try the Windows approval demo

Use a regular Windows PowerShell 7 session, a Node.js runtime with built-in
SQLite, and a private local directory. Set OPEN_ENGINEERING_APPROVAL_DATA_DIR
to that directory and OPEN_ENGINEERING_APPROVAL_PWSH to the absolute path of
PowerShell 7. Run npm run demo:approval from the repository with an optional
length in millimetres. The demo prints a pinned approval command. Run that
command in a second terminal with the same PowerShell executable setting, then
press Enter in the demo. The default input is 1,250 mm and the result is 1.25 m.

To inspect an installed copy of SOLIDWORKS, run the command below.

```powershell
npm run demo:approval -- --solidworks
```

Use it
with the same Windows setup. After local approval, the connector reads the
product and file version from the executable in the standard install
directory. The program does not open SOLIDWORKS or read CAD models.

For active-document inspection, start SOLIDWORKS normally and open a part,
assembly, or drawing you are comfortable inspecting. Use the same Windows
account and elevation level for SOLIDWORKS and the demo. Run
npm run inspect:solidworks using the same Windows approval
setup. Approve the request with the command printed by the demo and keep the
intended saved document active until the result appears. Approval is bound to
the document path, the running SOLIDWORKS instance, and the captured title. The approval review displays the read-only action and document title; control characters are escaped and long titles are visibly shortened. Switching to a different
document requires a fresh approval. The result contains the title and type.
If SOLIDWORKS is unavailable to the current session or has no active document,
the connector returns that status. It attaches to an existing COM session and
reads metadata without opening, editing, saving, or closing CAD documents.

With a part active, run npm run inspect:solidworks-part for the total
configuration count and active configuration name. Approve it using the same
two-terminal workflow. If an assembly or drawing is active, the command
returns the status not_a_part.

To expose all three SOLIDWORKS inspections to a trusted local MCP client, use
npm run mcp:solidworks with the same Windows approval environment. For a
direct check without configuring an MCP client, open a test part and run
npm run verify:mcp:solidworks. The verifier launches the actual MCP server
and prints a separate approval command for each check. Approve each in a
second terminal before pressing Enter in the verifier.

Read the [connector contract and Windows setup](docs/architecture/connector-contract.md).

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
4. Finish production configuration and verification for governed connector execution.
5. Standardize engineering metadata and large-artifact references.
6. Add cross-application workflow orchestration and optional compute backends.
7. Build connector discovery and a developer studio only after the runtime contracts are stable.

Local governed conversion has been verified on Windows and Ubuntu under WSL 2. SOLIDWORKS inspection requires Windows and an installed, licensed SOLIDWORKS session. The security check
uses Windows authorization to evaluate an unlisted identity and reads the
kernel setting that rejects remote clients. Live tests from another account or
machine remain open for release review, along with connector grants and audit
retention and restore policies for the intended deployment.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For large changes, open an issue first so the design can be discussed.

## Security

Never commit passwords, access tokens, private keys, API keys, or personal data. See [SECURITY.md](SECURITY.md) for vulnerability reporting guidance.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).

The opt-in SOLIDWORKS MCP server also offers solidworks_part_units. It returns
the numeric length unit code and its name from the installed SOLIDWORKS API
constants, such as swMM for millimetres. Run npm run inspect:solidworks-units
for the standalone check, or npm run verify:mcp:solidworks to test all three
MCP inspections with a separate Windows approval for each.

## Local verification and first publication

The [approval-review CI checkpoint](https://github.com/plaeroi/open-engineering-mcp/actions/runs/49102059875)
passed all five jobs: Windows Node.js 22/24 (98 passed, three Linux-only skips),
Linux Node.js 22/24 and the dev container (97 passed, four Windows-only skips).
All had zero failures. A live Codespace was also verified at the earlier
f88466f checkpoint and stopped afterward. Live SOLIDWORKS title/action previews
and document-switch rejection were verified on the local Windows PC.

The repository is public as an early prototype. The npm package remains private and is not published to npm. Public source hosting does not imply production readiness. See the [first GitHub upload checklist](docs/first-github-upload.md)
for the files to review and the remaining release limitations.

The audit archive defaults to a 64 MiB main-database limit. New governed work
stops at the admission threshold or after archive delivery failure; existing
history is retained. See [capacity and recovery](docs/local-operations.md#audit-archive-budget)
for configuration, additional SQLite disk usage, and restart procedures.
