import { AsyncLocalStorage } from "node:async_hooks";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  hostHeaderValidation,
  originValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { authenticate, unauthorized } from "./auth.js";
import type { AgentShellConfig } from "./config.js";
import { describeMcpMessage, type McpRequestDescription } from "./mcp-log.js";
import { type RunResult, runCommand, runInputSchema } from "./run.js";
import { runSudo, runSudoInputSchema } from "./sudo.js";
import { terminalLog, terminalRequestLog } from "./terminal.js";

const MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const HEADERS_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
interface RequestLogContext {
  startedAt: number;
  mcpRequestLogged: boolean;
}

const requestLogContext = new AsyncLocalStorage<RequestLogContext>();
const RUN_DESCRIPTION =
  "Run a bash command as the current user inside a bubblewrap sandbox. Output is bounded. " +
  "sudo and systemd-run --user cannot elevate inside this sandbox; use run_sudo for approved host-root commands.";

const runOutputSchema = z.object({
  exitCode: z.number().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  timedOut: z.boolean(),
});

export interface ServerHandle {
  close: () => Promise<void>;
  port: number;
  allowTunnelHost: (hostname: string) => void;
}

export async function startServer(
  config: AgentShellConfig,
  port = config.port,
): Promise<ServerHandle> {
  const allowedHostnames = [
    "localhost",
    "127.0.0.1",
    "[::1]",
    config.tunnel.hostname,
  ];
  const validateHost = hostHeaderValidation(allowedHostnames);
  const validateOrigin = originValidation(allowedHostnames);
  const mcpHandler = createMcpHandler(
    () => {
      const mcp = new McpServer({ name: "agent-shell", version: "0.1.0" });
      mcp.registerTool(
        "run",
        {
          title: "Run sandboxed command",
          description: RUN_DESCRIPTION,
          inputSchema: runInputSchema,
          outputSchema: runOutputSchema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        async (args, context) => {
          const result: RunResult = await runCommand(
            args,
            config,
            context.mcpReq.signal,
          );
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          };
        },
      );
      mcp.registerTool(
        "run_sudo",
        {
          title: "Run approved host-root command",
          description:
            "Run the exact command as root on the host only after you approve it in the server terminal. " +
            "This is not sandboxed: blockedPaths and readOnlyPaths do not apply. " +
            "Your approval is the only control; it runs in a systemd user scope and sudo prompts for its password directly on /dev/tty. " +
            "It requires an available systemd user manager and never falls back to running sudo outside the scope. " +
            "Use only for commands that cannot run as your user.",
          inputSchema: runSudoInputSchema,
          outputSchema: runOutputSchema,
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        async (args, context) => {
          const result = await runSudo(args, config, context.mcpReq.signal);
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          };
        },
      );
      return mcp;
    },
    {
      legacy: "stateless",
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (error) =>
        terminalLog(`[mcp] request failed (${error.name}).`, "error"),
    },
  );
  const handleMcpRequest = mcpHandler.fetch.bind(mcpHandler);
  mcpHandler.fetch = async (request, options) => {
    const logContext = requestLogContext.getStore();
    if (logContext) logContext.mcpRequestLogged = true;
    let description: McpRequestDescription = describeMcpMessage(undefined);
    try {
      description = describeMcpMessage(await request.clone().json());
    } catch {
      description = {
        label: "MCP",
        detail: "unreadable request body",
        icon: "•",
      };
    }
    const startedAt = logContext?.startedAt ?? performance.now();
    try {
      const response = await handleMcpRequest(request, options);
      terminalRequestLog(
        request.method,
        request.url,
        response.status,
        performance.now() - startedAt,
        description,
      );
      return response;
    } catch (error) {
      terminalRequestLog(
        request.method,
        request.url,
        500,
        performance.now() - startedAt,
        description,
      );
      throw error;
    }
  };
  const nodeHandler = toNodeHandler(mcpHandler, {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (error) =>
      terminalLog(`[http] request conversion failed (${error.name}).`, "error"),
  });
  const server = createServer((request, response) => {
    const logContext: RequestLogContext = {
      startedAt: performance.now(),
      mcpRequestLogged: false,
    };
    void requestLogContext
      .run(logContext, () => handleRequest(request, response))
      .catch((error: unknown) => {
        terminalLog(
          `[http] request failed (${error instanceof Error ? error.name : "unknown error"}).`,
          "error",
        );
        if (!response.headersSent && !response.destroyed)
          response.writeHead(500).end("Internal Server Error\n");
        else if (!response.destroyed) response.destroy();
      });
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

  const listen = new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  try {
    await listen;
  } catch (error) {
    await mcpHandler.close();
    throw error;
  }

  const address = server.address();
  if (!address || typeof address === "string") {
    await mcpHandler.close();
    throw new Error("HTTP server did not bind to a TCP port.");
  }

  return {
    port: (address as AddressInfo).port,
    allowTunnelHost(hostname) {
      const normalized = hostname.toLowerCase();
      if (!/^[a-z0-9.-]+$/.test(normalized) || normalized.startsWith("."))
        throw new Error("Tunnel host must be a DNS hostname.");
      if (!allowedHostnames.includes(normalized))
        allowedHostnames.push(normalized);
    },
    async close() {
      await mcpHandler.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };

  async function handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const logContext = requestLogContext.getStore();
    const startedAt = logContext?.startedAt ?? performance.now();
    const method = request.method ?? "UNKNOWN";
    const logRequest = !(
      method === "HEAD" && request.url?.split("?")[0] === "/__health"
    );
    let requestLogged = false;
    const reportRequest = (status: number | "closed"): void => {
      if (!logRequest || requestLogged || logContext?.mcpRequestLogged) return;
      requestLogged = true;
      terminalRequestLog(
        method,
        request.url,
        status,
        performance.now() - startedAt,
      );
    };
    if (logRequest) {
      response.once("finish", () => reportRequest(response.statusCode));
      response.once("close", () => {
        if (!response.writableFinished) reportRequest("closed");
      });
    }

    if (!validateHost(request, response) || !validateOrigin(request, response))
      return;

    const host = request.headers.host ?? "localhost";
    const url = new URL(request.url ?? "/", `http://${host}`);
    const authorization = request.headers.authorization;
    const authRequest = new Request(url, {
      method: request.method ?? "GET",
      headers: typeof authorization === "string" ? { authorization } : {},
    });
    if (!authenticate(authRequest, config.token)) {
      const rejected = unauthorized();
      response.writeHead(rejected.status, Object.fromEntries(rejected.headers));
      response.end(await rejected.text());
      return;
    }

    if (url.pathname === "/__health" && request.method === "HEAD") {
      response.writeHead(200, { "cache-control": "no-store" }).end();
      return;
    }
    if (url.pathname !== "/mcp") {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not Found\n");
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end("Method Not Allowed\n");
      return;
    }
    await nodeHandler(
      Object.assign(request, { method: "POST", url: request.url ?? "/" }),
      response,
    );
  }
}
