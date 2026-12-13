# Connector Contracts and Execution

For the latest verified scope and remaining release gates, see [verification status](../verification-status.md). The dated checkpoints below preserve development history; earlier pending statements are superseded by later verified results.

The connector foundation separates portable operation metadata, registry-owned
connector lifecycle, handler implementations, and execution orchestration.
Operation schemas use immutable JSON Schema Draft 2020-12 documents; the
in-memory registry validates metadata, snapshots it at registration, and
coordinates connector availability. The snapshot includes identity, operation
descriptors, schemas, classifications, policy references, approval metadata,
and timeouts.
Registry lookups expose immutable metadata and status through an operational
`ConnectorView`; neither the view nor the registered operational connector
exposes initialization or disposal methods.

## Lifecycle ownership

The trusted composition root creates operational connector objects with
`createManagedConnector(definition, lifecycle)` and registers the returned
object. The factory copies and freezes the declared identity fields; later
changes to the caller's identity object cannot change the managed connector's
ID. The `definition` contains identity, operations, and status only. Operation
metadata is deeply snapshotted and frozen when registered.

The lifecycle adapter supplies initialization and disposal callbacks and is
kept in a module-private `WeakMap`. A second module-private ownership map binds
each managed connector object to at most one registry. Ownership is reserved
synchronously only after registration validation succeeds. It remains held
through initialization, execution leases, and disposal; failed disposal keeps
the unavailable registration and its ownership. Ownership is released only
after disposal succeeds and the registration is removed. Re-registration of a
disposed managed object is rejected because its lifecycle adapter has been
retired.

The registry is the lifecycle coordinator for ordinary users of the managed
connector and its views. The trusted code that creates a lifecycle adapter
necessarily retains its original callback references and can invoke them
directly; it must not share those references with ordinary connector
consumers. This guarantee is an architectural trust boundary, not a way to
revoke callbacks already held by trusted code.

Registration accepts two initial states:

- `uninitialized`: the registry can initialize it with
  `initializeConnector(id)`.
- `ready`: the registry adopts it as already initialized and does not invoke
  the initialization callback. The trusted composition root is responsible
  for establishing that ready state before registration. This preserves
  pre-initialized connectors without initializing them twice.

Registration rejects `initializing`, `unavailable`, and `disposed` states.
Concurrent initialization requests share one attempt. A failed initialization
is sanitized and cached, leaves the connector unavailable, and is not
implicitly retried. Execution leases are rejected during initialization and
after initialization failure.

Unregistration marks the connector unavailable synchronously, preventing new
initialization and execution. If initialization is in progress, unregistration
waits for it to settle; it then waits for active execution leases to drain and
invokes disposal at most once. Concurrent unregistration requests share the
same operation. After successful disposal and removal, a later unregistration
returns `false`. If disposal fails, the connector remains registered but
unavailable, retains ownership, and cannot be disposed again by a later call.
Retained views report `unavailable` once unregistration starts and do not
provide lifecycle methods.

Neither initialization nor disposal has a timeout. If either callback never
settles, unregistration remains pending, the connector remains unavailable,
and ownership stays held. A pending disposal is not reported as successful.
The registry does not claim that a callback stopped when a caller stops
waiting; no caller wait timeout is currently provided.

These are runtime guarantees for registry ownership, identity snapshots, and
public views, not merely TypeScript `readonly` conventions. The factory's
identity snapshot is frozen; operation metadata is deeply frozen in the
registered view.

## Metadata and classification

Each operation declares a stable ID, display metadata, input/output schemas,
approval metadata, optional timeout, and one classification:

- `READ`: no intended application-state mutation.
- `COMPUTE`: application-owned work, potentially resource intensive, with no
  intended persistent-state mutation.
- `MODIFY`: may change application or project state.
- `EXPORT_EXTERNAL`: may export data or trigger external effects.

Classification and approval fields are metadata only. They do not authorize an
operation or make it safe. The current runner has no authorization or human
approval gateway.

## Execution architecture

