import type { AgentShellConfig } from "./config.js";

const SECRET_ENVIRONMENT_NAMES = new Set([
  "AGENT_SHELL_TOKEN",
  "AGENT_SHELL_CLOUDFLARED_TOKEN",
  "TUNNEL_TOKEN",
  "CLOUDFLARED_TOKEN",
]);

export function findBlockedCommand(
  command: string,
  patterns: string[],
): string | undefined {
  return patterns.find((pattern) => new RegExp(pattern).test(command));
}

export function commandEnvironment(
  config: AgentShellConfig,
  allowUserBus: boolean,
): NodeJS.ProcessEnv {
  const secretValues = new Set([config.token, config.tunnel.cloudflaredToken]);
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name, value]) =>
        !SECRET_ENVIRONMENT_NAMES.has(name) &&
        (allowUserBus ||
          (name !== "DBUS_SESSION_BUS_ADDRESS" && name !== "SSH_AUTH_SOCK")) &&
        (value === undefined || !secretValues.has(value)),
    ),
  );
}
