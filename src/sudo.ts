import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface, type Interface } from "node:readline/promises";
import { z } from "zod";
import type { AgentShellConfig } from "./config.js";
import { BoundedOutput } from "./output.js";
import { commandEnvironment, findBlockedCommand } from "./policy.js";
import type { RunResult } from "./run.js";
import { holdTerminalForPrompt, terminalLog, visible } from "./terminal.js";

const OUTPUT_LIMIT = 64 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;
const SCOPE_STOP_TIMEOUT_MS = 5_000;
const SUDO_HINT =
  "Root commands run unsandboxed; blockedPaths and readOnlyPaths do not apply.";

export const runSudoInputSchema = z
  .object({
    command: z
      .string()
      .min(1)
      .max(64 * 1024)
      .describe("Exact host command to run as root."),
    reason: z
      .string()
      .min(1)
      .max(2000)
      .describe("Why this host-root command is needed."),
  })
  .strict();

interface ApprovalPrompt {
  question(query: string, options: { signal: AbortSignal }): Promise<string>;
  close(): void;
}

interface SudoSpawnOptions {
  stdio: ["ignore", "pipe", "pipe"];
  env: NodeJS.ProcessEnv;
}

interface SudoDependencies {
  isTTY?: () => boolean;
  createReadline?: () => ApprovalPrompt;
  spawnProcess?: (
    command: string,
    args: string[],
    options: SudoSpawnOptions,
  ) => ChildProcess;
  stopScope?: (unitName: string, env: NodeJS.ProcessEnv) => Promise<void>;
  commandTimeoutMs?: number;
  log?: (line: string) => void;
}

let sudoQueue: Promise<void> = Promise.resolve();
const activeSudoScopes = new Map<ChildProcess, () => Promise<void>>();
const activeApprovalControllers = new Map<AbortController, Promise<void>>();
let shuttingDown = false;

export function runSudo(
  input: unknown,
  config: AgentShellConfig,
  signal?: AbortSignal,
  dependencies: SudoDependencies = {},
): Promise<RunResult> {
  const parsed = runSudoInputSchema.parse(input);
  const result = sudoQueue.then(() =>
    executeSudo(parsed, config, signal, dependencies),
  );
  sudoQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export async function stopSudoChildren(): Promise<void> {
  shuttingDown = true;
  for (const controller of activeApprovalControllers.keys()) controller.abort();
  await Promise.all([...activeApprovalControllers.values()]);
  await Promise.all([...activeSudoScopes.values()].map((stop) => stop()));
}

async function executeSudo(
  args: z.infer<typeof runSudoInputSchema>,
  config: AgentShellConfig,
  clientSignal: AbortSignal | undefined,
  dependencies: SudoDependencies,
): Promise<RunResult> {
  const log = dependencies.log ?? terminalLog;
  log(`[run_sudo] reason: ${visible(args.reason)}`);
  log(`[run_sudo] command: ${visible(args.command)}`);

  if (shuttingDown)
    return refusal("Server is shutting down; command was not run.", log, 130);
  const blockedPattern = findBlockedCommand(
    args.command,
    config.blockedCommands,
  );
  if (blockedPattern)
    return refusal("Command rejected by blockedCommands policy.", log);
  if (!config.sudo.enabled)
    return refusal("run_sudo is disabled in the configuration.", log);
  if (!(dependencies.isTTY ?? hasTerminal)())
    return refusal("run_sudo requires an interactive terminal.", log);
  if (clientSignal?.aborted)
    return refusal(
      "Approval cancelled because the client disconnected.",
      log,
      130,
    );

  const releaseTerminal = holdTerminalForPrompt();
  const controller = new AbortController();
  let finishApproval: () => void = () => {};
  const approvalFinished = new Promise<void>((resolve) => {
    finishApproval = resolve;
  });
  activeApprovalControllers.set(controller, approvalFinished);
  let timedOut = false;
  let disconnected = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.sudo.approvalTimeoutSec * 1000);
  timeout.unref();
  const onDisconnect = (): void => {
    disconnected = true;
    controller.abort();
  };
  clientSignal?.addEventListener("abort", onDisconnect, { once: true });

  let prompt: ApprovalPrompt | undefined;
  let answer: string | undefined;
  let promptError: unknown;
  try {
    prompt = (dependencies.createReadline ?? createApprovalReadline)();
    answer = await prompt.question("Run as root? [y/N] ", {
      signal: controller.signal,
    });
  } catch (error) {
    promptError = error;
  } finally {
    clearTimeout(timeout);
    clientSignal?.removeEventListener("abort", onDisconnect);
    prompt?.close();
    activeApprovalControllers.delete(controller);
    finishApproval();
  }

  if (shuttingDown) {
    releaseTerminal();
    return refusal("Server is shutting down; command was not run.", log, 130);
  }
  if (timedOut || disconnected || promptError !== undefined || !answer) {
    releaseTerminal();
    if (timedOut)
      return refusal(
        "Approval timed out; command was not run.",
        log,
        124,
        true,
      );
    if (disconnected)
      return refusal(
        "Approval cancelled because the client disconnected.",
        log,
        130,
      );
    if (promptError !== undefined) throw promptError;
    return refusal("Approval cancelled; command was not run.", log);
  }

  if (!["y", "yes"].includes(answer.trim().toLowerCase())) {
    releaseTerminal();
    return refusal("Command was not approved.", log);
  }
  if (clientSignal?.aborted) {
    releaseTerminal();
    return refusal(
      "Approval cancelled because the client disconnected.",
      log,
      130,
    );
  }

  try {
    return await executeRootCommand(
      args.command,
      config,
      clientSignal,
      dependencies,
    );
  } finally {
    releaseTerminal();
  }
}

