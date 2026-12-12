import { createLengthConverter } from "./length-converter.js";
import { ConnectorRegistry } from "../core/registry/connector-registry.js";
import {
  createLocalExecutionGateway,
  type ExecutionSecurityStore,
} from "../core/runtime/execution-gateway.js";
import {
  createInternalExecutionRuntime,
  type OperationHandler,
} from "../core/runtime/internal-execution-runner.js";

export function createEngineeringExample(store: ExecutionSecurityStore) {
  const { connector, operation, convert } = createLengthConverter();
  const { identity } = connector;
  let calls = 0;
  const countedConversion: OperationHandler = (input, context) => {
    calls++;
    return convert(input, context);
  };
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector);
  const { executeGoverned } = createInternalExecutionRuntime(
    registry,
    new Map([[connector, new Map([[operation.id, countedConversion]])]]),
  );
  const createGateway = () =>
    createLocalExecutionGateway({
      registry,
      executeGoverned,
      principal: () => "engineering-reviewer",
      resolveResources: ({ input }) =>
        input &&
        typeof input === "object" &&
        "project" in input &&
        typeof input.project === "string"
          ? [input.project]
          : undefined,
      grants: [
        {
          principalId: "engineering-reviewer",
          connectorId: identity.id,
          operationId: operation.id,
          resourceIds: ["bench-design"],
        },
      ],
      describeApproval: ({ input }) =>
        input &&
        typeof input === "object" &&
        "millimetres" in input &&
        typeof input.millimetres === "number"
          ? "Convert " + String(input.millimetres) + " mm to metres for bench-design."
          : undefined,
      policy: () => ({ version: "1", approvalRequired: true }),
      store,
      approvalTtlMs: 300_000,
      limits: { global: 1, principal: 1, connector: 1, operation: 1 },
    });
  return {
    gateway: createGateway(),
    createGateway,
    invocationCount: () => calls,
    request: {
      requestId: "convert-bench-length",
      connectorId: identity.id,
      operationId: operation.id,
      input: { project: "bench-design", millimetres: 1250 },
    },
  };
}
