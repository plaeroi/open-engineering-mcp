# Local operations and recovery

This procedure is for the controlled local prototype, not an unattended deployment.
Keep security state outside OneDrive, Git, and other synchronized directories.
The runtime and approval CLI must run under the intended local account.

## Start and stop

Use one runtime per approval data directory. Stop a demo with Ctrl+C, or close
its MCP client's stdin and wait for the server process to exit. Do not start
another server against the same directory while shutdown is draining handlers.
A caller timeout does not prove that the underlying handler has stopped.

If startup reports `database is locked`, close the older runtime first. Do not
delete ownership.sqlite, journal files, or database files to bypass ownership.
An independent demonstration may use a fresh private directory; it does not
recover, reconcile, or replace the old directory.

## Offline backup

1. Stop all runtimes using the directory and confirm their processes exited.
   Keep the directory offline throughout the copy. If shutdown or ownership is
   uncertain, do not take a normal file-copy backup of a running SQLite database.
2. Copy the entire data directory as one backup set to private local storage.
   Preserve security.sqlite and audit.sqlite together, plus any remaining SQLite
   WAL, SHM, or rollback journal files. Do not mix files from different backups.
   Directory-copy tools do not provide a consistent snapshot while files change.
3. Protect the destination with the same account restrictions as the source.
   On Windows the runtime verifies allowed ownership/ACLs and rejects reparse
   points; on Linux use a current-user-owned directory with mode 0700.
4. Label the backup with time and runtime version. Keep it out of Git. Do not
   print approval contents, database rows, or CAD paths into routine logs.

No live user database has been backed up or replaced as part of writing this guide.

## Restore rehearsal

1. Keep the original offline backup untouched. Copy the whole backup set into a
   new private directory; never overwrite an active runtime's directory.
2. Before serving requests, check both databases with SQLite `PRAGMA integrity_check`.
   Require `ok` for each. A successful integrity check verifies database structure,
   not freshness, authorization, or absence of tampering.
3. Start one runtime against the rehearsal copy with no application clients
   connected. Normal startup performs schema checks and recovery. Pending and
   approved requests are cancelled; started executions become unknown; consumed
   approvals remain consumed. Do not restore pending requests to approved state.
4. Reconcile unknown outcomes against the engineering application's actual state.
   Never automatically repeat uncertain operations. After inspection, create a
   fresh request and approval if another operation is needed.
5. Verify archival delivery and inspect diagnostics before using the copy.
   Startup may write recovery events, so a rehearsal copy is intentionally mutable.

An older internally consistent backup cannot be reliably recognized as stale
without an independently protected checkpoint. Restoring it can lose later
execution and replay-prevention history. Do not treat a restore as proof that
an operation never happened. Preserve newer evidence and reconcile before use.

## Retention and capacity

For local evaluation, retain history indefinitely. Defaults are 10,000 approvals,
100,000 executions, and 100,000 ordinary queued audit events. Capacity rejection
must not be bypassed by deleting consumed approvals or execution records. Verified
archival delivery frees outbox space. Startup recovery evidence can exceed the
ordinary outbox guard. The audit archive main database defaults to a 64 MiB page limit. New approvals and execution starts stop with 16 pages reserved, or after an archive delivery error. Terminal security-journal writes remain available and undelivered events stay in the outbox. SQLite temporary journals and the other database files require additional disk space; this is not a whole-directory disk quota.

At capacity, stop new work and preserve a complete offline backup. There is no
automated purge, archive rotation, or approved in-place history compaction tool.
Starting a fresh directory creates a separate history; it is not transparent
maintenance of the previous one. Choose a storage budget, retention period, and
reconciliation procedure before long-running production use.

## Verification evidence

The native Windows integration test exercises orderly shutdown, paired database
copy, reopening the restored copy, and preservation of archived events. It does
not simulate every storage fault or prove rollback detection. The user-run live
SOLIDWORKS switch check on 12 December 2026 returned `not_executed`, `denied`, and
`approvalState: approved` after switching from nose to fuselage. The original
approval did not authorize the switched document.

Live alternate-account and remote-host Windows tests and hosted CI remain open.
Same-account processes and trusted in-process connectors remain inside the trust
boundary. This guide does not enable CAD writes or change approval policy.

## Audit archive budget

Set `OPEN_ENGINEERING_AUDIT_MAX_BYTES` before starting the runtime to choose a
main-database byte budget. It defaults to 67108864 (64 MiB); the minimum is
1048576 (1 MiB). Only decimal positive integers within JavaScript's safe integer
range are accepted. SQLite rounds down to whole pages. A smaller budget than
an existing database requires causes startup to fail without deleting history.

At capacity, preserve an offline paired backup and stop the old runtime. If
sufficient disk space is available, increase the setting and restart against
the same protected data directory. This is an explicit capacity increase, not
rotation or retention deletion. The runtime retries queued delivery with event
ID deduplication. Never lower the limit to try to shrink a database.

Example for a 128 MiB archive in an already configured PowerShell terminal:

```powershell
$env:OPEN_ENGINEERING_AUDIT_MAX_BYTES = '134217728'
```

A 16-page reserve is a conservative admission threshold, not a guarantee that
all already-admitted work fits into the archive. If it fills, remaining events
stay in the security outbox for later delivery. Physical disk exhaustion can
still prevent terminal persistence; such outcomes remain uncertain and require
reconciliation. Monitor available disk space for long-running use.