The internal runner accepts connector and operation IDs, untrusted input, and
an execution request context. It resolves a ready connector through the
registry, finds the operation descriptor, validates input, invokes an explicitly
bound in-process handler, and validates successful output.

The internal composition factory, `createInternalExecutionRuntime`, returns an
execution-only runner and a separate `registerHandlers` function for setup.
Only setup code should retain that function. Tests currently provide all
composition. The MCP server does not construct the runtime. The factory also
provides an internal governed dispatch function for the gateway, which accepts
the validated snapshot and a final start hook.

Handlers are kept separate from operation metadata in an
`OperationHandlerRegistry` keyed by connector instance and operation ID. Setup
copies the supplied maps and validates that each registered connector has exactly
one handler for every operation. Missing or extra bindings fail during setup.
Duplicate bindings supplied as a list are rejected. A `Map` itself cannot
represent duplicate keys. A connector added after runtime creation must be
explicitly bound once with `registerHandlers`. Replacement connector instances
do not inherit handlers from prior registrations. There is no dynamic plugin
loading or code discovery.

The registry's `getConnector` and execution lease APIs return a
`ConnectorView`. Operational connector references created by
`createManagedConnector` also omit lifecycle methods, so retaining either
reference does not provide a direct route to initialization or disposal.

Handlers receive validated JSON input and a derived context containing the
request ID, connector and operation IDs, an `AbortSignal`, and the effective
deadline when present. The caller supplies a unique request ID; it is
correlation metadata, not an identity or authorization claim. Host principal
identity is not currently supported. Handlers return the existing
`ConnectorResult` shape. A
successful handler value must be JSON-serializable and match the operation's
output schema before it can be returned as success. TypeScript application
types must be encoded/decoded by a separate application adapter.

## Invocation lifecycle and errors

1. Acquire a registry execution lease; the connector must be `ready`.
2. Resolve the operation and validate its input schema.
3. Recheck connector availability and resolve its explicitly wired handler.
4. Invoke the handler with validated input and cancellation context.
5. Sanitize handler failures, or validate successful output.
6. Return a standardized result; no operation is automatically retried.

Execution errors use stable `ConnectorResult` codes such as
`CONNECTOR_NOT_FOUND`, `CONNECTOR_UNAVAILABLE`, `OPERATION_NOT_FOUND`,
`INPUT_VALIDATION_FAILED`, `OUTPUT_VALIDATION_FAILED`, `EXECUTION_FAILED`,
`EXECUTION_TIMEOUT`, and `EXECUTION_CANCELLED`. Error descriptions are fixed,
safe messages and never interpolate raw input, stack traces, or
handler-supplied descriptions. Caller-value failures (`VALIDATION_FAILED`,
`INVALID_JSON_VALUE`, and `VALIDATION_LIMIT_EXCEEDED`) map to the appropriate
input/output validation code. Validator or schema infrastructure failures,
including compiled-schema cache exhaustion, map to `EXECUTION_FAILED` rather
than blaming the caller's input or handler output.

## Deadlines, cancellation, and lifecycle

The effective deadline is the earlier of the request's absolute deadline and
the operation's `timeoutMs`. The operation timeout begins after input
validation and handler resolution, immediately before the final readiness
check and invocation scheduling. If cancellation or expiry happens before
invocation, the handler is not called and the result reports
`termination: "not_started"`.
After invocation, caller cancellation and deadline expiry abort the handler's
derived signal and return promptly with `termination: "unconfirmed"`. An abort
request is best-effort; it does not prove that the underlying application
operation stopped. If timeout and caller cancellation race, the first
interruption observed by the event loop wins; a later interruption does not
replace the result. There is no priority guarantee for events scheduled for
the same deadline.

The registry prevents new leases after unregistration begins and waits for
initialization and active handler promises to settle before calling disposal.
A lease remains held after the caller receives a timeout/cancellation result
until the handler settles. A handler that never settles therefore also
prevents safe disposal. Disposal exceptions are converted to a safe registry
error; connector exception messages are not returned to callers.

