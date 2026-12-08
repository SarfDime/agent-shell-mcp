import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.js";
import { startTunnel } from "../src/tunnel.js";

const activeTunnels: Array<{ stop: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(activeTunnels.splice(0).map((tunnel) => tunnel.stop()));
});

function configForTest(provider: "cloudflared" | "wormhole") {
  return parseConfig({
    ...structuredClone(DEFAULT_CONFIG),
    token: "t".repeat(64),
    tunnel: {
      provider,
      hostname: "shell.example.com",
      cloudflaredToken: "cloudflare-secret",
    },
  });
}

describe("tunnel", () => {
  it("starts cloudflared with a sanitized environment and recognizes registration", async () => {
    let executable = "";
    let args: string[] = [];
    let tunnelToken = "";
    let serverToken: string | undefined;
    const tunnel = await startTunnel(
      configForTest("cloudflared"),
      8787,
      () => {},
      undefined,
      {
        terminationGraceMs: 5,
        spawnProcess: (name, commandArgs, options) => {
          executable = name;
          args = commandArgs;
          tunnelToken = options.env.TUNNEL_TOKEN ?? "";
          serverToken = options.env.AGENT_SHELL_TOKEN;
          return spawn(
            process.execPath,
            [
              "-e",
              "process.stdout.write('Registered tunnel connection\\n'); setInterval(() => {}, 1000)",
            ],
            options,
          );
        },
      },
    );
    activeTunnels.push(tunnel);

    assert.equal(executable, "cloudflared");
    assert.deepEqual(args, ["tunnel", "run"]);
    assert.equal(tunnel.url, "https://shell.example.com");
    assert.equal(tunnelToken, "cloudflare-secret");
    assert.equal(serverToken, undefined);
    await tunnel.stop();
    activeTunnels.splice(activeTunnels.indexOf(tunnel), 1);
  });

  it("discovers Wormhole URLs and reconnects when the tunnel process exits", async () => {
    let spawnCount = 0;
    const discoveredUrls: string[] = [];
    const tunnel = await startTunnel(
      configForTest("wormhole"),
      8787,
      (url) => discoveredUrls.push(url),
      undefined,
      {
        terminationGraceMs: 5,
        spawnProcess: (_name, _args, options) => {
          spawnCount += 1;
          const script =
            spawnCount === 1
              ? "process.stdout.write('https://first.wormhole.example\\n'); setTimeout(() => process.exit(1), 20)"
              : "process.stdout.write('https://second.wormhole.example\\n'); setInterval(() => {}, 1000)";
          return spawn(process.execPath, ["-e", script], options);
        },
      },
    );
    activeTunnels.push(tunnel);

    await waitFor(() => discoveredUrls.length === 2);
    assert.equal(tunnel.url, "https://first.wormhole.example");
    assert.deepEqual(discoveredUrls, [
      "https://first.wormhole.example",
      "https://second.wormhole.example",
    ]);
  });

  it("reconnects after repeated failed public health checks", async () => {
    let spawnCount = 0;
    let healthChecks = 0;
    const tunnel = await startTunnel(
      configForTest("cloudflared"),
      8787,
      () => {},
      undefined,
      {
        terminationGraceMs: 5,
        healthIntervalMs: 10,
        log: () => {},
        fetch: async () => {
          healthChecks += 1;
          return new Response(null, { status: 503 });
        },
        spawnProcess: (_name, _args, options) => {
          spawnCount += 1;
          return spawn(
            process.execPath,
            [
              "-e",
              "process.stdout.write('Registered tunnel connection\\n'); setInterval(() => {}, 1000)",
            ],
            options,
          );
        },
      },
    );
    activeTunnels.push(tunnel);

    await waitFor(() => spawnCount >= 2);
    assert.ok(healthChecks >= 2);
    await tunnel.stop();
    activeTunnels.splice(activeTunnels.indexOf(tunnel), 1);
  });
});

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
