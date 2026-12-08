import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { type ServerHandle, startServer } from "../src/server.js";

const temporaryDirectories: string[] = [];
const servers: ServerHandle[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-shell-server-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

describe("authenticated MCP HTTP server", () => {
  it("authenticates before parsing, validates origins, lists tools, and runs a command", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "home");
    const cwd = join(root, "work");
    await mkdir(cwd, { recursive: true });
    const config = await loadConfig(
      join(home, ".config", "agent-shell", "config.json"),
      {
        home,
        warn: () => {},
      },
    );
    const server = await startServer(config, 0);
    servers.push(server);
    const endpoint = `http://127.0.0.1:${server.port}/mcp`;

    const unauthenticated = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauthenticated.status, 401);

    const rejectedOrigin = await sendMcpRequest(
      endpoint,
      config.token,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      },
      "https://attacker.example",
    );
    assert.equal(rejectedOrigin.status, 403);

    const oversizedUnauthenticated = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(1024 * 1024 + 1),
    });
    assert.equal(oversizedUnauthenticated.status, 401);

    const initialized = await sendMcpRequest(endpoint, config.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "agent-shell-test", version: "0.1.0" },
      },
    });
    assert.equal(initialized.status, 200);
    const initializeResult = await readMcpResponse<{
      result: { protocolVersion: string };
    }>(initialized);
    assert.ok(initializeResult.result.protocolVersion);

    const listed = await sendMcpRequest(
      endpoint,
      config.token,
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      undefined,
      initializeResult.result.protocolVersion,
    );
    assert.equal(listed.status, 200);
    const listResult = await readMcpResponse<{
      result: { tools: Array<{ name: string }> };
    }>(listed);
    assert.deepEqual(
      listResult.result.tools.map((tool) => tool.name),
      ["run", "run_sudo"],
    );

    const called = await sendMcpRequest(
      endpoint,
      config.token,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "run",
          arguments: { command: "printf mcp-ok", cwd },
        },
      },
      undefined,
      initializeResult.result.protocolVersion,
    );
    assert.equal(called.status, 200);
    const callResult = await readMcpResponse<{
      result: {
        structuredContent: {
          exitCode: number;
          stdout: string;
          truncated: boolean;
        };
      };
    }>(called);
    assert.equal(callResult.result.structuredContent.exitCode, 0);
    assert.equal(callResult.result.structuredContent.stdout, "mcp-ok");
    assert.equal(callResult.result.structuredContent.truncated, false);
  });

  it("rejects authenticated requests above the body size limit", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "home");
    const config = await loadConfig(
      join(home, ".config", "agent-shell", "config.json"),
      {
        home,
        warn: () => {},
      },
    );
    const server = await startServer(config, 0);
    servers.push(server);
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.token}`,
        "content-type": "application/json",
      },
      body: "x".repeat(1024 * 1024 + 1),
    });
    assert.equal(response.status, 413);
  });
});

async function sendMcpRequest(
  endpoint: string,
  token: string,
  body: unknown,
  origin?: string,
  protocolVersion?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  if (origin) headers.origin = origin;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  return await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function readMcpResponse<T>(response: Response): Promise<T> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream"))
    return JSON.parse(body) as T;
  const data = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .join("\n");
  return JSON.parse(data) as T;
}
