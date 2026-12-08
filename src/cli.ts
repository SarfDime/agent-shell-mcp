#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { type AgentShellConfig, loadConfig } from "./config.js";
import { commandEnvironment } from "./policy.js";
import { stopShellChildren } from "./run.js";
import { startServer } from "./server.js";
import { hasConfigFile, runSetupWizard } from "./setup.js";
import { stopSudoChildren } from "./sudo.js";
import { printBanner, terminalLog, visible } from "./terminal.js";
import { startTunnel, type TunnelHandle } from "./tunnel.js";

const INSTALL_HINTS: Record<string, string> = {
  bwrap: "Install it with: sudo dnf install bubblewrap",
  sudo: "Install it with: sudo dnf install sudo",
  "systemd-run": "Install systemd tools with: sudo dnf install systemd",
  systemctl: "Install systemd tools with: sudo dnf install systemd",
  cloudflared:
    "Install cloudflared using Cloudflare's Linux package instructions: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/",
  wormhole:
    "Install the Wormhole CLI from its official distribution and ensure `wormhole` is on PATH.",
};

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "--help" || command === "-h") {
    console.log("Usage: agent-shell [setup]");
    console.log("  setup  Create or update the interactive configuration");
    return;
  }
  if (command && command !== "setup") {
    throw new Error("Usage: agent-shell [setup]");
  }
  const configExists = await hasConfigFile();
  if (command === "setup" && configExists) await loadConfig();
  if (command === "setup" || !configExists) {
    await runSetupWizard();
    if (command === "setup") return;
  }
  const config = await loadConfig();
  const tunnelExecutable =
    config.tunnel.provider === "cloudflared" ? "cloudflared" : "wormhole";
  const required = [
    "bwrap",
    "sudo",
    "systemd-run",
    "systemctl",
    tunnelExecutable,
  ];
  for (const executable of required) await requireExecutable(executable);
  if (config.sudo.enabled) await verifyUserSystemdScope(config);

  const server = await startServer(config);
  const shutdownController = new AbortController();
  let tunnel: TunnelHandle | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (exitCode: number): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    process.exitCode = exitCode;
    shutdownController.abort();
    shutdownPromise = (async () => {
      const failures: unknown[] = [];
      try {
        await tunnel?.stop();
      } catch (error) {
        failures.push(error);
      }
      try {
        await server.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        await stopShellChildren();
      } catch (error) {
        failures.push(error);
      }
      try {
        await stopSudoChildren();
      } catch (error) {
        failures.push(error);
      }
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      if (failures.length > 0)
        throw new AggregateError(failures, "Agent Shell shutdown failed.");
    })();
    return shutdownPromise;
  };
  const onSignalError = (error: unknown): void => {
    terminalLog(
      `[agent-shell] shutdown failed: ${visible(error instanceof Error ? error.message : "unknown error")}`,
      "error",
    );
    process.exitCode = 1;
  };
  const onSigint = (): void => {
    void shutdown(130).catch(onSignalError);
  };
  const onSigterm = (): void => {
    void shutdown(143).catch(onSignalError);
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  printBanner({
    port: server.port,
    tunnelProvider: config.tunnel.provider,
    sudoEnabled: config.sudo.enabled,
  });
  try {
    tunnel = await startTunnel(
      config,
      server.port,
      (url) => server.allowTunnelHost(new URL(url).hostname),
      shutdownController.signal,
    );
  } catch (error) {
    if (!shutdownController.signal.aborted) {
      terminalLog(
        `[agent-shell] tunnel startup failed: ${visible(error instanceof Error ? error.message : "unknown error")}`,
        "error",
      );
      await shutdown(1);
    } else {
      if (shutdownPromise) await shutdownPromise;
    }
  }
}

async function requireExecutable(name: string): Promise<void> {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    try {
      await access(join(directory || ".", name), constants.X_OK);
      return;
    } catch (error) {
      if (!isPathLookupError(error)) throw error;
    }
  }
  throw new Error(
    `Required executable "${name}" was not found on PATH. ${INSTALL_HINTS[name] ?? "Install it and ensure it is on PATH."}`,
  );
}

function verifyUserSystemdScope(config: AgentShellConfig): Promise<void> {
  const unitName = `agent-shell-preflight-${randomUUID()}.scope`;
  const child = spawn(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--collect",
      "--quiet",
      "--expand-environment=no",
      `--unit=${unitName}`,
      "--property=RuntimeMaxSec=5s",
      "--",
      "/usr/bin/true",
    ],
    {
      env: commandEnvironment(config, true),
      stdio: "ignore",
    },
  );
  return new Promise<void>((resolve, reject) => {
    child.once("error", (error) => reject(error));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            "run_sudo requires an active systemd user manager that can create scopes. Start a user session or configure user lingering; direct-sudo fallback is disabled.",
          ),
        );
    });
  });
}

function isPathLookupError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    ["EACCES", "ENOENT", "ENOTDIR"].includes(String(error.code))
  );
}

main().catch((error: unknown) => {
  terminalLog(
    `[agent-shell] startup failed: ${visible(error instanceof Error ? error.message : "unknown error")}`,
    "error",
  );
  process.exitCode = 1;
});
