import { DEFAULT_DISCOVERY_PORT, DEFAULT_MULTICAST_ADDR } from "./discovery.js";

export function helpText(pkg, command) {
  return `${pkg.name} ${pkg.version}

${pkg.description}

Both devices run ${command} on the same local network (macOS or Linux). They
discover each other automatically over LAN UDP, authenticate over an X25519 +
AES-256-GCM control channel, and each starts a temporary, unprivileged OpenSSH
server (sshd) using ephemeral Ed25519 keys. No sudo, no ~/.ssh/config edits,
and macOS "Remote Login" does not need to be enabled.

On different networks, one device runs "${command} --external" to open a free
Cloudflare quick tunnel and prints a one-line join command for the other.

Usage:
  ${command} [code] [options]
  ${command} --external [options]
  ${command} --join <address> <code> [options]

Options:
  -c, --code <code>        Shared secret code to pair automatically without prompts
  -y, --yes                Auto-accept pairing on this side (prints the 6-digit
                           verification code so an interactive peer running bare
                           "${command}" can confirm; works in non-TTY / AI agent shells)
  -t, --timeout <duration> Auto-close the session on BOTH devices after a duration
                           (seconds, or with unit suffix: 30s, 10m, 1h). If both
                           devices pass --timeout, the shorter remaining time wins.
  -e, --external           Different networks: open a Cloudflare quick tunnel and
                           print a join command with a 6-digit code (needs cloudflared)
  -j, --join <address>     Join a tunnel opened with --external (also pass its code)
  -n, --name <name>        Host alias advertised to the peer (default: local hostname)
      --config <path>      Temporary SSH config path (default: ~/.cache/sshed/config)
      --port <port>        UDP discovery port, 1024-65535 (default: ${DEFAULT_DISCOVERY_PORT})
      --force              Overwrite an existing unmanaged file at --config
      --no-sleep-prevent   Do not run caffeinate on macOS while connected
      --stop               Gracefully stop the active session (closes both devices)
                           or clean up stale files at --config
      --man                Print the full technical manual (architecture, security,
                           AI agent workflow, troubleshooting)
  -h, --help               Show this help text
  -v, --version            Show the version

Pairing modes:
  1. Interactive <-> Interactive (both devices in a terminal):
       Device A:  ${command}
       Device B:  ${command}
     Both screens show the same 6-digit verification code; press y on both.

  2. AI Agent / non-TTY <-> Interactive Mac (easiest for agent-to-Mac access):
       This Mac (agent):  ${command} --yes --timeout 15m
       Other Mac (you):   ${command}
     The agent side prints the 6-digit verification code and auto-accepts; you
     just run bare "${command}" on the other Mac and press y to confirm.

  3. Shared code (fully unattended on both sides):
       Device A:  ${command} studio-pair --timeout 15m
       Device B:  ${command} studio-pair
     No prompts on either side. The code is never broadcast in plaintext.

  4. Different networks (Cloudflare quick tunnel; cloudflared on both devices):
       Mac A:  ${command} --external
               prints: npx ${pkg.name}@latest --join <words>.trycloudflare.com 123456
       Mac B:  npx ${pkg.name}@latest --join <words>.trycloudflare.com 123456
     No Cloudflare account needed. A new address takes ~30s to go live, and
     ${command} waits for that before printing the join line. Three wrong codes
     close the tunnel. Install cloudflared with: brew install cloudflared

Using the connection:
  Once paired, ${command} writes ~/.cache/sshed/config (mode 0600) with
  StrictHostKeyChecking=yes, BatchMode=yes, ControlMaster=auto, the peer's host
  alias, and the generic alias "peer":

    ssh -F ~/.cache/sshed/config peer "uname -a"
    ssh -F ~/.cache/sshed/config <peer-name>
    scp -F ~/.cache/sshed/config ./local.txt peer:/tmp/
    rsync -avz -e "ssh -F ~/.cache/sshed/config" ./dir/ peer:/tmp/dir/
    ssh -F ~/.cache/sshed/config -N -L 8080:127.0.0.1:3000 peer

  Note: The remote sshd inherits the PATH of the shell that launched ${command},
  so Homebrew, Node, Bun, and CLI tools work in non-interactive ssh commands.

AI agent workflow:
  1. Launch "${command} --yes --timeout 15m" in the background.
  2. Ask the user to run "${command}" on the other Mac (and share the 6-digit
     verification code printed to stderr once discovered).
  3. Wait for ~/.cache/sshed/config to exist (or "Connected to ..." on stdout).
  4. Run commands with: ssh -F ~/.cache/sshed/config peer "<command>"
  5. Stop ${command} cleanly with "${command} --stop" when done, or let --timeout close both Macs.
  Different networks: if the user gives you a "--join <address> <code>" line,
  run it in the background with --timeout 15m instead of steps 1-2, then
  continue from step 3. It connects within a few seconds, with no prompts.

Teardown & lifecycle:
  Stopping or killing ${command} on EITHER device (Ctrl+C, SIGTERM, SIGHUP,
  SIGKILL, network loss, or --timeout expiring on either side) terminates
  ${command} on BOTH devices, stops both temporary sshd servers, closes any
  ControlMaster sockets, and removes all ephemeral keys and ~/.cache/sshed/config.

Exit codes:
  0  Clean disconnect, timeout, or peer disconnect
  1  Runtime error or unexpected connection loss
  2  Usage error (invalid flags, missing --yes/--code without a TTY, or
     --join without its code)

Run "${command} --man" for the full manual.
`;
}

