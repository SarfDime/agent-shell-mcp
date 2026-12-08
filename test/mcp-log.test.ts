import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeMcpMessage } from "../src/mcp-log.js";

describe("MCP request log descriptions", () => {
  it("names common MCP methods and known tool calls", () => {
    assert.deepEqual(describeMcpMessage({ method: "tools/list" }), {
      label: "tools/list",
      detail: "list tools",
      icon: "🧰",
    });
    assert.deepEqual(describeMcpMessage({ method: "server/discover" }), {
      label: "server/discover",
      detail: "discover server capabilities",
      icon: "🔍",
    });
    assert.deepEqual(
      describeMcpMessage({
        method: "tools/call",
        params: { name: "run_sudo" },
      }),
      {
        label: "run_sudo",
        detail: "tools/call · local root approval",
        icon: "🔐",
      },
    );
    assert.deepEqual(
      describeMcpMessage({ method: "notifications/initialized" }),
      {
        label: "notifications/initialized",
        detail: "client initialized",
        icon: "✓",
      },
    );
  });

  it("does not include arguments or unknown client-supplied names", () => {
    const description = describeMcpMessage({
      method: "tools/call",
      params: {
        name: "run",
        arguments: {
          command: "echo private-command",
          token: "private-token",
        },
      },
    });

    assert.deepEqual(description, {
      label: "run",
      detail: "tools/call · sandboxed command",
      icon: "🛠️",
    });
    assert.equal(
      JSON.stringify(description).includes("private-command"),
      false,
    );
    assert.equal(JSON.stringify(description).includes("private-token"), false);
    assert.deepEqual(describeMcpMessage({ method: "private-token" }), {
      label: "MCP",
      detail: "unknown method",
      icon: "•",
    });
  });

  it("logs the batch count without exposing its contents", () => {
    assert.deepEqual(
      describeMcpMessage([
        { method: "tools/call", params: { name: "secret-tool-name" } },
      ]),
      {
        label: "MCP batch",
        detail: "1 message",
        icon: "•",
      },
    );
  });
});
