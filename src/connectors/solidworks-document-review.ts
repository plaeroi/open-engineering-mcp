import * as z from "zod/v4";
import { createPortableSchema, JSON_SCHEMA_DIALECT } from "../core/contracts/schema.js";

export type SolidWorksDocumentMode = "active-document" | "part-configurations" | "part-units";

export const solidWorksDocumentInput = z.strictObject({
  documentToken: z.string().regex(/^[a-f0-9]{64}$/),
  documentTitle: z.string().min(1).max(512),
});

export function createSolidWorksDocumentInputSchema(mode: SolidWorksDocumentMode) {
  return createPortableSchema({
    revision: "2.0.0",
    direction: "input",
    document: {
      $schema: JSON_SCHEMA_DIALECT,
      $id: "urn:open-engineering:solidworks:" + mode + ":input",
      type: "object",
      properties: {
        documentToken: { type: "string", minLength: 64, maxLength: 64 },
        documentTitle: { type: "string", minLength: 1, maxLength: 512 },
      },
      required: ["documentToken", "documentTitle"],
      additionalProperties: false,
    },
  });
}

/** Display untrusted application titles without terminal control sequences or bidi rendering. */
export function formatSolidWorksApprovalReview(
  mode: SolidWorksDocumentMode,
  title: string,
): string {
  const action = {
    "active-document": "read title and type",
    "part-configurations": "read configuration count and active name",
    "part-units": "read length unit code and name",
  }[mode];
  const prefix = `Read-only SOLIDWORKS: ${action}; document `;
  const tokens = Array.from(title, (character) =>
    JSON.stringify(character)
      .slice(1, -1)
      .replace(/[^ -~]/g, (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")),
  );
  const budget = 200 - prefix.length - 3; // Two quotes and a final period.
  const shortened = tokens.reduce((length, token) => length + token.length, 0) > budget;
  let label = "";
  for (const token of tokens) {
    if (label.length + token.length > budget - (shortened ? 3 : 0)) break;
    label += token;
  }
  return prefix + '"' + label + (shortened ? "..." : "") + '".';
}
