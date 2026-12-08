export interface SandboxOptions {
  cwd: string;
  readOnlyPaths: string[];
  blockedPaths: Array<{ path: string; directory: boolean }>;
  runtimeDir?: string;
  allowUserBus: boolean;
}

export function buildSandboxArgs(
  command: string,
  options: SandboxOptions,
): string[] {
  const args = [
    "--bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--unshare-pid",
    "--new-session",
    "--die-with-parent",
  ];

  for (const path of new Set(options.readOnlyPaths))
    args.push("--ro-bind", path, path);
  for (const { path, directory } of options.blockedPaths) {
    if (directory) args.push("--tmpfs", path, "--remount-ro", path);
    else args.push("--ro-bind", "/dev/null", path);
  }

  if (!options.allowUserBus) {
    if (options.runtimeDir)
      args.push(
        "--tmpfs",
        options.runtimeDir,
        "--remount-ro",
        options.runtimeDir,
      );
    args.push(
      "--unsetenv",
      "DBUS_SESSION_BUS_ADDRESS",
      "--unsetenv",
      "SSH_AUTH_SOCK",
    );
  }

  args.push("--chdir", options.cwd, "--", "bash", "-c", command);
  return args;
}