async function executeRootCommand(
  command: string,
  config: AgentShellConfig,
  clientSignal: AbortSignal | undefined,
  dependencies: SudoDependencies,
): Promise<RunResult> {
  const stdout = new BoundedOutput(OUTPUT_LIMIT / 2);
  const stderr = new BoundedOutput(OUTPUT_LIMIT / 2);
  const spawnProcess =
    dependencies.spawnProcess ??
    ((executable, args, options) => spawn(executable, args, options));
  const unitName = `agent-shell-sudo-${randomUUID()}.scope`;
  const env = commandEnvironment(config, true);
  const child = spawnProcess(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--collect",
      "--quiet",
      "--expand-environment=no",
      `--unit=${unitName}`,
      "--property=KillMode=control-group",
      "--property=TimeoutStopSec=1s",
      `--property=RuntimeMaxSec=${Math.ceil((dependencies.commandTimeoutMs ?? COMMAND_TIMEOUT_MS) / 1000)}s`,
      "--",
      "sudo",
      "-k",
      "-p",
      "[agent-shell] password: ",
      "--",
      "bash",
      "-c",
      command,
    ],
    {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stopError: string | undefined;
  let stopPromise: Promise<void> | undefined;
  const stopScope = dependencies.stopScope ?? stopSystemdScope;
  function stop(): Promise<void> {
    if (!stopPromise) {
      stopPromise = stopScope(unitName, env).catch((error: unknown) => {
        stopError =
          error instanceof Error ? error.message : "unknown systemd error";
        terminalLog(
          `[run_sudo] could not stop scope ${unitName}: ${visible(stopError)}`,
        );
        throw error;
      });
    }
    return stopPromise;
  }
  activeSudoScopes.set(child, stop);

  return await new Promise<RunResult>((resolve, reject) => {
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, dependencies.commandTimeoutMs ?? COMMAND_TIMEOUT_MS);
    timeout.unref();
    const onAbort = (): void => {
      cancelled = true;
      terminate();
    };
    clientSignal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      terminalLog("[run_sudo] exit code: 127");
      reject(
        new Error(
          `Unable to start the systemd user scope; direct sudo was not attempted: ${error.message}`,
        ),
      );
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      void finish(code);
    });

    async function finish(code: number | null): Promise<void> {
      clearTimeout(timeout);
      clientSignal?.removeEventListener("abort", onAbort);
      if (stopPromise) await stopPromise.catch(() => {});
      activeSudoScopes.delete(child);
      const exitCode = timedOut ? 124 : cancelled ? 130 : code;
      const stderrText = stderr.value();
      const stopWarning = stopError
        ? `\nThe systemd scope stop request failed: ${stopError}.`
        : "";
      const fallbackNote =
        code !== 0 && !timedOut && !cancelled
          ? "\nNo direct-sudo fallback was attempted."
          : "";
      terminalLog(`[run_sudo] exit code: ${exitCode ?? "signal"}`);
      resolve({
        exitCode,
        stdout: stdout.value(),
        stderr: `${stderrText}${stopWarning}${fallbackNote}`,
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
      });
    }

    function terminate(): void {
      void stop().catch(() => {});
    }

    function cleanup(): void {
      clearTimeout(timeout);
      clientSignal?.removeEventListener("abort", onAbort);
      activeSudoScopes.delete(child);
    }
  });
}

function stopSystemdScope(
  unitName: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("systemctl", ["--user", "stop", unitName], {
      env,
      stdio: "ignore",
    });
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("systemctl --user stop timed out."));
    }, SCOPE_STOP_TIMEOUT_MS);
    timeout.unref();
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(`systemctl --user stop exited with ${code}.`));
    });

    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    }
  });
}

function refusal(
  message: string,
  log: (line: string) => void,
  exitCode = 126,
  timedOut = false,
): RunResult {
  log(`[run_sudo] exit code: ${exitCode}`);
  return {
    exitCode,
    stdout: "",
    stderr: `${message} ${SUDO_HINT}`,
    truncated: false,
    timedOut,
  };
}

function hasTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function createApprovalReadline(): ApprovalPrompt {
  return createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  }) as Interface;
}
