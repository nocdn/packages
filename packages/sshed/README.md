# @nocdn/sshed

Open a temporary peer-to-peer SSH connection between two devices, on your local
network or across networks through a Cloudflare quick tunnel.

## Install and run

Run it on both devices on the same network (macOS or Linux):

```sh
npx @nocdn/sshed
```

Or with Bun:

```sh
bunx @nocdn/sshed
```

Both devices discover each other on the LAN, complete an X25519 key exchange,
and display a matching 6-digit verification code. Confirm on both devices and
each machine exposes a temporary, unprivileged `sshd` accessible only by the
other peer's ephemeral Ed25519 key.

To pair from a non-interactive shell or AI agent while the other Mac runs bare
`npx @nocdn/sshed` (no code needed), pass `-y` / `--yes`:

```sh
npx --yes @nocdn/sshed --yes --timeout 15m
```

This prints the 6-digit verification code and auto-accepts on the agent side
while you confirm `y` on the other Mac.

To pair fully unattended on both devices without any prompts, pass the same
shared code on both devices:

```sh
npx @nocdn/sshed studio-pair
```

### Different networks

When the devices are not on the same network, run this on one of them:

```sh
npx @nocdn/sshed --external
```

It opens a free Cloudflare quick tunnel (no account needed), waits until the new
address is live (about 30 seconds), and prints the line to run on the other
device:

```text
Tunnel ready. On the other Mac run:
  npx @nocdn/sshed@latest --join calm-river-blue-sky.trycloudflare.com 482913
```

Running that line connects in a few seconds with no prompts, and the SSH
commands below work the same way. The address is public, so the 6-digit code
guards it: after 3 wrong codes the tunnel closes. Both devices need
[`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
(`brew install cloudflared`).

`--join` accepts the full `https://` URL, the hostname, or just the words before
`.trycloudflare.com`. An AI agent given that line runs it in the background
with `--timeout 15m` and starts using `ssh` once it connects.

## Usage

Once connected, `sshed` writes a temporary SSH config to
`~/.cache/sshed/config` (with `StrictHostKeyChecking yes`, `BatchMode yes`, and
`ControlMaster auto`) and prints ready-to-run commands for you or an AI agent:

```sh
ssh -F ~/.cache/sshed/config <peer> "uname -a"
ssh -F ~/.cache/sshed/config <peer>
scp -F ~/.cache/sshed/config ./file <peer>:/tmp/
```

Both `<peer>` (the remote device's alias) and the generic alias `peer` work.

Press `Ctrl+C` (or run `npx --yes @nocdn/sshed@latest --stop`, or send
`SIGTERM`/`SIGHUP`, or even `SIGKILL`) on either device to close the session and
stop `sshed` on **both** devices. A lightweight reaper watchdog ensures that
even a `SIGKILL` kills the temporary `sshd`, closes any `ControlMaster` socket,
and removes all ephemeral keys and `~/.cache/sshed/config`.

### Auto-closing with `--timeout`

Pass `-t` / `--timeout` on either (or both) devices to automatically close the
session on **both** devices after a duration:

```sh
# Close both sides after 300 seconds (5 minutes)
npx @nocdn/sshed -t 300

# Duration suffixes (s, m, h) also work
npx @nocdn/sshed studio-pair --timeout 15m
```

If both devices set a timeout, the shorter remaining duration wins.

### Options

| Option                | Purpose                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `[code]`              | Positional shorthand for `--code`                                    |
| `-c, --code <code>`   | Shared secret code to pair automatically without prompts             |
| `-y, --yes`           | Auto-accept pairing on this side (pairs with bare interactive peer)  |
| `-e, --external`      | Open a Cloudflare quick tunnel and print a join command with a code  |
| `-j, --join <addr>`   | Join a tunnel opened with `--external` (pass its code too)           |
| `-t, --timeout <dur>` | Auto-close the session on both devices (seconds, or e.g. `5m`, `1h`) |
| `-n, --name <name>`   | Host alias to advertise to the peer (default: sanitized hostname)    |
| `--config <path>`     | Temporary SSH config path (default: `~/.cache/sshed/config`)         |
| `--port <port>`       | UDP discovery port (default: `45821`; LAN only)                      |
| `--force`             | Overwrite an existing file at `--config`                             |
| `--no-sleep-prevent`  | Do not run `caffeinate` on macOS while connected                     |
| `--stop`              | Stop the active session on both devices (or clean up stale files)    |
| `--man`               | Print the full technical manual                                      |
| `-h, --help`          | Show help text                                                       |
| `-v, --version`       | Show the version                                                     |

## How it works

- **Zero npm dependencies:** Uses only Node.js built-ins (`node:dgram`,
  `node:crypto`, `node:net`) and the system's OpenSSH binaries (`sshd`,
  `ssh-keygen`, `ssh`).
- **No `sudo` or system config changes:** Spawns an unprivileged `sshd` for the
  current user on an ephemeral port using temporary Ed25519 keys. macOS "Remote
  Login" does not need to be enabled, and `~/.ssh/config` is never touched.
- **Authenticated control channel:** Discovery beacons never transmit your
  shared code in plaintext. Peers authenticate over an X25519 + AES-256-GCM
  control channel (using either a 6-digit verification code or scrypt-hardened
  shared code proof) before `sshd` is even started.
- **Different networks:** `--external` runs `cloudflared tunnel` for a quick
  tunnel to a local port, and `--join` connects with `cloudflared access tcp`.
  Both `sshd` servers listen on `127.0.0.1` only; every SSH connection through
  the tunnel must start with a random per-session token sent over the encrypted
  control channel, so nothing reaches `sshd` without passing the code first.
- **Zero trace on exit:** Pressing `Ctrl+C`, reaching `--timeout`, or losing the
  peer tears down `sshd`, closes any `ControlMaster` socket, and deletes the
  temporary directory and `~/.cache/sshed/config`.

## Prerequisites

- Node.js 22.13 or newer.
- macOS (built-in OpenSSH works out of the box) or Linux with `openssh-server`
  and `openssh-client` installed.
- For LAN pairing, both devices on the same local network without AP/client
  isolation. On macOS, the first run may prompt once to allow local network
  access or incoming connections to `sshd` if the firewall is enabled.
- For `--external` and `--join`, `cloudflared` on both devices
  (`brew install cloudflared`).

## Develop

```bash
# from the repository root
npm install
npm test --workspace packages/sshed
npm start --workspace packages/sshed -- --help
```

## Publishing

This package lives in the [nocdn/packages](https://github.com/nocdn/packages)
monorepo. To release it, bump `version` in this `package.json` and push to
`main`. See the [repository README](../../README.md#releasing).
