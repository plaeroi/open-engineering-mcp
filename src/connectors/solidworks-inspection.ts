import {
  createSolidWorksDocumentInputSchema,
  formatSolidWorksApprovalReview,
  solidWorksDocumentInput,
} from "./solidworks-document-review.js";
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as z from "zod/v4";
import type { OperationDescriptor } from "../core/contracts/capability.js";
import { connectorFailure, connectorSuccess } from "../core/contracts/result.js";
import { createPortableSchema, JSON_SCHEMA_DIALECT } from "../core/contracts/schema.js";
import { ConnectorRegistry, createManagedConnector } from "../core/registry/connector-registry.js";
import {
  createLocalExecutionGateway,
  type ExecutionSecurityStore,
} from "../core/runtime/execution-gateway.js";
import {
  createInternalExecutionRuntime,
  type OperationHandler,
} from "../core/runtime/internal-execution-runner.js";

const versionInfo = z.strictObject({
  product: z.string().startsWith("SOLIDWORKS").max(100),
  productVersion: z.string().min(1).max(80),
  fileVersion: z.string().min(1).max(80),
});
const documentToken = z.string().regex(/^[a-f0-9]{64}$/);
const targetInfo = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("ready"),
    token: documentToken,
    title: solidWorksDocumentInput.shape.documentTitle,
  }),
  z.strictObject({
    state: z.enum([
      "no_active_document",
      "session_unavailable",
      "multiple_sessions",
      "not_a_part",
      "unsaved_document",
    ]),
  }),
]);
const unavailableMessage = {
  no_active_document: "Open and activate a saved SOLIDWORKS document.",
  session_unavailable: "Open SOLIDWORKS in the same Windows session.",
  multiple_sessions: "Leave one SOLIDWORKS session running for the inspection.",
  not_a_part: "Activate a saved SOLIDWORKS part.",
  unsaved_document: "Use a saved SOLIDWORKS document for the inspection.",
} as const;
const activeDocumentInfo = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("active"),
    title: z.string().max(512),
    type: z.enum(["part", "assembly", "drawing", "other"]),
  }),
  z.strictObject({ state: z.literal("no_active_document") }),
  z.strictObject({ state: z.literal("session_unavailable") }),
  z.strictObject({ state: z.literal("multiple_sessions") }),
  z.strictObject({ state: z.literal("unsaved_document") }),
  z.strictObject({ state: z.literal("document_changed") }),
]);
const partConfigurationInfo = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("active"),
    configurationCount: z.number().int().nonnegative(),
    activeConfiguration: z.string().max(512),
  }),
  z.strictObject({ state: z.literal("no_active_document") }),
  z.strictObject({ state: z.literal("session_unavailable") }),
  z.strictObject({ state: z.literal("multiple_sessions") }),
  z.strictObject({ state: z.literal("unsaved_document") }),
  z.strictObject({ state: z.literal("document_changed") }),
  z.strictObject({ state: z.literal("not_a_part") }),
  z.strictObject({ state: z.literal("no_active_configuration") }),
]);
const readVersion = promisify(execFile);

