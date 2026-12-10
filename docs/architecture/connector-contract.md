# Connector Contract v0.1

The connector contracts in `src/core/contracts/` describe application identity,
lifecycle, operations, classification, schema boundaries, and predictable
results. The in-memory registry in `src/core/registry/` validates metadata,
rejects duplicate stable IDs, discovers connectors in ID order, reports their
current status, and waits for disposal before removing a connector. Its public
methods are `registerConnector`, `discoverConnectors`, `getConnector`,
`getConnectorStatus`, and `unregisterConnector`.

## Identity and lifecycle

A connector declares a stable lowercase ID, a human-readable name and
description, its declared version, the application name and optional
application version, and its implementation version. Lifecycle methods
initialize the connector with a result, expose a status, and dispose it.
Registering a connector does not initialize it.

## Operation classifications

Every operation has a stable ID, display metadata, input/output schemas, an
approval declaration, and optional timeout metadata.

- `READ` describes inspection with no intended application-state mutation.
- `COMPUTE` describes application-owned work that may be resource intensive
  and must not silently mutate persistent project data.
- `MODIFY` describes possible application-state changes and requires a
  permission-policy reference.
- `EXPORT_EXTERNAL` describes external exports or triggers, requires a
  permission-policy reference, and must declare human approval.

Classification is descriptive metadata, not a safety guarantee or enforcement
mechanism. In particular, `READ` does not prove that data access is safe.
Callers must validate untrusted inputs against the declared schema before use
and apply real authorization and approval controls at the execution boundary.
Schema validation helpers return safe validation failures without exposing
parser details.

## Results and limitations

`ConnectorResult<T>` distinguishes successful values from validation,
permission, approval, application-availability, timeout, and internal
connector failures. Error descriptions should be safe for callers and must not
include secrets, credentials, or sensitive filesystem details.

The registry is in-memory and local. It does not load plugins, execute
operations, enforce permission policies, request approval, restrict filesystem
access, or mediate network and shell access. Connectors must continue to use
their application's own computation engine. This v0.1 foundation is not
production-ready.
