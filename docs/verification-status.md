# Verification status

This is a controlled, read-only local prototype at package version 0.1.0. It is
hosted on GitHub. No production release tag or npm publication is
claimed by these results.

## Published verification checkpoints

- [Hosted CI for f88466f](https://github.com/plaeroi/open-engineering-mcp/actions/runs/48999813068)
  passed all five jobs: Node.js 22 and 24 on Windows and Linux, plus the actual
  Codespaces dev-container smoke check. Each runtime run passed 92 tests with
  zero failures and three cases skipped for the other platform.
- A live Codespace at f88466f opened in the browser and passed the same Linux
  checks on Node.js 24.22.3: 92 passed, zero failed, three Windows-only skips.
  Formatting passed and the checkout stayed clean. The Codespace was stopped
  after testing; SOLIDWORKS and Windows approval data stayed local.
- User-run SOLIDWORKS MCP checks read a saved part's title/type, configuration
  count/name, and length units. The live document-switch negative check passed:
  an approved nose-part request did not authorize the active fuselage part.
- Audit archive capacity regressions verified the main-database page limit,
  preserved history, admission rejection, and non-destructive recovery with a
  larger budget. See [operations and recovery](local-operations.md).

A passing CI checkpoint applies to its tested commit, not automatically to later
uncommitted work. New launcher verification is reported with the local change.
The dated architecture notes are a history; older pending statements do not
supersede the evidence here.

## Remaining production acceptance

- Live Windows access attempts from a different account and a remote host.
  Native DACL/SID access checks and remote-rejection flags have passed, but are
  not presented as substitutes for those live attempts.
- Review the archive budget and backup/restore/maintenance procedure for the
  intended deployment. The archive has a 64 MiB default main-database cap;
  SQLite transient files and other databases use additional disk. Automatic
  history deletion and archive rotation are intentionally absent.
- Saved-path identity cannot distinguish closing and reopening the same path
  in the same SOLIDWORKS process. Switching to a different saved path is tested.
- Same-account approval and trusted in-process connectors do not isolate hostile
  code. Remote service deployment, Python connectors, and a general CAD SDK
  remain outside the verified implementation.

Public source visibility is an owner decision separate from production readiness.

## Local launcher verification — 12 December 2026

The Windows launcher was exercised from outside the repository with inherited
approval environment variables removed. The conversion waited for a separate
CLI approval, then returned 1.25 m for 1250 mm. Its prerequisite-only check also
passed from outside the repository without starting a runtime or creating state.
The updated direct demo's printed approval command was tested through the same
launcher approval mode.

After these changes, the full local Windows suite passed 93 of 96 tests with
zero failures and three Linux-only skips. Linux Node.js 22.24.0 and 24.24.0 each
passed 92 of 96 tests with zero failures and four Windows-only skips. Formatting
and diff checks passed. The launcher was subsequently committed as 895017c; [hosted CI](https://github.com/plaeroi/open-engineering-mcp/actions/runs/49001770133) passed all five jobs, with 93 Windows passes and 92 Linux/container passes. The skips remained platform-specific.

## Local title/action review verification — 12 December 2026

The SOLIDWORKS approval review now names the document title and specific read-only
action. Five new regressions verify all three action summaries through approval
IPC, review isolation between requests, title/token mismatch denial without
consumption, replay rejection, audit-title omission, and bounded safe rendering.
The full local Windows suite passed 98 of 101 tests, with zero failures and three
Linux-only skips. Linux Node.js 22.24.0 and 24.24.0 each passed 97 of 101 tests,
with zero failures and four Windows-only skips. Typechecking, formatting, and
diff checks passed.

Live target probes and actual MCP tool requests against the open local fuselage
part returned the title/action review for all three tools. Every request remained
pending and required approval; no CAD operation was approved or document changed.
These checks used only in-memory approval state. This review change is local,
uncommitted, and has not received a hosted CI run. Prior hosted checkpoints are
not presented as verification of this new change.

## Published approval-review checkpoint

The title/action review was committed as 38da867. The
[hosted run](https://github.com/plaeroi/open-engineering-mcp/actions/runs/49102059875)
passed all five jobs: 98 Windows tests and 97 Linux/container tests, with zero
failures and the remaining cases skipped for the other platform. This supersedes
the earlier note that the change was uncommitted and lacked hosted CI.

## Public source publication — 13 December 2026

The owner authorized public visibility after the local and hosted prototype
checks. The GitHub repository is public; the package remains private to prevent
npm publication. No production release tag was created. The production acceptance
items above still apply. Workflow diagrams are in [project workflows](workflows.md).
