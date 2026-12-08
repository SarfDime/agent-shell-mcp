import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatRequestLog } from "../src/terminal.js";

describe("terminal request logs", () => {
  it("shows status and duration without logging URL query parameters", () => {
    const line = formatRequestLog("POST", "/mcp?token=do-not-log", 401, 12.6);

    assert.equal(line, "├─ [POST] /mcp · [401] · unauthorized · 13 ms");
    assert.equal(line.includes("do-not-log"), false);
  });

  it("uses a safe placeholder for malformed request targets", () => {
    assert.equal(
      formatRequestLog("GET", "http://[invalid]?token=secret", 400, 0),
      "├─ [GET] <invalid-url> · [400] · HTTP request · 0 ms",
    );
  });

  it("combines the HTTP result with the MCP method and tool activity", () => {
    assert.equal(
      formatRequestLog("POST", "/mcp", 200, 21.5, {
        label: "run",
        detail: "tools/call · sandboxed command",
        icon: "🛠️",
      }),
      "├─ [POST] /mcp · [200] · 🛠️ run │ tools/call · sandboxed command · 22 ms",
    );
  });
});