Independent executions may overlap. There is no queue, concurrency quota,
retry policy, forced termination, or distributed job system. The execution
context currently has no trusted principal identity.

## Security boundary and limitations

The runner has no supported package or MCP entry point. Its source-level
composition boundary provides no isolation from hostile in-process code.
`MODIFY` and `EXPORT_EXTERNAL` operations can be invoked by trusted in-process
callers, but this runner does not evaluate policy metadata or request human
approval. Do not expose it to untrusted callers until a future authorization
and approval gateway mediates every invocation. Client-supplied approval
fields are rejected and are never forwarded to handlers.

The server's MCP tools, resources, and prompts remain separate from this
runtime. The runner does not provide application integrations, filesystem or
network access controls, shell execution controls, Python support, or proof of
scientific correctness. JSON Schema interoperability has not been demonstrated
by an independent second-language implementation.

## Governed execution foundation

The gateway is exercised through internal integration tests. It requires trusted
composition for identity, authorization, policy, key material, concurrency
limits, and persistence. A caller receives an approval ID when a decision is
needed and resubmits the same request after a trusted decision. There is no
execution lease or quota reservation between submissions. Binding covers the
registration, policy version, resolved resource IDs, schema documents and revisions, and the
exact frozen input passed to the handler.

Governed dispatch uses an expected-registration lease. It rechecks the
principal, resource IDs, grants, and policy before reserving quota. SQLite consumes approval
and records execution start with its audit events in one transaction. Handler
settlement releases quota and lease even if the caller already received an
unknown outcome. Startup recovery cancels outstanding approvals and marks
unfinished executions unknown. It does not retry connector work.

The SQLite adapter accepts a host-owned connection. The ownership adapter first
holds an exclusive transaction on a separate rollback-journal SQLite file in
the same private local data directory. It opens the security store only after
acquiring that lock, and holds the lock until the security connection closes.
The configured directory must be on a local filesystem, protected from
untrusted modification, and shared by all server invocations for the profile.
The server shutdown path must stop dispatch and drain work before closing the
owned store. The opt-in MCP startup path composes this adapter before it opens the approval listener.

Integration tests cover clean reopen and forcibly terminating a process with
durable execution-start state. A competing process is excluded during
ownership, and recovery cancels outstanding approvals, preserves consumed
ones, and changes interrupted executions to unknown. This does not exercise
power loss or filesystem failure. Clock rollback against the current database
causes writes to fail closed. Restoring an older copy of the database can also
restore its clock watermark, so this check does not detect database rollback.

Approval summaries expose connector ID, operation ID, expiry, revision, and
state without arguments or binding digests. The Windows named-pipe primitive
uses a protected DACL for the current SID and LocalSystem and requests kernel
rejection of remote clients. A PowerShell 7 helper forwards bounded, length-prefixed messages to the
server-owned approval service over private child-process standard streams. It
supports only list, get, and revision-checked decisions. The helper allows one
local client at a time, with a timeout and a delay between connections. The Windows MCP server starts the helper only when explicitly configured. The Windows smoke test inspects
the live DACL, verifies first-instance protection, and queries the kernel
remote-rejection flag. The native same-user approval test passed in a regular
Windows session. Live connections from a second account and a remote host have
yet to be tested. Processes running as the same
user are inside the trust boundary. Production connection selection,
production connector resource resolvers and grant configuration are still pending.

### Local approval CLI

The Windows CLI can list pending requests, inspect a request, or explicitly
approve or reject the revision it displayed. It connects to the named pipe and
does not open the database. For each fresh listener, use the pipe name and
process pin from trusted server setup. The pin contains the process ID and
creation time. The client checks the pin against the process and uses Windows
to verify the server PID on the same pipe handle before sending any request.
It holds a process handle while it makes the exchange. Set
OPEN_ENGINEERING_APPROVAL_PWSH to the absolute path of a trusted PowerShell 7
executable. Read the pin from the server startup message in a terminal or trusted MCP host log.

