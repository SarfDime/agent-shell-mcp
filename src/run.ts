import { type ChildProcess, spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { z } from "zod";
import type { AgentShellConfig } from "./config.js";
import { BoundedOutput } from "./output.js";
import { commandEnvironment, findBlockedCommand } from "./policy.js";
import { buildSandboxArgs } from "./sandbox.js";
import { terminalLog, visible } from "./terminal.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 64 * 1024;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const SUDO_HINT =
  "Use run_sudo for commands requiring root; sudo cannot elevate inside the bwrap sandbox.\n";

export const runInputSchema = z
  .object({
    command: z
      .string()
      .min(1)
      .max(64 * 1024)
      .describe("Shell command to execute."),
    cwd: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Working directory; defaults to the server's current directory.",
      ),
    timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
    maxBytes: z.number().int().min(1024).max(MAX_OUTPUT_BYTES).optional(),
  })
  .strict();

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

interface SpawnOptions {
  bwrapPath?: string;
  spawnProcess?: typeof spawn;
}

const activeChildren = new Set<ChildProcess>();

export async function runCommand(
  input: unknown,
  config: AgentShellConfig,
  signal?: AbortSignal,
  options: SpawnOptions = {},
): Promise<RunResult> {
  const args = runInputSchema.parse(input);
  const blockedPattern = findBlockedCommand(
    args.command,
    config.blockedCommands,
  );
  if (blockedPattern) {
    printCommand("run", args.command);
    printExitCode("run", 126);
    return {
      exitCode: 126,
      stdout: "",
      stderr: "Command rejected by blockedCommands policy.",
      truncated: false,
      timedOut: false,
    };
  }
  printCommand("run", args.command);

  const cwd = await realpath(args.cwd ?? process.cwd());
  if (!(await stat(cwd)).isDirectory())
    throw new Error(`Working directory is not a directory: ${cwd}`);
  const blockedPaths = await Promise.all(
    config.blockedPaths.map(async (path) => ({
      path,
      directory: (await stat(path)).isDirectory(),
    })),
  );
  const childEnv = commandEnvironment(config, config.allowUserBus);
  const sandboxArgs = buildSandboxArgs(args.command, {
    cwd,
    readOnlyPaths: config.readOnlyPaths,
    blockedPaths,
    ...(process.env.XDG_RUNTIME_DIR
      ? { runtimeDir: process.env.XDG_RUNTIME_DIR }
      : {}),
    allowUserBus: config.allowUserBus,
  });

  const maxBytes = args.maxBytes ?? DEFAULT_MAX_BYTES;
  const stdout = new BoundedOutput(Math.floor(maxBytes / 2));
  const commandUsesSudo = /\bsudo\b/.test(args.command);
  const stderrLimit =
    Math.floor(maxBytes / 2) -
    (commandUsesSudo ? Buffer.byteLength(SUDO_HINT) : 0);
  const stderr = new BoundedOutput(stderrLimit);
  const child = (options.spawnProcess ?? spawn)(
    options.bwrapPath ?? "bwrap",
    sandboxArgs,
    {
      detached: true,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  activeChildren.add(child);

  return await new Promise<RunResult>((resolve, reject) => {
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, args.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timeout.unref();
    const onAbort = (): void => {
      cancelled = true;
      terminate();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      printExitCode("run", 127);
      reject(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const exitCode = timedOut ? 124 : cancelled ? 130 : code;
      printExitCode("run", exitCode);
      const stderrOutput =
        commandUsesSudo && exitCode !== 0
          ? `${stderr.value()}${SUDO_HINT}`
          : stderr.value();
      resolve({
        exitCode,
        stdout: stdout.value(),
        stderr: stderrOutput,
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
      });
    });

    function terminate(): void {
      signalProcessGroup(child.pid, "SIGTERM");
      if (forceKillTimer) clearTimeout(forceKillTimer);
      forceKillTimer = setTimeout(
        () => signalProcessGroup(child.pid, "SIGKILL"),
        1000,
      );
      forceKillTimer.unref();
    }

    function cleanup(): void {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      signal?.removeEventListener("abort", onAbort);
      activeChildren.delete(child);
    }
  });
}

export async function stopShellChildren(): Promise<void> {
  const children = [...activeChildren];
  for (const child of children) signalProcessGroup(child.pid, "SIGTERM");
  await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  for (const child of children) signalProcessGroup(child.pid, "SIGKILL");
}

function signalProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (!isMissingProcessError(error)) throw error;
  }
}

function isMissingProcessError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ESRCH"
  );
}

function printCommand(tool: string, command: string): void {
  terminalLog(`[${tool}] command: ${visible(command)}`);
}

function printExitCode(tool: string, code: number | null): void {
  terminalLog(`[${tool}] exit code: ${code ?? "signal"}`);
}
