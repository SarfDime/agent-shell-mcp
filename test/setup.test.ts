import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  type AgentShellConfig,
  createDefaultConfig,
  parseConfig,
} from "../src/config.js";
import {
  hasConfigFile,
  runSetupWizard,
  type SetupPrompts,
} from "../src/setup.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-shell-setup-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

function fakePrompts(
  answers: string[],
  secret = "",
): { prompts: SetupPrompts; logs: string[] } {
  const logs: string[] = [];
  return {
    prompts: {
      async question() {
        return answers.shift() ?? "";
      },
      async secret() {
        return secret;
      },
      log(message) {
        logs.push(message);
      },
    },
    logs,
  };
}

describe("setup wizard", () => {
  it("creates a private first-run config with the selected provider and defaults", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "config", "config.json");
    const { prompts } = fakePrompts(["2", "9000", "n"]);

    assert.equal(await hasConfigFile(file), false);
    const config = await runSetupWizard(file, prompts);
    const persisted = JSON.parse(
      await readFile(file, "utf8"),
    ) as AgentShellConfig;

    assert.equal(config.tunnel.provider, "wormhole");
    assert.equal(config.port, 9000);
    assert.equal(config.sudo.enabled, false);
    assert.equal(persisted.token, config.token);
    assert.match(config.token, /^[a-f0-9]{64}$/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(directory, "config"))).mode & 0o777, 0o700);
    assert.equal(await hasConfigFile(file), true);
  });

  it("validates answers, hides entered secrets from logs, and preserves existing policy", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "config.json");
    const existing = parseConfig({
      ...createDefaultConfig(),
      blockedPaths: ["/private/blocked"],
      readOnlyPaths: ["/private/read-only"],
      blockedCommands: ["blocked-pattern"],
    });
    await writeFile(file, `${JSON.stringify(existing)}\n`);
    await chmod(file, 0o644);
    const { prompts, logs } = fakePrompts(
      ["1", "0", "8788", "invalid host", "shell.example.com", "n"],
      "private-cloudflare-token",
    );

    const updated = await runSetupWizard(file, prompts);

    assert.equal(updated.port, 8788);
    assert.equal(updated.tunnel.hostname, "shell.example.com");
    assert.equal(updated.tunnel.cloudflaredToken, "private-cloudflare-token");
    assert.equal(updated.sudo.enabled, false);
    assert.deepEqual(updated.blockedPaths, ["/private/blocked"]);
    assert.deepEqual(updated.readOnlyPaths, ["/private/read-only"]);
    assert.deepEqual(updated.blockedCommands, ["blocked-pattern"]);
    assert.equal(
      logs.some((line) => line.includes("private-cloudflare-token")),
      false,
    );
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  });
});