```powershell
npm run approvals -- <pipe-name> <listener-pin> list
npm run approvals -- <pipe-name> <listener-pin> get <approval-id>
npm run approvals -- <pipe-name> <listener-pin> approve <approval-id> <revision>
npm run approvals -- <pipe-name> <listener-pin> reject <approval-id> <revision>
```

If a decision receives no complete response, inspect the request state before
trying again. To enable the local listener, set OPEN_ENGINEERING_APPROVAL_DATA_DIR to an
existing private directory on a local drive outside OneDrive and set
OPEN_ENGINEERING_APPROVAL_PWSH to the PowerShell 7 executable. The opt-in
runtime uses built-in Node SQLite when available. Start the MCP server as usual
and obtain the pipe name and process pin from its trusted stderr startup
message. The ordinary MCP launch exposes the static capabilities. On
shutdown, the listener stops before the server releases database ownership. The opt-in native Windows test starts the listener and uses the CLI
against a test approval.

### Approval storage capacity

The store defaults to a maximum of 10,000 approval records across all states.
Trusted composition can choose a different positive limit. Request creation
checks capacity inside the same transaction as insertion and audit. At capacity,
new approval requests fail closed. Consumed approval history remains available
for replay protection. An operator retention and archival procedure is still
required before production deployment. This limit bounds approval records;
execution journals and audit retention need their own capacity policy.
The opt-in Windows runtime delivers queued audit events to a separate
audit.sqlite file in the configured data directory. It checks the queue at
startup and once per second, and waits for any active batch during shutdown.
A matching archived event can be acknowledged again after interruption. An
ID collision with different content leaves the event queued and reports a
delivery error. Keep the archive and security database together during backup
and restore. Archive retention and rotation remain operator decisions.

### Offline backup and restore

For a planned backup, stop the server cleanly and keep it stopped while copying.
Copy security.sqlite and audit.sqlite together into a new private backup
directory. If SQLite sidecar files remain after shutdown, preserve the original
directory and resolve the unclean shutdown before taking a main-file-only
backup. Never delete sidecars to make a backup appear clean. The ownership
database is local coordination state and is recreated when the server opens a
restored data directory.

To inspect a backup, copy the pair into a separate, empty, private local
directory and point OPEN_ENGINEERING_APPROVAL_DATA_DIR at that copy. On startup,
the security store runs its integrity check and recovery. Compare the audit
archive and any outstanding execution records before returning to service.
An older backup can omit executions that affected external systems. Reconcile
those effects against the authoritative engineering application and do not
automatically retry unresolved work. Keep the original data directory available
until the restore has been verified.

### Local execution keys and grants

The local gateway creates a fresh 256-bit HMAC key in memory for each gateway
instance. Signing keys are kept out of SQLite, logs, and configuration. A
gateway restart creates a new key, and security-store startup cancels
outstanding approvals. A replacement gateway cannot consume an approval
issued by the previous gateway. This design is for a single local gateway
lifetime.

Trusted setup supplies grants for an explicit principal, connector, operation,
and set of resource IDs. One grant must cover the entire resolved resource
set. An operation that resolves no resources needs an explicit resource-free
grant. The engineering example exercises this setup. The opt-in demos provide fixed grants for the reference conversion and local
SOLIDWORKS inspections. General connector deployment still requires trusted
configuration.

### Reference connector

The length converter in src/connectors/length-converter.ts demonstrates a
managed connector, portable input and output schemas, and a handler that
converts millimetres to metres. The integration fixture supplies the project
resource resolver and server-side grant separately. Run the standard test
suite to exercise the example through the gateway, or run the opt-in Windows
approval test to include the approval CLI and native pipe. The default MCP
server does not register this connector.

### Run the approval demo on Windows

Use Node with built-in SQLite, PowerShell 7, and a private local data directory.
Set OPEN_ENGINEERING_APPROVAL_DATA_DIR and OPEN_ENGINEERING_APPROVAL_PWSH as
above. Run npm run demo:approval from the repository. An optional argument
sets the length in millimetres. The default is 1250.

