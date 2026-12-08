import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.js";
import { runSudo, stopSudoChildren } from "../src/sudo.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agent-shell-sudo-"));
  temporaryDirectories.push(directory);
  return directory;
}

function configForTest() {
  return parseConfig({
    ...structuredClone(DEFAULT_CONFIG),
    token: "t".repeat(64),
    blockedPaths: [],
    readOnlyPaths: [],
  });
}

function waitingPrompt() {
  return {
    question: (_query: string, { signal }: { signal: AbortSignal }) =>
      new Promise<string>((_resolve, reject) => {
        const abort = (): void =>
          reject(new DOMException("Aborted", "AbortError"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }),
    close() {},
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

describe("run_sudo approval", () => {
  it("refuses disabled, non-TTY, and blocked requests without spawning", async () => {
    let spawned = false;
    const spawnProcess = () => {
      spawned = true;
      throw new Error("spawn must not be called");
    };
    const noTty = await runSudo(
      { command: "id", reason: "Check identity" },
      configForTest(),
      undefined,
      { isTTY: () => false, spawnProcess },
    );
    const disabledConfig = configForTest();
    disabledConfig.sudo.enabled = false;
    const disabled = await runSudo(
      { command: "id", reason: "Check identity" },
      disabledConfig,
      undefined,
      { isTTY: () => true, spawnProcess },
    );
    const blocked = await runSudo(
      { command: "rm -rf /", reason: "Blocked by policy" },
      configForTest(),
      undefined,
      { isTTY: () => true, spawnProcess },
    );

    assert.equal(noTty.exitCode, 126);
    assert.match(noTty.stderr, /interactive terminal/);
    assert.equal(disabled.exitCode, 126);
    assert.equal(blocked.exitCode, 126);
    assert.match(blocked.stderr, /blockedCommands/);
    assert.equal(spawned, false);
  });

  it("denies a command unless the terminal answer is explicitly yes", async () => {
    let spawned = false;
    const lines: string[] = [];
    const result = await runSudo(
      { command: "printf hidden\u001b[31m", reason: "A test\nreason" },
      configForTest(),
      undefined,
      {
        isTTY: () => true,
        createReadline: () => ({
          question: async () => "n",
          close() {},
        }),
        spawnProcess: () => {
          spawned = true;
          throw new Error("denied command must not spawn");
        },
        log: (line) => lines.push(line),
      },
    );

    assert.equal(result.exitCode, 126);
    assert.match(result.stderr, /not approved/);
    assert.equal(spawned, false);
    assert.ok(
      lines.some((line) => line.includes(String.raw`reason: A test\nreason`)),
    );
    assert.ok(lines.some((line) => line.includes(String.raw`\u001b[31m`)));
  });

  it("runs the approved sudo invocation inside a named systemd user scope", async () => {
    const root = await temporaryDirectory();
    let commandName = "";
    let commandArgs: string[] = [];
    let spawnOptions: { stdio: string[]; env: NodeJS.ProcessEnv } | undefined;
    const result = await runSudo(
      { command: "printf root-output", reason: "Install an approved package" },
      configForTest(),
      undefined,
      {
        isTTY: () => true,
        createReadline: () => ({
          question: async () => "yes",
          close() {},
        }),
        spawnProcess: (name, args, options) => {
          commandName = name;
          commandArgs = args;
          spawnOptions = options;
          return spawn(
            process.execPath,
            ["-e", "process.stdout.write('approved-output')"],
            {
              env: options.env,
              stdio: options.stdio,
              cwd: root,
            },
          );
        },
      },
    );

    assert.equal(commandName, "systemd-run");
    assert.deepEqual(commandArgs.slice(0, 5), [
      "--user",
      "--scope",
      "--collect",
      "--quiet",
      "--expand-environment=no",
    ]);
    assert.match(
      commandArgs[5] ?? "",
      /^--unit=agent-shell-sudo-[\da-f-]+\.scope$/,
    );
    assert.deepEqual(commandArgs.slice(6, 9), [
      "--property=KillMode=control-group",
      "--property=TimeoutStopSec=1s",
      "--property=RuntimeMaxSec=30s",
    ]);
    assert.equal(commandArgs[9], "--");
    assert.deepEqual(commandArgs.slice(10), [
      "sudo",
      "-k",
      "-p",
      "[agent-shell] password: ",
      "--",
      "bash",
      "-c",
      "printf root-output",
    ]);
    assert.deepEqual(spawnOptions?.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(
      spawnOptions && Object.hasOwn(spawnOptions, "detached"),
      false,
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "approved-output");
    assert.equal(result.truncated, false);
  });

  it("stops the named scope when the command times out", async () => {
    let childProcess: ReturnType<typeof spawn> | undefined;
    let stoppedUnit: string | undefined;
    const result = await runSudo(
      { command: "sleep 60", reason: "Test scope timeout" },
      configForTest(),
      undefined,
      {
        isTTY: () => true,
        createReadline: () => ({
          question: async () => "yes",
          close() {},
        }),
        commandTimeoutMs: 25,
        spawnProcess: (_name, _args, options) => {
          childProcess = spawn(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            { env: options.env, stdio: options.stdio },
          );
          return childProcess;
        },
        stopScope: async (unitName) => {
          stoppedUnit = unitName;
          childProcess?.kill("SIGKILL");
        },
      },
    );

    assert.equal(result.exitCode, 124);
    assert.equal(result.timedOut, true);
    assert.match(stoppedUnit ?? "", /^agent-shell-sudo-[\da-f-]+\.scope$/);
  });

  it("reports systemd scope stop failures instead of hiding them", async () => {
    const result = await runSudo(
      { command: "sleep 60", reason: "Test failed scope stop" },
      configForTest(),
      undefined,
      {
        isTTY: () => true,
        createReadline: () => ({
          question: async () => "yes",
          close() {},
        }),
        commandTimeoutMs: 20,
        spawnProcess: (_name, _args, options) =>
          spawn(process.execPath, ["-e", "setTimeout(() => {}, 100)"], {
            env: options.env,
            stdio: options.stdio,
          }),
        stopScope: async () => {
          throw new Error("user manager unavailable");
        },
        log: () => {},
      },
    );

    assert.equal(result.exitCode, 124);
    assert.match(result.stderr, /scope stop request failed/);
    assert.match(result.stderr, /user manager unavailable/);
  });

  it("does not retry directly when systemd-run fails", async () => {
    const root = await temporaryDirectory();
    let spawnCount = 0;
    const result = await runSudo(
      { command: "id", reason: "Verify fail-closed scope startup" },
      configForTest(),
      undefined,
      {
        isTTY: () => true,
        createReadline: () => ({
          question: async () => "yes",
          close() {},
        }),
        spawnProcess: (_name, _args, options) => {
          spawnCount += 1;
          return spawn(
            process.execPath,
            [
              "-e",
              "process.stderr.write('user manager unavailable'); process.exit(1)",
            ],
            { env: options.env, stdio: options.stdio, cwd: root },
          );
        },
      },
    );

    assert.equal(spawnCount, 1);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /user manager unavailable/);
    assert.match(result.stderr, /No direct-sudo fallback was attempted/);
  });

  it("runs no command after approval timeout or client disconnect", async () => {
    let spawned = false;
    const spawnProcess = () => {
      spawned = true;
      throw new Error("cancelled command must not spawn");
    };
    const timedOutConfig = configForTest();
    timedOutConfig.sudo.approvalTimeoutSec = 1;
    const timeout = await runSudo(
      { command: "id", reason: "Approval timeout test" },
      timedOutConfig,
      undefined,
      { isTTY: () => true, createReadline: waitingPrompt, spawnProcess },
    );

    const controller = new AbortController();
    const disconnectedPromise = runSudo(
      { command: "id", reason: "Client disconnect test" },
      configForTest(),
      controller.signal,
      { isTTY: () => true, createReadline: waitingPrompt, spawnProcess },
    );
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    const disconnected = await disconnectedPromise;

    assert.equal(timeout.exitCode, 124);
    assert.equal(timeout.timedOut, true);
    assert.equal(disconnected.exitCode, 130);
    assert.match(disconnected.stderr, /client disconnected/);
    assert.equal(spawned, false);
  });

  it("serializes concurrent sudo requests", async () => {
    let prompts = 0;
    let approveFirst: ((answer: string) => void) | undefined;
    const dependencies = {
      isTTY: () => true,
      createReadline: () => {
        prompts += 1;
        if (prompts === 1) {
          return {
            question: () =>
              new Promise<string>((resolve) => {
                approveFirst = resolve;
              }),
            close() {},
          };
        }
        return {
          question: async () => "n",
          close() {},
        };
      },
      spawnProcess: () => {
        throw new Error("denied command must not spawn");
      },
      log: () => {},
    };

    const first = runSudo(
      { command: "id", reason: "First request" },
      configForTest(),
      undefined,
      dependencies,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const second = runSudo(
      { command: "id", reason: "Second request" },
      configForTest(),
      undefined,
      dependencies,
    );
    assert.equal(prompts, 1);
    approveFirst?.("no");
    await Promise.all([first, second]);
    assert.equal(prompts, 2);
  });

  it("cancels a pending approval prompt during shutdown", async () => {
    let spawned = false;
    const pending = runSudo(
      { command: "id", reason: "Shutdown cancellation test" },
      configForTest(),
      undefined,
      {
        isTTY: () => true,
        createReadline: waitingPrompt,
        spawnProcess: () => {
          spawned = true;
          throw new Error("shutdown must not spawn a root command");
        },
        log: () => {},
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    await stopSudoChildren();
    const result = await pending;

    assert.equal(result.exitCode, 130);
    assert.match(result.stderr, /Server is shutting down/);
    assert.equal(spawned, false);
  });
});
