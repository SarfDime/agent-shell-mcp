import type { McpRequestDescription } from "./mcp-log.js";

let promptOpen = false;
const delayedLogs: string[] = [];

type LogLevel = "info" | "success" | "warning" | "error";
type RequestStatus = number | "closed";

const RESET = "\u001b[0m";
const CYAN = "\u001b[36m";
const DIM = "\u001b[2m";
const GREEN = "\u001b[32m";
const MAGENTA = "\u001b[35m";
const RED = "\u001b[31m";
const YELLOW = "\u001b[33m";

export function terminalLog(line: string, level: LogLevel = "info"): void {
  const timestamp = new Date().toLocaleTimeString("en-GB", { hour12: false });
  const label = levelLabel(level);
  const rendered = `${paint(timestamp, DIM)} ${paint(label, levelColor(level))} ${line}`;
  writeLog(rendered);
}

export function terminalRequestLog(
  method: string,
  requestTarget: string | undefined,
  status: RequestStatus,
  durationMs: number,
  description?: McpRequestDescription,
): void {
  const level =
    status === "closed"
      ? "warning"
      : status >= 500
        ? "error"
        : status >= 400
          ? "warning"
          : "success";
  const timestamp = new Date().toLocaleTimeString("en-GB", { hour12: false });
  const path = visible(requestPath(requestTarget));
  const statusLabel = `[${status}]`;
  const activity = description
    ? `${paint(description.icon, CYAN)} ${paint(description.label, CYAN)} ${paint("│", DIM)} ${paint(description.detail, DIM)}`
    : paint(requestStatusDetail(status), levelColor(level));
  const rendered =
    `${paint(timestamp, DIM)} ${paint("├─", DIM)} ` +
    `${paint(`[${visible(method)}]`, requestMethodColor(method))} ` +
    `${paint(path, DIM)} · ${paint(statusLabel, levelColor(level))} · ` +
    `${activity} · ${paint(`${Math.max(0, Math.round(durationMs))} ms`, DIM)}`;
  writeLog(rendered);
}

export function formatRequestLog(
  method: string,
  requestTarget: string | undefined,
  status: RequestStatus,
  durationMs: number,
  description?: McpRequestDescription,
): string {
  const path = requestPath(requestTarget);
  const elapsed = Math.max(0, Math.round(durationMs));
  const activity = description
    ? `${description.icon} ${description.label} │ ${description.detail}`
    : requestStatusDetail(status);
  return `├─ [${visible(method)}] ${visible(path)} · [${status}] · ${activity} · ${elapsed} ms`;
}

export function printBanner(options: {
  port: number;
  tunnelProvider: string;
  sudoEnabled: boolean;
}): void {
  process.stdout.write("\n");
  process.stdout.write(`  ${paint("AGENT-SHELL", CYAN)}  MCP shell bridge\n`);
  process.stdout.write("  ----------------------------------------\n");
  process.stdout.write(`  Local MCP   http://127.0.0.1:${options.port}/mcp\n`);
  process.stdout.write(
    `  Tunnel      ${options.tunnelProvider} (connecting)\n`,
  );
  process.stdout.write("  Tools       run (sandboxed)\n");
  process.stdout.write(
    `              run_sudo (local approval ${options.sudoEnabled ? "enabled" : "disabled"})\n`,
  );
  process.stdout.write(
    "  Logs        HTTP requests, tool commands and exit codes\n",
  );
  process.stdout.write(
    "              Auth headers and command output are not logged\n\n",
  );
  process.stdout.write(
    `  ${paint("╭─ REQUEST STREAM ─────────────────────────────────────────────────────╮", MAGENTA)}\n`,
  );
  process.stdout.write(
    `  ${paint("│ Live MCP traffic · method · status · tool activity                    │", MAGENTA)}\n`,
  );
  process.stdout.write(
    `  ${paint("╰───────────────────────────────────────────────────────────────────────╯", MAGENTA)}\n\n`,
  );
}

export function holdTerminalForPrompt(): () => void {
  if (promptOpen)
    throw new Error("A terminal approval prompt is already open.");
  promptOpen = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    promptOpen = false;
    for (const line of delayedLogs.splice(0)) process.stdout.write(`${line}\n`);
  };
}

export function visible(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(
      /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
      (character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return `\\u${codePoint.toString(16).padStart(4, "0")}`;
      },
    );
}

function requestPath(requestTarget: string | undefined): string {
  try {
    return new URL(requestTarget ?? "/", "http://localhost").pathname;
  } catch {
    return "<invalid-url>";
  }
}

function levelLabel(level: LogLevel): string {
  switch (level) {
    case "success":
      return " OK ";
    case "warning":
      return "WARN";
    case "error":
      return "ERR ";
    default:
      return "INFO";
  }
}

function levelColor(level: LogLevel): string {
  switch (level) {
    case "success":
      return GREEN;
    case "warning":
      return YELLOW;
    case "error":
      return RED;
    default:
      return CYAN;
  }
}

function requestMethodColor(method: string): string {
  switch (method) {
    case "GET":
      return CYAN;
    case "POST":
      return MAGENTA;
    case "PUT":
      return YELLOW;
    default:
      return RED;
  }
}

function requestStatusDetail(status: RequestStatus): string {
  if (status === "closed" || status === 499) return "client disconnected";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not found";
  if (status === 405) return "method not allowed";
  if (status === 413) return "payload too large";
  if (status >= 500) return "server error";
  return "HTTP request";
}

function writeLog(line: string): void {
  if (promptOpen) delayedLogs.push(line);
  else process.stdout.write(`${line}\n`);
}

function paint(value: string, color: string): string {
  if (
    !process.stdout.isTTY ||
    process.env.NO_COLOR !== undefined ||
    process.env.TERM === "dumb"
  ) {
    return value;
  }
  return `${color}${value}${RESET}`;
}