export function manText(pkg, command) {
  return `SSHED(1)                      User Commands                      SSHED(1)

NAME
    ${command} - open a temporary peer-to-peer SSH connection between two
    devices on your local network (${pkg.name} ${pkg.version})

SYNOPSIS
    ${command} [code] [options]
    ${command} --yes [--timeout <duration>]
    ${command} --external [--timeout <duration>]
    ${command} --join <address> <code> [--timeout <duration>]
    ${command} --stop [--config <path>]
    ${command} --help | --man | --version

DESCRIPTION
    ${command} lets two macOS or Linux machines on the same home or office LAN
    establish a bidirectional, real OpenSSH session with zero prior setup.

    Each machine runs an unprivileged, ephemeral sshd process bound to a random
    port for the current user only, authorized solely for the peer's freshly
    generated Ed25519 key. When either machine stops ${command} (or a timeout
    expires), both sides terminate, tear down their sshd servers, close any
    multiplexed SSH sockets, and delete all temporary keys and config files.

    Nothing in ~/.ssh is modified, sudo is never used, and macOS "Remote Login"
    does not need to be enabled in System Settings.

    Devices on different networks connect through a free Cloudflare quick
    tunnel instead (--external on one device, --join on the other); see
    DIFFERENT NETWORKS below.

PAIRING MODES
    1. Interactive pairing (default in a TTY)
       Run "${command}" with no arguments on both machines. They discover each
       other automatically over LAN UDP, perform an X25519 key exchange, and
       compute an identical 6-digit verification code (XXX-XXX) bound to both
       public keys. Both sides prompt "Accept? [y/N]". Access is granted only
       after both sides confirm.

    2. Non-TTY / AI agent pairing with an interactive peer (--yes)
       On the other Mac, the user simply runs bare "${command}" (no code to
       remember or type). On the agent's machine, the agent runs:

           ${command} --yes --timeout 15m

       The agent side prints the discovered peer and 6-digit verification code
       to stderr and auto-accepts. The human sees the matching peer and 6-digit
       code on the other Mac and confirms with y. This keeps human approval on
       the target Mac while allowing non-interactive execution on the agent side.

    3. Shared secret code ([code] or -c/--code <code>)
       Run "${command} <secret>" with the same code on both devices. Discovery
       beacons carry only a truncated HMAC tag keyed by the code (never the
       plaintext code). After X25519 ECDH, both sides prove knowledge of the
       code via scrypt-hardened transcript-bound HMACs. Zero prompts on either
       side; suitable for scripts, CI, or multiple simultaneous pairs on one LAN.

    4. Different networks (--external and --join)
       One device runs "${command} --external". It opens a Cloudflare quick
       tunnel, waits until the new address resolves in public DNS, and prints:

           npx ${pkg.name}@latest --join <words>.trycloudflare.com 123456

       Run that line on the other device. Zero prompts on either side. See
       DIFFERENT NETWORKS for how it works.

OPTIONS
    [code]
        Positional shorthand for --code <code>. Cannot be combined with --code.

    -c, --code <code>
        Shared secret code for unattended mutual authentication. Only peers
        using the same code will match during discovery.

    -y, --yes
        Automatically accept the interactive verification prompt on this side.
        Prints the 6-digit verification code to stderr so an interactive peer
        running bare "${command}" can verify and confirm.

    -t, --timeout <duration>
        Maximum session lifetime starting when ${command} launches. Accepts
        positive seconds (e.g. 300) or a duration with unit suffix s, m, or h
        (e.g. 45s, 10m, 1.5h). When paired, remaining timeouts are synced across
        both peers: if either peer sets a timeout (or both do, in which case the
        shorter remaining time wins), reaching zero sends a coordinated shutdown
        and stops ${command} on BOTH devices.

    -e, --external
        Open a Cloudflare quick tunnel (no account needed) so a device on
        another network can join. Prints the join command, with a random
        6-digit code, to stdout once the address works. Pass --code to choose
        your own code instead. Requires cloudflared.

    -j, --join <address>
        Join a tunnel opened by "${command} --external". Accepts the full
        https:// URL, the hostname, or just the words before
        .trycloudflare.com. Pass the code as the positional argument or with
        --code; in a terminal, ${command} asks for it if it is missing.
        Requires cloudflared.

    -n, --name <name>
        Host alias advertised to the peer (letters, numbers, dots, underscores,
        hyphens; max 64 chars). Defaults to the sanitized local hostname with
        trailing ".local" stripped.

    --config <path>
        Where to write the temporary SSH client config file. Defaults to
        $XDG_CACHE_HOME/sshed/config or ~/.cache/sshed/config. Refuses to
        overwrite an existing file not created by ${command} unless --force is
        passed. Removed automatically on exit.

    --port <port>
        UDP port used for LAN discovery (1024-65535, default ${DEFAULT_DISCOVERY_PORT}).
        Not used with --external or --join.
        Use a custom port if ${DEFAULT_DISCOVERY_PORT} is occupied or to isolate
        separate test sessions.

    --force
        Allow overwriting an existing file at --config that was not created by
        ${command}.

    --no-sleep-prevent
        On macOS, ${command} runs "caffeinate -i -w <pid>" while connected so
        idle sleep does not drop the SSH session. Pass this flag to disable it.

    --stop
        Gracefully stop the running local ${command} session recorded in
        ~/.cache/sshed/config (or --config), which disconnects and stops BOTH
        devices. If the recorded process is already gone, cleans up any stale
        ControlMaster socket, config file, and temporary directory.

    --man
        Print this manual and exit 0.

    -h, --help
        Print concise usage help and exit 0.

    -v, --version
        Print the package version and exit 0.

USING THE CONNECTION
    Once connected, ${command} prints ready-to-use commands to stdout and writes
    the temporary SSH config to ~/.cache/sshed/config (or --config). The config
    defines both the peer's advertised alias and the generic alias "peer":

        # Run a single non-interactive command
        ssh -F ~/.cache/sshed/config peer "sw_vers && uptime"

        # Open an interactive login shell
        ssh -F ~/.cache/sshed/config <peer-name>

        # Copy files with scp
        scp -F ~/.cache/sshed/config ./archive.tar.gz peer:/tmp/

        # Sync directories with rsync
        rsync -avz -e "ssh -F ~/.cache/sshed/config" ./project/ peer:~/project/

        # Forward a remote port locally (e.g. dev server on peer port 3000)
        ssh -F ~/.cache/sshed/config -N -L 8080:127.0.0.1:3000 peer

        # Interactive SFTP
        sftp -F ~/.cache/sshed/config peer

    Because ControlMaster auto (ControlPersist 60s) is enabled in the generated
    config, the first ssh call opens a multiplexed connection and subsequent
    commands execute in ~10ms with no extra SSH handshakes.

AI AGENT WORKFLOW
    Recommended flow when an AI agent needs temporary shell access to another
    Mac on the same LAN:

    1. Start ${command} in the background with --yes and a safety --timeout:
           npx --yes @nocdn/sshed --yes --timeout 15m
       (Or pass a shared code if the user prefers unattended pairing.)
    2. Tell the user to run "npx @nocdn/sshed" (or "bunx @nocdn/sshed") on the
       other Mac. Once discovered, stderr on the agent side prints:
           Found <peer> (<ip>)
           Verification code: XXX-XXX
           Auto-accepted (--yes); waiting for <peer> to confirm...
       Share the 6-digit code with the user so they can press y on the other Mac.
    3. Detect readiness by checking for ~/.cache/sshed/config (or reading the
       "Connected to ..." line from stdout).
    4. Run commands non-interactively with:
           ssh -F ~/.cache/sshed/config peer "<command>"
       BatchMode=yes and StrictHostKeyChecking=yes (pinned to the peer's
       ephemeral host key) guarantee ssh never hangs on prompts.
    5. When finished, run "${command} --stop" (or send SIGINT/SIGTERM, or let
       --timeout expire). Both Macs immediately close sshd, exit ${command}, and
       remove all temporary keys and configs.

    Different networks: if the user hands you a line such as
           npx ${pkg.name}@latest --join <words>.trycloudflare.com 123456
    run it in the background with --timeout 15m appended, wait for
    ~/.cache/sshed/config, and continue from step 4. Nobody needs to confirm
    anything; the code in the line is the authorization.

HOW IT WORKS
    1. Control server & LAN discovery
       Each peer binds a TCP control server on an ephemeral port and broadcasts
       a small JSON beacon every 750ms over UDP port ${DEFAULT_DISCOVERY_PORT}
       to every local IPv4 subnet broadcast address, 255.255.255.255, and the
       link-local multicast group ${DEFAULT_MULTICAST_ADDR} (TTL=1). To avoid
       simultaneous dial collisions, the peer with the smaller random 128-bit
       peerId dials first; if blocked by a one-sided firewall, the other peer
       automatically falls back to dialing after 2.5 seconds.

    2. Authenticated encrypted control channel (sshed-v1)
       Over TCP, peers exchange fresh X25519 public keys, hash the full hello
       transcript into a SHA-256 salt, and derive directional 256-bit AES-GCM
       keys (separate initiator->responder and responder->initiator keys) plus
       the 6-digit SAS code and auth context via HKDF-SHA256. Every subsequent
       frame is AES-256-GCM encrypted with strictly incrementing 64-bit counter
       nonces and the transcript salt as AAD.

    3. Ephemeral OpenSSH provisioning
       Only AFTER authentication succeeds does either side touch SSH:
       - Generates fresh Ed25519 host and client keypairs via ssh-keygen in a
         0700 temporary directory under os.tmpdir().
       - Exchanges client public keys over the encrypted control channel and
         writes a single-key authorized_keys file (mode 0600).
       - Spawns unprivileged /usr/sbin/sshd -D -e -f <temp_sshd_config> with
         PasswordAuthentication no, KbdInteractiveAuthentication no, UsePAM no,
         AllowUsers <current-user>, Subsystem sftp internal-sftp, and SetEnv
         forwarding the launching shell's PATH.
       - Exchanges listening SSH ports and host public keys, writes a pinned
         known_hosts entry ([<ip>]:<port> <host-pubkey>), and writes the client
         SSH config (mode 0600).

    4. Keepalive & coordinated shutdown
       While connected, both peers exchange encrypted ping/pong heartbeats every
       3 seconds (10-second liveness timeout). Any graceful stop, timeout, or
       abrupt crash/SIGKILL tears down both sides.

DIFFERENT NETWORKS
    --external and --join reuse the same encrypted control channel, the same
    ephemeral sshd setup, and the same coordinated teardown. Only the transport
    changes:

    1. Tunnel host (--external)
       Binds the control server to 127.0.0.1 only and runs
       "cloudflared tunnel --url tcp://127.0.0.1:<port>" with an empty config
       (so ~/.cloudflared/config.yml is never used). Cloudflare assigns a random
       <words>.trycloudflare.com address. ${command} polls public DNS resolvers
       until that address resolves (often ~30s) before printing the join line,
       so the joiner's DNS never caches a "no such host" answer.

    2. Joiner (--join)
       Runs "cloudflared access tcp --hostname <address>", which listens on a
       local port and carries each connection to the tunnel over a WebSocket.
       If the address is not reachable yet, ${command} retries for up to a
       minute.

    3. Code check
       The joiner proves it knows the code first (the same scrypt-hardened,
       transcript-bound proof as --code). The host never sends a proof to a
       peer that has not passed, so a wrong guess teaches an attacker nothing.
       After 3 wrong codes the host closes the tunnel and exits 1.

    4. SSH through the tunnel
       Both sshd servers listen on 127.0.0.1 only. After pairing, the host
       sends a random 256-bit stream token over the encrypted channel. Every
       SSH connection through the tunnel opens a new stream that must start
       with that token; anything else is dropped before it reaches sshd.
       The joiner reaches the host's sshd through a local relay port.
       The host reaches the joiner's sshd by asking it, over the control
       channel, to open a stream back through the tunnel. The generated SSH
       config points at those local relay ports, so the ssh commands are the
       same as on a LAN.

    Expect about 50ms per round trip and a few MB/s, depending on both
    connections. ControlMaster keeps repeated ssh commands fast.

SECURITY MODEL
    - Zero plaintext secrets on the wire: shared codes use HMAC tags during
      discovery and scrypt (N=16384, r=8, p=1) transcript-bound proofs after
      X25519 ECDH.
    - MITM protection: the 6-digit verification code is derived from the ECDH
      shared secret and both public keys; an active MITM produces different
      codes on the two screens.
    - Strict host pinning: known_hosts is populated directly from the
      authenticated control channel and enforced with StrictHostKeyChecking yes.
    - Least privilege: sshd runs as your normal user (never root), accepts only
      your username and the peer's single ephemeral key, and is never started
      until pairing succeeds.
    - Tunnels: the quick tunnel address is public, so nothing reaches sshd
      without the 6-digit code (3 tries) and then the per-session stream token.
      Traffic passes through Cloudflare's network; SSH stays end-to-end
      encrypted between the two devices.
    - Input sanitization: peer aliases, usernames, ports, IP addresses, and
      public keys are strictly validated before writing any SSH config file.

GENERATED FILES & CLEANUP
    Runtime directory (0700 under os.tmpdir(), e.g. /var/folders/.../sshed-*):
        host_key, host_key.pub          ephemeral sshd host keypair
        client_key, client_key.pub      ephemeral client keypair
        authorized_keys                 peer's ephemeral client public key
        known_hosts                     pinned peer host public key
        sshd_config                     ephemeral sshd configuration
        cm                              ControlMaster Unix domain socket

    Client SSH config (mode 0600):
        ~/.cache/sshed/config           (or $XDG_CACHE_HOME/sshed/config)

    On exit, ${command} runs "ssh -F <config> -O exit peer" to close any active
    ControlMaster mux process, stops sshd (SIGTERM, then SIGKILL fallback),
    stops caffeinate, removes ~/.cache/sshed/config (and its empty parent dir),
    and recursively deletes the temporary runtime directory.

COORDINATED TEARDOWN & TIMEOUTS
    - Ctrl+C (SIGINT), SIGTERM, or closing the terminal (SIGHUP) on either Mac:
      sends an encrypted shutdown frame, cleans up locally, and causes the peer
      to clean up and exit 0 immediately.
    - --timeout expiring on either Mac:
      sends an encrypted timeout shutdown frame and exits 0 on BOTH Macs.
    - Hard kill (SIGKILL / kill -9) on either Mac:
      a detached pipe-EOF reaper watchdog immediately detects parent exit and
      kills the local sshd, closes ControlMaster, and deletes the temporary
      config and runtime directory; meanwhile the OS closes the TCP control
      socket so the surviving peer also disconnects, cleans up, and exits 1.
    - Wi-Fi drop or power loss:
      the surviving peer times out after 10 seconds without heartbeats, cleans
      up, and exits 1.

TROUBLESHOOTING
    Peers cannot find each other
        - Confirm both devices are on the same LAN/VLAN and not on a guest Wi-Fi
          network with AP/client isolation enabled.
        - On macOS 15+, check System Settings -> Privacy & Security -> Local
          Network and ensure your terminal app is allowed.
        - Ensure both peers use the same mode (both bare / --yes, or both with
          the exact same --code) and the same --port.

    macOS Firewall prompt
        - If macOS Application Firewall is enabled, click Allow if prompted to
          let sshd accept incoming connections.

    "Could not find sshd" on Linux
        - Install OpenSSH server (e.g. "sudo apt install openssh-server" or
          "sudo dnf install openssh-server"). You do not need to enable or start
          the system sshd service; ${command} only needs the binary installed.

    "--external and --join need cloudflared"
        - Install it on both devices: brew install cloudflared (macOS), or see
          https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/

    "Can't reach <address> yet" when joining
        - Check the address was copied fully and that "${command} --external" is
          still running on the other device. ${command} retries for a minute.
        - Joining before the host printed its join line can leave a cached
          "no such host" answer in your DNS for a few minutes; wait and retry.

    Running multiple sessions at once
        - Pass distinct --code, --port, and --config values for each pair so
          configs and discovery beacons do not overlap.

EXIT CODES
    0   Clean exit: --help, --man, --version, user disconnect, peer disconnect,
        declined pairing, or --timeout expiry.
    1   Runtime error: missing sshd/ssh-keygen/cloudflared, wrong shared code,
        3 wrong codes on a tunnel, an unreachable --join address, unmanaged
        --config file collision, or unexpected peer/network drop.
    2   Usage error: unknown option, invalid flag value, non-TTY launch
        without --yes or --code, or --join without its code.
`;
}