The demo prints an approval command with the current listener pin and request
revision. In a second terminal in the repository, set the same PowerShell
executable path and run that command. Return to the demo and press Enter to
submit the approved conversion. The default result is 1.25 metres. The demo
owns its selected data directory while it runs, so use a separate directory
from a running MCP server.

### Verify Windows access on one computer

Run tests/windows-approval-pipe.ps1 -SecurityOnly in PowerShell 7. The test
reads the live pipe DACL and uses Windows Authz to check read and write access
for the owner SID, LocalSystem, and an unlisted synthetic SID. It also reads
the kernel remote rejection flag and checks first-instance protection. The
synthetic context tests SID authorization without creating an account or
evaluating logon token groups. A live connection from a second account or
remote host has yet to be exercised.

### Opt-in local MCP conversion

Set the same Windows runtime variables as for the approval demo, then
configure the local MCP host to launch node --import tsx src/server.ts
--local-conversion-demo from the repository. The equivalent npm command is
npm run demo:mcp. Only use a trusted local host and a private data directory.
The server prints the listener name and pin to stderr. The convert_length tool
accepts a project and a length in millimetres. The demo grant covers the
bench-design project. When the tool returns an approval ID, inspect and approve
it through the local CLI, then resubmit the same project and length with that
approval ID. A missing approval runtime prevents this launch mode from
starting. The standard server launch exposes its static capabilities.

### Local review checkpoint — 12 December 2026

The current local review passed 85 automated tests, with three native Windows
cases gated on a regular desktop session. The user separately verified all
three SOLIDWORKS reads through the opt-in MCP server. Server shutdown now
closes the gateways to new work and waits for active underlying handlers
before releasing the security store. A caller timeout does not bypass that
drain.

The release remains a prototype. The document identity uses a saved path and
SOLIDWORKS process identity. Closing and reopening the same path within the
same process does not produce a new identity. The manual document-switch
test is deferred. Synthetic Windows SID checks and the kernel remote-rejection
setting have passed, while live connections from another account and remote
host remain untested. The Windows-only runtime and built-in SQLite path have
not established the PRD's Linux governed-execution support or full Node
compatibility matrix. Directory privacy currently relies on trusted operator
provisioning. Audit and execution history retention needs a deployment policy.
GitHub CI has been configured locally and has not run remotely. These limits
must remain visible during release review.

#### Verified local scope

The repository remains on master at ba1f242 with uncommitted implementation
changes. The default server discovery test verifies the status tool, overview
resource, and planning prompt. The opt-in conversion test exercises approval,
exact input binding, dispatch, replay rejection, and audit. User-run Windows
tests passed the native approval channel and interactive demo. User-run
SOLIDWORKS MCP checks returned the active document type, configuration count,
and length unit from an installed application.

Document binding was added after those initial SOLIDWORKS reads. The subsequent
user-run three-tool check succeeded for a saved part. The separate negative
manual switch test remains deferred. Reading target metadata before approval uses the saved path and process data for document identity, plus the title for the bound review. The path is hashed and
is excluded from ordinary approval summaries and audit events. Live data
returned by SOLIDWORKS remains authoritative for the inspected metadata.

The latest verifier message changes have passed typechecking and the standard
suite. They have not received a fresh user-run native Windows verification.
The source module rename appears as a deletion plus an untracked replacement
until Git staging records the new runner file. The untracked VS Code workspace
file has a pre-existing formatting difference and is excluded from the
project-file formatting check.

#### Remaining v0.4.0 release work

Completed locally: governed Linux runtime and IPC permissions, Windows data-directory
permission checks, Node.js 22/24 verification, and bounded approval, execution,
and ordinary audit queues. Historical test counts below record earlier increments;
the final local verification section records the latest complete suite.

Still required before declaring production release:

- Review the saved-path identity limitation for the intended deployment. The live document-switch check passed; see the checkpoint below.
- Exercise live alternate-account and remote-host Windows access when a suitable
  environment is available. Existing ACL and remote-rejection checks do not replace
  these live tests.