export function createSolidWorksInspection(
  store: ExecutionSecurityStore,
  powershell: string,
  mode: "version" | "active-document" | "part-configurations" | "part-units" = "version",
) {
  const programFiles = process.env.ProgramFiles;
  if (process.platform !== "win32" || !programFiles || !isAbsolute(powershell)) {
    throw new Error("SOLIDWORKS inspection requires Windows and an absolute PowerShell 7 path.");
  }
  const candidate = join(programFiles, "SOLIDWORKS Corp", "SOLIDWORKS", "SLDWORKS.exe");
  if (!existsSync(candidate))
    throw new Error("SOLIDWORKS was not found in its standard install directory.");
  const executable = realpathSync(candidate);
  const activeDocument = mode !== "version";
  const partUnits = mode === "part-units";
  const partConfigurations = mode === "part-configurations" || partUnits;
  const resourceId = activeDocument
    ? "solidworks:active-document-slot"
    : "solidworks:installed-executable";
  const interop = join(
    programFiles,
    "SOLIDWORKS Corp",
    "SOLIDWORKS",
    "api",
    "redist",
    "SolidWorks.Interop.sldworks.dll",
  );
  const windowsPowerShell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (activeDocument && (!existsSync(interop) || !existsSync(windowsPowerShell))) {
    throw new Error(
      "The active document check requires Windows PowerShell and the installed SOLIDWORKS interop library.",
    );
  }

  const identity = {
    id: "solidworks-local",
    name: "SOLIDWORKS local inspection",
    description: "Reads SOLIDWORKS installation or active document metadata.",
    version: "1.0.0",
    applicationName: "SOLIDWORKS",
    implementationVersion: "1.0.0",
  };
  const operation: OperationDescriptor = {
    id: partUnits
      ? "inspect-part-units"
      : partConfigurations
        ? "inspect-part-configurations"
        : activeDocument
          ? "inspect-active-document"
          : "inspect-installation",
    name: partUnits
      ? "Inspect part length units"
      : partConfigurations
        ? "Inspect active SOLIDWORKS part configurations"
        : activeDocument
          ? "Inspect active SOLIDWORKS document"
          : "Inspect SOLIDWORKS installation",
    description: partUnits
      ? "Read the length unit code and name of the saved part bound to the approval."
      : partConfigurations
        ? "Read the configuration count and active configuration of the active part."
        : activeDocument
          ? "Read the title and type of the saved document bound to the approval."
          : "Read installed executable version metadata.",
    classification: { kind: "READ", stateMutation: "none" },
    approval: {
      required: true,
      reason: partUnits
        ? "Confirm read-only access to the saved part length units."
        : partConfigurations
          ? "Confirm read-only access to configuration metadata for the active part."
          : activeDocument
            ? "Confirm read-only access to the active document title and type."
            : "Confirm read-only access to the installed executable metadata.",
    },
    inputSchema:
      mode === "version"
        ? createPortableSchema({
            revision: "1.0.0",
            direction: "input",
            document: {
              $schema: JSON_SCHEMA_DIALECT,
              $id: "urn:open-engineering:solidworks:version:input",
              type: "object",
              additionalProperties: false,
            },
          })
        : createSolidWorksDocumentInputSchema(mode),
    outputSchema: createPortableSchema({
      revision: "1.0.0",
      direction: "output",
      document: activeDocument
        ? {
            $schema: JSON_SCHEMA_DIALECT,
            $id: "urn:open-engineering:solidworks:" + mode + ":output",
            type: "object",
            oneOf: [
              {
                properties: {
                  state: { const: "active" },
                  ...(partUnits
                    ? {
                        lengthUnitCode: { type: "integer" },
                        lengthUnitName: { type: "string", maxLength: 80 },
                      }
                    : partConfigurations
                      ? {
                          configurationCount: { type: "integer", minimum: 0 },
                          activeConfiguration: { type: "string", maxLength: 512 },
                        }
                      : {
                          title: { type: "string", maxLength: 512 },
                          type: { enum: ["part", "assembly", "drawing", "other"] },
                        }),
                },
                required: partUnits
                  ? ["state", "lengthUnitCode", "lengthUnitName"]
                  : partConfigurations
                    ? ["state", "configurationCount", "activeConfiguration"]
                    : ["state", "title", "type"],
                additionalProperties: false,
              },
              {
                properties: {
                  state: {
                    enum: [
                      "no_active_document",
                      "session_unavailable",
                      "multiple_sessions",
                      "unsaved_document",
                      "document_changed",
                      ...(partConfigurations ? ["not_a_part", "no_active_configuration"] : []),
                    ],
                  },
                },
                required: ["state"],
                additionalProperties: false,
              },
            ],
          }
        : {
            $schema: JSON_SCHEMA_DIALECT,
            $id: "urn:open-engineering:solidworks:version:output",
            type: "object",
            additionalProperties: false,
            properties: {
              product: { type: "string", maxLength: 100 },
              productVersion: { type: "string", maxLength: 80 },
              fileVersion: { type: "string", maxLength: 80 },
            },
            required: ["product", "productVersion", "fileVersion"],
          },
    }),
  };

  async function readDocument(
    signal: AbortSignal | undefined,
    expectedToken?: string,
  ): Promise<unknown> {
    const partOnly = partConfigurations ? "$true" : "$false";
    const method =
      expectedToken === undefined
        ? "[OpenEngineeringMcp.SolidWorksActiveDocument]::InspectTarget(" + partOnly + ")"
        : partUnits
          ? "[OpenEngineeringMcp.SolidWorksActiveDocument]::ReadPartUnits($env:OPEN_ENGINEERING_SOLIDWORKS_DOCUMENT_TOKEN)"
          : "[OpenEngineeringMcp.SolidWorksActiveDocument]::Read(" +
            partOnly +
            ", $env:OPEN_ENGINEERING_SOLIDWORKS_DOCUMENT_TOKEN)";
    const { stdout } = await readVersion(
      windowsPowerShell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Sta",
        "-Command",
        "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
          "[void][Reflection.Assembly]::LoadFrom($env:OPEN_ENGINEERING_SOLIDWORKS_INTEROP); " +
          "Add-Type -Path $env:OPEN_ENGINEERING_SOLIDWORKS_HELPER -ReferencedAssemblies $env:OPEN_ENGINEERING_SOLIDWORKS_INTEROP; " +
          method +
          " | ConvertTo-Json -Compress",
      ],
      {
        env: {
          ...process.env,
          OPEN_ENGINEERING_SOLIDWORKS_HELPER: fileURLToPath(
            new URL("./SolidWorksActiveDocument.cs", import.meta.url),
          ),
          OPEN_ENGINEERING_SOLIDWORKS_INTEROP: interop,
          OPEN_ENGINEERING_SOLIDWORKS_DOCUMENT_TOKEN: expectedToken ?? "",
        },
        windowsHide: true,
        timeout: 8_000,
        maxBuffer: 8_192,
        ...(signal ? { signal } : {}),
      },
    );
    return JSON.parse(stdout);
  }

  const inspect: OperationHandler = async (input, { signal }) => {
    try {
      if (activeDocument) {
        const { documentToken: expectedToken } = solidWorksDocumentInput.parse(input);
        const result = await readDocument(signal, expectedToken);
        return connectorSuccess(
          (partUnits
            ? z.union([
                z.strictObject({
                  state: z.literal("active"),
                  lengthUnitCode: z.number().int(),
                  lengthUnitName: z.string().max(80),
                }),
                z.strictObject({
                  state: z.enum([
                    "no_active_document",
                    "session_unavailable",
                    "multiple_sessions",
                    "not_a_part",
                    "unsaved_document",
                    "document_changed",
                    "no_active_configuration",
                  ]),
                }),
              ])
            : partConfigurations
              ? partConfigurationInfo
              : activeDocumentInfo
          ).parse(result),
        );
      }
      const { stdout } = await readVersion(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$item = Get-Item -LiteralPath $env:OPEN_ENGINEERING_SOLIDWORKS_EXE -ErrorAction Stop; " +
            "$v = $item.VersionInfo; " +
            "@{ product = $v.ProductName; productVersion = $v.ProductVersion; fileVersion = $v.FileVersion } | ConvertTo-Json -Compress",
        ],
        {
          env: { ...process.env, OPEN_ENGINEERING_SOLIDWORKS_EXE: executable },
          windowsHide: true,
          timeout: 5_000,
          maxBuffer: 8_192,
          signal,
        },
      );
      return connectorSuccess(versionInfo.parse(JSON.parse(stdout)));
    } catch {
      return connectorFailure({
        kind: "application_unavailable",
        code: "APPLICATION_UNAVAILABLE",
        description: activeDocument
          ? "Could not read the active SOLIDWORKS document."
          : "Could not read installed SOLIDWORKS version metadata.",
      });
    }
  };
  const connector = createManagedConnector(
    { identity, operations: [operation], getStatus: () => ({ state: "ready" }) },
    { initialize: async () => connectorSuccess(undefined), dispose: async () => {} },
  );
  const registry = new ConnectorRegistry();
  registry.registerConnector(connector);
  const { executeGoverned } = createInternalExecutionRuntime(
    registry,
    new Map([[connector, new Map([[operation.id, inspect]])]]),
  );
  const principalId = "local-solidworks-reviewer";
  const gateway = createLocalExecutionGateway({
    registry,
    executeGoverned,
    principal: () => principalId,
    resolveResources: () => [resourceId],
    describeApproval: ({ input }) =>
      mode === "version"
        ? "Read-only SOLIDWORKS: read installed product and file version."
        : formatSolidWorksApprovalReview(mode, solidWorksDocumentInput.parse(input).documentTitle),
    grants: [
      {
        principalId,
        connectorId: identity.id,
        operationId: operation.id,
        resourceIds: [resourceId],
      },
    ],
    policy: () => ({ version: "1", approvalRequired: true }),
    store,
    approvalTtlMs: 300_000,
    limits: { global: 1, principal: 1, connector: 1, operation: 1 },
  });
  const request = {
    requestId: "solidworks-" + mode,
    connectorId: identity.id,
    operationId: operation.id,
  };
  return {
    gateway,
    async prepareRequest(signal?: AbortSignal) {
      if (!activeDocument) return { ...request, input: {} };
      let target: z.infer<typeof targetInfo>;
      try {
        target = targetInfo.parse(await readDocument(signal));
      } catch {
        throw new Error("Could not identify the active SOLIDWORKS document.");
      }
      if (target.state !== "ready") throw new Error(unavailableMessage[target.state]);
      return { ...request, input: { documentToken: target.token, documentTitle: target.title } };
    },
  };
}
