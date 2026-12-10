# Connector Contracts and Execution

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
operation or make it safe. The current engine has no authorization or human
approval gateway.

## Execution architecture

`ConnectorExecutionEngine` accepts connector and operation IDs, untrusted
input, and an execution request context. It resolves a ready connector through
the registry, finds the operation descriptor, validates input, resolves an
explicitly wired in-process handler, invokes it, and validates successful
output. Handlers are kept separate from operation metadata in an
`OperationHandlerRegistry` keyed by the registered connector instance and
operation ID. The engine copies the supplied maps and validates that each
registered connector has exactly one handler for every operation. Missing or
extra bindings fail during setup; duplicate bindings supplied as a list are
rejected. A `Map` itself cannot represent duplicate keys. A connector added
after engine construction must be explicitly bound once with
`registerHandlers`; replacement connector instances do not inherit handlers
from prior registrations. There is no dynamic plugin loading or code discovery.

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

The engine is internal and is not exposed as an MCP tool or endpoint.
`MODIFY` and `EXPORT_EXTERNAL` operations can be invoked by trusted in-process
callers, but this engine does not evaluate policy metadata or request human
approval. Do not expose it to untrusted callers until a future authorization
and approval gateway mediates every invocation. Client-supplied approval
fields are rejected and are never forwarded to handlers.

The server's MCP tools, resources, and prompts remain separate from this
runtime. The engine does not provide application integrations, filesystem or
network access controls, shell execution controls, Python support, or proof of
scientific correctness. JSON Schema interoperability has not been demonstrated
by an independent second-language implementation.
