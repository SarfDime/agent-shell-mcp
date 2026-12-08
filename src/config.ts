import { randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const configDirectory = join(homedir(), ".config", "agent-shell");
const configFile = join(configDirectory, "config.json");
const installDirectory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const configSchema = z
  .object({
    version: z.literal(1),
    port: z.number().int().min(1).max(65535),
    token: z.string().min(32),
    tunnel: z
      .object({
        provider: z.enum(["cloudflared", "wormhole"]),
        hostname: z.string().min(1),
        cloudflaredToken: z.string(),
      })
      .strict(),
    blockedPaths: z.array(z.string().min(1)),
    readOnlyPaths: z.array(z.string().min(1)),
    blockedCommands: z.array(z.string()),
    allowUserBus: z.boolean(),
    sudo: z
      .object({
        enabled: z.boolean(),
        approvalTimeoutSec: z.number().int().min(1).max(3600),
      })
      .strict(),
  })
  .strict()
  .superRefine((config, context) => {
    for (const [index, pattern] of config.blockedCommands.entries()) {
      try {
        new RegExp(pattern);
      } catch (error) {
        context.addIssue({
          code: "custom",
          path: ["blockedCommands", index],
          message: `invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  });

export type AgentShellConfig = z.infer<typeof configSchema>;

export const DEFAULT_CONFIG: Omit<AgentShellConfig, "token"> = {
  version: 1,
  port: 8787,
  tunnel: {
    provider: "cloudflared",
    hostname: "shell.example.com",
    cloudflaredToken: "",
  },
  blockedPaths: ["/var/run/docker.sock"],
  readOnlyPaths: [
    "~/.ssh",
    "~/.gnupg",
    "~/.local/share/keyrings",
    "~/.mozilla",
    "~/.bashrc",
    "~/.bash_profile",
    "~/.profile",
    "~/.config/autostart",
    "~/.config/systemd",
  ],
  blockedCommands: [
    "\\brm\\s+-rf\\s+/(\\s|$)",
    "\\bmkfs",
    "\\bdd\\b.*of=/dev/",
    "\\b(shutdown|reboot|poweroff)\\b",
  ],
  allowUserBus: false,
  sudo: {
    enabled: true,
    approvalTimeoutSec: 90,
  },
};

interface LoadOptions {
  home?: string;
  warn?: (message: string) => void;
}

export function configPath(): string {
  return configFile;
}

export function configDir(): string {
  return configDirectory;
}

export function createDefaultConfig(): AgentShellConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    token: randomBytes(32).toString("hex"),
  };
}

export async function saveConfig(
  config: AgentShellConfig,
  file = configFile,
): Promise<void> {
  const validated = parseConfig(config);
  const parent = dirname(file);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o700);
  try {
    const info = await lstat(file);
    if (!info.isFile())
      throw new Error(`Configuration path is not a regular file: ${file}`);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  const temporaryFile = join(parent, `.config-${randomUUID()}.tmp`);
  try {
    const handle = await open(temporaryFile, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryFile, file);
    await chmod(file, 0o600);
  } catch (error) {
    try {
      await unlink(temporaryFile);
    } catch (cleanupError) {
      if (!isMissingPathError(cleanupError)) throw cleanupError;
    }
    throw error;
  }
}

export function expandPath(value: string, home = homedir()): string {
  if (value === "~") return resolve(home);
  if (value.startsWith(`~${sep}`)) return resolve(home, value.slice(2));
  if (value.startsWith("~"))
    throw new Error(`Unsupported home expansion in path: ${value}`);
  return resolve(value);
}

export function parseConfig(value: unknown): AgentShellConfig {
  return configSchema.parse(value);
}

export async function resolveConfiguredPath(
  value: string,
  home = homedir(),
  warn: (message: string) => void = console.warn,
): Promise<string> {
  const expanded = expandPath(value, home);
  try {
    return await realpath(expanded);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;

    let current = expanded;
    const missingParts: string[] = [];
    while (true) {
      try {
        const resolvedParent = await realpath(current);
        warn(`Configured path does not exist: ${value}`);
        return resolve(resolvedParent, ...missingParts.reverse());
      } catch (parentError) {
        if (!isMissingPathError(parentError)) throw parentError;
        const parent = dirname(current);
        if (parent === current) throw parentError;
        missingParts.push(basename(current));
        current = parent;
      }
    }
  }
}

export async function loadConfig(
  file = configFile,
  options: LoadOptions = {},
): Promise<AgentShellConfig> {
  const home = options.home ?? homedir();
  const warn = options.warn ?? console.warn;
  const parent = dirname(file);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o700);

  let raw: string;
  try {
    const info = await lstat(file);
    if (!info.isFile())
      throw new Error(`Configuration path is not a regular file: ${file}`);
    await chmod(file, 0o600);
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    const initial = createDefaultConfig();
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(file, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(initial, null, 2)}\n`, "utf8");
    } catch (writeError) {
      if (!isAlreadyExistsError(writeError)) throw writeError;
    } finally {
      await handle?.close();
    }
    if (handle) await chmod(file, 0o600);
    raw = await readFile(file, "utf8");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid configuration in ${file}: not valid JSON (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  const config = parseConfig(parsed);
  const [blockedPaths, readOnlyPaths, protectedConfigDir, protectedInstallDir] =
    await Promise.all([
      resolveExistingPaths(config.blockedPaths, home, warn),
      resolveExistingPaths(config.readOnlyPaths, home, warn),
      resolveConfiguredPath(parent, home, warn),
      resolveConfiguredPath(installDirectory, home, warn),
    ]);
  return {
    ...config,
    blockedPaths: [...new Set([...blockedPaths, protectedConfigDir])],
    readOnlyPaths: [...new Set([...readOnlyPaths, protectedInstallDir])],
  };
}

async function resolveExistingPaths(
  paths: string[],
  home: string,
  warn: (message: string) => void,
): Promise<string[]> {
  const resolved: string[] = [];
  for (const path of paths) {
    const fullPath = await resolveConfiguredPath(path, home, warn);
    try {
      await lstat(fullPath);
      resolved.push(fullPath);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }
  return resolved;
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}