- Choose deployment-specific archive storage, retention, and restore procedures.
  Local evidence is retained indefinitely; automatic archive rotation is absent.
- Run the configured hosted CI workflow after publication is authorized.

The local prototype is suitable for controlled read-only evaluation. These open
items prevent declaring the full v0.4.0 production acceptance criteria complete.

### Linux local approval runtime

On Linux, set OPEN_ENGINEERING_APPROVAL_DATA_DIR to an existing local directory
owned by the current user with mode 0700. The runtime creates a fresh private
socket subdirectory and a mode-0600 socket. It reuses the approval store,
ownership lock, and audit archive. The CLI accepts the printed socket path and
device/inode pin in place of the Windows pipe name and process pin. PowerShell
is required only for Windows. Processes running as the same account remain
inside the trust boundary. The Linux integration tests cover permissions,
CLI inspection, decision persistence, runtime startup, and socket cleanup.

### Verified Linux runtime matrix

Ubuntu 26.04.1 under WSL 2 passed typechecking and 88 tests on Node.js
24.24.0 and 22.24.0. Three native Windows cases were skipped on Linux.
Node.js 22.24.0 also passed a fresh npm ci in the Linux verification copy.
Both runtimes were downloaded from nodejs.org and checked against their
published SHA-256 manifest. The Node.js 22 driver reports built-in SQLite as
experimental. These results cover the two tested patch versions. The Node.js
20 manifest floor remains historical and has not been verified for governed
execution. Native Windows Node.js 22 verification is recorded in the next section.

### Windows Node.js 22 verification and local retention policy

Portable Windows Node.js 22.24.0 passed typechecking and 85 standard tests.
All four native Windows approval tests passed separately outside the
AppContainer, including the actual MCP conversion and interactive demo.
The installed system runtime was left in place. Node.js 22 reports SQLite as
experimental.

The local prototype retains approval history, execution journals, and the
audit archive indefinitely until the operator authorizes a retention change.
Approval history has the existing 10,000-record capacity limit. Audit outbox
entries are removed after verified archival delivery. Consumed approvals and
unknown executions are retained for replay prevention and reconciliation.

Before a planned long-running deployment, choose an audit storage budget and
retention period appropriate to the project. Take an offline paired backup
before maintenance, verify the restored copy, and reconcile unknown outcomes.
Automatic age-based deletion and archive rotation are pending. This local
policy preserves evidence but does not bound total audit disk growth.

The execution journal defaults to 100,000 retained records. Trusted composition
can choose another positive limit. New execution starts fail closed at capacity
before consuming an approval. Terminal writes for existing executions remain
available. Completed records count toward the limit so the journal stays
bounded until an operator-reviewed maintenance policy is implemented. The
100,000-record default is a prototype capacity choice, not a retention period.

The execution journal capacity regression passed on Ubuntu with Node.js
22.24.0 and 24.24.0. Each run passed 89 tests, with three Windows cases skipped.
The locally configured CI matrix now covers Node.js 22 and 24 on both Linux
and Windows and uses npm ci for lockfile-based installation. Hosted results
remain pending authorization to publish the repository.

### Final local verification — 12 December 2026

The final 93-test suite passed typechecking and completed with 90 passes,
zero failures, and three platform-specific skips on native Windows, Ubuntu
WSL with Node.js 22.24.0, and Ubuntu WSL with Node.js 24.24.0. Windows skips
Linux socket cases; Linux skips native Windows cases. Native Windows approval
and MCP conversion checks ran outside the AppContainer. Hosted CI has not run.

The audit outbox now defaults to a 100,000-event capacity. Ordinary audited
mutations fail closed and roll back when the queue is full; archival delivery
frees capacity. A regression verifies that a blocked approval decision stays
pending and succeeds after delivery. Startup recovery evidence can exceed this
ordinary-write guard. The archive itself still has no byte limit or automatic
rotation, so this guard does not bound total disk usage.

