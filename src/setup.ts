import { lstat, readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { StringDecoder } from "node:string_decoder";
import {
  type AgentShellConfig,
  configPath,
  createDefaultConfig,
  parseConfig,
  saveConfig,
} from "./config.js";

export interface SetupPrompts {
  question(message: string): Promise<string>;
  secret(message: string): Promise<string>;
  log(message: string): void;
}

export async function hasConfigFile(file = configPath()): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

export async function runSetupWizard(
  file = configPath(),
  prompts?: SetupPrompts,
): Promise<AgentShellConfig> {
  if (!prompts && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error(
      "Interactive setup requires a terminal. Run `agent-shell setup` from a terminal.",
    );
  }
  const io = prompts ?? terminalPrompts();
  const config = await readConfig(file);
  io.log("agent-shell setup");
  io.log(
    "Choose cloudflared for a named Cloudflare Tunnel or Wormhole for a temporary tunnel.",
  );
  const provider = await askChoice(
    io,
    "Tunnel provider [1=cloudflared, 2=wormhole]",
    config.tunnel.provider === "cloudflared" ? "1" : "2",
    ["1", "2"],
  );
  const port = await askInteger(io, "Local port", config.port, 1, 65535);
  let hostname = config.tunnel.hostname;
  let cloudflaredToken = config.tunnel.cloudflaredToken;
  if (provider === "1") {
    const defaultHostname =
      hostname === "shell.example.com" ? undefined : hostname;
    hostname = await askHostname(io, defaultHostname);
    io.log(
      `Cloudflare tunnel token is currently ${cloudflaredToken ? "set" : "not set"}.`,
    );
    const enteredToken = (
      await io.secret(
        "Cloudflare tunnel token (hidden; Enter keeps it, - clears it): ",
      )
    ).trim();
    if (enteredToken === "-") cloudflaredToken = "";
    else if (enteredToken) cloudflaredToken = enteredToken;
  }

  io.log("run_sudo executes approved commands as root outside the sandbox.");
  const sudoEnabled = await askBoolean(
    io,
    "Enable run_sudo?",
    config.sudo.enabled,
  );
  const approvalTimeoutSec = sudoEnabled
    ? await askInteger(
        io,
        "Sudo approval timeout in seconds",
        config.sudo.approvalTimeoutSec,
        1,
        3600,
      )
    : config.sudo.approvalTimeoutSec;

  const updated = parseConfig({
    ...config,
    port,
    tunnel: {
      ...config.tunnel,
      provider: provider === "1" ? "cloudflared" : "wormhole",
      hostname,
      cloudflaredToken,
    },
    sudo: { enabled: sudoEnabled, approvalTimeoutSec },
  });
  await saveConfig(updated, file);
  io.log(`Configuration saved with private permissions: ${file}`);
  io.log(
    `Tunnel: ${updated.tunnel.provider}${updated.tunnel.provider === "cloudflared" ? ` (${updated.tunnel.hostname})` : ""}; port: ${updated.port}; run_sudo: ${updated.sudo.enabled ? "enabled" : "disabled"}.`,
  );
  return updated;
}

async function readConfig(file: string): Promise<AgentShellConfig> {
  try {
    const info = await lstat(file);
    if (!info.isFile())
      throw new Error(`Configuration path is not a regular file: ${file}`);
    return parseConfig(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (isMissingPathError(error)) return createDefaultConfig();
    throw error;
  }
}

async function askChoice(
  io: SetupPrompts,
  label: string,
  defaultValue: string,
  choices: string[],
): Promise<string> {
  while (true) {
    const answer = (await io.question(`${label} [${defaultValue}]: `)).trim();
    const value = answer || defaultValue;
    if (choices.includes(value)) return value;
    io.log(`Choose one of: ${choices.join(", ")}.`);
  }
}

async function askInteger(
  io: SetupPrompts,
  label: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
): Promise<number> {
  while (true) {
    const answer = (await io.question(`${label} [${defaultValue}]: `)).trim();
    if (!answer) return defaultValue;
    const value = Number(answer);
    if (Number.isInteger(value) && value >= minimum && value <= maximum)
      return value;
    io.log(`Enter a whole number between ${minimum} and ${maximum}.`);
  }
}

async function askHostname(
  io: SetupPrompts,
  defaultValue?: string,
): Promise<string> {
  while (true) {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    const answer = (await io.question(`Cloudflare hostname${suffix}: `))
      .trim()
      .toLowerCase();
    const value = answer || defaultValue;
    if (value && isDnsHostname(value)) return value;
    io.log("Enter a valid DNS hostname, such as shell.example.com.");
  }
}

async function askBoolean(
  io: SetupPrompts,
  label: string,
  defaultValue: boolean,
): Promise<boolean> {
  while (true) {
    const defaultLabel = defaultValue ? "Y/n" : "y/N";
    const answer = (await io.question(`${label} [${defaultLabel}]: `))
      .trim()
      .toLowerCase();
    if (!answer) return defaultValue;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    io.log("Enter y or n.");
  }
}

function isDnsHostname(value: string): boolean {
  if (value.length > 253) return false;
  const labels = value.split(".");
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
  );
}

function terminalPrompts(): SetupPrompts {
  return {
    async question(message) {
      const readline = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        return await readline.question(message);
      } finally {
        readline.close();
      }
    },
    secret: readHiddenInput,
    log(message) {
      console.log(message);
    },
  };
}

function readHiddenInput(message: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    return Promise.reject(
      new Error("Hidden input requires an interactive terminal."),
    );
  }
  const wasRaw = input.isRaw;
  const decoder = new StringDecoder("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    let finished = false;
    const finish = (error?: Error): void => {
      if (finished) return;
      finished = true;
      input.off("data", onData);
      input.off("error", onError);
      try {
        input.setRawMode(wasRaw);
      } catch (restoreError) {
        error ??=
          restoreError instanceof Error
            ? restoreError
            : new Error(String(restoreError));
      }
      input.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      for (const character of decoder.write(chunk)) {
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u0003" || character === "\u0004") {
          finish(new Error("Setup cancelled."));
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = Array.from(value).slice(0, -1).join("");
        } else if (character === "\u0015") {
          value = "";
        } else if (character >= " ") {
          value += character;
        }
      }
    };
    const onError = (error: Error): void => finish(error);
    input.pause();
    input.setRawMode(true);
    input.on("data", onData);
    input.once("error", onError);
    process.stdout.write(message);
    input.resume();
  });
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}
