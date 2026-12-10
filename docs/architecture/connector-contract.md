# Connector Contracts and Execution

The connector foundation separates portable operation metadata, registry-owned
connector lifecycle, handler implementations, and execution orchestration. Operation
schemas use immutable JSON Schema Draft 2020-12 documents; the in-memory
registry validates metadata, snapshots it at registration, and coordinates
connector availability. The snapshot includes identity, operation descriptors,
schemas, classifications, policy references, approval metadata, and timeouts.
Registry lookups expose immutable metadata and status through an operational
`ConnectorView`; neither the view nor the registered operational connector
exposes initialization or disposal methods.

## Lifecycle ownership

The trusted composition root creates operational connector objects with
`createManagedConnector(definition, lifecycle)` and registers the returned
object. The `definition` contains identity, operations, and status only. The
lifecycle adapter supplies initialization and disposal callbacks and is kept
in a registry-private `WeakMap`; it is not exposed through connector views.
The registry is the sole coordinator that invokes those callbacks. Code that
constructs the lifecycle adapter is trusted composition-root code and must not
give that capability to ordinary connector consumers. The registry cannot
prevent trusted code that already holds an adapter or its original callback
from invoking that callback directly.

Initialization is requested with `initializeConnector(id)`. Concurrent
requests share one initialization attempt; a connector already reporting
`ready` succeeds without another callback. Initialization failure is
sanitized, cached, and leaves the connector unavailable; initialization is
not implicitly retried. Execution leases are rejected while initialization
is in progress or after it fails.

Unregistration marks the connector unavailable synchronously, preventing new
initialization and execution. If initialization is in progress, unregistration
waits for it to settle; it then waits for active execution leases to drain and
invokes disposal at most once. Concurrent unregistration requests share the
same operation. After successful disposal the registration is removed; a
later unregistration returns `false`. If disposal fails, the connector remains
registered but unavailable, and a later attempt reports the failure without
calling disposal again. Retained views report `unavailable` once unregistration
starts and do not provide lifecycle methods. Initialization has no independent
timeout, so an initialization callback that never settles also blocks
unregistration and disposal indefinitely.

These are runtime guarantees enforced by the registry and the frozen
operational connector/view objects, not merely TypeScript `readonly`
conventions. They protect ordinary users of those objects, not malicious or
trusted composition-root code that retains lifecycle callback capabilities.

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
handler-supplied descriptions.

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
