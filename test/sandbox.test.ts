import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.js";
import { runCommand } from "../src/run.js";
import { buildSandboxArgs } from "../src/sandbox.js";

const temporaryDirectories: string[] = [];
const hasBwrap =
  spawnSync("bwrap", ["--version"], { encoding: "utf8" }).status === 0;

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-shell-sandbox-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

describe("buildSandboxArgs", () => {
  it("applies mount protections and strips access to the default user bus", () => {
    const args = buildSandboxArgs("id", {
      cwd: "/tmp",
      readOnlyPaths: ["/private", "/private"],
      blockedPaths: [
        { path: "/blocked-dir", directory: true },
        { path: "/blocked-file", directory: false },
      ],
      runtimeDir: "/run/user/1000",
      allowUserBus: false,
    });

    assert.deepEqual(args.slice(0, 10), [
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
    ]);
    assert.deepEqual(args.slice(10, 13), ["--ro-bind", "/private", "/private"]);
    assert.ok(args.includes("--remount-ro"));
    assert.ok(args.includes("--unsetenv"));
    assert.deepEqual(args.slice(-6), [
      "--chdir",
      "/tmp",
      "--",
      "bash",
      "-c",
      "id",
    ]);

    const withBus = buildSandboxArgs("id", {
      cwd: "/tmp",
      readOnlyPaths: [],
      blockedPaths: [],
      runtimeDir: "/run/user/1000",
      allowUserBus: true,
    });
    assert.equal(withBus.includes("DBUS_SESSION_BUS_ADDRESS"), false);
    assert.equal(withBus.includes("/run/user/1000"), false);
  });
});

describe("run sandbox integration", { skip: !hasBwrap }, () => {
  it("blocks protected data, allows ordinary dotfiles and writes, and denies protected writes", async () => {
    const root = await temporaryDirectory();
    const cwd = join(root, "work");
    const privateDirectory = join(root, "private");
    const blockedFile = join(root, "blocked-file");
    const readOnlyDirectory = join(root, "read-only");
    const configDirectory = join(root, "config");
    const installDirectory = join(root, "install");
    await Promise.all(
      [
        cwd,
        privateDirectory,
        readOnlyDirectory,
        configDirectory,
        installDirectory,
      ].map((path) => mkdir(path, { recursive: true })),
    );
    await writeFile(
      join(privateDirectory, "secret"),
      "hidden-directory-secret",
    );
    await writeFile(blockedFile, "hidden-file-secret");
    await writeFile(join(readOnlyDirectory, "kept"), "original");
    await writeFile(
      join(configDirectory, "config.json"),
      '{"token":"private-token"}',
    );
    await writeFile(
      join(installDirectory, "package.json"),
      '{"name":"installed"}',
    );
    await writeFile(join(cwd, ".ordinary-dotfile"), "dotfile-readable");
    await symlink(blockedFile, join(cwd, "blocked-link"));

    const config = parseConfig({
      ...structuredClone(DEFAULT_CONFIG),
      token: "t".repeat(64),
      blockedPaths: [privateDirectory, blockedFile, configDirectory],
      readOnlyPaths: [readOnlyDirectory, installDirectory],
    });
    const command = [
      `cat ${shellQuote(blockedFile)} ${shellQuote(join(cwd, "blocked-link"))}`,
      `cat ${shellQuote(join(privateDirectory, "secret"))}`,
      `cat ${shellQuote(join(configDirectory, "config.json"))}`,
      `cat ${shellQuote(join(cwd, ".ordinary-dotfile"))}`,
    ].join("; ");
    const readResult = await runCommand({ command, cwd }, config);
    assert.equal(readResult.exitCode, 0);
    assert.equal(readResult.stdout, "dotfile-readable");
    assert.equal(readResult.stdout.includes("secret"), false);
    assert.equal(readResult.stdout.includes("private-token"), false);

    const deniedWrite = await runCommand(
      {
        command: `printf changed > ${shellQuote(join(readOnlyDirectory, "kept"))}`,
        cwd,
      },
      config,
    );
    assert.notEqual(deniedWrite.exitCode, 0);
    assert.equal(
      await readFile(join(readOnlyDirectory, "kept"), "utf8"),
      "original",
    );

    const configFile = join(configDirectory, "config.json");
    const configBeforeWrite = await readFile(configFile, "utf8");
    const deniedConfigWrite = await runCommand(
      { command: `printf exposed > ${shellQuote(configFile)}`, cwd },
      config,
    );
    assert.notEqual(deniedConfigWrite.exitCode, 0);
    assert.equal(await readFile(configFile, "utf8"), configBeforeWrite);

    const installFile = join(installDirectory, "package.json");
    const deniedInstallWrite = await runCommand(
      { command: `printf changed > ${shellQuote(installFile)}`, cwd },
      config,
    );
    assert.notEqual(deniedInstallWrite.exitCode, 0);
    assert.equal(await readFile(installFile, "utf8"), '{"name":"installed"}');

    const allowedFile = join(cwd, "normal-file");
    const allowedWrite = await runCommand(
      { command: `printf writable > ${shellQuote(allowedFile)}`, cwd },
      config,
    );
    assert.equal(allowedWrite.exitCode, 0);
    assert.equal(await readFile(allowedFile, "utf8"), "writable");

    const sudo = await runCommand({ command: "sudo -n true", cwd }, config);
    assert.notEqual(sudo.exitCode, 0);
    assert.match(sudo.stderr, /Use run_sudo/);
    const userBus = await runCommand(
      { command: "systemd-run --user --pipe true", cwd, timeoutMs: 5000 },
      config,
    );
    assert.notEqual(userBus.exitCode, 0);
  });

  it("rejects blocked commands without starting bwrap", async () => {
    const config = parseConfig({
      ...structuredClone(DEFAULT_CONFIG),
      token: "t".repeat(64),
    });
    let spawned = false;
    const result = await runCommand(
      { command: "echo before; rm -rf /" },
      config,
      undefined,
      {
        bwrapPath: "/does-not-exist",
        spawnProcess: () => {
          spawned = true;
          throw new Error("spawn should not be called for a blocked command");
        },
      },
    );
    assert.equal(spawned, false);
    assert.equal(result.exitCode, 126);
    assert.match(result.stderr, /blockedCommands/);
  });

  it("kills a background process tree when the command times out", async () => {
    const root = await temporaryDirectory();
    const cwd = join(root, "work");
    await mkdir(cwd);
    const marker = join(cwd, "survivor");
    const config = parseConfig({
      ...structuredClone(DEFAULT_CONFIG),
      token: "t".repeat(64),
      blockedPaths: [],
      readOnlyPaths: [],
    });
    const result = await runCommand(
      {
        command: `(sleep 2; printf survived > ${shellQuote(marker)}) & wait`,
        cwd,
        timeoutMs: 200,
      },
      config,
    );
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, 124);
    await new Promise((resolve) => setTimeout(resolve, 2200));
    await assert.rejects(readFile(marker), { code: "ENOENT" });
  });

  it("keeps oversized output bounded while preserving its head and tail", async () => {
    const config = parseConfig({
      ...structuredClone(DEFAULT_CONFIG),
      token: "t".repeat(64),
      blockedPaths: [],
      readOnlyPaths: [],
    });
    const result = await runCommand(
      { command: "head -c 10000 /dev/zero | tr '\\0' x", maxBytes: 1024 },
      config,
    );
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 1024);
    assert.ok(result.stdout.startsWith("x"));
    assert.ok(result.stdout.endsWith("x"));
    assert.match(result.stdout, /truncated/);
  });
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
