import { createHmac, type KeyObject } from "node:crypto";
import type { JsonValue } from "../contracts/schema.js";

/** RFC 8785 serialization for bounded JSON values with well-formed Unicode. */
function canonicalize(value: JsonValue): string {
  if (typeof value === "string" && /[\uD800-\uDFFF]/u.test(value)) {
    throw new TypeError("Invalid Unicode in approval binding.");
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("Non-finite number in approval binding.");
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const object = value as Readonly<Record<string, JsonValue>>;
  return (
    "{" +
    Object.keys(object)
      .sort()
      .map((key) => canonicalize(key) + ":" + canonicalize(object[key]!))
      .join(",") +
    "}"
  );
}

export function bindExecutionRequest(key: KeyObject, value: JsonValue): string {
  return createHmac("sha256", key)
    .update("Open Engineering MCP approval binding v1\0", "utf8")
    .update(canonicalize(value), "utf8")
    .digest("hex");
}