Local status: controlled read-only evaluation is verified. Production release
is not declared complete. Remaining acceptance work includes the deferred live
document-switch check, alternate-account/remote-host Windows validation,
operator-approved archive maintenance and restore policy, and hosted CI once
publication is authorized. Saved-path identity does not distinguish reopening
the same document path within the same SOLIDWORKS process. No CAD write tools
are enabled. No commit or push was performed.

### Live document-switch checkpoint — 12 December 2026

The user activated the saved nose part, requested and approved the MCP inspection,
then activated fuselage before resubmitting. The verifier returned
`not_executed`, `reason: denied`, and `approvalState: approved`, and reported PASS.
This closes the previously deferred live document-switch check. Earlier references
to its pending status are historical. Reopening the same path in the same process
remains a documented identity limitation.

See [local operations and recovery](../local-operations.md) for shutdown, offline
paired backup, isolated restore rehearsal, uncertain-outcome reconciliation, and
capacity procedures. No history deletion or retention automation was introduced.

### Pre-upload Windows security recheck — 12 December 2026

The direct native security script found that a competing single-instance pipe
can fail with ERROR_PIPE_BUSY (231), as well as ERROR_ACCESS_DENIED (5). The test
now accepts either explicit rejection code; unrelated errors and a successful
competing open still fail. The native DACL, SID authorization, first-instance
rejection, remote-rejection flag, and local IO checks then passed.

This is a Windows test compatibility fix, not a pipe-permission change. Live
connections from another account or remote machine have not been performed.
Hosted CI cannot be completed locally and must follow the authorized first push.
The pre-upload local retention policy remains evidence-preserving indefinite
retention with bounded approval/execution/outbox records and no automatic purge.
It is suitable for the controlled prototype, not an unattended production claim.

### Bounded audit archive

The runtime now applies a default 64 MiB SQLite main-database page limit to
audit.sqlite. OPEN_ENGINEERING_AUDIT_MAX_BYTES selects an integer budget of at
least 1 MiB. Admission of new approvals and execution starts stops within 16
pages of the cap, or following archive delivery failure. Existing execution
terminal journaling is not gated. SQLite refuses archive growth beyond the page
limit; failed delivery leaves the event queued. Duplicate delivery is checked
against the original event fields. No archive events are automatically deleted.

This supersedes earlier statements that the archive has no size limit. SQLite
transient journals and the security/ownership databases are additional storage,
so the page limit is not a whole-directory byte quota. Raising the budget on a
stopped runtime permits a non-destructive restart and queued-delivery retry.
See local-operations.md for the explicit recovery procedure.

Verification after archive capacity enforcement: native Windows and Ubuntu WSL
Node.js 22.24.0 and 24.24.0 each passed typechecking and 92 of 95 tests, with zero
failures and three tests skipped for the other platform. New regressions cover
hard page limits, history retention, delivery retry after a larger budget,
deduplication/collision rejection, and admission denial without consuming an
approval or blocking terminal execution evidence. Formatting and diff checks pass.

### Document title and action in SOLIDWORKS approval reviews

The target probe now captures GetTitle() with the existing document token before
requesting approval. Each document operation uses input schema revision 2.0.0:
both documentToken and documentTitle are required and included in the immutable
HMAC-bound request. The public MCP tool arguments remain an optional approvalId;
the application supplies target metadata. A title/token mismatch cannot consume
an existing approval. A fresh request is required after the document or title
changes. Restart old waiting demos after updating the source.

Review text identifies a read-only title/type, configuration count/name, or
length unit code/name action and quotes the title. It retains the existing
200-character printable-ASCII storage constraint. Control characters, quotes,
backslashes, and Unicode/bidi characters are escaped; long titles are marked
with an ellipsis without splitting escapes. The title is retained in the local
approval review and returned to the requester and approval CLI get response.
Full document paths and tokens are not exposed in that review. Audit archive
events continue to contain IDs/state transitions, not document titles.

This is target identification before approval, not authorization to read other
CAD metadata or modify the model. The existing helper token recheck, separate
Windows approval channel, single-use consumption, and opt-in MCP boundary remain.
The units operation's description and approval reason now correctly describe
units rather than configurations.
