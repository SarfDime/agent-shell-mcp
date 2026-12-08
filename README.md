# agent-shell-mcp

`agent-shell-mcp` is the npm package for the `agent-shell` Linux MCP server. It exposes two command tools through an authenticated tunnel. It has been tested only on Fedora; other distributions may work if they provide the required Linux sandbox and systemd user-session features, but are not yet tested.

Publishing a GitHub Release publishes `agent-shell-mcp` to npm and a scoped copy, `@sarfdime/agent-shell-mcp`, to GitHub Packages. npm is the recommended registry; GitHub Packages requires authentication, even for public packages.

- `run` executes `bash -c` as the current user inside a bubblewrap sandbox.
- `run_sudo` runs a host-root command only after a person approves it in the server terminal.

The HTTP server listens on `127.0.0.1`; authentication is always required. The server does not log tokens or command output and does not persist requests or results. It prints each requested command and its exit code in the local terminal.

## Requirements

- Linux with `bubblewrap` and a systemd user manager
- Node.js 24 or newer
- pnpm 12.14.0
- `bubblewrap` (`bwrap`), `sudo`, `systemd-run`, and `systemctl`
- The configured tunnel client: `cloudflared` or `wormhole`

On Fedora, install the required system packages with:

```bash
sudo dnf install bubblewrap sudo systemd
```

Install `cloudflared` using [Cloudflare's Linux instructions](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) or install the Wormhole CLI from its official distribution. The selected tunnel executable must be on `PATH`.

## Build and start

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm start
```

On first start, an interactive setup asks for the tunnel provider, port, and `run_sudo` preferences. Cloudflare tunnel tokens are entered without terminal echo. Setup creates `~/.config/agent-shell/config.json` with directory mode `0700`, file mode `0600`, and a random 32-byte Bearer token. The server token is never displayed.

Run `agent-shell setup` to update the configuration later, or use `node dist/src/cli.js setup` from this checkout. The wizard preserves the existing path and command policies. Configure an MCP client with the displayed public `/mcp` endpoint and the server token from the config file, using an `Authorization: Bearer <token>` header. Do not put the token in a URL.

`Ctrl+C` stops the server, tunnel, sandboxed commands, and active sudo scopes.

## Configuration

Edit `~/.config/agent-shell/config.json`:

```json
{
  "version": 1,
  "port": 8787,
  "token": "generated-on-first-run",
  "tunnel": {
    "provider": "cloudflared",
    "hostname": "shell.example.com",
    "cloudflaredToken": ""
  },
  "blockedPaths": ["/var/run/docker.sock"],
  "readOnlyPaths": [
    "~/.ssh",
    "~/.gnupg",
    "~/.local/share/keyrings",
    "~/.mozilla",
    "~/.bashrc",
    "~/.bash_profile",
    "~/.profile",
    "~/.config/autostart",
    "~/.config/systemd"
  ],
  "blockedCommands": [
    "\\brm\\s+-rf\\s+/(\\s|$)",
    "\\bmkfs",
    "\\bdd\\b.*of=/dev/",
    "\\b(shutdown|reboot|poweroff)\\b"
  ],
  "allowUserBus": false,
  "sudo": {
    "enabled": true,
    "approvalTimeoutSec": 90
  }
}
```

| Setting | Meaning |
| --- | --- |
| `port` | Local HTTP port; the server binds only to loopback. |
| `token` | Authentication secret generated on first run. Keep it private. |
| `tunnel.provider` | `cloudflared` or `wormhole`. Tunnel startup, health checks, and reconnects are managed by the server. |
| `tunnel.hostname` | Public hostname for a named Cloudflare Tunnel. Wormhole uses the URL it reports. |
| `tunnel.cloudflaredToken` | Optional Cloudflare Tunnel token, passed only to the `cloudflared` child process environment. |
| `blockedPaths` | Paths hidden from `run`. The server also blocks its config directory. |
| `readOnlyPaths` | Paths readable but not writable by `run`. The server also protects its install directory. |
| `blockedCommands` | Regex patterns checked against the whole command string before either tool runs it. |
| `allowUserBus` | Allows access to the user systemd/D-Bus environment inside `run` when true. Keep false unless required. |
| `sudo.enabled` | Enables the locally approved `run_sudo` tool. |
| `sudo.approvalTimeoutSec` | Maximum time to wait for a local approval answer. Timeout defaults to no. |

Configured paths support `~`, resolve symlinks, and warn when missing. Invalid blocked-command regular expressions prevent startup. Hidden files receive no special protection: dotfiles remain accessible unless listed in `blockedPaths` or `readOnlyPaths`.

`blockedCommands` is only an accident-prevention filter. It checks a regex against the command text and can be bypassed; it is not a security boundary or a substitute for reviewing every root approval.

## Security boundaries

### `run`

`run` executes one `bash -c` command per request in bubblewrap. It applies the configured blocked and read-only path mounts, hides the user bus by default, strips server token variables and secret values from the child environment, and bounds its output. It never falls back to an unsandboxed command if bubblewrap fails. Use `run_sudo` when a command needs root; `sudo` cannot elevate inside this sandbox.

### `run_sudo`

`run_sudo` is **not sandboxed**. `blockedPaths` and `readOnlyPaths` do not apply to root commands. Local approval is the meaningful control: the server prints the exact command and reason with control characters made visible, then asks `Run as root? [y/N]`. Denial, timeout, or client disconnect runs nothing. The tool requires a TTY and an available systemd user manager.

After approval, the server runs `sudo -k -p "[agent-shell] password: " -- bash -c <command>` inside a transient systemd user scope with `KillMode=control-group` and a runtime limit. Scope-stop requests terminate all processes in that scope's cgroup; there is no direct-sudo fallback if scope creation or control fails. This is process cleanup, not a root sandbox: an approved root command can intentionally start an independent system service outside its scope. Sudo reads its password directly from `/dev/tty`; the password does not pass through Node, MCP, logs, or environment variables. No askpass helper or `NOPASSWD` rule is used.

### Logs, output, and limits

Each MCP request appears as one timestamped row with its HTTP method, path, status, MCP method/tool name, short activity detail, and duration. Other HTTP requests show their method, path, and status. Query strings and authorization headers are omitted. Full tool commands and sudo reasons remain visible, with control characters escaped; command output is not printed locally. Tool results return bounded command output to the MCP caller and report truncation. No request or result is persisted. Root commands can still access or modify any host resource available to root; review each prompt carefully.

Tunnel authentication protects the MCP endpoint, but anyone with the token can request sandboxed commands and can ask for root commands. Keep the token and tunnel configuration private.

## Manual `run_sudo` password-prompt check

Automated tests use a fake approval/spawn path; they never run a real root command. Before enabling remote access:

1. Start `agent-shell` from a real interactive terminal with an active systemd user manager.
2. Connect a local MCP client and request a harmless command such as `id`, with a clear reason.
3. Confirm the full reason and command are visible in the terminal and that the default answer is no.
4. Approve with `y`; confirm sudo's password prompt appears on the terminal and that the password is not echoed or visible in Node/MCP output.
5. Deny a second request, then test an approval timeout and client disconnect; confirm none runs.
6. Interrupt a long-running approved command and confirm the transient scope is stopped. Do not test root commands that modify the system.

## Development checks

```bash
pnpm check
pnpm test
pnpm pack --dry-run
```
