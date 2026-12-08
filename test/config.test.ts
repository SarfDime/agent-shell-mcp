import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG,
  expandPath,
  loadConfig,
  parseConfig,
  resolveConfiguredPath,
} from "../src/config.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-shell-config-"));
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

describe("configuration", () => {
  it("expands the home directory and rejects unsupported tilde users", () => {
    assert.equal(expandPath("~/.ssh", "/home/example"), "/home/example/.ssh");
    assert.equal(expandPath("~", "/home/example"), "/home/example");
    assert.throws(
      () => expandPath("~someone/.ssh", "/home/example"),
      /Unsupported home expansion/,
    );
  });

  it("validates the full config and rejects invalid blocked-command regexes", () => {
    const valid = { ...structuredClone(DEFAULT_CONFIG), token: "a".repeat(64) };
    assert.equal(parseConfig(valid).port, 8787);
    assert.throws(
      () => parseConfig({ ...valid, blockedCommands: ["["] }),
      /invalid regular expression/,
    );
    assert.throws(() => parseConfig({ ...valid, port: 0 }), /Too small/);
  });

  it("resolves symlinks and warns while resolving missing paths", async () => {
    const directory = await temporaryDirectory();
    const target = join(directory, "target");
    await mkdir(target);
    const link = join(directory, "link");
    await symlink(target, link);
    assert.equal(
      await resolveConfiguredPath(link, directory, () => {}),
      target,
    );

    const warnings: string[] = [];
    assert.equal(
      await resolveConfiguredPath(
        join(link, "not-created"),
        directory,
        (message) => warnings.push(message),
      ),
      join(target, "not-created"),
    );
    assert.equal(warnings.length, 1);
  });

  it("generates a private first-run config and protects its directory", async () => {
    const directory = await temporaryDirectory();
    const home = join(directory, "home");
    const configDirectory = join(home, ".config", "agent-shell");
    const path = join(configDirectory, "config.json");
    const config = await loadConfig(path, { home, warn: () => {} });
    const fileInfo = await stat(path);
    const directoryInfo = await stat(configDirectory);
    const persisted = JSON.parse(await readFile(path, "utf8")) as {
      token: string;
    };

    assert.match(config.token, /^[a-f0-9]{64}$/);
    assert.equal(persisted.token, config.token);
    assert.equal(fileInfo.mode & 0o777, 0o600);
    assert.equal(directoryInfo.mode & 0o777, 0o700);
    assert.ok(config.blockedPaths.includes(configDirectory));
    assert.ok(
      config.readOnlyPaths.includes(
        resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
      ),
    );

    await chmod(path, 0o644);
    await loadConfig(path, { home, warn: () => {} });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });

  it("rejects a config symlink rather than following it", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "config.json");
    const target = join(directory, "target.json");
    await writeFile(target, "{}");
    await symlink(target, path);
    await assert.rejects(
      loadConfig(path, { warn: () => {} }),
      /not a regular file/,
    );
  });
});
