import {
  type ChildProcess,
  type SpawnOptions,
  spawn,
} from "node:child_process";
import type { AgentShellConfig } from "./config.js";
import { commandEnvironment } from "./policy.js";
import { terminalLog, visible } from "./terminal.js";

const STARTUP_TIMEOUT_MS = 15_000;
const HEALTH_INTERVAL_MS = 15_000;
const HEALTH_TIMEOUT_MS = 5_000;
const HEALTH_FAILURE_THRESHOLD = 2;
const RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_ATTEMPTS = 5;

export interface TunnelHandle {
  url: string;
  stop: () => Promise<void>;
}

interface TunnelDependencies {
  spawnProcess?: (
    executable: string,
    args: string[],
    options: TunnelSpawnOptions,
  ) => ChildProcess;
  fetch?: typeof fetch;
  startupTimeoutMs?: number;
  healthIntervalMs?: number;
  terminationGraceMs?: number;
  log?: (line: string) => void;
}

interface TunnelSpawnOptions extends SpawnOptions {
  detached: true;
  env: NodeJS.ProcessEnv;
  stdio: ["ignore", "pipe", "pipe"];
}

export function startTunnel(
  config: AgentShellConfig,
  port: number,
  onUrl: (url: string) => void,
  signal?: AbortSignal,
  dependencies: TunnelDependencies = {},
): Promise<TunnelHandle> {
  if (config.tunnel.provider === "cloudflared" && !config.tunnel.hostname)
    return Promise.reject(
      new Error(
        "Cloudflared requires a hostname routed to a named Cloudflare Tunnel.",
      ),
    );

  const provider = config.tunnel.provider;
  const executable = provider === "wormhole" ? "wormhole" : "cloudflared";
  const args =
    provider === "wormhole" ? ["http", String(port)] : ["tunnel", "run"];
  const env = commandEnvironment(config, false);
  const log = dependencies.log ?? terminalLog;
  if (provider === "cloudflared" && config.tunnel.cloudflaredToken)
    env.TUNNEL_TOKEN = config.tunnel.cloudflaredToken;

  return new Promise<TunnelHandle>((resolve, reject) => {
    let child: ChildProcess | undefined;
    let currentUrl: string | undefined;
    let startup = true;
    let startupSettled = false;
    let stopped = false;
    let reconnecting = false;
    let attempts = 0;
    let healthFailures = 0;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let healthTimer: ReturnType<typeof setInterval> | undefined;
    let stopPromise: Promise<void> | undefined;

    const cleanupTimers = (): void => {
      if (startupTimer) clearTimeout(startupTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (healthTimer) clearInterval(healthTimer);
      startupTimer = undefined;
      reconnectTimer = undefined;
      healthTimer = undefined;
    };

    const stop = (): Promise<void> => {
      if (stopPromise) return stopPromise;
      stopped = true;
      cleanupTimers();
      signal?.removeEventListener("abort", onAbort);
      if (startup && !startupSettled) {
        startupSettled = true;
        reject(new Error("Tunnel startup cancelled."));
      }
      stopPromise = child
        ? terminateProcessGroup(child, dependencies.terminationGraceMs ?? 1000)
        : Promise.resolve();
      return stopPromise;
    };

    const onAbort = (): void => {
      void stop();
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      void stop();
      return;
    }

    const publishUrl = (url: string): void => {
      if (stopped) return;
      currentUrl = url;
      if (startup) {
        startup = false;
        startupSettled = true;
        log(`[tunnel] online: ${visible(url)}`);
        startHealthChecks();
        resolve({ url, stop });
      } else {
        reconnecting = false;
        attempts = 0;
        healthFailures = 0;
        log(`[tunnel] reconnected: ${visible(url)}`);
        startHealthChecks();
      }
    };

    const startHealthChecks = (): void => {
      if (!currentUrl || stopped || healthTimer) return;
      healthTimer = setInterval(async () => {
        if (!currentUrl || stopped || reconnecting) return;
        try {
          const response = await (dependencies.fetch ?? fetch)(
            new URL("/__health", currentUrl),
            {
              method: "HEAD",
              signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
            },
          );
          if (!response.ok && response.status !== 401)
            throw new Error(`Health check returned HTTP ${response.status}.`);
          healthFailures = 0;
        } catch {
          healthFailures += 1;
          if (healthFailures >= HEALTH_FAILURE_THRESHOLD) {
            healthFailures = 0;
            handleDisconnect("Tunnel health check failed.");
          }
        }
      }, dependencies.healthIntervalMs ?? HEALTH_INTERVAL_MS);
      healthTimer.unref();
    };

    const startProcess = (attempt: number): void => {
      if (stopped) return;
      reconnecting = false;
      log(`[tunnel] starting ${executable} (attempt ${attempt + 1})`);
      const spawnProcess = dependencies.spawnProcess ?? spawn;
      child = spawnProcess(executable, args, {
        detached: true,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const activeChild = child;
      let buffer = "";
      let connected = false;
      let disconnectHandled = false;

      const processLine = (line: string): void => {
        const clean = stripAnsi(line).trim();
        if (!clean) return;
        if (/subdomain limit reached/i.test(clean)) {
          handleProcessFailure(
            "Wormhole rejected the tunnel: subdomain limit reached.",
          );
          return;
        }
        const registration = clean.match(
          /registration failed:\s*(.+?)(?:\n|$)/i,
        );
        if (registration) {
          handleProcessFailure("Wormhole registration failed.");
          return;
        }
        if (provider === "wormhole") {
          const publicUrl = clean
            .match(/https:\/\/[^\s"'<>]+/)?.[0]
            ?.replace(/[),.;]+$/, "");
          if (publicUrl) connectedAt(publicUrl);
        } else if (
          /registered tunnel connection|connection .* registered/i.test(
            clean,
          ) &&
          config.tunnel.hostname
        ) {
          connectedAt(`https://${config.tunnel.hostname}`);
        }
      };

      const onData = (chunk: Buffer): void => {
        buffer += stripAnsi(chunk.toString());
        if (buffer.length > 32 * 1024) buffer = buffer.slice(-16 * 1024);
        const lines = buffer.split(/\r\n|\n|\r/);
        buffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      };

      const cleanAttemptListeners = (): void => {
        if (startupTimer) clearTimeout(startupTimer);
        startupTimer = undefined;
        activeChild.stdout?.removeListener("data", onData);
        activeChild.stderr?.removeListener("data", onData);
        activeChild.removeListener("error", onError);
        activeChild.removeListener("exit", onExit);
      };

      const handleProcessFailure = (reason: string): void => {
        if (disconnectHandled) return;
        disconnectHandled = true;
        cleanAttemptListeners();
        if (startup) {
          stopped = true;
          cleanupTimers();
          signal?.removeEventListener("abort", onAbort);
          stopPromise = terminateProcessGroup(
            activeChild,
            dependencies.terminationGraceMs ?? 1000,
          );
          if (!startupSettled) {
            startupSettled = true;
            void stopPromise.then(
              () => reject(new Error(reason)),
              (error: unknown) =>
                reject(
                  new AggregateError(
                    [new Error(reason), error],
                    `Tunnel startup failed (${reason}) and process cleanup failed.`,
                  ),
                ),
            );
          }
          return;
        }
        handleDisconnect(reason);
      };

      const connectedAt = (url: string): void => {
        if (connected || stopped) return;
        try {
          const parsed = new URL(url);
          if (
            parsed.protocol !== "https:" ||
            !parsed.hostname ||
            !/^[a-z0-9.-]+$/i.test(parsed.hostname) ||
            parsed.username ||
            parsed.password ||
            parsed.port ||
            parsed.pathname !== "/" ||
            parsed.search ||
            parsed.hash
          )
            throw new Error("Tunnel URL must be an HTTPS hostname.");
          onUrl(url);
        } catch {
          handleProcessFailure("Tunnel returned an invalid public URL.");
          return;
        }
        connected = true;
        if (startupTimer) clearTimeout(startupTimer);
        startupTimer = undefined;
        publishUrl(url);
      };

      const onError = (): void =>
        handleProcessFailure(`${executable} could not start.`);
      const onExit = (
        code: number | null,
        exitSignal: NodeJS.Signals | null,
      ): void => {
        if (buffer) {
          processLine(buffer);
          buffer = "";
        }
        const detail = exitSignal ? `signal ${exitSignal}` : `code ${code}`;
        handleProcessFailure(
          startup
            ? `${executable} exited before the tunnel was established (${detail}).`
            : `${executable} process exited (${detail}).`,
        );
      };

      activeChild.stdout?.on("data", onData);
      activeChild.stderr?.on("data", onData);
      activeChild.once("error", onError);
      activeChild.once("exit", onExit);
      startupTimer = setTimeout(() => {
        if (!connected)
          handleProcessFailure(
            `Timed out waiting for ${executable} to establish the tunnel after ${(dependencies.startupTimeoutMs ?? STARTUP_TIMEOUT_MS) / 1000}s.`,
          );
      }, dependencies.startupTimeoutMs ?? STARTUP_TIMEOUT_MS);
    };

    const handleDisconnect = (reason: string): void => {
      if (stopped || reconnecting) return;
      reconnecting = true;
      log(`[tunnel] disconnected: ${visible(reason)}`);
      if (attempts >= MAX_RECONNECT_ATTEMPTS) {
        log(
          `[tunnel] recovery cycle exhausted after ${MAX_RECONNECT_ATTEMPTS} attempts; retrying.`,
        );
        attempts = 0;
      }
      attempts += 1;
      const delay = RECONNECT_DELAY_MS * attempts;
      log(`[tunnel] reconnecting in ${delay / 1000}s`);
      const previousChild = child;
      const terminate = previousChild
        ? terminateProcessGroup(
            previousChild,
            dependencies.terminationGraceMs ?? 1000,
          )
        : Promise.resolve();
      void terminate
        .then(() => {
          if (stopped) return;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            startProcess(attempts);
          }, delay);
        })
        .catch((error: unknown) => {
          stopped = true;
          cleanupTimers();
          log(
            `[tunnel] failed to stop the previous process: ${visible(error instanceof Error ? error.message : "unknown error")}`,
          );
        });
    };

    startProcess(0);
  });
}

async function terminateProcessGroup(
  child: ChildProcess,
  graceMs: number,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  signalProcessGroup(pid, "SIGTERM");
  await new Promise<void>((resolve) => setTimeout(resolve, graceMs));
  signalProcessGroup(pid, "SIGKILL");
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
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

const ANSI_ESCAPE = new RegExp(
  String.fromCharCode(0x1b) + String.raw`\[[0-?]*[ -/]*[@-~]`,
  "g",
);

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE, "");
}
