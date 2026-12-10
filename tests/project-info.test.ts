import assert from "node:assert/strict";
import test from "node:test";
import { formatProjectSummary, getProjectInfo, PROJECT_INFO } from "../src/core/project-info.ts";

test("project metadata identifies this as an early prototype", () => {
  const info = getProjectInfo();

  assert.equal(info.name, "Open Engineering MCP");
  assert.equal(info.version, "0.1.0");
  assert.equal(info.maturity, "prototype");
  assert.deepEqual(info.capabilities, ["tools", "resources", "prompts"]);
});

test("project metadata does not claim integrations that do not exist", () => {
  assert.equal(PROJECT_INFO.integrations.length, 0);
  assert.deepEqual(PROJECT_INFO.supportedConnectorLanguages, ["TypeScript"]);
  assert.deepEqual(PROJECT_INFO.plannedConnectorLanguages, ["Python"]);
});

test("project summary clearly communicates prototype limitations", () => {
  const summary = formatProjectSummary();

  assert.match(summary, /Maturity: prototype/);
  assert.match(summary, /not implemented yet/);
});
