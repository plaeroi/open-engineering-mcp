# Prototype handoff

The public read-only prototype is ready for controlled evaluation. This closes
the implemented prototype scope, not the entire long-term engineering framework.
Package version remains 0.1.0, Apache-2.0 remains unchanged, npm publishing is
disabled, and no production release tag is created.

## Use it

- Windows: follow the [launcher guide](windows-launcher.md). Each inspection
  needs its own explicit approval. SOLIDWORKS and CAD models stay on that PC.
- Linux/browser development: follow the [Codespaces walkthrough](codespaces.md).
  Codespaces has no connection to the local Windows COM session.
- Understand execution and development using the [workflow diagrams](workflows.md).
- Preserve evidence using [local operations and recovery](local-operations.md).

Supported runtime lines are Node.js 22.14+ within 22.x and Node.js 24.x. This
aligns the manifest, lockfile, and Windows launcher with built-in SQLite use;
Node.js 20 is no longer advertised. Exact tested patches and platform skips are
recorded in [verification status](verification-status.md), rather than implying
that every patch in those lines was individually tested.

## Verified foundation

The implementation includes server-owned grants, single-use bound approvals,
request snapshots, registry generations and leases, quotas, durable execution
journaling, crash recovery, exclusive ownership, bounded audit storage, and
protected local approval IPC. SOLIDWORKS examples read document title/type,
configuration metadata, and length units. Reviews show the bound title and action.
No generic shell tool, CAD write operation, or remote approval bridge is enabled.

CI runs Windows and Linux on Node.js 22 and 24 plus an actual dev-container
smoke test. Matrix jobs now collect independent results instead of cancelling
siblings on their first failure; all jobs have bounded runtime. CI results are
commit-specific and linked in the verification notes.

## Security reporting

Private vulnerability reporting was enabled and verified on GitHub on
13 December 2026. Use [Report a vulnerability](https://github.com/plaeroi/open-engineering-mcp/security/advisories/new).
No new credentials, collaborators, or access permissions were created.

## Gates before production deployment

- Run live alternate-account and remote-host Windows access attempts in an
  appropriate test environment. Native DACL/SID and remote-rejection flag checks
  passed, but these do not replace live identity tests.
- Decide deployment-specific storage budget, retention, backup/restore and
  reconciliation procedures. The archive has a default main-database cap, not
  a whole-directory quota; there is no automatic destructive history purge.
- Resolve or explicitly accept the same-path document-reopen identity limitation.
- Use OS/process isolation before trusting hostile connectors or same-account code.

Those gates are not marked complete. Python SDKs, application orchestration,
artifact interoperability, and developer studio are future roadmap work, not
missing acceptance checks for this read-only prototype.
