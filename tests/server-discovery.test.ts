import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";

test("MCP discovery exposes the static capabilities", { timeout: 10_000 }, async (t) => {
  const env = { ...process.env };
  delete env.OPEN_ENGINEERING_APPROVAL_DATA_DIR;
  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const closed = once(server, "close");
  const reader = createInterface({ input: server.stdout });
  const replies = reader[Symbol.asyncIterator]();
  const errors: Buffer[] = [];
  server.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  t.after(async () => {
    reader.close();
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;
  });

  function send(message: object) {
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  let requestId = 0;
  async function request(method: string, params?: object) {
    const id = ++requestId;
    send({ id, method, ...(params ? { params } : {}) });
    const reply = await replies.next();
    assert.ok(!reply.done, Buffer.concat(errors).toString());
    const message = JSON.parse(reply.value);
    assert.equal(message.id, id);
    assert.ok(message.result, JSON.stringify(message.error));
    return message.result;
  }

  await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "discovery-test", version: "1.0.0" },
  });
  send({ method: "notifications/initialized" });

  const tools = await request("tools/list");
  assert.deepEqual(
    tools.tools.map(({ name }: { name: string }) => name),
    ["get_project_status"],
  );
  const resources = await request("resources/list");
  assert.deepEqual(
    resources.resources.map(({ uri }: { uri: string }) => uri),
    ["platform://overview"],
  );
  const prompts = await request("prompts/list");
  assert.deepEqual(
    prompts.prompts.map(({ name }: { name: string }) => name),
    ["plan-application-connector"],
  );

  server.stdin.end();
  assert.equal((await closed)[0], 0, Buffer.concat(errors).toString());
});
